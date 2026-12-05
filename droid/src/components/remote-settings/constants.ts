import { ComplexityTier } from '@factory/droid-core/tools/enums';

import { MissionRole, SettingsRowId } from '@/components/enums';
import { RemoteSettingUnavailableReason } from '@/components/remote-settings/enums';

export const SUBAGENT_INHERIT_OPTION_ID = '__remote_subagent_inherit__';
export const SUBAGENT_ORG_DEFAULT_OPTION_ID = '__subagent_org_default__';
export const SPEC_SAME_AS_MAIN_OPTION_ID = '__remote_spec_same_as_main__';

export const MISSION_ROLE_ROWS = [
  {
    role: MissionRole.Orchestrator,
    rowId: SettingsRowId.MissionOrchestratorModel,
    labelKey: 'common:missionModelPicker.orchestratorModel',
    managementKey: 'orchestratorModel',
  },
  {
    role: MissionRole.Worker,
    rowId: SettingsRowId.MissionWorkerModel,
    labelKey: 'common:missionModels.workerModel',
    managementKey: 'workerModel',
  },
  {
    role: MissionRole.Validator,
    rowId: SettingsRowId.MissionValidatorModel,
    labelKey: 'common:missionModels.validatorModel',
    managementKey: 'validationWorkerModel',
  },
] as const;

export const SUBAGENT_TIER_ROWS = [
  { tier: ComplexityTier.Light, rowId: SettingsRowId.LightTask },
  { tier: ComplexityTier.Medium, rowId: SettingsRowId.MediumTask },
  { tier: ComplexityTier.Heavy, rowId: SettingsRowId.HeavyTask },
] as const;

const { ThisComputer, DroidMachine } = RemoteSettingUnavailableReason;

/**
 * Preferences rows above Output style and Cloud session sync, in the local
 * `/settings` order.
 */
export const PREFERENCES_UNAVAILABLE_ROWS_TOP = [
  {
    id: SettingsRowId.DiffMode,
    labelKey: 'common:settings.diffDisplayMode',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.Theme,
    labelKey: 'common:settings.theme',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.ActiveOrganization,
    labelKey: 'common:settings.activeOrganization',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.ToolResultDisplay,
    labelKey: 'common:settings.toolResultDisplay',
    reason: ThisComputer,
  },
] as const;

/** Preferences rows between Cloud session sync and Co-author. */
export const PREFERENCES_UNAVAILABLE_ROWS_MIDDLE = [
  {
    id: SettingsRowId.RoutedModelVisibility,
    labelKey: 'common:settings.routedModelVisibility',
    reason: ThisComputer,
    flag: 'routedModelVisibility',
  },
  {
    id: SettingsRowId.LogoAnimation,
    labelKey: 'common:settings.logoAnimation',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.IdeAutoConnect,
    labelKey: 'common:settings.ideAutoConnect',
    reason: ThisComputer,
  },
] as const;

/** Preferences rows between Hooks and the spec folder. */
export const PREFERENCES_UNAVAILABLE_ROWS_BOTTOM = [
  {
    id: SettingsRowId.ShowHookOutput,
    labelKey: 'common:settings.showHookOutput',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.ShowThinking,
    labelKey: 'common:settings.showThinking',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.InlineImages,
    labelKey: 'common:settings.inlineImages',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.TuiDisplay,
    labelKey: 'common:settings.tuiDisplay',
    reason: ThisComputer,
    flag: 'tuiFullscreen',
  },
  {
    id: SettingsRowId.StreamAssistantResponses,
    labelKey: 'common:settings.streamResponses',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.ShowTokenUsageIndicator,
    labelKey: 'common:settings.showContextWindow',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.HideChangelog,
    labelKey: 'common:settings.hideChangelog',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.NerdFont,
    labelKey: 'common:settings.nerdFont',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.VimMode,
    labelKey: 'common:settings.vimMode',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.SpecSaveEnabled,
    labelKey: 'common:settings.saveSpecMarkdown',
    reason: DroidMachine,
  },
  {
    id: SettingsRowId.OpenSettingsFile,
    labelKey: 'common:settings.editAllowDenyList',
    reason: DroidMachine,
  },
] as const;

/** Mission Defaults belong to the account, edited from this computer. */
export const MISSIONS_UNAVAILABLE_ROWS = [
  {
    id: SettingsRowId.MissionV2Defaults,
    labelKey: 'common:settings.missionV2Defaults',
    reason: ThisComputer,
  },
] as const;

/** These sounds play on the computer showing the droid. */
export const SOUNDS_UNAVAILABLE_ROWS = [
  {
    id: SettingsRowId.SoundVolume,
    labelKey: 'common:settings.soundVolume',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.CompletionSound,
    labelKey: 'common:settings.completionSound',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.AwaitingInputSound,
    labelKey: 'common:settings.awaitingInputSound',
    reason: ThisComputer,
  },
  {
    id: SettingsRowId.SoundFocusMode,
    labelKey: 'common:settings.playSounds',
    reason: ThisComputer,
  },
] as const;
