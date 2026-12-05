import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as path from 'path';

import { OutputStyle } from '@factory/common/cli';
import {
  DEFAULT_MAX_DAEMON_SESSIONS,
  FactoryFeatureFlags,
  MAX_DAEMON_SESSIONS,
} from '@factory/common/feature-flags';
import {
  CURRENT_COMPACTION_MODEL,
  type CustomModel,
  DEFAULT_GENERAL_SETTINGS,
  DEFAULT_WORKTREE_AUTO_DELETE_LIMIT,
  type GeneralSettings,
  GeneralSettingsSchema,
  LEGACY_FACTORY_DEFAULT_COMPACTION_MODEL,
  type MissionModelSettings,
  type RoutedModelVisibilityPolicy,
  type SessionDefaultSettings,
  SubagentAutonomyLevel,
  type SubagentModelSettings,
} from '@factory/common/settings';
import {
  type DaemonGetDefaultSettingsResult,
  DaemonGetDefaultSettingsResultSchema,
  type DaemonSessionDefaultsManagementMap,
  type DaemonUpdateSessionDefaultsRequestParams,
  type DaemonUpdateSessionDefaultsResult,
  recordModelProviderChoices,
} from '@factory/droid-sdk-core/protocol/daemon';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { AnthropicConversationCacheMode } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getCachedPremBaseHost } from '@factory/runtime/auth';
import { getFlag, readDynamicConfig } from '@factory/runtime/feature-flags';
import {
  buildOutputStyleCatalog,
  canLatestModelAliasUseCustomModel,
  isBuiltInOutputStyle,
  outputStyleOriginRequiresFolderTrust,
  shouldSyncCloudConfig,
  shouldPullCloudItems,
  findHooksDisabledLevel,
  mergeHierarchyWithChain,
  resolveChatGptPlanDefaultModel,
  resolveSessionDefaultSettings,
  SettingsManager,
  SettingsOrigin,
  allowsSubagentModelOverrides,
  getImageModelCatalog,
  getPolicyAllowedSubagentSetting,
  isObjectRecord,
  waitForConnectedModelProvidersSync,
  type SettingsHierarchyLevel,
} from '@factory/runtime/settings';
import { expandTilde } from '@factory/runtime/shell';
import {
  findProjectFactoryWithinGit,
  getUserFactoryDir,
  resolveSpecSaveDirectory,
} from '@factory/runtime/spec-paths';
import {
  deriveAutonomyMode,
  getAllowedAutonomyLevels,
  resolveInteractionSettingsWithLegacyFallback,
  resolveLegacyCompatibleAutonomyMode,
} from '@factory/utils/autonomy';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import {
  dedupeModelIds,
  FUSION_PRESET,
  getLegacyModelStatus,
  isAvailableInCLI,
  isCustomModelID,
  isDroidCoreModel,
  isLatestModelAlias,
  isRouterModel,
  MISSION_ORCHESTRATOR_MODEL,
  resolveAirgapStartingModel,
  resolveDefaultCoreModel,
  resolveDefaultFactoryModel,
  resolveFirstAllowedModel,
  resolveModelId,
  resolveRouterModelFallback,
} from '@factory/utils/llm';
import {
  findCustomModel,
  getCustomModelCatalogId,
  isRecognizedModelId,
  resolveCanonicalModelIdForRead,
  resolveHardDeprecatedModelFallbackCore,
  resolveLatestModelAliasForRead,
  resolveSelectableModel,
} from '@factory/utils/models';
import { validateModelAccess } from '@factory/utils/models/policy';
import {
  MISSION_SETTING_KEYS,
  MISSION_WORKER_ROLES,
  missionWorkerRoleModelKey,
  missionWorkerRoleReasoningKey,
  resolveRoutedModelVisibility,
  SUBAGENT_INHERIT_MODEL,
  SUBAGENT_SETTING_KEYS,
  SUBAGENT_TIERS,
  subagentModelKey,
  subagentReasoningKey,
} from '@factory/utils/settings';

import {
  resolveDaemonModelCatalog,
  resolveOrganizationAutoModelCandidates,
} from '../models/catalog';
import {
  applyLegacyModelUpgradesToGeneral,
  hasLegacyModelCandidate,
  hasLegacyModelDefaultCandidate,
  resolveLegacyModelUpgrade,
  resolveLegacyModelUpgradesForGeneral,
} from '../models/legacy-upgrades';
import { getApiClient } from '../services/ApiClient';
import { refreshDaemonSettingsRead } from './settings-read';

import type { SessionRuntimeSettings } from '../droid/types';
import type { LegacyModelUpgradeCatalog } from '../models/legacy-upgrades';

// Each org policy load may take up to 15s, and an org that blocks the
// replacement keeps the legacy default anyway, so the defaults read gives up
// well before that and serves the non-upgraded defaults.
const LEGACY_DEFAULTS_ORG_POLICY_WAIT_MS = 5_000;

const subagentAutonomyLevelByValue = {
  high: SubagentAutonomyLevel.High,
  inherit: SubagentAutonomyLevel.Inherit,
  low: SubagentAutonomyLevel.Low,
  medium: SubagentAutonomyLevel.Medium,
  off: SubagentAutonomyLevel.Off,
};

type AnnotatedAvailableModel = NonNullable<
  DaemonGetDefaultSettingsResult['availableModels']
>[number];

const SESSION_DEFAULT_FIELD_ENTRIES = [
  ['modelId', 'model'],
  ['reasoningEffort', 'reasoningEffort'],
  ['interactionMode', 'interactionMode'],
  ['autonomyLevel', 'autonomyLevel'],
  ['autonomyMode', 'autonomyMode'],
  ['specModeModelId', 'specModeModel'],
  ['specModeReasoningEffort', 'specModeReasoningEffort'],
] as const satisfies readonly (readonly [
  keyof DaemonSessionDefaultsManagementMap,
  keyof SessionDefaultSettings,
])[];

const MANAGED_SETTINGS_LEVELS = new Set<SettingsLevel>([
  SettingsLevel.Runtime,
  SettingsLevel.Folder,
  SettingsLevel.Project,
]);

const SESSION_DEFAULT_PRECEDENCE: Record<SettingsLevel, number> = {
  [SettingsLevel.Runtime]: 0,
  [SettingsLevel.Folder]: 1,
  [SettingsLevel.Project]: 2,
  [SettingsLevel.User]: 3,
  [SettingsLevel.Org]: 4,
  [SettingsLevel.Dynamic]: 5,
  [SettingsLevel.BuiltIn]: 6,
};

function isManagedSource(level: SettingsLevel | null): boolean {
  return level !== null && MANAGED_SETTINGS_LEVELS.has(level);
}

function getSourceByPrecedence(
  hierarchy: SettingsHierarchyLevel[],
  hasValue: (entry: SettingsHierarchyLevel) => boolean
): SettingsHierarchyLevel | null {
  let winner: SettingsHierarchyLevel | null = null;
  let winnerPrecedence = Number.MAX_SAFE_INTEGER;
  for (const entry of hierarchy) {
    if (!hasValue(entry)) continue;
    const precedence =
      SESSION_DEFAULT_PRECEDENCE[entry.level] ?? Number.MAX_SAFE_INTEGER;
    if (precedence < winnerPrecedence) {
      winner = entry;
      winnerPrecedence = precedence;
    }
  }
  return winner;
}

function toManagementInfo(source: SettingsHierarchyLevel | null) {
  return {
    disabled: isManagedSource(source?.level ?? null),
    source: source?.level ?? null,
    folderPath: source?.folderPath,
  };
}

function toManagedControlInfo(source: SettingsHierarchyLevel | null) {
  return {
    disabled:
      source?.level === SettingsLevel.Org ||
      isManagedSource(source?.level ?? null),
    source: source?.level ?? null,
    folderPath: source?.folderPath,
  };
}

function getManagedControlSource(
  hierarchy: SettingsHierarchyLevel[],
  hasValue: (entry: SettingsHierarchyLevel) => boolean
): SettingsHierarchyLevel | null {
  return hierarchy.find(hasValue) ?? null;
}

/** Only org rows carry the policy; `undefined` is the org default (off). */
function readOrgRoutedModelVisibility(
  hierarchy: SettingsHierarchyLevel[]
): RoutedModelVisibilityPolicy | undefined {
  return hierarchy.find(
    (entry) =>
      entry.level === SettingsLevel.Org &&
      entry.settings.general?.routedModelVisibilityPolicy !== undefined
  )?.settings.general?.routedModelVisibilityPolicy;
}

function buildManagementMap({
  resolvedHierarchy,
  resolvedGeneral,
  availableImageGenerationModelIds,
  routedModelVisibilityUsersChoose,
}: {
  resolvedHierarchy: SettingsHierarchyLevel[];
  resolvedGeneral: GeneralSettings;
  availableImageGenerationModelIds: readonly string[];
  /** Whether the resolved org policy hands the pick toggle to the user. */
  routedModelVisibilityUsersChoose: boolean;
}): DaemonSessionDefaultsManagementMap {
  // The upgrade layer restates a value another level owns and must not lock
  // the picker as a runtime overlay would.
  const hierarchy = resolvedHierarchy.filter(
    (entry) => entry.origin !== SettingsOrigin.LegacyModelUpgrade
  );
  const management: DaemonSessionDefaultsManagementMap = {};
  for (const [responseKey, settingsKey] of SESSION_DEFAULT_FIELD_ENTRIES) {
    const source = getSourceByPrecedence(
      hierarchy,
      (entry) =>
        entry.settings.general?.sessionDefaultSettings?.[settingsKey] !==
        undefined
    );
    management[responseKey] = toManagementInfo(source);
  }
  for (const responseKey of [
    'compactionTokenLimit',
    'compactionTokenLimitPerModel',
    'compactionModel',
    'compactionThresholdCheckEnabled',
    'specSaveDir',
    'worktreeDirectory',
    'worktreeAutoDeleteLimit',
    'subagentAutonomyLevel',
  ] as const) {
    const source =
      hierarchy.find(
        (entry) => entry.settings.general?.[responseKey] !== undefined
      ) ?? null;
    management[responseKey] = toManagementInfo(source);
  }
  management.cloudSessionSync = toManagedControlInfo(
    getManagedControlSource(
      hierarchy,
      (entry) => entry.settings.general?.cloudSessionSync !== undefined
    )
  );
  management.cloudConfigSync = toManagedControlInfo(
    getManagedControlSource(
      hierarchy,
      (entry) => entry.settings.general?.cloudConfigSync === false
    )
  );
  management.cloudItemPull = toManagedControlInfo(
    getManagedControlSource(
      hierarchy,
      (entry) => entry.settings.general?.cloudItemPull === false
    )
  );
  // The org policy owns the pick unless it hands the choice to users, and
  // its default (nothing stored) is an org "off", so the toggle reads as
  // org-managed even when no org row names it.
  management.routedModelVisibilityEnabled = routedModelVisibilityUsersChoose
    ? toManagedControlInfo(
        getManagedControlSource(
          hierarchy,
          (entry) => entry.settings.general?.showRoutedModel !== undefined
        )
      )
    : { disabled: true, source: SettingsLevel.Org };
  for (const key of [
    'includeCoAuthoredByDroid',
    'enableDroidShield',
    'outputStyle',
    'anthropicConversationCacheMode',
  ] as const) {
    management[key] = toManagedControlInfo(
      getManagedControlSource(
        hierarchy,
        (entry) => entry.settings.general?.[key] !== undefined
      )
    );
  }
  // Under managed-only hooks the resolver drops every non-org hooks section,
  // so a user toggle would be written and ignored.
  const managedHooksOnly = hierarchy.some(
    (entry) =>
      entry.level === SettingsLevel.Org &&
      entry.settings.general?.allowManagedHooksOnly === true
  );
  // An org `false` controls only org hooks, so it leaves the toggle to the user.
  management.hooksDisabled = managedHooksOnly
    ? { disabled: true, source: SettingsLevel.Org }
    : toManagedControlInfo(findHooksDisabledLevel(hierarchy) ?? null);
  // Soft default like the mission orchestrator model: an org value is a
  // default the user may override, so it does not disable the picker.
  management.imageGenerationModel = toManagementInfo(
    getSourceByPrecedence(hierarchy, (entry) =>
      availableImageGenerationModelIds.some(
        (id) => id === entry.settings.general?.imageGenerationModel
      )
    )
  );
  // Expose canonical management ownership through the pre-existing wire field.
  management.compactionModelMode = management.compactionModel;
  const subagent: NonNullable<DaemonSessionDefaultsManagementMap['subagent']> =
    {};
  const subagentOverridesAllowed = allowsSubagentModelOverrides(hierarchy);
  for (const key of SUBAGENT_SETTING_KEYS) {
    // A locked org tier wins the generic merge, so it locks the picker too.
    subagent[key] = subagentOverridesAllowed
      ? toManagementInfo(
          getSourceByPrecedence(
            hierarchy,
            (entry) =>
              entry.settings.general !== undefined &&
              getPolicyAllowedSubagentSetting(
                entry.settings.general,
                key,
                resolvedGeneral
              ) !== undefined
          )
        )
      : toManagedControlInfo(
          getManagedControlSource(
            hierarchy,
            (entry) =>
              entry.settings.general?.subagentModelSettings?.[key] !== undefined
          )
        );
  }
  management.subagent = subagent;

  const mission: NonNullable<DaemonSessionDefaultsManagementMap['mission']> =
    {};
  mission.orchestratorModel = toManagementInfo(
    getSourceByPrecedence(
      hierarchy,
      (entry) => entry.settings.general?.missionOrchestratorModel !== undefined
    )
  );
  mission.orchestratorReasoningEffort = toManagementInfo(
    getSourceByPrecedence(
      hierarchy,
      (entry) =>
        entry.settings.general?.missionOrchestratorReasoningEffort !== undefined
    )
  );
  for (const key of MISSION_SETTING_KEYS) {
    const source = getSourceByPrecedence(
      hierarchy,
      (entry) =>
        entry.settings.general?.missionModelSettings?.[key] !== undefined
    );
    mission[key] = toManagementInfo(source);
  }
  management.mission = mission;
  return management;
}

/**
 * Read from the user level only: a repository's settings must not widen
 * which organizations' local sessions this machine lists.
 */
function readUserSessionVisibleOrganizationIds(
  hierarchy: SettingsHierarchyLevel[]
): string[] | undefined {
  return hierarchy.find((entry) => entry.level === SettingsLevel.User)?.settings
    .general?.sessionVisibleOrganizationIds;
}

const REASONING_EFFORTS: ReadonlySet<unknown> = new Set(
  Object.values(ReasoningEffort)
);

function clampReasoningForModel(
  availableModels: NonNullable<
    DaemonGetDefaultSettingsResult['availableModels']
  >,
  modelId: string | undefined,
  effort: ReasoningEffort | undefined
): ReasoningEffort | undefined {
  if (effort === undefined) return undefined;
  const model = modelId
    ? availableModels.find((candidate) => candidate.id === modelId)
    : undefined;
  if (model) {
    return model.supportedReasoningEfforts.includes(effort)
      ? effort
      : model.defaultReasoningEffort;
  }
  // Settings are read unvalidated, so the effort can be a value outside the
  // enum. With no model to check it against, it is not one to keep or to
  // write back.
  return REASONING_EFFORTS.has(effort) ? effort : undefined;
}

function legacyModelUpgradeCatalog(
  availableModels: NonNullable<
    DaemonGetDefaultSettingsResult['availableModels']
  >
) {
  return {
    isSelectable: (modelId: string) =>
      availableModels.some((model) => model.id === modelId && !model.disabled),
    clampReasoningEffort: (modelId: string, effort: ReasoningEffort) =>
      clampReasoningForModel(availableModels, modelId, effort),
  } satisfies LegacyModelUpgradeCatalog;
}

/**
 * The user's saved models as the upgrade layer serves them, so an edit that
 * changes only a slot's reasoning effort is checked against the model that
 * slot actually runs, not the legacy model still stored on disk.
 */
function withLegacyModelUpgrades(
  general: GeneralSettings | undefined,
  {
    availableModels,
    acknowledgedModelId,
  }: {
    availableModels: NonNullable<
      DaemonGetDefaultSettingsResult['availableModels']
    >;
    acknowledgedModelId: string | undefined;
  }
): GeneralSettings | undefined {
  const upgrades = resolveLegacyModelUpgradesForGeneral({
    general,
    legacyModelOverrides: dedupeModelIds([
      ...(general?.legacyModelOverrides ?? []),
      ...(acknowledgedModelId === undefined ? [] : [acknowledgedModelId]),
    ]),
    catalog: legacyModelUpgradeCatalog(availableModels),
  });
  return applyLegacyModelUpgradesToGeneral(general, upgrades);
}

/**
 * Mirror the CLI's read of a saved id it does not offer (a retired model the
 * registry still names): an alias spelling of a CLI model starts on that
 * model, anything else on the default.
 */
function resolveKnownModelIdForRead(
  modelId: string,
  defaultModelId: string
): string {
  const canonical = resolveModelId(modelId);
  return canonical !== undefined && isAvailableInCLI(canonical)
    ? canonical
    : defaultModelId;
}

function resolveSelectableModelId(
  modelId: string | undefined,
  availableModels: readonly AnnotatedAvailableModel[],
  options: {
    customModels: readonly CustomModel[] | undefined;
    factoryModelsSelectable: boolean;
    isAliasCustomModelAllowed: (customModel: CustomModel) => boolean;
  }
): string | undefined {
  if (modelId === undefined) return undefined;
  if (availableModels.length === 0) return modelId;
  return resolveSelectableModel(modelId, availableModels, options)?.id;
}

/** Router models are chosen through `current-model`, never pinned. */
function isSupportedCompactionModel(modelId: string): boolean {
  return (
    modelId === CURRENT_COMPACTION_MODEL ||
    isCustomModelID(modelId) ||
    (!isRouterModel(modelId) && isRecognizedModelId(modelId, []))
  );
}

/**
 * `modelId` as the catalog lists it now. A client that fetched the catalog
 * before an upgrade can still send a legacy row by its stored id, which the
 * catalog now replaces with the id that runs the row.
 */
function toListedModelId(
  modelId: string,
  availableModels: readonly AnnotatedAvailableModel[],
  getCustomModels: () => readonly CustomModel[]
): string {
  if (availableModels.some((model) => model.id === modelId)) return modelId;
  const customModels = getCustomModels();
  const customModel = customModels.find((model) => model.id === modelId);
  return customModel
    ? getCustomModelCatalogId(customModel, customModels)
    : modelId;
}

function assertSelectableDefaultModel(
  modelId: string,
  availableModels: readonly AnnotatedAvailableModel[]
): void {
  if (availableModels.length === 0) return;
  const model = availableModels.find((candidate) => candidate.id === modelId);
  if (model && !model.disabled) return;
  throw new MetaError('Model is not available', { modelId });
}

/**
 * The `generate_image` picker state: every registry image model the org
 * model policy admits, plus the resolved choice when it is one of them. A choice
 * naming a model outside that list (removed from the registry, or since
 * disallowed by the org) is reported as unset so clients show the Factory
 * default instead of a value they cannot render.
 *
 * `imageGenerationModelFallback` is what the user gets by clearing their own
 * override: the highest-precedence non-user value the policy admits (the
 * same skip rule the settings resolver applies), else the first available
 * model (Factory order).
 */
function resolveImageGenerationDefaults(
  general: GeneralSettings | undefined,
  hierarchy: SettingsHierarchyLevel[]
): Pick<
  DaemonGetDefaultSettingsResult,
  | 'imageGenerationModel'
  | 'availableImageGenerationModels'
  | 'imageGenerationModelFallback'
> {
  const models = getImageModelCatalog(hierarchy, general ?? {});
  const availableIds = models.map((row) => row.id);
  const isAvailable = (modelId: string | undefined) =>
    availableIds.some((id) => id === modelId);
  const configured = general?.imageGenerationModel;
  const fallbackSource = getSourceByPrecedence(
    hierarchy.filter((entry) => entry.level !== SettingsLevel.User),
    (entry) => isAvailable(entry.settings.general?.imageGenerationModel)
  );
  const fallbackConfigured = availableIds.find(
    (id) => id === fallbackSource?.settings.general?.imageGenerationModel
  );
  const fallbackId = fallbackConfigured ?? availableIds[0];
  return {
    imageGenerationModel: isAvailable(configured) ? configured : undefined,
    availableImageGenerationModels: availableIds.map((id) => ({
      id,
      name: models.find((row) => row.id === id)?.displayName ?? id,
    })),
    imageGenerationModelFallback:
      fallbackId === undefined
        ? undefined
        : {
            id: fallbackId,
            name:
              models.find((row) => row.id === fallbackId)?.displayName ??
              fallbackId,
            source:
              fallbackId === fallbackConfigured
                ? (fallbackSource?.level ?? null)
                : null,
          },
  };
}

/**
 * The org's model for each subagent tier, which clients need even while a
 * user value overrides it, to offer and label the "Org default" choice.
 * None while the org locks its tiers, and a model the policy blocks is left
 * out, as the resolver skips it too.
 * `legacyModelOverrides` is set only under an authoritative org policy, when
 * the hierarchy's upgrade layer moves a legacy tier model to its successor.
 */
function resolveSubagentModelFallbacks(
  hierarchy: SettingsHierarchyLevel[],
  resolvedGeneral: GeneralSettings,
  customModels: CustomModel[],
  availableModels: NonNullable<
    DaemonGetDefaultSettingsResult['availableModels']
  >,
  factoryModelsSelectable: boolean,
  legacyModelOverrides: readonly string[] | undefined
): DaemonGetDefaultSettingsResult['subagentModelFallbacks'] {
  if (!allowsSubagentModelOverrides(hierarchy)) return undefined;
  const orgGeneral = hierarchy.find(
    (entry) => entry.level === SettingsLevel.Org
  )?.settings.general;
  const fallbacks: NonNullable<
    DaemonGetDefaultSettingsResult['subagentModelFallbacks']
  > = {};
  for (const tier of SUBAGENT_TIERS) {
    const modelKey = subagentModelKey(tier);
    const storedOrgModel =
      orgGeneral &&
      getPolicyAllowedSubagentSetting(orgGeneral, modelKey, resolvedGeneral);
    // A latest alias is named by the model it runs now, which policy may hold
    // back from the alias's newest model.
    const pinnedOrgModel =
      storedOrgModel !== undefined && isLatestModelAlias(storedOrgModel)
        ? resolveSelectableModel(storedOrgModel, availableModels, {
            customModels,
            factoryModelsSelectable,
            fallbackToFirstAvailable: false,
            isAliasCustomModelAllowed: (customModel) =>
              canLatestModelAliasUseCustomModel(hierarchy, customModel),
          })?.id
        : storedOrgModel;
    const orgModel =
      pinnedOrgModel !== undefined && legacyModelOverrides !== undefined
        ? (resolveLegacyModelUpgrade({
            modelId: pinnedOrgModel,
            reasoningEffort: undefined,
            legacyModelOverrides,
            catalog: legacyModelUpgradeCatalog(availableModels),
          })?.toModelId ?? pinnedOrgModel)
        : pinnedOrgModel;
    if (
      orgModel !== undefined &&
      orgModel !== SUBAGENT_INHERIT_MODEL &&
      isRecognizedModelId(orgModel, customModels)
    ) {
      fallbacks[modelKey] = {
        id: orgModel,
        name:
          availableModels.find((model) => model.id === orgModel)?.displayName ??
          orgModel,
        source: SettingsLevel.Org,
      };
    }
  }
  return Object.keys(fallbacks).length > 0 ? fallbacks : undefined;
}

/**
 * Custom output styles that apply wherever a session runs. Project and folder
 * styles need the session's folder to be trusted, which the CLI decides, so
 * they are left out rather than offered and then silently ignored. Styles
 * with validation issues cannot be selected and are left out too.
 */
function getAvailableOutputStyles(
  hierarchy: SettingsHierarchyLevel[]
): NonNullable<DaemonGetDefaultSettingsResult['availableOutputStyles']> {
  return buildOutputStyleCatalog(hierarchy).flatMap((entry) => {
    if (
      entry.kind !== 'definition' ||
      outputStyleOriginRequiresFolderTrust(entry.origin)
    ) {
      return [];
    }
    return [
      {
        id: entry.definition.id,
        name: entry.definition.name,
        description: entry.definition.description,
        source: entry.level,
        plugin:
          entry.origin === SettingsOrigin.OrgPlugin ||
          entry.origin === SettingsOrigin.UserPlugin,
      },
    ];
  });
}

/**
 * Daemon (factory-deviations row 199, the user's Q4 and session 39):
 * `orchestratorModel` is the mission orchestrator's model as the runner takes
 * it (saved, else the session's), which an unsaved worker and validator run
 * (SettingsService.getMissionWorkerModel / getMissionValidationWorkerModel),
 * not Factory's built-in CLAUDE_OPUS_5_5 / MISSION_VALIDATION_WORKER_MODEL.
 */
export function resolveMissionModelSettings(
  configuredSettings: MissionModelSettings | undefined,
  orchestratorModel: string | undefined
): Required<MissionModelSettings> {
  const defaults = DEFAULT_GENERAL_SETTINGS.missionModelSettings;
  return {
    workerModel:
      configuredSettings?.workerModel ??
      defaults?.workerModel ??
      orchestratorModel ??
      MISSION_ORCHESTRATOR_MODEL,
    workerReasoningEffort:
      configuredSettings?.workerReasoningEffort ??
      defaults?.workerReasoningEffort ??
      ReasoningEffort.High,
    validationWorkerModel:
      configuredSettings?.validationWorkerModel ??
      defaults?.validationWorkerModel ??
      orchestratorModel ??
      MISSION_ORCHESTRATOR_MODEL,
    validationWorkerReasoningEffort:
      configuredSettings?.validationWorkerReasoningEffort ??
      defaults?.validationWorkerReasoningEffort ??
      ReasoningEffort.High,
    skipScrutiny: configuredSettings?.skipScrutiny ?? false,
    skipUserTesting: configuredSettings?.skipUserTesting ?? false,
  };
}

/**
 * The settings.json edits that record provider choices in choice order. The
 * writer compares values, not key order, so a re-chosen key is removed and
 * appended again to move it to the newest end; keys the cap or validation
 * drops are removed. Sibling choices keep their text and comments.
 */
function modelProviderChoiceEdits(
  stored: unknown,
  updates: Readonly<Record<string, string | null>>
): { path: string[]; value: unknown }[] {
  if (!isObjectRecord(stored)) {
    return [
      {
        path: ['modelProviderChoices'],
        value: recordModelProviderChoices(undefined, updates),
      },
    ];
  }
  const recorded = recordModelProviderChoices(stored, updates);
  const removed = Object.keys(stored).filter(
    (key) => !Object.hasOwn(recorded, key) || Object.hasOwn(updates, key)
  );
  const appended = Object.keys(recorded).filter((key) =>
    Object.hasOwn(updates, key)
  );
  return [
    ...removed.map((key) => ({
      path: ['modelProviderChoices', key],
      value: undefined,
    })),
    ...appended.map((key) => ({
      path: ['modelProviderChoices', key],
      value: recorded[key],
    })),
  ];
}

/**
 * The user's Droid Core model while it is still selectable, plus the model
 * used without a preference, both limited to enabled Droid Core models.
 */
function resolveDroidCoreModelDefaults(
  preference: string | undefined,
  availableModels: readonly AnnotatedAvailableModel[]
): Pick<
  DaemonGetDefaultSettingsResult,
  'droidCoreModel' | 'droidCoreModelFallback'
> {
  const droidCoreModelIds = new Set(
    availableModels
      .filter((model) => !model.disabled && isDroidCoreModel(model.id))
      .map((model) => model.id)
  );
  const droidCoreModelFallback = resolveDefaultCoreModel(droidCoreModelIds);
  return {
    ...(preference !== undefined && droidCoreModelIds.has(preference)
      ? { droidCoreModel: preference }
      : {}),
    ...(droidCoreModelFallback !== undefined ? { droidCoreModelFallback } : {}),
  };
}

async function waitForLegacyDefaultsOrgPolicy(
  settingsManager: SettingsManager
): Promise<boolean> {
  try {
    await withTimeout(
      settingsManager.waitForOrgSettingsHydration(),
      LEGACY_DEFAULTS_ORG_POLICY_WAIT_MS
    );
    return settingsManager.isOrgPolicyAuthoritative();
  } catch (error) {
    if (!isTimeoutError(error)) throw error;
    logWarn('[Daemon] Org policy is still loading; serving legacy defaults', {
      timeout: LEGACY_DEFAULTS_ORG_POLICY_WAIT_MS,
    });
    return false;
  }
}

/**
 * Stored settings as a client can read them. A settings file can hold a value
 * of the wrong type, which is read as the file has it, and a client rejects
 * the whole answer over one such value. That value is left out: an entry of a
 * map or of a list alone, any other value with its field.
 */
function withoutUnreadableValues(
  defaults: Partial<DaemonGetDefaultSettingsResult>
): Partial<DaemonGetDefaultSettingsResult> {
  const answer = { ...defaults };
  const fields = new Set<string>();
  let parsed = DaemonGetDefaultSettingsResultSchema.safeParse(answer);
  if (parsed.success) return defaults;
  while (!parsed.success) {
    // The entries to leave out of each field, or none to leave out the field.
    const rejected = new Map<string, Set<string | number> | undefined>();
    for (const {
      path: [field, entry],
    } of parsed.error.issues) {
      const value: unknown =
        typeof field === 'string' ? Reflect.get(answer, field) : undefined;
      // A field that is absent has nothing to leave out.
      if (typeof field !== 'string' || value === undefined) continue;
      const isEntry = Array.isArray(value)
        ? typeof entry === 'number'
        : isObjectRecord(value) &&
          typeof entry === 'string' &&
          Object.hasOwn(value, entry);
      const entries = rejected.has(field)
        ? rejected.get(field)
        : new Set<string | number>();
      rejected.set(
        field,
        isEntry && entry !== undefined ? entries?.add(entry) : undefined
      );
    }
    // Nothing left to leave out: the answer goes out as it was read.
    if (rejected.size === 0) return defaults;
    for (const [field, entries] of rejected) {
      const value: unknown = Reflect.get(answer, field);
      let kept: unknown;
      if (entries && Array.isArray(value)) {
        kept = value.filter((_, index) => !entries.has(index));
      } else if (entries && isObjectRecord(value)) {
        kept = Object.fromEntries(
          Object.entries(value).filter(([key]) => !entries.has(key))
        );
      }
      Reflect.set(answer, field, kept);
      fields.add(field);
    }
    parsed = DaemonGetDefaultSettingsResultSchema.safeParse(answer);
  }
  logWarnOnce(
    'daemon-defaults-unreadable-values',
    '[Daemon] Default settings hold values a client cannot read, which the answer leaves out',
    { keys: [...fields] }
  );
  return answer;
}

/** The legacy models the user has acknowledged: only the user level holds them. */
function readUserLegacyModelOverrides(
  hierarchy: SettingsHierarchyLevel[]
): string[] {
  return (
    hierarchy.find((entry) => entry.level === SettingsLevel.User)?.settings
      .general?.legacyModelOverrides ?? []
  );
}

/**
 * The defaults that are settings as they are stored, for which no model is
 * resolved. A read that fails further on still answers with these.
 */
async function readStoredDefaults(
  manager: SettingsManager,
  hierarchy: SettingsHierarchyLevel[],
  settings: ReturnType<typeof mergeHierarchyWithChain>['settings']
): Promise<Partial<DaemonGetDefaultSettingsResult>> {
  const compactionModel =
    settings.general?.compactionModel ?? CURRENT_COMPACTION_MODEL;
  // Unreadable consent is unknown, not an opt-out: both fields stay omitted
  // so clients fall back on the state reader's own error status instead of
  // telling the user to enable Cloud config sync.
  let consent: Pick<
    DaemonGetDefaultSettingsResult,
    'cloudConfigSync' | 'cloudItemPull'
  > = {};
  try {
    const rawUserSettings = await manager.readUserSettingsJsonRaw();
    consent = {
      cloudConfigSync: shouldSyncCloudConfig(
        rawUserSettings.cloudConfigSync,
        settings.general?.cloudConfigSync
      ),
      cloudItemPull: shouldPullCloudItems(
        rawUserSettings.cloudItemPull,
        settings.general?.cloudItemPull
      ),
    };
  } catch (error) {
    // Malformed user settings must not hide valid defaults from other levels.
    logWarn('[Daemon] Could not read device preference sync consent', {
      errorName: error instanceof Error ? error.name : 'unknown',
    });
  }
  return withoutUnreadableValues({
    legacyModelOverrides: readUserLegacyModelOverrides(hierarchy),
    specSaveDir: settings.general?.specSaveDir,
    compactionTokenLimit: settings.general?.compactionTokenLimit,
    compactionTokenLimitPerModel:
      settings.general?.compactionTokenLimitPerModel,
    compactionModel,
    compactionThresholdCheckEnabled:
      settings.general?.compactionThresholdCheckEnabled ?? true,
    anthropicConversationCacheMode:
      settings.general?.anthropicConversationCacheMode ??
      AnthropicConversationCacheMode.FiveMinutes,
    // Older clients can only render the former two-state model choice.
    compactionModelMode:
      compactionModel === CURRENT_COMPACTION_MODEL
        ? CURRENT_COMPACTION_MODEL
        : 'factory-default',
    cloudSessionSync: settings.general?.cloudSessionSync ?? true,
    ...consent,
    routedModelVisibilityEnabled: resolveRoutedModelVisibility({
      organization: readOrgRoutedModelVisibility(hierarchy),
      userEnabled: settings.general?.showRoutedModel,
    }).enabled,
    worktreeDirectory: settings.general?.worktreeDirectory,
    worktreeAutoDeleteLimit:
      settings.general?.worktreeAutoDeleteLimit ??
      DEFAULT_WORKTREE_AUTO_DELETE_LIMIT,
    orchestratorCompactionTokenLimit:
      settings.general?.orchestratorCompactionTokenLimit,
    subagentAutonomyLevel: settings.general?.subagentAutonomyLevel,
    includeCoAuthoredByDroid:
      settings.general?.includeCoAuthoredByDroid ?? false,
    enableDroidShield: settings.general?.enableDroidShield ?? false,
    hooksDisabled: settings.hooks?.hooksDisabled ?? false,
    outputStyle: settings.general?.outputStyle ?? OutputStyle.Default,
    missionSettings: resolveMissionModelSettings(
      settings.general?.missionModelSettings,
      settings.general?.missionOrchestratorModel
    ),
    // Always reported, empty included, so clients know this daemon stores
    // provider choices and stop using their local fallback.
    modelProviderChoices: recordModelProviderChoices(
      settings.general?.modelProviderChoices
    ),
    subagentModelSettings: settings.general?.subagentModelSettings,
    missionOrchestratorModel: settings.general?.missionOrchestratorModel,
  });
}

async function readDefaultSettings(
  cwd: string | undefined,
  onFailure: 'empty' | 'throw'
): Promise<DaemonGetDefaultSettingsResult> {
  // A client creating a session right after startup (a new computer)
  // reconciles its chosen model against this catalog.
  await waitForConnectedModelProvidersSync();
  let settingsManager: SettingsManager | undefined;
  let readStored:
    | (() => Promise<Partial<DaemonGetDefaultSettingsResult>>)
    | undefined;
  try {
    const manager =
      cwd === undefined
        ? SettingsManager.getInstance()
        : SettingsManager.createForWorkingDirectory(cwd);
    settingsManager = manager;
    await refreshDaemonSettingsRead(manager);
    let hierarchy = await manager.getSettingsHierarchyWithAttribution();
    let { settings, resolutionChain } = mergeHierarchyWithChain(hierarchy);
    // Reads the settings as they are when it is called: they are read again
    // below.
    readStored = async () =>
      await readStoredDefaults(manager, hierarchy, settings);
    let hasAuthoritativeModelPolicy = manager.isOrgPolicyAuthoritative();
    let { models: availableModels, resolutionEvents: modelEvents } =
      await resolveDaemonModelCatalog({
        customModels: settings.general?.customModels ?? [],
        modelPolicy: settings.general?.modelPolicy,
        organizationAutoModelCandidates:
          resolveOrganizationAutoModelCandidates(hierarchy),
        includeDisabled: true,
      });
    // The catalog request waits on feature flags, so a model flag committed
    // meanwhile can make a replacement selectable. Re-read so the upgrade
    // layer agrees with the catalog returned alongside it.
    if (
      hasAuthoritativeModelPolicy &&
      hasLegacyModelDefaultCandidate({ hierarchy, general: settings.general })
    ) {
      hierarchy = await manager.getSettingsHierarchyWithAttribution();
      ({ settings, resolutionChain } = mergeHierarchyWithChain(hierarchy));
    }

    const resolveHardDeprecation = (modelId: string) =>
      resolveHardDeprecatedModelFallbackCore(modelId, {
        getFlag,
        isCandidateAvailable: (candidate) =>
          availableModels.some((model) => model.id === candidate),
        isCandidateAllowed:
          legacyModelUpgradeCatalog(availableModels).isSelectable,
      });
    const isAliasCustomModelAllowed = (customModel: CustomModel) =>
      canLatestModelAliasUseCustomModel(hierarchy, customModel);
    const resolveSessionModelDefaults = () => {
      const sessionDefaults = settings.general?.sessionDefaultSettings;
      const customModels = settings.general?.customModels ?? [];
      const factoryModelsSelectable = !manager.hasNoFactoryModelEntitlement();
      const catalog = legacyModelUpgradeCatalog(availableModels);
      const planDefault =
        sessionDefaults?.model === undefined
          ? resolveChatGptPlanDefaultModel(
              customModels,
              catalog.isSelectable,
              factoryModelsSelectable
            )
          : undefined;
      const modelId = resolveSelectableModelId(
        sessionDefaults?.model ?? planDefault?.modelId,
        availableModels,
        { customModels, factoryModelsSelectable, isAliasCustomModelAllowed }
      );
      const factoryDefaultModelId = resolveDefaultFactoryModel(
        new Set(availableModels.map((model) => model.id))
      );
      const requestedModelId =
        sessionDefaults?.model ?? planDefault?.modelId ?? factoryDefaultModelId;
      const airgapEnabled =
        getApiClient()?.getRuntimeAuthConfig().airgapEnabled ?? false;
      const resolveNamedModel = (id: string | undefined) => {
        if (id === undefined) return undefined;
        const canonical = resolveCanonicalModelIdForRead(id, customModels);
        const selectable = resolveSelectableModel(canonical, availableModels, {
          customModels,
          factoryModelsSelectable,
          fallbackToFirstAvailable: false,
          isAliasCustomModelAllowed,
        })?.id;
        if (selectable !== undefined) return selectable;
        // Hard deprecation hides a still-known CLI id from the catalog.
        // Keep it until the session migration stage, unless policy denies it.
        if (
          isAvailableInCLI(canonical) &&
          !availableModels.some((model) => model.id === canonical) &&
          resolveHardDeprecation(canonical) !== null &&
          validateModelAccess({
            model: { id: canonical },
            policy: settings.general?.modelPolicy,
            airgapEnabled,
          }).allowed
        ) {
          return canonical;
        }
        return undefined;
      };
      const requestedModelForRead = resolveLatestModelAliasForRead(
        resolveCanonicalModelIdForRead(requestedModelId, customModels),
        {
          pinLatestModelAlias: resolveNamedModel,
          getDefaultModelId: () => factoryDefaultModelId,
        }
      );
      // The CLI starts a saved id it does not offer on the Factory default (or
      // on its canonical spelling when that is a CLI model) before any policy
      // fallback, so the org default does not apply here.
      const knownRequestedModelId =
        isAvailableInCLI(requestedModelForRead) ||
        isCustomModelID(requestedModelForRead)
          ? requestedModelForRead
          : resolveKnownModelIdForRead(
              requestedModelForRead,
              factoryDefaultModelId
            );
      const orgDefaultModelId = resolveNamedModel(
        hierarchy.find((entry) => entry.level === SettingsLevel.Org)?.settings
          .general?.sessionDefaultSettings?.model
      );
      // A hard-deprecated org default is hidden from the catalog, so offer its
      // registered replacement to keep the org default ahead of ours.
      const orgDefaultFallbackId =
        orgDefaultModelId === undefined
          ? undefined
          : (resolveHardDeprecation(orgDefaultModelId)?.fallbackModelId ??
            orgDefaultModelId);
      const resolveFirstAllowed = (isAllowed: (id: string) => boolean) =>
        resolveFirstAllowedModel({
          orgDefaultModelId: orgDefaultFallbackId,
          factoryDefaultModelId,
          customModels,
          isAllowed: (id) => catalog.isSelectable(id) && isAllowed(id),
        });
      // A router the policy allows but that cannot run now degrades like the
      // CLI's session migration; a policy-denied one takes the policy fallback.
      const resolveRouterFallback = (routerModelId: string) =>
        isRouterModel(routerModelId) &&
        validateModelAccess({
          model: { id: routerModelId },
          policy: settings.general?.modelPolicy,
          airgapEnabled,
        }).allowed
          ? resolveRouterModelFallback(routerModelId, {
              isRouterSelectable: (id) => resolveNamedModel(id) === id,
              resolveConcreteFallback: () =>
                resolveFirstAllowed((id) => !isRouterModel(id)) ??
                factoryDefaultModelId,
            })
          : undefined;
      const startingModelId =
        (airgapEnabled
          ? resolveAirgapStartingModel({
              configuredModelId: sessionDefaults?.model,
              customModels,
              isAllowed: catalog.isSelectable,
            })
          : undefined) ??
        resolveNamedModel(knownRequestedModelId) ??
        resolveRouterFallback(knownRequestedModelId) ??
        // Auto is kept when configured, never chosen as an airgap fallback.
        resolveFirstAllowed((id) => !airgapEnabled || !isRouterModel(id)) ??
        knownRequestedModelId;
      // An upgrade layer may have clamped its model's effort; other models
      // must still inherit the base effort the user asked for.
      const baseSessionDefaults = mergeHierarchyWithChain(
        hierarchy.filter(
          (entry) => entry.origin !== SettingsOrigin.LegacyModelUpgrade
        )
      ).settings.general?.sessionDefaultSettings;
      return {
        modelId,
        startingModelId,
        newSessionReasoningEffort:
          baseSessionDefaults?.reasoningEffort ??
          planDefault?.reasoningEffort ??
          DEFAULT_GENERAL_SETTINGS.sessionDefaultSettings?.reasoningEffort,
        legacyModelOverrides: readUserLegacyModelOverrides(hierarchy),
        customModels,
        factoryModelsSelectable,
        planDefault,
      };
    };
    let modelDefaults = resolveSessionModelDefaults();
    // Saved aliases and implicit defaults can resolve to legacy concrete ids
    // outside the hierarchy's upgrade layer. All slots share one wait budget.
    if (
      !hasAuthoritativeModelPolicy &&
      (hasLegacyModelDefaultCandidate({
        hierarchy,
        general: settings.general,
      }) ||
        (availableModels.length > 0 &&
          hasLegacyModelCandidate(
            [modelDefaults.startingModelId],
            modelDefaults.legacyModelOverrides
          )))
    ) {
      if (await waitForLegacyDefaultsOrgPolicy(manager)) {
        hasAuthoritativeModelPolicy = true;
        hierarchy = await manager.getSettingsHierarchyWithAttribution();
        ({ settings, resolutionChain } = mergeHierarchyWithChain(hierarchy));
        ({ models: availableModels, resolutionEvents: modelEvents } =
          await resolveDaemonModelCatalog({
            customModels: settings.general?.customModels ?? [],
            modelPolicy: settings.general?.modelPolicy,
            organizationAutoModelCandidates:
              resolveOrganizationAutoModelCandidates(hierarchy),
            includeDisabled: true,
          }));
        modelDefaults = resolveSessionModelDefaults();
      }
    }
    const sessionDefaults = settings.general?.sessionDefaultSettings;
    const maxAutonomyLevel = settings.general?.maxAutonomyLevel;
    const { interactionMode, autonomyLevel } =
      resolveInteractionSettingsWithLegacyFallback(
        {
          interactionMode: sessionDefaults?.interactionMode,
          autonomyLevel: sessionDefaults?.autonomyLevel,
          autonomyMode: sessionDefaults?.autonomyMode,
        },
        maxAutonomyLevel
      );
    const autonomyMode = resolveLegacyCompatibleAutonomyMode({
      interactionMode,
      autonomyLevel,
      autonomyMode: sessionDefaults?.autonomyMode,
    });

    const { factoryDir: projectFactoryDir } = findProjectFactoryWithinGit(cwd);

    const {
      modelId,
      startingModelId,
      newSessionReasoningEffort,
      legacyModelOverrides,
      customModels,
      factoryModelsSelectable,
      planDefault,
    } = modelDefaults;
    // Already-upgraded concrete ids have no further upgrade; saved aliases
    // must pass through the same concrete-model decision as session creation.
    const startingModelUpgrade = hasAuthoritativeModelPolicy
      ? resolveLegacyModelUpgrade({
          modelId: startingModelId,
          reasoningEffort: newSessionReasoningEffort,
          legacyModelOverrides,
          catalog: legacyModelUpgradeCatalog(availableModels),
        })
      : undefined;
    const upgradedStartingModelId =
      startingModelUpgrade?.toModelId ?? startingModelId;
    const newSessionModelId =
      resolveHardDeprecation(upgradedStartingModelId)?.fallbackModelId ??
      upgradedStartingModelId;
    // Clients start on this answer, so a custom default it no longer names
    // has already been replaced; record that without the model id.
    const authoredModel = resolveSessionDefaultSettings(hierarchy)?.model;
    if (
      authoredModel !== undefined &&
      isCustomModelID(authoredModel) &&
      resolveCanonicalModelIdForRead(authoredModel, customModels) !== modelId
    ) {
      const reason = findCustomModel(authoredModel, customModels)
        ? 'policy_denied'
        : 'missing';
      logWarnOnce(
        `custom-model-fallback:defaults:${reason}`,
        '[Daemon] Custom model fallback',
        {
          reason,
          source: 'authored',
          surface: 'daemon_defaults',
          tier:
            modelId === undefined && !isCustomModelID(newSessionModelId ?? '')
              ? 'factory-default'
              : 'other-allowed',
          isEnabled: getFlag(FactoryFeatureFlags.UnifiedModelFallbacks),
        }
      );
    }
    const specModeModelId = resolveSelectableModelId(
      sessionDefaults?.specModeModel,
      availableModels,
      { customModels, factoryModelsSelectable, isAliasCustomModelAllowed }
    );
    const droidCoreModels = resolveDroidCoreModelDefaults(
      settings.general?.droidCoreModel,
      availableModels
    );
    const userPreferencesSyncAvailable =
      getFlag(FactoryFeatureFlags.UserPreferencesSync) &&
      Boolean(getCachedPremBaseHost());
    const routedModelVisibility = resolveRoutedModelVisibility({
      organization: readOrgRoutedModelVisibility(hierarchy),
      userEnabled: settings.general?.showRoutedModel,
    });
    return {
      ...(await readStored()),
      autonomyMode,
      interactionMode,
      autonomyLevel,
      maxAutonomyLevel,
      availableAutonomyLevels: getAllowedAutonomyLevels(maxAutonomyLevel),
      modelId,
      // A default model changed by a client that predates Fusion leaves the
      // flag behind; it applies only while the lead is still the default.
      ...(sessionDefaults?.fusion === true &&
      modelId === FUSION_PRESET.lead.modelId
        ? { fusion: true }
        : {}),
      // A plan fallback is computed only when no model is saved.
      ...(planDefault !== undefined && modelId !== undefined
        ? { isPlanDefaultModel: true }
        : {}),
      reasoningEffort: clampReasoningForModel(
        availableModels,
        modelId,
        sessionDefaults?.reasoningEffort ?? planDefault?.reasoningEffort
      ),
      newSessionModelId,
      newSessionReasoningEffort,
      specModeModelId,
      specModeReasoningEffort: clampReasoningForModel(
        availableModels,
        specModeModelId,
        sessionDefaults?.specModeReasoningEffort
      ),
      configSyncCwd: cwd,
      userPreferencesSyncAvailable,
      userPreferencesAutoSyncAvailable: userPreferencesSyncAvailable,
      userPreferencesResolutionAvailable: userPreferencesSyncAvailable,
      availableOutputStyles: getAvailableOutputStyles(hierarchy),
      management: buildManagementMap({
        resolvedHierarchy: hierarchy,
        resolvedGeneral: settings.general ?? {},
        availableImageGenerationModelIds: getImageModelCatalog(
          hierarchy,
          settings.general ?? {}
        ).map((row) => row.id),
        routedModelVisibilityUsersChoose: routedModelVisibility.usersChoose,
      }),
      missionOrchestratorReasoningEffort:
        settings.general?.missionOrchestratorReasoningEffort,
      missionSettings: resolveMissionModelSettings(
        settings.general?.missionModelSettings,
        settings.general?.missionOrchestratorModel ?? modelId
      ),
      ...droidCoreModels,
      subagentModelFallbacks: resolveSubagentModelFallbacks(
        hierarchy,
        settings.general ?? {},
        customModels,
        availableModels,
        factoryModelsSelectable,
        hasAuthoritativeModelPolicy ? legacyModelOverrides : undefined
      ),
      sessionVisibleOrganizationIds:
        readUserSessionVisibleOrganizationIds(hierarchy),
      availableModels,
      ...resolveImageGenerationDefaults(settings.general, hierarchy),
      specSavePresets: {
        userFactoryDir: getUserFactoryDir(),
        ...(projectFactoryDir ? { projectFactoryDir } : {}),
      },
      resolutionChain: [...resolutionChain, ...modelEvents],
    };
  } catch (error) {
    if (onFailure === 'throw') throw error;
    logWarn('[Daemon] Failed to get default settings', { cause: error });
    if (!readStored) return {};
    // A client replaces what it shows with this answer. With none of the
    // stored settings in it, a preference just saved would show as unset.
    try {
      return await readStored();
    } catch (storedError) {
      logWarn('[Daemon] Failed to read the stored default settings', {
        cause: storedError,
      });
      return {};
    }
  } finally {
    if (cwd !== undefined) settingsManager?.dispose();
  }
}

/**
 * Gets the default settings for new sessions.
 * Uses SettingsManager for properly resolved and typed settings.
 * Includes a resolution chain tracking how each setting was resolved.
 * A read without a directory that fails answers with the stored settings it
 * resolves no model for, or with none when the settings cannot be read.
 */
export async function getDefaultSettings(
  cwd?: string
): Promise<DaemonGetDefaultSettingsResult> {
  return await readDefaultSettings(cwd, cwd === undefined ? 'empty' : 'throw');
}

/**
 * Lightweight read of just the worktree-related settings from disk. Used by
 * the initialize-session daemon handler for clients that don't send a
 * per-session worktree directory.
 */
export async function getWorktreeDefaults(): Promise<{
  worktreeDirectory: string | undefined;
  worktreeAutoDeleteLimit: number;
}> {
  try {
    const settingsManager = SettingsManager.getInstance();
    // Session-list handlers call this, and worktree settings do not need a
    // fresh org policy, so this skips the org re-pull.
    await refreshDaemonSettingsRead(settingsManager, { skipOrgRefresh: true });
    const hierarchy =
      await settingsManager.getSettingsHierarchyWithAttribution();
    const { settings } = mergeHierarchyWithChain(hierarchy);
    return {
      worktreeDirectory: settings.general?.worktreeDirectory,
      worktreeAutoDeleteLimit:
        settings.general?.worktreeAutoDeleteLimit ??
        DEFAULT_WORKTREE_AUTO_DELETE_LIMIT,
    };
  } catch (error) {
    logWarn('[Daemon] Failed to read worktree defaults', { cause: error });
    return {
      worktreeDirectory: undefined,
      worktreeAutoDeleteLimit: DEFAULT_WORKTREE_AUTO_DELETE_LIMIT,
    };
  }
}

/**
 * Most live sessions this daemon may host. The ceiling is the one it was
 * launched with (`droid daemon --max-sessions`), which replaces the
 * organization's, or else the organization's from the `max_daemon_sessions`
 * dynamic config. The user's `maxDaemonSessions` setting lowers either one
 * and never raises it. Re-reads settings from disk so an edit applies to the
 * next session start.
 */
export async function getMaxDaemonSessions(
  launchCeiling?: number
): Promise<number> {
  const ceiling =
    launchCeiling ??
    readDynamicConfig(MAX_DAEMON_SESSIONS)?.max_sessions ??
    DEFAULT_MAX_DAEMON_SESSIONS;
  try {
    const settingsManager = SettingsManager.getInstance();
    const general = settingsManager.readUserGeneralSettings();
    // The shared loader normalizes without validating, so a mistyped or
    // out-of-range limit still arrives here, and a limit of 0 would refuse
    // every start.
    const userLimit = GeneralSettingsSchema.shape.maxDaemonSessions.safeParse(
      general?.maxDaemonSessions
    );
    if (!userLimit.success) {
      logWarn(
        '[Daemon] Ignoring an invalid maxDaemonSessions; using the ceiling',
        {
          reason: userLimit.error.issues
            .map((issue) => issue.message)
            .join('; '),
        }
      );
      return ceiling;
    }
    return Math.min(ceiling, userLimit.data ?? ceiling);
  } catch (error) {
    logWarn(
      '[Daemon] Failed to get the settings manager or user path; using the session ceiling',
      {
        cause: error,
      }
    );
    return ceiling;
  }
}

/**
 * Organizations whose local sessions stay visible alongside the connection's
 * active one. Only validated user settings may widen visibility. A disabled
 * flag, unreadable user value, or failure to get the manager or user path
 * keeps active-org-only scoping.
 */
export async function getSessionVisibleOrganizationIds(): Promise<
  readonly string[]
> {
  if (!getFlag(FactoryFeatureFlags.ShowCrossOrgSessions)) {
    return [];
  }
  try {
    const settingsManager = SettingsManager.getInstance();
    const general = settingsManager.readUserGeneralSettings();
    const visibleOrganizations =
      GeneralSettingsSchema.shape.sessionVisibleOrganizationIds.safeParse(
        general?.sessionVisibleOrganizationIds
      );
    if (!visibleOrganizations.success) {
      logWarn(
        '[Daemon] Ignoring an invalid sessionVisibleOrganizationIds; using active-org-only visibility',
        {
          reason: visibleOrganizations.error.issues
            .map((issue) => issue.message)
            .join('; '),
        }
      );
      return [];
    }
    return visibleOrganizations.data ?? [];
  } catch (error) {
    logWarn(
      '[Daemon] Failed to get the settings manager or user path; using active-org-only visibility',
      {
        cause: error,
      }
    );
    return [];
  }
}

async function readCloudSessionSync(
  settingsManager: SettingsManager
): Promise<boolean> {
  try {
    await refreshDaemonSettingsRead(settingsManager);
    const hierarchy =
      await settingsManager.getSettingsHierarchyWithAttribution();
    const { settings } = mergeHierarchyWithChain(hierarchy);
    return settings.general?.cloudSessionSync ?? true;
  } catch (error) {
    logWarn('[Daemon] Failed to read the cloud session sync setting', {
      cause: error,
    });
    return true;
  }
}

/**
 * Read whether background daemon work may mirror session state to the API.
 * With `cwd`, that directory's project and folder settings can also turn it
 * off, and with `runtimeSettings` the session's own overlay, which its
 * worker reads as a level of the same hierarchy. The daemon-wide manager is
 * still asked, because it holds the org policy the daemon re-pulls, where a
 * scoped manager reads only the policy's disk snapshot.
 */
export async function isCloudSessionSyncEnabled(
  cwd?: string,
  runtimeSettings?: SessionRuntimeSettings
): Promise<boolean> {
  if (!(await readCloudSessionSync(SettingsManager.getInstance()))) {
    return false;
  }
  if (cwd === undefined && runtimeSettings === undefined) return true;
  // The directory is read as saved, not normalised: the worker's own read
  // is scoped to it as written.
  const scopedManager = SettingsManager.createForWorkingDirectory(
    cwd ?? process.cwd(),
    runtimeSettings?.path,
    runtimeSettings === undefined
      ? undefined
      : { runtimeSettingsAuthority: runtimeSettings.authority }
  );
  try {
    return await readCloudSessionSync(scopedManager);
  } finally {
    scopedManager.dispose();
  }
}

type MissionGeneralPatch = Partial<{
  missionOrchestratorModel: string | undefined;
  missionOrchestratorReasoningEffort: ReasoningEffort | undefined;
  missionModelSettings: MissionModelSettings;
}>;

function buildMissionSettingsPatch(
  params: DaemonUpdateSessionDefaultsRequestParams,
  currentDefaults: DaemonGetDefaultSettingsResult,
  latestGeneral: GeneralSettings | undefined
): MissionGeneralPatch {
  const availableModels = currentDefaults.availableModels ?? [];
  if (params.acknowledgeLegacyModelId !== undefined) {
    const status = getLegacyModelStatus(params.acknowledgeLegacyModelId);
    if (!status.legacy) {
      throw new MetaError('Model is not legacy', {
        modelId: params.acknowledgeLegacyModelId,
      });
    }
  }
  const stored = currentDefaults.missionSettings;
  const latestStored = latestGeneral?.missionModelSettings;
  const fallbackModel = currentDefaults.modelId;
  const general: MissionGeneralPatch = {};
  const latestOrchestratorModel = currentDefaults.management?.mission
    ?.orchestratorModel?.disabled
    ? currentDefaults.missionOrchestratorModel
    : (latestGeneral?.missionOrchestratorModel ??
      currentDefaults.missionOrchestratorModel);
  const latestOrchestratorReasoningEffort = currentDefaults.management?.mission
    ?.orchestratorReasoningEffort?.disabled
    ? currentDefaults.missionOrchestratorReasoningEffort
    : (latestGeneral?.missionOrchestratorReasoningEffort ??
      currentDefaults.missionOrchestratorReasoningEffort);

  if (params.missionOrchestratorModel === null) {
    general.missionOrchestratorModel = undefined;
    general.missionOrchestratorReasoningEffort = undefined;
  } else if (params.missionOrchestratorModel !== undefined) {
    general.missionOrchestratorModel = params.missionOrchestratorModel;
    const nextEffort =
      params.missionOrchestratorReasoningEffort === null
        ? undefined
        : (params.missionOrchestratorReasoningEffort ??
          latestOrchestratorReasoningEffort);
    general.missionOrchestratorReasoningEffort = clampReasoningForModel(
      availableModels,
      params.missionOrchestratorModel,
      nextEffort
    );
  } else if (params.missionOrchestratorReasoningEffort === null) {
    general.missionOrchestratorReasoningEffort = undefined;
  } else if (params.missionOrchestratorReasoningEffort !== undefined) {
    const orchestratorModel = latestOrchestratorModel ?? fallbackModel;
    general.missionOrchestratorReasoningEffort = clampReasoningForModel(
      availableModels,
      orchestratorModel,
      params.missionOrchestratorReasoningEffort
    );
  }

  const missionPatch = params.missionModelSettings;
  if (!missionPatch) {
    return general;
  }

  const next: MissionModelSettings = {};

  for (const role of MISSION_WORKER_ROLES) {
    const modelKey = missionWorkerRoleModelKey(role);
    const reasoningKey = missionWorkerRoleReasoningKey(role);
    const nextModel = missionPatch[modelKey];
    const nextReasoning = missionPatch[reasoningKey];

    if (nextModel !== undefined) {
      next[modelKey] = nextModel;
    }

    if (nextReasoning !== undefined || nextModel !== undefined) {
      const roleModel =
        nextModel ??
        (currentDefaults.management?.mission?.[modelKey]?.disabled
          ? stored?.[modelKey]
          : (latestStored?.[modelKey] ?? stored?.[modelKey])) ??
        fallbackModel;
      const roleEffort =
        nextReasoning ??
        (currentDefaults.management?.mission?.[reasoningKey]?.disabled
          ? stored?.[reasoningKey]
          : (latestStored?.[reasoningKey] ?? stored?.[reasoningKey]));
      const clamped = clampReasoningForModel(
        availableModels,
        roleModel,
        roleEffort
      );
      if (clamped !== undefined) {
        next[reasoningKey] = clamped;
      }
    }
  }

  if (missionPatch.skipScrutiny !== undefined) {
    next.skipScrutiny = missionPatch.skipScrutiny;
  }
  if (missionPatch.skipUserTesting !== undefined) {
    next.skipUserTesting = missionPatch.skipUserTesting;
  }

  if (Object.keys(next).length > 0) {
    general.missionModelSettings = next;
  }
  return general;
}

function buildSubagentSettingsPatch(
  patch: DaemonUpdateSessionDefaultsRequestParams['subagentModelSettings'],
  inheritTiers: DaemonUpdateSessionDefaultsRequestParams['subagentInheritTiers'],
  currentDefaults: DaemonGetDefaultSettingsResult,
  latestGeneral: GeneralSettings | undefined
): SubagentModelSettings | undefined {
  const tiersToInherit = new Set(inheritTiers ?? []);
  if (!patch && tiersToInherit.size === 0) return undefined;
  const result: SubagentModelSettings = {};
  const stored = currentDefaults.subagentModelSettings;
  const latestStored = latestGeneral?.subagentModelSettings;
  const fallbackModel = currentDefaults.modelId;
  const availableModels = currentDefaults.availableModels ?? [];

  for (const tier of SUBAGENT_TIERS) {
    const modelKey = subagentModelKey(tier);
    const reasoningKey = subagentReasoningKey(tier);

    // Resetting a tier clears the user's model/reasoning overrides, so the next
    // default applies: the org tier default when set, else the session model.
    if (tiersToInherit.has(tier)) {
      result[modelKey] = undefined;
      result[reasoningKey] = undefined;
      continue;
    }

    const nextModel = patch?.[modelKey];
    const nextReasoning = patch?.[reasoningKey];

    // An explicit inherit outranks an org tier default; the tier then follows
    // the session's reasoning too, so any pinned level is cleared.
    if (nextModel === SUBAGENT_INHERIT_MODEL) {
      result[modelKey] = SUBAGENT_INHERIT_MODEL;
      result[reasoningKey] = undefined;
      continue;
    }

    if (nextModel !== undefined) {
      result[modelKey] = nextModel;
    }

    if (nextReasoning !== undefined || nextModel !== undefined) {
      // A saved user model the policy blocks does not run (the resolver skips
      // it), so the effective tier model is the one to clamp against.
      const latestModel = latestStored?.[modelKey];
      const latestModelBlocked = availableModels.some(
        (model) => model.id === latestModel && model.disabled
      );
      const tierModel =
        nextModel ??
        (currentDefaults.management?.subagent?.[modelKey]?.disabled ||
        latestModelBlocked
          ? stored?.[modelKey]
          : (latestModel ?? stored?.[modelKey])) ??
        fallbackModel;
      const tierEffort =
        nextReasoning ??
        (currentDefaults.management?.subagent?.[reasoningKey]?.disabled
          ? stored?.[reasoningKey]
          : (latestStored?.[reasoningKey] ?? stored?.[reasoningKey]));
      const clamped = clampReasoningForModel(
        availableModels,
        tierModel,
        tierEffort
      );
      if (clamped !== undefined) {
        result[reasoningKey] = clamped;
      }
    }
  }

  return Object.keys(result).length > 0 ? result : undefined;
}

/**
 * Validate a `specSaveDir` setting value and return the patch to apply to
 * general settings.
 *
 * For absolute paths and `~`-prefixed paths, the directory is created (if
 * missing) and probed for writability so we can fail fast with inline UI
 * feedback. For project-relative shorthands like `.factory/docs` we skip the
 * disk probe: the daemon's CWD typically isn't the workspace where future
 * sessions will run, so probing here would create directories in unrelated
 * places and produce misleading pass/fail results. Resolution and writability
 * for those values are deferred to session start.
 *
 * Pass `null` to clear the override.
 *
 * Throws `MetaError` with a user-facing message when the directory cannot
 * be created or written to.
 */
async function resolveAndValidateSpecSaveDir(
  value: string | null
): Promise<{ specSaveDir?: string }> {
  if (value === null) {
    return { specSaveDir: undefined };
  }
  const trimmed = value.trim();
  if (!trimmed) {
    throw new MetaError('Spec save directory cannot be empty', {});
  }

  const shouldProbeDisk =
    path.isAbsolute(trimmed) || trimmed === '~' || trimmed.startsWith('~/');
  if (!shouldProbeDisk) {
    return { specSaveDir: trimmed };
  }

  let resolved: string;
  try {
    resolved = resolveSpecSaveDirectory(trimmed);
  } catch (err) {
    throw new MetaError('Failed to resolve spec save directory', {
      cause: err,
    });
  }

  try {
    await fsPromises.mkdir(resolved, { recursive: true });
    await fsPromises.access(resolved, fs.constants.W_OK);
  } catch (err) {
    throw new MetaError(`Spec save directory is not writable: ${resolved}`, {
      cause: err,
    });
  }

  return { specSaveDir: trimmed };
}

// The session defaults a save stores as sent, and the one that only names
// what to clear. A value for any other one is checked against the defaults the
// daemon reads first, merged with them, or is a map its sender built from them.
const DEFAULTS_SAVED_AS_SENT: ReadonlySet<string> = new Set<
  keyof DaemonUpdateSessionDefaultsRequestParams
>([
  'anthropicConversationCacheMode',
  'cloudConfigSync',
  'cloudItemPull',
  'cloudSessionSync',
  'compactionModel',
  'compactionModelMode',
  'compactionThresholdCheckEnabled',
  'compactionTokenLimit',
  'enableDroidShield',
  'hooksDisabled',
  'includeCoAuthoredByDroid',
  'modelProviderChoices',
  'routedModelVisibilityEnabled',
  'runInWorktree',
  'specSaveDir',
  'subagentAutonomyLevel',
  'subagentInheritTiers',
  'worktreeAutoDeleteLimit',
  'worktreeDirectory',
]);

/** Whether a save needs the defaults read first. Clearing a setting does not. */
function dependsOnDefaults(
  params: DaemonUpdateSessionDefaultsRequestParams
): boolean {
  const { outputStyle, missionModelSettings, ...rest } = params;
  return (
    (outputStyle !== undefined && !isBuiltInOutputStyle(outputStyle)) ||
    // The two mission flags are stored as sent; a role's model or effort is not.
    Object.entries(missionModelSettings ?? {}).some(
      ([name, value]) =>
        value !== undefined &&
        name !== 'skipScrutiny' &&
        name !== 'skipUserTesting'
    ) ||
    Object.entries(rest).some(
      ([name, value]) =>
        value !== undefined &&
        value !== null &&
        !DEFAULTS_SAVED_AS_SENT.has(name)
    )
  );
}

export async function updateSessionDefaults(
  request: DaemonUpdateSessionDefaultsRequestParams
): Promise<DaemonUpdateSessionDefaultsResult> {
  if (
    request.compactionModel !== undefined &&
    !isSupportedCompactionModel(request.compactionModel)
  ) {
    throw new MetaError('Compaction model is not supported', {
      modelId: request.compactionModel,
    });
  }

  const settingsManager = SettingsManager.getInstance();
  // A failed read stops a save that depends on it. Built on no settings, it
  // would replace stored values its sender was never shown, such as the
  // per-model limits.
  const needsDefaults = dependsOnDefaults(request);
  const currentDefaults = await readDefaultSettings(
    undefined,
    needsDefaults ? 'throw' : 'empty'
  );
  const availableModels = currentDefaults.availableModels ?? [];
  const hierarchy = await settingsManager.getSettingsHierarchyWithAttribution();
  const isAliasCustomModelAllowed = (customModel: CustomModel) =>
    canLatestModelAliasUseCustomModel(hierarchy, customModel);
  let customModels: readonly CustomModel[] | undefined;
  const getCustomModels = () => {
    customModels ??=
      mergeHierarchyWithChain(hierarchy).settings.general?.customModels ?? [];
    return customModels;
  };
  const listModelId = (modelId: string) =>
    toListedModelId(modelId, availableModels, getCustomModels);
  const params: DaemonUpdateSessionDefaultsRequestParams = {
    ...request,
    ...(typeof request.modelId === 'string' && {
      modelId: listModelId(request.modelId),
    }),
    ...(typeof request.specModeModelId === 'string' && {
      specModeModelId: listModelId(request.specModeModelId),
    }),
  };
  if (params.modelId !== null && params.modelId !== undefined) {
    assertSelectableDefaultModel(params.modelId, availableModels);
  }
  if (params.fusion === true) {
    assertSelectableDefaultModel(FUSION_PRESET.lead.modelId, availableModels);
  }
  if (params.specModeModelId !== null && params.specModeModelId !== undefined) {
    assertSelectableDefaultModel(params.specModeModelId, availableModels);
  }

  let specSaveDirPatch: { specSaveDir?: string } | undefined;
  if (params.specSaveDir !== undefined) {
    specSaveDirPatch = await resolveAndValidateSpecSaveDir(params.specSaveDir);
  }

  let worktreeDirectoryPatch: { worktreeDirectory?: string } | undefined;
  if (params.worktreeDirectory === null) {
    worktreeDirectoryPatch = { worktreeDirectory: undefined };
  } else if (params.worktreeDirectory !== undefined) {
    const trimmed = params.worktreeDirectory.trim();
    // The setting names the one root Factory manages worktrees in, so it has
    // to name a single directory: a relative path would mean a different root
    // per repository, none of which the lifecycle passes could find.
    if (trimmed && !path.isAbsolute(expandTilde(trimmed))) {
      throw new MetaError('Worktree directory must be an absolute path', {
        directory: trimmed,
      });
    }
    worktreeDirectoryPatch = trimmed
      ? { worktreeDirectory: trimmed }
      : { worktreeDirectory: undefined };
  }

  let orchestratorCompactionPatch:
    | { orchestratorCompactionTokenLimit?: number }
    | undefined;
  if (params.orchestratorCompactionTokenLimit === null) {
    orchestratorCompactionPatch = {
      orchestratorCompactionTokenLimit: undefined,
    };
  } else if (params.orchestratorCompactionTokenLimit !== undefined) {
    orchestratorCompactionPatch = {
      orchestratorCompactionTokenLimit: params.orchestratorCompactionTokenLimit,
    };
  }

  let worktreeAutoDeleteLimitPatch:
    | { worktreeAutoDeleteLimit?: number }
    | undefined;
  if (params.worktreeAutoDeleteLimit === null) {
    worktreeAutoDeleteLimitPatch = { worktreeAutoDeleteLimit: undefined };
  } else if (params.worktreeAutoDeleteLimit !== undefined) {
    worktreeAutoDeleteLimitPatch = {
      worktreeAutoDeleteLimit: params.worktreeAutoDeleteLimit,
    };
  }

  let droidCoreModelPatch: { droidCoreModel?: string } | undefined;
  if (params.droidCoreModel === null) {
    droidCoreModelPatch = { droidCoreModel: undefined };
  } else if (params.droidCoreModel !== undefined) {
    const requestedDroidCoreModel = params.droidCoreModel;
    if (
      !availableModels.some(
        (model) =>
          model.id === requestedDroidCoreModel &&
          !model.disabled &&
          isDroidCoreModel(model.id)
      )
    ) {
      throw new MetaError('Droid Core model is not available', {
        modelId: requestedDroidCoreModel,
      });
    }
    droidCoreModelPatch = { droidCoreModel: requestedDroidCoreModel };
  }

  let imageGenerationModelPatch: { imageGenerationModel?: string } | undefined;
  if (params.imageGenerationModel === null) {
    imageGenerationModelPatch = { imageGenerationModel: undefined };
  } else if (params.imageGenerationModel !== undefined) {
    const requestedImageModel = params.imageGenerationModel;
    if (
      !currentDefaults.availableImageGenerationModels?.some(
        (option) => option.id === requestedImageModel
      )
    ) {
      throw new MetaError('Image-generation model is not available', {
        modelId: requestedImageModel,
      });
    }
    imageGenerationModelPatch = { imageGenerationModel: requestedImageModel };
  }

  const requestedOutputStyle = params.outputStyle;
  if (
    requestedOutputStyle !== undefined &&
    !isBuiltInOutputStyle(requestedOutputStyle) &&
    !currentDefaults.availableOutputStyles?.some(
      (option) => option.id === requestedOutputStyle
    )
  ) {
    throw new MetaError('Output style is not available');
  }

  let subagentAutonomyLevelPatch:
    | { subagentAutonomyLevel?: SubagentAutonomyLevel }
    | undefined;
  if (params.subagentAutonomyLevel === null) {
    subagentAutonomyLevelPatch = { subagentAutonomyLevel: undefined };
  } else if (params.subagentAutonomyLevel !== undefined) {
    subagentAutonomyLevelPatch = {
      subagentAutonomyLevel:
        subagentAutonomyLevelByValue[params.subagentAutonomyLevel],
    };
  }

  // `compactionModelMode` is retained only as an existing daemon request input.
  const compactionModel =
    params.compactionModel ??
    (params.compactionModelMode === CURRENT_COMPACTION_MODEL
      ? CURRENT_COMPACTION_MODEL
      : params.compactionModelMode === 'factory-default'
        ? LEGACY_FACTORY_DEFAULT_COMPACTION_MODEL
        : undefined);

  // The upgrade layer only applies under an authoritative org policy.
  const applyLegacyModelUpgrades = settingsManager.isOrgPolicyAuthoritative();

  const buildSettingsUpdate = (
    storedGeneral: GeneralSettings | undefined,
    effectiveGeneral: GeneralSettings | undefined
  ) => {
    const latestGeneral = applyLegacyModelUpgrades
      ? withLegacyModelUpgrades(effectiveGeneral, {
          availableModels,
          acknowledgedModelId: params.acknowledgeLegacyModelId,
        })
      : effectiveGeneral;
    const latestSessionDefaults = latestGeneral?.sessionDefaultSettings;
    const latestModelId = currentDefaults.management?.modelId?.disabled
      ? currentDefaults.modelId
      : (resolveSelectableModelId(
          latestSessionDefaults?.model,
          availableModels,
          {
            customModels: latestGeneral?.customModels,
            factoryModelsSelectable:
              !settingsManager.hasNoFactoryModelEntitlement(),
            isAliasCustomModelAllowed,
          }
        ) ?? currentDefaults.modelId);
    const latestSpecModeModelId = currentDefaults.management?.specModeModelId
      ?.disabled
      ? currentDefaults.specModeModelId
      : (resolveSelectableModelId(
          latestSessionDefaults?.specModeModel,
          availableModels,
          {
            customModels: latestGeneral?.customModels,
            factoryModelsSelectable:
              !settingsManager.hasNoFactoryModelEntitlement(),
            isAliasCustomModelAllowed,
          }
        ) ?? currentDefaults.specModeModelId);
    const latestDefaults = {
      ...currentDefaults,
      modelId: latestModelId,
      reasoningEffort:
        latestSessionDefaults?.reasoningEffort ??
        currentDefaults.reasoningEffort,
      interactionMode:
        latestSessionDefaults?.interactionMode ??
        currentDefaults.interactionMode,
      // The user level's own level, uncapped: currentDefaults carries the
      // capped default, and this write must keep what the user set.
      autonomyLevel: resolveInteractionSettingsWithLegacyFallback(
        {
          interactionMode: latestSessionDefaults?.interactionMode,
          autonomyLevel: latestSessionDefaults?.autonomyLevel,
          autonomyMode: latestSessionDefaults?.autonomyMode,
        },
        undefined
      ).autonomyLevel,
      specModeModelId: latestSpecModeModelId,
      specModeReasoningEffort:
        latestSessionDefaults?.specModeReasoningEffort ??
        currentDefaults.specModeReasoningEffort,
    };
    const subagentPatch = buildSubagentSettingsPatch(
      params.subagentModelSettings,
      params.subagentInheritTiers,
      latestDefaults,
      latestGeneral
    );
    const missionPatch = buildMissionSettingsPatch(
      params,
      latestDefaults,
      latestGeneral
    );
    const sessionDefaultSettings: Partial<SessionDefaultSettings> = {};
    const currentModel =
      params.modelId === null
        ? undefined
        : (params.modelId ?? latestDefaults.modelId);

    if (params.fusion === true) {
      sessionDefaultSettings.model = FUSION_PRESET.lead.modelId;
      sessionDefaultSettings.reasoningEffort = clampReasoningForModel(
        availableModels,
        FUSION_PRESET.lead.modelId,
        params.reasoningEffort ?? FUSION_PRESET.lead.reasoningEffort
      );
      sessionDefaultSettings.fusion = true;
    } else if (params.modelId === null) {
      sessionDefaultSettings.model = undefined;
      if (params.reasoningEffort !== undefined) {
        sessionDefaultSettings.reasoningEffort = params.reasoningEffort;
      }
    } else if (params.modelId !== undefined) {
      sessionDefaultSettings.model = params.modelId;
      sessionDefaultSettings.reasoningEffort = clampReasoningForModel(
        availableModels,
        params.modelId,
        params.reasoningEffort ?? latestDefaults.reasoningEffort
      );
    } else if (params.reasoningEffort !== undefined) {
      sessionDefaultSettings.reasoningEffort = clampReasoningForModel(
        availableModels,
        currentModel,
        params.reasoningEffort
      );
    }
    // Another default model leaves Fusion; an effort change sets its lead's.
    if (
      params.fusion === false ||
      (params.fusion !== true && params.modelId !== undefined)
    ) {
      sessionDefaultSettings.fusion = undefined;
    }

    const changesInteraction =
      params.interactionMode !== undefined ||
      params.autonomyLevel !== undefined;
    const nextInteractionMode =
      params.interactionMode ?? latestDefaults.interactionMode;
    const nextAutonomyLevel =
      params.autonomyLevel ?? latestDefaults.autonomyLevel;
    if (params.interactionMode !== undefined) {
      sessionDefaultSettings.interactionMode = params.interactionMode;
    }
    // A level kept only in the legacy autonomyMode would not survive a change
    // to Spec, which that field cannot pair with a level.
    if (changesInteraction && nextAutonomyLevel !== undefined) {
      sessionDefaultSettings.autonomyLevel = nextAutonomyLevel;
    }
    if (
      changesInteraction &&
      nextInteractionMode !== undefined &&
      nextAutonomyLevel !== undefined
    ) {
      sessionDefaultSettings.autonomyMode = deriveAutonomyMode(
        nextInteractionMode,
        nextAutonomyLevel
      );
    }

    if (params.specModeModelId === null) {
      sessionDefaultSettings.specModeModel = undefined;
      sessionDefaultSettings.specModeReasoningEffort = undefined;
    } else if (params.specModeModelId !== undefined) {
      sessionDefaultSettings.specModeModel = params.specModeModelId;
      sessionDefaultSettings.specModeReasoningEffort = clampReasoningForModel(
        availableModels,
        params.specModeModelId,
        params.specModeReasoningEffort ?? latestDefaults.specModeReasoningEffort
      );
    } else if (params.specModeReasoningEffort !== undefined) {
      const specModel = latestDefaults.specModeModelId ?? currentModel;
      sessionDefaultSettings.specModeReasoningEffort =
        params.specModeReasoningEffort === null
          ? undefined
          : clampReasoningForModel(
              availableModels,
              specModel,
              params.specModeReasoningEffort
            );
    }

    return {
      ...(params.acknowledgeLegacyModelId !== undefined
        ? {
            legacyModelOverrides: dedupeModelIds([
              ...(storedGeneral?.legacyModelOverrides ?? []),
              params.acknowledgeLegacyModelId,
            ]),
          }
        : {}),
      ...(params.compactionTokenLimit !== undefined
        ? { compactionTokenLimit: params.compactionTokenLimit }
        : {}),
      ...(params.compactionTokenLimitPerModel !== undefined
        ? { compactionTokenLimitPerModel: params.compactionTokenLimitPerModel }
        : {}),
      ...(compactionModel !== undefined ? { compactionModel } : {}),
      ...(params.compactionThresholdCheckEnabled !== undefined
        ? {
            compactionThresholdCheckEnabled:
              params.compactionThresholdCheckEnabled,
          }
        : {}),
      ...(params.anthropicConversationCacheMode !== undefined
        ? {
            anthropicConversationCacheMode:
              params.anthropicConversationCacheMode,
          }
        : {}),
      ...(params.cloudSessionSync !== undefined
        ? { cloudSessionSync: params.cloudSessionSync }
        : {}),
      ...(params.cloudConfigSync !== undefined
        ? { cloudConfigSync: params.cloudConfigSync }
        : {}),
      ...(params.cloudItemPull !== undefined
        ? { cloudItemPull: params.cloudItemPull }
        : {}),
      ...(params.routedModelVisibilityEnabled !== undefined
        ? { showRoutedModel: params.routedModelVisibilityEnabled }
        : {}),
      ...(params.includeCoAuthoredByDroid !== undefined
        ? { includeCoAuthoredByDroid: params.includeCoAuthoredByDroid }
        : {}),
      ...(params.enableDroidShield !== undefined
        ? { enableDroidShield: params.enableDroidShield }
        : {}),
      ...(params.outputStyle !== undefined
        ? { outputStyle: params.outputStyle }
        : {}),
      ...(subagentPatch ? { subagentModelSettings: subagentPatch } : {}),
      ...(specSaveDirPatch ?? {}),
      ...(worktreeDirectoryPatch ?? {}),
      ...(worktreeAutoDeleteLimitPatch ?? {}),
      ...(orchestratorCompactionPatch ?? {}),
      ...(subagentAutonomyLevelPatch ?? {}),
      ...(imageGenerationModelPatch ?? {}),
      ...(droidCoreModelPatch ?? {}),
      ...missionPatch,
      ...(Object.keys(sessionDefaultSettings).length > 0
        ? { sessionDefaultSettings }
        : {}),
    };
  };

  await settingsManager.updateLevelSettings(
    SettingsLevel.User,
    (currentUserSettings, effectiveUserSettings) => ({
      general: buildSettingsUpdate(
        currentUserSettings.general,
        effectiveUserSettings.general
      ),
      ...(params.hooksDisabled !== undefined
        ? { hooks: { hooksDisabled: params.hooksDisabled } }
        : {}),
    })
  );
  const { modelProviderChoices } = params;
  if (modelProviderChoices !== undefined) {
    await settingsManager.mutateUserSettingsJsonRaw((raw) => ({
      patch: {},
      edits: modelProviderChoiceEdits(
        raw.modelProviderChoices,
        modelProviderChoices
      ),
      result: undefined,
    }));
  }

  return {
    success: true,
    defaults: await getDefaultSettings(),
  };
}
