import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

import {
  SettingsProvenanceIntent,
  SettingsProvenanceReason,
  SettingsProvenanceSource,
} from './enums';
import { isRouterModel, loggableModelRef } from '../llm';
import {
  RESOLUTION_REGISTRY,
  SETTINGS_PROVENANCE_REASONS,
  SETTINGS_PROVENANCE_SOURCES,
  SETTINGS_PROVENANCE_INTENTS,
  SETTINGS_PROVENANCE_POLICIES,
  SUBAGENT_SETTING_KEYS,
  MISSION_SETTING_KEYS,
} from './constants';

import type {
  ResolutionEventId,
  SettingsProvenanceFact,
  ModelFactsOptions,
  ModelEffortValues,
} from './types';
import type { SettingsResolutionEvent } from '@factory/common/settings';

export function createResolutionEvent(
  registryId: ResolutionEventId,
  params: Omit<SettingsResolutionEvent, 'timestamp' | 'location'>
): SettingsResolutionEvent {
  return {
    timestamp: new Date().toISOString(),
    ...params,
    location: RESOLUTION_REGISTRY[registryId],
  };
}

const SESSION_KEYS = [
  'model',
  'reasoningEffort',
  'specModeModel',
  'specModeReasoningEffort',
] as const;
const MISSION_KEYS = MISSION_SETTING_KEYS.filter(
  (key) => key.endsWith('Model') || key.endsWith('ReasoningEffort')
);
const LEAVES = new Set<string>([
  ...SESSION_KEYS,
  'missionOrchestratorModel',
  'missionOrchestratorReasoningEffort',
  'compactionModel',
  ...MISSION_KEYS,
  ...SUBAGENT_SETTING_KEYS,
]);
const PATHS = new Set([
  ...LEAVES,
  ...SESSION_KEYS.flatMap((key) => [
    `sessionDefaultSettings.${key}`,
    `general.sessionDefaultSettings.${key}`,
  ]),
  ...MISSION_KEYS.flatMap((key) => [
    `missionModelSettings.${key}`,
    `general.missionModelSettings.${key}`,
  ]),
  ...SUBAGENT_SETTING_KEYS.flatMap((key) => [
    `subagentModelSettings.${key}`,
    `general.subagentModelSettings.${key}`,
  ]),
  'general.missionOrchestratorModel',
  'general.missionOrchestratorReasoningEffort',
  'general.compactionModel',
]);

/** Build raw selections/deltas from a shared-source map; pass through settingsProvenance before logging. */
export function modelFacts(
  values: object,
  { before, ...metadata }: ModelFactsOptions = {}
): SettingsProvenanceFact[] {
  return Object.entries(values).flatMap(([setting, value]) => [
    {
      setting,
      value,
      ...(before && setting in before ? { previous: before[setting] } : {}),
      ...metadata,
      ...(setting.endsWith('Effort') || value == null
        ? { intent: undefined, policy: undefined }
        : {}),
    },
  ]);
}

/** Raw model transition at its decision boundary; redact with settingsProvenance before logging. */
export function modelChange(
  setting: string,
  previous: unknown,
  value: unknown,
  reason: SettingsProvenanceReason
): SettingsProvenanceFact {
  return { setting, previous, value, reason: [reason] };
}

/** Raw main/spec effort changes with an existing input; preserves each caller's captured boundary. */
export function effortChanges(
  before: ModelEffortValues,
  after: ModelEffortValues
): SettingsProvenanceFact[] {
  return (['reasoningEffort', 'specModeReasoningEffort'] as const).flatMap(
    (setting) =>
      before[setting] !== undefined &&
      !Object.is(before[setting], after[setting])
        ? [
            modelChange(
              setting,
              before[setting],
              after[setting],
              SettingsProvenanceReason.ReasoningClamped
            ),
          ]
        : []
  );
}

function projectSettingsProvenance(facts: readonly SettingsProvenanceFact[]) {
  const custom = new Map<string, string>();
  const safe = (setting: string, value: unknown) => {
    if (value == null) return value;
    if (setting.endsWith('Effort'))
      return Object.values(ReasoningEffort).some((effort) => effort === value)
        ? value
        : undefined;
    if (typeof value !== 'string') return undefined;
    const classified = loggableModelRef(value);
    if (
      isRouterModel(value) ||
      (classified !== 'custom' && classified !== 'unknown')
    )
      return value;
    if (classified !== 'custom') return 'unknown';
    const ref = custom.get(value) ?? `custom#${custom.size + 1}`;
    custom.set(value, ref);
    return ref;
  };
  return facts
    .filter((fact) => PATHS.has(fact.setting))
    .map((fact) => {
      const reason = fact.reason?.filter((code) =>
        SETTINGS_PROVENANCE_REASONS.some((known) => known === code)
      );
      return {
        setting: fact.setting,
        value: safe(fact.setting, fact.value),
        previous: safe(fact.setting, fact.previous),
        source: SETTINGS_PROVENANCE_SOURCES.some(
          (source) => source === fact.source
        )
          ? fact.source
          : undefined,
        intent: SETTINGS_PROVENANCE_INTENTS.some(
          (intent) => intent === fact.intent
        )
          ? isRouterModel(typeof fact.value === 'string' ? fact.value : '')
            ? SettingsProvenanceIntent.AutoRouter
            : fact.intent
          : undefined,
        policy: SETTINGS_PROVENANCE_POLICIES.some(
          (policy) => policy === fact.policy
        )
          ? fact.policy
          : undefined,
        reason: reason?.length ? [...new Set(reason)] : undefined,
      };
    })
    .filter(
      (fact) =>
        fact.value !== undefined ||
        fact.previous !== undefined ||
        fact.intent ||
        fact.reason?.length
    );
}

/** Existing telemetry column, direct facts array, and privacy projection at one boundary. */
export function settingsProvenance(
  input: object,
  metadata?: ModelFactsOptions
) {
  const facts = Array.isArray(input) ? input : modelFacts(input, metadata);
  return { state: JSON.stringify(projectSettingsProvenance(facts)) };
}

/** Project existing hierarchy history into raw facts, not safe log metadata; serialize with settingsProvenance. */
export function settingsProvenanceFromChain(
  events: readonly SettingsResolutionEvent[]
): SettingsProvenanceFact[] {
  const resolved: Record<string, unknown> = {};
  return events.flatMap((event) => {
    const upgradeReason =
      event.reason === SettingsProvenanceReason.LegacyUpgrade ||
      event.reason === SettingsProvenanceReason.ReasoningClamped
        ? event.reason
        : undefined;
    const facts = modelFacts(
      Object.fromEntries(event.keys.map((key) => [key, event.value?.[key]])),
      {
        source:
          event.source.key === SettingsProvenanceSource.Runtime
            ? SettingsProvenanceSource.Runtime
            : event.source.type,
        before: upgradeReason ? resolved : undefined,
        reason:
          event.action === 'skip'
            ? [SettingsProvenanceReason.LowerPrecedence]
            : upgradeReason
              ? [upgradeReason]
              : undefined,
      }
    );
    if (event.action !== 'skip') Object.assign(resolved, event.value);
    return facts;
  });
}

/** Raw main/spec model and effort deltas, with null for removed leaves; use settingsProvenance for privacy-safe logs. */
export function modelPreferenceChanges(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined,
  source: SettingsProvenanceFact['source']
) {
  const values = Object.fromEntries(
    SESSION_KEYS.filter((key) => !Object.is(before?.[key], after?.[key])).map(
      (key) => [key, after?.[key] ?? null]
    )
  );
  return modelFacts(values, { before, source });
}

/** Raw applied main/spec legacy-upgrade deltas; redact with settingsProvenance before logging. */
export function modelUpgradeFacts(
  before: Record<string, unknown> | undefined,
  after: Record<string, unknown> | undefined
): SettingsProvenanceFact[] {
  return modelPreferenceChanges(before, after, SettingsProvenanceSource.Runtime)
    .filter(
      (fact) => !fact.setting.endsWith('Effort') || fact.previous !== undefined
    )
    .map((fact) => ({
      ...fact,
      reason: [
        fact.setting.endsWith('Effort')
          ? SettingsProvenanceReason.ReasoningClamped
          : SettingsProvenanceReason.LegacyUpgrade,
      ],
    }));
}
