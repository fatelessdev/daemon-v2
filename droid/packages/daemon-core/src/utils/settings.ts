import * as fs from 'fs';
import * as fsPromises from 'fs/promises';
import * as path from 'path';

import { OutputStyle } from '@factory/common/cli';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  CURRENT_COMPACTION_MODEL,
  type CustomModel,
  DEFAULT_GENERAL_SETTINGS,
  DEFAULT_WORKTREE_AUTO_DELETE_LIMIT,
  type GeneralSettings,
  LEGACY_FACTORY_DEFAULT_COMPACTION_MODEL,
  type MissionModelSettings,
  type RoutedModelVisibilityPolicy,
  type SessionDefaultSettings,
  SubagentAutonomyLevel,
  type SubagentModelSettings,
} from '@factory/common/settings';
import {
  type DaemonGetDefaultSettingsResult,
  type DaemonSessionDefaultsManagementMap,
  type DaemonUpdateSessionDefaultsRequestParams,
  type DaemonUpdateSessionDefaultsResult,
} from '@factory/droid-sdk-core/protocol/daemon';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getCachedPremBaseHost } from '@factory/runtime/auth';
import { getFlag } from '@factory/runtime/feature-flags';
import {
  buildOutputStyleCatalog,
  isBuiltInOutputStyle,
  outputStyleOriginRequiresFolderTrust,
  shouldSyncCloudConfig,
  shouldPullCloudItems,
  mergeHierarchyWithChain,
  resolveChatGptPlanDefaultModel,
  SettingsManager,
  SettingsOrigin,
  getImageModelCatalog,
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
  getLegacyModelStatus,
  isCustomModelID,
  isDroidCoreModel,
  isRouterModel,
  MISSION_ORCHESTRATOR_MODEL,
  resolveDefaultCoreModel,
} from '@factory/utils/llm';
import {
  isRecognizedModelId,
  resolveSelectableModel,
} from '@factory/utils/models';
import {
  MISSION_SETTING_KEYS,
  MISSION_WORKER_ROLES,
  missionWorkerRoleModelKey,
  missionWorkerRoleReasoningKey,
  resolveRoutedModelVisibility,
  SUBAGENT_SETTING_KEYS,
  SUBAGENT_TIERS,
  subagentModelKey,
  subagentReasoningKey,
} from '@factory/utils/settings';

import { resolveDaemonModelCatalog } from '../models/catalog';
import {
  applyLegacyModelUpgradesToGeneral,
  hasLegacyModelDefaultCandidate,
  resolveLegacyModelUpgradesForGeneral,
} from '../models/legacy-upgrades';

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
  availableImageGenerationModelIds,
  routedModelVisibilityUsersChoose,
}: {
  resolvedHierarchy: SettingsHierarchyLevel[];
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
    'enableOneHourAnthropicCaching',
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
  management.hooksDisabled = managedHooksOnly
    ? { disabled: true, source: SettingsLevel.Org }
    : toManagedControlInfo(
        getManagedControlSource(
          hierarchy,
          (entry) => entry.settings.hooks?.hooksDisabled !== undefined
        )
      );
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
  for (const key of SUBAGENT_SETTING_KEYS) {
    const source = getSourceByPrecedence(
      hierarchy,
      (entry) =>
        entry.settings.general?.subagentModelSettings?.[key] !== undefined
    );
    subagent[key] = toManagementInfo(source);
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

function clampReasoningForModel(
  availableModels: NonNullable<
    DaemonGetDefaultSettingsResult['availableModels']
  >,
  modelId: string | undefined,
  effort: ReasoningEffort | undefined
): ReasoningEffort | undefined {
  if (!modelId || !effort) return effort;
  const model = availableModels.find((candidate) => candidate.id === modelId);
  if (!model) return effort;
  return model.supportedReasoningEfforts.includes(effort)
    ? effort
    : model.defaultReasoningEffort;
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
    catalog: {
      isSelectable: (modelId) =>
        availableModels.some(
          (model) => model.id === modelId && !model.disabled
        ),
      clampReasoningEffort: (modelId, effort) =>
        clampReasoningForModel(availableModels, modelId, effort),
    },
  });
  return applyLegacyModelUpgradesToGeneral(general, upgrades);
}

function resolveSelectableModelId(
  modelId: string | undefined,
  availableModels: readonly AnnotatedAvailableModel[],
  customModels: readonly CustomModel[] | undefined,
  factoryModelsSelectable: boolean
): string | undefined {
  if (modelId === undefined) return undefined;
  if (availableModels.length === 0) return modelId;
  return resolveSelectableModel(modelId, availableModels, {
    customModels,
    factoryModelsSelectable,
  })?.id;
}

/** Router models are chosen through `current-model`, never pinned. */
function isSupportedCompactionModel(modelId: string): boolean {
  return (
    modelId === CURRENT_COMPACTION_MODEL ||
    isCustomModelID(modelId) ||
    (!isRouterModel(modelId) && isRecognizedModelId(modelId, []))
  );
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

/**
 * Gets the default settings for new sessions.
 * Uses SettingsManager for properly resolved and typed settings.
 * Includes a resolution chain tracking how each setting was resolved.
 */
export async function getDefaultSettings(
  cwd?: string
): Promise<DaemonGetDefaultSettingsResult> {
  // A client creating a session right after startup (a new computer)
  // reconciles its chosen model against this catalog.
  await waitForConnectedModelProvidersSync();
  let settingsManager: SettingsManager | undefined;
  try {
    // Re-read the latest settings from disk: the CLI (separate process) may
    // have updated settings.json since the daemon started. Deliberately not
    // refresh(): that also tears down the folder watchers, drops the
    // org-settings and dynamic-config caches (re-issuing a managed-settings
    // fetch per new session), and emits the global settings-changed event
    // meant for plugin install/uninstall.
    //
    // The flip side is deliberate too: the org-managed snapshot is
    // process-lifetime here, so org changes to missionPolicy,
    // cloudSessionSync, and session defaults reach a running daemon only on
    // restart or an explicit refetchOrgSettings(). Bounding that staleness
    // (TTL or poller) is CLI-2098.
    settingsManager =
      cwd === undefined
        ? SettingsManager.getInstance()
        : SettingsManager.createForWorkingDirectory(cwd);
    settingsManager.invalidateResolvedCache();
    let hierarchy = await settingsManager.getSettingsHierarchyWithAttribution();
    let { settings, resolutionChain } = mergeHierarchyWithChain(hierarchy);
    // The hierarchy's legacy-model upgrade layer only applies under an
    // authoritative org policy, and clients keep this answer for the
    // new-session composer. Right after daemon startup the policy is usually
    // still loading, so wait for it rather than hand out a legacy model that
    // nothing would correct.
    if (
      hasLegacyModelDefaultCandidate({
        hierarchy,
        general: settings.general,
      }) &&
      !settingsManager.isOrgPolicyAuthoritative()
    ) {
      try {
        await withTimeout(
          settingsManager.waitForOrgSettingsHydration(),
          LEGACY_DEFAULTS_ORG_POLICY_WAIT_MS
        );
      } catch (error) {
        if (!isTimeoutError(error)) throw error;
        logWarn(
          '[Daemon] Org policy is still loading; serving legacy defaults',
          { timeout: LEGACY_DEFAULTS_ORG_POLICY_WAIT_MS }
        );
      }
      hierarchy = await settingsManager.getSettingsHierarchyWithAttribution();
      ({ settings, resolutionChain } = mergeHierarchyWithChain(hierarchy));
    }
    const customModels = settings.general?.customModels ?? [];

    const modelPolicy = settings.general?.modelPolicy;
    const { models: availableModels, resolutionEvents: modelEvents } =
      await resolveDaemonModelCatalog({
        customModels,
        modelPolicy,
        includeDisabled: true,
      });
    // The catalog request waits on feature flags, so a model flag committed
    // meanwhile can make a replacement selectable. Re-read so the upgrade
    // layer agrees with the catalog returned alongside it.
    if (
      hasLegacyModelDefaultCandidate({ hierarchy, general: settings.general })
    ) {
      hierarchy = await settingsManager.getSettingsHierarchyWithAttribution();
      ({ settings, resolutionChain } = mergeHierarchyWithChain(hierarchy));
    }
    const sessionDefaults = settings.general?.sessionDefaultSettings;
    const { interactionMode, autonomyLevel } =
      resolveInteractionSettingsWithLegacyFallback({
        interactionMode: sessionDefaults?.interactionMode,
        autonomyLevel: sessionDefaults?.autonomyLevel,
        autonomyMode: sessionDefaults?.autonomyMode,
      });
    const autonomyMode = resolveLegacyCompatibleAutonomyMode({
      interactionMode,
      autonomyLevel,
      autonomyMode: sessionDefaults?.autonomyMode,
    });

    const { factoryDir: projectFactoryDir } = findProjectFactoryWithinGit(cwd);

    const compactionModel =
      settings.general?.compactionModel ?? CURRENT_COMPACTION_MODEL;

    const factoryModelsSelectable =
      !settingsManager.hasNoFactoryModelEntitlement();
    const planDefault =
      sessionDefaults?.model === undefined
        ? resolveChatGptPlanDefaultModel(
            customModels,
            (id) =>
              availableModels.some(
                (model) => model.id === id && !model.disabled
              ),
            factoryModelsSelectable
          )
        : undefined;
    const modelId = resolveSelectableModelId(
      sessionDefaults?.model ?? planDefault?.modelId,
      availableModels,
      customModels,
      factoryModelsSelectable
    );
    const specModeModelId = resolveSelectableModelId(
      sessionDefaults?.specModeModel,
      availableModels,
      customModels,
      factoryModelsSelectable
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
    // Unreadable consent is unknown, not an opt-out: both fields stay omitted
    // so clients fall back on the state reader's own error status instead of
    // telling the user to enable Cloud config sync.
    let consent: Pick<
      DaemonGetDefaultSettingsResult,
      'cloudConfigSync' | 'cloudItemPull'
    > = {};
    try {
      const rawUserSettings = await settingsManager.readUserSettingsJsonRaw();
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
    return {
      autonomyMode,
      interactionMode,
      autonomyLevel,
      maxAutonomyLevel: settings.general?.maxAutonomyLevel,
      availableAutonomyLevels: getAllowedAutonomyLevels(
        settings.general?.maxAutonomyLevel
      ),
      modelId,
      reasoningEffort: clampReasoningForModel(
        availableModels,
        modelId,
        sessionDefaults?.reasoningEffort ?? planDefault?.reasoningEffort
      ),
      specSaveDir: settings.general?.specSaveDir,
      specModeModelId,
      specModeReasoningEffort: clampReasoningForModel(
        availableModels,
        specModeModelId,
        sessionDefaults?.specModeReasoningEffort
      ),
      compactionTokenLimit: settings.general?.compactionTokenLimit,
      compactionTokenLimitPerModel:
        settings.general?.compactionTokenLimitPerModel,
      compactionModel,
      compactionThresholdCheckEnabled:
        settings.general?.compactionThresholdCheckEnabled ?? true,
      enableOneHourAnthropicCaching:
        settings.general?.enableOneHourAnthropicCaching ?? false,
      // Older clients can only render the former two-state model choice.
      compactionModelMode:
        compactionModel === CURRENT_COMPACTION_MODEL
          ? CURRENT_COMPACTION_MODEL
          : 'factory-default',
      cloudSessionSync: settings.general?.cloudSessionSync ?? true,
      ...consent,
      configSyncCwd: cwd,
      userPreferencesSyncAvailable,
      userPreferencesAutoSyncAvailable: userPreferencesSyncAvailable,
      userPreferencesResolutionAvailable: userPreferencesSyncAvailable,
      routedModelVisibilityEnabled: routedModelVisibility.enabled,
      worktreeDirectory: settings.general?.worktreeDirectory,
      worktreeAutoDeleteLimit:
        settings.general?.worktreeAutoDeleteLimit ??
        DEFAULT_WORKTREE_AUTO_DELETE_LIMIT,
      orchestratorCompactionTokenLimit:
        settings.general?.orchestratorCompactionTokenLimit,
      subagentAutonomyLevel: settings.general?.subagentAutonomyLevel,
      includeCoAuthoredByDroid:
        settings.general?.includeCoAuthoredByDroid ?? false,
      enableDroidShield: settings.general?.enableDroidShield ?? true,
      hooksDisabled: settings.hooks?.hooksDisabled ?? false,
      outputStyle: settings.general?.outputStyle ?? OutputStyle.Default,
      availableOutputStyles: getAvailableOutputStyles(hierarchy),
      management: buildManagementMap({
        resolvedHierarchy: hierarchy,
        availableImageGenerationModelIds: getImageModelCatalog(
          hierarchy,
          settings.general ?? {}
        ).map((row) => row.id),
        routedModelVisibilityUsersChoose: routedModelVisibility.usersChoose,
      }),
      missionOrchestratorModel: settings.general?.missionOrchestratorModel,
      missionOrchestratorReasoningEffort:
        settings.general?.missionOrchestratorReasoningEffort,
      missionSettings: resolveMissionModelSettings(
        settings.general?.missionModelSettings,
        settings.general?.missionOrchestratorModel ?? modelId
      ),
      ...droidCoreModels,
      subagentModelSettings: settings.general?.subagentModelSettings,
      sessionVisibleOrganizationIds:
        readUserSessionVisibleOrganizationIds(hierarchy),
      legacyModelOverrides:
        hierarchy.find((entry) => entry.level === SettingsLevel.User)?.settings
          .general?.legacyModelOverrides ?? [],
      availableModels,
      ...resolveImageGenerationDefaults(settings.general, hierarchy),
      specSavePresets: {
        userFactoryDir: getUserFactoryDir(),
        ...(projectFactoryDir ? { projectFactoryDir } : {}),
      },
      resolutionChain: [...resolutionChain, ...modelEvents],
    };
  } catch (error) {
    if (cwd !== undefined) throw error;
    logWarn('[Daemon] Failed to get default settings', { cause: error });
    return {};
  } finally {
    if (cwd !== undefined) settingsManager?.dispose();
  }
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
    // Disk-intent re-read; see getDefaultSettings for why not refresh().
    settingsManager.invalidateResolvedCache();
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
 * Organizations whose local sessions stay visible alongside the connection's
 * active one. Empty unless the ShowCrossOrgSessions flag is on; read failures
 * fail closed to active-org-only scoping.
 */
export async function getSessionVisibleOrganizationIds(): Promise<
  readonly string[]
> {
  if (!getFlag(FactoryFeatureFlags.ShowCrossOrgSessions)) {
    return [];
  }
  try {
    const settingsManager = SettingsManager.getInstance();
    // Disk-intent re-read; see getDefaultSettings for why not refresh().
    settingsManager.invalidateResolvedCache();
    const hierarchy =
      await settingsManager.getSettingsHierarchyWithAttribution();
    return readUserSessionVisibleOrganizationIds(hierarchy) ?? [];
  } catch (error) {
    logWarn(
      '[Daemon] Failed to read the session visible organizations setting',
      {
        cause: error,
      }
    );
    return [];
  }
}

/** Read whether background daemon work may mirror session state to the API. */
export async function isCloudSessionSyncEnabled(): Promise<boolean> {
  try {
    const settingsManager = SettingsManager.getInstance();
    // Disk-intent re-read; see getDefaultSettings for why not refresh().
    settingsManager.invalidateResolvedCache();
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

    // Resetting a tier clears any pinned model/reasoning so it inherits the
    // spawning session's model.
    if (tiersToInherit.has(tier)) {
      result[modelKey] = undefined;
      result[reasoningKey] = undefined;
      continue;
    }

    const nextModel = patch?.[modelKey];
    const nextReasoning = patch?.[reasoningKey];

    if (nextModel !== undefined) {
      result[modelKey] = nextModel;
    }

    if (nextReasoning !== undefined || nextModel !== undefined) {
      const tierModel =
        nextModel ??
        (currentDefaults.management?.subagent?.[modelKey]?.disabled
          ? stored?.[modelKey]
          : (latestStored?.[modelKey] ?? stored?.[modelKey])) ??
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

export async function updateSessionDefaults(
  params: DaemonUpdateSessionDefaultsRequestParams
): Promise<DaemonUpdateSessionDefaultsResult> {
  if (
    params.compactionModel !== undefined &&
    !isSupportedCompactionModel(params.compactionModel)
  ) {
    throw new MetaError('Compaction model is not supported', {
      modelId: params.compactionModel,
    });
  }

  const settingsManager = SettingsManager.getInstance();
  const currentDefaults = await getDefaultSettings();
  const availableModels = currentDefaults.availableModels ?? [];
  if (params.modelId !== undefined) {
    assertSelectableDefaultModel(params.modelId, availableModels);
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
          latestGeneral?.customModels,
          !settingsManager.hasNoFactoryModelEntitlement()
        ) ?? currentDefaults.modelId);
    const latestSpecModeModelId = currentDefaults.management?.specModeModelId
      ?.disabled
      ? currentDefaults.specModeModelId
      : (resolveSelectableModelId(
          latestSessionDefaults?.specModeModel,
          availableModels,
          latestGeneral?.customModels,
          !settingsManager.hasNoFactoryModelEntitlement()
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
      autonomyLevel:
        latestSessionDefaults?.autonomyLevel ?? currentDefaults.autonomyLevel,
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
    const currentModel = params.modelId ?? latestDefaults.modelId;

    if (params.modelId !== undefined) {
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

    const nextInteractionMode =
      params.interactionMode ?? latestDefaults.interactionMode;
    const nextAutonomyLevel =
      params.autonomyLevel ?? latestDefaults.autonomyLevel;
    if (params.interactionMode !== undefined) {
      sessionDefaultSettings.interactionMode = params.interactionMode;
    }
    if (params.autonomyLevel !== undefined) {
      sessionDefaultSettings.autonomyLevel = params.autonomyLevel;
    }
    if (
      (params.interactionMode !== undefined ||
        params.autonomyLevel !== undefined) &&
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
      ...(params.enableOneHourAnthropicCaching !== undefined
        ? {
            enableOneHourAnthropicCaching: params.enableOneHourAnthropicCaching,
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

  return {
    success: true,
    defaults: await getDefaultSettings(),
  };
}
