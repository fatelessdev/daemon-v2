import { isDeepStrictEqual } from 'node:util';

import {
  CURRENT_COMPACTION_MODEL,
  SubagentAutonomyLevel,
} from '@factory/common/settings';
import { ComplexityTier } from '@factory/droid-core/tools/enums';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { getDefaultSpecSaveDir } from '@factory/runtime/spec-paths';
import { getAllowedAutonomyLevels } from '@factory/utils';
import {
  isDroidCoreModel,
  isRouterModel,
  resolveDefaultFactoryModel,
} from '@factory/utils/llm';
import { clampReasoningEffortForConfig } from '@factory/utils/models/policy';
import { SUBAGENT_INHERIT_MODEL } from '@factory/utils/settings';

import { formatLimit } from '@/components/CompactionLimitSelector';
import { safeDroidText } from '@/components/droids-view/utils';
import { MissionRole, SettingsRowId, SettingsTab } from '@/components/enums';
import {
  MISSION_ROLE_ROWS,
  MISSIONS_UNAVAILABLE_ROWS,
  PREFERENCES_UNAVAILABLE_ROWS_BOTTOM,
  PREFERENCES_UNAVAILABLE_ROWS_MIDDLE,
  PREFERENCES_UNAVAILABLE_ROWS_TOP,
  SOUNDS_UNAVAILABLE_ROWS,
  SUBAGENT_INHERIT_OPTION_ID,
  SUBAGENT_ORG_DEFAULT_OPTION_ID,
  SUBAGENT_TIER_ROWS,
} from '@/components/remote-settings/constants';
import { RemoteSettingUnavailableReason } from '@/components/remote-settings/enums';
import type { RemoteSettingRow } from '@/components/remote-settings/types';
import {
  formatAnthropicConversationCacheMode,
  formatDiffMode,
  formatLogoAnimation,
  formatToolOutputDisplay,
  formatTuiDisplay,
} from '@/components/SettingsList';
import { OutputStyleSourceKind } from '@/hooks/enums';
import { getBuiltInOutputStyleOptions } from '@/hooks/outputStyles';
import type { OutputStyleOption } from '@/hooks/types';
import { getI18n } from '@/i18n';
import {
  getReasoningEffortDisplayName,
  getTuiModelCapabilityConfig,
  getTuiModelConfig,
} from '@/models/config';
import { DEFAULT_COMPACTION_TOKEN_LIMIT } from '@/services/constants';
import { getSettingsService } from '@/services/SettingsService';
import { getThemeEngine } from '@/theme/ThemeEngine';
import { getWrappedRowCount } from '@/utils/displayWidth';
import {
  getSoundDisplayName,
  getSoundFocusModeDisplayName,
} from '@/utils/soundPlayer';

import type { TuiDisplay } from '@factory/common/cli';
import type {
  DaemonGetDefaultSettingsResult,
  DaemonUpdateSessionDefaultsRequestParams,
} from '@factory/droid-sdk-core/protocol/daemon';

type ManagementInfo = NonNullable<
  NonNullable<DaemonGetDefaultSettingsResult['management']>['modelId']
>;

function capitalize(value: string): string {
  return value.charAt(0).toUpperCase() + value.slice(1);
}

function formatOnOff(value: boolean | undefined): string {
  const { t } = getI18n();
  return value ? t('common:settings.on') : t('common:settings.off');
}

/**
 * Rows the pane draws around the list: the note and its margin, the hint
 * line, and any status lines, each wrapped at `width`. The hint line is
 * budgeted for its longest text so the list keeps its height as the
 * selection moves.
 */
export function getRemoteSettingsExtraRows({
  description,
  hints,
  statusLines,
  width,
}: {
  description: string;
  hints: readonly string[];
  statusLines: readonly string[];
  width: number;
}): number {
  const wrapped = (text: string) => getWrappedRowCount(text, width);
  return (
    wrapped(description) +
    1 +
    Math.max(1, ...hints.map(wrapped)) +
    statusLines.reduce((total, line) => total + wrapped(line), 0)
  );
}

/** Per-model compaction rows share one id, so their key names the model. */
export function getCompactionPerModelRowKey(modelId: string): string {
  return `${SettingsRowId.CompactionPerModel}:${modelId}`;
}

/** The Factory default model, chosen from the machine's built-in models. */
function getRemoteFactoryDefaultModelId(
  defaults: DaemonGetDefaultSettingsResult
): string | undefined {
  if (!defaults.availableModels) return undefined;
  return resolveDefaultFactoryModel(
    new Set(
      defaults.availableModels
        .filter((model) => !model.isCustom && !model.disabled)
        .map((model) => model.id)
    )
  );
}

/**
 * Where the machine saves specs while its setting is unset. Its factory dir
 * name (`.factory` or `.factory-dev`) comes from the user dir it reports,
 * which may be a Windows path.
 */
export function getRemoteDefaultSpecSaveDir(
  defaults: DaemonGetDefaultSettingsResult
): string {
  const userDir = defaults.specSavePresets?.userFactoryDir;
  const dirName = userDir?.split(/[\\/]/).filter(Boolean).at(-1);
  return getDefaultSpecSaveDir(dirName);
}

/**
 * The machine's default model: its own pick, else the Factory default its
 * sessions run on.
 */
export function getRemoteDefaultModelId(
  defaults: DaemonGetDefaultSettingsResult
): string | undefined {
  return defaults.modelId || getRemoteFactoryDefaultModelId(defaults);
}

/**
 * The machine's own catalog entry wins: its custom models exist only there,
 * and this machine's catalog would name them after its default model.
 */
function findRemoteModel(
  defaults: DaemonGetDefaultSettingsResult,
  modelId: string
) {
  return defaults.availableModels?.find((model) => model.id === modelId);
}

export function getRemoteModelName(
  defaults: DaemonGetDefaultSettingsResult,
  modelId: string
): string {
  const remoteName = findRemoteModel(defaults, modelId)?.displayName;
  if (remoteName) return safeDroidText(remoteName);
  // An unknown id's config carries this machine's default model's name.
  const config = getTuiModelConfig(modelId);
  return safeDroidText(config.isUnknownFallback ? modelId : config.displayName);
}

// Only the remote daemon knows its organization's reasoning policy, so a
// model it does not list falls back to this machine's capabilities alone.
function getRemoteModelReasoning(
  defaults: DaemonGetDefaultSettingsResult,
  modelId: string
) {
  return (
    defaults.availableModels?.find((model) => model.id === modelId) ??
    getTuiModelCapabilityConfig(modelId)
  );
}

export function getRemoteSupportedEfforts(
  defaults: DaemonGetDefaultSettingsResult,
  modelId: string
): ReasoningEffort[] {
  return getRemoteModelReasoning(defaults, modelId).supportedReasoningEfforts;
}

export function getRemoteDisabledEfforts(
  defaults: DaemonGetDefaultSettingsResult,
  modelId: string
): ReasoningEffort[] | undefined {
  return getRemoteModelReasoning(defaults, modelId).disabledReasoningEfforts;
}

export function getRemoteDefaultEffort(
  defaults: DaemonGetDefaultSettingsResult,
  modelId: string
): ReasoningEffort {
  return getRemoteModelReasoning(defaults, modelId).defaultReasoningEffort;
}

/**
 * The level a remote picker opens on: `current` when the remote model allows
 * it, stepped down when its organization disabled it, and the model's
 * allowed default when it is unset or unsupported.
 */
export function getRemoteEffortFor(
  defaults: DaemonGetDefaultSettingsResult,
  modelId: string,
  current: ReasoningEffort | undefined
): ReasoningEffort {
  return clampReasoningEffortForConfig(
    getRemoteModelReasoning(defaults, modelId),
    current
  );
}

export function getRemoteCompactionLimit(
  defaults: DaemonGetDefaultSettingsResult
): number {
  return defaults.compactionTokenLimit ?? DEFAULT_COMPACTION_TOKEN_LIMIT;
}

export function getRemoteAutonomyLevels(
  defaults: DaemonGetDefaultSettingsResult
): AutonomyLevel[] {
  return (
    defaults.availableAutonomyLevels ??
    getAllowedAutonomyLevels(defaults.maxAutonomyLevel)
  );
}

export function nextInCycle<T>(options: readonly T[], current: T): T {
  if (options.length === 0) return current;
  return options[(options.indexOf(current) + 1) % options.length];
}

/** Cycles "no override" through each image model the machine offers. */
export function getNextImageGenerationModel(
  defaults: DaemonGetDefaultSettingsResult
): string | null {
  const ids = (defaults.availableImageGenerationModels ?? []).map(
    (option) => option.id
  );
  // Cycling from an org default would clear the user's choice back to that
  // same default on every press, so only the user's own pick counts.
  const source = defaults.management?.imageGenerationModel?.source;
  const own =
    source === undefined || source === SettingsLevel.User
      ? defaults.imageGenerationModel
      : undefined;
  const current = own && ids.includes(own) ? own : null;
  return nextInCycle<string | null>([null, ...ids], current);
}

/** Droid Core models the machine offers as the preferred Droid Core model. */
function getRemoteDroidCoreModelIds(
  defaults: DaemonGetDefaultSettingsResult
): string[] {
  return (defaults.availableModels ?? [])
    .filter((model) => !model.disabled && isDroidCoreModel(model.id))
    .map((model) => model.id);
}

/** Cycles "Factory default" through each Droid Core model the machine offers. */
export function getNextDroidCoreModel(
  defaults: DaemonGetDefaultSettingsResult
): string | null {
  const ids = getRemoteDroidCoreModelIds(defaults);
  const current =
    defaults.droidCoreModel && ids.includes(defaults.droidCoreModel)
      ? defaults.droidCoreModel
      : null;
  return nextInCycle<string | null>([null, ...ids], current);
}

const OUTPUT_STYLE_SOURCE_KINDS: Record<SettingsLevel, OutputStyleSourceKind> =
  {
    [SettingsLevel.Org]: OutputStyleSourceKind.Organization,
    [SettingsLevel.Runtime]: OutputStyleSourceKind.Runtime,
    [SettingsLevel.User]: OutputStyleSourceKind.User,
    [SettingsLevel.Project]: OutputStyleSourceKind.Project,
    [SettingsLevel.Folder]: OutputStyleSourceKind.Folder,
    [SettingsLevel.Dynamic]: OutputStyleSourceKind.Remote,
    [SettingsLevel.BuiltIn]: OutputStyleSourceKind.BuiltIn,
  };

/** The built-in styles plus the custom ones the machine offers. */
export function getRemoteOutputStyleOptions(
  defaults: DaemonGetDefaultSettingsResult
): OutputStyleOption[] {
  const custom = (defaults.availableOutputStyles ?? []).map(
    (style): OutputStyleOption => ({
      id: style.id,
      name: style.name,
      description: style.description,
      sourceKind: style.plugin
        ? OutputStyleSourceKind.Plugin
        : // A level this client does not know yet; custom styles are mostly the user's.
          style.source
          ? OUTPUT_STYLE_SOURCE_KINDS[style.source]
          : OutputStyleSourceKind.User,
    })
  );
  return [...getBuiltInOutputStyleOptions(), ...custom];
}

function getRemoteOutputStyleName(
  defaults: DaemonGetDefaultSettingsResult
): string {
  const { t } = getI18n();
  const option = getRemoteOutputStyleOptions(defaults).find(
    (candidate) => candidate.id === defaults.outputStyle
  );
  if (!option) return t('common:settings.outputStyleUnavailable');
  return option.labelKey ? t(option.labelKey) : safeDroidText(option.name);
}

/**
 * Mission roles as their sessions resolve them: an unset role runs on the
 * Factory default model and an unset orchestrator effort on that model's
 * default, not the session defaults. The daemon already resolves worker and
 * validator.
 */
export function getRemoteMissionDefaults(
  defaults: DaemonGetDefaultSettingsResult
): Record<MissionRole, { model?: string; effort?: ReasoningEffort }> {
  const defaultModelId = getRemoteFactoryDefaultModelId(defaults);
  const orchestratorModel = defaults.missionOrchestratorModel ?? defaultModelId;
  return {
    [MissionRole.Orchestrator]: {
      model: orchestratorModel,
      effort:
        defaults.missionOrchestratorReasoningEffort ??
        (orchestratorModel
          ? getRemoteDefaultEffort(defaults, orchestratorModel)
          : undefined),
    },
    [MissionRole.Worker]: {
      model: defaults.missionSettings?.workerModel ?? defaultModelId,
      effort: defaults.missionSettings?.workerReasoningEffort,
    },
    [MissionRole.Validator]: {
      model: defaults.missionSettings?.validationWorkerModel ?? defaultModelId,
      effort: defaults.missionSettings?.validationWorkerReasoningEffort,
    },
  };
}

export function getMissionModelParams(
  role: MissionRole,
  model: string,
  effort: ReasoningEffort
): DaemonUpdateSessionDefaultsRequestParams {
  switch (role) {
    case MissionRole.Orchestrator:
      return {
        missionOrchestratorModel: model,
        missionOrchestratorReasoningEffort: effort,
      };
    case MissionRole.Worker:
      return {
        missionModelSettings: {
          workerModel: model,
          workerReasoningEffort: effort,
        },
      };
    case MissionRole.Validator:
      return {
        missionModelSettings: {
          validationWorkerModel: model,
          validationWorkerReasoningEffort: effort,
        },
      };
    default: {
      const unreachable: never = role;
      return unreachable;
    }
  }
}

export function getRemoteSubagentModel(
  defaults: DaemonGetDefaultSettingsResult,
  tier: ComplexityTier
): { model?: string; effort?: ReasoningEffort } {
  const settings = defaults.subagentModelSettings;
  const model = settings?.[`${tier}Model`];
  return {
    model: model === SUBAGENT_INHERIT_MODEL ? undefined : model,
    effort: settings?.[`${tier}ReasoningEffort`],
  };
}

export function getSubagentModelParams(
  tier: ComplexityTier,
  model: string,
  effort: ReasoningEffort | undefined
): DaemonUpdateSessionDefaultsRequestParams {
  switch (tier) {
    case ComplexityTier.Light:
      return {
        subagentModelSettings: {
          lightModel: model,
          ...(effort ? { lightReasoningEffort: effort } : {}),
        },
      };
    case ComplexityTier.Medium:
      return {
        subagentModelSettings: {
          mediumModel: model,
          ...(effort ? { mediumReasoningEffort: effort } : {}),
        },
      };
    case ComplexityTier.Heavy:
      return {
        subagentModelSettings: {
          heavyModel: model,
          ...(effort ? { heavyReasoningEffort: effort } : {}),
        },
      };
    default: {
      const unreachable: never = tier;
      return unreachable;
    }
  }
}

/**
 * The save for a subagent tier picker's extra option. Inherit is saved even
 * without an org tier default, so one an admin sets later does not take over.
 */
export function getSubagentOptionParams(
  tier: ComplexityTier,
  optionId: string
): DaemonUpdateSessionDefaultsRequestParams | undefined {
  if (optionId === SUBAGENT_ORG_DEFAULT_OPTION_ID) {
    return { subagentInheritTiers: [tier] };
  }
  if (optionId === SUBAGENT_INHERIT_OPTION_ID) {
    return getSubagentModelParams(tier, SUBAGENT_INHERIT_MODEL, undefined);
  }
  return undefined;
}

function managed(
  info: ManagementInfo | undefined
): Pick<RemoteSettingRow, 'disabled' | 'managedBy' | 'orgDefault'> {
  if (info?.disabled) {
    return { disabled: true, managedBy: info.source ?? undefined };
  }
  return { disabled: false, orgDefault: info?.source === SettingsLevel.Org };
}

type ThisComputerValues = Partial<Record<SettingsRowId, string>>;

/**
 * This computer's values for the rows its own `/settings` owns, so a remote
 * droid's settings show what actually applies to it here.
 */
export function getThisComputerValues(
  activeOrganization: string | undefined,
  /** The display this terminal is in, which a launch flag can make differ from the saved one. */
  tuiDisplay: TuiDisplay | undefined
): ThisComputerValues {
  const { t } = getI18n();
  const settings = getSettingsService();
  return {
    [SettingsRowId.DiffMode]: formatDiffMode(settings.getDiffMode(), t),
    [SettingsRowId.Theme]:
      settings.getSettings().general?.theme ??
      getThemeEngine().getActiveThemeName(),
    [SettingsRowId.ActiveOrganization]: activeOrganization,
    [SettingsRowId.ToolResultDisplay]: formatToolOutputDisplay(
      settings.getToolOutputDisplay(),
      t
    ),
    [SettingsRowId.RoutedModelVisibility]: formatOnOff(
      settings.isRoutedModelVisibilityEnabled()
    ),
    [SettingsRowId.LogoAnimation]: formatLogoAnimation(
      settings.getLogoAnimation(),
      t
    ),
    [SettingsRowId.IdeAutoConnect]: formatOnOff(settings.getIdeAutoConnect()),
    [SettingsRowId.ShowHookOutput]: formatOnOff(settings.getShowHookOutput()),
    [SettingsRowId.ShowThinking]: formatOnOff(
      settings.getShowThinkingInMainView()
    ),
    [SettingsRowId.InlineImages]: formatOnOff(settings.getInlineImages()),
    [SettingsRowId.TuiDisplay]: tuiDisplay && formatTuiDisplay(tuiDisplay, t),
    [SettingsRowId.StreamAssistantResponses]: formatOnOff(
      settings.getStreamAssistantResponses()
    ),
    [SettingsRowId.ShowTokenUsageIndicator]: formatOnOff(
      settings.getShowTokenUsageIndicator()
    ),
    [SettingsRowId.HideChangelog]: formatOnOff(settings.getHideChangelog()),
    [SettingsRowId.NerdFont]: formatOnOff(settings.getNerdFont()),
    [SettingsRowId.VimMode]: formatOnOff(settings.getVimMode()),
    [SettingsRowId.SoundVolume]: `${settings.getSoundVolume()}%`,
    [SettingsRowId.CompletionSound]: getSoundDisplayName(
      settings.getCompletionSound()
    ),
    [SettingsRowId.AwaitingInputSound]: getSoundDisplayName(
      settings.getAwaitingInputSound()
    ),
    [SettingsRowId.SoundFocusMode]: getSoundFocusModeDisplayName(
      settings.getSoundFocusMode()
    ),
  };
}

interface BuildRemoteSettingsRowsInput {
  defaults: DaemonGetDefaultSettingsResult;
  thisComputerValues: ThisComputerValues;
  /** Row key whose change is in flight; it reads "Saving…" until it lands. */
  pendingKey: string | null;
  canManageCustomModels: boolean;
  flags: {
    oneHourCaching: boolean;
    routedModelVisibility: boolean;
    outputStyle: boolean;
    /** Missions 2.0's Mission Defaults, which this computer's `/settings` edits. */
    missionV2Defaults: boolean;
    /** This computer's `/settings` shows its display row. */
    tuiFullscreen: boolean;
  };
}

interface UnavailableEntry {
  id: SettingsRowId;
  labelKey: string;
  reason: RemoteSettingUnavailableReason;
  flag?: keyof BuildRemoteSettingsRowsInput['flags'];
}

/**
 * Every `/settings` row a local session shows, in the same order, valued from
 * the machine's daemon. Rows its daemon cannot change stay visible but
 * disabled: this computer's own rows show its values, and the machine's other
 * rows say where they live.
 */
export function buildRemoteSettingsRows({
  defaults,
  thisComputerValues,
  pendingKey,
  canManageCustomModels,
  flags,
}: BuildRemoteSettingsRowsInput): RemoteSettingRow[] {
  const { t } = getI18n();
  const management = defaults.management;
  const unavailableValue = t('common:settings.remote.unavailableValue');
  const modelEffort = (model?: string, effort?: ReasoningEffort) => {
    if (!model) return unavailableValue;
    const name = getRemoteModelName(defaults, model);
    return effort ? `${name} / ${getReasoningEffortDisplayName(effort)}` : name;
  };

  const rows: RemoteSettingRow[] = [];
  const add = (
    row: Omit<RemoteSettingRow, 'key' | 'disabled'> &
      Partial<Pick<RemoteSettingRow, 'key' | 'disabled'>>
  ) => {
    const key = row.key ?? row.id;
    rows.push({
      ...row,
      // A row changed elsewhere is never editable here.
      disabled: row.unavailable !== undefined || (row.disabled ?? false),
      key,
      value:
        key === pendingKey ? t('common:settings.remote.saving') : row.value,
    });
  };
  const addOnMachine = (row: Pick<RemoteSettingRow, 'id' | 'label' | 'tab'>) =>
    add({
      id: row.id,
      label: row.label,
      tab: row.tab,
      value: unavailableValue,
      unavailable: { reason: RemoteSettingUnavailableReason.DroidMachine },
    });
  const addUnavailable = (
    entries: readonly UnavailableEntry[],
    tab: SettingsTab
  ) => {
    for (const entry of entries) {
      if (entry.flag && !flags[entry.flag]) continue;
      const row = { id: entry.id, label: t(entry.labelKey), tab };
      if (entry.reason === RemoteSettingUnavailableReason.ThisComputer) {
        add({
          ...row,
          value: thisComputerValues[entry.id] ?? unavailableValue,
          unavailable: {
            reason: entry.reason,
            localRow: { tab, id: entry.id },
          },
        });
      } else {
        addOnMachine(row);
      }
    }
  };
  // A daemon older than a field leaves it out and cannot change it.
  const addIfSupported = (
    supported: boolean,
    row: Omit<RemoteSettingRow, 'key' | 'disabled'> &
      Partial<Pick<RemoteSettingRow, 'disabled'>>
  ) => {
    if (supported) add(row);
    else addOnMachine(row);
  };

  // Session Defaults tab
  if (canManageCustomModels) {
    add({
      id: SettingsRowId.CustomModels,
      label: t('common:customModels.title'),
      value: t('common:settings.configure'),
      tab: SettingsTab.Session,
    });
  }
  const modelId = getRemoteDefaultModelId(defaults);
  add({
    id: SettingsRowId.Model,
    label: t('common:settings.defaultModel'),
    value: modelId ? getRemoteModelName(defaults, modelId) : unavailableValue,
    tab: SettingsTab.Session,
    ...managed(management?.modelId),
  });
  const reasoningManagement = managed(management?.reasoningEffort);
  add({
    id: SettingsRowId.Reasoning,
    label: t('common:settings.defaultReasoningLevel'),
    value: getReasoningEffortDisplayName(
      defaults.reasoningEffort ?? ReasoningEffort.High
    ),
    tab: SettingsTab.Session,
    ...reasoningManagement,
    disabled:
      reasoningManagement.disabled ||
      !modelId ||
      getRemoteSupportedEfforts(defaults, modelId).length <= 1,
  });
  add({
    id: SettingsRowId.InteractionMode,
    label: t('common:settings.defaultInteractionMode'),
    value:
      defaults.interactionMode === DroidInteractionMode.Spec
        ? t('common:modes.spec')
        : t('common:modes.auto'),
    tab: SettingsTab.Session,
    ...managed(management?.interactionMode),
  });
  add({
    id: SettingsRowId.AutonomyLevel,
    label: t('common:settings.defaultAutonomyLevel'),
    value: capitalize(defaults.autonomyLevel ?? AutonomyLevel.Off),
    tab: SettingsTab.Session,
    ...managed(management?.autonomyLevel),
  });
  add({
    id: SettingsRowId.SpecModeModel,
    label: t('common:settings.defaultSpecModeModel'),
    value: defaults.specModeModelId
      ? getRemoteModelName(defaults, defaults.specModeModelId)
      : t('common:settings.sameAsMain'),
    tab: SettingsTab.Session,
    ...managed(management?.specModeModelId),
  });
  const imageModels = defaults.availableImageGenerationModels ?? [];
  if (imageModels.length > 0) {
    const selected = imageModels.find(
      (option) => option.id === defaults.imageGenerationModel
    );
    add({
      id: SettingsRowId.ImageGenerationModel,
      label: t('common:settings.imageGenerationModel'),
      value: safeDroidText(
        selected?.name ??
          t('common:settings.factoryDefaultModel', {
            model: defaults.imageGenerationModelFallback?.name,
          })
      ),
      tab: SettingsTab.Session,
      ...managed(management?.imageGenerationModel),
    });
  }

  if (getRemoteDroidCoreModelIds(defaults).length > 0) {
    const fallback = defaults.droidCoreModelFallback;
    add({
      id: SettingsRowId.DroidCoreModel,
      label: t('common:settings.droidCoreModel'),
      value: defaults.droidCoreModel
        ? getRemoteModelName(defaults, defaults.droidCoreModel)
        : fallback
          ? t('common:settings.factoryDefaultModel', {
              model: getRemoteModelName(defaults, fallback),
            })
          : t('common:settings.factoryDefault'),
      tab: SettingsTab.Session,
    });
  }

  // Mission Defaults tab
  const missions = getRemoteMissionDefaults(defaults);
  const missionManagement = management?.mission;
  if (flags.missionV2Defaults) {
    addUnavailable(MISSIONS_UNAVAILABLE_ROWS, SettingsTab.Missions);
    add({
      id: SettingsRowId.MissionV1Header,
      label: t('common:settings.missionV1Header'),
      value: '',
      tab: SettingsTab.Missions,
      disabled: true,
    });
  }
  for (const { role, rowId, labelKey, managementKey } of MISSION_ROLE_ROWS) {
    add({
      id: rowId,
      label: t(labelKey),
      value: modelEffort(missions[role].model, missions[role].effort),
      tab: SettingsTab.Missions,
      ...managed(missionManagement?.[managementKey]),
    });
  }
  add({
    id: SettingsRowId.MissionSkipScrutiny,
    label: t('common:missionModels.skipScrutiny'),
    value: formatOnOff(defaults.missionSettings?.skipScrutiny),
    tab: SettingsTab.Missions,
    ...managed(missionManagement?.skipScrutiny),
  });
  add({
    id: SettingsRowId.MissionSkipUserTesting,
    label: t('common:missionModels.skipUserTesting'),
    value: formatOnOff(defaults.missionSettings?.skipUserTesting),
    tab: SettingsTab.Missions,
    ...managed(missionManagement?.skipUserTesting),
  });

  // Session Defaults tab, continued: compaction and caching
  add({
    id: SettingsRowId.CompactionLimit,
    label: t('common:settings.compactionTokenLimit'),
    value: formatLimit(getRemoteCompactionLimit(defaults)),
    tab: SettingsTab.Session,
    ...managed(management?.compactionTokenLimit),
  });
  const perModelManagement = managed(management?.compactionTokenLimitPerModel);
  add({
    id: SettingsRowId.CompactionPerModelHeader,
    label: t('common:settings.compactionPerModelHeader'),
    value: '',
    tab: SettingsTab.Session,
    disabled: true,
  });
  for (const [perModelId, limit] of Object.entries(
    defaults.compactionTokenLimitPerModel ?? {}
  )) {
    if (isRouterModel(perModelId)) continue;
    add({
      id: SettingsRowId.CompactionPerModel,
      key: getCompactionPerModelRowKey(perModelId),
      label: `  ${getRemoteModelName(defaults, perModelId)}`,
      value: formatLimit(limit),
      tab: SettingsTab.Session,
      modelId: perModelId,
      ...perModelManagement,
    });
  }
  add({
    id: SettingsRowId.CompactionPerModelAdd,
    label: t('common:settings.compactionPerModelAdd'),
    value: '+',
    tab: SettingsTab.Session,
    ...perModelManagement,
  });
  add({
    id: SettingsRowId.CompactionModel,
    label: t('common:settings.compactionModel'),
    value:
      !defaults.compactionModel ||
      defaults.compactionModel === CURRENT_COMPACTION_MODEL
        ? t('common:settings.compactionModelCurrent')
        : getRemoteModelName(defaults, defaults.compactionModel),
    tab: SettingsTab.Session,
    ...managed(management?.compactionModel),
  });
  if (flags.oneHourCaching) {
    const cacheMode = defaults.anthropicConversationCacheMode;
    addIfSupported(cacheMode !== undefined, {
      id: SettingsRowId.AnthropicConversationCacheMode,
      label: t('common:settings.anthropicConversationCacheMode'),
      value:
        cacheMode === undefined
          ? unavailableValue
          : formatAnthropicConversationCacheMode(cacheMode, t),
      tab: SettingsTab.Session,
      ...managed(management?.anthropicConversationCacheMode),
    });
  }

  // Preferences tab
  const preferences = SettingsTab.Preferences;
  addUnavailable(PREFERENCES_UNAVAILABLE_ROWS_TOP, preferences);
  if (flags.outputStyle) {
    addIfSupported(defaults.outputStyle !== undefined, {
      id: SettingsRowId.OutputStyle,
      label: t('common:settings.outputStyle'),
      value: getRemoteOutputStyleName(defaults),
      tab: preferences,
      ...managed(management?.outputStyle),
    });
  }
  add({
    id: SettingsRowId.CloudSessionSync,
    label: t('common:settings.cloudSessionSync'),
    value: formatOnOff(defaults.cloudSessionSync ?? true),
    tab: preferences,
    ...managed(management?.cloudSessionSync),
  });
  addUnavailable(PREFERENCES_UNAVAILABLE_ROWS_MIDDLE, preferences);
  addIfSupported(defaults.includeCoAuthoredByDroid !== undefined, {
    id: SettingsRowId.IncludeCoauthoredByDroid,
    label: t('common:settings.includeCoAuthor'),
    value: formatOnOff(defaults.includeCoAuthoredByDroid),
    tab: preferences,
    ...managed(management?.includeCoAuthoredByDroid),
  });
  addIfSupported(defaults.enableDroidShield !== undefined, {
    id: SettingsRowId.EnableDroidShield,
    label: t('common:settings.droidShield'),
    value: formatOnOff(defaults.enableDroidShield),
    tab: preferences,
    ...managed(management?.enableDroidShield),
  });
  addIfSupported(defaults.hooksDisabled !== undefined, {
    id: SettingsRowId.HooksEnabled,
    label: t('common:settings.hooks'),
    value: defaults.hooksDisabled
      ? t('common:settings.hooksDisabled')
      : t('common:settings.hooksEnabled'),
    tab: preferences,
    ...managed(management?.hooksDisabled),
  });
  addUnavailable(PREFERENCES_UNAVAILABLE_ROWS_BOTTOM, preferences);
  add({
    id: SettingsRowId.SpecSaveDir,
    label: t('common:settings.specSaveDirectory'),
    value: safeDroidText(
      defaults.specSaveDir || getRemoteDefaultSpecSaveDir(defaults)
    ),
    tab: preferences,
    ...managed(management?.specSaveDir),
  });

  // Sounds tab
  addUnavailable(SOUNDS_UNAVAILABLE_ROWS, SettingsTab.Sounds);
  // Subagent sounds play on the droid's machine. The label matches the
  // untranslated one in this computer's `/settings`.
  addOnMachine({
    id: SettingsRowId.SubagentSound,
    label: 'Subagent sounds',
    tab: SettingsTab.Sounds,
  });

  // Subagents tab
  add({
    id: SettingsRowId.SubagentAutonomy,
    label: t('common:settings.subagentAutonomyLevel'),
    value: capitalize(
      defaults.subagentAutonomyLevel ?? SubagentAutonomyLevel.Inherit
    ),
    tab: SettingsTab.Subagents,
    ...managed(management?.subagentAutonomyLevel),
  });
  for (const { tier, rowId } of SUBAGENT_TIER_ROWS) {
    const { model, effort } = getRemoteSubagentModel(defaults, tier);
    add({
      id: rowId,
      label: t(`common:settings.${tier}TaskModel`),
      value: model
        ? modelEffort(model, effort)
        : t('common:settings.subagentTaskInherit'),
      tab: SettingsTab.Subagents,
      ...managed(management?.subagent?.[`${tier}Model`]),
    });
  }
  return rows;
}

const nullToUndefined = <T>(value: T | null | undefined): T | undefined =>
  value === null ? undefined : value;

/**
 * Whether the machine kept what was sent. A daemon older than a field strips
 * it and answers success, so the returned defaults are the only tell.
 * Reasoning efforts are left out: the daemon clamps them to the model.
 */
export function isUpdateReflected(
  params: DaemonUpdateSessionDefaultsRequestParams,
  defaults: DaemonGetDefaultSettingsResult
): boolean {
  const checks: boolean[] = [];
  const expect = (sent: unknown, kept: unknown) => {
    if (sent !== undefined) checks.push(isDeepStrictEqual(sent, kept));
  };
  expect(params.compactionTokenLimit, defaults.compactionTokenLimit);
  expect(
    params.compactionTokenLimitPerModel,
    defaults.compactionTokenLimitPerModel
  );
  expect(params.compactionModel, defaults.compactionModel);
  expect(
    params.anthropicConversationCacheMode,
    defaults.anthropicConversationCacheMode
  );
  expect(params.cloudSessionSync, defaults.cloudSessionSync);
  expect(params.includeCoAuthoredByDroid, defaults.includeCoAuthoredByDroid);
  expect(params.enableDroidShield, defaults.enableDroidShield);
  expect(params.hooksDisabled, defaults.hooksDisabled);
  expect(params.outputStyle, defaults.outputStyle);
  if (params.specSaveDir !== undefined) {
    expect(nullToUndefined(params.specSaveDir)?.trim(), defaults.specSaveDir);
  }
  if (params.subagentAutonomyLevel !== undefined) {
    expect(
      nullToUndefined(params.subagentAutonomyLevel),
      defaults.subagentAutonomyLevel
    );
  }
  if (params.missionOrchestratorModel !== undefined) {
    expect(
      nullToUndefined(params.missionOrchestratorModel),
      defaults.missionOrchestratorModel
    );
  }
  const mission = params.missionModelSettings;
  expect(mission?.workerModel, defaults.missionSettings?.workerModel);
  expect(
    mission?.validationWorkerModel,
    defaults.missionSettings?.validationWorkerModel
  );
  expect(mission?.skipScrutiny, defaults.missionSettings?.skipScrutiny);
  expect(mission?.skipUserTesting, defaults.missionSettings?.skipUserTesting);
  const subagent = params.subagentModelSettings;
  for (const tier of Object.values(ComplexityTier)) {
    expect(
      subagent?.[`${tier}Model`],
      defaults.subagentModelSettings?.[`${tier}Model`]
    );
    if (params.subagentInheritTiers?.includes(tier)) {
      // An org default can still fill the tier once the user's pick is gone.
      const source = defaults.management?.subagent?.[`${tier}Model`]?.source;
      checks.push(
        source === undefined
          ? defaults.subagentModelSettings?.[`${tier}Model`] === undefined
          : source !== SettingsLevel.User
      );
    }
  }
  if (typeof params.imageGenerationModel === 'string') {
    expect(params.imageGenerationModel, defaults.imageGenerationModel);
  }
  if (params.droidCoreModel !== undefined) {
    expect(nullToUndefined(params.droidCoreModel), defaults.droidCoreModel);
  }
  return checks.every(Boolean);
}
