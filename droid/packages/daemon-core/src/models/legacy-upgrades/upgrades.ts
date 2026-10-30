import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { MetaError, Metric, Metrics } from '@factory/logging';
import {
  dedupeModelIds,
  getLegacyModelStatus,
  isDroidCoreModel,
  resolveLegacyModelAutoUpgrade,
} from '@factory/utils/llm';
import {
  missionWorkerRoleModelKey,
  missionWorkerRoleReasoningKey,
  subagentModelKey,
  subagentReasoningKey,
  type MissionWorkerRole,
  type SubagentTier,
} from '@factory/utils/settings';

import { LegacyModelUpgradePhase, LegacyModelUpgradeSlot } from './enums';

import type { LegacyModelUpgrade, LegacyModelUpgradeCatalog } from './types';
import type { GeneralSettings, Settings } from '@factory/common/settings';
import type {
  ModelID,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import type {
  LegacyModelUpgradeLayerProvider,
  SettingsHierarchyLevel,
} from '@factory/runtime/settings';

interface SlotDefinition {
  slot: LegacyModelUpgradeSlot;
  readModel: (general: GeneralSettings | undefined) => string | undefined;
  readEffort: (
    general: GeneralSettings | undefined
  ) => ReasoningEffort | undefined;
  buildPatch: (
    modelId: string,
    effort: ReasoningEffort | undefined
  ) => GeneralSettings;
  /**
   * Extra filter on replacement candidates, for slots that only hold one
   * kind of model. A rejected successor is skipped, so an older accepted one
   * can still win.
   */
  acceptsReplacement?: (modelId: string) => boolean;
}

function missionWorkerSlot(
  slot: LegacyModelUpgradeSlot,
  role: MissionWorkerRole
): SlotDefinition {
  const modelKey = missionWorkerRoleModelKey(role);
  const reasoningKey = missionWorkerRoleReasoningKey(role);
  return {
    slot,
    readModel: (general) => general?.missionModelSettings?.[modelKey],
    readEffort: (general) => general?.missionModelSettings?.[reasoningKey],
    buildPatch: (modelId, effort) => ({
      missionModelSettings: {
        [modelKey]: modelId,
        ...(effort !== undefined ? { [reasoningKey]: effort } : {}),
      },
    }),
  };
}

function subagentSlot(
  slot: LegacyModelUpgradeSlot,
  tier: SubagentTier
): SlotDefinition {
  const modelKey = subagentModelKey(tier);
  const reasoningKey = subagentReasoningKey(tier);
  return {
    slot,
    readModel: (general) => general?.subagentModelSettings?.[modelKey],
    readEffort: (general) => general?.subagentModelSettings?.[reasoningKey],
    buildPatch: (modelId, effort) => ({
      subagentModelSettings: {
        [modelKey]: modelId,
        ...(effort !== undefined ? { [reasoningKey]: effort } : {}),
      },
    }),
  };
}

const SLOT_DEFINITIONS: readonly SlotDefinition[] = [
  {
    slot: LegacyModelUpgradeSlot.Session,
    readModel: (general) => general?.sessionDefaultSettings?.model,
    readEffort: (general) => general?.sessionDefaultSettings?.reasoningEffort,
    buildPatch: (modelId, effort) => ({
      sessionDefaultSettings: {
        model: modelId,
        ...(effort !== undefined ? { reasoningEffort: effort } : {}),
      },
    }),
  },
  {
    slot: LegacyModelUpgradeSlot.SpecMode,
    readModel: (general) => general?.sessionDefaultSettings?.specModeModel,
    readEffort: (general) =>
      general?.sessionDefaultSettings?.specModeReasoningEffort,
    buildPatch: (modelId, effort) => ({
      sessionDefaultSettings: {
        specModeModel: modelId,
        ...(effort !== undefined ? { specModeReasoningEffort: effort } : {}),
      },
    }),
  },
  {
    slot: LegacyModelUpgradeSlot.MissionOrchestrator,
    readModel: (general) => general?.missionOrchestratorModel,
    readEffort: (general) => general?.missionOrchestratorReasoningEffort,
    buildPatch: (modelId, effort) => ({
      missionOrchestratorModel: modelId,
      ...(effort !== undefined
        ? { missionOrchestratorReasoningEffort: effort }
        : {}),
    }),
  },
  missionWorkerSlot(LegacyModelUpgradeSlot.MissionWorker, 'worker'),
  missionWorkerSlot(
    LegacyModelUpgradeSlot.MissionValidator,
    'validationWorker'
  ),
  subagentSlot(LegacyModelUpgradeSlot.SubagentLight, 'light'),
  subagentSlot(LegacyModelUpgradeSlot.SubagentMedium, 'medium'),
  subagentSlot(LegacyModelUpgradeSlot.SubagentHeavy, 'heavy'),
  {
    slot: LegacyModelUpgradeSlot.Compaction,
    readModel: (general) => general?.compactionModel,
    readEffort: () => undefined,
    buildPatch: (modelId) => ({ compactionModel: modelId }),
  },
  {
    slot: LegacyModelUpgradeSlot.DroidCore,
    readModel: (general) => general?.droidCoreModel,
    readEffort: () => undefined,
    buildPatch: (modelId) => ({ droidCoreModel: modelId }),
    acceptsReplacement: isDroidCoreModel,
  },
];

function readUserGeneral(
  hierarchy: readonly SettingsHierarchyLevel[]
): GeneralSettings | undefined {
  return hierarchy.find((entry) => entry.level === SettingsLevel.User)?.settings
    .general;
}

/**
 * User-level only, like the warning's own reads: a repository's settings
 * must not be able to pin everyone who opens it onto a superseded model.
 */
function readUserLegacyModelOverrides(
  hierarchy: readonly SettingsHierarchyLevel[]
): string[] {
  return dedupeModelIds(readUserGeneral(hierarchy)?.legacyModelOverrides ?? []);
}

/**
 * The single upgrade decision for one configured model, shared by saved
 * defaults, session creation, and forks. The replacement must be enabled in
 * the enterprise-filtered catalog; reasoning effort is kept when the
 * replacement supports it, otherwise reset to the replacement's default.
 */
export function resolveLegacyModelUpgrade({
  modelId,
  reasoningEffort,
  legacyModelOverrides,
  catalog,
}: {
  modelId: string;
  reasoningEffort: ReasoningEffort | undefined;
  legacyModelOverrides: readonly string[];
  catalog: LegacyModelUpgradeCatalog;
}):
  | { toModelId: ModelID; reasoningEffort: ReasoningEffort | undefined }
  | undefined {
  const toModelId = resolveLegacyModelAutoUpgrade({
    modelId,
    legacyModelOverrides,
    isReplacementSelectable: catalog.isSelectable,
  });
  if (!toModelId) return undefined;
  return {
    toModelId,
    reasoningEffort:
      reasoningEffort === undefined
        ? undefined
        : catalog.clampReasoningEffort(toModelId, reasoningEffort),
  };
}

/**
 * Cheap pre-check so callers only pay for catalog resolution (feature flags,
 * region, policy) when some model could actually be upgraded.
 */
export function hasLegacyModelCandidate(
  modelIds: readonly (string | undefined)[],
  legacyModelOverrides: readonly string[]
): boolean {
  return modelIds.some(
    (modelId) =>
      modelId !== undefined &&
      !legacyModelOverrides.includes(modelId) &&
      getLegacyModelStatus(modelId).legacy
  );
}

/** Upgrades for every model slot in a general-settings object. */
export function resolveLegacyModelUpgradesForGeneral({
  general,
  legacyModelOverrides,
  catalog,
}: {
  general: GeneralSettings | undefined;
  legacyModelOverrides: readonly string[];
  catalog: LegacyModelUpgradeCatalog;
}): LegacyModelUpgrade[] {
  const upgrades: LegacyModelUpgrade[] = [];
  for (const definition of SLOT_DEFINITIONS) {
    const fromModelId = definition.readModel(general);
    if (fromModelId === undefined) continue;
    const { acceptsReplacement } = definition;
    const upgrade = resolveLegacyModelUpgrade({
      modelId: fromModelId,
      reasoningEffort: definition.readEffort(general),
      legacyModelOverrides,
      catalog: acceptsReplacement
        ? {
            ...catalog,
            isSelectable: (modelId) =>
              acceptsReplacement(modelId) && catalog.isSelectable(modelId),
          }
        : catalog,
    });
    if (!upgrade) continue;
    upgrades.push({
      slot: definition.slot,
      fromModelId,
      toModelId: upgrade.toModelId,
      reasoningEffort: upgrade.reasoningEffort,
    });
  }
  return upgrades;
}

/** Model ids configured in a general-settings object, for the pre-check. */
export function readLegacyModelSlotValues(
  general: GeneralSettings | undefined
): (string | undefined)[] {
  return SLOT_DEFINITIONS.map((definition) => definition.readModel(general));
}

function definitionFor(slot: LegacyModelUpgradeSlot): SlotDefinition {
  const definition = SLOT_DEFINITIONS.find(
    (candidate) => candidate.slot === slot
  );
  if (!definition) {
    throw new MetaError('Unknown legacy model slot', { key: slot });
  }
  return definition;
}

function mergeGeneralPatch(
  base: GeneralSettings,
  patch: GeneralSettings
): GeneralSettings {
  return {
    ...base,
    ...patch,
    ...(patch.sessionDefaultSettings
      ? {
          sessionDefaultSettings: {
            ...base.sessionDefaultSettings,
            ...patch.sessionDefaultSettings,
          },
        }
      : {}),
    ...(patch.missionModelSettings
      ? {
          missionModelSettings: {
            ...base.missionModelSettings,
            ...patch.missionModelSettings,
          },
        }
      : {}),
    ...(patch.subagentModelSettings
      ? {
          subagentModelSettings: {
            ...base.subagentModelSettings,
            ...patch.subagentModelSettings,
          },
        }
      : {}),
  };
}

/** Overlay upgrades onto merged general settings (for returned defaults). */
export function applyLegacyModelUpgradesToGeneral(
  general: GeneralSettings | undefined,
  upgrades: readonly LegacyModelUpgrade[]
): GeneralSettings | undefined {
  if (upgrades.length === 0) return general;
  let next: GeneralSettings = general ?? {};
  for (const upgrade of upgrades) {
    next = mergeGeneralPatch(
      next,
      definitionFor(upgrade.slot).buildPatch(
        upgrade.toModelId,
        upgrade.reasoningEffort
      )
    );
  }
  return next;
}

/** Whether any saved default is a legacy model the user has not kept. */
export function hasLegacyModelDefaultCandidate({
  hierarchy,
  general,
}: {
  hierarchy: readonly SettingsHierarchyLevel[];
  general: GeneralSettings | undefined;
}): boolean {
  return hasLegacyModelCandidate(
    readLegacyModelSlotValues(general),
    readUserLegacyModelOverrides(hierarchy)
  );
}

/**
 * The settings-hierarchy layer that replaces every configured legacy model
 * with its current-generation successor. Empty unless the org policy is
 * authoritative: a provisional or degraded policy could admit a replacement
 * the enterprise actually blocks. `getCatalog` receives the hierarchy merged
 * without this layer, so custom models and model policy match the resolution.
 */
export function createLegacyModelUpgradeLayerProvider(
  getCatalog: (settings: Settings) => LegacyModelUpgradeCatalog
): LegacyModelUpgradeLayerProvider {
  return ({ hierarchy, settings, isOrgPolicyAuthoritative }) => {
    const general = settings.general;
    if (
      !isOrgPolicyAuthoritative ||
      !hasLegacyModelDefaultCandidate({ hierarchy, general })
    ) {
      return undefined;
    }
    const upgrades = resolveLegacyModelUpgradesForGeneral({
      general,
      legacyModelOverrides: readUserLegacyModelOverrides(hierarchy),
      catalog: getCatalog(settings),
    });
    if (upgrades.length === 0) return undefined;
    return { general: applyLegacyModelUpgradesToGeneral({}, upgrades) };
  };
}

export function reportLegacyModelUpgrades({
  upgrades,
  phase,
  surface,
}: {
  upgrades: readonly LegacyModelUpgrade[];
  phase: LegacyModelUpgradePhase;
  surface: string;
}): void {
  for (const upgrade of upgrades) {
    Metrics.addToCounter(Metric.LEGACY_MODEL_AUTO_UPGRADE_COUNT, 1, {
      legacyModelSlot: upgrade.slot,
      modelId: upgrade.fromModelId,
      replacementModelId: upgrade.toModelId,
      phase,
      surface,
    });
  }
}
