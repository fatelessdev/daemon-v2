import { Box, Text } from 'ink';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  DiffMode,
  LogoAnimationMode,
  OutputStyle,
  ToolOutputDisplay,
  TuiDisplay,
} from '@factory/common/cli';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { type UserModelSelection } from '@factory/common/llm';
import {
  CURRENT_COMPACTION_MODEL,
  DEFAULT_GENERAL_SETTINGS,
  type HookSettings,
  type Settings,
} from '@factory/common/settings';
import {
  DiffMode as DiffModeEnum,
  SoundFocusMode,
  SubagentAutonomyLevel,
  SubagentSoundMode,
} from '@factory/common/settings';
import { ComplexityTier } from '@factory/droid-core/tools/enums';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import {
  AnthropicConversationCacheMode,
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException } from '@factory/logging';
import { getDefaultSpecSaveDir } from '@factory/runtime/spec-paths';
import {
  getAllowedAutonomyLevels,
  resolveInteractionSettingsWithLegacyFallback,
} from '@factory/utils';
import { isRouterModel, parseUserModelSelection } from '@factory/utils/llm';
import { resolveAnthropicConversationCacheMode } from '@factory/utils/settings';

import {
  getMissionDefaultsAccess,
  isMissionDefaultsSupported,
} from '@/api/missionDefaults';
import {
  ActiveOrganizationSelector,
  fetchActiveOrganizationOptions,
} from '@/components/ActiveOrganizationSelector';
import { AwaitingInputSoundSelector } from '@/components/AwaitingInputSoundSelector';
import { COLORS } from '@/components/chat/themedColors';
import {
  STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT,
  STANDARD_MENU_VISIBLE_ROW_COUNT,
} from '@/components/common/constants';
import { FilterableMenuContainer } from '@/components/common/FilterableMenuContainer';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { CompactionLimitSelector } from '@/components/CompactionLimitSelector';
import {
  MissionRole,
  SettingsRowId,
  SettingsScope,
  SettingsTab,
} from '@/components/enums';
import { GlobalSpecModeModelConfigurator } from '@/components/GlobalSpecModeModelConfigurator';
import { MissionDefaultsEditor } from '@/components/mission-defaults/MissionDefaultsEditor';
import type { MissionDefaultsEntry } from '@/components/mission-defaults/types';
import { getMissionDefaultsSummary } from '@/components/mission-defaults/utils';
import { ModelSelector } from '@/components/ModelSelector';
import { OutputStyleSelector } from '@/components/OutputStyleSelector';
import { ReasoningEffortSelector } from '@/components/ReasoningEffortSelector';
import { SUBAGENT_ORG_DEFAULT_OPTION_ID } from '@/components/remote-settings/constants';
import { SoundFocusModeSelector } from '@/components/SoundFocusModeSelector';
import { SoundSelector } from '@/components/SoundSelector';
import { SoundVolumeSelector } from '@/components/SoundVolumeSelector';
import { SpecSaveDirSelector } from '@/components/SpecSaveDirSelector';
import { SubagentSoundSelector } from '@/components/SubagentSoundSelector';
import { ThemeSelector } from '@/components/ThemeSelector';
import type {
  SettingsEditorStatus,
  SettingsListInitialRow,
  TuiDisplayControl,
} from '@/components/types';
import { KeypressLayer } from '@/contexts/enums';
import { useFeatureFlagValue } from '@/feature-flags/hooks';
import { areMissionsHidden } from '@/feature-flags/service';
import {
  getOutputStyleOptions,
  getOutputStyleSelection,
} from '@/hooks/outputStyles';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMissionDefaults } from '@/hooks/useMissionDefaults';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import {
  getAllowedDroidCoreModelIds,
  getDefaultModelId,
  resolveDroidCoreModel,
} from '@/models/availability';
import {
  getModelDefaultReasoningEffort,
  getTuiModelConfig,
  getReasoningEffortDisplayName,
} from '@/models/config';
import { resolveIfFactoryRouterOrFallback } from '@/models/factoryRouterAvailability';
import {
  SETTINGS_LIST_CHROME_ROWS,
  SETTINGS_MENU_EDITOR_STATUS_ROWS,
  SETTINGS_MENU_LIST_SAFETY_ROWS,
  SETTINGS_SECTION_HEADER_ROW_IDS,
  SETTINGS_MENU_OUTER_CHROME_ROWS,
} from '@/panes/constants';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import type { DefaultSettingsUpdateParams } from '@/services/daemon/types';
import { getEditorService } from '@/services/EditorService';
import {
  describeHooksSaveError,
  getHooksManagerService,
} from '@/services/HooksManagerService';
import { isMissionsV2TuiEnabled } from '@/services/mission/missionV2Access';
import { getSandboxService } from '@/services/SandboxService';
import { getSessionService } from '@/services/SessionService';
import {
  getSettingsService,
  legacyToolResultDisplay,
} from '@/services/SettingsService';
import type { SettingManagementInfo } from '@/services/types';
import { TuiDisplaySource } from '@/telemetry/enums';
import { applyThemeSelection } from '@/theme/applyThemeChange';
import { getThemeEngine } from '@/theme/ThemeEngine';
import {
  displayWidth as getDisplayWidth,
  padEndByDisplayWidth,
} from '@/utils/displayWidth';
import { findProjectFactoryWithinGit } from '@/utils/factoryPaths';
import {
  applyComplexityReasoningCeiling,
  clampReasoningEffortForModel,
} from '@/utils/modelUtils';
import { cleanPastedText } from '@/utils/pasteHandler';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import {
  getSoundDisplayName,
  getSoundFocusModeDisplayName,
} from '@/utils/soundPlayer';
import type { SoundOption } from '@/utils/types';

import type { TFunction } from 'i18next';

interface SettingsListProps {
  onManageCustomModels?: () => void;
  settings: Settings;
  onClose: () => void;
  onActiveOrganizationChanged?: () => Promise<void> | void;
  /** A theme or terminal-color change restyled the transcript; redraw it. */
  onThemeChanged?: () => void;
  /** The chat's display; without it, its row is hidden. */
  tuiDisplay?: TuiDisplayControl;
  editorStatus?: SettingsEditorStatus | null;
  onEditSettingsFile?: () => void;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
  /**
   * Reports the current-tab, search-independent selectable-item count up to the
   * host so the pane can content-size to it (reflows on tab switch, never on a
   * search keystroke since the query is excluded). Reports `undefined` while a
   * full-pane sub-selector is open, so that view keeps the preference-path
   * budget instead of the list count.
   */
  onRowCountChange?: (count: number | undefined) => void;
  initialRow?: SettingsListInitialRow;
  /**
   * Lets the Missions tab open Missions 2.0's Mission Defaults above the
   * Missions 1.0 settings; without it the tab lists only the latter.
   */
  missionDefaults?: MissionDefaultsEntry;
  /** Which settings it lists, by `SETTINGS_SCOPE_ROWS`. */
  scope?: SettingsScope;
}

// The MenuContainer/search/safety/editor-status chrome rows are single-sourced
// in @/panes/constants so the content-height resolver and this menu's
// visible-row windowing can never disagree (no blank intra-box padding).
const MIN_SETTINGS_MENU_ROWS = 3;

/** Rows that only change how this computer draws chats. */
const DISPLAY_SETTINGS_ROW_IDS: ReadonlySet<string> = new Set<SettingsRowId>([
  SettingsRowId.ToolResultDisplay,
  SettingsRowId.ShowHookOutput,
  SettingsRowId.ShowThinking,
]);

/** The rows each scope lists; a tab left with none of them is not shown. */
const SETTINGS_SCOPE_ROWS: Record<
  SettingsScope,
  (row: { id: string; tab: SettingsTab }) => boolean
> = {
  [SettingsScope.All]: () => true,
  [SettingsScope.DisplayRows]: (row) => DISPLAY_SETTINGS_ROW_IDS.has(row.id),
  // Switching organization starts a new session in the chat on screen.
  [SettingsScope.MachineWide]: (row) =>
    row.tab !== SettingsTab.Session &&
    row.id !== SettingsRowId.ActiveOrganization,
};

// path resolution moved to utils/factoryPaths

function getSubagentSoundDisplayName(mode: SubagentSoundMode): string {
  switch (mode) {
    case SubagentSoundMode.Off:
      return 'Off';
    case SubagentSoundMode.Quiet:
      return 'Quiet (bell only)';
    case SubagentSoundMode.Inherit:
      return 'Inherit from parent';
    default:
      return 'Off';
  }
}

export function formatDiffMode(mode: DiffMode, t: TFunction): string {
  return mode === DiffModeEnum.Github
    ? t('common:settings.diffGithub')
    : t('common:settings.diffUnified');
}

export function formatTuiDisplay(display: TuiDisplay, t: TFunction): string {
  return display === TuiDisplay.Fullscreen
    ? t('common:settings.tuiFullscreen')
    : t('common:settings.tuiScrollback');
}

const TOOL_OUTPUT_DISPLAY_LABEL_KEYS: Record<ToolOutputDisplay, string> = {
  [ToolOutputDisplay.Compact]: 'common:settings.toolResultCompact',
  [ToolOutputDisplay.Concise]: 'common:settings.toolResultConcise',
  [ToolOutputDisplay.Minimal]: 'common:settings.toolResultMinimal',
  [ToolOutputDisplay.Expanded]: 'common:settings.toolResultExpanded',
};

export function formatToolOutputDisplay(
  display: ToolOutputDisplay,
  t: TFunction
): string {
  return t(TOOL_OUTPUT_DISPLAY_LABEL_KEYS[display]);
}

/** With the release gate off, only the two modes older CLIs know. */
function nextToolOutputDisplay(
  current: ToolOutputDisplay,
  conciseEnabled: boolean
): ToolOutputDisplay {
  const cycle = conciseEnabled
    ? [
        ToolOutputDisplay.Expanded,
        ToolOutputDisplay.Concise,
        ToolOutputDisplay.Minimal,
      ]
    : [ToolOutputDisplay.Expanded, ToolOutputDisplay.Compact];
  const index = cycle.indexOf(current);
  return cycle[(index + 1) % cycle.length];
}

const ANTHROPIC_CONVERSATION_CACHE_MODE_LABEL_KEYS: Record<
  AnthropicConversationCacheMode,
  string
> = {
  [AnthropicConversationCacheMode.FiveMinutes]:
    'common:settings.anthropicCacheFiveMinutes',
  [AnthropicConversationCacheMode.OneHour]:
    'common:settings.anthropicCacheOneHour',
  [AnthropicConversationCacheMode.FiveMinutesWithOneHourKeepalive]:
    'common:settings.anthropicCacheFiveMinutesWithKeepalive',
};

export function formatAnthropicConversationCacheMode(
  mode: AnthropicConversationCacheMode,
  t: TFunction
): string {
  return t(ANTHROPIC_CONVERSATION_CACHE_MODE_LABEL_KEYS[mode]);
}

export function nextAnthropicConversationCacheMode(
  current: AnthropicConversationCacheMode
): AnthropicConversationCacheMode {
  const cycle = Object.values(AnthropicConversationCacheMode);
  return cycle[(cycle.indexOf(current) + 1) % cycle.length];
}

export function formatLogoAnimation(
  mode: LogoAnimationMode,
  t: TFunction
): string {
  if (mode === LogoAnimationMode.Once) return t('common:settings.logoOnce');
  if (mode === LogoAnimationMode.Always) return t('common:settings.logoAlways');
  return t('common:settings.off');
}

function sanitizeOutputStyleText(value: string): string {
  return sanitizeTerminalDisplayText(value, { stripSgr: true }).replace(
    /\s*\n+\s*/g,
    ' '
  );
}

/**
 * The next pick in a "Factory default, then each option" cycle, where
 * `undefined` is the Factory default. A current pick missing from `options`
 * restarts the cycle at the Factory default.
 */
function cycleOptionalModel<T extends string>(
  options: readonly T[],
  current: string | undefined
): T | undefined {
  if (current === undefined) return options[0];
  const index = options.findIndex((option) => option === current);
  return index === -1 ? undefined : options[index + 1];
}

const SUBAGENT_INHERIT_OPTION_ID = '__subagent_inherit__';

type SettingsFileEditOutcome =
  | { kind: 'error'; path: string; detail?: string }
  | { kind: 'opened-async'; path: string }
  | { kind: 'reloaded' };

/** Session defaults as the settings service accepted them. */
type AcceptedSessionDefaults = {
  model: string;
  reasoningEffort: ReasoningEffort;
  interactionMode: DroidInteractionMode;
  autonomyLevel: AutonomyLevel;
};

/**
 * Hand a Session Defaults change to the daemon adapter as a background commit
 * and return the values that landed in memory, for the caller to repaint from.
 *
 * `updateDefaultSettings` runs its in-memory setters before its first `await`,
 * so the accepted state is already readable when this returns. Repainting from
 * it rather than from the request keeps the row honest when a setter clamps the
 * value or rejects it outright - an org-blocked model throws in `setModel`,
 * which surfaces here as a rejected promise and an unchanged reading, not as an
 * accepted change. The disk write and daemon refresh have nothing left to gate;
 * a failure past that point can only be reported.
 */
function commitDefaultSettings(
  params: DefaultSettingsUpdateParams,
  failureContext: string
): AcceptedSessionDefaults {
  void getTuiDaemonAdapter()
    .updateDefaultSettings(params)
    .catch((error) => {
      logException(error, failureContext);
    });
  const settingsService = getSettingsService();
  // The adapter's uncapped resolution: the caller copies this into the
  // settings the rows read, and the rows cap it to the org maximum.
  const interaction = resolveInteractionSettingsWithLegacyFallback(
    {
      interactionMode: settingsService.getInteractionMode(),
      autonomyLevel: settingsService.getAutonomyLevel(),
      autonomyMode: settingsService.getAutonomyMode(),
    },
    undefined
  );
  return {
    model: settingsService.getModel(),
    reasoningEffort: settingsService.getReasoningEffort(),
    interactionMode: interaction.interactionMode ?? DroidInteractionMode.Auto,
    autonomyLevel: interaction.autonomyLevel ?? AutonomyLevel.Off,
  };
}

/**
 * Opens settings.json in the configured editor ($VISUAL/$EDITOR, honored as-is).
 * Synchronous editors (vim/nano) suspend the TUI and, once closed, reload
 * settings and reinitialize the sandbox so allow/deny edits apply immediately.
 */
export async function openSettingsFileForEditing(): Promise<SettingsFileEditOutcome> {
  const settingsPath = getSettingsService().getSettingsFilePath();
  try {
    const result = await getEditorService().openFileAndWait(settingsPath);
    if (!result.success) {
      return { kind: 'error', path: settingsPath, detail: result.error };
    }
    if (result.isAsyncEditor) {
      return { kind: 'opened-async', path: settingsPath };
    }
    await getSettingsService().refreshFromSettingsManager();
    // The sandbox manager caches its policy from settings, so re-apply the
    // freshly reloaded sandbox config (allow/deny paths) before reporting done.
    try {
      await getSandboxService().reinitialize(
        getSettingsService().getSettings().general?.sandbox
      );
    } catch (sandboxError) {
      logException(
        sandboxError,
        '[SettingsList] Failed to reinitialize sandbox after settings reload'
      );
    }
    return { kind: 'reloaded' };
  } catch (error) {
    logException(
      error,
      '[SettingsList] Failed to open settings file for editing'
    );
    return {
      kind: 'error',
      path: settingsPath,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export function SettingsList({
  onManageCustomModels,
  settings,
  onClose,
  onActiveOrganizationChanged,
  onThemeChanged,
  tuiDisplay,
  editorStatus: hostEditorStatus,
  onEditSettingsFile,
  paneHeight,
  onRowCountChange,
  initialRow,
  missionDefaults,
  scope = SettingsScope.All,
}: SettingsListProps) {
  const { t } = useTranslation();
  const inlineImagesEnabled = useFeatureFlagValue(
    FactoryFeatureFlags.CliInlineImages
  );
  const conciseToolOutputEnabled = useFeatureFlagValue(
    FactoryFeatureFlags.TuiConciseToolOutput
  );
  const missionsV2Enabled = isMissionsV2TuiEnabled();
  const anthropicCacheModeAvailable = useFeatureFlagValue(
    FactoryFeatureFlags.OneHourAnthropicCaching
  );
  const outputStyleEnabled = useFeatureFlagValue(
    FactoryFeatureFlags.OutputStyleSetting
  );
  const routedModelVisibilityAvailable = useFeatureFlagValue(
    FactoryFeatureFlags.FactoryRouterPickVisibility
  );
  const missionsHidden = areMissionsHidden();
  const missionsTabHidden = !missionsV2Enabled && missionsHidden;
  const { width: terminalWidth } = useTerminalDimensions();
  const [selectedTab, setSelectedTab] = useState<SettingsTab>(
    initialRow?.tab ?? SettingsTab.Session
  );
  const [searchQuery, setSearchQuery] = useState('');
  const [showModelSelector, setShowModelSelector] = useState(false);
  const [showOutputStyleSelector, setShowOutputStyleSelector] = useState(false);
  const [showReasoningEffortSelector, setShowReasoningEffortSelector] =
    useState(false);
  const [pendingModelSelection, setPendingModelSelection] =
    useState<UserModelSelection | null>(null);
  const [showSpecModeConfigurator, setShowSpecModeConfigurator] =
    useState(false);
  const [showSpecDirSelector, setShowSpecDirSelector] = useState(false);
  const [showSoundSelector, setShowSoundSelector] = useState(false);
  const [showSoundVolumeSelector, setShowSoundVolumeSelector] = useState(false);
  const [showSoundFocusModeSelector, setShowSoundFocusModeSelector] =
    useState(false);
  const [showAwaitingInputSoundSelector, setShowAwaitingInputSoundSelector] =
    useState(false);
  const [showSubagentSoundSelector, setShowSubagentSoundSelector] =
    useState(false);
  const [showThemeSelector, setShowThemeSelector] = useState(false);
  const [showActiveOrganizationSelector, setShowActiveOrganizationSelector] =
    useState(false);
  const [activeOrganizationDisplay, setActiveOrganizationDisplay] = useState(
    () => t('common:settings.configure')
  );
  const [showActiveOrganizationSetting, setShowActiveOrganizationSetting] =
    useState(false);
  const [showCompactionLimitSelector, setShowCompactionLimitSelector] =
    useState(false);
  const [showCompactionModelSelector, setShowCompactionModelSelector] =
    useState(false);
  const [
    showCompactionPerModelModelSelector,
    setShowCompactionPerModelModelSelector,
  ] = useState(false);
  const [compactionPerModelTarget, setCompactionPerModelTarget] = useState<
    string | null
  >(null);
  const [subagentComplexityToConfigure, setSubagentComplexityToConfigure] =
    useState<ComplexityTier | null>(null);
  const [pendingSubagentModelSelection, setPendingSubagentModelSelection] =
    useState<{ complexity: ComplexityTier; model: string } | null>(null);
  const [
    missionDefaultsTargetToConfigure,
    setMissionDefaultsTargetToConfigure,
  ] = useState<MissionRole | null>(null);
  const [
    pendingMissionDefaultModelSelection,
    setPendingMissionDefaultModelSelection,
  ] = useState<{ target: MissionRole; model: string } | null>(null);

  const missionDefaultsAccess = getMissionDefaultsAccess();
  const missionV2DefaultsEntry =
    missionsV2Enabled && isMissionDefaultsSupported(missionDefaultsAccess)
      ? missionDefaults
      : undefined;
  const [showMissionV2DefaultsEditor, setShowMissionV2DefaultsEditor] =
    useState(false);
  const missionV2Defaults = useMissionDefaults(
    missionV2DefaultsEntry !== undefined
  );

  const [currentSettings, setCurrentSettings] = useState(settings);
  const [hookPreferenceError, setHookPreferenceError] = useState<{
    status: SettingsEditorStatus;
    hostStatus: typeof hostEditorStatus;
  } | null>(null);
  // A refused save shows until the host reports a newer status.
  const editorStatus =
    hookPreferenceError && hookPreferenceError.hostStatus === hostEditorStatus
      ? hookPreferenceError.status
      : hostEditorStatus;

  // Shows the new value only after the save lands: the hooks file can refuse
  // it. The save can land in settings.local.json while another level still
  // decides, so the row shows the resolved value.
  const saveHookPreference = async (
    preference:
      | Pick<HookSettings, 'hooksDisabled'>
      | Pick<HookSettings, 'showHookOutput'>
  ) => {
    try {
      await getHooksManagerService().setPreferences(preference);
      setHookPreferenceError(null);
      setCurrentSettings(getSettingsService().getSettings());
    } catch (error) {
      setHookPreferenceError({
        status: {
          type: 'error',
          text: describeHooksSaveError(
            error,
            t,
            'Failed to update hook preference'
          ),
        },
        hostStatus: hostEditorStatus,
      });
    }
  };

  // The parent owns the editor-open flow because a synchronous editor suspends
  // (and unmounts) this component; when it swaps in reloaded settings we must
  // re-sync local state so the menu reflects on-disk edits after remount.
  useEffect(() => {
    setCurrentSettings(settings);
  }, [settings]);

  const { factoryDir: projectFactoryDir, gitRootDir } = useMemo(
    () => findProjectFactoryWithinGit(getAgentWorkingDirectory()),
    []
  );
  const projectFactoryDetected = Boolean(projectFactoryDir);

  useMountEffect(() => {
    let cancelled = false;

    void fetchActiveOrganizationOptions()
      .then((result) => {
        if (cancelled) {
          return;
        }
        setShowActiveOrganizationSetting(true);
        setActiveOrganizationDisplay(
          result.activeOrganizationName
            ? sanitizeTerminalDisplayText(result.activeOrganizationName, {
                stripSgr: true,
              })
            : t('common:settings.configure')
        );
      })
      .catch(() => {
        if (cancelled) {
          return;
        }
        setShowActiveOrganizationSetting(false);
        setActiveOrganizationDisplay(t('common:settings.unavailable'));
      });

    return () => {
      cancelled = true;
    };
  });

  type HeaderEntry = { type: 'header'; id: string; label: string };
  type ItemEntry = {
    type: 'item';
    id: string;
    label: string;
    value: string;
    action: () => void;
    disabled?: boolean;
    overrideInfo?: SettingManagementInfo;
    tab: SettingsTab;
  };
  type MenuEntry = HeaderEntry | ItemEntry;

  // Helper getters for accessing hierarchical settings
  const getSelectedModel = (): UserModelSelection =>
    parseUserModelSelection(
      currentSettings.general?.sessionDefaultSettings?.model
    ) ?? getDefaultModelId();
  const getReasoningEffort = () =>
    currentSettings.general?.sessionDefaultSettings?.reasoningEffort ??
    ReasoningEffort.High;
  const getDiffMode = () =>
    (currentSettings.general?.diffMode ?? 'github') as DiffMode;
  const getOutputStyle = () =>
    currentSettings.general?.outputStyle ?? OutputStyle.Default;
  const outputStyleSelection = outputStyleEnabled
    ? getOutputStyleSelection()
    : undefined;
  const getOutputStyleDisplay = () => {
    const option = outputStyleSelection?.option;
    if (outputStyleSelection?.isUnavailable) {
      return t('common:settings.outputStyleUnavailable');
    }
    if (option?.labelKey) {
      return t(option.labelKey);
    }
    return option
      ? sanitizeOutputStyleText(option.name)
      : t('common:settings.outputStyleDefault');
  };
  const outputStyleWarning = outputStyleSelection?.isUnavailable
    ? outputStyleSelection.option?.disabledReason
      ? t('common:outputStyleSelector.selectedInvalid', {
          name: sanitizeOutputStyleText(outputStyleSelection.option.name),
        })
      : t('common:outputStyleSelector.selectedUnavailable')
    : undefined;
  const getCloudSync = () => currentSettings.general?.cloudSessionSync ?? true;
  const getIdeAutoConnect = () =>
    currentSettings.general?.ideAutoConnect ?? false;
  const getCoAuthor = () =>
    currentSettings.general?.includeCoAuthoredByDroid ?? false;
  const getDroidShield = () =>
    currentSettings.general?.enableDroidShield ?? false;
  const getHooksDisabled = () => currentSettings.hooks?.hooksDisabled ?? false;
  const getShowHookOutput = () => currentSettings.hooks?.showHookOutput ?? true;
  const getShowThinking = () => {
    const value = currentSettings.general?.showThinkingInMainView;
    // Only undefined is unset: a stored null reads Off.
    return (
      (value === undefined
        ? DEFAULT_GENERAL_SETTINGS.showThinkingInMainView
        : value) ?? false
    );
  };
  const getInlineImages = () => currentSettings.general?.inlineImages !== false;
  const getStreamResponses = () => {
    const value = currentSettings.general?.streamAssistantResponses;
    // Only undefined is unset: a stored null reads Off.
    return (
      (value === undefined
        ? DEFAULT_GENERAL_SETTINGS.streamAssistantResponses
        : value) === true
    );
  };
  const getAnthropicConversationCacheMode = () =>
    resolveAnthropicConversationCacheMode(
      currentSettings.general?.anthropicConversationCacheMode
    );
  const getTokenUsage = () =>
    currentSettings.general?.showTokenUsageIndicator ?? false;
  const getSpecEnabled = () => currentSettings.general?.specSaveEnabled ?? true;
  const getSpecDir = () => currentSettings.general?.specSaveDir;
  const getCompletionSound = () => currentSettings.general?.completionSound;
  const getAwaitingSound = () => currentSettings.general?.awaitingInputSound;
  const getSoundFocus = () => currentSettings.general?.soundFocusMode;
  const getLogoAnimation = () =>
    currentSettings.general?.logoAnimation ?? LogoAnimationMode.Once;
  const getTheme = () =>
    currentSettings.general?.theme ?? getThemeEngine().getActiveThemeName();
  const getMaxAutonomyLevel = () =>
    currentSettings.general?.maxAutonomyLevel as AutonomyLevel | undefined;
  // The built-in default is the legacy autonomyMode field, so read through
  // the legacy fallback to show the level sessions actually start at.
  const getResolvedInteraction = () => {
    const sessionDefaults = currentSettings.general?.sessionDefaultSettings;
    return resolveInteractionSettingsWithLegacyFallback(
      {
        interactionMode: sessionDefaults?.interactionMode,
        autonomyLevel: sessionDefaults?.autonomyLevel,
        autonomyMode: sessionDefaults?.autonomyMode,
      },
      getMaxAutonomyLevel()
    );
  };
  const getInteractionMode = () =>
    getResolvedInteraction().interactionMode ?? DroidInteractionMode.Auto;
  const getAutonomyLevelSetting = () =>
    getResolvedInteraction().autonomyLevel ?? AutonomyLevel.Off;
  const getSpecModeModel = () =>
    currentSettings.general?.sessionDefaultSettings?.specModeModel;
  const getMissionOrchestratorModel = () =>
    currentSettings.general?.missionOrchestratorModel ??
    getSettingsService().getMissionOrchestratorModel();
  const getMissionOrchestratorReasoningEffort = () =>
    currentSettings.general?.missionOrchestratorReasoningEffort ??
    getSettingsService().getMissionOrchestratorReasoningEffort();
  const getMissionWorkerModel = () =>
    currentSettings.general?.missionModelSettings?.workerModel ??
    getSettingsService().getMissionWorkerModel();
  const getMissionWorkerReasoningEffort = () =>
    currentSettings.general?.missionModelSettings?.workerReasoningEffort ??
    getSettingsService().getMissionWorkerReasoningEffort();
  const getMissionValidationWorkerModel = () =>
    currentSettings.general?.missionModelSettings?.validationWorkerModel ??
    getSettingsService().getMissionValidationWorkerModel();
  const getMissionValidationWorkerReasoningEffort = () =>
    currentSettings.general?.missionModelSettings
      ?.validationWorkerReasoningEffort ??
    getSettingsService().getMissionValidationWorkerReasoningEffort();
  const getMissionSkipScrutiny = () =>
    currentSettings.general?.missionModelSettings?.skipScrutiny ??
    getSettingsService().getMissionSkipScrutiny();
  const getMissionSkipUserTesting = () =>
    currentSettings.general?.missionModelSettings?.skipUserTesting ??
    getSettingsService().getMissionSkipUserTesting();
  const getSubagentModel = (complexity: ComplexityTier) =>
    getSettingsService().getSubagentModelForComplexity(complexity);
  const getSubagentReasoningEffort = (complexity: ComplexityTier) =>
    getSettingsService().getSubagentReasoningEffortForComplexity(complexity);
  const getCompactionModel = () => getSettingsService().getCompactionModel();
  const getCompactionModelDisplayName = () => {
    const compactionModel = getCompactionModel();
    if (compactionModel === CURRENT_COMPACTION_MODEL) {
      return t('common:settings.compactionModelCurrent');
    }
    return getTuiModelConfig(compactionModel).displayName;
  };

  const getSubagentModelDisplayName = (complexity: ComplexityTier) => {
    const { displayName } = getTuiModelConfig(getSubagentModel(complexity));
    return displayName;
  };

  const getSubagentReasoningEffortDisplayName = (complexity: ComplexityTier) =>
    getReasoningEffortDisplayName(getSubagentReasoningEffort(complexity));

  const isSubagentModelInherited = (complexity: ComplexityTier) =>
    !getSettingsService().hasExplicitSubagentModelForComplexity(complexity);

  /**
   * The reasoning effort an inheriting tier resolves to today: the session's
   * active effort, capped at the tier's ceiling and stepped down to something
   * its model actually supports. Shown alongside "Inherit" so the row states
   * what the tier does rather than only where it gets it from.
   *
   * Reads the same active selection the Task executor inherits rather than the
   * saved default: `/model` switches the session alone, so resolving against
   * the default would describe a model the subagent is not going to run on.
   */
  const getInheritedSubagentReasoningEffort = (complexity: ComplexityTier) => {
    const { modelId, reasoningEffort } =
      getSessionService().getInheritableActiveModelSelection();
    return applyComplexityReasoningCeiling({
      modelId,
      complexity,
      inherited: clampReasoningEffortForModel(modelId, reasoningEffort),
    });
  };

  const getSubagentTaskValue = (complexity: ComplexityTier) => {
    if (!isSubagentModelInherited(complexity)) {
      return `${getSubagentModelDisplayName(complexity)} / ${getSubagentReasoningEffortDisplayName(complexity)}`;
    }

    const inheritedEffort = getInheritedSubagentReasoningEffort(complexity);
    if (inheritedEffort === undefined) {
      return t('common:settings.subagentTaskInherit');
    }
    // The picker's "Reasoning disabled" phrasing is too long for this row and
    // reads as though inheritance, not reasoning, is what got turned off.
    if (inheritedEffort === ReasoningEffort.Off) {
      return t('common:settings.subagentTaskInheritOff');
    }
    return t('common:settings.subagentTaskInheritResolved', {
      effort: getReasoningEffortDisplayName(inheritedEffort),
    });
  };

  const getSubagentModelManagementInfo = (complexity: ComplexityTier) =>
    getSettingsService().getSubagentModelSettingManagementInfo(
      `${complexity}Model` as const
    );

  const getSubagentReasoningManagementInfo = (complexity: ComplexityTier) =>
    getSettingsService().getSubagentModelSettingManagementInfo(
      `${complexity}ReasoningEffort` as const
    );

  const getInitialSubagentReasoningEffort = (
    complexity: ComplexityTier,
    model: string
  ) => {
    if (
      getSettingsService().hasSubagentReasoningEffortOverrideForComplexity(
        complexity
      )
    ) {
      return clampReasoningEffortForModel(
        model,
        getSubagentReasoningEffort(complexity)
      );
    }

    return getModelDefaultReasoningEffort(model);
  };

  const applySubagentSettings = (
    complexity: ComplexityTier,
    model: string,
    effort?: ReasoningEffort
  ) => {
    const settingsService = getSettingsService();
    settingsService.setSubagentModelForComplexity(complexity, model);

    if (!getSubagentReasoningManagementInfo(complexity).disabled) {
      settingsService.setSubagentReasoningEffortForComplexity(
        complexity,
        effort ?? getInitialSubagentReasoningEffort(complexity, model)
      );
    }

    setCurrentSettings(settingsService.getSettings());
    setSubagentComplexityToConfigure(null);
    setPendingSubagentModelSelection(null);
  };

  const getMissionDefaultReasoningEffort = (
    target: MissionRole,
    model: string
  ) => {
    if (target === MissionRole.Orchestrator) {
      return getModelDefaultReasoningEffort(model);
    }

    const currentEffort =
      target === MissionRole.Worker
        ? getMissionWorkerReasoningEffort()
        : getMissionValidationWorkerReasoningEffort();
    return clampReasoningEffortForModel(model, currentEffort);
  };

  const applyMissionDefaultSettings = (
    target: MissionRole,
    model: string,
    effort?: ReasoningEffort
  ) => {
    const settingsService = getSettingsService();

    if (target === MissionRole.Orchestrator) {
      const resolvedEffort =
        effort ?? getMissionDefaultReasoningEffort(target, model);
      settingsService.setMissionOrchestratorModel(model);
      settingsService.setMissionOrchestratorReasoningEffort(resolvedEffort);
      setCurrentSettings(settingsService.getSettings());
      setMissionDefaultsTargetToConfigure(null);
      setPendingMissionDefaultModelSelection(null);
      return;
    }

    const effectiveModel = resolveIfFactoryRouterOrFallback(model, {
      slotLabel:
        target === MissionRole.Worker
          ? 'missionWorkerModel'
          : 'missionValidationWorkerModel',
      sessionId: getSessionService().getCurrentSessionId() ?? undefined,
    });
    const resolvedEffort =
      effort ?? getMissionDefaultReasoningEffort(target, effectiveModel);

    if (target === MissionRole.Worker) {
      settingsService.setMissionWorkerModel(effectiveModel);
      settingsService.setMissionWorkerReasoningEffort(resolvedEffort);
    } else {
      settingsService.setMissionValidationWorkerModel(effectiveModel);
      settingsService.setMissionValidationWorkerReasoningEffort(resolvedEffort);
    }

    setCurrentSettings(settingsService.getSettings());
    setMissionDefaultsTargetToConfigure(null);
    setPendingMissionDefaultModelSelection(null);
  };

  // Helper to update nested general settings
  const updateGeneral = (
    updates: Partial<NonNullable<Settings['general']>>
  ) => {
    setCurrentSettings({
      ...currentSettings,
      general: { ...currentSettings.general, ...updates },
    });
  };

  // Helper to update nested session default settings
  const updateSession = (
    updates: Partial<
      NonNullable<NonNullable<Settings['general']>['sessionDefaultSettings']>
    >
  ) => {
    setCurrentSettings({
      ...currentSettings,
      general: {
        ...currentSettings.general,
        sessionDefaultSettings: {
          ...currentSettings.general?.sessionDefaultSettings,
          ...updates,
        },
      },
    });
  };

  const settingsTabs = useMemo(() => {
    const tabs: { id: SettingsTab; label: string }[] = [
      {
        id: SettingsTab.Session,
        label: t('common:settings.headerSessionDefaults'),
      },
      ...(missionsTabHidden
        ? []
        : [
            {
              id: SettingsTab.Missions,
              label: t(
                missionsV2Enabled
                  ? 'common:settings.headerWorkstreams'
                  : 'common:settings.headerMissions'
              ),
            },
          ]),
      {
        id: SettingsTab.Preferences,
        label: t('common:settings.headerPreferences'),
      },
      { id: SettingsTab.Sounds, label: t('common:settings.headerSounds') },
      { id: SettingsTab.Subagents, label: t('common:settings.tabSubagents') },
    ];
    return tabs;
  }, [missionsTabHidden, missionsV2Enabled, t]);

  const unfilteredMenuItems = useMemo<ItemEntry[]>(
    () => [
      // Session Defaults tab
      ...(onManageCustomModels
        ? [
            {
              id: SettingsRowId.CustomModels,
              label: t('common:customModels.title'),
              value: t('common:settings.configure'),
              action: onManageCustomModels,
              type: 'item' as const,
              tab: SettingsTab.Session,
            },
          ]
        : []),
      {
        id: SettingsRowId.Model,
        label: t('common:settings.defaultModel'),
        value: (() => {
          const { displayName: modelName } =
            getTuiModelConfig(getSelectedModel());
          return modelName;
        })(),
        action: () => setShowModelSelector(true),
        ...(() => {
          const info =
            getSettingsService().getSessionDefaultSettingManagementInfo(
              'model'
            );
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item',
        tab: SettingsTab.Session,
      },
      {
        id: SettingsRowId.Reasoning,
        label: t('common:settings.defaultReasoningLevel'),
        value: (() => {
          const effortDisplay =
            getReasoningEffortDisplayName(getReasoningEffort());
          return effortDisplay;
        })(),
        action: () => setShowReasoningEffortSelector(true),
        ...(() => {
          const info =
            getSettingsService().getSessionDefaultSettingManagementInfo(
              'reasoningEffort'
            );
          const onlyOneEffort =
            getTuiModelConfig(getSelectedModel()).supportedReasoningEfforts
              .length <= 1;
          return {
            disabled: info.disabled || onlyOneEffort,
            overrideInfo: info,
          };
        })(),
        type: 'item',
        tab: SettingsTab.Session,
      },
      {
        id: SettingsRowId.InteractionMode,
        label: t('common:settings.defaultInteractionMode'),
        value:
          getInteractionMode() === DroidInteractionMode.Spec
            ? t('common:modes.spec')
            : t('common:modes.auto'),
        action: () => {
          const newMode =
            getInteractionMode() === DroidInteractionMode.Auto
              ? DroidInteractionMode.Spec
              : DroidInteractionMode.Auto;
          const accepted = commitDefaultSettings(
            { interactionMode: newMode },
            '[SettingsList] Failed to update default interaction mode'
          );
          updateSession({
            interactionMode: accepted.interactionMode,
            autonomyLevel: accepted.autonomyLevel,
          });
        },
        ...(() => {
          const info =
            getSettingsService().getSessionDefaultSettingManagementInfo(
              'interactionMode'
            );
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item',
        tab: SettingsTab.Session,
      },
      {
        id: SettingsRowId.AutonomyLevel,
        label: t('common:settings.defaultAutonomyLevel'),
        value: (() => {
          const level = getAutonomyLevelSetting();
          return level.charAt(0).toUpperCase() + level.slice(1);
        })(),
        action: () => {
          const currentLevel = getAutonomyLevelSetting();
          const allowedLevels = getAllowedAutonomyLevels(getMaxAutonomyLevel());
          const currentIndex = allowedLevels.indexOf(currentLevel);
          const nextLevel =
            currentIndex === -1 || allowedLevels.length === 0
              ? AutonomyLevel.Off
              : allowedLevels[(currentIndex + 1) % allowedLevels.length];
          const interactionMode = getInteractionMode();
          const accepted = commitDefaultSettings(
            { interactionMode, autonomyLevel: nextLevel },
            '[SettingsList] Failed to update default autonomy level'
          );
          updateSession({
            interactionMode: accepted.interactionMode,
            autonomyLevel: accepted.autonomyLevel,
          });
        },
        ...(() => {
          const info =
            getSettingsService().getSessionDefaultSettingManagementInfo(
              'autonomyLevel'
            );
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item',
        tab: SettingsTab.Session,
      },
      {
        id: SettingsRowId.SpecModeModel,
        label: t('common:settings.defaultSpecModeModel'),
        value: (() => {
          const specModel = getSpecModeModel();
          if (!specModel) return t('common:settings.sameAsMain');
          const { displayName } = getTuiModelConfig(specModel);
          return displayName;
        })(),
        action: () => setShowSpecModeConfigurator(true),
        ...(() => {
          const info =
            getSettingsService().getSessionDefaultSettingManagementInfo(
              'specModeModel'
            );
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item',
        tab: SettingsTab.Session,
      },
      // The org can disable image generation outright or empty the model
      // allowlist; either way there is nothing to pick, so the row is hidden.
      ...(currentSettings.general?.imageGenerationEnabled !== false &&
      getSettingsService().getAvailableImageGenerationModelIds().length > 0
        ? [
            {
              id: SettingsRowId.ImageGenerationModel,
              label: t('common:settings.imageGenerationModel'),
              value: (() => {
                const service = getSettingsService();
                const model = service.getImageGenerationModel();
                const models = service.getAvailableImageGenerationModels();
                const selected = models.find((row) => row.id === model);
                if (selected)
                  return sanitizeOutputStyleText(selected.displayName);
                // No override anywhere: the tool drives the first available
                // model in Factory order, so say which one that is.
                const [factoryDefault] =
                  service.getAvailableImageGenerationModelIds();
                return sanitizeOutputStyleText(
                  t('common:settings.factoryDefaultModel', {
                    model: models.find((row) => row.id === factoryDefault)
                      ?.displayName,
                  })
                );
              })(),
              action: () => {
                const service = getSettingsService();
                // Cycle from the user's own pick; the row may display an org
                // default the user has not selected.
                const next = cycleOptionalModel(
                  service.getAvailableImageGenerationModelIds(),
                  service.getUserImageGenerationModel()
                );
                if (next === undefined) {
                  service.clearImageGenerationModel();
                } else {
                  service.setImageGenerationModel(next);
                }
                setCurrentSettings(service.getSettings());
              },
              ...(() => {
                const info =
                  getSettingsService().getImageGenerationModelManagementInfo();
                return { disabled: info.disabled, overrideInfo: info };
              })(),
              type: 'item' as const,
              tab: SettingsTab.Session,
            },
          ]
        : []),
      ...(() => {
        const droidCoreModelOptions = getAllowedDroidCoreModelIds();
        if (droidCoreModelOptions.length === 0) return [];
        return [
          {
            id: SettingsRowId.DroidCoreModel,
            label: t('common:settings.droidCoreModel'),
            value: (() => {
              const preference = currentSettings.general?.droidCoreModel;
              if (
                preference !== undefined &&
                droidCoreModelOptions.includes(preference)
              ) {
                return getTuiModelConfig(preference).displayName;
              }
              const fallback = resolveDroidCoreModel();
              return fallback
                ? t('common:settings.factoryDefaultModel', {
                    model: getTuiModelConfig(fallback).displayName,
                  })
                : t('common:settings.factoryDefault');
            })(),
            action: () => {
              const service = getSettingsService();
              const preference = service.getDroidCoreModelPreference();
              // A stale preference the org no longer allows reads as the
              // Factory default, so the next pick is the first option.
              const next = cycleOptionalModel(
                droidCoreModelOptions,
                preference !== undefined &&
                  droidCoreModelOptions.includes(preference)
                  ? preference
                  : undefined
              );
              if (next === undefined) {
                service.clearDroidCoreModel();
              } else {
                service.setDroidCoreModel(next);
              }
              setCurrentSettings(service.getSettings());
            },
            type: 'item' as const,
            tab: SettingsTab.Session,
          },
        ];
      })(),
      ...(missionV2DefaultsEntry
        ? [
            {
              id: SettingsRowId.MissionV2Defaults,
              label: t('common:settings.missionV2Defaults'),
              value:
                getMissionDefaultsSummary(
                  missionDefaultsAccess,
                  missionV2Defaults.settings
                ) ?? '',
              action: () => {
                missionV2DefaultsEntry.onOpen();
                setShowMissionV2DefaultsEditor(true);
              },
              type: 'item' as const,
              tab: SettingsTab.Missions,
            },
            {
              id: SettingsRowId.MissionV1Header,
              label: t('common:settings.missionV1Header'),
              value: '',
              action: () => {},
              disabled: true,
              type: 'item' as const,
              tab: SettingsTab.Missions,
            },
          ]
        : []),
      {
        id: SettingsRowId.MissionOrchestratorModel,
        label: t('common:missionModelPicker.orchestratorModel'),
        value: (() => {
          const { displayName } = getTuiModelConfig(
            getMissionOrchestratorModel()
          );
          return `${displayName} / ${getReasoningEffortDisplayName(getMissionOrchestratorReasoningEffort())}`;
        })(),
        action: () =>
          setMissionDefaultsTargetToConfigure(MissionRole.Orchestrator),
        type: 'item',
        tab: SettingsTab.Missions,
      },
      {
        id: SettingsRowId.MissionWorkerModel,
        label: t('common:missionModels.workerModel'),
        value: (() => {
          const { displayName } = getTuiModelConfig(getMissionWorkerModel());
          return `${displayName} / ${getReasoningEffortDisplayName(getMissionWorkerReasoningEffort())}`;
        })(),
        action: () => setMissionDefaultsTargetToConfigure(MissionRole.Worker),
        type: 'item',
        tab: SettingsTab.Missions,
      },
      {
        id: SettingsRowId.MissionValidatorModel,
        label: t('common:missionModels.validatorModel'),
        value: (() => {
          const { displayName } = getTuiModelConfig(
            getMissionValidationWorkerModel()
          );
          return `${displayName} / ${getReasoningEffortDisplayName(getMissionValidationWorkerReasoningEffort())}`;
        })(),
        action: () =>
          setMissionDefaultsTargetToConfigure(MissionRole.Validator),
        type: 'item',
        tab: SettingsTab.Missions,
      },
      {
        id: SettingsRowId.MissionSkipScrutiny,
        label: t('common:missionModels.skipScrutiny'),
        value: getMissionSkipScrutiny()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const nextValue = !getMissionSkipScrutiny();
          getSettingsService().setMissionSkipScrutiny(nextValue);
          setCurrentSettings(getSettingsService().getSettings());
        },
        type: 'item',
        tab: SettingsTab.Missions,
      },
      {
        id: SettingsRowId.MissionSkipUserTesting,
        label: t('common:missionModels.skipUserTesting'),
        value: getMissionSkipUserTesting()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const nextValue = !getMissionSkipUserTesting();
          getSettingsService().setMissionSkipUserTesting(nextValue);
          setCurrentSettings(getSettingsService().getSettings());
        },
        type: 'item',
        tab: SettingsTab.Missions,
      },
      {
        id: SettingsRowId.CompactionLimit,
        label: t('common:settings.compactionTokenLimit'),
        value: (() => {
          const limit = getSettingsService().getDefaultCompactionTokenLimit();
          if (limit >= 1_000_000) return `${limit / 1_000_000}M`;
          return `${limit / 1_000}K`;
        })(),
        action: () => setShowCompactionLimitSelector(true),
        type: 'item',
        tab: SettingsTab.Session,
      },
      {
        id: SettingsRowId.CompactionPerModelHeader,
        label: t('common:settings.compactionPerModelHeader'),
        value: '',
        action: () => {},
        disabled: true,
        type: 'item',
        tab: SettingsTab.Session,
      },
      ...(() => {
        const perModel =
          getSettingsService().getCompactionTokenLimitPerModel() ?? {};
        return Object.entries(perModel)
          .filter(([modelId]) => !isRouterModel(modelId))
          .map(([modelId, limit]) => {
            const { displayName } = getTuiModelConfig(modelId);
            const formatted =
              limit >= 1_000_000
                ? `${limit / 1_000_000}M`
                : `${limit / 1_000}K`;
            return {
              id: `${SettingsRowId.CompactionPerModel}-${modelId}`,
              label: `  ${displayName}`,
              value: formatted,
              action: () => setCompactionPerModelTarget(modelId),
              type: 'item' as const,
              tab: SettingsTab.Session,
            };
          });
      })(),
      {
        id: SettingsRowId.CompactionPerModelAdd,
        label: t('common:settings.compactionPerModelAdd'),
        value: '+',
        action: () => setShowCompactionPerModelModelSelector(true),
        type: 'item',
        tab: SettingsTab.Session,
      },
      {
        id: SettingsRowId.CompactionModel,
        label: t('common:settings.compactionModel'),
        value: getCompactionModelDisplayName(),
        action: () => setShowCompactionModelSelector(true),
        type: 'item',
        tab: SettingsTab.Session,
      },
      ...(anthropicCacheModeAvailable
        ? [
            {
              id: SettingsRowId.AnthropicConversationCacheMode,
              // TUI sessions keep the five-minute cache; the mode applies
              // to desktop and web sessions this machine's daemon runs.
              label: t(
                'common:settings.anthropicConversationCacheModeDesktopWeb'
              ),
              value: formatAnthropicConversationCacheMode(
                getAnthropicConversationCacheMode(),
                t
              ),
              action: () => {
                const nextMode = nextAnthropicConversationCacheMode(
                  getAnthropicConversationCacheMode()
                );
                getSettingsService().setAnthropicConversationCacheMode(
                  nextMode
                );
                updateGeneral({
                  anthropicConversationCacheMode: nextMode,
                });
              },
              ...(() => {
                const info = getSettingsService().getSettingManagementInfo(
                  'anthropicConversationCacheMode'
                );
                return { disabled: info.disabled, overrideInfo: info };
              })(),
              type: 'item' as const,
              tab: SettingsTab.Session,
            },
          ]
        : []),

      // Preferences tab
      {
        id: SettingsRowId.DiffMode,
        label: t('common:settings.diffDisplayMode'),
        value: formatDiffMode(getDiffMode(), t),
        action: () => {
          const newMode: DiffMode =
            getDiffMode() === DiffModeEnum.Github
              ? DiffModeEnum.Unified
              : DiffModeEnum.Github;
          getSettingsService().setDiffMode(newMode);
          updateGeneral({ diffMode: newMode });
        },
        disabled: false,
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.Theme,
        label: t('common:settings.theme'),
        value: getTheme(),
        action: () => setShowThemeSelector(true),
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      ...(showActiveOrganizationSetting
        ? [
            {
              id: SettingsRowId.ActiveOrganization,
              label: t('common:settings.activeOrganization'),
              value: activeOrganizationDisplay,
              action: () => setShowActiveOrganizationSelector(true),
              type: 'item' as const,
              tab: SettingsTab.Preferences,
            },
          ]
        : []),
      {
        id: SettingsRowId.ToolResultDisplay,
        label: t('common:settings.toolResultDisplay'),
        value: formatToolOutputDisplay(
          getSettingsService().getToolOutputDisplay(),
          t
        ),
        action: () => {
          const settingsService = getSettingsService();
          const newMode = nextToolOutputDisplay(
            settingsService.getToolOutputDisplay(),
            conciseToolOutputEnabled
          );
          settingsService.setToolOutputDisplay(newMode);
          const toolResultDisplay = legacyToolResultDisplay(newMode);
          updateGeneral(
            conciseToolOutputEnabled
              ? { toolOutputDisplay: newMode, toolResultDisplay }
              : { toolResultDisplay }
          );
        },
        ...(() => {
          const info =
            getSettingsService().getToolOutputDisplayManagementInfo();
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      ...(outputStyleEnabled
        ? [
            {
              id: SettingsRowId.OutputStyle,
              label: t('common:settings.outputStyle'),
              value: getOutputStyleDisplay(),
              action: () => setShowOutputStyleSelector(true),
              ...(() => {
                const info =
                  getSettingsService().getSettingManagementInfo('outputStyle');
                return { disabled: info.disabled, overrideInfo: info };
              })(),
              type: 'item' as const,
              tab: SettingsTab.Preferences,
            },
          ]
        : []),
      {
        id: SettingsRowId.CloudSessionSync,
        label: t('common:settings.cloudSessionSync'),
        value: getCloudSync()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const newValue = !getCloudSync();
          getSettingsService().setCloudSessionSync(newValue);
          updateGeneral({ cloudSessionSync: newValue });
        },
        ...(() => {
          const info =
            getSettingsService().getSettingManagementInfo('cloudSessionSync');
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      ...(routedModelVisibilityAvailable
        ? (() => {
            // The org default is off, and an org that has not handed the
            // choice to users gets no user toggle at all (a forced "on" still
            // shows the locked row), so a stale user value stays inert.
            const visibility = getSettingsService().getRoutedModelVisibility();
            if (!visibility.usersChoose && !visibility.enabled) return [];
            const info: SettingManagementInfo = visibility.usersChoose
              ? getSettingsService().getSettingManagementInfo('showRoutedModel')
              : { disabled: true, reason: 'org' };
            return [
              {
                id: SettingsRowId.RoutedModelVisibility,
                label: t('common:settings.routedModelVisibility'),
                value: visibility.enabled
                  ? t('common:settings.on')
                  : t('common:settings.off'),
                action: () => {
                  const newValue = !visibility.enabled;
                  getSettingsService().setRoutedModelVisibilityEnabled(
                    newValue
                  );
                  updateGeneral({ showRoutedModel: newValue });
                },
                disabled: info.disabled,
                overrideInfo: info,
                type: 'item' as const,
                tab: SettingsTab.Preferences,
              },
            ];
          })()
        : []),
      {
        id: SettingsRowId.LogoAnimation,
        label: t('common:settings.logoAnimation'),
        value: formatLogoAnimation(getLogoAnimation(), t),
        action: () => {
          const current = getLogoAnimation();
          let nextMode: LogoAnimationMode;
          if (current === LogoAnimationMode.Off) {
            nextMode = LogoAnimationMode.Once;
          } else if (current === LogoAnimationMode.Once) {
            nextMode = LogoAnimationMode.Always;
          } else {
            nextMode = LogoAnimationMode.Off;
          }
          getSettingsService().setLogoAnimation(nextMode);
          updateGeneral({ logoAnimation: nextMode });
        },
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.IdeAutoConnect,
        label: t('common:settings.ideAutoConnect'),
        value: getIdeAutoConnect()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const nextValue = !getIdeAutoConnect();
          getSettingsService().setIdeAutoConnect(nextValue);
          updateGeneral({ ideAutoConnect: nextValue });
        },
        ...(() => {
          const info =
            getSettingsService().getSettingManagementInfo('ideAutoConnect');
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.IncludeCoauthoredByDroid,
        label: t('common:settings.includeCoAuthor'),
        value: getCoAuthor()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const nextValue = !getCoAuthor();
          getSettingsService().setIncludeCoAuthoredByDroid(nextValue);
          updateGeneral({ includeCoAuthoredByDroid: nextValue });
        },
        ...(() => {
          const info = getSettingsService().getSettingManagementInfo(
            'includeCoAuthoredByDroid'
          );
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.EnableDroidShield,
        label: t('common:settings.droidShield'),
        value: getDroidShield()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const nextValue = !getDroidShield();
          getSettingsService().setEnableDroidShield(nextValue);
          updateGeneral({ enableDroidShield: nextValue });
        },
        ...(() => {
          const info =
            getSettingsService().getSettingManagementInfo('enableDroidShield');
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.HooksEnabled,
        label: t('common:settings.hooks'),
        value: getHooksDisabled()
          ? t('common:settings.hooksDisabled')
          : t('common:settings.hooksEnabled'),
        action: () => {
          void saveHookPreference({ hooksDisabled: !getHooksDisabled() });
        },
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.ShowHookOutput,
        label: t('common:settings.showHookOutput'),
        value: getShowHookOutput()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          void saveHookPreference({ showHookOutput: !getShowHookOutput() });
        },
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.ShowThinking,
        label: t('common:settings.showThinking'),
        value: getShowThinking()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const nextValue = !getShowThinking();
          getSettingsService().setShowThinkingInMainView(nextValue);
          updateGeneral({ showThinkingInMainView: nextValue });
        },
        ...(conciseToolOutputEnabled &&
          (() => {
            const info = getSettingsService().getSettingManagementInfo(
              'showThinkingInMainView'
            );
            return { disabled: info.disabled, overrideInfo: info };
          })()),
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      ...(inlineImagesEnabled
        ? [
            {
              id: SettingsRowId.InlineImages,
              label: t('common:settings.inlineImages'),
              value: getInlineImages()
                ? t('common:settings.on')
                : t('common:settings.off'),
              action: () => {
                const nextValue = !getInlineImages();
                getSettingsService().setInlineImages(nextValue);
                updateGeneral({ inlineImages: nextValue });
              },
              type: 'item' as const,
              tab: SettingsTab.Preferences,
            },
          ]
        : []),
      ...(tuiDisplay
        ? [
            {
              id: SettingsRowId.TuiDisplay,
              label: t('common:settings.tuiDisplay'),
              value: formatTuiDisplay(tuiDisplay.current, t),
              action: () => {
                const next =
                  tuiDisplay.current === TuiDisplay.Fullscreen
                    ? TuiDisplay.Scrollback
                    : TuiDisplay.Fullscreen;
                tuiDisplay.set(next, TuiDisplaySource.Settings);
              },
              type: 'item' as const,
              tab: SettingsTab.Preferences,
            },
          ]
        : []),
      {
        id: SettingsRowId.StreamAssistantResponses,
        label: t('common:settings.streamResponses'),
        value: getStreamResponses()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const nextValue = !getStreamResponses();
          getSettingsService().setStreamAssistantResponses(nextValue);
          updateGeneral({ streamAssistantResponses: nextValue });
        },
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.ShowTokenUsageIndicator,
        label: t('common:settings.showContextWindow'),
        value: getTokenUsage()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const nextValue = !getTokenUsage();
          getSettingsService().setShowTokenUsageIndicator(nextValue);
          updateGeneral({ showTokenUsageIndicator: nextValue });
        },
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.HideChangelog,
        label: t('common:settings.hideChangelog'),
        value: getSettingsService().getHideChangelog()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const nextValue = !getSettingsService().getHideChangelog();
          getSettingsService().setHideChangelog(nextValue);
          updateGeneral({ hideChangelog: nextValue });
        },
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.NerdFont,
        label: t('common:settings.nerdFont'),
        value: getSettingsService().getNerdFont()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const nextValue = !getSettingsService().getNerdFont();
          getSettingsService().setNerdFont(nextValue);
          updateGeneral({ nerdFont: nextValue });
        },
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.VimMode,
        label: t('common:settings.vimMode'),
        value: getSettingsService().getVimMode()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const nextValue = !getSettingsService().getVimMode();
          getSettingsService().setVimMode(nextValue);
          updateGeneral({ vimMode: nextValue });
        },
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.SpecSaveEnabled,
        label: t('common:settings.saveSpecMarkdown'),
        value: getSpecEnabled()
          ? t('common:settings.on')
          : t('common:settings.off'),
        action: () => {
          const newValue = !getSpecEnabled();
          getSettingsService().setSpecSaveEnabled(newValue);
          updateGeneral({ specSaveEnabled: newValue });
        },
        disabled: false,
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      {
        id: SettingsRowId.OpenSettingsFile,
        label: t('common:settings.editAllowDenyList'),
        value: t('common:settings.openInEditor'),
        action: () => onEditSettingsFile?.(),
        disabled: false,
        type: 'item',
        tab: SettingsTab.Preferences,
      },
      ...(getSpecEnabled()
        ? [
            {
              id: SettingsRowId.SpecSaveDir,
              label: t('common:settings.specSaveDirectory'),
              value: getSpecDir() || getDefaultSpecSaveDir(),
              action: () => {
                setShowSpecDirSelector(true);
              },
              disabled: false,
              type: 'item' as const,
              tab: SettingsTab.Preferences,
            },
          ]
        : []),

      // Sounds tab
      {
        id: SettingsRowId.SoundVolume,
        label: t('common:settings.soundVolume'),
        value: `${currentSettings.general?.soundVolume ?? getSettingsService().getSoundVolume()}%`,
        action: () => {
          setShowSoundVolumeSelector(true);
        },
        disabled: false,
        type: 'item',
        tab: SettingsTab.Sounds,
      },
      {
        id: SettingsRowId.CompletionSound,
        label: t('common:settings.completionSound'),
        value: getSoundDisplayName(
          getCompletionSound() ?? getSettingsService().getCompletionSound()
        ),
        action: () => {
          setShowSoundSelector(true);
        },
        type: 'item',
        tab: SettingsTab.Sounds,
      },
      {
        id: SettingsRowId.AwaitingInputSound,
        label: t('common:settings.awaitingInputSound'),
        value: getSoundDisplayName(
          getAwaitingSound() ?? getSettingsService().getAwaitingInputSound()
        ),
        action: () => {
          setShowAwaitingInputSoundSelector(true);
        },
        type: 'item',
        tab: SettingsTab.Sounds,
      },
      {
        id: SettingsRowId.SoundFocusMode,
        label: t('common:settings.playSounds'),
        value: getSoundFocusModeDisplayName(
          (getSoundFocus() ??
            getSettingsService().getSoundFocusMode()) as SoundFocusMode
        ),
        action: () => {
          setShowSoundFocusModeSelector(true);
        },
        type: 'item',
        tab: SettingsTab.Sounds,
      },
      {
        id: SettingsRowId.SubagentSound,
        label: 'Subagent sounds',
        value: getSubagentSoundDisplayName(
          getSettingsService().getSubagentSoundMode()
        ),
        action: () => {
          setShowSubagentSoundSelector(true);
        },
        type: 'item' as const,
        tab: SettingsTab.Sounds,
      },

      // Subagents tab
      {
        id: SettingsRowId.SubagentAutonomy,
        label: t('common:settings.subagentAutonomyLevel'),
        value: (() => {
          const level = getSettingsService().getSubagentAutonomyLevel();
          return level.charAt(0).toUpperCase() + level.slice(1);
        })(),
        action: () => {
          const cycle: SubagentAutonomyLevel[] = [
            SubagentAutonomyLevel.Inherit,
            ...getAllowedAutonomyLevels(getMaxAutonomyLevel()).map(
              (level) => level as unknown as SubagentAutonomyLevel
            ),
          ];
          const current = getSettingsService().getSubagentAutonomyLevel();
          const currentIndex = cycle.indexOf(current);
          const nextLevel =
            cycle[(currentIndex + 1) % cycle.length] ??
            SubagentAutonomyLevel.Inherit;
          getSettingsService().setSubagentAutonomyLevel(nextLevel);
          setCurrentSettings(getSettingsService().getSettings());
        },
        ...(() => {
          const info =
            getSettingsService().getSubagentAutonomyLevelManagementInfo();
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item' as const,
        tab: SettingsTab.Subagents,
      },
      {
        id: SettingsRowId.LightTask,
        label: t('common:settings.lightTaskModel'),
        value: getSubagentTaskValue(ComplexityTier.Light),
        action: () => setSubagentComplexityToConfigure(ComplexityTier.Light),
        ...(() => {
          const info = getSubagentModelManagementInfo(ComplexityTier.Light);
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item' as const,
        tab: SettingsTab.Subagents,
      },
      {
        id: SettingsRowId.MediumTask,
        label: t('common:settings.mediumTaskModel'),
        value: getSubagentTaskValue(ComplexityTier.Medium),
        action: () => setSubagentComplexityToConfigure(ComplexityTier.Medium),
        ...(() => {
          const info = getSubagentModelManagementInfo(ComplexityTier.Medium);
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item' as const,
        tab: SettingsTab.Subagents,
      },
      {
        id: SettingsRowId.HeavyTask,
        label: t('common:settings.heavyTaskModel'),
        value: getSubagentTaskValue(ComplexityTier.Heavy),
        action: () => setSubagentComplexityToConfigure(ComplexityTier.Heavy),
        ...(() => {
          const info = getSubagentModelManagementInfo(ComplexityTier.Heavy);
          return { disabled: info.disabled, overrideInfo: info };
        })(),
        type: 'item' as const,
        tab: SettingsTab.Subagents,
      },
    ],
    [
      activeOrganizationDisplay,
      conciseToolOutputEnabled,
      currentSettings,
      inlineImagesEnabled,
      missionDefaultsAccess,
      missionV2DefaultsEntry,
      missionV2Defaults.settings,
      onEditSettingsFile,
      onManageCustomModels,
      outputStyleEnabled,
      routedModelVisibilityAvailable,
      showActiveOrganizationSetting,
      t,
      tuiDisplay,
    ]
  );

  // Rows outside the scope leave search results too; Mission Defaults stays
  // while missions are hidden.
  const allMenuItems = useMemo(() => {
    const inScope = SETTINGS_SCOPE_ROWS[scope];
    const hiddenWithMissions = (item: ItemEntry) =>
      missionsHidden &&
      item.tab === SettingsTab.Missions &&
      item.id !== SettingsRowId.MissionV2Defaults;
    return unfilteredMenuItems.filter(
      (item) => inScope(item) && !hiddenWithMissions(item)
    );
  }, [missionsHidden, scope, unfilteredMenuItems]);

  const visibleTabs = useMemo(() => {
    const inScope = SETTINGS_SCOPE_ROWS[scope];
    return settingsTabs.filter((tab) =>
      unfilteredMenuItems.some((item) => item.tab === tab.id && inScope(item))
    );
  }, [scope, settingsTabs, unfilteredMenuItems]);
  const activeTab = visibleTabs.some((tab) => tab.id === selectedTab)
    ? selectedTab
    : (visibleTabs[0]?.id ?? selectedTab);

  const menuItems: MenuEntry[] = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (query) {
      return allMenuItems.filter(
        (item) =>
          item.label.toLowerCase().includes(query) ||
          item.value.toLowerCase().includes(query)
      );
    }
    return allMenuItems.filter((item) => item.tab === activeTab);
  }, [allMenuItems, activeTab, searchQuery]);

  // Current-tab selectable-item count, EXCLUDING the search filter, reported up
  // so the host content-sizes the pane to the visible tab. Excluding the query
  // keeps the pane height stable across search keystrokes (it only reflows on a
  // deliberate tab switch).
  const currentTabItemCount = useMemo(
    () => allMenuItems.filter((item) => item.tab === activeTab).length,
    [allMenuItems, activeTab]
  );

  const isMainMenuActive =
    !showModelSelector &&
    !showOutputStyleSelector &&
    !showReasoningEffortSelector &&
    !showSpecModeConfigurator &&
    !subagentComplexityToConfigure &&
    !pendingSubagentModelSelection &&
    !missionDefaultsTargetToConfigure &&
    !pendingMissionDefaultModelSelection &&
    !showMissionV2DefaultsEditor &&
    !showSpecDirSelector &&
    !showSoundSelector &&
    !showSoundVolumeSelector &&
    !showSoundFocusModeSelector &&
    !showAwaitingInputSoundSelector &&
    !showSubagentSoundSelector &&
    !showThemeSelector &&
    !showActiveOrganizationSelector &&
    !showCompactionLimitSelector &&
    !showCompactionPerModelModelSelector &&
    !showCompactionModelSelector &&
    !compactionPerModelTarget;

  // Report the current-tab item count up so the host content-sizes the pane --
  // but only while the main list is showing. A full-pane sub-selector (theme,
  // model, compaction, sound, ...) must keep the taller preference-path budget,
  // so report `undefined` for it.
  useEffect(() => {
    onRowCountChange?.(isMainMenuActive ? currentTabItemCount : undefined);
  }, [isMainMenuActive, currentTabItemCount, onRowCountChange]);

  // Selection and the windowed render below both run on the item rows only
  // (header entries are not list rows), so a selected index indexes this
  // subset directly.
  const selectableItems = menuItems.filter((item) => item.type === 'item');

  // Main menu navigation. The tab is the epoch: switching tabs returns the
  // selection to the first row of the newly shown tab.
  const { selectedIndex } = useMenuListSelection({
    rows: selectableItems,
    isSelectable: (item) => !item.disabled,
    rowKey: (item) => item.id,
    epoch: activeTab,
    anchorKey:
      (selectableItems.some((item) => item.id === initialRow?.id)
        ? initialRow?.id
        : selectableItems[0]?.id) ?? null,
    onSelect: (item) => item.action(),
    onCancel: onClose,
    isActive: isMainMenuActive,
    enableCharKeys: false,
  });

  useKeypressHandler(
    (event) => {
      if (isKey(event, NamedKey.Tab) && !searchQuery.trim()) {
        const tabIds = visibleTabs.map((tab) => tab.id);
        const currentIndex = tabIds.indexOf(activeTab);
        const nextIndex =
          currentIndex < tabIds.length - 1 ? currentIndex + 1 : 0;
        setSelectedTab(tabIds[nextIndex]);
        return true;
      }
      return false;
    },
    { isActive: isMainMenuActive, layer: KeypressLayer.Navigation }
  );

  const maxLabelWidth = useMemo(() => {
    let max = 0;
    for (const item of menuItems) {
      if (item.type === 'item' && getDisplayWidth(item.label) > max)
        max = getDisplayWidth(item.label);
    }
    return max;
  }, [menuItems]);

  const finalizeDefaultModel = (
    model: UserModelSelection,
    effort?: ReasoningEffort
  ) => {
    // handleModelSelect skips the effort picker for models with at most one
    // supported effort, so `effort` is undefined there. Publishing that as-is
    // would blank the local reasoning effort and make getReasoningEffort() fall
    // back to High instead of what the setters pick for the new model.
    const resolvedEffort =
      effort ?? getTuiModelConfig(model).defaultReasoningEffort;

    const accepted = commitDefaultSettings(
      { modelId: model, reasoningEffort: resolvedEffort },
      '[SettingsList] Failed to update default model'
    );
    updateSession({
      model: accepted.model,
      reasoningEffort: accepted.reasoningEffort,
    });
    setPendingModelSelection(null);
    setShowModelSelector(false);
    setShowReasoningEffortSelector(false);
  };

  const handleModelSelect = (model: UserModelSelection) => {
    const { supportedReasoningEfforts } = getTuiModelConfig(model);
    if (supportedReasoningEfforts.length > 1) {
      setPendingModelSelection(model);
      setShowModelSelector(false);
      setShowReasoningEffortSelector(true);
    } else {
      // Single or no reasoning effort — finalize immediately
      setShowModelSelector(false);
      finalizeDefaultModel(model);
    }
  };

  const handleReasoningEffortSelect = (effort: ReasoningEffort) => {
    if (pendingModelSelection) {
      finalizeDefaultModel(pendingModelSelection, effort);
    } else {
      const modelId = getSelectedModel();
      const accepted = commitDefaultSettings(
        { modelId, reasoningEffort: effort },
        '[SettingsList] Failed to update default reasoning effort'
      );
      updateSession({ reasoningEffort: accepted.reasoningEffort });
      setShowReasoningEffortSelector(false);
    }
  };

  const handleReasoningEffortCancel = () => {
    // Close without changing settings
    setShowModelSelector(true);
    setPendingModelSelection(null);
    setShowReasoningEffortSelector(false);
  };

  if (showMissionV2DefaultsEditor && missionV2DefaultsEntry) {
    return (
      <MissionDefaultsEditor
        access={missionDefaultsAccess}
        templateCatalog={missionV2DefaultsEntry.templateCatalog}
        templatesEnabled={missionV2DefaultsEntry.templatesEnabled}
        height={paneHeight}
        onClose={() => {
          setShowMissionV2DefaultsEditor(false);
          missionV2Defaults.reread();
        }}
      />
    );
  }

  if (missionDefaultsTargetToConfigure) {
    const currentMissionModel =
      missionDefaultsTargetToConfigure === MissionRole.Orchestrator
        ? getMissionOrchestratorModel()
        : missionDefaultsTargetToConfigure === MissionRole.Worker
          ? getMissionWorkerModel()
          : getMissionValidationWorkerModel();
    const currentMissionReasoningEffort =
      missionDefaultsTargetToConfigure === MissionRole.Orchestrator
        ? getMissionOrchestratorReasoningEffort()
        : missionDefaultsTargetToConfigure === MissionRole.Worker
          ? getMissionWorkerReasoningEffort()
          : getMissionValidationWorkerReasoningEffort();

    const missionDefaultsTitle =
      missionDefaultsTargetToConfigure === MissionRole.Orchestrator
        ? t('common:missionModelPicker.orchestratorModel')
        : missionDefaultsTargetToConfigure === MissionRole.Worker
          ? t('common:missionModels.workerModel')
          : t('common:missionModels.validatorModel');

    return (
      <ModelSelector
        paneHeight={paneHeight}
        currentModel={currentMissionModel}
        currentReasoningEffort={currentMissionReasoningEffort}
        title={missionDefaultsTitle}
        hideTabs
        missionMode
        initialTab={missionDefaultsTargetToConfigure}
        onSelect={(model: string) => {
          const supportedEfforts =
            getTuiModelConfig(model).supportedReasoningEfforts;

          if (supportedEfforts.length > 1) {
            setPendingMissionDefaultModelSelection({
              target: missionDefaultsTargetToConfigure,
              model,
            });
            setMissionDefaultsTargetToConfigure(null);
            return;
          }

          applyMissionDefaultSettings(
            missionDefaultsTargetToConfigure,
            model,
            supportedEfforts[0] ?? ReasoningEffort.None
          );
        }}
        onCancel={() => setMissionDefaultsTargetToConfigure(null)}
      />
    );
  }

  if (pendingMissionDefaultModelSelection) {
    const pendingMissionDefaultsTitle =
      pendingMissionDefaultModelSelection.target === MissionRole.Orchestrator
        ? t('common:missionModelPicker.orchestratorModel')
        : pendingMissionDefaultModelSelection.target === MissionRole.Worker
          ? t('common:missionModels.workerModel')
          : t('common:missionModels.validatorModel');
    const pendingMissionModelConfig = getTuiModelConfig(
      pendingMissionDefaultModelSelection.model
    );

    return (
      <ReasoningEffortSelector
        title={pendingMissionDefaultsTitle}
        currentEffort={getMissionDefaultReasoningEffort(
          pendingMissionDefaultModelSelection.target,
          pendingMissionDefaultModelSelection.model
        )}
        supportedEfforts={
          pendingMissionModelConfig.supportedReasoningEfforts || []
        }
        disabledEfforts={pendingMissionModelConfig.disabledReasoningEfforts}
        onSelect={(effort: ReasoningEffort) => {
          applyMissionDefaultSettings(
            pendingMissionDefaultModelSelection.target,
            pendingMissionDefaultModelSelection.model,
            effort
          );
        }}
        onCancel={() => {
          setMissionDefaultsTargetToConfigure(
            pendingMissionDefaultModelSelection.target
          );
          setPendingMissionDefaultModelSelection(null);
        }}
      />
    );
  }

  if (showModelSelector) {
    return (
      <ModelSelector
        paneHeight={paneHeight}
        currentModel={getSelectedModel()}
        currentReasoningEffort={getReasoningEffort()}
        onSelect={handleModelSelect}
        onCancel={() => setShowModelSelector(false)}
      />
    );
  }
  if (showReasoningEffortSelector) {
    // Use the selected model's supported reasoning efforts when switching models
    const modelForEfforts = pendingModelSelection ?? getSelectedModel();
    const modelConfigForEfforts = getTuiModelConfig(modelForEfforts);
    const currentModelReasoningEfforts =
      modelConfigForEfforts.supportedReasoningEfforts || [];

    return (
      <ReasoningEffortSelector
        currentEffort={getReasoningEffort()}
        supportedEfforts={currentModelReasoningEfforts}
        disabledEfforts={modelConfigForEfforts.disabledReasoningEfforts}
        onSelect={handleReasoningEffortSelect}
        onCancel={handleReasoningEffortCancel}
      />
    );
  }

  if (showSpecModeConfigurator) {
    return (
      <GlobalSpecModeModelConfigurator
        onClose={() => setShowSpecModeConfigurator(false)}
        onSettingsChanged={setCurrentSettings}
      />
    );
  }

  if (subagentComplexityToConfigure) {
    const orgSubagentModel =
      getSettingsService().getOrgSubagentModelForComplexity(
        subagentComplexityToConfigure
      );
    const titleKey =
      subagentComplexityToConfigure === 'light'
        ? 'common:settings.lightTaskModel'
        : subagentComplexityToConfigure === 'medium'
          ? 'common:settings.mediumTaskModel'
          : 'common:settings.heavyTaskModel';

    return (
      <ModelSelector
        paneHeight={paneHeight}
        currentModel={
          isSubagentModelInherited(subagentComplexityToConfigure)
            ? SUBAGENT_INHERIT_OPTION_ID
            : orgSubagentModel !== undefined &&
                getSubagentModelManagementInfo(subagentComplexityToConfigure)
                  .reason === 'org'
              ? SUBAGENT_ORG_DEFAULT_OPTION_ID
              : getSubagentModel(subagentComplexityToConfigure)
        }
        currentReasoningEffort={getInitialSubagentReasoningEffort(
          subagentComplexityToConfigure,
          getSubagentModel(subagentComplexityToConfigure)
        )}
        title={t(titleKey)}
        additionalOptions={[
          {
            id: SUBAGENT_INHERIT_OPTION_ID,
            label: t('common:settings.subagentTaskInheritOption'),
          },
          ...(orgSubagentModel === undefined
            ? []
            : [
                {
                  id: SUBAGENT_ORG_DEFAULT_OPTION_ID,
                  label: t('common:settings.subagentTaskOrgDefaultOption', {
                    name: getTuiModelConfig(orgSubagentModel).displayName,
                  }),
                },
              ]),
        ]}
        onOptionSelect={(optionId: string) => {
          if (optionId === SUBAGENT_INHERIT_OPTION_ID) {
            getSettingsService().inheritSubagentModelForComplexity(
              subagentComplexityToConfigure
            );
          } else if (optionId === SUBAGENT_ORG_DEFAULT_OPTION_ID) {
            getSettingsService().clearSubagentModelForComplexity(
              subagentComplexityToConfigure
            );
          } else {
            return;
          }
          setCurrentSettings(getSettingsService().getSettings());
          setSubagentComplexityToConfigure(null);
        }}
        onSelect={(model: string) => {
          const reasoningInfo = getSubagentReasoningManagementInfo(
            subagentComplexityToConfigure
          );
          const supportedEfforts =
            getTuiModelConfig(model).supportedReasoningEfforts;

          if (supportedEfforts.length > 1 && !reasoningInfo.disabled) {
            setPendingSubagentModelSelection({
              complexity: subagentComplexityToConfigure,
              model,
            });
            setSubagentComplexityToConfigure(null);
            return;
          }

          applySubagentSettings(subagentComplexityToConfigure, model);
        }}
        onCancel={() => setSubagentComplexityToConfigure(null)}
      />
    );
  }

  if (pendingSubagentModelSelection) {
    const titleKey =
      pendingSubagentModelSelection.complexity === 'light'
        ? 'common:settings.lightTaskReasoningLevel'
        : pendingSubagentModelSelection.complexity === 'medium'
          ? 'common:settings.mediumTaskReasoningLevel'
          : 'common:settings.heavyTaskReasoningLevel';
    const pendingSubagentModelConfig = getTuiModelConfig(
      pendingSubagentModelSelection.model
    );

    return (
      <ReasoningEffortSelector
        title={t(titleKey)}
        currentEffort={getInitialSubagentReasoningEffort(
          pendingSubagentModelSelection.complexity,
          pendingSubagentModelSelection.model
        )}
        supportedEfforts={
          pendingSubagentModelConfig.supportedReasoningEfforts || []
        }
        disabledEfforts={pendingSubagentModelConfig.disabledReasoningEfforts}
        onSelect={(effort: ReasoningEffort) => {
          applySubagentSettings(
            pendingSubagentModelSelection.complexity,
            pendingSubagentModelSelection.model,
            effort
          );
        }}
        onCancel={() => {
          setSubagentComplexityToConfigure(
            pendingSubagentModelSelection.complexity
          );
          setPendingSubagentModelSelection(null);
        }}
      />
    );
  }

  if (showSpecDirSelector) {
    return (
      <SpecSaveDirSelector
        projectFactoryDetected={projectFactoryDetected}
        gitRootDir={gitRootDir}
        initialValue={getSpecDir() || undefined}
        onCancel={() => setShowSpecDirSelector(false)}
        onSave={(value) => {
          getSettingsService().setSpecSaveDir(value);
          updateGeneral({ specSaveDir: value });
          setShowSpecDirSelector(false);
        }}
      />
    );
  }

  if (showSoundSelector) {
    return (
      <SoundSelector
        currentSound={
          getCompletionSound() ?? getSettingsService().getCompletionSound()
        }
        onSelect={(sound: SoundOption) => {
          getSettingsService().setCompletionSound(sound);
          updateGeneral({ completionSound: sound });
          setShowSoundSelector(false);
        }}
        onCancel={() => setShowSoundSelector(false)}
      />
    );
  }
  if (showSoundVolumeSelector) {
    return (
      <SoundVolumeSelector
        currentVolume={
          currentSettings.general?.soundVolume ??
          getSettingsService().getSoundVolume()
        }
        onSelect={(volume) => {
          getSettingsService().setSoundVolume(volume);
          updateGeneral({ soundVolume: volume });
          setShowSoundVolumeSelector(false);
        }}
        onCancel={() => setShowSoundVolumeSelector(false)}
      />
    );
  }

  if (showSoundFocusModeSelector) {
    return (
      <SoundFocusModeSelector
        currentMode={
          (getSoundFocus() ??
            getSettingsService().getSoundFocusMode()) as SoundFocusMode
        }
        onSelect={(mode: SoundFocusMode) => {
          getSettingsService().setSoundFocusMode(mode);
          updateGeneral({ soundFocusMode: mode });
          setShowSoundFocusModeSelector(false);
        }}
        onCancel={() => setShowSoundFocusModeSelector(false)}
      />
    );
  }

  if (showAwaitingInputSoundSelector) {
    return (
      <AwaitingInputSoundSelector
        currentSound={
          getAwaitingSound() ?? getSettingsService().getAwaitingInputSound()
        }
        onSelect={(sound: SoundOption) => {
          getSettingsService().setAwaitingInputSound(sound);
          updateGeneral({ awaitingInputSound: sound });
          setShowAwaitingInputSoundSelector(false);
        }}
        onCancel={() => setShowAwaitingInputSoundSelector(false)}
      />
    );
  }

  if (showCompactionLimitSelector) {
    return (
      <CompactionLimitSelector
        currentLimit={getSettingsService().getDefaultCompactionTokenLimit()}
        onSelect={(limit: number) => {
          getSettingsService().setDefaultCompactionTokenLimit(limit);
          updateGeneral({ compactionTokenLimit: limit });
          setShowCompactionLimitSelector(false);
        }}
        onCancel={() => setShowCompactionLimitSelector(false)}
      />
    );
  }

  if (showCompactionPerModelModelSelector) {
    return (
      <ModelSelector
        paneHeight={paneHeight}
        currentModel={getSelectedModel()}
        title={t('common:settings.compactionPerModelAdd')}
        onSelect={(model: string) => {
          if (isRouterModel(model)) {
            setShowCompactionPerModelModelSelector(false);
            return;
          }
          setCompactionPerModelTarget(model);
          setShowCompactionPerModelModelSelector(false);
        }}
        onCancel={() => setShowCompactionPerModelModelSelector(false)}
      />
    );
  }

  if (showCompactionModelSelector) {
    return (
      <ModelSelector
        paneHeight={paneHeight}
        currentModel={getCompactionModel()}
        title={t('common:settings.compactionModel')}
        additionalOptions={[
          {
            id: CURRENT_COMPACTION_MODEL,
            label: t('common:settings.compactionModelCurrent'),
          },
        ]}
        onOptionSelect={(model: string) => {
          getSettingsService().setCompactionModel(model);
          updateGeneral({ compactionModel: model });
          setShowCompactionModelSelector(false);
        }}
        onSelect={(model: string) => {
          getSettingsService().setCompactionModel(model);
          updateGeneral({ compactionModel: model });
          setShowCompactionModelSelector(false);
        }}
        onCancel={() => setShowCompactionModelSelector(false)}
      />
    );
  }

  if (compactionPerModelTarget) {
    const currentLimitForModel =
      getSettingsService().getCompactionTokenLimitForModel(
        compactionPerModelTarget
      );
    const { displayName } = getTuiModelConfig(compactionPerModelTarget);
    const isEditingExisting =
      getSettingsService().getCompactionTokenLimitPerModel()?.[
        compactionPerModelTarget
      ] !== undefined;

    return (
      <CompactionLimitSelector
        currentLimit={currentLimitForModel}
        title={t('common:compactionLimitSelector.perModelTitle', {
          model: displayName,
        })}
        onSelect={(limit: number) => {
          getSettingsService().setCompactionTokenLimitForModel(
            compactionPerModelTarget,
            limit
          );
          updateGeneral({
            compactionTokenLimitPerModel:
              getSettingsService().getCompactionTokenLimitPerModel(),
          });
          setCompactionPerModelTarget(null);
        }}
        onCancel={() => {
          setCompactionPerModelTarget(null);
          if (!isEditingExisting) {
            setShowCompactionPerModelModelSelector(true);
          }
        }}
      />
    );
  }

  if (showSubagentSoundSelector) {
    return (
      <SubagentSoundSelector
        currentMode={getSettingsService().getSubagentSoundMode()}
        onSelect={(mode: SubagentSoundMode) => {
          getSettingsService().setSubagentSoundMode(mode);
          updateGeneral({ subagentSounds: mode });
          setShowSubagentSoundSelector(false);
        }}
        onCancel={() => setShowSubagentSoundSelector(false)}
      />
    );
  }

  if (showOutputStyleSelector) {
    return (
      <OutputStyleSelector
        currentId={getOutputStyle()}
        options={getOutputStyleOptions()}
        onSelect={async (id) => {
          await getSettingsService().setOutputStyle(id);
          updateGeneral({ outputStyle: id });
          setShowOutputStyleSelector(false);
        }}
        onCancel={() => setShowOutputStyleSelector(false)}
      />
    );
  }

  if (showThemeSelector) {
    return (
      <ThemeSelector
        onThemeSelect={(themeName) => {
          if (!applyThemeSelection(themeName)) return false;
          setCurrentSettings(getSettingsService().getSettings());
          setShowThemeSelector(false);
          return true;
        }}
        onThemeChanged={onThemeChanged}
        onCancel={() => {
          setCurrentSettings(getSettingsService().getSettings());
          setShowThemeSelector(false);
        }}
      />
    );
  }

  if (showActiveOrganizationSelector) {
    return (
      <ActiveOrganizationSelector
        onCancel={() => setShowActiveOrganizationSelector(false)}
        onSelectComplete={async (option) => {
          setActiveOrganizationDisplay(
            sanitizeTerminalDisplayText(option.name, { stripSgr: true })
          );
          await onActiveOrganizationChanged?.();
          if (missionV2DefaultsEntry) void missionV2Defaults.refresh();
          setShowActiveOrganizationSelector(false);
        }}
      />
    );
  }

  // Tabbed interface, model-selector style
  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    // Single-sourced with the content-height resolver (SETTINGS_LIST_CHROME_ROWS
    // = OUTER + SEARCH + SAFETY) plus the editor-status block when it shows.
    chromeRows:
      SETTINGS_LIST_CHROME_ROWS +
      (editorStatus ? SETTINGS_MENU_EDITOR_STATUS_ROWS : 0) +
      (outputStyleWarning ? 1 : 0),
    fallbackRows: STANDARD_MENU_VISIBLE_ROW_COUNT,
    minRows: MIN_SETTINGS_MENU_ROWS,
  });
  // Floor the content box to exactly search + list + editor rows: subtract the
  // SAFETY row too (it is a windowing reserve for a section header's
  // marginTop, not content), so a content-sized pane leaves no blank filler row
  // when no header shows; the box grows by one when one renders.
  const contentMinHeight =
    paneHeight !== undefined
      ? Math.max(
          MIN_SETTINGS_MENU_ROWS,
          paneHeight -
            SETTINGS_MENU_OUTER_CHROME_ROWS -
            SETTINGS_MENU_LIST_SAFETY_ROWS
        )
      : STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT;

  const { visibleItems: visibleSlice, padCount: padRows } =
    getWindowedListSlice({
      items: selectableItems,
      selectedIndex,
      visibleCount,
      anchorRow: Math.min(3, Math.max(0, visibleCount - 1)),
    });

  return (
    <FilterableMenuContainer
      title={t('common:settings.title')}
      width={terminalWidth}
      tabs={visibleTabs}
      activeTab={activeTab}
      hideHeaderWhenSearching
      searchValue={searchQuery}
      onSearchChange={(value) => setSearchQuery(cleanPastedText(value))}
      searchPlaceholder="Filter settings..."
      helpText="↑↓ navigate · Enter select · Tab switch tab · Esc cancel"
      minContentHeight={contentMinHeight}
    >
      {visibleSlice.map((item) => {
        const isSelected = selectableItems.indexOf(item) === selectedIndex;
        const isDisabled = item.disabled;
        const isManagedByOrg = item.overrideInfo?.disabled ?? false;
        const overrideReason = item.overrideInfo?.reason;
        const showOrgBadge = overrideReason === 'org';
        const labelColor: string | undefined = isSelected
          ? COLORS.text.primary
          : COLORS.text.muted;
        const valueColor: string | undefined = isSelected
          ? COLORS.text.primary
          : isDisabled
            ? COLORS.text.muted
            : COLORS.text.secondary;

        return (
          <Box
            key={item.id}
            marginTop={SETTINGS_SECTION_HEADER_ROW_IDS.has(item.id) ? 1 : 0}
          >
            <Box width={2}>
              <Text> </Text>
            </Box>
            <Text bold={isSelected} color={labelColor}>
              {padEndByDisplayWidth(item.label, maxLabelWidth)}
            </Text>
            <Text bold={isSelected} color={valueColor}>
              {'      '}
              {item.value}
            </Text>
            {showOrgBadge && (
              <Text color={COLORS.text.muted}>
                {' '}
                {t(
                  isManagedByOrg
                    ? 'common:settings.managedByOrg'
                    : 'common:settings.defaultFromOrg'
                )}
              </Text>
            )}
            {isDisabled && overrideReason === 'runtime' && (
              <Text color={COLORS.text.muted}>
                {' '}
                {t('common:settings.overriddenByRuntime')}
              </Text>
            )}
            {isDisabled && overrideReason === 'folder' && (
              <Text color={COLORS.text.muted}>
                {' '}
                {t('common:settings.overriddenByFolder')}
              </Text>
            )}
            {isDisabled && overrideReason === 'project' && (
              <Text color={COLORS.text.muted}>
                {' '}
                {t('common:settings.overriddenByProject')}
              </Text>
            )}
          </Box>
        );
      })}
      {padRows > 0 &&
        Array.from({ length: padRows }, (_, i) => (
          <Text key={`pad-${i}`}> </Text>
        ))}
      {outputStyleWarning && (
        <Text color={COLORS.warning}>{outputStyleWarning}</Text>
      )}
      {editorStatus && (
        <Box marginTop={1} flexDirection="column">
          <Text
            color={
              editorStatus.type === 'error' ? COLORS.error : COLORS.text.muted
            }
          >
            {editorStatus.text}
          </Text>
          {editorStatus.detail && (
            <Text color={COLORS.text.muted}>{editorStatus.detail}</Text>
          )}
        </Box>
      )}
    </FilterableMenuContainer>
  );
}

// end
