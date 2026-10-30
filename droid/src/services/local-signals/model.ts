import {
  DYNAMIC_CONFIG_SCHEMAS,
  FactoryFeatureFlags,
  LOCAL_SIGNALS_CLASSIFIER,
} from '@factory/common/feature-flags';
import { getDynamicConfig, getFlag } from '@factory/runtime/feature-flags';
import {
  getLLMConfig,
  LOCAL_SIGNALS_CLASSIFIER_MODEL_PREFERENCE,
  resolveModelId as resolveBuiltInModelId,
  selectClassifierModel,
} from '@factory/utils/llm';
import {
  resolveRubricMultipleArtifacts as resolveRubricMultipleArtifactsWithOverrides,
  resolveRubricToolPayloads as resolveRubricToolPayloadsWithOverrides,
  withIssueTrackerContext as withIssueTrackerContextPrefix,
} from '@factory/utils/signals';

import { isModelAllowed } from '@/models/availability';
import { LOCAL_SIGNALS_TRIGGER_DEFINITIONS } from '@/services/local-signals/constants';
import { ClassifierSkipReason } from '@/services/local-signals/enums';
import type {
  ClassifierModelResolution,
  LocalSignalsRubric,
} from '@/services/local-signals/types';
import { getSettingsService } from '@/services/SettingsService';
import { resolveModelId } from '@/utils/modelResolution';

import type { LocalSignalsTriggerReason } from '@factory/common/api/v0/local-signals';
import type { DynamicConfigTypes } from '@factory/common/feature-flags';
import type { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

type ClassifierConfig = DynamicConfigTypes[typeof LOCAL_SIGNALS_CLASSIFIER];

function readClassifierConfig(): ClassifierConfig {
  // The backend serves the resolved value under this legacy transport key; it
  // does not fetch a same-named Statsig Dynamic Config.
  const schema = DYNAMIC_CONFIG_SCHEMAS[LOCAL_SIGNALS_CLASSIFIER];
  const parsed = schema.safeParse(getDynamicConfig(LOCAL_SIGNALS_CLASSIFIER));
  return parsed.success ? parsed.data : schema.parse({});
}

/**
 * Whether the localSignals classifier should run for this org, computed
 * server-side as the Statsig rollout gate AND the org opt-in. Defaults to
 * `false` when the config is missing (e.g. flags not yet fetched), so the
 * billed classification call never fires for non-enabled orgs.
 */
export function isLocalSignalsClassificationEnabled(): boolean {
  return readClassifierConfig().enabled;
}

/**
 * Add trusted org context after transcript truncation, leaving the window
 * untouched. The tracker comes from the served classifier config; the shared
 * helper owns the wording so signals-async sends the same context.
 */
export function withIssueTrackerContext(content: string): string {
  if (!getFlag(FactoryFeatureFlags.LocalSignalsIssueTrackerContext))
    return content;
  return withIssueTrackerContextPrefix(
    content,
    readClassifierConfig().issueTracker
  );
}

/**
 * Friction and expertise roll out independently and default off. Other rubrics
 * retain their existing eligibility. The caller must also enforce
 * {@link isLocalSignalsClassificationEnabled} before running any rubric.
 */
export function isLocalSignalsRubricEnabled(rubricId: string): boolean {
  if (rubricId === 'friction') {
    return getFlag(FactoryFeatureFlags.LocalSignalsFriction);
  }
  if (rubricId === 'expertise') {
    return getFlag(FactoryFeatureFlags.LocalSignalsExpertise);
  }
  return true;
}

/**
 * Whether the backend accepts this trigger. A trigger that declares
 * `requiresBackendSupport` fires only when the served config lists it in
 * `supportedTriggers`; a backend that predates the list serves none, so the
 * trigger stays off there.
 */
export function isLocalSignalsTriggerSupported(
  triggerReason: LocalSignalsTriggerReason
): boolean {
  if (
    !LOCAL_SIGNALS_TRIGGER_DEFINITIONS[triggerReason].requiresBackendSupport
  ) {
    return true;
  }
  return readClassifierConfig().supportedTriggers.includes(triggerReason);
}

/**
 * Whether this rubric runs on this trigger. A rubric listed in the org config's
 * `triggers` map runs on exactly the listed triggers, which may include
 * triggers outside its compiled-in defaults (e.g. `session_end`); `[]` turns
 * it off. A rubric absent from the map keeps its compiled-in triggers. The
 * caller must still enforce {@link isLocalSignalsRubricEnabled}, so the map
 * never bypasses a rollout gate.
 */
export function isLocalSignalsRubricTargeted({
  rubric,
  triggerReason,
}: {
  rubric: Pick<LocalSignalsRubric, 'rubricId' | 'triggers'>;
  triggerReason: LocalSignalsTriggerReason;
}): boolean {
  const { triggers } = readClassifierConfig();
  // Keys come from remote config; ignore inherited keys like `constructor`.
  if (!Object.hasOwn(triggers, rubric.rubricId)) {
    return rubric.triggers.includes(triggerReason);
  }
  return triggers[rubric.rubricId].includes(triggerReason);
}

/**
 * Whether this rubric's window is serialized with tool payloads: the org's
 * `toolPayloads` entry for the rubric when present, else the compiled-in
 * setting. Payload exposure raises classifier input and trades precision for
 * recall, so it can be switched per rubric without a CLI release.
 */
export function resolveRubricToolPayloads(
  rubric: Pick<LocalSignalsRubric, 'rubricId' | 'serializeWithToolPayloads'>
): boolean {
  return resolveRubricToolPayloadsWithOverrides(
    rubric,
    readClassifierConfig().toolPayloads
  );
}

/**
 * Whether this rubric's pass asks for and parses the multi-artifact arrays
 * (`additionalPrs` / `additionalTickets`): the org's `multipleArtifacts`
 * entry for the rubric when present, else the compiled-in setting. The arrays
 * change the prompt and the persisted shape, so they can be switched off per
 * rubric without a CLI release if they misbehave on some org's sessions.
 */
export function resolveRubricMultipleArtifacts(
  rubric: Pick<LocalSignalsRubric, 'rubricId' | 'multipleArtifacts'>
): boolean {
  return resolveRubricMultipleArtifactsWithOverrides(
    rubric,
    readClassifierConfig().multipleArtifacts
  );
}

/**
 * The configured effort when the built-in model supports it. A typo, an effort
 * the model lacks, or a custom model yields `undefined` so the request floors
 * the effort instead of sending one the provider may reject.
 */
function resolveSupportedEffort(
  effort: string,
  modelId: string
): ReasoningEffort | undefined {
  if (!effort) return undefined;
  const builtInModelId = resolveBuiltInModelId(modelId);
  if (!builtInModelId) return undefined;
  return getLLMConfig({
    modelId: builtInModelId,
  }).reasoningEffort.supported.find((supported) => supported === effort);
}

/**
 * The model and reasoning effort the localSignals classifier runs on: the
 * server-served classifier config's model and effort (the org's
 * `local_signals_config_v0` Dynamic Config) when the model resolves and this
 * user's model policy allows it, otherwise the first
 * {@link LOCAL_SIGNALS_CLASSIFIER_MODEL_PREFERENCE} entry this user's policy
 * allows, with its pinned effort, chosen by the ladder rule shared with
 * signals-async. The configured effort never applies to a fallback model, since
 * supported efforts differ per model. Checking policy here keeps a blocked
 * configured model from sending requests the proxy is guaranteed to reject. A
 * fallback carries `fallbackReason`, why the configured model was not used.
 * Yields a `skipReason` when neither is usable; it never falls back to the
 * user's chat model, so the classifier cannot bill a frontier model.
 *
 * Returns the full resolution (not just the id) so the caller can thread a
 * BYOK custom model's advertised output cap through.
 */
export async function resolveClassifierModel(): Promise<ClassifierModelResolution> {
  const { model, reasoningEffort } = readClassifierConfig();
  if (model) {
    const configured = await resolveModelId(model);
    if (
      configured.exists &&
      getSettingsService().validateModelAccess(configured.modelId).allowed
    ) {
      const effort = resolveSupportedEffort(
        reasoningEffort,
        configured.modelId
      );
      return effort
        ? { model: configured, reasoningEffort: effort }
        : { model: configured };
    }
  }
  const reason = model
    ? ClassifierSkipReason.CLASSIFIER_UNAVAILABLE
    : ClassifierSkipReason.NO_CLASSIFIER;
  const disallowed = new Set(
    LOCAL_SIGNALS_CLASSIFIER_MODEL_PREFERENCE.filter(
      (entry) => !isModelAllowed(entry.modelId)
    ).map((entry) => entry.modelId)
  );
  const fallback = selectClassifierModel(
    LOCAL_SIGNALS_CLASSIFIER_MODEL_PREFERENCE,
    disallowed
  );
  if (fallback) {
    return {
      model: { modelId: fallback.modelId, customModel: null, exists: true },
      reasoningEffort: fallback.reasoningEffort,
      fallbackReason: reason,
    };
  }
  return { skipReason: reason };
}

/**
 * The rubric variant key from the server-served classifier config (the org's
 * `local_signals_config_v0` Dynamic Config). Empty when the config assigns
 * none; `resolveRubricSet` then uses the default rubric.
 */
export function resolveClassifierRubricVariant(): string {
  return readClassifierConfig().rubric;
}
