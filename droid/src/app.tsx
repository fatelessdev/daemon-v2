import * as path from 'path';

import {
  Box,
  Text,
  measureElement,
  render,
  useApp,
  useStdin,
  useStdout,
  type DOMElement,
} from 'ink';
import {
  useCallback,
  useDeferredValue,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
  type SetStateAction,
  type ReactNode,
} from 'react';

import { MissionReadinessGateState } from '@factory/common/agentReadiness';
import { TodoDisplayMode } from '@factory/common/cli';
import {
  MissionMachineTargetKind,
  MissionV2SessionKind,
} from '@factory/common/session';
import { SlashCommandName } from '@factory/common/slash-commands';
import {
  DroidEvent,
  QueuedUserMessageDisplayGroup,
  QueuedUserMessageKind,
  getQueuedUserMessageDisplayGroup,
  getQueuedUserMessageReviewPriority,
  isDaemonQueuedMessageKind,
  isReviewableQueuedMessageKind,
  type QueuedUserMessageState,
} from '@factory/daemon-sdk';
import { useSessionLoadState } from '@factory/daemon-sdk/messages';
import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import {
  AgentTurnCompletionReason,
  DecompSessionType,
  DroidWorkingState,
  McpStatus,
  MissionState,
  QueuePlacement,
  ResolveQueuedUserMessageAction,
  SessionNotificationType,
  ToolConfirmationOutcome,
  ToolConfirmationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import {
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole as ProtocolMessageRole,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  getSecureStorageFailure,
  getValidAuthedUser,
  MCP_OAUTH_FILE_DATA_FILE_NAME,
} from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  fetchFeatureFlags,
  resetFeatureFlagCache,
} from '@factory/runtime/feature-flags';
import { isSessionIndexDiskFull } from '@factory/runtime/session-index';
import {
  getMcpOAuthReconnectionBannerStatus,
  getMcpOAuthReconnectionBannerStatusSync,
} from '@factory/runtime/settings';
import { expandTilde, findGitRoot } from '@factory/runtime/shell';
import { getNextAutonomyLevelInCycle } from '@factory/utils/autonomy';
import { isUserVisibleCron } from '@factory/utils/crons';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever } from '@factory/utils/errors';
import {
  isAbortError,
  isTimeoutError,
  withTimeout,
} from '@factory/utils/function';
import {
  isRouterModel,
  MISSION_ORCHESTRATOR_MIN_REASONING_EFFORTS,
  MISSION_ORCHESTRATOR_MODEL_WARNING,
  MISSION_ORCHESTRATOR_RECOMMENDED_MODELS,
} from '@factory/utils/llm';
import {
  getPermissionToolInputForDisplay,
  hasMissionV2SessionTag,
} from '@factory/utils/session';

import type { ApprovedSpecNewSessionPayload } from '@/agent/types';
import { ensureSlashCommandExecutionReady } from '@/commands/commandCatalog';
import { getSkillCreatorMessage } from '@/commands/create-skill';
import { SlashBusyDispatch, SlashCommandSource } from '@/commands/enums';
import { applyLanguage } from '@/commands/language';
import { formatLoopScheduledMessage } from '@/commands/loop';
import {
  extractSlashCommandName,
  isSlashCommandInput,
} from '@/commands/parseCommandText';
import { commandRegistry } from '@/commands/registry';
import type {
  CommandContext,
  SlashCommandPresentation,
} from '@/commands/types';
import {
  getRemoteCommandOffMessage,
  getRemoteDroidHiddenCommands,
  isHiddenOnRemoteDroid,
} from '@/commands/visibility';
import { createAskUserFormState } from '@/components/askUser/state';
import { AskUserConfirmation } from '@/components/AskUserConfirmation';
import { AskUserReadOnlyPreview } from '@/components/AskUserReadOnlyPreview';
import { AuthenticationCheck } from '@/components/AuthenticationCheck';
import { BackgroundTasksPanel } from '@/components/BackgroundTasksPanel';
import { Banner } from '@/components/Banner';
import { BatchToolConfirmationMessage } from '@/components/BatchToolConfirmationMessage';
import { BgProcessManager } from '@/components/BgProcessManager';
import { ChatInput } from '@/components/chat/ChatInput';
import { ANSI } from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import type {
  ChatFileSearch,
  ChatInputApi,
  RenderedInputRegion,
} from '@/components/chat/types';
import {
  resolvePinnedTodoMaxRows,
  resolveStreamingLiveTailMaxRows,
  resolveTranscriptHistoryMaxRows,
} from '@/components/chat/viewportBudget';
import { CompactionConfirmation } from '@/components/CompactionConfirmation';
import {
  useCustomModelsManager,
  useRemoteCustomModelsManagers,
} from '@/components/custom-models/useCustomModelsManager';
import {
  DROIDS_VIEW_CHAT_COMMANDS,
  NO_REMOTE_SKILLS,
} from '@/components/droids-view/constants';
import { DroidsView } from '@/components/droids-view/DroidsView';
import {
  formatDroidsExitNotice,
  getDroidComputerName,
  getDroidMachineName,
  getDroidTemplateName,
  getDroidsFooterHint,
  getNewDroidModel,
  getRemoteDroidLocation,
  getRemoteSkillCommands,
  safeDroidText,
  safeErrorText,
  toNewDroidModelSettings,
} from '@/components/droids-view/utils';
import {
  BackgroundTasksFocusReturn,
  ComposerFocusTarget,
  CopyQuickItem,
  CopySelectionKind,
  FileRestoreChoice,
} from '@/components/enums';
import { FileRestoreChoiceMenu } from '@/components/FileRestoreChoiceMenu';
import { FileRestoreMenu } from '@/components/FileRestoreMenu';
import { FolderTrustPrompt } from '@/components/FolderTrustPrompt';
import {
  FooterStatusRow,
  getFooterPullRequest,
  useUpdateNoticeDisplay,
} from '@/components/FooterStatusRow';
import { InlineModelCyclePicker } from '@/components/InlineModelCyclePicker';
import { InvalidApiKeyExit } from '@/components/InvalidApiKeyExit';
import { MessageList } from '@/components/MessageList';
import { MigrationStatusRow } from '@/components/MigrationStatusRow';
import {
  MissionControlOverlay,
  type MissionControlOverlayRef,
} from '@/components/mission-control';
import { ComposerNavigationAction } from '@/components/mission-roster/enums';
import { MissionIntro } from '@/components/mission-roster/MissionIntro';
import { MissionRosterLine } from '@/components/mission-roster/MissionRosterLine';
import type { NewMissionV2Draft } from '@/components/mission-roster/types';
import {
  getComposerNavigation,
  getMissionComposerTitle,
  shouldShowMissionIntro,
  showsMissionRosterLine,
} from '@/components/mission-roster/utils';
import { MissionOnboardingModal } from '@/components/MissionOnboardingModal';
import { OptionsPicker } from '@/components/OptionsPicker';
import { OrganizationOnboardingRedirect } from '@/components/OrganizationOnboardingRedirect';
import {
  buildMissionPaneCallbacks,
  buildRemoteMissionPaneCallbacks,
  placeMissionV2Pick,
  relistMissionsV2,
  withMissionV2Listed,
} from '@/components/panes/ManagerPanesContext';
import { PaneProviders } from '@/components/panes/PaneProviders';
import type {
  BtwPaneWiring,
  ArchiveConfirmPanePayload,
  CompressPanePayload,
  ConfirmInterruptWiring,
  CopyPanePayload,
  CreateSkillPanePayload,
  FlowPanesWiring,
  IdePanePayload,
  LimitsPanePayload,
  ManagerPanesWiring,
  ModelSelectorPaneWiring,
  PickerPanesWiring,
  RewindPanePayload,
  SessionTreePanePayload,
} from '@/components/panes/types';
import { PendingMessagesList } from '@/components/PendingMessagesList';
import { PinnedTodoDisplay } from '@/components/PinnedTodoDisplay';
import type {
  RemoteMachine,
  RemoteSettingsTarget,
} from '@/components/remote-settings/types';
import { ReviewPresetType, ReviewStep } from '@/components/review/enums';
import { ApprovalDetailsScreen } from '@/components/screens/ApprovalDetailsScreen';
import { ChatScreen } from '@/components/screens/ChatScreen';
import { MissionControlScreen } from '@/components/screens/MissionControlScreen';
import { PlanDetailsScreen } from '@/components/screens/PlanDetailsScreen';
import { TranscriptScreen } from '@/components/screens/TranscriptScreen';
import { SessionSpecModeModelConfigurator } from '@/components/SessionSpecModeModelConfigurator';
import { openSettingsFileForEditing } from '@/components/SettingsList';
import { Spinner } from '@/components/Spinner';
import { StaticDetailedTranscriptPanel } from '@/components/StaticDetailedTranscriptPanel';
import { StatusLine } from '@/components/StatusLine';
import { createTerminalSetupNudgeMessage } from '@/components/TerminalSetupNudgeRow';
import { TranscriptHistoryPanel } from '@/components/TranscriptHistoryPanel';
import type {
  SettingsListInitialRow,
  AppStartup,
  EarlyInputHandoff,
  CopySelectorSelection,
  LimitsAction,
  SettingsEditorStatus,
  TimerPersistentState,
  RewindOption,
  SpecModeModelConfiguratorRef,
} from '@/components/types';
import {
  filterMainChatMessages,
  useUiMessages,
} from '@/components/useUiMessages';
import { VSCodeExtensionPrompt } from '@/components/VSCodeExtensionPrompt';
import { KeypressLayer } from '@/contexts/enums';
import {
  useEarlyInputParserTransferAdoption,
  useKeypressProvider,
} from '@/contexts/KeypressProvider';
import type { StartupResume } from '@/entrypoints/tui/types';
import { getRuntimeAuthConfig } from '@/environment';
import { areMissionsHidden } from '@/feature-flags/service';
import {
  AgentStatusState,
  AuthStatus,
  IdeConnectionStatus,
  MessageRole,
  MessageSubmissionOutcome,
  MessageType,
} from '@/hooks/enums';
import {
  createRemoteSkillSession,
  createSkillSession,
} from '@/hooks/skill-creation/createSkillSession';
import type { SkillCreatorMessageComponents } from '@/hooks/skill-creation/types';
import { createSpecHandoffSession } from '@/hooks/spec-mode/createSpecImplementationSession';
import type {
  ConfirmInterruptRequestOptions,
  DroidsViewEntryOptions,
  HistoryMessage,
  PerformAction,
  QueuedUserMessage,
  UiMessageOptions,
} from '@/hooks/types';
import { useAgentSession } from '@/hooks/useAgentSession';
import { useAuthentication } from '@/hooks/useAuthentication';
import { createLiveToolExecutionsGetter } from '@/hooks/useBackgroundTasks';
import { useBashMode, formatBashCommandMessage } from '@/hooks/useBashMode';
import { useBtwEntries } from '@/hooks/useBtwEntries';
import { useCliScreenController } from '@/hooks/useCliScreenController';
import { useConfirmInterrupt } from '@/hooks/useConfirmInterrupt';
import { useDaemonAgent } from '@/hooks/useDaemonAgent';
import { useDaemonMcp } from '@/hooks/useDaemonMcp';
import { useDroidsExitConfirm } from '@/hooks/useDroidsExitConfirm';
import { useDroidsMenu } from '@/hooks/useDroidsMenu';
import { useDroidsView, useMachineEntry } from '@/hooks/useDroidsView';
import { useHooksManager } from '@/hooks/useHooksManager';
import { useIdeContext } from '@/hooks/useIdeContext';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMissionDefaultModelSettings } from '@/hooks/useMissionDefaultModelSettings';
import { useMissionRoster } from '@/hooks/useMissionRoster';
import { useMissionV2Navigation } from '@/hooks/useMissionV2Navigation';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useOptionsPickerFormState } from '@/hooks/useOptionsPickerFormState';
import { usePendingAskUser } from '@/hooks/usePendingAskUser';
import { usePendingStoreDefaults } from '@/hooks/usePendingStoreDefaults';
import { usePluginMenu } from '@/hooks/usePluginMenu';
import { usePrIndicator } from '@/hooks/usePrIndicator';
import { useProgramStatusReporting } from '@/hooks/useProgramStatusReporting';
import { useQueuedMessageDrain } from '@/hooks/useQueuedMessageDrain';
import { useQueuedMessageWriters } from '@/hooks/useQueuedMessageWriters';
import { useRemoteCheckoutBranch } from '@/hooks/useRemoteCheckoutBranch';
import { useReviewManager } from '@/hooks/useReviewManager';
import { useScreenResizeRepaint } from '@/hooks/useScreenResizeRepaint';
import { useSessionConversationEmpty } from '@/hooks/useSessionConversationEmpty';
import { useSessionLlmRetryStatus } from '@/hooks/useSessionLlmRetryStatus';
import { useSessionMessages } from '@/hooks/useSessionMessages';
import { useSessionQueuedMessages } from '@/hooks/useSessionQueuedMessages';
import { useSessionRoster } from '@/hooks/useSessionRoster';
import {
  useDefaultSessionSettings,
  useSessionAvailableModels,
  useSessionSettings,
} from '@/hooks/useSessionSettings';
import { useSessionTodos } from '@/hooks/useSessionTodos';
import { useSessionTokenUsage } from '@/hooks/useSessionTokenUsage';
import {
  mapWorkingState,
  useSessionDroidWorkingState,
} from '@/hooks/useSessionWorkingState';
import { useSkillsMenu } from '@/hooks/useSkillsMenu';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { useTerminalTabTitle } from '@/hooks/useTerminalTabTitle';
import {
  getTranscriptHistoryKeyStep,
  getTranscriptHistoryUiMessages,
  useTranscriptHistoryPaging,
} from '@/hooks/useTranscriptHistoryPaging';
import { useVSCodeExtension } from '@/hooks/useVSCodeExtension';
import { getI18n } from '@/i18n';
import {
  invalidApiKeyMessage,
  loginSavedToDiskMessage,
} from '@/i18n/authMessages';
import { NamedKey } from '@/keyboard/enums';
import {
  formatChordLabelForFooter,
  getKeyboardChords,
  matchKeyboardChord,
} from '@/keyboard/keyboardChords';
import { isKey } from '@/keyboard/keyEventMatcher';
import type { KeyEvent } from '@/keyboard/types';
import { useAvailableModels } from '@/models/availability';
import {
  getModelDefaultReasoningEffort,
  getReasoningEffortDisplayName,
  getTuiModelConfig,
  getTuiModelDisplayInfo,
} from '@/models/config';
import { resolveIfFactoryRouterOrFallback } from '@/models/factoryRouterAvailability';
import {
  PANE_HOST_DEFAULT_RESERVED_ROWS,
  QUEUED_MESSAGES_RESERVE_CAP,
  STREAMING_TAIL_RESERVE_ROWS,
} from '@/panes/constants';
import { PaneCloseReason, PaneKind, PanePriority } from '@/panes/enums';
import { computeQueuedMessagesReservedRows } from '@/panes/heightBudget';
import { PaneHost } from '@/panes/PaneHost';
import { getPaneCommandLabel } from '@/panes/preemption';
import { PANE_REGISTRY } from '@/panes/registry';
import type { PaneRequest, ReservedSurfaceState } from '@/panes/types';
import { usePaneController } from '@/panes/usePaneController';
import { usePanePreemption } from '@/panes/usePanePreemption';
import { usePaneStateMirror } from '@/panes/usePaneStateMirror';
import { ProfiledRegion } from '@/profiling/ProfiledRegion';
import { ProfilerOverlay } from '@/profiling/ProfilerOverlay';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import {
  resolveAskUserAnswers,
  resolvePickerSelection,
  rejectAskUserAnswers,
} from '@/services/AskUserAnswerStore';
import { listLocalAutomations } from '@/services/automations/automationActions';
import { fetchBanners } from '@/services/BannerService';
import {
  disposeBtwManager,
  getBtwManager,
  type BtwManager,
} from '@/services/btw/BtwManager';
import {
  dismissChangelog,
  getChangelog,
  isChangelogDismissed,
  restoreChangelog,
} from '@/services/ChangelogService';
import { listSessionCrons } from '@/services/crons/cronActions';
import { createScheduledTaskLeaveWarningGate } from '@/services/crons/leaveWarning';
import { getCurrentSessionSettingsSnapshot } from '@/services/daemon/session-settings/store';
import {
  getTuiDaemonAdapter,
  rotateTuiDaemonAuthenticationContext,
} from '@/services/daemon/TuiDaemonAdapter';
import {
  archiveDroid,
  getRememberedDroidsExitImpact,
  renameDroid,
} from '@/services/droids-view/droidActions';
import { isDroidsViewEnabled } from '@/services/droids-view/droidState';
import { DroidGroup } from '@/services/droids-view/enums';
import { getRemoteSessionWarmer } from '@/services/droids-view/RemoteSessionWarmer';
import type { DroidSwitchPreparation } from '@/services/droids-view/types';
import { getEditorService } from '@/services/EditorService';
import { TokenLimitAction, VSCodeExtensionStatus } from '@/services/enums';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { IdeContextManager } from '@/services/IdeContextManager';
import { MachineKind } from '@/services/machines/enums';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import {
  assertMissionEntryAllowed,
  enterMissionMode,
} from '@/services/mission/enterMissionMode';
import {
  MissionErrorType,
  MissionV2EntryAvailability,
  MissionVersion,
} from '@/services/mission/enums';
import { gracefulMissionExit } from '@/services/mission/gracefulMissionExit';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import { resolveMissionSettingsSnapshot } from '@/services/mission/missionSettingsSnapshot';
import { isMissionOrchestratorSession } from '@/services/mission/sessionTags';
import type {
  MissionMetadata,
  MissionV2Opening,
  MissionV2SessionMetadata,
  RemoteMissionSession,
  RemoteMissionsMachine,
} from '@/services/mission/types';
import {
  missionLeadChoiceKey,
  prepareLocalMissionLeadSession,
  startMissionLeadSession,
} from '@/services/mission-v2/lead';
import type { NewMissionV2Request } from '@/services/mission-v2/types';
import {
  acknowledgeMissionReadinessWarningForCwd,
  evaluateMissionReadinessWarningForCwd,
} from '@/services/missionReadinessGate';
import { processTracker } from '@/services/ProcessTracker';
import { getSandboxService } from '@/services/SandboxService';
import { buildSessionTree } from '@/services/session-tree/buildSessionTree';
import { collectSessionFamily } from '@/services/session-tree/collectSessionFamily';
import type { SessionTreeSelection } from '@/services/session-tree/types';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getFileSnapshotService } from '@/services/snapshots/FileSnapshotService';
import { playCompletionSoundIfRegistered } from '@/services/soundCallbacks';
import { getTerminalService } from '@/services/TerminalService';
import type { BannerContent, SessionMetadata } from '@/services/types';
import { SESSION_SELECTOR_MAX_OTHER_SESSIONS } from '@/session-selector/constants';
import { suspendFactoryTelemetryConsent } from '@/telemetry/consent';
import { applyThemeSelection } from '@/theme/applyThemeChange';
import { getThemeEngine } from '@/theme/ThemeEngine';
import {
  BatchToolConfirmationDetails,
  ChatDraftAttachments,
  ChatSubmitOptions,
  ImageAttachment,
  ToolExecution as UiToolExecution,
} from '@/types/types';
import { getAutonomyIndicatorColor } from '@/utils/autonomyIndicatorColor';
import {
  buildChatDraftAttachments,
  createEmptyChatDraftAttachments,
  hasChatDraftAttachments,
} from '@/utils/chatDraftAttachments';
import {
  clearTerminal,
  getClearTerminalSequence,
  getExplicitClearTerminalSequence,
  getTerminalRows,
} from '@/utils/clearTerminal';
import { copyToClipboard } from '@/utils/clipboard';
import {
  buildConversationTurns,
  countLines,
  findLastTextByRole,
  formatTurnRangeTranscript,
  getConversationHistoryForCopy,
  loadFullConversationHistoryForCopy,
} from '@/utils/conversationCopy';
import { displayWidth as getDisplayWidth } from '@/utils/displayWidth';
import {
  claimEarlyInputHandoff,
  detachEarlyInputShellForProcessHandoff,
} from '@/utils/earlyInput';
import { ExitStage, ShutdownTrigger } from '@/utils/enums';
import {
  escapeUserMessageSystemTags,
  stripUserMessageSystemBlocks,
} from '@/utils/escapeUserMessageSystemTags';
import { saveSpecFile } from '@/utils/factoryPaths';
import { clearInkOutput, refreshInkStaticOutput } from '@/utils/inkRendering';
import {
  armProcessHandoffExitSignal,
  registerTerminalProcessHandoffPreparer,
  restoreInteractiveTerminalState,
  restoreShellTerminalState,
  writeUpdateRestartNotice,
} from '@/utils/interactiveTerminalState';
import { isWindowsLike } from '@/utils/isWsl';
import { loadConversationHistory } from '@/utils/loadConversationHistory';
import {
  shouldArmLocalPausedAutoDrain,
  shouldQueueBehindLocalPausedMessages,
  shouldRestoreLocalPausedQueuedHeadAfterInterrupt,
} from '@/utils/localPausedQueueRestore';
import { resolveQueuePlacement } from '@/utils/messageUtils';
import {
  calculateNextReasoningEffort,
  getDeprecatedModelNotice,
  getExpensiveModelNotice,
  getModelActivationMessage,
  isLastMessageText,
  resolveActiveModel,
} from '@/utils/modelUtils';
import {
  extractQueuedPromptContent,
  isQueuedPromptContentEmpty,
} from '@/utils/queuedPromptContent';
import { loadRewindHistory } from '@/utils/rewindHistory';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { formatForkSessionTitle } from '@/utils/sessionFork';
import { isVisibleUserMessage } from '@/utils/sessionTitleSource';
import {
  getPlannedActionCount,
  shouldShowInvokingToolsStatus,
  shouldShowPendingSpecEditConfirmationStatus,
  shouldShowReviewingSpecChangesStatus,
} from '@/utils/shouldShowInvokingToolsStatus';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import {
  buildBusyConfirmInterruptActions,
  buildBusyConfirmInterruptPrompt,
  decideSlashBusyDispatch,
} from '@/utils/slashBusyPolicy';
import { recordStartupBoundary } from '@/utils/startupLatency';
import { getStatusBannerHint } from '@/utils/statusBannerHint';
import { applyKittyProtocolIfSupported } from '@/utils/terminalCapabilityProbe';
import {
  renderTerminalLine,
  renderTwoSidedTerminalRow,
  textSegment,
} from '@/utils/terminalSegments';
import type { TerminalSegment } from '@/utils/terminalSegments/types';
import { setTerminalTabScreenTitle } from '@/utils/terminalTitle';
import { isExitSpecModeProposalInput } from '@/utils/transcriptLiveness';
import { startTuiExit } from '@/utils/tuiExit';
import { resolveTuiSpinnerStatusBanner } from '@/utils/tuiSpinner/status';
import type { TuiExit, ConversationTurn } from '@/utils/types';
import {
  reconcileTranscriptLiveness,
  selectNewlyHealedLiveItems,
} from '@/utils/uiProjection';
import { generateUUID } from '@/utils/uuid';

import type { MissionModelSettings, Settings } from '@factory/common/settings';
import type {
  AutomationEntry,
  CronRecord,
  DaemonCronStateChangedNotificationParams,
  DaemonSessionArchiveStateChangedNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import type { LoadSessionResult } from '@factory/droid-sdk-core/protocol/droid';
import type { MissionReadinessGateResult } from '@factory/utils/agentReadiness';

const REWIND_PREVIEW_LENGTH = 90;
const ASK_USER_INDENT = 3;

/** A chat notice only the user sees; the model never reads it. */
const USER_NOTICE = {
  messageType: MessageType.SystemNotification,
  visibility: MessageVisibility.UserOnly,
};

// A wedged Ink exit continuation must never deadlock an update restart.
const PROCESS_HANDOFF_EXIT_TIMEOUT_MS = 2_000;

const MCP_OAUTH_RECONNECTION_BANNER_TITLE = 'MCP OAuth reconnection required';
const MCP_OAUTH_RECONNECTION_BANNER_BODY =
  'We re-architected MCP OAuth to increase stability. Please re-authenticate your MCP OAuth servers via /mcp.';

function getStartupMcpOAuthDataFilePath(): string {
  return path.join(
    getFactoryHome(),
    getFactoryDirName(),
    MCP_OAUTH_FILE_DATA_FILE_NAME
  );
}

function getStartupMcpConfigFilePaths(): string[] {
  const userFactoryDir = path.join(getFactoryHome(), getFactoryDirName());
  const projectRoot =
    findGitRoot(getAgentWorkingDirectory()) ?? getAgentWorkingDirectory();

  return [
    path.join(userFactoryDir, 'mcp.json'),
    path.join(projectRoot, '.factory', 'mcp.json'),
  ];
}

function shouldShowStartupMcpOAuthReconnectionBanner(): boolean {
  try {
    return (
      getMcpOAuthReconnectionBannerStatusSync({
        oauthDataFilePath: getStartupMcpOAuthDataFilePath(),
        mcpConfigFilePaths: getStartupMcpConfigFilePaths(),
      }).shouldShow && !getSettingsService().getReauthBannerShownTui()
    );
  } catch (error) {
    logWarn('[App] Failed to resolve initial MCP OAuth reconnection banner', {
      cause: error,
    });
    return false;
  }
}

/**
 * The notice for a login that just completed in this process, when it was
 * saved to disk because the macOS Keychain was unusable. Other platforms fall
 * back silently.
 */
function getLoginSavedToDiskNotice(): string | null {
  return process.platform === 'darwin' &&
    getSecureStorageFailure(getRuntimeAuthConfig())
    ? loginSavedToDiskMessage()
    : null;
}

function extractTextFromLLMMessage(message: FactoryDroidMessage): string {
  const { content } = message;

  if (typeof content === 'string') {
    return content;
  }

  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (block.type === 'text' && typeof block.text === 'string') {
          return block.text;
        }
        return '';
      })
      .filter((text) => text && text.trim().length > 0)
      .join('\n');
  }

  return '';
}

function createRewindPreview(text: string): string {
  const withoutReminders = stripUserMessageSystemBlocks(text);
  const normalized = withoutReminders.replace(/\s+/g, ' ').trim();

  if (!normalized) {
    return '';
  }
  if (normalized.length <= REWIND_PREVIEW_LENGTH) {
    return normalized;
  }
  return `${normalized.slice(0, REWIND_PREVIEW_LENGTH - 1)}…`;
}

function formatCompactModelLabel(
  modelId: string,
  reasoningEffort?: ReasoningEffort | null
): string {
  const { config, displayName } = getTuiModelDisplayInfo(modelId);
  const supportedEfforts = config.supportedReasoningEfforts || [];

  let formattedReasoning = '';
  if (
    reasoningEffort &&
    reasoningEffort !== ReasoningEffort.None &&
    supportedEfforts.includes(reasoningEffort)
  ) {
    const reasoningDisplay = getReasoningEffortDisplayName(reasoningEffort);
    if (
      reasoningDisplay !== 'Reasoning disabled' &&
      reasoningDisplay !== 'Dynamic'
    ) {
      formattedReasoning = ` (${reasoningDisplay})`;
    }
  }

  return `${displayName}${formattedReasoning}`;
}

function areSessionListsEquivalent(
  current: SessionMetadata[],
  next: SessionMetadata[]
): boolean {
  if (current.length !== next.length) {
    return false;
  }

  return current.every((session, index) => {
    const nextSession = next[index];
    if (!nextSession) {
      return false;
    }

    return (
      session.id === nextSession.id &&
      session.title === nextSession.title &&
      session.owner === nextSession.owner &&
      session.messageCount === nextSession.messageCount &&
      session.modifiedTime.getTime() === nextSession.modifiedTime.getTime() &&
      session.createdTime.getTime() === nextSession.createdTime.getTime() &&
      session.isFavorite === nextSession.isFavorite &&
      session.archivedAt === nextSession.archivedAt &&
      session.cwd === nextSession.cwd &&
      session.isCurrentProject === nextSession.isCurrentProject &&
      session.isExec === nextSession.isExec &&
      session.decompSessionType === nextSession.decompSessionType &&
      session.decompMissionId === nextSession.decompMissionId
    );
  });
}

/** What opening a session from the picker or `/sessions <id>` reads. */
type SelectableSession = Pick<
  SessionMetadata,
  'id' | 'decompSessionType' | 'archivedAt'
>;

interface StickyProposalPermissionState {
  sessionId: string | null | undefined;
  toolIds: Set<string>;
  toolInputsById: Map<string, Record<string, unknown>>;
}

function shouldKeepPermissionToolStaticAfterResolution(
  confirmationType: ToolConfirmationType
): boolean {
  return (
    confirmationType === ToolConfirmationType.ExitSpecMode ||
    confirmationType === ToolConfirmationType.ProposeMission
  );
}

function hasStaticPermissionToolInput(
  tool: BatchToolConfirmationDetails['tools'][number]
): boolean {
  return (
    tool.confirmationType !== ToolConfirmationType.ExitSpecMode ||
    isExitSpecModeProposalInput('ExitSpecMode', tool.toolInput)
  );
}

function resetStickyProposalPermissionState(
  state: StickyProposalPermissionState,
  sessionId: string | null | undefined
): void {
  state.sessionId = sessionId;
  state.toolIds = new Set();
  state.toolInputsById = new Map();
}

function updateStickyProposalPermissionState(
  state: StickyProposalPermissionState,
  sessionId: string | null | undefined,
  pendingConfirmation: BatchToolConfirmationDetails | null
): void {
  if (state.sessionId !== sessionId) {
    resetStickyProposalPermissionState(state, sessionId);
  }

  if (!pendingConfirmation) {
    return;
  }

  for (const tool of pendingConfirmation.tools) {
    if (!shouldKeepPermissionToolStaticAfterResolution(tool.confirmationType)) {
      continue;
    }
    if (!hasStaticPermissionToolInput(tool)) {
      continue;
    }

    state.toolIds.add(tool.toolUseId);
    state.toolInputsById.set(
      tool.toolUseId,
      getPermissionToolInputForDisplay(tool)
    );
  }
}

interface AppContentProps {
  /** Submitted through the composer's own path once the session is idle. */
  initialPrompt?: string;
  initialDraft?: string;
  initialCursorPosition?: number;
  initialPlaceholder?: string;
  /** The tip row the startup shell painted; the first commit repeats it. */
  initialTerminalNudgeText?: string;
  terminalNudgeTextReady?: Promise<string | undefined>;
  /**
   * The startup shell still owns the visible terminal at this mount, and
   * Ink's Header sits in a one-shot <Static> ledger that was emitted into a
   * hidden frame. Remount the ledger so the first published frame carries it.
   */
  replayInitialFrame?: boolean;
  resume?: StartupResume;
  originalCwd?: string;
  daemonStartupFailed?: boolean;
  incrementalRenderingEnabled: boolean;
  showSessionPickerOnStartup?: boolean;
  onStartupSessionResolved?: () => void;
  /** This mount took the startup input; App withholds it from later mounts. */
  onStartupInputConsumed: () => void;
  onLoggedOut: () => void | Promise<void>;
  /** Shown once on mount, for the startup login that preceded it. */
  loginNotice?: string | null;
}

/**
 * Returns whether a submitted chat draft has text or attachments.
 * Use before app-level submit routing so attachment-only drafts are not
 * dropped after `ChatInput` has already handed them off.
 */
export function hasSubmittedPromptContent({
  text,
  images,
  files,
}: {
  text: string;
  images?: ImageAttachment[];
  files?: ChatSubmitOptions['files'];
}): boolean {
  return (
    text.trim().length > 0 ||
    (images?.length ?? 0) > 0 ||
    (files?.length ?? 0) > 0
  );
}

/**
 * Joins slash-command readiness before reading the live agent state used for
 * busy-policy classification.
 */
export async function getAgentRunningAfterSlashReadiness(
  commandText: string,
  isAgentRunning: () => boolean
): Promise<boolean> {
  await ensureSlashCommandExecutionReady(commandText);
  return isAgentRunning();
}

function ProgramStatusReporter({ sessionId }: { sessionId: string | null }) {
  useProgramStatusReporting(sessionId);
  return null;
}

function getCommandRemoteDroid(
  remote:
    | {
        sessionId: string;
        machineId: string;
        machine: string;
        computerName: string;
        templateName?: string;
        cwd?: string;
        machineKind?: MachineKind;
      }
    | undefined,
  refreshSkills: (sessionId: string) => void
): CommandContext['remoteDroid'] {
  if (!remote) return undefined;
  const {
    sessionId,
    machineId,
    machine,
    computerName,
    templateName,
    cwd,
    machineKind,
  } = remote;
  return {
    sessionId,
    machineId,
    machine,
    computerName,
    templateName,
    cwd,
    machineKind,
    changeWorkingDirectory: async (workingDirectory) => {
      const resolved = await getTuiDaemonAdapter().changeWorkingDirectory(
        sessionId,
        workingDirectory
      );
      // The droid's project skills follow its folder.
      refreshSkills(sessionId);
      return resolved;
    },
  };
}

function AppContent({
  initialPrompt: startupPrompt,
  initialDraft,
  initialCursorPosition,
  initialPlaceholder,
  initialTerminalNudgeText,
  terminalNudgeTextReady,
  replayInitialFrame = false,
  resume: startupResume,
  originalCwd,
  daemonStartupFailed,
  incrementalRenderingEnabled,
  showSessionPickerOnStartup: startupSessionPicker,
  onStartupSessionResolved,
  onStartupInputConsumed,
  onLoggedOut,
  loginNotice,
}: AppContentProps) {
  // App withdraws the startup input once this mount reports taking it, so the
  // values this instance acts on are the ones it mounted with (the draft and
  // cursor are captured by their refs below). The report runs after the
  // composer's own mount effect, which still sees `initialDraft`.
  const [initialPrompt] = useState(startupPrompt);
  const [resume] = useState(startupResume);
  const [showSessionPickerOnStartup] = useState(startupSessionPicker);
  useMountEffect(() => {
    onStartupInputConsumed();
  });
  const resumeSessionId =
    resume?.kind === 'local' ? resume.sessionId : undefined;
  // Get Ink's exit function for graceful unmount
  const { exit: appExit, waitUntilRenderFlush } = useApp();
  const { stdin, setRawMode } = useStdin();
  // Persistent timer state -- survives footer unmount/remount
  // (e.g. Ctrl+O transcript toggle) without writing to SessionService.
  const timerStateRef = useRef<TimerPersistentState>({
    activeStart: null,
    sessionId: null,
    accumulatedTimeMs: null,
  });

  // TUI suspension state - hides TUI when external editor is open
  const [isTUISuspended, setIsTUISuspended] = useState(false);

  // Banner content fetched from S3
  const [bannerContent, setBannerContent] = useState<BannerContent>({
    header: null,
    footer: null,
  });
  const [showMcpOAuthReconnectionBanner, setShowMcpOAuthReconnectionBanner] =
    useState(shouldShowStartupMcpOAuthReconnectionBanner);
  useEffect(() => {
    void fetchBanners().then(setBannerContent);
  }, []);
  useEffect(() => {
    let isMounted = true;
    const bannerShownThisLaunch = showMcpOAuthReconnectionBanner;
    if (
      bannerShownThisLaunch &&
      !getSettingsService().getReauthBannerShownTui()
    ) {
      getSettingsService().setReauthBannerShownTui(true);
    }
    void getMcpOAuthReconnectionBannerStatus({
      oauthDataFilePath: getStartupMcpOAuthDataFilePath(),
      mcpConfigFilePaths: getStartupMcpConfigFilePaths(),
    })
      .then((status) => {
        if (!isMounted) {
          return;
        }
        const shouldShow =
          status.shouldShow &&
          (bannerShownThisLaunch ||
            !getSettingsService().getReauthBannerShownTui());
        setShowMcpOAuthReconnectionBanner(shouldShow);
        if (shouldShow) {
          getSettingsService().setReauthBannerShownTui(true);
        }
      })
      .catch((error) => {
        logWarn('[App] Failed to resolve MCP OAuth reconnection banner', {
          cause: error,
        });
      });
    return () => {
      isMounted = false;
    };
  }, []);

  // Static refresh key for re-rendering messages
  const [staticKey, setStaticKey] = useState(0);
  const [, setSessionBindingTick] = useState(0);

  // Transcript static key (used when showing detailed transcript view)
  const [transcriptStaticKey, setTranscriptStaticKey] = useState(0);
  // Bumped to force the approval/plan detail screens to repaint after a
  // resize clear.
  const [detailsRepaintKey, setDetailsRepaintKey] = useState(0);
  // Bumped to re-render the Droids view in place after a resize clear; a
  // key would remount it and drop the selection and composer draft.
  const [, setSurfaceRepaintTick] = useState(0);

  // Core conversation state management
  // Handles message history, tool calls, and conversation lifecycle

  // Reflect session title updates from the daemon in the terminal tab title.
  useTerminalTabTitle();

  // PR and Sandbox status for footer indicator visibility
  const prState = usePrIndicator();
  const sandboxEnabled = getSandboxService().isEnabled();
  const {
    display: updateNoticeDisplay,
    dismissAfterDraftEdit: dismissUpdateNoticeAfterDraftEdit,
  } = useUpdateNoticeDisplay();

  // IDE integration state (VS Code, Cursor, etc.)
  // Provides context about selected files and text for enhanced assistance
  const {
    state: ideState,
    getSelectedLineCount,
    hasSelection,
    ideClient,
    refreshClientFromManager,
    setConnectionStatus,
  } = useIdeContext();

  const [commandMenuVisible, setCommandMenuVisible] = useState(false);

  // Session settings are read after activeSessionId is available (below).
  // Declared here for scope visibility; assigned after useAgentSession().

  // Bash mode functionality for executing shell commands
  const { bashMode, toggleBashMode, executeBashCommand, cancelBashCommand } =
    useBashMode();

  const AUTONOMY_INDICATOR_COLOR = getAutonomyIndicatorColor();

  // UI overlay states - these control which modal/selector is currently shown
  // Session selection for switching between conversation histories
  const [sessionSelectorData, setSessionSelectorData] = useState<
    SessionMetadata[] | null
  >(null);
  const [sessionListMode, setSessionListMode] = useState<
    'browse' | 'rename' | 'archive-confirm'
  >('browse');
  // Current-tab, search-independent session count reported up from SessionList
  // so the host content-sizes the /sessions pane. Undefined until the open pane
  // reports it; reset on close so a reopen re-reports before sizing.
  const [sessionRowCount, setSessionRowCount] = useState<number | undefined>(
    undefined
  );
  const [isRewindProcessing, setIsRewindProcessing] = useState(false);
  // True while /new or /clear tear down and recreate the session; drives the
  // "Starting new session..." status banner so the wait never looks stuck.
  const [isStartingNewSession, setIsStartingNewSession] = useState(false);
  const [fileRestoreData, setFileRestoreData] = useState<{
    snapshotInfo: {
      availableFiles: Array<{
        filePath: string;
        contentHash: string;
        size: number;
      }>;
      createdFiles: Array<{ filePath: string }>;
      evictedFiles: Array<{ filePath: string; reason: string }>;
    };
    pendingRewind: RewindOption;
    showFileSelection: boolean; // true = show file picker, false = show choice menu
  } | null>(null);

  // Settings management overlay
  const [settingsSelectorData, setSettingsSelectorData] =
    useState<Settings | null>(null);
  const [remoteSettingsTarget, setRemoteSettingsTarget] =
    useState<RemoteSettingsTarget | null>(null);
  const [settingsInitialRow, setSettingsInitialRow] =
    useState<SettingsListInitialRow | null>(null);
  // Status for the settings-file editor flow. Held here (not in SettingsList)
  // because a synchronous editor suspends and unmounts SettingsList, so the
  // post-editor result must survive on the parent that owns the overlay.
  const [settingsEditorStatus, setSettingsEditorStatus] =
    useState<SettingsEditorStatus | null>(null);
  // Current-tab, search-independent selectable-item count reported up from
  // SettingsList so the host content-sizes the /settings pane (reflows on tab
  // switch, never on a search keystroke). Reset on close.
  const [settingsRowCount, setSettingsRowCount] = useState<number | undefined>(
    undefined
  );
  const resetSettingsPane = useCallback(() => {
    setSettingsSelectorData(null);
    setRemoteSettingsTarget(null);
    setSettingsInitialRow(null);
    setSettingsEditorStatus(null);
  }, []);
  const handleEditSettingsFile = useCallback(async () => {
    setSettingsEditorStatus(null);
    const outcome = await openSettingsFileForEditing();
    if (outcome.kind === 'error') {
      setSettingsEditorStatus({
        type: 'error',
        text: getI18n().t('common:settings.editorOpenFailed', {
          path: outcome.path,
        }),
        detail: outcome.detail,
      });
    } else if (outcome.kind === 'opened-async') {
      setSettingsEditorStatus({
        type: 'info',
        text: getI18n().t('common:settings.editorOpenedAsync', {
          path: outcome.path,
        }),
      });
    } else {
      // Reloaded from disk: refresh the overlay's settings so the remounted
      // SettingsList reflects on-disk edits, then surface the reload status.
      setSettingsSelectorData(getSettingsService().getSettings());
      setSettingsEditorStatus({
        type: 'info',
        text: getI18n().t('common:settings.editorReloaded'),
      });
    }
  }, []);

  // /copy selector snapshot (captured when the user runs /copy so the async
  // copy handler reads a stable turns+sessionId snapshot; the picker itself is
  // a bottom pane, so this lives in a ref rather than render state).
  const copySelectorContextRef = useRef<{
    turns: ConversationTurn[];
    sessionId: string | null;
  } | null>(null);

  // Mid-session folder trust prompt (e.g. /cwd into an untrusted folder).
  // When set, the trust prompt renders as a full-screen takeover; resolving
  // or cancelling settles the pending requestFolderTrust() promise via the
  // stored resolver.
  const [cwdTrustPrompt, setCwdTrustPrompt] = useState<{
    targetPath: string;
    resolve: (trusted: boolean) => void;
  } | null>(null);

  // Background process manager overlay
  const [showBgProcessManager, setShowBgProcessManager] = useState(false);
  const [composerFocus, setComposerFocus] = useState(
    ComposerFocusTarget.Composer
  );
  const [hasBackgroundTasks, setHasBackgroundTasks] = useState(false);
  // Backing flag for the /mcp manager pane. Mirrored onto PaneKind.Mcp (below)
  // so the pane is a first-class managed surface: a reserved-surface preemption
  // (e.g. an MCP-init permission prompt landing after the pane opens) reverse-
  // syncs this flag via handlePaneClose instead of permanently evicting a pane
  // that had no backing state to reopen it.
  const [showMcpManager, setShowMcpManager] = useState(false);

  const missionControlRef = useRef<MissionControlOverlayRef>(null);

  // Ink-safe stdout writer. We use this for alternate-screen transitions so Ink stays
  // in sync with the terminal when the screen buffer changes.
  const { stdout, write: writeToStdout, invalidateOutput } = useStdout();
  const explicitClearTerminalSeq = useMemo(
    () => getExplicitClearTerminalSequence(),
    []
  );
  // A layout effect so the remount is batched into the same re-render as the
  // parent's claim, which runs after this and invalidates Ink's diff state:
  // the bridge publishes that one commit as a full frame, header included.
  useLayoutEffect(() => {
    if (!replayInitialFrame) return;
    setStaticKey((previous) => previous + 1);
  }, [replayInitialFrame]);
  const {
    approvalDetailsRequestKey,
    currentScreen,
    isChatScreen: showChatScreen,
    isApprovalDetailsScreen: showApprovalDetails,
    isPlanDetailsScreen: showPlanDetails,
    isMissionControlScreen: showMissionControl,
    isTranscriptScreen: showDetailedTranscript,
    missionControlScreenRef: showMissionControlRef,
    pendingMissionControlExit,
    openTranscript,
    closeTranscript,
    openApprovalDetails,
    closeApprovalDetails,
    openPlanDetails,
    closePlanDetails,
    openMissionControl,
    closeMissionControl,
    restoreMissionControlScreen,
    isDroidsViewScreen: showDroidsView,
    isListScreen: showListScreen,
    openListScreen,
    closeListScreen,
  } = useCliScreenController({
    stdout,
    writeToStdout,
  });
  // Sized from the live height at write time so the erase covers exactly the
  // current viewport after any resize.
  const clearInkTerminal = useCallback(() => {
    clearInkOutput({
      clearTerminalSequence: getClearTerminalSequence(getTerminalRows(stdout)),
      writeToStdout,
      invalidateOutput,
    });
  }, [stdout, invalidateOutput, writeToStdout]);
  const explicitlyClearInkTerminal = useCallback(() => {
    clearInkOutput({
      clearTerminalSequence: explicitClearTerminalSeq,
      writeToStdout,
      invalidateOutput,
    });
  }, [explicitClearTerminalSeq, invalidateOutput, writeToStdout]);
  // Full replacement surfaces start a new terminal epoch: the incoming
  // surface re-emits its own Static output (a detailed transcript can run to
  // many viewports), so the chat transcript it replaces must leave the
  // terminal entirely, scrollback included, or the terminal ends up holding
  // both. Dropping Ink's accumulated Static bookkeeping keeps tall-frame
  // redraws from replaying the previous surface's output on top of the new
  // one. Viewport-only paints that leave Static rows in place use
  // `clearInkTerminal` instead.
  const clearInkTerminalForSurfaceHandoff = useCallback(() => {
    clearInkOutput({
      clearTerminalSequence: explicitClearTerminalSeq,
      writeToStdout,
      invalidateOutput,
      resetStaticOutput: true,
    });
  }, [explicitClearTerminalSeq, invalidateOutput, writeToStdout]);
  const handleInteractivePromptPending = useCallback(() => {
    if (showMissionControlRef.current) {
      closeMissionControl();
    }
  }, [closeMissionControl, showMissionControlRef]);
  const setShowDetailedTranscript = useCallback(
    (show: boolean) => {
      if (show) {
        openTranscript();
        return;
      }
      closeTranscript();
    },
    [closeTranscript, openTranscript]
  );

  // Missions menu overlay (for /missions command)
  const [missionsMenuData, setMissionsMenuData] = useState<{
    missions: MissionMetadata[];
    missionsV2: MissionV2SessionMetadata[];
    missionsV2Availability: MissionV2EntryAvailability;
    missionsV2Placed?: Promise<readonly MissionV2SessionMetadata[]>;
    /** The Missions 2.0 sessions the last listing had. */
    listedMissionV2Ids: ReadonlySet<string>;
    currentMissionId: string | null;
    currentMissionV2Id: string | null;
    remote?: RemoteMissionsMachine;
    requestId: symbol;
    newMissionV2Draft?: NewMissionV2Draft;
    /** The list's rename prompt is open; the pane grows to fit it. */
    renaming?: boolean;
  } | null>(null);
  // Read by New Mission's start, which outlives the render that began it.
  const missionsMenuDataRef = useRef(missionsMenuData);
  missionsMenuDataRef.current = missionsMenuData;
  // The /missions open whose New Mission machines and templates have loaded.
  const missionTargetsLoadedForRef = useRef<symbol>(undefined);
  const [missionsPickedVersion, setMissionsPickedVersion] =
    useState<MissionVersion>();
  const [isMissionResumeInProgress, setIsMissionResumeInProgress] =
    useState(false);
  /**
   * Counts Missions 2.0 picks. Only the newest closes the picker, since an
   * older one settling first would take away the pick still switching.
   */
  const latestMissionV2PickRef = useRef(0);
  const [missionV2Opening, setMissionV2Opening] = useState<MissionV2Opening>();
  /** Closes the Missions picker unless another `/missions` replaced it. */
  const closeMissionsPicker = useCallback((requestId: symbol | undefined) => {
    setMissionsMenuData((current) =>
      current?.requestId === requestId ? null : current
    );
  }, []);

  // Model selection overlay
  const [showInlineModelPicker, setShowInlineModelPicker] = useState(false);
  const missionModelTabRef = useRef<'orchestrator' | 'worker' | 'validator'>(
    'orchestrator'
  );
  const [_showSpecModeOption, setShowSpecModeOption] = useState(false);
  // Spec mode model configurator overlay
  const [showSpecModeConfigurator, setShowSpecModeConfigurator] =
    useState(false);
  const specModeConfiguratorRef = useRef<SpecModeModelConfiguratorRef>(null);
  const compactionAbortRef = useRef<AbortController | null>(null);

  // Conversation compaction state - for summarizing long conversations
  const [showCompactConfirm, setShowCompactConfirm] = useState(false);
  const [isCompactProcessing, setIsCompactProcessing] = useState(false);
  // `handlePaneClose` runs via `handlePaneCloseRef`, so it reads the latest
  // processing flag through this ref: the Compress pane also closes when a
  // confirmed /compress flips into processing, and that close must NOT reset the
  // compaction state (otherwise the in-flight status stops rendering).
  const isCompactProcessingRef = useRef(isCompactProcessing);
  isCompactProcessingRef.current = isCompactProcessing;
  const manualCompactionQueueSessionIdRef = useRef<string | null>(null);
  const [compressionInstructions, setCompressionInstructions] = useState<
    string | undefined
  >(undefined);
  const [compressionMode, setCompressionMode] = useState<
    'compress' | 'handoff'
  >('compress');

  // Ctrl+O expands only the currently loaded transcript. Durable history is
  // paged separately so opening detailed view never scans the whole session.
  const [detailedTranscriptMessages, setDetailedTranscriptMessages] = useState<
    Array<HistoryMessage | UiToolExecution>
  >([]);

  // Helper to reset compression state
  const resetCompressionState = useCallback(() => {
    setShowCompactConfirm(false);
    setCompressionInstructions(undefined);
    setCompressionMode('compress');
  }, []);

  const clearManualCompactionProcessingState = useCallback(() => {
    manualCompactionQueueSessionIdRef.current = null;
    setIsCompactProcessing(false);
  }, []);

  // Login selector state
  // IDE extension prompt state
  const [ideExtensionPromptState, setIdeExtensionPromptState] = useState<{
    show: boolean;
    isUpdate: boolean;
  }>({ show: false, isUpdate: false });

  // IDE instance selector state
  const [ideInstanceSelectorState, setIdeInstanceSelectorState] = useState<{
    show: boolean;
    initialConnectedInstance?: { ideName: string; workspace: string };
    onDisconnect?: () => Promise<void>;
  }>({ show: false });

  // Mission onboarding modal state
  const [showMissionOnboarding, setShowMissionOnboarding] = useState(false);
  // True when the onboarding modal is gating a NEW mission entry (vs. the
  // first-time onboarding shown for a resumed orchestrator session). Drives
  // whether confirming the modal should actually convert the session.
  const [pendingMissionEntry, setPendingMissionEntry] = useState(false);
  const [missionGateEvaluating, setMissionGateEvaluating] = useState(false);
  const [missionGate, setMissionGate] =
    useState<MissionReadinessGateResult | null>(null);

  // Droids menu state (moved to hook)
  const droidsMenu = useDroidsMenu();
  // Skills menu state
  const skillsMenu = useSkillsMenu();
  // Plugin menu state (unified UI for plugins and marketplaces)
  const pluginMenu = usePluginMenu();
  // Hooks manager state
  const hooksManager = useHooksManager();
  // Review flow state
  const reviewManager = useReviewManager();
  const droidsViewEnabled = isDroidsViewEnabled();
  const droidsView = useDroidsView();
  const droidsViewRef = useRef(droidsView);
  droidsViewRef.current = droidsView;
  // Pending AskUser requests (for parallel tool execution). With the Droids
  // view, background droids keep their questions until they are opened.
  const pendingAskUser = usePendingAskUser(
    droidsViewEnabled
      ? (getSessionService().getCurrentSessionId() ?? undefined)
      : undefined
  );
  const [askUserFormState, setAskUserFormState] = useState(
    createAskUserFormState
  );
  const optionsPickerForm = useOptionsPickerFormState(
    pendingAskUser && 'picker' in pendingAskUser ? pendingAskUser : null
  );

  // Reset AskUser state when the pending request changes
  const prevAskUserToolCallIdRef = useRef<string | null>(null);
  useEffect(() => {
    const currentId = pendingAskUser?.toolCallId ?? null;
    if (currentId !== prevAskUserToolCallIdRef.current) {
      prevAskUserToolCallIdRef.current = currentId;
      if (currentId !== null) {
        setAskUserFormState(createAskUserFormState());
      }
    }
  }, [pendingAskUser?.toolCallId]);

  // Chat input API ref (for interrupt behavior)
  const chatInputApiRef = useRef<ChatInputApi | null>(null);
  const chatDraftRef = useRef(initialDraft ?? '');
  const [isChatDraftTextEmpty, setIsChatDraftTextEmpty] = useState(
    chatDraftRef.current === ''
  );
  const chatCursorPositionRef = useRef(
    initialCursorPosition ?? chatDraftRef.current.length
  );
  const [chatDraftAttachments, setChatDraftAttachmentsState] =
    useState<ChatDraftAttachments>(() => createEmptyChatDraftAttachments());
  const chatDraftAttachmentsRef =
    useRef<ChatDraftAttachments>(chatDraftAttachments);
  // Single owner of the composer's pasted blocks; ChatInput reads and writes
  // it directly so collapsed paste labels still expand after a remount.
  const chatDraftPastedBlocksRef = useRef<Map<string, string>>(new Map());
  const [queuedReviewActive, setQueuedReviewActive] = useState(false);
  const [selectedQueuedMessageIndex, setSelectedQueuedMessageIndex] =
    useState(0);
  const queuedReviewResolvingRef = useRef(false);
  const restoredQueuedHeadTextRef = useRef<string | null>(null);

  const setChatInputValue = useCallback(
    (value: string, options?: { updateInput?: boolean }) => {
      chatDraftRef.current = value;
      setIsChatDraftTextEmpty(value === '');
      if (options?.updateInput === false) {
        return;
      }
      chatInputApiRef.current?.setInput?.(value);
    },
    []
  );

  // Callers must pass normalized attachments (buildChatDraftAttachments or
  // createEmptyChatDraftAttachments); this wrapper only keeps the ref in sync.
  const setChatDraftAttachments = useCallback(
    (value: SetStateAction<ChatDraftAttachments>) => {
      setChatDraftAttachmentsState((prev) => {
        const next = typeof value === 'function' ? value(prev) : value;
        if (next === prev) {
          return prev;
        }
        chatDraftAttachmentsRef.current = next;
        return next;
      });
    },
    []
  );

  const setChatInputTextFromDaemon = useCallback(
    (
      value: string,
      options?: {
        fromQueuedDiscard?: boolean;
        requestId?: string;
        sessionId?: string;
      }
    ) => {
      if (options?.fromQueuedDiscard) {
        let textToRestore = value;
        let attachmentsToRestore = createEmptyChatDraftAttachments();
        if (options.requestId && options.sessionId) {
          const manager = getTuiDaemonAdapter()
            .getSessionStateManager()
            .getSessionManager(options.sessionId);
          const queuedMessage = manager?.getQueuedMessage(options.requestId);
          if (queuedMessage) {
            const { text, images, files } = extractQueuedPromptContent(
              queuedMessage.content
            );
            if ((files?.length ?? 0) > 0) {
              restoredQueuedHeadTextRef.current = null;
              setQueuedReviewActive(true);
              return;
            }
            textToRestore = text;
            attachmentsToRestore = buildChatDraftAttachments({
              images: images ?? [],
              files: [],
            });
            manager?.clearQueuedMessage(options.requestId);
          }
        }

        const restoredText = textToRestore.trim();
        restoredQueuedHeadTextRef.current = restoredText || null;
        setChatInputValue(textToRestore);
        setChatDraftAttachments(attachmentsToRestore);
        return;
      }
      setChatInputValue(value);
    },
    [setChatDraftAttachments, setChatInputValue]
  );

  const initialPromptSubmittedRef = useRef(false);

  // Use unified agent session hook for session state management
  const {
    sessionId: activeSessionId,
    settings: _sessionSettings,
    workingState: _workingState,
    setWorkingState: _setWorkingState,
    switchModel,
    switchSpecModeModel,
    loadSession: loadSessionViaController,
    reloadRemoteSession,
    createSession: createSessionViaController,
  } = useAgentSession();

  // ── SSM-backed state hooks ──
  // Read messages, working state, and settings directly from the daemon's
  // SessionStateManager via useSyncExternalStore.
  //
  // effectiveSessionId falls back to the SessionService's pre-created
  // session ID so that ephemeral system messages (e.g. /rewind on an
  // empty session) can be rendered before the daemon session is created.
  const effectiveSessionId =
    activeSessionId ?? getSessionService().getCurrentSessionId();
  // A droid or mission participant on another machine: the footer names its
  // machine and folder, and bash mode and commands that act on this machine
  // stay off.
  const remoteDroidMachineId = effectiveSessionId
    ? getTuiDaemonAdapter().getRemoteDroidMachineId(effectiveSessionId)
    : undefined;
  const [remoteSkills, setRemoteSkills] = useState<{
    sessionId: string;
    commands: SlashCommandPresentation[];
  }>();
  const refreshRemoteSkills = useCallback((sessionId: string) => {
    void getTuiDaemonAdapter()
      // The slash menu needs names and descriptions, not each SKILL.md body.
      .listSkills(sessionId, { includeContent: false })
      .then(({ skills }) =>
        setRemoteSkills({
          sessionId,
          commands: getRemoteSkillCommands(skills, (name) => {
            const command = commandRegistry.getCommand(name);
            return (
              command !== undefined &&
              command.source !== SlashCommandSource.Skill
            );
          }),
        })
      )
      .catch((error: unknown) => {
        logWarn('[DroidsView] Could not list remote skills', {
          sessionId,
          cause: error,
        });
      });
  }, []);
  const {
    interactionMode,
    autonomyLevel,
    model: mainModel,
    reasoningEffort: mainReasoningEffort,
    routedModel,
    routedReasoningEffort,
    specModeModel,
    specReasoningEffort,
    compactionThresholdCheckEnabled,
    missionSettings,
    tags: sessionTags,
  } = useSessionSettings(effectiveSessionId);
  const effectiveSessionTags =
    sessionTags ??
    (effectiveSessionId === getSessionService().getCurrentSessionId()
      ? getSessionService().getCurrentSessionTags()
      : undefined);
  const isMissionV2 = hasMissionV2SessionTag(effectiveSessionTags ?? undefined);
  const missionRosterModel = useMissionRoster(
    effectiveSessionId,
    effectiveSessionTags
  );
  // Any other session lists its Task subagents in the same roster.
  const sessionRosterModel = useSessionRoster(
    isMissionV2 ? null : effectiveSessionId
  );
  const rosterModel = missionRosterModel ?? sessionRosterModel;
  const remoteSessionId = remoteDroidMachineId ? effectiveSessionId : null;
  // The statusLine command runs in this process, so for a session on another
  // machine it would report this machine's folder, git state, and settings.
  const isRemoteSession = Boolean(
    effectiveSessionId &&
    getTuiDaemonAdapter().isRemoteSession(effectiveSessionId)
  );
  const showStatusLine = !isRemoteSession;
  const searchRemoteFiles = useMemo<ChatFileSearch | undefined>(
    () =>
      remoteSessionId
        ? (options) =>
            getTuiDaemonAdapter().searchFiles(remoteSessionId, options)
        : undefined,
    [remoteSessionId]
  );
  const remoteDroidRow =
    remoteDroidMachineId && effectiveSessionId
      ? droidsView.droids.find(
          (droid) => droid.sessionId === effectiveSessionId
        )
      : undefined;
  const remoteDroidMachine = useMachineEntry(remoteDroidMachineId);
  const remoteDroid =
    remoteDroidMachineId && effectiveSessionId
      ? {
          sessionId: effectiveSessionId,
          machineId: remoteDroidMachineId,
          machine: getDroidMachineName(
            remoteDroidMachineId,
            remoteDroidMachine,
            droidsView.templateNames
          ),
          computerName: getDroidComputerName(
            remoteDroidMachineId,
            remoteDroidMachine,
            droidsView.templateNames
          ),
          templateName: getDroidTemplateName(
            remoteDroidMachineId,
            remoteDroidMachine,
            droidsView.templateNames
          ),
          cwd:
            remoteDroidRow?.cwd ??
            getTuiDaemonAdapter().getDroidCwd(effectiveSessionId),
          machineKind: remoteDroidMachine?.kind,
          skills:
            remoteSkills?.sessionId === effectiveSessionId
              ? remoteSkills.commands
              : NO_REMOTE_SKILLS,
        }
      : undefined;
  const remoteDroidRef = useRef(remoteDroid);
  remoteDroidRef.current = remoteDroid;
  const remoteDroidMachineKind = remoteDroid?.machineKind;
  const remoteDroidBranch = useRemoteCheckoutBranch(
    remoteDroid?.machineId,
    remoteDroid?.cwd
  );
  const remoteDroidLocation =
    remoteDroid &&
    getRemoteDroidLocation({
      machine: remoteDroid.machine,
      cwd: remoteDroid.cwd,
    });
  const sessionMessages = useSessionMessages(effectiveSessionId);
  // Latest committed message count, mirrored to a ref so the drain callbacks can
  // snapshot it synchronously (without listing sessionMessages as a dep and
  // churning) to detect when a dispatched drain turn actually completes.
  const sessionMessageCountRef = useRef(sessionMessages.length);
  sessionMessageCountRef.current = sessionMessages.length;
  const workingState = useSessionDroidWorkingState(effectiveSessionId);
  const sessionStatus = mapWorkingState(workingState);
  const isAgentActive = sessionStatus !== AgentStatusState.Idle;
  const [renderedInputRegion, setRenderedInputRegion] =
    useState<RenderedInputRegion>({ rows: 1 });
  const llmRetryStatus = useSessionLlmRetryStatus(effectiveSessionId);

  // MCP (Model Context Protocol) server connection status for the footer.
  // Status is derived from daemon notifications — the daemon owns the
  // MCPService — and scoped to the active session so subagent sessions
  // loading their own MCP servers do not repaint the parent's indicator.
  const { status: mcpStatus, retry: _retryMcp } =
    useDaemonMcp(effectiveSessionId);
  const mcpVisible =
    mcpStatus !== McpStatus.NoServers && mcpStatus !== McpStatus.NotInitialized;

  // The agent loop runs in the worker process with DROID_DISABLE_SOUNDS, so
  // the TUI parent plays the completion sound off the daemon's per-session
  // turn-completed notification. Child/subagent sessions have their own
  // session ids, so their turns never reach this subscription.
  useEffect(() => {
    if (!effectiveSessionId) {
      return;
    }

    return getTuiDaemonAdapter().subscribeToSessionNotifications(
      effectiveSessionId,
      (notification) => {
        if (
          notification.type === SessionNotificationType.AGENT_TURN_COMPLETED &&
          notification.reason !== AgentTurnCompletionReason.Cancelled
        ) {
          playCompletionSoundIfRegistered();
        }
      }
    );
  }, [effectiveSessionId]);
  // A loop list shows only while its session is on screen on the machine it
  // was listed from, including after a failed refresh for another session.
  const [cronList, setCronList] = useState<{
    machineId: string;
    sessionId: string | null;
    crons: CronRecord[];
  }>({ machineId: LOCAL_MACHINE_ID, sessionId: null, crons: [] });
  const loopMachineId = remoteDroidMachineId ?? LOCAL_MACHINE_ID;
  const loopSessionId = effectiveSessionId ?? null;
  const cronHistory = useMemo(
    () =>
      cronList.machineId === loopMachineId &&
      cronList.sessionId === loopSessionId
        ? cronList.crons
        : [],
    [cronList, loopMachineId, loopSessionId]
  );
  const scheduledTasks = useMemo(
    () => cronHistory.filter(isUserVisibleCron),
    [cronHistory]
  );
  // The listed automations and the remote droid's machine they live on; unset
  // for this machine's.
  const [automationsList, setAutomationsList] = useState<{
    machine?: { id: string; name: string };
    entries: AutomationEntry[];
  }>({ entries: [] });
  const [automationsLoading, setAutomationsLoading] = useState(false);
  const automationsRequestRef = useRef(0);
  const refreshAutomations = useCallback(() => {
    // A remote droid's automations live on its machine's daemon.
    const remote = remoteDroidRef.current;
    const machine = remote
      ? { id: remote.machineId, name: remote.machine }
      : undefined;
    const requestId = ++automationsRequestRef.current;
    setAutomationsList((previous) =>
      previous.machine?.id === machine?.id ? previous : { machine, entries: [] }
    );
    setAutomationsLoading(true);
    void listLocalAutomations(machine?.id)
      .then((entries) => {
        if (automationsRequestRef.current === requestId) {
          setAutomationsList({ machine, entries });
        }
      })
      .catch((error) => {
        logWarn('[App] Failed to refresh local automations', { cause: error });
      })
      .finally(() => {
        if (automationsRequestRef.current === requestId) {
          setAutomationsLoading(false);
        }
      });
  }, []);
  const automationsMachine = automationsList.machine;
  const loopTargetRef = useRef({
    machineId: loopMachineId,
    sessionId: loopSessionId,
  });
  loopTargetRef.current = {
    machineId: loopMachineId,
    sessionId: loopSessionId,
  };
  const cronsRequestRef = useRef(0);
  const refreshScheduledTasks = useCallback(() => {
    const remote = remoteDroidRef.current;
    const { machineId, sessionId } = loopTargetRef.current;
    const requestId = ++cronsRequestRef.current;
    if (
      !sessionId ||
      (remote &&
        isHiddenOnRemoteDroid(SlashCommandName.Loop, remote.machineKind))
    ) {
      setCronList((previous) =>
        previous.machineId === machineId &&
        previous.sessionId === sessionId &&
        previous.crons.length === 0
          ? previous
          : { machineId, sessionId, crons: [] }
      );
      return;
    }
    void listSessionCrons(sessionId)
      .then((crons) => {
        if (cronsRequestRef.current === requestId) {
          setCronList({ machineId, sessionId, crons });
        }
      })
      .catch((error) => {
        logWarn('[App] Failed to refresh crons', { cause: error });
      });
  }, []);
  // Rerun when the session or its machine changes, and once the inventory
  // resolves the machine's kind: a BYOM droid opened before then lists its
  // loops only after this.
  useEffect(() => {
    refreshScheduledTasks();
  }, [
    loopSessionId,
    loopMachineId,
    remoteDroidMachineKind,
    refreshScheduledTasks,
  ]);
  const scheduledTaskLeaveWarningGateRef = useRef<
    ReturnType<typeof createScheduledTaskLeaveWarningGate> | undefined
  >(undefined);
  const getScheduledTaskLeaveWarning =
    scheduledTaskLeaveWarningGateRef.current ??
    (scheduledTaskLeaveWarningGateRef.current =
      createScheduledTaskLeaveWarningGate());
  // Counts loops that stop when this TUI leaves the session; a remote droid's
  // keep firing on its machine.
  const scheduledTaskCount = remoteSessionId ? 0 : scheduledTasks.length;
  const ssmQueuedMessages = useSessionQueuedMessages(effectiveSessionId);
  const sessionTodos = useSessionTodos(effectiveSessionId);
  const showRenderablePlanDetails = showPlanDetails && !!sessionTodos;
  const sessionTokenUsage = useSessionTokenUsage(effectiveSessionId);
  const isConversationEmpty = useSessionConversationEmpty(effectiveSessionId);

  // Populate the pending store with resolved defaults from SessionService
  // before useSessionSettings reads from it. This ensures the status bar
  // shows correct model/autonomy values on the very first render.
  usePendingStoreDefaults(effectiveSessionId);

  // ── /btw side-question support ──
  // A hidden, lazy-created fork of the main session that answers side
  // questions without polluting the main transcript. The manager is
  // per-main-session and torn down on session change / clear.
  const [btwManager, setBtwManager] = useState<BtwManager | null>(null);
  // Ref mirrors btwManager so the submit handler can be a stable reference
  // even when consumed by downstream useCallbacks (e.g. processAndRun) that
  // do not list it in their dependency arrays. Without this, processAndRun
  // captures the initial null manager and /btw silently no-ops.
  const btwManagerRef = useRef<BtwManager | null>(null);
  useEffect(() => {
    if (!effectiveSessionId) {
      setBtwManager(null);
      btwManagerRef.current = null;
      return;
    }
    const manager = getBtwManager(effectiveSessionId);
    setBtwManager(manager);
    btwManagerRef.current = manager;
    return () => {
      setBtwManager((prev) => (prev === manager ? null : prev));
      if (btwManagerRef.current === manager) {
        btwManagerRef.current = null;
      }
      void disposeBtwManager(effectiveSessionId);
    };
  }, [effectiveSessionId]);
  const { entries: btwEntries } = useBtwEntries(btwManager);
  const handleSubmitBtwQuestion = useCallback(
    async (question: string): Promise<void> => {
      const mgr = btwManagerRef.current;
      if (!mgr) return;
      await mgr.submit(question);
    },
    []
  );

  const missionV2Identity = missionRosterModel?.identity;
  const missionV2Kind = missionV2Identity?.kind;
  const missionV2Orchestrator =
    missionV2Identity?.kind === MissionV2SessionKind.Orchestrator
      ? missionV2Identity
      : undefined;
  const missionV2Machines = missionV2Orchestrator?.machines ?? [];
  const missionV2DefaultMachineLabel =
    missionV2Orchestrator?.defaultMachineLabel;
  const sessionLoadState = useSessionLoadState(
    getTuiDaemonAdapter().getSessionStateManager(),
    effectiveSessionId
  );
  const showMissionIntro = shouldShowMissionIntro(
    missionV2Kind,
    sessionLoadState,
    sessionMessages
  );
  const missionLeadTitle = missionRosterModel?.missionTitle;
  // The title comes from the session file, so it is read again only when the
  // lead's title changes, not on every render.
  const missionIntroTitle = useMemo(
    () =>
      showMissionIntro && missionLeadTitle !== undefined
        ? getSessionService().getSessionTitle(effectiveSessionId ?? undefined)
        : undefined,
    [showMissionIntro, missionLeadTitle, effectiveSessionId]
  );
  const composerFocusAway = composerFocus !== ComposerFocusTarget.Composer;
  const {
    autonomyLevel: defaultAutonomyLevel,
    model: defaultModel,
    specModeModel: defaultSpecModeModel,
  } = useDefaultSessionSettings();
  const sessionMissionSettings = getSessionService().getMissionSettings();
  const effectiveMissionSettings = resolveMissionSettingsSnapshot(
    getSettingsService().getMissionModelSettings(),
    sessionMissionSettings || missionSettings
      ? {
          ...(sessionMissionSettings ?? {}),
          ...(missionSettings ?? {}),
        }
      : undefined
  );

  const missionWorkerModel = effectiveMissionSettings.workerModel;
  const missionWorkerReasoningEffort =
    effectiveMissionSettings.workerReasoningEffort;
  const missionValidatorModel = effectiveMissionSettings.validationWorkerModel;
  const missionValidatorReasoningEffort =
    effectiveMissionSettings.validationWorkerReasoningEffort;
  const missionDefaults = useMissionDefaultModelSettings();
  const updateMissionSessionSettings = useCallback(
    async (updates: MissionModelSettings) => {
      if (!effectiveSessionId) {
        return;
      }

      await getTuiDaemonAdapter().updateSessionSettings({
        sessionId: effectiveSessionId,
        missionSettings: updates,
      });
    },
    [effectiveSessionId]
  );

  // While the `droid resume` startup picker or a session resumed on another
  // machine is unresolved, ephemeral system messages (e.g. startup tips)
  // must not run the no-session fallback below: its ensureCurrentSession()
  // would mint a session file and count a session for a launch whose intent
  // is to resume. They are buffered and flushed once the session resolves.
  const startupSessionUnresolvedRef = useRef(
    Boolean(showSessionPickerOnStartup) ||
      (resume !== undefined && resume.kind !== 'local')
  );
  const bufferedStartupMessagesRef = useRef<
    Array<{
      content: string;
      options?: UiMessageOptions & { sessionId?: string };
    }>
  >([]);

  // Add an ephemeral system message to the SSM so it appears in
  // sessionMessages at the correct chronological position. All messages
  // are rendered from sessionMessages alone (a single append-only array)
  // to avoid index shifting that breaks Ink's <Static>.
  const addEmphemeralSystemMessage = useCallback(
    (content: string, options?: UiMessageOptions & { sessionId?: string }) => {
      const adapter = getTuiDaemonAdapter();
      const ssm = adapter.getSessionStateManager();
      const appendMessage = (sessionId: string): string | undefined => {
        // Ensure a session manager exists — it may not yet if the daemon
        // session hasn't been initialised (e.g. /rewind before the first message).
        if (!ssm.getSessionManager(sessionId)) {
          ssm.markSessionLoading(sessionId, 'local');
          ssm.initializeSession(sessionId, []);
        }
        const mgr = ssm.getSessionManager(sessionId);
        if (mgr) {
          const id = `system-${generateUUID()}`;
          mgr.getStore().addMessage({
            role: ProtocolMessageRole.System,
            content: [{ type: MessageContentBlockType.Text, text: content }],
            id,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            ...(options?.parentId ? { parentId: options.parentId } : {}),
            visibility: options?.visibility ?? MessageVisibility.UserOnly,
            ...(options?.messageType
              ? { messageType: options.messageType }
              : {}),
          } as FactoryDroidMessage & {
            messageType?: MessageType;
          });
          return id;
        }
      };

      const sessionId =
        options?.sessionId ?? getSessionService().getCurrentSessionId();
      if (sessionId) {
        return appendMessage(sessionId);
      }

      if (startupSessionUnresolvedRef.current) {
        bufferedStartupMessagesRef.current.push({ content, options });
        return;
      }

      void getSessionService()
        .ensureCurrentSession()
        .then((createdSessionId) => {
          appendMessage(createdSessionId);
          setSessionBindingTick((tick) => tick + 1);
        })
        .catch((error) =>
          logException(
            error,
            '[App] Failed to create session for system message'
          )
        );
    },
    []
  );

  // Marks the startup session as resolved (a picker select, dismiss, no
  // sessions, or load failure; a remote resume shown or failing): reports to
  // App so deferred session pre-creation can proceed, and flushes any
  // buffered startup messages.
  const resolveStartupSession = useCallback(() => {
    if (!startupSessionUnresolvedRef.current) {
      return;
    }
    startupSessionUnresolvedRef.current = false;
    onStartupSessionResolved?.();
    const buffered = bufferedStartupMessagesRef.current;
    bufferedStartupMessagesRef.current = [];
    for (const { content, options } of buffered) {
      addEmphemeralSystemMessage(content, options);
    }
  }, [addEmphemeralSystemMessage, onStartupSessionResolved]);

  // Shared idle-only receipt for mutators blocked mid-run: both the busy
  // dispatch's RejectBusy path and the /limits Droid-Core guard surface the
  // same notice, so the message shape lives in one place.
  const emitIdleOnlyCommandReceipt = useCallback(
    (command: string) => {
      addEmphemeralSystemMessage(
        getI18n().t('commands:slashMessages.idleOnlyCommand', { command }),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
    },
    [addEmphemeralSystemMessage]
  );

  // Owns the single active pane in the input-area slot (single occupancy +
  // reserved > command priority). Migrated command surfaces (managers, pickers,
  // flows) open real panes via the mirror effects below; reserved surfaces
  // preempt an open command pane (see the preemption effect) and otherwise
  // render through the inputArea fallback ternary, which PaneHost shows whenever
  // the slot is free.
  // Reverse-sync dispatcher for panes mirrored from hook-owned state. Assigned
  // further below (once the surface state it resets is in scope) and held in a
  // ref so `usePaneController` always invokes the latest closure. Clearing that
  // state when a pane is closed/replaced/preempted keeps the one-way
  // `hook.show -> openPane` effects from resurrecting the pane on the next
  // render (single-occupancy VAL-SURF-038/039, no-restore VAL-CROSS-002).
  const handlePaneCloseRef = useRef<
    ((closed: PaneRequest, reason: PaneCloseReason) => void) | null
  >(null);
  const paneController = usePaneController({
    emitReceipt: (text) => {
      if (text) {
        addEmphemeralSystemMessage(text, { messageType: MessageType.Text });
      }
    },
    // Raising the confirm-interrupt dialog replaces the manager/picker it guards;
    // that teardown is an internal step of asking the question, so it emits no
    // "… closed" receipt (the pane reopens on demand if the user cancels).
    // Re-opening the same kind is a payload update of the pane already in the
    // slot (e.g. /bug swapping its pending body for the result), not a surface
    // replacement, so it emits no receipt either.
    formatReplacementReceipt: (previous, next) =>
      next.kind === PaneKind.ConfirmInterrupt || previous.kind === next.kind
        ? ''
        : getI18n().t('common:panes.replacementReceipt', {
            label: getPaneCommandLabel(previous.kind),
          }),
    onPaneClose: (closed, reason) =>
      handlePaneCloseRef.current?.(closed, reason),
  });
  // Stable ref to the controller for cross-cutting effects that must act on the
  // live pane without re-subscribing when the active pane changes.
  const paneControllerRef = useRef(paneController);
  paneControllerRef.current = paneController;

  const {
    confirmDroidsExit,
    onDroidsExitConfirm: handleDroidsExitConfirm,
    onDroidsExitCancel: handleDroidsExitCancel,
    droidsExitImpact,
    droidsExiting,
  } = useDroidsExitConfirm(paneControllerRef);
  /**
   * Leaves the TUI the way the user asked to. The UI unmounts at once
   * rather than after the exit's steps, since every frame it would render
   * meanwhile is CPU those steps wait behind, but only once the frame that
   * cleared the input or closed the exit dialog is out: Ink's last frame
   * stays in the shell's scrollback.
   */
  const exitTui = useCallback(
    (exit: TuiExit) => {
      startTuiExit(exit, {
        sessionId: effectiveSessionId,
        turnRunning: sessionStatus !== AgentStatusState.Idle,
      });
      void getShutdownCoordinator()
        .withinExitStage(ExitStage.OwnerSteps, waitUntilRenderFlush())
        .catch((error: unknown) => {
          logException(error, '[App] Render flush before exit failed');
        })
        .finally(() => appExit());
    },
    [appExit, effectiveSessionId, sessionStatus, waitUntilRenderFlush]
  );
  const customModelsManager = useCustomModelsManager();
  const remoteCustomModelsManagerFor = useRemoteCustomModelsManagers();
  const [customModelsMachine, setCustomModelsMachine] =
    useState<RemoteMachine | null>(null);
  const customModelsWiring = useMemo(
    () => ({
      manager: customModelsMachine
        ? remoteCustomModelsManagerFor(customModelsMachine.machineId)
        : customModelsManager,
      machine: customModelsMachine?.machine,
      open: () => {
        setCustomModelsMachine(null);
        paneControllerRef.current.openPane({
          kind: PaneKind.CustomModels,
          payload: undefined,
        });
        void customModelsManager.open();
      },
      openOnMachine: (target: RemoteMachine) => {
        setCustomModelsMachine({
          machineId: target.machineId,
          machine: target.machine,
        });
        paneControllerRef.current.openPane({
          kind: PaneKind.CustomModels,
          payload: undefined,
        });
        void remoteCustomModelsManagerFor(target.machineId).open();
      },
    }),
    [customModelsManager, customModelsMachine, remoteCustomModelsManagerFor]
  );

  // Live "is our confirm-interrupt dialog the pane currently in the slot?" flag.
  // The controller's `activePane` is last-render state, which is stale during the
  // synchronous open/close/reopen chain a decline can trigger, so closeConfirm
  // consults this ref instead to avoid closing a pane an on-decline reopened.
  const confirmInterruptOpenRef = useRef(false);

  const handleShowBtwScrollView = useCallback(() => {
    paneController.openPane({ kind: PaneKind.Btw });
  }, [paneController]);
  const handleDismissBtwScrollView = useCallback(() => {
    if (paneController.activePane?.kind === PaneKind.Btw) {
      paneController.closePane();
    }
  }, [paneController]);
  // Close the /btw scroll-view pane whenever the active session changes.
  useEffect(() => {
    if (paneControllerRef.current.activePane?.kind === PaneKind.Btw) {
      paneControllerRef.current.closePane();
    }
  }, [effectiveSessionId]);

  const confirmScheduledTaskLeave = useCallback(
    (options: {
      actionKey: string;
      repeatInstruction: string;
      targetSessionId?: string;
      taskCount?: number;
    }): boolean => {
      const warning = getScheduledTaskLeaveWarning({
        currentSessionId: getSessionService().getCurrentSessionId(),
        taskCount: options.taskCount ?? scheduledTaskCount,
        actionKey: options.actionKey,
        repeatInstruction: options.repeatInstruction,
        targetSessionId: options.targetSessionId,
      });
      if (!warning) {
        return true;
      }

      addEmphemeralSystemMessage(warning, {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      });
      return false;
    },
    [
      addEmphemeralSystemMessage,
      getScheduledTaskLeaveWarning,
      scheduledTaskCount,
    ]
  );

  const maybeShowModelNotices = useCallback(
    (
      modelId: string,
      options?: {
        sessionId?: string;
        conversationHistory?: FactoryDroidMessage[];
      }
    ) => {
      const notices = [
        getDeprecatedModelNotice(modelId),
        getExpensiveModelNotice(modelId),
      ].filter((notice): notice is { message: string } => notice !== null);
      if (notices.length === 0) {
        return;
      }

      const sessionId =
        options?.sessionId ??
        effectiveSessionId ??
        getSessionService().getCurrentSessionId();
      const store = sessionId
        ? getTuiDaemonAdapter()
            .getSessionStateManager()
            .getSessionManager(sessionId)
            ?.getStore()
        : undefined;
      const conversationHistory =
        options?.conversationHistory ?? store?.getMessages() ?? [];

      for (const notice of notices) {
        if (isLastMessageText(conversationHistory, notice.message)) {
          continue;
        }

        addEmphemeralSystemMessage(notice.message, {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
          ...(sessionId ? { sessionId } : {}),
        });
      }
    },
    [addEmphemeralSystemMessage, effectiveSessionId]
  );

  const maybeShowLoadedSessionModelNotices = useCallback(
    (sessionId: string, conversationHistory: FactoryDroidMessage[]) => {
      const modelId = resolveActiveModel(getSessionService());
      maybeShowModelNotices(modelId, {
        sessionId,
        conversationHistory,
      });
    },
    [maybeShowModelNotices]
  );

  const showModelActivationNotices = useCallback(
    (
      modelId: string,
      options?: {
        messageKey?:
          | 'common:appMessages.switchingToModel'
          | 'common:appMessages.restoringOriginalModel'
          | 'common:appMessages.modelSwitched';
        reasoningEffort?: ReasoningEffort | null;
        includeModelNotices?: boolean;
      }
    ) => {
      if (options?.messageKey) {
        addEmphemeralSystemMessage(
          getModelActivationMessage(
            options.messageKey,
            modelId,
            options.reasoningEffort
          ),
          {
            visibility: MessageVisibility.UserOnly,
          }
        );
      }

      if (options?.includeModelNotices ?? true) {
        maybeShowModelNotices(modelId);
      }
    },
    [addEmphemeralSystemMessage, maybeShowModelNotices]
  );

  // Switch receipts name the literal user choice (Auto Model stays "Auto
  // Model"), never the engine-resolved concrete pick behind it.
  const switchModelWithNotice = useCallback(
    async (model: string, effort?: ReasoningEffort) => {
      const sessionService = getSessionService();
      const previousDisplayModel = sessionService.getDisplayActiveModel();
      const result = await switchModel(model, effort);
      const nextDisplayModel = sessionService.getDisplayActiveModel();
      if (result.success && nextDisplayModel !== previousDisplayModel) {
        showModelActivationNotices(nextDisplayModel, {
          messageKey: 'common:appMessages.modelSwitched',
          // The subsequent daemon settings update persists model notices for
          // every client path. Keep the TUI-owned message to the switch receipt
          // so the same high-cost or deprecation notice is not emitted twice.
          includeModelNotices: false,
        });
      }
      return result;
    },
    [switchModel, showModelActivationNotices]
  );

  const switchSpecModeModelWithNotice = useCallback(
    async (model: string, effort?: ReasoningEffort) => {
      const sessionService = getSessionService();
      const previousDisplayModel = sessionService.getDisplayActiveModel();
      const result = await switchSpecModeModel(model, effort);
      const nextDisplayModel = sessionService.getDisplayActiveModel();
      if (result.success && nextDisplayModel !== previousDisplayModel) {
        showModelActivationNotices(nextDisplayModel, {
          messageKey: 'common:appMessages.modelSwitched',
        });
      }
      return result;
    },
    [switchSpecModeModel, showModelActivationNotices]
  );

  useEffect(() => {
    // Show first-time onboarding for sessions that enter Mission mode through a
    // path other than handleNewMission (e.g. resuming an orchestrator session).
    // New-mission entry is gated explicitly in handleNewMission, which sets
    // hasSeenMissionOnboarding before this effect runs, so it won't double-show.
    // Missions 2.0 does not use the legacy onboarding gate.
    if (
      interactionMode === DroidInteractionMode.Mission &&
      !hasMissionV2SessionTag(
        getSessionService().getCurrentSessionTags() ?? undefined
      ) &&
      !getSettingsService().getHasSeenMissionOnboarding()
    ) {
      setShowMissionOnboarding(true);
    }
  }, [interactionMode]);

  // Get terminal dimensions
  const { width: terminalWidth, height: terminalHeight } =
    useTerminalDimensions();
  const terminalSafeWidth = Math.max(1, terminalWidth);
  const contentBoxWidth = terminalSafeWidth;
  const inputBoxWidth = terminalSafeWidth;
  const contentWidth = Math.max(1, terminalSafeWidth - 6);
  const chatInputAreaRef = useRef<DOMElement | null>(null);
  const [transcriptHistoryInputAreaRows, setTranscriptHistoryInputAreaRows] =
    useState<number>();
  const transcriptHistoryMaxRows = resolveTranscriptHistoryMaxRows({
    terminalHeight,
    renderedInputRegion,
    inputAreaRows: transcriptHistoryInputAreaRows,
  });
  const pinnedTodoMaxRows = resolvePinnedTodoMaxRows({
    terminalHeight,
    isAgentActive,
    renderedInputRegion,
  });

  // The single full-replacement path: remove the transcript currently in the
  // terminal (screen and scrollback, via the explicit clear) and replay the
  // Static transcript from scratch. The replay re-emits every committed row,
  // so anything short of a full clear leaves the previous copy stacked above
  // the new one in scrollback. Every caller wants the same bytes:
  // - a settled width burst: committed Static rows were laid out at another
  //   width during the drag and only a component replay lays them out again
  //   at the settled one. This is the one O(history) operation for the whole
  //   burst; patched Ink's intermediate resize paints stay O(viewport) and
  //   never take this path.
  // - a full-screen surface handing the terminal back: it may have emitted
  //   more than one viewport of output, so the chat replaces it.
  // - anything that changes how committed rows render (theme, org settings,
  //   a retracted streaming segment, a Static order violation).
  // Viewport-only paints (overlay open/close, post-auth cleanup) must not
  // use this: they keep Static rows in place and take `clearInkTerminal`.
  const redrawSession = useCallback(() => {
    // While Mission Control owns the alternate screen, skip redrawing
    // the base-chat session to avoid any leaked content.
    if (showMissionControlRef.current) {
      return;
    }
    refreshInkStaticOutput({
      clearTerminalSequence: explicitClearTerminalSeq,
      writeToStdout,
      invalidateOutput,
      bumpStaticKey: () => setStaticKey((prev) => prev + 1),
    });
  }, [
    explicitClearTerminalSeq,
    invalidateOutput,
    showMissionControlRef,
    writeToStdout,
  ]);
  const {
    transcriptHistory,
    pageTranscriptHistory,
    resetTranscriptHistory,
    exitTranscriptHistory: exitTranscriptHistoryToLiveChat,
    recordTranscriptHistoryPageHeight,
  } = useTranscriptHistoryPaging({
    maxRows: transcriptHistoryMaxRows,
    onOpen: clearInkTerminalForSurfaceHandoff,
    onExit: redrawSession,
  });
  // Every commit, since status, plan, queue and draft rows below the history
  // change height without a common owner to report it.
  useLayoutEffect(() => {
    const node = chatInputAreaRef.current;
    const rows =
      transcriptHistory && node ? measureElement(node).height : undefined;
    if (rows !== transcriptHistoryInputAreaRows) {
      setTranscriptHistoryInputAreaRows(rows);
    }
  });

  // `?` on empty input and Ctrl+/ open the keyboard-shortcuts cheatsheet as a
  // bottom pane. The pane system owns Esc/close and restores the input draft,
  // so there is no full-screen handoff here (the transcript/plan/Mission
  // Control surfaces remain the only full-screen exceptions).
  const openShortcutsPane = useCallback(() => {
    if (!showChatScreen) return;
    paneController.openPane({
      kind: PaneKind.Shortcuts,
      payload: {
        interactionMode: interactionMode ?? undefined,
        autonomyLevel: autonomyLevel ?? undefined,
      },
    });
  }, [showChatScreen, paneController, interactionMode, autonomyLevel]);
  // Resize-repaint coordinator (CLI-1253): patched Ink repaints the viewport
  // on every resize event, so chat stays correct mid-drag. Once a burst that
  // delivered any width change settles (a drag ending at its starting width
  // included: its intermediate repaints already relaid committed rows), chat
  // replaces the terminal transcript (explicit clear + one full Static replay
  // at the settled width); transcript/details surfaces take the same clear +
  // remount, and Mission Control owns the alternate buffer (no-op here).
  // Height-only bursts stay renderer-owned and never reach either path.
  useScreenResizeRepaint({
    stdout,
    getScreenName: () => currentScreen,
    clearForSurfaceHandoff: clearInkTerminalForSurfaceHandoff,
    bumpTranscriptStaticKey: () => setTranscriptStaticKey((prev) => prev + 1),
    bumpDetailsRepaintKey: () => setDetailsRepaintKey((prev) => prev + 1),
    rebuildChatSession: redrawSession,
    bumpSurfaceRepaintTick: () => setSurfaceRepaintTick((prev) => prev + 1),
  });

  // Group tool calls with their results
  const emptyHistoryMessages = useMemo<HistoryMessage[]>(() => [], []);
  // The terminal-setup tip heads the transcript projection rather than
  // posting through SSM: session binding completes only after the first
  // commit, and a shell launch needs the tip in that very commit. A probe
  // that settles later adds the row then, the same way it would have posted.
  const [terminalNudgeText, setTerminalNudgeText] = useState(
    initialTerminalNudgeText
  );
  useEffect(() => {
    let cancelled = false;
    void terminalNudgeTextReady?.then((text) => {
      if (!cancelled && text !== undefined) setTerminalNudgeText(text);
    });
    return () => {
      cancelled = true;
    };
  }, [terminalNudgeTextReady]);
  const transcriptSourceMessages = useMemo<HistoryMessage[]>(
    () => [
      ...(terminalNudgeText
        ? [createTerminalSetupNudgeMessage(terminalNudgeText)]
        : []),
      ...sessionMessages,
    ],
    [sessionMessages, terminalNudgeText]
  );
  const rawUiMessages = useUiMessages(
    showMissionControl || pendingMissionControlExit
      ? emptyHistoryMessages
      : transcriptSourceMessages
  );
  const settledHydrationFloorMessageId = effectiveSessionId
    ? getTuiDaemonAdapter()
        .getSessionStateManager()
        .getSessionManager(effectiveSessionId)
        ?.getStore()
        .getSettledHydrationFloorMessageId()
    : undefined;
  // Heal stale live-claims before any consumer derives from the projection,
  // so a tool/hook stuck "running" in client memory cannot pin the
  // static/dynamic boundary or misreport agent status (CLI-1124).
  const reconciledLiveness = useMemo(
    () =>
      reconcileTranscriptLiveness(rawUiMessages, {
        sessionStatus,
        settledHydrationFloorMessageId,
      }),
    [rawUiMessages, sessionStatus, settledHydrationFloorMessageId]
  );
  const uiMessages = reconciledLiveness.items;
  const healedLivenessIdsRef = useRef<ReadonlySet<string>>(new Set());
  useEffect(() => {
    const { newlyHealed, healedIds } = selectNewlyHealedLiveItems(
      reconciledLiveness.healed,
      healedLivenessIdsRef.current
    );
    healedLivenessIdsRef.current = healedIds;
    for (const healedItem of newlyHealed) {
      logWarn('[uiProjection] Healed stale transcript liveness claim', {
        messageId: healedItem.itemId,
        state: healedItem.claimedStatus,
        value: healedItem.kind,
        durationMs: healedItem.ageMs,
      });
    }
  }, [reconciledLiveness]);
  const mainChatMessages = useMemo(
    () => filterMainChatMessages(uiMessages),
    [uiMessages]
  );
  const hasStreamingRows = useMemo(
    () =>
      mainChatMessages.some(
        (message) => 'isStreaming' in message && message.isStreaming === true
      ),
    [mainChatMessages]
  );
  // Finished lines of a streaming row commit to Static as they arrive, so the
  // live remainder is normally a few rows. The cap only bites when no safe
  // cut exists yet (open code fence, one long paragraph) and keeps the tail
  // plus input chrome from reaching the terminal height (CLI-619).
  const streamingLiveTailMaxRows = hasStreamingRows
    ? resolveStreamingLiveTailMaxRows({ terminalHeight, renderedInputRegion })
    : undefined;
  const uiMessagesRef = useRef(uiMessages);
  uiMessagesRef.current = uiMessages;
  const isInvokingTools = useMemo(
    () => shouldShowInvokingToolsStatus(sessionStatus, uiMessages),
    [sessionStatus, uiMessages]
  );
  const plannedActionCount = useMemo(
    () => getPlannedActionCount(sessionStatus, uiMessages),
    [sessionStatus, uiMessages]
  );
  const isPendingSpecEditConfirmation = useMemo(
    () =>
      shouldShowPendingSpecEditConfirmationStatus(sessionStatus, uiMessages),
    [sessionStatus, uiMessages]
  );
  const isReviewingSpecChanges = useMemo(
    () => shouldShowReviewingSpecChangesStatus(sessionStatus, uiMessages),
    [sessionStatus, uiMessages]
  );
  // Derive tool executions from SSM-sourced uiMessages for BackgroundTasksPanel.
  // In daemon mode the local CSM is empty, so the panel reads the ToolExecution
  // items that useUiMessages already produces.
  const getDaemonToolExecutions = useMemo(
    () => createLiveToolExecutionsGetter(uiMessages),
    [uiMessages]
  );

  // Ctrl+C handling
  const [ctrlCPressed, setCtrlCPressed] = useState(false);
  const ctrlCTimerRef = useRef<NodeJS.Timeout | null>(null);
  const pendingConfirmationRef = useRef<BatchToolConfirmationDetails | null>(
    null
  );
  const pendingAutonomyLevelRef = useRef<AutonomyLevel | null>(null);
  const latestAutonomyLevelRef = useRef<AutonomyLevel | null>(null);
  const stickyProposalPermissionStateRef =
    useRef<StickyProposalPermissionState>({
      sessionId: effectiveSessionId,
      toolIds: new Set(),
      toolInputsById: new Map(),
    });

  // Timeout ref for deferred UI expansion after session load
  const expandUiTimeoutRef = useRef<NodeJS.Timeout | null>(null);

  // Subscribe to KeypressProvider to catch Kitty CSI-u Ctrl+C
  let keypressProvider: ReturnType<typeof useKeypressProvider> | null = null;
  try {
    keypressProvider = useKeypressProvider();
  } catch (error) {
    logWarn('[App] Keypress provider not available yet', {
      cause: error,
    });
  }

  useEffect(() => {
    if (!keypressProvider) return;
    const handler = (event: KeyEvent) => {
      if (!matchKeyboardChord(event, 'ctrl-c')) return;

      // Ctrl+C with the exit confirm open confirms the exit it asked about.
      if (paneControllerRef.current.activePane?.kind === PaneKind.ExitConfirm) {
        void handleDroidsExitConfirm();
        return;
      }

      if (bashMode.isExecuting) {
        if (ctrlCTimerRef.current) {
          clearTimeout(ctrlCTimerRef.current);
          ctrlCTimerRef.current = null;
        }
        setCtrlCPressed(false);
        void cancelBashCommand();
        return;
      }

      // Close file/command suggestions dropdown
      chatInputApiRef.current?.closeSuggestions?.();

      // Clear input if it exists
      const currentInput = chatInputApiRef.current?.getInput?.() || '';
      if (currentInput.trim()) {
        chatInputApiRef.current?.setInput?.('');
      }

      // Mirror Ink Ctrl+C handling (always handle exit timer)
      if (ctrlCPressed) {
        if (ctrlCTimerRef.current) {
          clearTimeout(ctrlCTimerRef.current);
        }
        const exit = () => {
          exitTui({
            trigger: ShutdownTrigger.CtrlC,
            triggeredAtMs: performance.now(),
          });
        };
        if (!confirmDroidsExit(exit)) {
          ctrlCTimerRef.current = null;
          setCtrlCPressed(false);
          return;
        }
        exit();
      } else {
        setCtrlCPressed(true);
        const hasSpecConfirmation = pendingConfirmationRef.current?.tools.some(
          (t) => t.confirmationType === ToolConfirmationType.ExitSpecMode
        );
        if (!hasSpecConfirmation) {
          const scheduledTaskWarning =
            scheduledTaskCount > 0
              ? ` ${scheduledTaskCount === 1 ? 'A loop' : 'Loops'} will stop when this session closes.`
              : '';
          addEmphemeralSystemMessage(
            `${getI18n().t('common:process.ctrlCToExit').trim()}${scheduledTaskWarning}`,
            {
              visibility: MessageVisibility.UserOnly,
            }
          );
        }
        ctrlCTimerRef.current = setTimeout(() => {
          setCtrlCPressed(false);
          ctrlCTimerRef.current = null;
        }, 2000);
      }
    };
    keypressProvider.subscribe(handler, { layer: KeypressLayer.System });
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [
    keypressProvider,
    ctrlCPressed,
    bashMode.isExecuting,
    confirmDroidsExit,
    handleDroidsExitConfirm,
    cancelBashCommand,
    addEmphemeralSystemMessage,
    exitTui,
    scheduledTaskCount,
    setRawMode,
    stdout,
  ]);

  // Ctrl+Z handling (suspend process like vim/neovim)
  useEffect(() => {
    if (!keypressProvider) return;
    // Only support suspend on Unix-like systems (not Windows)
    if (process.platform === 'win32') return;

    const handler = (event: KeyEvent) => {
      if (!matchKeyboardChord(event, 'ctrl-z')) return;

      // Suspend the process (like vim Ctrl+Z)
      // 1. If Mission Control is open (in alternate screen buffer), leave the
      // alternate screen before suspending. Ink's Static cache stays in its
      // emptied isolation state: nothing renders while suspended, and the
      // SIGCONT handler re-enters isolation (idempotent) before returning to
      // Mission Control.
      if (showMissionControl) {
        process.stdout.write(ANSI.EXIT_ALTERNATE_SCREEN);
      }
      // 2. Show cursor
      process.stdout.write(ANSI.SHOW_CURSOR);

      // 3. Disable raw mode
      setRawMode(false);

      // 4. Send SIGTSTP to suspend self
      try {
        process.kill(process.pid, 'SIGTSTP');
      } catch (error) {
        logWarn('[App] Failed to suspend process with SIGTSTP', {
          cause: error,
        });
      }
    };

    keypressProvider.subscribe(handler, { layer: KeypressLayer.System });
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [keypressProvider, setRawMode, showMissionControl]);

  // Handle SIGCONT to resume after Ctrl+Z suspend
  useEffect(() => {
    if (process.platform === 'win32') return;

    let redrawTimer: ReturnType<typeof setTimeout> | undefined;
    const handleContinue = () => {
      restoreInteractiveTerminalState({ setRawMode });

      // If Mission Control was open when suspended, re-enter the alternate
      // screen buffer and blank it (redraw-safe; the controller owns the
      // byte contract). Skip redrawSession to avoid writing base-chat
      // content.
      if (showMissionControl) {
        restoreMissionControlScreen();
        return;
      }

      // Clear screen to remove any cursor artifacts from shell
      clearInkTerminal();

      // Redraw the screen
      if (redrawTimer !== undefined) {
        clearTimeout(redrawTimer);
      }
      redrawTimer = setTimeout(() => {
        redrawTimer = undefined;
        redrawSession();
      }, 50);
    };

    process.on('SIGCONT', handleContinue);
    return () => {
      if (redrawTimer !== undefined) {
        clearTimeout(redrawTimer);
      }
      process.removeListener('SIGCONT', handleContinue);
    };
  }, [
    setRawMode,
    showMissionControl,
    restoreMissionControlScreen,
    redrawSession,
    clearInkTerminal,
  ]);

  const {
    runAgent,
    addUserMessage,
    stopAgent,
    stopAgentWithTimeout,
    isCancelling,
    isSubmissionPending,
    pendingConfirmation,
    pendingPermissionCount,
    pendingPermissionTotal,
    mcpAuthPending,
    loadConversationHistory: loadSession,
    isAgentRunning,
    tokenLimitChoice,
    handleTokenLimitChoice,
    showTokenLimitChoice,
    dismissTokenLimitChoice,
    subscribeToSession,
    attachDroidSession,
    updateSettings,
    initializeDaemonSession,
    ensureDaemonSession,
    forkDaemonSession,
  } = useDaemonAgent({
    addMessage: addEmphemeralSystemMessage,
    loadConversationHistory,
    onSessionLoaded: maybeShowLoadedSessionModelNotices,
    activeSessionId,
    onUnsentMessageRemoved: redrawSession,
    setChatInputText: setChatInputTextFromDaemon,
    onInteractivePromptPending: handleInteractivePromptPending,
  });

  const refreshManagedSettingsAfterOrgChange = useCallback(async () => {
    // The previous org's telemetry permission must not cover the flag fetch
    // below; reloadOrgSettings suspends again, which is harmless.
    suspendFactoryTelemetryConsent();
    // Flags gate the model list and policy reads, so the replacement session
    // must see the selected org's flags rather than the previous org's.
    resetFeatureFlagCache();
    await fetchFeatureFlags();
    await getSettingsService().reloadOrgSettings();
    const newSessionId = await createSessionViaController();
    if (!(await initializeDaemonSession(newSessionId))) {
      throw new MetaError(
        getI18n().t('errors:sessionInitForSelectedOrganizationFailed'),
        { sessionId: newSessionId }
      );
    }
    redrawSession();
  }, [createSessionViaController, initializeDaemonSession, redrawSession]);

  // Confirm-interrupt policy for run-abandoning actions (architecture §4.2, §6):
  // session load, mission switch/exit, account switch, and create-skill start
  // route through this so that mid-run they wait behind an explicit confirm
  // instead of silently discarding the in-flight run. Idle, they run directly.
  const confirmInterrupt = useConfirmInterrupt({
    isAgentRunning,
    // Await the FULL cancellation settle here (the canonical `stopAgent`
    // promise, not `stopAgentWithTimeout`'s timeout race). `accept` does
    // `await interrupt(); await perform()`, so if the interrupt resolved on a
    // timeout while the daemon was still cancelling, the abandoning action
    // (rewind/logout/compaction/session replacement) could overlap the
    // still-cancelling turn. `stopAgent()` resolves only once
    // `adapter.interruptSession()` has actually settled, closing that window.
    interrupt: () => stopAgent(),
    openConfirm: (prompt) => {
      const outcome = paneControllerRef.current.openPane({
        kind: PaneKind.ConfirmInterrupt,
        payload: prompt,
      });
      confirmInterruptOpenRef.current = outcome.opened;
    },
    closeConfirm: () => {
      // Only close if our confirm dialog is still the pane in the slot. A cancel
      // runs its on-decline callback (which may reopen the guarded pane, e.g. the
      // create-skill wizard) before calling closeConfirm; without this guard we
      // would immediately close that freshly reopened pane. The flag is cleared
      // by handlePaneClose whenever the confirm pane leaves the slot by any path.
      if (confirmInterruptOpenRef.current) {
        confirmInterruptOpenRef.current = false;
        paneControllerRef.current.closePane();
      }
    },
  });
  /**
   * Leaves the session on screen for `perform`. A session whose run outlives
   * the switch, such as a mission lead, has no run to interrupt; any other
   * asks first while it runs.
   */
  const requestLeaveSession = useCallback(
    (perform: PerformAction, options?: ConfirmInterruptRequestOptions) => {
      const currentId = getSessionService().getCurrentSessionId();
      if (currentId && getTuiDaemonAdapter().runsOnAfterSwitch(currentId)) {
        void perform();
        return;
      }
      confirmInterrupt.request(perform, options);
    },
    [confirmInterrupt]
  );
  const confirmInterruptWiring = useMemo<ConfirmInterruptWiring>(
    () => ({
      onAccept: confirmInterrupt.accept,
      onCancel: confirmInterrupt.cancel,
    }),
    [confirmInterrupt]
  );

  useEffect(() => {
    latestAutonomyLevelRef.current = autonomyLevel;
    if (pendingAutonomyLevelRef.current === autonomyLevel) {
      pendingAutonomyLevelRef.current = null;
    }
  }, [autonomyLevel]);

  pendingConfirmationRef.current = pendingConfirmation;
  const pendingApprovalDetailsKey =
    pendingConfirmation?.tools.map((tool) => tool.toolUseId).join('\u0000') ??
    null;
  const approvalDetailsConfirmation =
    pendingConfirmation &&
    approvalDetailsRequestKey === pendingApprovalDetailsKey
      ? pendingConfirmation
      : null;

  useEffect(() => {
    if (!showApprovalDetails) {
      return;
    }
    if (approvalDetailsRequestKey === pendingApprovalDetailsKey) {
      return;
    }
    redrawSession();
    closeApprovalDetails();
  }, [
    approvalDetailsRequestKey,
    closeApprovalDetails,
    pendingApprovalDetailsKey,
    redrawSession,
    showApprovalDetails,
  ]);

  updateStickyProposalPermissionState(
    stickyProposalPermissionStateRef.current,
    effectiveSessionId,
    pendingConfirmation
  );

  // After /cwd, refresh the daemon child so execution-boundary slash prompt
  // resolution uses the same cwd-local custom commands and skills as the TUI.
  const handleWorkingDirectoryChanged = useCallback(
    async (resolvedPath: string) => {
      const sessionId =
        effectiveSessionId ?? getSessionService().getCurrentSessionId();
      try {
        if (sessionId) {
          await getTuiDaemonAdapter().reloadSessionForCurrentCwd(sessionId);
        }
      } catch (error) {
        logWarn('[App] Failed to reload daemon session after cwd change', {
          sessionId: sessionId ?? undefined,
          cwd: resolvedPath,
          cause: error,
        });
        throw error;
      } finally {
        setTimeout(() => {
          redrawSession();
        }, 25);
      }
    },
    [effectiveSessionId, redrawSession]
  );

  const [permissionExecuteToolIds, setPermissionExecuteToolIds] = useState<
    ReadonlySet<string>
  >(() => new Set());

  const stickyProposalPermissionState =
    stickyProposalPermissionStateRef.current;
  const toolInputOverridesById = new Map(
    stickyProposalPermissionState.toolInputsById
  );
  const staticToolIds = new Set(stickyProposalPermissionState.toolIds);
  const pendingPermissionToolIds = pendingConfirmation
    ? new Set(pendingConfirmation.tools.map((tool) => tool.toolUseId))
    : undefined;

  if (pendingConfirmation) {
    for (const tool of pendingConfirmation.tools) {
      if (!hasStaticPermissionToolInput(tool)) {
        continue;
      }

      toolInputOverridesById.set(
        tool.toolUseId,
        getPermissionToolInputForDisplay(tool)
      );
    }
  }

  const permissionToolInputOverridesById =
    toolInputOverridesById.size > 0 ? toolInputOverridesById : undefined;
  const permissionStaticToolIds =
    staticToolIds.size > 0 ? staticToolIds : undefined;

  const pendingPermissionExecuteToolIds = useMemo(() => {
    if (!pendingConfirmation) {
      return undefined;
    }

    const executeToolIds = pendingConfirmation.tools
      .filter((tool) => tool.confirmationType === ToolConfirmationType.Execute)
      .map((tool) => tool.toolUseId);

    return executeToolIds.length > 0 ? new Set(executeToolIds) : undefined;
  }, [pendingConfirmation]);

  useEffect(() => {
    setPermissionExecuteToolIds(new Set());
  }, [activeSessionId]);

  useEffect(() => {
    if (!pendingPermissionExecuteToolIds) {
      return;
    }

    setPermissionExecuteToolIds((previous) => {
      let changed = false;
      const next = new Set(previous);
      for (const toolId of pendingPermissionExecuteToolIds) {
        if (!next.has(toolId)) {
          next.add(toolId);
          changed = true;
        }
      }
      return changed ? next : previous;
    });
  }, [pendingPermissionExecuteToolIds]);

  // Subscribe to daemon notifications when session changes
  useEffect(() => {
    if (activeSessionId) {
      subscribeToSession(activeSessionId);
    }
    // Mark the viewed session as active so it is never LRU-evicted from the
    // multi-session cache. Daemon notifications don't refresh recency, so the
    // viewed session needs explicit protection.
    getTuiDaemonAdapter()
      .getSessionStateManager()
      .setActiveSessionId(activeSessionId ?? null);
  }, [activeSessionId, subscribeToSession]);

  const handleReviewFlow = useCallback(() => {
    const remote = remoteDroidRef.current;
    const remoteTarget = remote
      ? {
          sessionId: remote.sessionId,
          machineId: remote.machineId,
          cwd: remote.cwd,
        }
      : undefined;
    void reviewManager.open((openingLine, fullMessage, queuePlacement) => {
      // Add a system notification to indicate review is starting
      addEmphemeralSystemMessage(openingLine, {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      });

      // Then run the agent with the full review message. Ctrl+Enter on the
      // start-review commit action queues the prompt at end-of-loop; plain
      // Enter leaves queuePlacement undefined, which runAgent normalizes to
      // EndOfTurn (steer) via resolveQueuePlacement.
      void runAgent({ message: fullMessage, queuePlacement });
    }, remoteTarget);
  }, [reviewManager, addEmphemeralSystemMessage, runAgent]);

  // Handle mission resume from Mission Control
  // Kicks off the agent loop with an instruction to resume the mission
  const handleMissionResume = useCallback(() => {
    // Run the agent with a clear instruction to resume the mission
    // The orchestrator will understand to call start_mission_run
    void runAgent({
      message: getI18n().t('common:appMessages.resumeTheMission'),
    });
  }, [runAgent]);

  // Forward ref: /new and /clear on a remote droid open the session they
  // start there, and showDroidSession is defined further down.
  const showDroidSessionRef = useRef<(sessionId: string) => Promise<boolean>>(
    async () => {
      throw new MetaError('showDroidSession is not ready yet');
    }
  );

  // Eagerly init the daemon session after /new or /clear so daemon RPCs
  // (e.g. listMcpServers from /mcp) work before the user's first message.
  const handleCreateSessionWithDaemon = useCallback(
    async (options?: {
      skipScheduledTaskLeaveWarning?: boolean;
      scheduledTaskLeaveWarning?: {
        actionKey: string;
        repeatInstruction: string;
        targetSessionId?: string;
      };
      preserveSessionSettings?: boolean;
      /** Starts a Missions 2.0 lead on this machine. */
      missionV2?: boolean;
      /** A checked folder on this machine to start the session in. */
      cwd?: string;
      /** A title the user chose, kept instead of a generated one. */
      title?: string;
    }): Promise<string | null> => {
      if (
        !options?.skipScheduledTaskLeaveWarning &&
        !confirmScheduledTaskLeave(
          options?.scheduledTaskLeaveWarning ?? {
            actionKey: 'create-session',
            repeatInstruction: 'Repeat the action to start a new session.',
          }
        )
      ) {
        return null;
      }

      // A Missions 2.0 lead started here was picked to run on this machine,
      // whichever droid is on screen; New Mission starts a lead elsewhere on
      // its own machine.
      const remote = options?.missionV2 ? undefined : remoteDroidRef.current;
      if (remote) {
        // The new session starts on the remote droid's machine and folder.
        const { cwd } = remote;
        if (!cwd) {
          throw new MetaError(
            getI18n().t('commands:slashMessages.remoteDroidCwdUnknown', {
              machine: remote.machine,
            })
          );
        }
        const settings = options?.preserveSessionSettings
          ? getCurrentSessionSettingsSnapshot()
          : undefined;
        const { sessionId } = await getTuiDaemonAdapter().initializeTuiSession({
          machineId: remote.machineId,
          cwd,
          modelId: settings?.modelId,
          reasoningEffort: settings?.reasoningEffort,
          interactionMode: settings?.interactionMode,
          autonomyLevel: settings?.autonomyLevel,
          specModeModelId: settings?.specModeModelId ?? undefined,
          specModeReasoningEffort:
            settings?.specModeReasoningEffort ?? undefined,
          missionSettings: settings?.missionSettings ?? undefined,
          compactionThresholdCheckEnabled:
            settings?.compactionThresholdCheckEnabled,
        });
        await showDroidSessionRef.current(sessionId);
        return sessionId;
      }
      const missionLead = options?.missionV2
        ? await prepareLocalMissionLeadSession()
        : undefined;
      const newSessionId = await createSessionViaController({
        ...(options?.preserveSessionSettings
          ? { preserveSessionSettings: true }
          : {}),
        ...(options?.cwd ? { cwd: options.cwd } : {}),
        ...(options?.title ? { title: options.title } : {}),
        ...missionLead,
      });
      await initializeDaemonSession(newSessionId);
      return newSessionId;
    },
    [
      confirmScheduledTaskLeave,
      createSessionViaController,
      initializeDaemonSession,
    ]
  );

  // Ref to always access the latest handleOpenRewindMenu, avoiding stale
  // closure issues in processAndRun which has incomplete dependency arrays.
  const handleOpenRewindMenuRef = useRef<() => Promise<boolean>>(
    async () => false
  );

  // Same pattern for the /copy selector so processAndRun can call it without
  // needing the handler to be defined earlier.
  const handleOpenCopySelectorRef = useRef<() => boolean>(() => false);

  // Same forward-ref pattern for the compaction action, so the /compress
  // confirm-interrupt fold (§4.1) can run compaction directly from the command
  // context built in processAndRun, before handleCompactConfirm is defined.
  const handleCompactConfirmRef = useRef<
    (
      instructionsOverride?: string,
      modeOverride?: 'compress' | 'handoff'
    ) => Promise<void>
  >(async () => {});

  // Same forward-ref pattern for `/sessions <id>`, so the command context can
  // open a session the way the picker does before that routing is defined.
  const selectSessionRef = useRef<(session: SelectableSession) => void>(
    () => {}
  );

  // Resolves whether this TUI may enter a folder: at once when it needs no
  // trust decision, otherwise once the user answers the mid-session trust
  // prompt. Every path into another folder asks here before that folder's
  // project hooks, MCP servers, and plugins can load.
  const requestFolderTrust = useCallback(
    (targetPath: string): Promise<boolean> =>
      getFolderTrustService().needsTrustPromptForPath(targetPath)
        ? new Promise<boolean>((resolve) => {
            setCwdTrustPrompt({ targetPath, resolve });
          })
        : Promise.resolve(true),
    []
  );

  // Opening a saved session on this machine moves this TUI and the session's
  // droid into the folder it last ran in. A transcript the loader cannot
  // read fails here the same way it would fail to load.
  const requestSessionFolderTrust = useCallback(
    async (sessionId: string): Promise<boolean> => {
      const cwd =
        await getSessionService().getSessionWorkingDirectory(sessionId);
      return cwd === undefined ? true : requestFolderTrust(expandTilde(cwd));
    },
    [requestFolderTrust]
  );

  const settleCwdTrustPrompt = useCallback(
    (trusted: boolean) => {
      // Clear the full-screen prompt before unmounting so its lines don't
      // linger behind the redrawn chat (and the subsequent cwd-change
      // notification). Mirrors the startup gate's onTrust handler. A trust
      // prompt is a surface exit, not a user-requested clear, so it uses the
      // scrollback-preserving redraw sequence.
      clearInkTerminal();
      cwdTrustPrompt?.resolve(trusted);
      setCwdTrustPrompt(null);
    },
    [clearInkTerminal, cwdTrustPrompt]
  );

  // Single CommandContext construction site (architecture §3 pillar 2):
  // chat submissions and the Droids view composer dispatch through this one
  // object instead of duplicating the ~30 callbacks.
  const buildCommandContext = (commandExecutionOptions?: {
    busyInterruptConfirmed?: boolean;
  }): CommandContext => ({
    addEphemeralSystemMessage: addEmphemeralSystemMessage,
    openPane: (kind, payload) => {
      paneController.openPane({ kind, payload });
    },
    // Read the live controller (not the render-time `paneController`) so an
    // async command checking this after an await sees the current surface.
    isPaneActive: (kind) => paneControllerRef.current.activePane?.kind === kind,
    receipt: (receiptText) =>
      addEmphemeralSystemMessage(receiptText, {
        messageType: MessageType.Text,
      }),
    busyInterruptConfirmed: commandExecutionOptions?.busyInterruptConfirmed,
    showSessionSelector: setSessionSelectorData,
    resumeSession: (session) => selectSessionRef.current(session),
    showSettingsSelector: setSettingsSelectorData,
    showRemoteSettings: setRemoteSettingsTarget,
    showThemeSelector: () => {
      paneController.openPane({ kind: PaneKind.Themes });
    },
    showLanguageSelector: () => {
      paneController.openPane({ kind: PaneKind.Language });
    },
    showSpecModeConfigurator: () => setShowSpecModeConfigurator(true),
    showLoginSelector: () => {
      paneController.openPane({ kind: PaneKind.Login });
    },
    onLoggedOut,
    showIdeExtensionPrompt: (extensionPromptOptions) =>
      setIdeExtensionPromptState({
        show: true,
        isUpdate: extensionPromptOptions?.isUpdate ?? false,
      }),
    showIdeInstanceSelector: (ideInstanceOptions) =>
      setIdeInstanceSelectorState({
        show: true,
        initialConnectedInstance: ideInstanceOptions?.initialConnectedInstance,
        onDisconnect: ideInstanceOptions?.onDisconnect,
      }),
    showDroidsMenu: droidsMenu.open,
    showSkillsMenu: skillsMenu.open,
    showHooksManager: hooksManager.open,
    showReviewFlow: handleReviewFlow,
    clearTerminal: explicitlyClearInkTerminal,
    forceUIRefresh: redrawSession,
    onWorkingDirectoryChanged: handleWorkingDirectoryChanged,
    requestFolderTrust,
    showCommandsManager: () => {
      paneController.openPane({ kind: PaneKind.Commands });
    },
    showMcpManager: () => {
      if (activeSessionId) {
        setShowMcpManager(true);
      }
    },
    showPluginMenu: pluginMenu.open,
    showBgProcessManager: () => setShowBgProcessManager(true),
    showMissionControl: openMissionControl,
    showMissionsPicker: (missions, context, pickerOptions) => {
      const requestId =
        pickerOptions?.onlyIfRequestId ?? Symbol('missions-picker');
      const listedMissionV2Ids = new Set(
        context.missionsV2.map(({ sessionId }) => sessionId)
      );
      setMissionsMenuData((current) => {
        if (!pickerOptions?.onlyIfRequestId) {
          return { missions, ...context, listedMissionV2Ids, requestId };
        }
        if (current?.requestId !== pickerOptions.onlyIfRequestId) {
          return current;
        }
        // A refresh of the open list keeps its rename prompt open.
        return {
          missions,
          ...context,
          missionsV2: relistMissionsV2(current, context.missionsV2),
          listedMissionV2Ids,
          requestId,
          ...(current.renaming ? { renaming: true } : {}),
        };
      });
      // The template catalog can take a while, so New Mission's machines and
      // templates load once per open, as soon as Missions 2.0 is allowed.
      if (
        context.missionsV2Availability === MissionV2EntryAvailability.Allowed &&
        missionTargetsLoadedForRef.current !== requestId
      ) {
        missionTargetsLoadedForRef.current = requestId;
        void droidsView.refreshTargets();
      }
      return requestId;
    },
    showCompactConfirmation: (
      instructions?: string,
      compactOptions?: { skipConfirm?: boolean; mode?: 'handoff' }
    ) => {
      setCompressionInstructions(instructions);
      setCompressionMode(compactOptions?.mode ?? 'compress');
      // Fold the confirm-interrupt consent (§4.1): when the busy-confirm
      // already got the user's OK, run compaction directly rather than
      // re-prompting with the /compress confirmation pane.
      if (compactOptions?.skipConfirm) {
        void handleCompactConfirmRef.current(
          instructions,
          compactOptions?.mode ?? 'compress'
        );
        return;
      }
      setShowCompactConfirm(true);
    },
    showArchiveConfirmation: () => {
      const sessionService = getSessionService();
      const sessionId = sessionService.getCurrentSessionId();
      if (!sessionId) {
        return;
      }
      // A remote droid's title can arrive after the snapshot it loaded from.
      const rawTitle =
        (remoteDroidRef.current?.sessionId === sessionId
          ? getTuiDaemonAdapter()
              .getSessionStateManager()
              .getSessionManager(sessionId)
              ?.getStore()
              .getTitle()
          : null) || sessionService.getSessionTitle(sessionId);
      paneController.openPane({
        kind: PaneKind.ArchiveConfirm,
        payload: {
          sessionId,
          // Titles are user-controlled: strip escapes before they reach
          // the pane's single-row prompt.
          sessionTitle: rawTitle
            ? sanitizeTerminalDisplayText(rawTitle, { stripSgr: true })
            : getI18n().t('common:sessions.untitled'),
        } satisfies ArchiveConfirmPanePayload,
      });
    },
    showCreateSkillFlow: (description: string) => {
      paneController.openPane({
        kind: PaneKind.CreateSkill,
        payload: { draft: description } satisfies CreateSkillPanePayload,
      });
    },
    showRewindMenu: async () => handleOpenRewindMenuRef.current(),
    showCopySelector: () => handleOpenCopySelectorRef.current(),
    submitBugReport: async (userComment, tuiLogs) => {
      const sid = getSessionService().getCurrentSessionId();
      if (!sid) throw new Error('No active session');
      return getTuiDaemonAdapter().submitBugReport(sid, userComment, tuiLogs);
    },
    confirmDroidsExit,
    confirmScheduledTaskLeave,
    setIsStartingNewSession,
    createSession: handleCreateSessionWithDaemon,
    forkSession: forkDaemonSession,
    remoteDroid: getCommandRemoteDroid(
      remoteDroidRef.current,
      refreshRemoteSkills
    ),
    submitBtwQuestion: handleSubmitBtwQuestion,
    showBtwScrollView: handleShowBtwScrollView,
    ideClient,
    appExit: exitTui,
    showTokenLimitChoice,
    showLoopModal: () => {
      paneController.openPane({ kind: PaneKind.Loop });
      refreshScheduledTasks();
    },
    showAutomationsModal: () => {
      paneController.openPane({ kind: PaneKind.Automations });
      refreshAutomations();
    },
    updateSettings,
  });

  // Helper to process and send a message (slash commands + runAgent)
  const processAndRun = useCallback(
    async (
      text: string,
      images?: ImageAttachment[],
      options?: ChatSubmitOptions,
      // Set only on the confirm-interrupt perform path (§4.1): tells a command
      // with its own interactive confirm (e.g. /compress) that the user already
      // consented to stop the run, so it runs directly instead of re-prompting.
      commandExecutionOptions?: { busyInterruptConfirmed?: boolean }
    ): Promise<MessageSubmissionOutcome> => {
      const trimmedText = text.trim();
      const files = options?.files;
      const hasAttachments =
        (images?.length ?? 0) > 0 || (files?.length ?? 0) > 0;
      if (!trimmedText && !hasAttachments) {
        return MessageSubmissionOutcome.Accepted;
      }
      const remote = remoteDroidRef.current;
      const isSlashInput = isSlashCommandInput(trimmedText);
      const commandName = isSlashInput
        ? (extractSlashCommandName(trimmedText) ?? '')
        : '';
      if (remote && isHiddenOnRemoteDroid(commandName, remote.machineKind)) {
        setChatInputValue('');
        addEmphemeralSystemMessage(
          getRemoteCommandOffMessage(commandName, remote.machine),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return MessageSubmissionOutcome.Accepted;
      }
      if (isSlashInput) {
        await ensureSlashCommandExecutionReady(trimmedText.slice(1));
      }
      const sendOptions = {
        images,
        files,
        queuePlacement: resolveQueuePlacement(options?.queuePlacement),
        draft: options?.draft,
      };
      const runAgentWithEscapedUserMessage = (message: string) =>
        runAgent({
          message: escapeUserMessageSystemTags(message),
          ...sendOptions,
        });
      // The remote droid's daemon expands its own skills.
      const isRemoteSkill = Boolean(
        commandName &&
        remote?.skills?.some(
          (skill) => skill.name.toLowerCase() === commandName
        )
      );
      if (
        isRemoteSkill ||
        (isSlashInput &&
          commandRegistry.hasDeferredPromptResolver(trimmedText.slice(1)))
      ) {
        return runAgent({ message: trimmedText, ...sendOptions });
      }

      // Alias "quit" or "exit" to /quit command
      const lowerText = trimmedText.toLowerCase();
      const commandContext = buildCommandContext(commandExecutionOptions);

      if (lowerText === 'quit' || lowerText === 'exit') {
        const result = await commandRegistry.execute('quit', commandContext);

        if (result.handled) {
          if (typeof result.insertText === 'string') {
            setChatInputValue(result.insertText);
            return MessageSubmissionOutcome.Accepted;
          }

          // Handle model/reasoning override for this agent run
          const settingsService = getSettingsService();
          const currentModel = settingsService.getModel();
          const currentReasoningEffort = settingsService.getReasoningEffort();

          // Check if overrides are different from current settings
          const modelChanged =
            result.modelOverride && result.modelOverride !== currentModel;
          const reasoningChanged =
            result.reasoningEffortOverride &&
            result.reasoningEffortOverride !== currentReasoningEffort;
          const hasChanges = modelChanged || reasoningChanged;

          // Apply temporary overrides (if any)
          let savedModel: string | null = null;
          let savedReasoningEffort: ReasoningEffort | null = null;

          if (result.modelOverride || result.reasoningEffortOverride) {
            savedModel = currentModel;
            savedReasoningEffort = currentReasoningEffort;

            // Propagate the override to the daemon so the next message
            // actually uses the new model/reasoning settings.
            const overrideSessionId = getSessionService().getCurrentSessionId();
            if (overrideSessionId) {
              const adapter = getTuiDaemonAdapter();
              await adapter.updateSessionSettings({
                sessionId: overrideSessionId,
                ...(result.modelOverride && {
                  modelId: result.modelOverride,
                }),
                ...(result.reasoningEffortOverride && {
                  reasoningEffort: result.reasoningEffortOverride,
                }),
              });
            }

            // Show switching message only if something changed
            if (hasChanges) {
              const targetModel = result.modelOverride || currentModel;
              showModelActivationNotices(targetModel, {
                messageKey: 'common:appMessages.switchingToModel',
                reasoningEffort: result.reasoningEffortOverride,
                includeModelNotices: Boolean(modelChanged),
              });
            }
          }

          try {
            if (result.messageText) {
              return await runAgent({
                message: result.messageText,
                ...sendOptions,
              });
            }
            if (result.shouldRunAgent) {
              return await runAgentWithEscapedUserMessage(trimmedText);
            }
            return MessageSubmissionOutcome.Accepted;
          } finally {
            // Restore original settings after agent run completes
            if (savedModel !== null) {
              const sessionService = getSessionService();
              sessionService.setModel(savedModel, savedReasoningEffort!);

              // Restore the daemon session settings back to the original
              const restoreSessionId =
                getSessionService().getCurrentSessionId();
              if (restoreSessionId) {
                const adapter = getTuiDaemonAdapter();
                await adapter.updateSessionSettings({
                  sessionId: restoreSessionId,
                  modelId: savedModel,
                  reasoningEffort: savedReasoningEffort!,
                });
              }

              // Show restore message only if something was changed
              if (hasChanges) {
                showModelActivationNotices(savedModel, {
                  messageKey: 'common:appMessages.restoringOriginalModel',
                  reasoningEffort: savedReasoningEffort,
                  includeModelNotices: Boolean(modelChanged),
                });
              }
            }
          }
        }
      }

      if (isSlashInput) {
        const commandText = trimmedText.slice(1);
        const result = await commandRegistry.execute(
          commandText,
          commandContext
        );

        if (result.handled) {
          if (typeof result.insertText === 'string') {
            setChatInputValue(result.insertText);
            return MessageSubmissionOutcome.Accepted;
          }
          // No post-command clear: composer submits clear the input before
          // dispatch, so clearing here would wipe text typed while the
          // command was awaited.

          const settingsService = getSettingsService();
          const currentModel = settingsService.getModel();
          const currentReasoningEffort = settingsService.getReasoningEffort();

          const modelChanged =
            result.modelOverride && result.modelOverride !== currentModel;
          const reasoningChanged =
            result.reasoningEffortOverride &&
            result.reasoningEffortOverride !== currentReasoningEffort;
          const hasChanges = modelChanged || reasoningChanged;

          let savedModel: string | null = null;
          let savedReasoningEffort: ReasoningEffort | null = null;

          if (result.modelOverride || result.reasoningEffortOverride) {
            savedModel = currentModel;
            savedReasoningEffort = currentReasoningEffort;

            const sessionService = getSessionService();

            if (result.modelOverride) {
              sessionService.setModel(
                result.modelOverride,
                result.reasoningEffortOverride ?? savedReasoningEffort
              );
            } else if (result.reasoningEffortOverride) {
              sessionService.setReasoningEffort(result.reasoningEffortOverride);
            }

            if (hasChanges) {
              const targetModel = result.modelOverride || currentModel;
              showModelActivationNotices(targetModel, {
                messageKey: 'common:appMessages.switchingToModel',
                reasoningEffort: result.reasoningEffortOverride,
                includeModelNotices: Boolean(modelChanged),
              });
            }
          }

          // Sync enabledToolIds to daemon (e.g. /readiness-report enables store tool)
          const updatedToolIds = getSessionService().getEnabledToolIds();
          if (updatedToolIds.length > 0) {
            await updateSettings({ enabledToolIds: updatedToolIds });
          }

          try {
            if (result.messageText) {
              return await runAgent({
                message: result.messageText,
                ...sendOptions,
              });
            }
            if (result.shouldRunAgent) {
              return await runAgentWithEscapedUserMessage(trimmedText);
            }
            return MessageSubmissionOutcome.Accepted;
          } finally {
            if (savedModel !== null) {
              const sessionService = getSessionService();
              sessionService.setModel(savedModel, savedReasoningEffort!);

              if (hasChanges) {
                showModelActivationNotices(savedModel, {
                  messageKey: 'common:appMessages.restoringOriginalModel',
                  reasoningEffort: savedReasoningEffort,
                  includeModelNotices: Boolean(modelChanged),
                });
              }
            }
          }
        }
      }

      return await runAgentWithEscapedUserMessage(trimmedText);
    },
    [
      runAgent,
      addEmphemeralSystemMessage,
      showModelActivationNotices,
      setSessionSelectorData,
      setSettingsSelectorData,
      setRemoteSettingsTarget,
      droidsMenu.open,
      setChatInputValue,
      exitTui,
      confirmScheduledTaskLeave,
      handleReviewFlow,
      explicitlyClearInkTerminal,
      mainModel,
      refreshAutomations,
      refreshScheduledTasks,
      onLoggedOut,
    ]
  );

  useMountEffect(() => {
    if (loginNotice) {
      addEmphemeralSystemMessage(loginNotice, {
        messageType: MessageType.SystemNotification,
      });
    }
  });

  useMountEffect(() => {
    // Every connected machine's daemon reports here; only changes to the
    // on-screen session's loops change them. A daemon that leaves out the
    // changed crons gets a refresh for every change on its machine.
    const handleCronStateChanged = (
      machineId: string,
      { crons }: DaemonCronStateChangedNotificationParams
    ) => {
      const target = loopTargetRef.current;
      if (
        machineId !== target.machineId ||
        crons?.every(
          (cron) =>
            cron.scope.type !== 'session' ||
            cron.scope.sessionId !== target.sessionId
        )
      ) {
        return;
      }
      refreshScheduledTasks();
    };
    const events = getTuiDaemonAdapter().getControllerEvents();
    events.on(DroidEvent.CronStateChanged, handleCronStateChanged);
    return () => {
      events.off(DroidEvent.CronStateChanged, handleCronStateChanged);
    };
  });

  const {
    getOrCreateSessionQueueManager,
    queueLocalDeferredMessage,
    queueLocalPausedMessage,
    restoreLocalPausedQueuedHead,
    queueManualCompactionMessage,
    takeManualCompactionQueuedMessages,
  } = useQueuedMessageWriters({
    effectiveSessionId,
    restoredQueuedHeadTextRef,
    manualCompactionQueueSessionIdRef,
    setChatInputValue,
    setChatDraftAttachments,
    setQueuedReviewActive,
  });

  const restoreManualCompactionQueuedMessages = useCallback(
    (queuedMessages: QueuedUserMessageState[], restoreSessionId?: string) => {
      if (queuedMessages.length === 0) {
        return;
      }

      const sessionId =
        restoreSessionId ?? getSessionService().getCurrentSessionId();
      if (!sessionId) {
        return;
      }

      const manager = getOrCreateSessionQueueManager(sessionId);
      manager?.restoreQueuedMessagesToFront(
        queuedMessages.map((queuedMessage) => ({
          ...queuedMessage,
          kind: QueuedUserMessageKind.LocalDeferredDuringManualCompaction,
        }))
      );
    },
    [getOrCreateSessionQueueManager]
  );

  const drainManualCompactionQueuedMessages = useCallback(
    async (
      queuedMessages: QueuedUserMessageState[],
      restoreSessionId?: string
    ) => {
      for (const [index, queuedMessage] of queuedMessages.entries()) {
        const { text, images, files } = extractQueuedPromptContent(
          queuedMessage.content
        );
        if (isQueuedPromptContentEmpty({ text, images, files })) {
          continue;
        }

        try {
          const outcome = await processAndRun(text, images, { files });
          if (outcome !== MessageSubmissionOutcome.Accepted) {
            restoreManualCompactionQueuedMessages(
              queuedMessages.slice(index),
              restoreSessionId
            );
            return;
          }
        } catch (error) {
          logWarn('[App] Failed to drain manual compaction queued message', {
            cause: error,
          });
          restoreManualCompactionQueuedMessages(
            queuedMessages.slice(index),
            restoreSessionId
          );
          return;
        }
      }
    },
    [processAndRun, restoreManualCompactionQueuedMessages]
  );

  const escInterruptRequestedRef = useRef(false);
  const specHandoffInProgressRef = useRef(false);

  const pendingQueuedMessages = ssmQueuedMessages;
  const { reviewableQueuedMessages, pullableQueuedMessages } = useMemo(() => {
    const reviewPriorityBuckets: [QueuedUserMessage[], QueuedUserMessage[]] = [
      [],
      [],
    ];
    const nextPullableQueuedMessages: QueuedUserMessage[] = [];

    for (const item of pendingQueuedMessages) {
      if (!isReviewableQueuedMessageKind(item.kind)) {
        continue;
      }

      const priority = getQueuedUserMessageReviewPriority(item.kind) ?? 0;
      reviewPriorityBuckets[priority <= 0 ? 0 : 1].push(item);

      if (
        getQueuedUserMessageDisplayGroup(item.kind) ===
        QueuedUserMessageDisplayGroup.Queued
      ) {
        nextPullableQueuedMessages.push(item);
      }
    }

    return {
      reviewableQueuedMessages: reviewPriorityBuckets.flat(),
      pullableQueuedMessages: nextPullableQueuedMessages,
    };
  }, [pendingQueuedMessages]);
  useEffect(() => {
    if (reviewableQueuedMessages.length === 0) {
      setQueuedReviewActive(false);
      setSelectedQueuedMessageIndex(0);
      return;
    }
    setSelectedQueuedMessageIndex((current) =>
      Math.min(current, reviewableQueuedMessages.length - 1)
    );
  }, [reviewableQueuedMessages.length]);

  const queuedReviewModeActive =
    queuedReviewActive && reviewableQueuedMessages.length > 0;
  // Tool approvals and AskUser prompts belong to the session and survive
  // leaving it, so they are the only blocking surfaces the Droids view may
  // open over.
  const isSessionPromptActive = Boolean(pendingConfirmation || pendingAskUser);
  // Consolidated overlay/pane gate. Replaces the two former hand-maintained
  // block-lists (`inputBlockedByOverlay` and the `useBlockingOverlay` hook):
  // `activePane !== null` is the successor query for every migrated surface,
  // and the remaining flags are the not-yet-migrated system/full-screen
  // surfaces. `composerFocusAway` is applied per-consumer (it gated input
  // focus but not the transcript-scroll shortcuts).
  const isNonPromptBlockingSurfaceActive = Boolean(
    paneController.activePane !== null ||
    showApprovalDetails ||
    showRenderablePlanDetails ||
    showDetailedTranscript ||
    showMissionControl ||
    showMissionOnboarding ||
    showBgProcessManager ||
    showInlineModelPicker ||
    showSpecModeConfigurator ||
    fileRestoreData ||
    showListScreen
  );
  const isBlockingSurfaceActive =
    isNonPromptBlockingSurfaceActive || isSessionPromptActive;
  // Priority-aware variant for the surface-opening chords (Ctrl+O/Ctrl+T):
  // a reserved (system-initiated) pane is modal and blocks the chord, while a
  // command pane yields — PaneHost closes it and the chord opens its surface in
  // the same keystroke (§3.1, VAL-SURF-053).
  const activePaneIsReserved =
    paneController.activePane !== null &&
    PANE_REGISTRY[paneController.activePane.kind].priority ===
      PanePriority.Reserved;
  const queuedReviewInputActive =
    queuedReviewModeActive && !(isBlockingSurfaceActive || composerFocusAway);
  useEffect(() => {
    if (queuedReviewActive && !queuedReviewInputActive) {
      setQueuedReviewActive(false);
    }
  }, [queuedReviewActive, queuedReviewInputActive]);
  const selectedQueuedReviewIndex =
    reviewableQueuedMessages.length === 0
      ? 0
      : Math.min(
          selectedQueuedMessageIndex,
          reviewableQueuedMessages.length - 1
        );
  const selectedQueuedReviewMessage =
    reviewableQueuedMessages[selectedQueuedReviewIndex] ?? null;

  const handleOpenQueuedMessageReview = useCallback(() => {
    if (reviewableQueuedMessages.length === 0) {
      return;
    }
    setSelectedQueuedMessageIndex(0);
    setQueuedReviewActive(true);
  }, [reviewableQueuedMessages.length]);

  const handlePullTopQueuedMessageIntoInput = useCallback(async () => {
    if (!effectiveSessionId || pullableQueuedMessages.length === 0) {
      return;
    }

    const item = pullableQueuedMessages[0];
    if (!item) {
      return;
    }

    const manager = getOrCreateSessionQueueManager(effectiveSessionId);
    const queuedMessage = manager?.getQueuedMessage(item.id);
    if (!manager || !queuedMessage) {
      return;
    }

    const { text, images, files } = extractQueuedPromptContent(
      queuedMessage.content
    );
    if ((files?.length ?? 0) > 0) {
      const reviewIndex = reviewableQueuedMessages.findIndex(
        (queuedItem) => queuedItem.id === item.id
      );
      setSelectedQueuedMessageIndex(Math.max(0, reviewIndex));
      setQueuedReviewActive(true);
      return;
    }

    try {
      if (!isDaemonQueuedMessageKind(item.kind)) {
        manager.clearQueuedMessage(item.id);
      } else {
        await getTuiDaemonAdapter().resolveQueuedUserMessage({
          sessionId: effectiveSessionId,
          requestId: item.id,
          action: ResolveQueuedUserMessageAction.Delete,
        });
      }
    } catch (error) {
      logWarn('[App] Failed to pull queued message into input', {
        cause: error,
      });
      addEmphemeralSystemMessage('Failed to pull queued message.', {
        visibility: MessageVisibility.UserOnly,
      });
      return;
    }

    const currentDraft = chatDraftRef.current;
    const nextDraft =
      currentDraft.trim().length > 0 && text.trim().length > 0
        ? `${currentDraft}\n\n${text}`
        : currentDraft || text;

    const queuedImages = images ?? [];
    const nextAttachments =
      queuedImages.length > 0
        ? buildChatDraftAttachments({
            images: [
              ...chatDraftAttachmentsRef.current.images,
              ...queuedImages,
            ],
            files: chatDraftAttachmentsRef.current.files,
          })
        : chatDraftAttachmentsRef.current;

    if (!nextDraft.trim() && !hasChatDraftAttachments(nextAttachments)) {
      return;
    }

    restoredQueuedHeadTextRef.current = nextDraft.trim() || null;
    setChatInputValue(nextDraft);
    setChatDraftAttachments(nextAttachments);
    setQueuedReviewActive(false);
  }, [
    effectiveSessionId,
    pullableQueuedMessages,
    getOrCreateSessionQueueManager,
    reviewableQueuedMessages,
    setChatDraftAttachments,
    setChatInputValue,
    addEmphemeralSystemMessage,
  ]);

  const handleResolveQueuedMessage = useCallback(
    async (
      item: (typeof reviewableQueuedMessages)[number],
      action: ResolveQueuedUserMessageAction,
      queuePlacement: QueuePlacement = QueuePlacement.EndOfTurn
    ): Promise<boolean> => {
      if (!effectiveSessionId) {
        return false;
      }

      try {
        if (!isDaemonQueuedMessageKind(item.kind)) {
          const manager = getOrCreateSessionQueueManager(effectiveSessionId);
          const queuedMessage = manager?.getQueuedMessage(item.id);
          if (!manager || !queuedMessage) {
            return true;
          }

          const { text, images, files } = extractQueuedPromptContent(
            queuedMessage.content
          );

          manager.clearQueuedMessage(item.id);
          if (action === ResolveQueuedUserMessageAction.Delete) {
            return true;
          }

          const outcome = await processAndRun(text, images, {
            files,
            queuePlacement,
          });
          if (outcome !== MessageSubmissionOutcome.Accepted) {
            manager.restoreQueuedMessageToFront(queuedMessage);
            return false;
          }

          setQueuedReviewActive(false);
          return true;
        }

        if (action === ResolveQueuedUserMessageAction.UpdateQueue) {
          await getTuiDaemonAdapter().resolveQueuedUserMessage({
            sessionId: effectiveSessionId,
            requestId: item.id,
            action,
            queuePlacement,
          });
        } else {
          await getTuiDaemonAdapter().resolveQueuedUserMessage({
            sessionId: effectiveSessionId,
            requestId: item.id,
            action,
          });
        }
        if (
          action === ResolveQueuedUserMessageAction.UpdateQueue &&
          queuePlacement === QueuePlacement.EndOfTurn
        ) {
          setQueuedReviewActive(false);
        }
        return true;
      } catch (error) {
        logWarn('[App] Failed to resolve queued message', {
          cause: error,
        });
        addEmphemeralSystemMessage('Failed to update queued message.', {
          visibility: MessageVisibility.UserOnly,
        });
        return false;
      }
    },
    [
      effectiveSessionId,
      addEmphemeralSystemMessage,
      getOrCreateSessionQueueManager,
      processAndRun,
    ]
  );

  const handleSendNowSelectedQueuedMessage = useCallback(() => {
    if (!selectedQueuedReviewMessage || queuedReviewResolvingRef.current) {
      return;
    }

    queuedReviewResolvingRef.current = true;
    void handleResolveQueuedMessage(
      selectedQueuedReviewMessage,
      ResolveQueuedUserMessageAction.UpdateQueue,
      QueuePlacement.EndOfTurn
    ).finally(() => {
      queuedReviewResolvingRef.current = false;
    });
  }, [handleResolveQueuedMessage, selectedQueuedReviewMessage]);

  const handleDeleteSelectedQueuedMessage = useCallback(() => {
    if (!selectedQueuedReviewMessage || queuedReviewResolvingRef.current) {
      return;
    }

    queuedReviewResolvingRef.current = true;
    void handleResolveQueuedMessage(
      selectedQueuedReviewMessage,
      ResolveQueuedUserMessageAction.Delete
    )
      .then((success) => {
        if (!success) {
          return;
        }
        if (reviewableQueuedMessages.length <= 1) {
          setQueuedReviewActive(false);
          setSelectedQueuedMessageIndex(0);
          return;
        }
        setSelectedQueuedMessageIndex((current) =>
          Math.min(current, reviewableQueuedMessages.length - 2)
        );
      })
      .finally(() => {
        queuedReviewResolvingRef.current = false;
      });
  }, [
    handleResolveQueuedMessage,
    reviewableQueuedMessages.length,
    selectedQueuedReviewMessage,
  ]);

  const handleClearQueuedMessages = useCallback(async () => {
    if (
      !effectiveSessionId ||
      reviewableQueuedMessages.length === 0 ||
      queuedReviewResolvingRef.current
    ) {
      return;
    }

    queuedReviewResolvingRef.current = true;
    const manager = getOrCreateSessionQueueManager(effectiveSessionId);
    try {
      const localKindsToClear = new Set<QueuedUserMessageKind>();
      const daemonDeletePromises: Promise<void>[] = [];
      for (const item of reviewableQueuedMessages) {
        if (!isDaemonQueuedMessageKind(item.kind)) {
          localKindsToClear.add(item.kind);
          continue;
        }

        daemonDeletePromises.push(
          getTuiDaemonAdapter().resolveQueuedUserMessage({
            sessionId: effectiveSessionId,
            requestId: item.id,
            action: ResolveQueuedUserMessageAction.Delete,
          })
        );
      }

      if (localKindsToClear.size > 0) {
        manager?.clearQueuedMessages(Array.from(localKindsToClear));
      }

      const results = await Promise.allSettled(daemonDeletePromises);
      const rejection = results.find(
        (result): result is PromiseRejectedResult =>
          result.status === 'rejected'
      );
      if (rejection) {
        throw rejection.reason instanceof Error
          ? rejection.reason
          : new Error(String(rejection.reason));
      }

      setQueuedReviewActive(false);
      setSelectedQueuedMessageIndex(0);
    } catch (error) {
      logWarn('[App] Failed to clear queued messages', {
        cause: error,
      });
      addEmphemeralSystemMessage('Failed to clear queued messages.', {
        visibility: MessageVisibility.UserOnly,
      });
    } finally {
      queuedReviewResolvingRef.current = false;
    }
  }, [
    effectiveSessionId,
    reviewableQueuedMessages,
    getOrCreateSessionQueueManager,
    addEmphemeralSystemMessage,
  ]);

  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent) => {
      if (!queuedReviewInputActive) {
        return;
      }

      if (
        matchKeyboardChord(event, 'ctrl-r') ||
        matchKeyboardChord(event, 'escape')
      ) {
        setQueuedReviewActive(false);
        return;
      }

      if (isKey(event, NamedKey.UpArrow)) {
        setSelectedQueuedMessageIndex((current) => Math.max(0, current - 1));
        return;
      }

      if (isKey(event, NamedKey.DownArrow)) {
        setSelectedQueuedMessageIndex((current) =>
          Math.min(reviewableQueuedMessages.length - 1, current + 1)
        );
        return;
      }

      if (matchKeyboardChord(event, 'ctrl-d')) {
        handleDeleteSelectedQueuedMessage();
        return;
      }

      if (isKey(event, NamedKey.Return)) {
        handleSendNowSelectedQueuedMessage();
      }
    };

    keypressProvider.subscribe(handler);
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [
    handleDeleteSelectedQueuedMessage,
    handleSendNowSelectedQueuedMessage,
    keypressProvider,
    queuedReviewInputActive,
    reviewableQueuedMessages.length,
  ]);

  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent) => {
      if (
        !matchKeyboardChord(event, 'ctrl-x') ||
        reviewableQueuedMessages.length === 0 ||
        isBlockingSurfaceActive ||
        composerFocusAway ||
        commandMenuVisible
      ) {
        return;
      }

      void handleClearQueuedMessages();
    };

    keypressProvider.subscribe(handler);
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [
    composerFocusAway,
    commandMenuVisible,
    handleClearQueuedMessages,
    isBlockingSurfaceActive,
    keypressProvider,
    reviewableQueuedMessages.length,
  ]);

  const {
    localPausedAutoDrainArmedRef,
    hasLocalDeferredQueuedMessages,
    hasLocalPausedAfterEscQueuedMessages,
    shouldBlockForLocalPausedAfterEscQueuedMessages,
  } = useQueuedMessageDrain({
    sessionMessageCountRef,
    chatDraftRef,
    chatDraftAttachmentsRef,
    getOrCreateSessionQueueManager,
    processAndRun,
    setQueuedReviewActive,
    effectiveSessionId,
    sessionStatus,
    isCancelling,
    ssmQueuedMessages,
    sessionMessages,
    queuedReviewActive,
  });

  const handleInterrupt = useCallback(async () => {
    const queuedMessagesAtInterrupt = effectiveSessionId
      ? (getOrCreateSessionQueueManager(
          effectiveSessionId
        )?.getQueuedMessages() ?? [])
      : [];
    const shouldRestoreLocalPausedHead =
      shouldRestoreLocalPausedQueuedHeadAfterInterrupt(
        queuedMessagesAtInterrupt
      );

    try {
      if (sessionStatus !== AgentStatusState.Idle) {
        escInterruptRequestedRef.current = true;
      }
      // Use stopAgentWithTimeout which already handles duplicate prevention and timeout.
      // The daemon drains queued messages and emits QUEUED_MESSAGES_DISCARDED;
      // the listener below fills the chat input with the discarded text.
      await stopAgentWithTimeout(2000);
    } catch (error) {
      escInterruptRequestedRef.current = false;
      logWarn('[App] Error during interruption', { cause: error });
    } finally {
      if (shouldRestoreLocalPausedHead && effectiveSessionId) {
        restoreLocalPausedQueuedHead(effectiveSessionId);
      }
    }
  }, [
    effectiveSessionId,
    getOrCreateSessionQueueManager,
    restoreLocalPausedQueuedHead,
    sessionStatus,
    stopAgentWithTimeout,
  ]);

  const handleCancelTool = useCallback((toolId: string) => {
    void (async () => {
      await processTracker.killToolProcesses(toolId, 'SIGTERM');
      await getTerminalService().killByToolId(toolId);
      // Tool error state is set by the daemon via TOOL_RESULT notification
      // with isError: true when the tool execution is interrupted.
    })();
  }, []);

  const getStoreMessagesForRewind = useCallback(
    (sessionId: string): FactoryDroidMessage[] => {
      try {
        const adapter = getTuiDaemonAdapter();
        const ssm = adapter.getSessionStateManager();
        const mgr = ssm.getSessionManager(sessionId);
        return mgr?.getStore().getMessages() ?? [];
      } catch (error) {
        logWarn('[App] Failed to get session messages for rewind', {
          error,
        });
        return [];
      }
    },
    []
  );

  const getFullHistoryForRewind = useCallback(async (): Promise<
    FactoryDroidMessage[]
  > => {
    // Read session ID directly from SessionService to avoid stale closures.
    // This function is captured by processAndRun which has incomplete deps.
    const sessionService = getSessionService();
    return loadRewindHistory({
      sessionId: sessionService.getCurrentSessionId(),
      getStoreMessages: getStoreMessagesForRewind,
      // A droid on another machine has no session file here.
      getPersistedMessageEvents: (sessionId) =>
        getTuiDaemonAdapter().getRemoteDroidMachineId(sessionId)
          ? Promise.resolve([])
          : sessionService.getAllMessageEvents(sessionId),
      onPersistedReadError: (error) => {
        logWarn('[App] Failed to load persisted session history for rewind', {
          error,
        });
      },
    });
  }, [getStoreMessagesForRewind]);

  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent) => {
      if (!matchKeyboardChord(event, 'auto-compaction-toggle')) {
        return;
      }

      if (isBlockingSurfaceActive || commandMenuVisible) {
        return;
      }

      const nextEnabled = !compactionThresholdCheckEnabled;
      void (async () => {
        await updateSettings({ compactionThresholdCheckEnabled: nextEnabled });
      })();
    };

    keypressProvider.subscribe(handler);
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [
    compactionThresholdCheckEnabled,
    isBlockingSurfaceActive,
    commandMenuVisible,
    keypressProvider,
    updateSettings,
  ]);

  const handleOpenRewindMenu = useCallback(async (): Promise<boolean> => {
    // Read working state directly from SSM to avoid stale closure issues
    // (processAndRun may capture an old handleOpenRewindMenu reference).
    const currentSessionId = getSessionService().getCurrentSessionId();
    if (currentSessionId) {
      try {
        const adapter = getTuiDaemonAdapter();
        const ssm = adapter.getSessionStateManager();
        const mgr = ssm.getSessionManager(currentSessionId);
        if (mgr && mgr.getDroidWorkingState() !== DroidWorkingState.Idle) {
          return false;
        }
      } catch (error) {
        logWarn('[App] Failed to read session state for rewind gate', {
          cause: error,
        });
      }
    }

    if (
      pendingConfirmation ||
      // Live read (not last-render `activePane` state): a busy `/rewind` accepted
      // via the confirm-interrupt dialog closes that pane and dispatches this
      // open in the same tick, so only the ref reflects the now-free slot.
      paneController.getActivePane() !== null ||
      (showCompactConfirm && !isCompactProcessing) ||
      isRewindProcessing
    ) {
      return false;
    }

    const fullHistory = await getFullHistoryForRewind();
    const options = fullHistory
      .map((message, index) => {
        if (!isVisibleUserMessage(message)) {
          return null;
        }

        const messageText = extractTextFromLLMMessage(message);
        const preview = createRewindPreview(messageText);

        if (!preview) {
          return null;
        }

        return {
          messageId: message.id,
          preview,
          historyIndex: index,
        } satisfies RewindOption;
      })
      .filter((option): option is RewindOption => option !== null)
      .reverse(); // Show newest messages first

    if (options.length === 0) {
      addEmphemeralSystemMessage(
        getI18n().t('common:appMessages.noPreviousMessages'),
        {
          messageType: MessageType.Text,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return false;
    }

    paneController.openPane({
      kind: PaneKind.Rewind,
      payload: { options } satisfies RewindPanePayload,
    });
    return true;
  }, [
    pendingConfirmation,
    paneController,
    showCompactConfirm,
    isCompactProcessing,
    isRewindProcessing,
    getFullHistoryForRewind,
    addEmphemeralSystemMessage,
  ]);
  handleOpenRewindMenuRef.current = handleOpenRewindMenu;

  const handleOpenCopySelector = useCallback((): boolean => {
    if (
      pendingConfirmation ||
      paneController.activePane !== null ||
      showCompactConfirm ||
      fileRestoreData
    ) {
      return false;
    }

    const history = getConversationHistoryForCopy();
    const turns = buildConversationTurns(history);
    const hasLastAssistant =
      findLastTextByRole(history, MessageRole.Assistant) !== null;
    const hasLastUser = findLastTextByRole(history, MessageRole.User) !== null;
    const sessionId = getSessionService().getCurrentSessionId();

    if (!hasLastAssistant && !hasLastUser && !sessionId && turns.length === 0) {
      return false;
    }

    copySelectorContextRef.current = { turns, sessionId };
    paneController.openPane({
      kind: PaneKind.Copy,
      payload: {
        turns,
        hasLastAssistant,
        hasLastUser,
        hasSessionId: !!sessionId,
      } satisfies CopyPanePayload,
    });
    return true;
  }, [
    pendingConfirmation,
    paneController,
    showCompactConfirm,
    fileRestoreData,
  ]);
  handleOpenCopySelectorRef.current = handleOpenCopySelector;

  const handleCopySelectorSelect = useCallback(
    async (selection: CopySelectorSelection) => {
      const data = copySelectorContextRef.current;
      copySelectorContextRef.current = null;
      if (!data) return;

      let textToCopy: string | null = null;
      const history = getConversationHistoryForCopy();

      if (selection.kind === CopySelectionKind.Quick) {
        switch (selection.quickItem) {
          case CopyQuickItem.LastAssistant:
            textToCopy = findLastTextByRole(history, MessageRole.Assistant);
            break;
          case CopyQuickItem.LastUser:
            textToCopy = findLastTextByRole(history, MessageRole.User);
            break;
          case CopyQuickItem.SessionId:
            textToCopy = data.sessionId;
            break;
          case CopyQuickItem.FullTranscript: {
            // Read the full transcript from disk so compaction-hidden turns are
            // included even though the in-memory store prunes pre-cutoff
            // messages under CLI progressive rendering.
            const fullHistory = await loadFullConversationHistoryForCopy();
            const allTurns = buildConversationTurns(fullHistory);
            if (allTurns.length > 0) {
              textToCopy = formatTurnRangeTranscript(
                allTurns,
                allTurns[0].turnNumber,
                allTurns[allTurns.length - 1].turnNumber
              );
            }
            break;
          }
          default:
            break;
        }
      } else if (
        selection.kind === CopySelectionKind.Range &&
        selection.rangeStart != null &&
        selection.rangeEnd != null
      ) {
        textToCopy = formatTurnRangeTranscript(
          data.turns,
          selection.rangeStart,
          selection.rangeEnd
        );
      }

      if (!textToCopy) {
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.copy.noContent'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return;
      }

      const copied = await copyToClipboard(textToCopy);
      if (!copied) {
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.copy.clipboardFailed'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return;
      }

      const lineCount = countLines(textToCopy);
      addEmphemeralSystemMessage(
        getI18n().t('commands:slashMessages.copy.copied', {
          count: lineCount,
        }),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
    },
    [addEmphemeralSystemMessage]
  );

  const isChatInputFocused =
    !(isBlockingSurfaceActive || composerFocusAway) &&
    !bashMode.isExecuting &&
    !isCancelling &&
    !queuedReviewModeActive;

  const hasEagerlyCreatedDaemonSession = useRef(false);
  const resumeSession = useCallback(
    async ({
      sessionId,
      isInitialResume = false,
      skipDaemonEnsure = false,
      skipScheduledTaskLeaveWarning = false,
      scheduledTaskLeaveActionKey = 'session-switch',
      scheduledTaskLeaveRepeatInstruction = 'Select this session again to switch.',
    }: {
      sessionId: string;
      isInitialResume?: boolean;
      skipDaemonEnsure?: boolean;
      skipScheduledTaskLeaveWarning?: boolean;
      scheduledTaskLeaveActionKey?: string;
      scheduledTaskLeaveRepeatInstruction?: string;
    }): Promise<boolean> => {
      if (
        !skipScheduledTaskLeaveWarning &&
        !confirmScheduledTaskLeave({
          actionKey: scheduledTaskLeaveActionKey,
          repeatInstruction: scheduledTaskLeaveRepeatInstruction,
          targetSessionId: sessionId,
        })
      ) {
        return false;
      }
      if (!(await requestSessionFolderTrust(sessionId))) return false;
      resetTranscriptHistory();

      // Resume owns initialization before publishing the selected session ID.
      // The startup picker has no resume prop to gate eager creation.
      hasEagerlyCreatedDaemonSession.current = true;

      if (paneControllerRef.current.activePane?.kind === PaneKind.Tree) {
        paneControllerRef.current.closePane(PaneCloseReason.Programmatic);
      }

      // Cancel any pending UI expansion from a previous session load
      if (expandUiTimeoutRef.current) {
        clearTimeout(expandUiTimeoutRef.current);
        expandUiTimeoutRef.current = null;
      }

      const cwdBeforeSwitch = getAgentWorkingDirectory();

      // Load session via SessionController (updates React state, changes to session's directory automatically)
      const session = await loadSessionViaController({
        sessionId,
      });

      const effectiveCwd = session.cwd;
      const didChangeDirectory =
        effectiveCwd !== undefined && effectiveCwd !== cwdBeforeSwitch;
      loadSession({
        id: session.sessionId,
        messages: session.messages,
        uiRenderCutoffMessageId: session.uiRenderCutoffMessageId,
      });

      if (session.wasTruncatedAtCompaction) {
        const adapter = getTuiDaemonAdapter();
        const ssm = adapter.getSessionStateManager();
        const mgr = ssm.getSessionManager(sessionId);
        if (mgr) {
          const id = generateUUID();
          // Use createdAt=0 so this sorts before all real messages
          mgr.addOptimisticMessage(id, {
            id: `system-${id}`,
            role: ProtocolMessageRole.System,
            content: [
              {
                type: MessageContentBlockType.Text,
                text: getI18n().t(
                  'common:appMessages.restoredSincePreviousCompressionCheckpoint'
                ),
              },
            ],
            createdAt: 0,
            updatedAt: 0,
            visibility: MessageVisibility.UserOnly,
          });
        }
      }

      // Eagerly load the session in the daemon now that SSM state is populated.
      // loadSession() above defers the daemon spawn to avoid races during
      // initial render; trigger it here so the child process is ready for
      // operations like rewind that call daemon RPCs directly.
      // This is not awaited as it takes longer and we don't want to block
      // the UI
      if (!skipDaemonEnsure) {
        // Pending elicitation auto-resume is handled daemon-side on loadSession.
        void ensureDaemonSession().catch((error) => {
          logException(error, 'Error ensuring daemon session after resume');
          addEmphemeralSystemMessage(
            getI18n().t('common:appMessages.errorLoadingSession', {
              error: error instanceof Error ? error.message : String(error),
            })
          );
        });
      }

      if (!isInitialResume) {
        setTimeout(() => {
          redrawSession();
        }, 25);
      }

      // Progressively load older messages after initial fast render (doubling)
      const scheduleExpansion = (): void => {
        expandUiTimeoutRef.current = setTimeout(() => {
          const expansionSessionId = getSessionService().getCurrentSessionId();
          if (expansionSessionId !== sessionId) {
            expandUiTimeoutRef.current = null;
            return;
          }

          const adapter = getTuiDaemonAdapter();
          const mssm = adapter.getSessionStateManager();
          const mgr = mssm.getSessionManager(sessionId);
          if (!mgr) {
            scheduleExpansion();
            return;
          }

          const hasMore = mgr.expandUiMessages();
          if (hasMore) {
            scheduleExpansion();
          } else {
            expandUiTimeoutRef.current = null;
          }
        }, 100);
      };
      scheduleExpansion();

      if (didChangeDirectory) {
        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.restoredWorkingDir', {
            dir: effectiveCwd,
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      }

      logInfo('[Session] Changed directory on session load', {
        sessionId,
        after: effectiveCwd,
      });
      return true;
    },
    [
      confirmScheduledTaskLeave,
      ensureDaemonSession,
      loadSession,
      loadSessionViaController,
      addEmphemeralSystemMessage,
      requestSessionFolderTrust,
      resetTranscriptHistory,
      runAgent,
    ]
  );

  // ── Droids view ──
  // A Missions 1.0 mission on this machine runs in the session on screen. A
  // remote droid's mission runs on its own machine, and a Missions 2.0 lead
  // keeps running when the user switches away, as a droid does.
  const missionHoldsScreen =
    remoteSessionId === null &&
    !isMissionV2 &&
    interactionMode === DroidInteractionMode.Mission;
  // The mission readiness spinner replaces both the chat input and any
  // pending prompt while it is up.
  const canOpenDroidsView =
    droidsViewEnabled &&
    showChatScreen &&
    !isNonPromptBlockingSurfaceActive &&
    !composerFocusAway &&
    !bashMode.isActive &&
    !missionHoldsScreen &&
    !missionGateEvaluating;
  // The prompt replaces the chat input, so the input's ← and Alt/Option+S
  // routes are gone while it is up.
  const canOpenDroidsViewFromPrompt =
    canOpenDroidsView && isSessionPromptActive;
  const droidsNeedingAttention = droidsViewEnabled
    ? (droidsView.sections
        .find((section) => section.group === DroidGroup.NeedsAttention)
        ?.nodes.filter((node) => node.droid.sessionId !== effectiveSessionId)
        .length ?? 0)
    : 0;
  const unseenDroidCount =
    droidsView.unseenIds.size -
    (effectiveSessionId && droidsView.unseenIds.has(effectiveSessionId)
      ? 1
      : 0);
  const onScreenDroidActivityAt = useMemo(
    () =>
      effectiveSessionId
        ? droidsView.droids.find(
            (droid) => droid.sessionId === effectiveSessionId
          )?.lastActivityAt
        : undefined,
    [droidsView.droids, effectiveSessionId]
  );
  const { markSeen: markDroidSeen } = droidsView;
  // Other screens, such as the plan or the Droids view, replace the
  // conversation while its droid keeps working.
  const conversationOnScreen =
    (showChatScreen || showDetailedTranscript) && !cwdTrustPrompt;
  // The conversation on screen stays seen, and leaving it counts as seeing
  // it then.
  useEffect(() => {
    if (
      !conversationOnScreen ||
      !effectiveSessionId ||
      onScreenDroidActivityAt === undefined
    ) {
      return undefined;
    }
    markDroidSeen(effectiveSessionId, onScreenDroidActivityAt);
    return () => markDroidSeen(effectiveSessionId, onScreenDroidActivityAt);
  }, [
    conversationOnScreen,
    effectiveSessionId,
    onScreenDroidActivityAt,
    markDroidSeen,
  ]);

  const showRemoteBashNotice = useCallback(() => {
    const remote = remoteDroidRef.current;
    if (!remote) return;
    addEmphemeralSystemMessage(
      getI18n().t('common:droidsView.remoteBashOff', {
        machine: remote.machine,
      }),
      {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      }
    );
  }, [addEmphemeralSystemMessage]);

  // A mission's participants enter at its lead, listed even before the
  // mission's agents are.
  const droidsViewEntryId =
    missionRosterModel?.identity?.missionId ?? effectiveSessionId;
  const openDroidsView = useCallback(
    (options?: DroidsViewEntryOptions) => {
      droidsView.enter(getAgentWorkingDirectory(), droidsViewEntryId, options);
      clearInkTerminalForSurfaceHandoff();
      if (openListScreen('droidsView')) {
        setTerminalTabScreenTitle(getI18n().t('common:droidsView.title'));
      }
    },
    [
      clearInkTerminalForSurfaceHandoff,
      droidsView,
      droidsViewEntryId,
      openListScreen,
    ]
  );
  const handleOpenDroidsView = useCallback(
    (options?: DroidsViewEntryOptions) => {
      if (canOpenDroidsView) openDroidsView(options);
    },
    [canOpenDroidsView, openDroidsView]
  );

  // System layer: the prompts' own handlers and text inputs would otherwise
  // read the chord first (macOS Option+S arrives as `ß`). Scoped to the
  // prompt being on screen, never while a local Mission holds the screen, so
  // other surfaces keep Alt/Option+S for themselves.
  useKeypressHandler(
    (event) => {
      if (!matchKeyboardChord(event, 'droids-view-toggle')) {
        return false;
      }
      handleOpenDroidsView();
      return true;
    },
    { isActive: canOpenDroidsViewFromPrompt, layer: KeypressLayer.System }
  );
  const droidsViewPromptHint = canOpenDroidsViewFromPrompt ? (
    <Box marginTop={1}>
      <Text color={COLORS.text.muted}>
        {getI18n().t('common:droidsView.footerHint', {
          key: formatChordLabelForFooter(
            getKeyboardChords().droidsViewToggle.label
          ),
        })}
      </Text>
    </Box>
  ) : null;

  const handleCloseDroidsView = useCallback(() => {
    closeListScreen('droidsView');
    setTerminalTabScreenTitle(null);
    redrawSession();
  }, [closeListScreen, redrawSession]);

  const openDroidsViewHelp = useCallback(() => {
    paneController.openPane({
      kind: PaneKind.Shortcuts,
      payload: {
        interactionMode: droidsView.context?.interactionMode,
        autonomyLevel: droidsView.context?.autonomyLevel,
      },
    });
  }, [droidsView.context, paneController]);

  const restoreConversationDraft = useCallback(
    (sessionId: string) => {
      const saved = droidsView.conversationDrafts.current.get(sessionId);
      droidsView.conversationDrafts.current.delete(sessionId);
      setChatInputValue(saved?.text ?? '', { updateInput: false });
      chatCursorPositionRef.current = saved?.cursor ?? 0;
      const attachments =
        saved?.attachments ?? createEmptyChatDraftAttachments();
      // The next droid switch may save the draft before React applies the
      // state update, so the ref changes now, like the text and cursor refs.
      chatDraftAttachmentsRef.current = attachments;
      setChatDraftAttachments(attachments);
      // Saved conversation drafts do not carry pastes; the current ones
      // belong to the conversation being left.
      chatDraftPastedBlocksRef.current = new Map();
    },
    [droidsView, setChatDraftAttachments, setChatInputValue]
  );

  const droidScreenSwitches = droidsView.screenSwitches;
  /**
   * Loads a session and puts it on screen. `beforeShow` runs once its
   * machine has loaded it; when it resolves false the session stays loaded
   * but off screen, and this resolves false. `onShow` runs once this TUI
   * has loaded it too, right before the screen switches.
   */
  const showDroidSession = useCallback(
    async (
      sessionId: string,
      beforeShow: () => Promise<boolean> = () => Promise.resolve(true),
      onShow: () => void = () => {}
    ): Promise<boolean> => {
      const adapter = getTuiDaemonAdapter();
      const machineId = adapter.getRemoteDroidMachineId(sessionId);
      if (machineId) {
        let reloadedSnapshot: LoadSessionResult | undefined;
        const remoteSnapshot = await adapter.loadRemoteDroidSession({
          sessionId,
          machineId,
          pendingLoad: getRemoteSessionWarmer().getLoad(sessionId),
          connectMachine: () => getMachineInventory().getController(machineId),
          onReloaded: (reloaded) => {
            // A reload held back while this switch waits for the screen
            // still opens the droid below.
            reloadedSnapshot = reloaded;
            // Applied at once, and only while the session is on screen and no
            // switch runs, so a reload never takes the screen back.
            // The reload loads the conversation history itself.
            const reloadedSession = reloadRemoteSession(
              sessionId,
              reloaded,
              () => !droidScreenSwitches.isSwitching()
            );
            // Leaving transcript history redraws, so the live transcript
            // does not print below the history surface.
            if (reloadedSession) exitTranscriptHistoryToLiveChat();
          },
        });
        if (!(await beforeShow())) return false;
        const session = await loadSessionViaController({
          sessionId,
          remoteSnapshot: reloadedSnapshot ?? remoteSnapshot,
        });
        onShow();
        resetTranscriptHistory();
        loadConversationHistory(session.messages);
        attachDroidSession(sessionId);
        refreshRemoteSkills(sessionId);
        return true;
      }
      // Retention may have closed a Ready droid; load it back first.
      if (!adapter.getSessionStateManager().getSessionManager(sessionId)) {
        if (!(await requestSessionFolderTrust(sessionId))) return false;
        await adapter.loadSession({ sessionId, sessionOriginHint: undefined });
      }
      if (!(await beforeShow())) return false;
      const session = await loadSessionViaController({
        sessionId,
        displayOnly: true,
      });
      onShow();
      resetTranscriptHistory();
      loadConversationHistory(session.messages ?? []);
      attachDroidSession(sessionId);
      return true;
    },
    [
      attachDroidSession,
      droidScreenSwitches,
      exitTranscriptHistoryToLiveChat,
      loadSessionViaController,
      refreshRemoteSkills,
      reloadRemoteSession,
      requestSessionFolderTrust,
      resetTranscriptHistory,
    ]
  );
  showDroidSessionRef.current = showDroidSession;

  /**
   * Makes a session the conversation on screen. The session that was on
   * screen keeps running and keeps its draft for when the user comes back.
   * `prepare` runs first, such as to connect to its machine. Resolves true
   * once the session is on screen; `onFailed` hears why it isn't. When
   * `stillWanted` returns false before the session loads, or a later switch
   * started, the screen and the draft stay as they are and this resolves
   * false.
   */
  const switchToSession = useCallback(
    (
      sessionId: string,
      onFailed: (error: unknown) => void,
      prepare?: DroidSwitchPreparation,
      stillWanted?: () => boolean
    ): Promise<boolean> =>
      droidScreenSwitches.switchTo({
        sessionId,
        prepare,
        getCurrentSessionId: () => getSessionService().getCurrentSessionId(),
        show: showDroidSession,
        saveDraft: (previousId) => {
          droidsView.conversationDrafts.current.set(previousId, {
            text: chatDraftRef.current,
            cursor: chatCursorPositionRef.current,
            attachments: chatDraftAttachmentsRef.current,
          });
        },
        restoreDraft: restoreConversationDraft,
        onFailed,
        stillWanted,
      }),
    [
      droidScreenSwitches,
      droidsView,
      restoreConversationDraft,
      showDroidSession,
    ]
  );

  /** Opens a droid from the Droids view, which closes once it is on screen. */
  const openDroid = useCallback(
    async (
      sessionId: string,
      prepare?: DroidSwitchPreparation,
      onFailed?: (error: unknown) => void
    ): Promise<boolean> => {
      const opened = await switchToSession(
        sessionId,
        (error) => {
          droidsView.setFeedback(
            getI18n().t('common:droidsView.openFailed', {
              error: error instanceof Error ? error.message : String(error),
            })
          );
          onFailed?.(error);
        },
        prepare
      );
      // A newer pick closes the view once it opens, so the composer mounts
      // with the draft of the droid that ends up on screen. After Esc stopped
      // a newer pick, the view stays open.
      if (opened && !droidScreenSwitches.isLastOpenSuperseded()) {
        handleCloseDroidsView();
      }
      return opened;
    },
    [droidScreenSwitches, droidsView, handleCloseDroidsView, switchToSession]
  );

  /**
   * Closes the Droids view other than by opening a droid. Picks still
   * switching are dropped and a switch already taking the screen finishes
   * first, so no switch hands the screen over to the mounted composer.
   */
  const leaveDroidsView = useCallback(async () => {
    await droidScreenSwitches.abandonPicks();
    handleCloseDroidsView();
  }, [droidScreenSwitches, handleCloseDroidsView]);

  /**
   * Opens a session on a remote droid's machine, such as a mission or an
   * automation run listed there, as a droid on that machine.
   */
  const openRemoteMachineSession = useCallback(
    async (
      machineId: string,
      session: RemoteMissionSession
    ): Promise<boolean> => {
      const adapter = getTuiDaemonAdapter();
      if (!adapter.ownsDroid(session.sessionId)) {
        // No list placed this session, so it lists as started now.
        const openedAt = Date.now();
        adapter.joinDroid({
          sessionId: session.sessionId,
          parentSessionId: null,
          cwd: session.cwd ?? '',
          machineId,
          title: session.title ?? '',
          lastActivityAt: openedAt,
          joinOrdinal: openedAt,
        });
      }
      if (await openDroid(session.sessionId)) return true;
      // A pick that came meanwhile may still open it.
      if (!droidScreenSwitches.isShownOrPending(session.sessionId)) {
        adapter.forgetJoinedDroid(session.sessionId);
      }
      return false;
    },
    [droidScreenSwitches, openDroid]
  );

  const handleRemoteMissionOpen = useCallback(
    (remote: RemoteMissionsMachine, mission: RemoteMissionSession) => {
      setMissionsMenuData(null);
      void openRemoteMachineSession(remote.machineId, mission).then(
        (opened) => {
          if (opened) return;
          addEmphemeralSystemMessage(
            getI18n().t('common:missions.remoteOpenFailed', {
              machine: remote.machine,
            }),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
        }
      );
    },
    [openRemoteMachineSession, addEmphemeralSystemMessage]
  );

  // ── Mission roster ──
  /**
   * Closes the pane. The chat replays its transcript when `switched` put
   * another session on screen: Static only appends, so without a replay the
   * new session's rows land under the old ones while a turn streams.
   */
  const closeMissionRoster = useCallback(
    (switched = false) => {
      if (
        paneControllerRef.current.getActivePane()?.kind ===
        PaneKind.MissionRoster
      ) {
        paneControllerRef.current.closePane(PaneCloseReason.Programmatic);
      }
      if (switched) redrawSession();
    },
    [redrawSession]
  );

  const missionRoster = useMissionV2Navigation({
    model: rosterModel,
    currentSessionId: effectiveSessionId,
    switchToSession,
    isNewestPickPending: () => droidScreenSwitches.isNewestPickPending(),
    registerSession: (sessionId, machineId) =>
      getTuiDaemonAdapter().registerMissionSession(sessionId, machineId),
    connectMachine: droidsView.connectMachine,
    templateNames: droidsView.templateNames,
    loadTemplates: droidsView.loadTemplates,
    onOpened: closeMissionRoster,
  });
  const hasMissionRoster = missionRoster.model !== null;

  // However the roster closes, Esc or a surface taking the pane's place, an
  // open still connecting must not switch the screen afterwards.
  const missionRosterShown =
    paneController.activePane?.kind === PaneKind.MissionRoster;
  const cancelMissionRosterOpen = missionRoster.cancel;
  useEffect(() => {
    if (!missionRosterShown) cancelMissionRosterOpen();
  }, [missionRosterShown, cancelMissionRosterOpen]);

  // The roster belongs to the session on screen: it goes when the session
  // leaves the mission, missions_v2 turns off, or the session on screen has
  // no subagents.
  useEffect(() => {
    if (!hasMissionRoster) closeMissionRoster();
  }, [hasMissionRoster, closeMissionRoster]);

  // The pane can show over the chat; it opens from the composer only, and
  // only while the line under the composer lists someone to open.
  const canShowMissionRosterPane =
    missionRoster.model !== null &&
    showsMissionRosterLine(missionRoster.model) &&
    showChatScreen &&
    !isBlockingSurfaceActive &&
    !bashMode.isActive;
  const canOpenMissionRoster = canShowMissionRosterPane && !composerFocusAway;

  /** Alt+S in the pane: the Droids view takes its place. */
  const handleOpenDroidsViewFromRoster = useCallback(() => {
    paneControllerRef.current.closePane(PaneCloseReason.Programmatic);
    openDroidsView({ expandMission: true });
  }, [openDroidsView]);

  /** ↓ from the composer; `keepSelection` comes back up from below the pane. */
  const handleOpenMissionRosterPane = useCallback(
    (keepSelection = false) => {
      if (!hasMissionRoster) return;
      if (!keepSelection) missionRoster.prepare();
      setComposerFocus(ComposerFocusTarget.Composer);
      paneController.openPane({ kind: PaneKind.MissionRoster });
    },
    [hasMissionRoster, missionRoster, paneController]
  );

  /** ↓ past the pane's last row moves on to the background tasks. */
  const handleMissionRosterPastEnd = useCallback(() => {
    if (!hasBackgroundTasks) return;
    paneControllerRef.current.closePane(PaneCloseReason.Programmatic);
    setComposerFocus(ComposerFocusTarget.BackgroundTasks);
  }, [hasBackgroundTasks]);

  const composerNavigation = getComposerNavigation({
    canOpenRoster: canOpenMissionRoster,
    droidsViewEnabled,
    canOpenDroidsView,
  });
  const composerNavigationHandlers: Record<
    ComposerNavigationAction,
    (() => void) | undefined
  > = {
    [ComposerNavigationAction.None]: undefined,
    [ComposerNavigationAction.OpenDroidsView]: handleOpenDroidsView,
    [ComposerNavigationAction.OpenMissionRosterPane]: () =>
      handleOpenMissionRosterPane(),
    [ComposerNavigationAction.FocusBackgroundTasks]: () =>
      setComposerFocus(ComposerFocusTarget.BackgroundTasks),
  };
  const chatDraftEmpty =
    isChatDraftTextEmpty && !hasChatDraftAttachments(chatDraftAttachments);
  // The footer names ← on an empty prompt and Alt/Option+S otherwise.
  const footerKeyOpensDroidsView =
    canOpenDroidsView &&
    composerNavigation[chatDraftEmpty ? 'emptyLeft' : 'droidsViewShortcut'] ===
      ComposerNavigationAction.OpenDroidsView;

  // Handle spec approval with new-session handoff directly from the confirmation UI.
  // Same pattern as compactToNewSession / createSkillSession: stop the agent,
  // save the spec, create a new session, and start the agent there.
  const handleSpecNewSessionHandoff = useCallback(
    (payload: ApprovedSpecNewSessionPayload) => {
      if (
        !confirmScheduledTaskLeave({
          actionKey: 'spec-new-session-handoff',
          repeatInstruction:
            'Approve the spec again to launch it in a new session.',
        })
      ) {
        return;
      }

      specHandoffInProgressRef.current = true;
      void (async () => {
        try {
          // 1. Stop the running agent (resolves pending confirmation by cancelling)
          await stopAgentWithTimeout(2000);

          // 2. Save spec file
          const filePath = await saveSpecFile(payload.plan, payload.title);

          // 3. Create new session via SessionController
          const { newSessionId, handoff } = await createSpecHandoffSession({
            ...payload,
            filePath,
          });

          // 4. Resume session (handles all session switching, SSM population, cwd changes)
          await resumeSession({
            sessionId: newSessionId,
            skipDaemonEnsure: true,
            skipScheduledTaskLeaveWarning: true,
          });

          // 5. Initialize daemon session (closes old, spawns new droid process)
          await initializeDaemonSession(newSessionId);

          // 6. Show opening line and run agent
          redrawSession();
          addEmphemeralSystemMessage(handoff.openingLine, {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          });
          specHandoffInProgressRef.current = false;
          void runAgent({ message: handoff.userMessage });
        } catch (error) {
          logException(error, 'Error launching approved spec in new session');
          addEmphemeralSystemMessage(
            error instanceof Error
              ? `Approved spec handoff failed: ${error.message}`
              : 'Approved spec handoff failed.',
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
        } finally {
          specHandoffInProgressRef.current = false;
        }
      })();
    },
    [
      stopAgentWithTimeout,
      confirmScheduledTaskLeave,
      resumeSession,
      initializeDaemonSession,
      addEmphemeralSystemMessage,
      runAgent,
      redrawSession,
    ]
  );

  // Register editor suspend/resume callbacks and sync with keypress provider
  useEffect(() => {
    const editorService = getEditorService();

    editorService.registerCallbacks({
      onSuspend: async () => {
        // IMPORTANT: Turn off raw mode and pause stdin synchronously BEFORE state updates
        // This prevents vim from swallowing input characters
        setRawMode(false);
        if (!stdin.isPaused()) {
          stdin.pause();
        }
        setIsTUISuspended(true);
        await keypressProvider?.setEnabledAndWait?.(false);
      },
      onResume: async () => {
        await keypressProvider?.setEnabledAndWait?.(true);
        restoreInteractiveTerminalState({ setRawMode });
        stdin.resume();
        setIsTUISuspended(false);

        // Redraw session after a brief delay to ensure everything is rendered properly
        setTimeout(() => {
          redrawSession();
        }, 50);
      },
    });
  }, [keypressProvider, stdin, redrawSession, setRawMode]);

  // Handle a local resume prop for CLI --resume flag
  const hasResumedSession = useRef(false);
  // An inline prompt submitted before resume hydration would create a fresh
  // daemon session for the resumed id and wipe its history.
  const [initialResumeSettled, setInitialResumeSettled] =
    useState(!resumeSessionId);
  useEffect(() => {
    if (resumeSessionId && !hasResumedSession.current) {
      hasResumedSession.current = true;
      void (async () => {
        // Pass true to indicate this is initial resume - session already loaded by index.ts
        try {
          await resumeSession({
            sessionId: resumeSessionId,
            isInitialResume: true,
          });
        } catch (error) {
          logException(error, 'Failed to resume session at startup');
          addEmphemeralSystemMessage(
            getI18n().t('commands:slashMessages.errorLoadingSession'),
            {
              messageType: MessageType.Text,
              visibility: MessageVisibility.UserOnly,
            }
          );
          return;
        } finally {
          setInitialResumeSettled(true);
        }

        // If we changed directories before rendering (via index.ts), show the
        // receipt only after historical messages have been restored.
        if (originalCwd && originalCwd !== getAgentWorkingDirectory()) {
          addEmphemeralSystemMessage(
            getI18n().t('common:appMessages.restoredWorkingDir', {
              dir: getAgentWorkingDirectory(),
            }),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
        }
      })();
    }
  }, [resumeSessionId, resumeSession, originalCwd, addEmphemeralSystemMessage]);

  // Handle bare `droid resume` / `droid --resume`: open the session picker
  // (the same surface as /sessions) so the user chooses what to resume.
  useMountEffect(() => {
    if (!showSessionPickerOnStartup) {
      return;
    }
    void (async () => {
      try {
        const sessions = await getSessionService().getSessionsForSelector(
          getAgentWorkingDirectory()
        );
        if (sessions.length === 0) {
          // Resolve first so the notice is appended directly instead of
          // being buffered and immediately flushed.
          resolveStartupSession();
          // With a list to show, the picker carries this line itself.
          if (isSessionIndexDiskFull()) {
            addEmphemeralSystemMessage(
              getI18n().t(
                'commands:slashMessages.errorLoadingSessionsDiskFull'
              ),
              {
                messageType: MessageType.SystemNotification,
                visibility: MessageVisibility.UserOnly,
              }
            );
          }
          addEmphemeralSystemMessage(
            getI18n().t('commands:slashMessages.noSessionsFound'),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
          return;
        }
        setSessionSelectorData(sessions);
      } catch (error) {
        logException(error, 'Failed to open session picker on startup');
        resolveStartupSession();
        addEmphemeralSystemMessage(
          getI18n().t(
            isSessionIndexDiskFull()
              ? 'commands:slashMessages.errorLoadingSessionsDiskFull'
              : 'commands:slashMessages.errorLoadingSessions'
          ),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      }
    })();
  });

  // Resolve the startup picker on its open -> closed transition, which
  // covers every close path (select via Enter, Esc dismissal, etc.). The
  // branches that never open it (no sessions, load failure) resolve
  // directly from the mount effect above.
  const startupPickerOpenedRef = useRef(false);
  useEffect(() => {
    if (!showSessionPickerOnStartup) {
      return;
    }
    if (sessionSelectorData !== null) {
      startupPickerOpenedRef.current = true;
      return;
    }
    if (startupPickerOpenedRef.current) {
      resolveStartupSession();
    }
  }, [sessionSelectorData, showSessionPickerOnStartup, resolveStartupSession]);

  // Eagerly initialize the daemon session on startup so it's ready before
  // the user sends their first message. Skip for resumed sessions —
  // resumeSession() sets pendingDaemonLoadSessionIdRef so the daemon session
  // is created lazily on first interaction. Without this guard, the eager
  // initializeTuiSession races with resumeSession's SSM population and
  // clears the historical messages via ssm.initializeSession(). A session
  // on another machine is loaded there, never created here.
  useEffect(() => {
    if (hasEagerlyCreatedDaemonSession.current) return;
    if (daemonStartupFailed) return;
    if (!effectiveSessionId) return; // pre-created or resumed session not ready yet
    if (resumeSessionId) return; // defer to resumeSession useEffect — avoid race that wipes history
    if (getTuiDaemonAdapter().isRemoteSession(effectiveSessionId)) return;

    hasEagerlyCreatedDaemonSession.current = true;
    void ensureDaemonSession();
  }, [
    daemonStartupFailed,
    effectiveSessionId,
    ensureDaemonSession,
    resumeSessionId,
  ]);

  // Execute the actual rewind after file restoration (or if skipped)
  const executeRewind = useCallback(
    async (
      option: RewindOption,
      filesToRestore: Array<{
        filePath: string;
        contentHash: string;
        size: number;
      }>,
      filesToDelete: Array<{ filePath: string }> = []
    ) => {
      setFileRestoreData(null);
      setIsRewindProcessing(true);

      try {
        const fullHistory = await getFullHistoryForRewind();
        const targetIndex = fullHistory.findIndex(
          (message) => message.id === option.messageId
        );

        if (targetIndex === -1) {
          throw new MetaError('Selected message not found in conversation.');
        }

        const selectedMessage = fullHistory[targetIndex];
        const selectedMessageRaw = selectedMessage
          ? extractTextFromLLMMessage(selectedMessage)
          : '';
        const selectedMessageText = selectedMessageRaw.trim();

        const sessionService = getSessionService();
        const currentSessionId = sessionService.getCurrentSessionId();
        const originalTitle = currentSessionId
          ? sessionService.getSessionTitle(currentSessionId)
          : null;

        // The fork drops the selected message, so it keeps the source title.
        const forkTitle = formatForkSessionTitle(originalTitle);
        if (
          !confirmScheduledTaskLeave({
            actionKey: 'rewind-session',
            repeatInstruction:
              'Run the rewind action again to continue in a new session.',
          })
        ) {
          return;
        }

        // Execute rewind via daemon RPC (file restore + session fork)
        const adapter = getTuiDaemonAdapter();
        const result = await adapter.executeRewind(currentSessionId!, {
          messageId: option.messageId,
          filesToRestore,
          filesToDelete,
          forkTitle,
        });

        if (result.failedRestoreCount > 0) {
          addEmphemeralSystemMessage(
            getI18n().t('common:appMessages.warningFilesNotRestored', {
              count: result.failedRestoreCount,
            }),
            {
              messageType: MessageType.Text,
              visibility: MessageVisibility.UserOnly,
            }
          );
        }

        if (result.failedDeleteCount > 0) {
          addEmphemeralSystemMessage(
            getI18n().t('common:appMessages.warningFilesNotDeleted', {
              count: result.failedDeleteCount,
            }),
            {
              messageType: MessageType.Text,
              visibility: MessageVisibility.UserOnly,
            }
          );
        }

        if (adapter.getRemoteDroidMachineId(currentSessionId!)) {
          // The rewound fork lives on the droid's machine. Static only
          // appends, so the rows rewound away stay printed without a replay.
          await showDroidSession(result.newSessionId);
          redrawSession();
        } else {
          await resumeSession({
            sessionId: result.newSessionId,
            skipScheduledTaskLeaveWarning: true,
          });
        }

        if (option.prefill !== 'none') {
          const cleanedInput =
            stripUserMessageSystemBlocks(selectedMessageRaw).trim();
          setChatInputValue(cleanedInput);
        }

        const confirmationPreview = createRewindPreview(
          selectedMessageText || option.preview
        );

        const restoredMsg =
          result.restoredCount > 0
            ? ` (${result.restoredCount} file(s) restored)`
            : '';

        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.rewoundConversation', {
            preview: confirmationPreview,
            restoredMsg,
          }),
          {
            messageType: MessageType.Text,
            visibility: MessageVisibility.UserOnly,
          }
        );
      } catch (error) {
        logException(error, 'Failed to rewind conversation');
        addEmphemeralSystemMessage(getI18n().t('errors:rewindFailed'), {
          messageType: MessageType.Text,
          visibility: MessageVisibility.UserOnly,
        });
      } finally {
        setIsRewindProcessing(false);
      }
    },
    [
      getFullHistoryForRewind,
      confirmScheduledTaskLeave,
      resumeSession,
      showDroidSession,
      redrawSession,
      setChatInputValue,
      addEmphemeralSystemMessage,
    ]
  );

  const handleRewindSelect = useCallback(
    async (option: RewindOption) => {
      // Check if file snapshots are available for this rewind point via daemon RPC
      try {
        const sessionService = getSessionService();
        const currentSessionId = sessionService.getCurrentSessionId();
        if (currentSessionId) {
          const adapter = getTuiDaemonAdapter();
          const snapshotInfo = await adapter.getRewindInfo(
            currentSessionId,
            option.messageId
          );

          logInfo('[Rewind] Snapshot info for boundary', {
            sessionId: currentSessionId,
            messageId: option.messageId,
            count: snapshotInfo.availableFiles.length,
            // eslint-disable-next-line factory/no-nested-log-metadata -- snapshot file-count breakdown consumed as a unit
            value: {
              created: snapshotInfo.createdFiles.length,
              evicted: snapshotInfo.evictedFiles.length,
            },
          });

          if (
            snapshotInfo.availableFiles.length > 0 ||
            snapshotInfo.createdFiles.length > 0 ||
            snapshotInfo.evictedFiles.length > 0
          ) {
            setFileRestoreData({
              snapshotInfo,
              pendingRewind: option,
              showFileSelection: false,
            });
            return;
          }
        }
      } catch (error) {
        logWarn('[Rewind] Snapshot service error', {
          errorMessage: error instanceof Error ? error.message : 'Unknown',
        });
      }

      // No snapshots available, proceed with rewind directly
      await executeRewind(option, []);
    },
    [executeRewind]
  );

  const handleSessionTreeSelect = useCallback(
    async (selection: SessionTreeSelection) => {
      if (selection.type === 'resume') {
        try {
          await resumeSession({
            sessionId: selection.sessionId,
            scheduledTaskLeaveActionKey: 'tree-switch',
            scheduledTaskLeaveRepeatInstruction:
              'Run /tree again and select this branch to switch.',
          });
        } catch (error) {
          logException(error, 'Failed to resume session from session tree');
          addEmphemeralSystemMessage(
            getI18n().t('commands:slashMessages.errorLoadingSession'),
            {
              messageType: MessageType.Text,
              visibility: MessageVisibility.UserOnly,
            }
          );
        }
        return;
      }

      const { node, forkPoint } = selection;
      const sessionService = getSessionService();
      const currentSessionId = sessionService.getCurrentSessionId();

      // Current-session cuts reuse daemon rewind so file restoration remains
      // available. Cross-session cuts use the local fork service because the
      // daemon rewind RPC only operates on its own active session.
      if (
        forkPoint.sessionId === currentSessionId &&
        forkPoint.beforeMessageId
      ) {
        await handleRewindSelect({
          messageId: forkPoint.beforeMessageId,
          preview: node.textPreview ?? '',
          historyIndex: 0,
          ...(selection.type === 'continue-after'
            ? { prefill: 'none' as const }
            : {}),
        });
        return;
      }

      if (
        !confirmScheduledTaskLeave({
          actionKey: 'tree-fork',
          repeatInstruction:
            'Run /tree again and select this entry to continue in a new session.',
        })
      ) {
        return;
      }

      setIsRewindProcessing(true);
      try {
        const forkTitle = formatForkSessionTitle(
          sessionService.getSessionTitle(forkPoint.sessionId)
        );
        const copyBoundary = forkPoint.beforeMessageId
          ? {
              kind: 'beforeMessage' as const,
              messageId: forkPoint.beforeMessageId,
            }
          : { kind: 'wholeTranscript' as const };
        const newSessionId = await sessionService.forkSession(
          forkPoint.sessionId,
          copyBoundary,
          forkTitle,
          forkPoint.sessionId,
          'tree',
          { keepPromptCacheKey: true }
        );
        await resumeSession({
          sessionId: newSessionId,
          skipScheduledTaskLeaveWarning: true,
        });
        if (selection.type === 'edit-resubmit' && node.editorText) {
          setChatInputValue(node.editorText);
        }
      } catch (error) {
        logException(error, 'Failed to branch from session tree');
        addEmphemeralSystemMessage(getI18n().t('errors:rewindFailed'), {
          messageType: MessageType.Text,
          visibility: MessageVisibility.UserOnly,
        });
      } finally {
        setIsRewindProcessing(false);
      }
    },
    [
      handleRewindSelect,
      resumeSession,
      confirmScheduledTaskLeave,
      setChatInputValue,
      addEmphemeralSystemMessage,
    ]
  );

  // Global Escape handling: closes open submenus and overlays.
  useEffect(() => {
    if (!keypressProvider) return;
    const handler = (event: KeyEvent): boolean => {
      // The Droids view and the mission roster own Escape; a pending prompt on
      // the current session must not be cancelled by the keypress that leaves.
      if (showListScreen) return false;
      if (matchKeyboardChord(event, 'approval-details-toggle')) {
        if (showApprovalDetails) {
          redrawSession();
          closeApprovalDetails();
          return true;
        }

        if (pendingConfirmation && pendingApprovalDetailsKey) {
          clearInkTerminalForSurfaceHandoff();
          openApprovalDetails(pendingApprovalDetailsKey);
          return true;
        }

        return false;
      }

      if (!matchKeyboardChord(event, 'escape')) {
        return false;
      }

      // Ignore ESC while Mission Control is transitioning closed.
      // This avoids competing close/back state updates during teardown.
      if (pendingMissionControlExit) {
        return true;
      }

      if (specHandoffInProgressRef.current) {
        return true;
      }

      // Let the focused row under the composer handle ESC itself.
      if (composerFocusAway) {
        return false;
      }
      if (paneControllerRef.current.activePane?.kind === PaneKind.Btw) {
        paneControllerRef.current.closePane();
        return true;
      }
      if (showApprovalDetails) {
        redrawSession();
        closeApprovalDetails();
        return true;
      }
      if (showRenderablePlanDetails) {
        redrawSession();
        closePlanDetails();
        return true;
      }
      if (showDetailedTranscript) {
        redrawSession();
        setShowDetailedTranscript(false);
        setDetailedTranscriptMessages([]);
        return true;
      }
      if (showMissionOnboarding) {
        setShowMissionOnboarding(false);
        setMissionGate(null);
        if (pendingMissionEntry) {
          setPendingMissionEntry(false);
        } else {
          getSessionService().setInteractionMode(DroidInteractionMode.Auto);
        }
        return true;
      }
      if (droidsMenu.show) {
        droidsMenu.close();
        return true;
      }
      // SkillsMenu owns Escape so a detail pane can return to its list.
      if (skillsMenu.show) {
        return false;
      }
      if (pluginMenu.show && pluginMenu.flow === 'tabs') {
        pluginMenu.close();
        return true;
      }
      if (hooksManager.show && hooksManager.flow === 'browse') {
        hooksManager.close();
        return true;
      }
      if (reviewManager.show) {
        switch (reviewManager.step) {
          case ReviewStep.Preset:
          case ReviewStep.Results:
            reviewManager.close();
            break;
          case ReviewStep.BaseBranch:
          case ReviewStep.Commit:
          case ReviewStep.CustomInstructions:
            reviewManager.setStep(ReviewStep.Preset);
            break;
          case ReviewStep.Progress:
            if (reviewManager.preset?.id === ReviewPresetType.BaseBranch) {
              reviewManager.setStep(ReviewStep.BaseBranch);
            } else if (reviewManager.preset?.id === ReviewPresetType.Commit) {
              reviewManager.setStep(ReviewStep.Commit);
            } else if (reviewManager.preset?.id === ReviewPresetType.Custom) {
              reviewManager.setStep(ReviewStep.CustomInstructions);
            } else {
              reviewManager.setStep(ReviewStep.Preset);
            }
            break;
          default:
            break;
        }
        return true;
      }
      if (showBgProcessManager) {
        setShowBgProcessManager(false);
        return true;
      }
      if (showMissionControl) {
        missionControlRef.current?.handleEsc();
        return true;
      }
      if (showSpecModeConfigurator) {
        specModeConfiguratorRef.current?.handleEsc();
        return true;
      }
      if (showInlineModelPicker) {
        setShowInlineModelPicker(false);
        return true;
      }
      if (sessionSelectorData) {
        if (sessionListMode !== 'browse') {
          return false;
        }
        setSessionSelectorData(null);
        return true;
      }
      if (missionsMenuData) {
        if (isMissionResumeInProgress) {
          return true;
        }
        setMissionsMenuData(null);
        return true;
      }
      if (fileRestoreData) {
        setFileRestoreData(null);
        return true;
      }
      if (pendingConfirmation) {
        const hasInternalEscHandling = pendingConfirmation.tools.some(
          (t) =>
            t.confirmationType === ToolConfirmationType.ProposeMission ||
            t.confirmationType === ToolConfirmationType.ExitSpecMode
        );
        if (hasInternalEscHandling) {
          return false;
        }
        void pendingConfirmation.onConfirm?.(
          ToolConfirmationOutcome.Cancel,
          []
        );
        return true;
      }
      if (pendingAskUser || tokenLimitChoice) {
        return false;
      }
      if (transcriptHistory) {
        exitTranscriptHistoryToLiveChat();
        return true;
      }
      if (queuedReviewModeActive) {
        setQueuedReviewActive(false);
        return true;
      }
      if (isChatInputFocused) {
        return false;
      }

      return false;
    };
    keypressProvider.subscribe(handler, { layer: KeypressLayer.Navigation });
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [
    showListScreen,
    keypressProvider,
    composerFocusAway,
    showApprovalDetails,
    closeApprovalDetails,
    openApprovalDetails,
    pendingApprovalDetailsKey,
    showRenderablePlanDetails,
    closePlanDetails,
    showDetailedTranscript,
    setShowDetailedTranscript,
    droidsMenu.show,
    droidsMenu.close,
    skillsMenu.show,
    pluginMenu.show,
    pluginMenu.close,
    pluginMenu.flow,
    hooksManager.show,
    hooksManager.close,
    hooksManager.flow,
    reviewManager.show,
    reviewManager.step,
    reviewManager.preset,
    reviewManager.close,
    reviewManager.setStep,
    showBgProcessManager,
    showMissionControl,
    showMissionOnboarding,
    pendingMissionEntry,
    showInlineModelPicker,
    showSpecModeConfigurator,
    sessionSelectorData,
    sessionListMode,
    missionsMenuData,
    isMissionResumeInProgress,
    fileRestoreData,
    pendingConfirmation,
    pendingAskUser,
    isChatInputFocused,
    pendingMissionControlExit,
    tokenLimitChoice,
    transcriptHistory,
    queuedReviewModeActive,
    redrawSession,
    clearInkTerminalForSurfaceHandoff,
    exitTranscriptHistoryToLiveChat,
  ]);

  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent): boolean => {
      if (!matchKeyboardChord(event, 'escape')) {
        return false;
      }

      const hasHigherPriorityEscOwner =
        isBlockingSurfaceActive ||
        composerFocusAway ||
        pendingMissionControlExit ||
        specHandoffInProgressRef.current ||
        transcriptHistory !== undefined;

      if (hasHigherPriorityEscOwner) {
        return false;
      }

      if (bashMode.isExecuting) {
        void cancelBashCommand();
        return true;
      }

      if (sessionStatus !== AgentStatusState.Idle || isSubmissionPending) {
        void handleInterrupt();
        return true;
      }

      return false;
    };

    keypressProvider.subscribe(handler, { layer: KeypressLayer.AgentControl });
    return () => {
      keypressProvider.unsubscribe(handler);
    };
  }, [
    keypressProvider,
    isBlockingSurfaceActive,
    composerFocusAway,
    pendingMissionControlExit,
    transcriptHistory,
    bashMode.isExecuting,
    cancelBashCommand,
    sessionStatus,
    isSubmissionPending,
    handleInterrupt,
  ]);

  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent) => {
      const isTranscriptKey = matchKeyboardChord(event, 'ctrl-o');
      const isPlanKey = matchKeyboardChord(event, 'plan-screen');
      if (!isTranscriptKey && !isPlanKey) {
        return;
      }

      // Alt/Option+P toggles the plan screen closed from wherever it was opened.
      if (isPlanKey && showRenderablePlanDetails) {
        redrawSession();
        closePlanDetails();
        return;
      }
      if (isTranscriptKey && showRenderablePlanDetails) {
        return;
      }

      // Global-chord policy for Ctrl+O (transcript) / Alt+P (plan): block the
      // screen switch while another surface owns the slot. `activePane` covers
      // every migrated pane; the remaining flags are the not-yet-migrated
      // system surfaces. Policy exception: an active AskUser form
      // (`pendingAskUser`) is deliberately excluded so users can still peek at
      // the transcript with Ctrl+O while answering — unlike Ctrl+T below, which
      // blocks during AskUser.
      const hasBlockingOverlay =
        !showDetailedTranscript &&
        (queuedReviewModeActive ||
          showApprovalDetails ||
          activePaneIsReserved ||
          showMissionControl ||
          showListScreen ||
          showInlineModelPicker ||
          showCompactConfirm ||
          !!pendingConfirmation ||
          !!tokenLimitChoice);

      if (hasBlockingOverlay) {
        return;
      }

      if (isPlanKey) {
        if (!sessionTodos) {
          return;
        }
        clearInkTerminalForSurfaceHandoff();
        openPlanDetails();
        return;
      }

      if (sessionMessages.length === 0) {
        return;
      }
      const togglingToDetailed = !showDetailedTranscript;
      if (togglingToDetailed) {
        clearInkTerminalForSurfaceHandoff();
        setDetailedTranscriptMessages(
          (transcriptHistory?.window
            ? getTranscriptHistoryUiMessages(transcriptHistory.window)
            : uiMessagesRef.current
          ).slice(-50)
        );
        resetTranscriptHistory();
      } else {
        redrawSession();
        setDetailedTranscriptMessages([]);
      }
      setShowDetailedTranscript(togglingToDetailed);
    };

    keypressProvider.subscribe(handler, { layer: KeypressLayer.Navigation });
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [
    showListScreen,
    keypressProvider,
    showDetailedTranscript,
    showApprovalDetails,
    showRenderablePlanDetails,
    openPlanDetails,
    closePlanDetails,
    sessionTodos,
    queuedReviewModeActive,
    activePaneIsReserved,
    showMissionControl,
    showInlineModelPicker,
    showCompactConfirm,
    pendingConfirmation,
    tokenLimitChoice,
    setShowDetailedTranscript,
    sessionMessages.length,
    redrawSession,
    clearInkTerminalForSurfaceHandoff,
    resetTranscriptHistory,
    transcriptHistory,
  ]);

  // Global Ctrl+R (queue review) while a command pane occupies the input slot.
  // The ChatInput-scoped Ctrl+R is unmounted whenever a pane owns the slot, so a
  // surface-opening chord is needed to open review over a pane. Mirroring the
  // Ctrl+O/Ctrl+T policy (§3.1): a command pane yields — it is closed and review
  // activates in the same keystroke — while a reserved pane stays modal and
  // blocks the chord (QUEUEUX-024).
  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent) => {
      if (!matchKeyboardChord(event, 'ctrl-r')) {
        return;
      }

      if (
        paneController.activePane === null ||
        activePaneIsReserved ||
        showDroidsView ||
        reviewableQueuedMessages.length === 0
      ) {
        return;
      }

      paneController.closePane();
      handleOpenQueuedMessageReview();
    };

    keypressProvider.subscribe(handler, { layer: KeypressLayer.Navigation });
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [
    showDroidsView,
    keypressProvider,
    paneController,
    activePaneIsReserved,
    reviewableQueuedMessages.length,
    handleOpenQueuedMessageReview,
  ]);

  // Global durable-history paging. Option+Up moves the history viewport one
  // screen older; Option+Down moves it one screen newer and returns to live
  // chat from the newest screen. Alt+PgUp/PgDn jump between user messages
  // instead, returning to live chat past the newest one.
  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent) => {
      const keyStep = getTranscriptHistoryKeyStep(event);
      if (!keyStep) {
        return;
      }

      // Block transcript paging while any overlay or blocking UI is
      // active so Alt+Up/Down continues to work as the overlay expects.
      if (isBlockingSurfaceActive) {
        return;
      }

      if (uiMessages.length === 0 && !transcriptHistory) {
        return;
      }

      pageTranscriptHistory(keyStep.direction, keyStep.unit);
    };

    keypressProvider.subscribe(handler, { layer: KeypressLayer.Navigation });
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [
    keypressProvider,
    uiMessages,
    transcriptHistory,
    isBlockingSurfaceActive,
    pageTranscriptHistory,
  ]);

  // Exit transcript history automatically when the Ctrl+O detailed view,
  // the Alt/Option+P plan screen, or Mission Control open so the chat view is not
  // left in an inconsistent state when the user returns.
  useEffect(() => {
    if (!transcriptHistory) return;
    if (
      showDetailedTranscript ||
      showApprovalDetails ||
      showRenderablePlanDetails ||
      showMissionControl
    ) {
      resetTranscriptHistory();
    }
  }, [
    transcriptHistory,
    showDetailedTranscript,
    showApprovalDetails,
    showRenderablePlanDetails,
    showMissionControl,
    resetTranscriptHistory,
  ]);

  const isMissionMode = interactionMode === DroidInteractionMode.Mission;
  const isLegacyMissionMode = isMissionMode && !isMissionV2;
  const isMissionActive =
    getSessionService().getDecompSessionType() ===
    DecompSessionType.Orchestrator;

  const handleModeToggle = useCallback(() => {
    // Mission mode cannot be toggled via keyboard - it's a one-way upgrade
    if (isMissionMode || interactionMode === null) {
      return;
    }

    const nextMode =
      interactionMode === DroidInteractionMode.Auto
        ? DroidInteractionMode.Spec
        : DroidInteractionMode.Auto;

    if (nextMode === DroidInteractionMode.Spec) {
      const specSettings: Parameters<typeof updateSettings>[0] = {
        interactionMode: nextMode,
      };
      if (specModeModel !== undefined) {
        specSettings.specModeModelId = specModeModel;
        if (specReasoningEffort !== null) {
          specSettings.specModeReasoningEffort = specReasoningEffort;
        }
      }
      void updateSettings(specSettings);
    } else {
      void updateSettings({ interactionMode: nextMode });
    }
  }, [
    interactionMode,
    isMissionMode,
    specModeModel,
    specReasoningEffort,
    updateSettings,
  ]);

  // Global Ctrl+T handler - toggle Mission Control in orchestrator sessions
  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent) => {
      if (!matchKeyboardChord(event, 'ctrl-t')) {
        return;
      }

      if (pendingMissionControlExit) {
        return;
      }

      // If Mission Control is already open, close it directly (from any subview)
      if (showMissionControl) {
        closeMissionControl();
        return;
      }

      // Block the Mission Control shortcut when other overlays are active (not
      // Mission Control). As a surface-opening chord, Ctrl+T yields to command
      // panes (PaneHost closes them) and blocks only on reserved panes (§3.1).
      const hasBlockingOverlay =
        showDetailedTranscript ||
        queuedReviewModeActive ||
        showApprovalDetails ||
        showRenderablePlanDetails ||
        activePaneIsReserved ||
        showListScreen ||
        showBgProcessManager ||
        showSpecModeConfigurator ||
        showCompactConfirm ||
        !!fileRestoreData ||
        !!pendingConfirmation ||
        !!pendingAskUser;

      if (hasBlockingOverlay) {
        return;
      }

      // Check if current session is an orchestrator session
      const sessionService = getSessionService();
      const missionsHidden = areMissionsHidden();

      if (
        missionsHidden ||
        !isMissionOrchestratorSession(sessionService.getCurrentSessionTags())
      ) {
        if (isWindowsLike() && isChatInputFocused && !isMissionMode) {
          handleModeToggle();
          return;
        }

        if (missionsHidden || sessionStatus !== AgentStatusState.Idle) {
          return;
        }

        // Show guidance message (same as /mission command)
        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.missionRequiresOrchestrator'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return;
      }

      // Open Mission Control (clear terminal for true full-screen experience)
      openMissionControl();
    };

    keypressProvider.subscribe(handler, { layer: KeypressLayer.Navigation });
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [
    showListScreen,
    keypressProvider,
    showMissionControl,
    showDetailedTranscript,
    queuedReviewModeActive,
    showApprovalDetails,
    showRenderablePlanDetails,
    activePaneIsReserved,
    showBgProcessManager,
    showSpecModeConfigurator,
    showCompactConfirm,
    fileRestoreData,
    pendingConfirmation,
    pendingAskUser,
    pendingMissionControlExit,
    sessionStatus,
    isChatInputFocused,
    isMissionMode,
    handleModeToggle,
    addEmphemeralSystemMessage,
    openMissionControl,
    closeMissionControl,
  ]);

  // Ctrl+Y handling to open /btw scroll view
  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent) => {
      if (!matchKeyboardChord(event, 'ctrl-y')) return;

      if (paneController.activePane?.kind === PaneKind.Btw) {
        paneController.closePane();
        return;
      }

      const hasBlockingOverlay =
        showDetailedTranscript ||
        queuedReviewModeActive ||
        showApprovalDetails ||
        showRenderablePlanDetails ||
        paneController.activePane !== null ||
        showListScreen ||
        showBgProcessManager ||
        showInlineModelPicker ||
        showSpecModeConfigurator ||
        showCompactConfirm ||
        !!fileRestoreData ||
        !!pendingConfirmation ||
        !!pendingAskUser ||
        !!tokenLimitChoice;

      if (hasBlockingOverlay) return;

      paneController.openPane({ kind: PaneKind.Btw });
    };

    keypressProvider.subscribe(handler, { layer: KeypressLayer.Navigation });
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [
    showListScreen,
    keypressProvider,
    paneController,
    showDetailedTranscript,
    queuedReviewModeActive,
    showApprovalDetails,
    showRenderablePlanDetails,
    showBgProcessManager,
    showInlineModelPicker,
    showSpecModeConfigurator,
    showCompactConfirm,
    fileRestoreData,
    pendingConfirmation,
    pendingAskUser,
    tokenLimitChoice,
  ]);

  // Ctrl+J handling to dismiss changelog
  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent) => {
      if (!matchKeyboardChord(event, 'ctrl-j')) return;

      if (getChangelog()) {
        dismissChangelog();
      } else if (isChangelogDismissed()) {
        if (!restoreChangelog()) return;
      } else {
        return;
      }

      redrawSession();
    };

    keypressProvider.subscribe(handler, { layer: KeypressLayer.System });
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [keypressProvider, redrawSession]);

  const handleSessionSelect = useCallback(
    async (sessionId: string) => {
      try {
        const didResume = await resumeSession({ sessionId });
        if (!didResume) {
          return;
        }
      } catch (error) {
        logException(error, 'Failed to load session from session selector');
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.errorLoadingSession'),
          {
            messageType: MessageType.Text,
          }
        );
      }
      setSessionSelectorData(null);
    },
    [resumeSession, addEmphemeralSystemMessage]
  );

  const handleAutomationSessionSelect = useCallback(
    async (sessionId: string): Promise<boolean> => {
      // A remote machine's run opens there as a droid; the one on screen
      // keeps running.
      if (automationsMachine) {
        const opened = await openRemoteMachineSession(automationsMachine.id, {
          sessionId,
        });
        if (opened) paneControllerRef.current.closePane();
        return opened;
      }
      try {
        const didResume = await resumeSession({ sessionId });
        if (!didResume) {
          return false;
        }
      } catch (error) {
        logException(error, 'Failed to load automation run session');
        return false;
      }
      paneControllerRef.current.closePane();
      return true;
    },
    [automationsMachine, openRemoteMachineSession, resumeSession]
  );

  // Whether the ACTIVE session is archived: drives the muted "Archived" label
  // in the footer status row. Hydrated from the session settings on session
  // switch; mutated by /archive, by the /sessions picker acting on the current
  // session, and by the auto-restore on continue in handleSubmit.
  const [isCurrentSessionArchived, setIsCurrentSessionArchived] =
    useState(false);

  useEffect(() => {
    setIsCurrentSessionArchived(
      Boolean(getSessionService().getCurrentSessionArchivedAt())
    );
  }, [activeSessionId]);

  // The daemon owns archive state and reports every change, whichever
  // surface made it: /sessions, /archive, the Droids view, or another client.
  useMountEffect(() =>
    getTuiDaemonAdapter().onControllerEvent(
      DroidEvent.SessionArchiveStateChanged,
      ({
        sessionId,
        archivedAt,
      }: DaemonSessionArchiveStateChangedNotificationParams) => {
        const sessionService = getSessionService();
        sessionService.noteSessionArchiveState(sessionId, archivedAt);
        if (sessionId === sessionService.getCurrentSessionId()) {
          setIsCurrentSessionArchived(Boolean(archivedAt));
        }
      }
    )
  );

  // Monotonic stamp for session-selector refreshes: a refresh applies its
  // result only if it is still the latest writer when its query resolves.
  // Bumped by every refresh AND by the optimistic archive/restore writers, so
  // a refresh that snapshotted the index before an optimistic write can never
  // re-apply the pre-write list on top of it (the same check drops plain
  // out-of-order refresh results).
  const sessionSelectorRefreshGenerationRef = useRef(0);

  const refreshSessionSelectorData = useCallback(
    async (options?: { syncPinned?: boolean }) => {
      const generation = ++sessionSelectorRefreshGenerationRef.current;
      const sessionService = getSessionService();
      // Pinned sync is a bounded network call; only the initial open needs it
      // (rename/archive/restore don't change pinned state).
      if (options?.syncPinned) {
        await sessionService.syncPinnedSessions();
      }
      const sessions = await sessionService.getAllNonEmptySessions({
        currentCwd: getAgentWorkingDirectory(),
        fetchOutsideCWD: true,
        maxOtherSessions: SESSION_SELECTOR_MAX_OTHER_SESSIONS,
        includeArchived: true,
      });

      if (generation !== sessionSelectorRefreshGenerationRef.current) {
        return;
      }

      setSessionSelectorData((current) => {
        if (current === null) {
          return current;
        }

        return areSessionListsEquivalent(current, sessions)
          ? current
          : sessions;
      });
    },
    []
  );

  const handleSessionRename = useCallback(
    async (sessionId: string, newTitle: string) => {
      try {
        await renameDroid({ sessionId, machineId: LOCAL_MACHINE_ID }, newTitle);
        await refreshSessionSelectorData();
      } catch (error) {
        logException(error, 'Failed to rename session');
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.errorRenamingSession'),
          {
            messageType: MessageType.Text,
          }
        );
      }
    },
    [addEmphemeralSystemMessage, refreshSessionSelectorData]
  );

  const handleSessionArchive = useCallback(
    async (sessionId: string) => {
      // Optimistic: drop the row from the open picker before touching disk or
      // network, so the confirm settles instantly. The catch-up refresh below
      // reconciles; on failure the row is restored from the index. Bumping the
      // generation first invalidates any in-flight refresh that snapshotted
      // the pre-archive list, which would otherwise resurrect the row.
      sessionSelectorRefreshGenerationRef.current += 1;
      setSessionSelectorData((current) =>
        current === null
          ? current
          : current.filter((session) => session.id !== sessionId)
      );
      try {
        await getTuiDaemonAdapter().archiveSession(sessionId, { force: true });
        void refreshSessionSelectorData().catch((error) => {
          logWarn('[App] Failed to refresh session selector after archive', {
            cause: error,
          });
        });
      } catch (error) {
        logException(error, 'Failed to archive session');
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.errorArchivingSession'),
          {
            messageType: MessageType.Text,
          }
        );
        await refreshSessionSelectorData();
      }
    },
    [addEmphemeralSystemMessage, refreshSessionSelectorData]
  );

  const handleSessionRestore = useCallback(
    async (sessionId: string) => {
      // Optimistic mirror of handleSessionArchive: clearing archivedAt drops
      // the row from the Archived tab immediately, and the generation bump
      // invalidates any in-flight refresh holding the pre-restore list.
      sessionSelectorRefreshGenerationRef.current += 1;
      setSessionSelectorData((current) =>
        current === null
          ? current
          : current.map((session) =>
              session.id === sessionId
                ? { ...session, archivedAt: undefined }
                : session
            )
      );
      try {
        await getTuiDaemonAdapter().unarchiveSession(sessionId);
        void refreshSessionSelectorData().catch((error) => {
          logWarn('[App] Failed to refresh session selector after restore', {
            cause: error,
          });
        });
      } catch (error) {
        logException(error, 'Failed to restore session');
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.errorRestoringSession'),
          {
            messageType: MessageType.Text,
          }
        );
        await refreshSessionSelectorData();
      }
    },
    [addEmphemeralSystemMessage, refreshSessionSelectorData]
  );

  // /archive confirm pane (§4 Confirm variant): archive the session in place.
  // Archiving is a pure label — the session stays usable, and the next
  // submitted prompt restores it (see handleSubmit).
  const handleArchiveConfirm = useCallback(
    async (sessionId: string) => {
      try {
        await getTuiDaemonAdapter().archiveSession(sessionId, { force: true });
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.sessionArchived'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      } catch (error) {
        logException(error, 'Failed to archive session from /archive');
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.errorArchivingSession'),
          {
            messageType: MessageType.Text,
          }
        );
      } finally {
        paneControllerRef.current.closePane();
      }
    },
    [addEmphemeralSystemMessage]
  );

  const handleArchiveCancel = useCallback(() => {
    paneControllerRef.current.closePane();
  }, []);

  // Ctrl+F in the session list: open the /tree pane seeded from the
  // highlighted session's fork family. The tree replaces the sessions pane
  // (its state is cleared first so the pane mirror does not resurrect it);
  // selection wiring is shared with the /tree command.
  const handleSessionShowTree = useCallback(
    async (sessionId: string) => {
      const sessionService = getSessionService();
      const currentSessionId =
        sessionService.getCurrentSessionId() ?? sessionId;
      try {
        const members = await collectSessionFamily({
          sessionsDir: sessionService.getSessionsRootDirectory(),
          currentSessionId: sessionId,
        });
        const tree = buildSessionTree({ members, currentSessionId });
        if (tree.roots.length === 0) {
          addEmphemeralSystemMessage(
            getI18n().t('commands:slashMessages.tree.empty'),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
          return;
        }
        setSessionSelectorData(null);
        setSessionListMode('browse');
        setSessionRowCount(undefined);
        paneControllerRef.current.openPane({
          kind: PaneKind.Tree,
          payload: {
            tree,
            currentSessionId,
          } satisfies SessionTreePanePayload,
        });
      } catch (error) {
        logException(error, 'Failed to build session tree from session list');
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.tree.empty'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      }
    },
    [addEmphemeralSystemMessage]
  );

  const isSessionSelectorOpen = sessionSelectorData !== null;

  // Refresh once when the picker opens, and whenever the daemon reports an
  // archive change made outside the picker; rename/archive/restore refresh
  // themselves (without the pinned sync), so re-firing on every return to
  // browse mode would just repeat the same query after each modal closes.
  useEffect(() => {
    if (!isSessionSelectorOpen) {
      return;
    }

    let cancelled = false;

    const refresh = async (options?: { syncPinned?: boolean }) => {
      try {
        await refreshSessionSelectorData(options);
      } catch (error) {
        if (!cancelled) {
          logWarn('[App] Failed to refresh session selector', {
            cause: error,
          });
        }
      }
    };

    void refresh({ syncPinned: true });

    // Registered after the mount-time archive listener, which notes the change
    // in the discovery index this refresh reads.
    const unsubscribe = getTuiDaemonAdapter().onControllerEvent(
      DroidEvent.SessionArchiveStateChanged,
      () => {
        void refresh();
      }
    );

    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [isSessionSelectorOpen, refreshSessionSelectorData]);

  const handleMissionSelect = useCallback(
    async (mission: MissionMetadata) => {
      if (isMissionResumeInProgress) return;

      // Check if mission has an error before attempting to resume
      if (mission.hasError) {
        let errorMessage = getI18n().t('common:missionResume.cannotResume');

        switch (mission.errorType) {
          case MissionErrorType.InvalidJson:
            errorMessage += getI18n().t('common:missionResume.invalidJson');
            break;
          case MissionErrorType.PermissionDenied:
            errorMessage += getI18n().t(
              'common:missionResume.permissionDenied'
            );
            break;
          case MissionErrorType.MissingTranscript:
            errorMessage += getI18n().t(
              'common:missionResume.missingTranscript'
            );
            break;
          case MissionErrorType.ReadError:
          default:
            errorMessage += getI18n().t('common:missionResume.readError');
        }

        // Include the error path if available
        if (mission.errorPath) {
          errorMessage += getI18n().t('common:missionResume.path', {
            path: mission.errorPath,
          });
        }

        // Include the specific error message if available
        if (mission.errorMessage) {
          errorMessage += getI18n().t('common:missionResume.details', {
            details: mission.errorMessage,
          });
        }

        addEmphemeralSystemMessage(errorMessage, {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        });

        // Close the picker and return to chat
        setMissionsMenuData(null);
        return;
      }

      setIsMissionResumeInProgress(true);

      try {
        // Keep the MissionsList visible while loading the session. It acts as
        // a shield that prevents the heavy chat UI tree (ChatInput +
        // MessageList) from rendering during the session state changes. This
        // avoids yoga WASM "Out of bounds memory access" crashes caused by
        // rapid mount/unmount of the complex chat component tree.
        // Load the session while the picker is still visible
        const didResume = await resumeSession({
          sessionId: mission.baseSessionId,
          scheduledTaskLeaveActionKey: 'mission-resume',
          scheduledTaskLeaveRepeatInstruction:
            'Select this mission again to resume it.',
        });
        if (!didResume) {
          return;
        }

        // Upgrade to orchestrator if needed (this ensures proper session type)
        const sessionService = getSessionService();
        if (
          !isMissionOrchestratorSession(sessionService.getCurrentSessionTags())
        ) {
          await sessionService.upgradeToOrchestratorSession();
        }

        if (
          mission.state === MissionState.Planning ||
          mission.state === MissionState.AwaitingInput
        ) {
          setMissionsMenuData(null);
        } else {
          setMissionsMenuData(null);
          openMissionControl();
        }
      } catch (error) {
        setMissionsMenuData(null);
        logException(error, 'Failed to load mission');
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.errorLoadingMission'),
          {
            messageType: MessageType.Text,
          }
        );
      } finally {
        setIsMissionResumeInProgress(false);
      }
    },
    [
      isMissionResumeInProgress,
      resumeSession,
      addEmphemeralSystemMessage,
      openMissionControl,
    ]
  );

  /**
   * Connects to the computer a mission session runs on. Resolves false when
   * that computer can't be reached, after the chat says why unless the
   * request is no longer the newest.
   */
  const connectMissionMachine = useCallback(
    async (
      machineId: string,
      isNewest: () => boolean = () => true
    ): Promise<boolean> => {
      const inventory = getMachineInventory();
      const findMachine = () =>
        inventory.getState().machines.find(({ id }) => id === machineId);
      if (!findMachine()) await inventory.refresh();
      const unreachable = await droidsView.connectMachine(
        machineId,
        findMachine()
      );
      if (unreachable && isNewest()) {
        addEmphemeralSystemMessage(unreachable, USER_NOTICE);
      }
      return !unreachable;
    },
    [addEmphemeralSystemMessage, droidsView]
  );

  const reportMissionOpenFailure = useCallback(
    (error: unknown) => {
      addEmphemeralSystemMessage(
        getI18n().t('common:missionRoster.openFailed', {
          error: safeErrorText(error),
        }),
        USER_NOTICE
      );
    },
    [addEmphemeralSystemMessage]
  );

  /**
   * Puts a mission lead started as a session of its own on screen: one on
   * another machine, or one here in a new worktree.
   */
  const openMissionLeadSession = useCallback(
    async (sessionId: string) => {
      const opened = await switchToSession(sessionId, reportMissionOpenFailure);
      setMissionsMenuData(null);
      // Closing the Missions pane keeps the committed rows, which still
      // show the previous conversation.
      if (opened) redrawSession();
    },
    [switchToSession, reportMissionOpenFailure, redrawSession]
  );

  /**
   * Puts a Missions 2.0 session on another computer on screen once that
   * computer is reachable, or says why it isn't. `onSettled` hears whether
   * it opened once the switch settles, before the screen redraws. Once
   * `stillWanted` returns false the screen stays as it is.
   */
  const openRemoteMission = useCallback(
    async (
      sessionId: string,
      machineId: string,
      {
        onSettled = () => {},
        stillWanted,
      }: {
        onSettled?: (opened: boolean) => void;
        stillWanted?: () => boolean;
      } = {}
    ) => {
      const adapter = getTuiDaemonAdapter();
      let registered = false;
      const opened = await switchToSession(
        sessionId,
        reportMissionOpenFailure,
        async (isNewest) => {
          if (!(await connectMissionMachine(machineId, isNewest))) return false;
          if (!isNewest()) return false;
          adapter.registerMissionSession(sessionId, machineId);
          registered = true;
          return true;
        },
        stillWanted
      );
      onSettled(opened);
      // Closing the Missions pane keeps the committed rows, which still
      // show the previous conversation.
      if (opened) redrawSession();
      // A later pick of the same session, or a failed switch putting it back
      // on screen, still needs the registration.
      else if (registered && !droidScreenSwitches.isShownOrPending(sessionId)) {
        adapter.forgetMissionSessions([sessionId]);
      }
    },
    [
      connectMissionMachine,
      droidScreenSwitches,
      redrawSession,
      reportMissionOpenFailure,
      switchToSession,
    ]
  );

  // A session resumed at launch on another machine was opened there before
  // this mount, so it goes on screen without a fresh session first. Should
  // it fail to show, the fresh session opens and says why.
  const hasShownRemoteResume = useRef(false);
  useEffect(() => {
    if (!resume || resume.kind === 'local' || hasShownRemoteResume.current)
      return;
    if (!showChatScreen || isBlockingSurfaceActive) return;
    hasShownRemoteResume.current = true;
    const sessionId =
      resume.kind === 'remote' ? resume.droid.sessionId : resume.sessionId;
    void switchToSession(sessionId, (error) => {
      if (resume.kind === 'remoteMission') {
        reportMissionOpenFailure(error);
        return;
      }
      addEmphemeralSystemMessage(
        getI18n().t('common:droidsView.openFailed', {
          error: safeErrorText(error),
        }),
        USER_NOTICE
      );
    }).then((opened) => {
      // Nothing was on screen before it, so no redraw. A session that
      // didn't show is routed to its machine no longer.
      if (!opened) {
        const adapter = getTuiDaemonAdapter();
        if (resume.kind === 'remote') adapter.forgetJoinedDroid(sessionId);
        else adapter.forgetMissionSessions([sessionId]);
      }
      resolveStartupSession();
    });
  }, [
    addEmphemeralSystemMessage,
    isBlockingSurfaceActive,
    reportMissionOpenFailure,
    resolveStartupSession,
    resume,
    showChatScreen,
    switchToSession,
  ]);

  /**
   * Opens a Missions 2.0 session picked in the picker `pickerId` names.
   * Local and remote picks switch the screen through the same coordinator,
   * so the newest pick wins whichever finishes first.
   */
  const handleMissionV2Select = useCallback(
    async (picked: MissionV2SessionMetadata, pickerId: symbol | undefined) => {
      // A later remote pick must not wait behind the local resume's busy guard.
      if (!picked.machineId && isMissionResumeInProgress) return;
      const pick = ++latestMissionV2PickRef.current;
      const isNewestPick = () => pick === latestMissionV2PickRef.current;
      const closePickerIfNewest = () => {
        if (isNewestPick()) {
          setMissionV2Opening(undefined);
          closeMissionsPicker(pickerId);
        }
      };
      const failToOpen = (error: unknown) => {
        closePickerIfNewest();
        logException(error, 'Failed to load Mission V2 session');
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.errorLoadingMission'),
          {
            messageType: MessageType.Text,
          }
        );
      };
      let mission = picked;
      const placing = placeMissionV2Pick(
        missionsMenuDataRef.current,
        pickerId,
        picked
      );
      if (placing && picked.machineId) {
        setMissionV2Opening({
          sessionId: picked.sessionId,
          machineId: picked.machineId,
        });
        mission = await placing;
        if (!isNewestPick()) return;
      }
      const { machineId } = mission;
      if (!machineId && isMissionResumeInProgress) {
        setMissionV2Opening(undefined);
        return;
      }
      if (machineId) {
        setMissionV2Opening({ sessionId: mission.sessionId, machineId });
        await openRemoteMission(mission.sessionId, machineId, {
          onSettled: (opened) => {
            // A pick stopped once it was already taking the screen still
            // opens; no later pick is left to close the picker then.
            if (opened && !droidScreenSwitches.isNewestPickPending()) {
              setMissionV2Opening(undefined);
              closeMissionsPicker(pickerId);
            } else {
              closePickerIfNewest();
            }
          },
          stillWanted: isNewestPick,
        }).catch(failToOpen);
        return;
      }
      setMissionV2Opening(undefined);
      setIsMissionResumeInProgress(true);
      try {
        const didResume = await droidScreenSwitches.switchTo({
          sessionId: mission.sessionId,
          getCurrentSessionId: () => getSessionService().getCurrentSessionId(),
          show: async (sessionId, beforeShow) => {
            if (!(await beforeShow())) return false;
            let resumed: boolean;
            try {
              resumed = await resumeSession({
                sessionId,
                skipDaemonEnsure: true,
                scheduledTaskLeaveActionKey: 'mission-v2-resume',
                scheduledTaskLeaveRepeatInstruction:
                  'Select this workstream again to resume it.',
              });
            } catch (error) {
              // Handled here: the coordinator's recovery would resume the
              // previous session as a mission.
              failToOpen(error);
              return false;
            }
            if (!resumed) return false;
            // The switch holds the screen until the daemon has loaded the
            // mission, so a newer pick attaches its session after this load
            // instead of being replaced by it.
            await ensureDaemonSession().catch((error: unknown) => {
              logException(
                error,
                'Error ensuring daemon session for picked local mission'
              );
              addEmphemeralSystemMessage(
                getI18n().t('common:appMessages.errorLoadingSession', {
                  error: error instanceof Error ? error.message : String(error),
                })
              );
            });
            return true;
          },
          // Resuming closes the session on screen, so no draft carries over.
          saveDraft: () => {},
          restoreDraft: () => {},
          onFailed: failToOpen,
        });
        if (didResume) closePickerIfNewest();
      } finally {
        setIsMissionResumeInProgress(false);
      }
    },
    [
      isMissionResumeInProgress,
      resumeSession,
      addEmphemeralSystemMessage,
      closeMissionsPicker,
      droidScreenSwitches,
      ensureDaemonSession,
      openRemoteMission,
    ]
  );

  /** Stops opening the picked Missions 2.0 session; the picker stays open. */
  const cancelMissionV2Open = useCallback(() => {
    // A pick no longer the newest never takes the screen.
    latestMissionV2PickRef.current++;
    setMissionV2Opening(undefined);
  }, []);

  /** Resolves to null when the scheduled-task warning held the start back. */
  const handleNewMissionV2 = useCallback(
    (title: string, cwd?: string): Promise<string | null> => {
      setMissionsMenuData(null);
      // As on the desktop, the lead starts from this machine's defaults,
      // not the settings of the session on screen.
      return handleCreateSessionWithDaemon({
        missionV2: true,
        title,
        ...(cwd ? { cwd } : {}),
        scheduledTaskLeaveWarning: {
          actionKey: 'mission-v2-new',
          repeatInstruction:
            'Start the workstream from New Workstream again to leave this session.',
        },
      });
    },
    [handleCreateSessionWithDaemon]
  );

  // Performs the actual conversion of the session into a mission. This must
  // only run after the readiness gate has been cleared, so the session is never
  // upgraded to an orchestrator until the user explicitly proceeds.
  const performEnterMission = useCallback(async () => {
    try {
      const result = await enterMissionMode();
      setMissionsMenuData(null);

      // Propagate the resolved settings (including tags) explicitly to the
      // daemon so it knows this is an orchestrator session and injects the
      // mission system prompt.
      await updateSettings({
        interactionMode: DroidInteractionMode.Mission,
        modelId: result.modelId,
        reasoningEffort: result.reasoningEffort,
        tags: result.tags,
      });

      addEmphemeralSystemMessage(
        result.wasNew
          ? getI18n().t('commands:slashMessages.enteredMission')
          : getI18n().t('commands:slashMessages.alreadyInMission'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
    } catch (error) {
      setMissionsMenuData(null);
      logException(error, 'Failed to enter mission mode');
      const errorMessage =
        error instanceof Error && error.message
          ? error.message
          : getI18n().t('commands:slashMessages.errorCreatingSession');
      addEmphemeralSystemMessage(errorMessage, {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      });
    }
  }, [addEmphemeralSystemMessage, updateSettings]);

  const handleNewMission = useCallback(async () => {
    // Evaluate the readiness gate BEFORE converting the session into a mission.
    // The modal is shown first so that cancelling leaves the session untouched.
    setMissionsMenuData(null);
    setMissionGateEvaluating(true);

    // Enforce mission access policy and overage limits before showing the gate,
    // so a restricted user sees the restriction error rather than the gate.
    try {
      await assertMissionEntryAllowed();
    } catch (error) {
      setMissionGateEvaluating(false);
      logException(error, 'Mission entry not allowed');
      const errorMessage =
        error instanceof Error && error.message
          ? error.message
          : getI18n().t('commands:slashMessages.errorCreatingSession');
      addEmphemeralSystemMessage(errorMessage, {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      });
      return;
    }

    const firstTime = !getSettingsService().getHasSeenMissionOnboarding();
    let gate: MissionReadinessGateResult | null = null;
    try {
      gate = await evaluateMissionReadinessWarningForCwd();
    } catch (error) {
      logException(error, 'Failed to evaluate mission readiness gate');
    } finally {
      setMissionGateEvaluating(false);
    }
    setMissionGate(gate);

    if (firstTime || gate) {
      setPendingMissionEntry(true);
      setShowMissionOnboarding(true);
      return;
    }

    await performEnterMission();
  }, [performEnterMission, addEmphemeralSystemMessage]);

  const handleExitMission = useCallback(async () => {
    try {
      await gracefulMissionExit();

      const sessionService = getSessionService();
      await sessionService.downgradeFromOrchestratorSession();
      sessionService.setInteractionMode(DroidInteractionMode.Auto);
      setMissionsMenuData(null);

      await updateSettings({
        interactionMode: DroidInteractionMode.Auto,
        tags: sessionService.getCurrentSessionTags() ?? [],
      });

      addEmphemeralSystemMessage(
        getI18n().t('commands:slashMessages.exitedMission'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
    } catch (error) {
      setMissionsMenuData(null);
      logException(error, 'Failed to exit mission mode');
      addEmphemeralSystemMessage(
        getI18n().t('commands:slashMessages.errorExitingMission'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
    }
  }, [addEmphemeralSystemMessage, updateSettings]);

  const handleMissionRename = useCallback(
    async (missionId: string, newTitle: string) => {
      try {
        const missionFileService = getMissionFileService(missionId);
        const existingContent = await missionFileService.readMissionMd();
        if (existingContent) {
          // Replace the first heading with the new title
          const updated = existingContent.replace(
            /^#\s+.+$/m,
            () => `# ${newTitle}`
          );
          const fs = await import('fs/promises');
          const paths = missionFileService.getFilePaths();
          await fs.default.writeFile(paths.missionMd, updated);
        }
        // Refresh the missions list
        setMissionsMenuData((prev) => {
          if (!prev) return null;
          return {
            ...prev,
            missions: prev.missions.map((m) =>
              m.baseSessionId === missionId ? { ...m, title: newTitle } : m
            ),
          };
        });
      } catch (error) {
        logException(error, 'Failed to rename mission');
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.errorCreatingSession'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      }
    },
    [addEmphemeralSystemMessage]
  );

  const handleMissionV2Rename = useCallback(
    async (sessionId: string, newTitle: string) => {
      // A lead on another machine is renamed there; listing it never routed
      // its session to that machine.
      const machineId = missionsMenuData?.missionsV2.find(
        (mission) => mission.sessionId === sessionId
      )?.machineId;
      try {
        if (machineId && !(await connectMissionMachine(machineId))) return;
        await renameDroid(
          { sessionId, machineId: machineId ?? LOCAL_MACHINE_ID },
          newTitle,
          { missionSession: true }
        );
        setMissionsMenuData((current) =>
          current
            ? {
                ...current,
                missionsV2: current.missionsV2.map((mission) =>
                  mission.sessionId === sessionId
                    ? { ...mission, title: newTitle }
                    : mission
                ),
              }
            : null
        );
      } catch (error) {
        logException(error, 'Failed to rename Mission V2 session');
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.errorRenamingSession'),
          {
            messageType: MessageType.Text,
          }
        );
      }
    },
    [addEmphemeralSystemMessage, connectMissionMachine, missionsMenuData]
  );

  /**
   * Archives a mission's lead as /archive does; its agents are left as they
   * are. The row leaves the list at once and comes back if archiving fails.
   */
  const handleMissionV2Archive = useCallback(
    async (mission: MissionV2SessionMetadata) => {
      const { sessionId, machineId } = mission;
      const requestId = missionsMenuData?.requestId;
      const setListed = (listed: boolean) =>
        setMissionsMenuData((current) =>
          withMissionV2Listed(current, requestId, mission, listed)
        );
      setListed(false);
      try {
        if (machineId && !(await connectMissionMachine(machineId))) {
          setListed(true);
          return;
        }
        await archiveDroid(
          { sessionId, machineId: machineId ?? LOCAL_MACHINE_ID },
          { running: mission.orchestratorWorking }
        );
      } catch (error) {
        logException(error, 'Failed to archive Mission V2 session');
        setListed(true);
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.errorArchivingSession'),
          {
            messageType: MessageType.Text,
          }
        );
      }
    },
    [addEmphemeralSystemMessage, connectMissionMachine, missionsMenuData]
  );

  const handleBashSubmit = useCallback(
    async (command: string) => {
      try {
        // Show that command is running
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.running', { command }),
          {
            messageType: MessageType.Text,
          }
        );

        // Execute the bash command
        const result = await executeBashCommand(command);

        // Add the command output as a user message without starting the agent loop
        const formattedMessage = formatBashCommandMessage(result);
        await addUserMessage(formattedMessage);
      } catch (error) {
        logException(error, 'Failed to execute bash command');
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.errorExecutingCommand', {
            error: String(error),
          }),
          {
            messageType: MessageType.Text,
          }
        );
      }
    },
    [executeBashCommand, addEmphemeralSystemMessage, addUserMessage]
  );

  const handleReasoningCycle = useCallback(() => {
    const isSpecMode = interactionMode === DroidInteractionMode.Spec;
    const hasExplicitSpecModel = specModeModel !== undefined;

    const currentModel =
      isSpecMode && hasExplicitSpecModel ? specModeModel : mainModel;
    if (!currentModel) {
      return;
    }
    const { supportedReasoningEfforts } = getTuiModelConfig(currentModel);

    if (supportedReasoningEfforts.length <= 1) {
      return;
    }

    if (isSpecMode && hasExplicitSpecModel) {
      if (specReasoningEffort === null) {
        return;
      }
      const nextEffort = calculateNextReasoningEffort(
        currentModel,
        specReasoningEffort
      );
      void updateSettings({ specModeReasoningEffort: nextEffort });
    } else {
      if (mainReasoningEffort === null) {
        return;
      }
      const nextEffort = calculateNextReasoningEffort(
        currentModel,
        mainReasoningEffort
      );
      void updateSettings({ reasoningEffort: nextEffort });
    }
  }, [
    interactionMode,
    mainModel,
    mainReasoningEffort,
    specModeModel,
    specReasoningEffort,
    updateSettings,
  ]);

  // Get available models for cycling
  const availableModels = useAvailableModels();
  const modelFavoritesKey = getSettingsService().getModelFavorites().join('\0');
  const remoteSessionModels = useSessionAvailableModels(remoteSessionId);
  const modelCycleCandidates = useMemo(
    () =>
      getSettingsService().getModelCycleCandidates(
        availableModels,
        remoteSessionModels
          ?.filter((model) => model.isCustom)
          .map((model) => model.id)
      ),
    [availableModels, modelFavoritesKey, remoteSessionModels]
  );
  // An allowed local router is not an endpoint. Keep the airgap setup hint
  // until a permitted BYOK model is configured.
  const allModelsBlocked = !getSettingsService().hasAnyAvailableModel(
    getRuntimeAuthConfig().airgapEnabled
      ? availableModels.filter((id) => !isRouterModel(id))
      : availableModels
  );
  const allModelsBlockedMessageKey = getRuntimeAuthConfig().airgapEnabled
    ? ('common:appMessages.allModelsBlockedAirgap' as const)
    : ('common:appMessages.allModelsBlocked' as const);

  const handleAutonomyLevelCycle = useCallback(() => {
    // Missions 2.0 pins autonomy at the org maximum; like the mode toggle,
    // the shortcut is inert rather than a way to opt out.
    if (isMissionV2) return;
    const adapter = getTuiDaemonAdapter();
    const ssm = adapter.getSessionStateManager();
    const sessionStore = effectiveSessionId
      ? ssm.getSessionManager(effectiveSessionId)?.getStore()
      : null;
    const currentAutonomyLevel =
      pendingAutonomyLevelRef.current ??
      latestAutonomyLevelRef.current ??
      sessionStore?.getAutonomyLevel() ??
      ssm.getDefaultSettingsStore().getAutonomyLevel() ??
      autonomyLevel;
    if (currentAutonomyLevel === null) {
      return;
    }
    const maxLevel = getSettingsService().getMaxAutonomyLevel();
    const nextLevel = getNextAutonomyLevelInCycle(
      currentAutonomyLevel,
      maxLevel
    );
    pendingAutonomyLevelRef.current = nextLevel;
    latestAutonomyLevelRef.current = nextLevel;
    void updateSettings({ autonomyLevel: nextLevel });
  }, [updateSettings, autonomyLevel, effectiveSessionId, isMissionV2]);

  // Refs for values used inside handleSubmit that should not cause it to
  // be recreated (isCancelling changes frequently, the others are stable
  // but were missing from the dependency array).
  const sessionStatusRef = useRef(sessionStatus);
  sessionStatusRef.current = sessionStatus;
  const isCancellingRef = useRef(isCancelling);
  isCancellingRef.current = isCancelling;
  const stopAgentWithTimeoutRef = useRef(stopAgentWithTimeout);
  stopAgentWithTimeoutRef.current = stopAgentWithTimeout;
  const scheduledTaskCountRef = useRef(scheduledTaskCount);
  scheduledTaskCountRef.current = scheduledTaskCount;

  const handleSubmit = useCallback(
    async (
      text: string,
      images?: ImageAttachment[],
      options?: ChatSubmitOptions
    ) => {
      const trimmedText = text.trim();
      if (
        !hasSubmittedPromptContent({
          text,
          images,
          files: options?.files,
        })
      ) {
        return;
      }

      // Exit transcript history on submit so the newly sent message and
      // any incoming response render in the live chat view.
      exitTranscriptHistoryToLiveChat();

      if (allModelsBlocked) {
        addEmphemeralSystemMessage(getI18n().t(allModelsBlockedMessageKey), {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        });
        return;
      }

      const isSlashCommand = isSlashCommandInput(trimmedText);
      const agentRunning = isSlashCommand
        ? await getAgentRunningAfterSlashReadiness(
            trimmedText.slice(1),
            isAgentRunning
          )
        : isAgentRunning();
      if (
        isSlashCommand &&
        commandRegistry.rejectUnsupportedCommand(
          trimmedText.slice(1),
          addEmphemeralSystemMessage
        )
      )
        return;
      const matchedSlashCommand = isSlashCommand
        ? commandRegistry.getCommand(trimmedText.slice(1))?.command
        : undefined;
      const slashCommandHasArgs = isSlashCommand && /\S\s+\S/.test(trimmedText);
      // A slash command blocks the running-session queue unless it resolves a
      // deferred prompt (custom/skill/loop-with-arg/readiness-* etc.), which is
      // treated as an ordinary queueable prompt.
      const isDeferredSlashPrompt =
        isSlashCommand &&
        commandRegistry.hasDeferredPromptResolver(trimmedText.slice(1));
      const blocksRunningSessionQueue =
        isSlashCommand && !isDeferredSlashPrompt;

      // Continuing an archived session restores it: the archive label marks
      // finished work, and a new prompt contradicts it. Slash commands are not
      // a continuation (/archive itself, /sessions, ... must not restore).
      if (!isSlashCommand && isCurrentSessionArchived) {
        setIsCurrentSessionArchived(false);
        const archivedSessionId = getSessionService().getCurrentSessionId();
        if (archivedSessionId) {
          void getTuiDaemonAdapter()
            .unarchiveSession(archivedSessionId)
            .catch((error) => {
              logWarn(
                '[App] Failed to auto-restore archived session on submit',
                { cause: error }
              );
            });
        }
      }

      const submittedText = trimmedText;
      const restoredQueuedHeadText = restoredQueuedHeadTextRef.current;
      const isRestoredQueuedHeadSubmission =
        !blocksRunningSessionQueue &&
        restoredQueuedHeadText !== null &&
        submittedText === restoredQueuedHeadText;
      const shouldArmAutoDrain = shouldArmLocalPausedAutoDrain({
        isRestoredQueuedHeadSubmission,
        hasLocalPausedMessages: hasLocalPausedAfterEscQueuedMessages,
      });

      if (isRestoredQueuedHeadSubmission) {
        restoredQueuedHeadTextRef.current = null;
        escInterruptRequestedRef.current = false;
      }

      if (isCompactProcessing) {
        if (!blocksRunningSessionQueue) {
          queueManualCompactionMessage(submittedText, images, options?.files);
        }
        return;
      }

      const submittedQueuePlacement = resolveQueuePlacement(
        options?.queuePlacement
      );
      if (
        shouldQueueBehindLocalPausedMessages({
          hasLocalPausedMessages:
            shouldBlockForLocalPausedAfterEscQueuedMessages,
          isSlashCommand: blocksRunningSessionQueue,
          isRestoredQueuedHeadSubmission,
          isAgentRunning: agentRunning,
          isCancelling: isCancellingRef.current,
          queuePlacement: submittedQueuePlacement,
        })
      ) {
        queueLocalPausedMessage(submittedText, images, options?.files);
        return;
      }

      // Queueable prompts must be parked locally whenever an Esc interrupt is
      // still settling, so we never race the daemon's
      // QUEUED_MESSAGES_DISCARDED drain. Three signals cover this:
      //   1. Existing LocalDeferredAfterEsc items (FIFO preservation).
      //   2. Esc was synchronously requested, but React has not necessarily
      //      rendered `isCancelling` yet.
      //   3. `isCancelling` is still true — the daemon interrupt is in
      //      flight even though sessionStatus may already say Idle. Without
      //      this, a follow-up prompt would be sent as a new turn AND
      //      restored into the chat input from the discard notification,
      //      producing the duplicate-user-message bug (FAC-19025).
      // The Esc flag is deliberately consumed here (and on restored-head
      // submissions) instead of being reset when the session reports Idle:
      // a time-based reset re-opens the FAC-19025 window between
      // stopAgentWithTimeout resolving and QUEUED_MESSAGES_DISCARDED
      // arriving. Accepted cost: the first prompt after an Esc interrupt
      // drains through the local deferred queue (~100 ms).
      const shouldDeferUntilInterruptSettles =
        !blocksRunningSessionQueue &&
        !isRestoredQueuedHeadSubmission &&
        (hasLocalDeferredQueuedMessages ||
          escInterruptRequestedRef.current ||
          isCancellingRef.current);

      if (shouldDeferUntilInterruptSettles) {
        escInterruptRequestedRef.current = false;
        queueLocalDeferredMessage(submittedText, images, options?.files);
        return;
      }

      // Wait for any ongoing cancellation to complete before dispatching.
      if (isCancellingRef.current) {
        try {
          await stopAgentWithTimeoutRef.current(1000);
        } catch (error) {
          logWarn('[App] Cancellation timeout while waiting for submission', {
            cause: error,
          });
        }
      }

      // While the agent is running, a slash command's busy policy
      // (architecture §6) decides its fate instead of the pre-mission blanket
      // silent drop. Idle submissions and steer-or-queue commands never reach
      // here (blocksRunningSessionQueue is false for steer-or-queue).
      if (agentRunning && blocksRunningSessionQueue) {
        const dispatch = decideSlashBusyDispatch({
          command: matchedSlashCommand,
          hasArgs: slashCommandHasArgs,
          isAgentRunning: agentRunning,
        });
        switch (dispatch) {
          case SlashBusyDispatch.RunNow:
          case SlashBusyDispatch.Interrupt:
          case SlashBusyDispatch.SteerOrQueue:
            // Fall through to processAndRun: immediate panes/receipts execute
            // now, /quit interrupts, steer-or-queue steers. None are dropped.
            break;
          case SlashBusyDispatch.ConfirmInterrupt: {
            // Conversation/session mutators (§4.1): ask before interrupting the
            // turn. On confirm, the run is stopped and the command executes on
            // the now-idle agent (opening whatever UI it normally would,
            // skipping its own redundant confirm). On decline, the run is
            // untouched and the submitted text is restored to the input.
            const prompt = matchedSlashCommand
              ? buildBusyConfirmInterruptPrompt(matchedSlashCommand, {
                  scheduledLoopCount: scheduledTaskCountRef.current,
                })
              : undefined;
            // Snapshot text + attachments so they survive the confirm round-trip:
            // accept re-runs with the same images/files; decline restores both
            // into the draft instead of dropping the attachments.
            const { perform, onDecline } = buildBusyConfirmInterruptActions({
              submittedText,
              images,
              options,
              run: (runText, runImages, runOptions) => {
                void processAndRun(runText, runImages, runOptions, {
                  busyInterruptConfirmed: true,
                });
              },
              restoreText: setChatInputValue,
              restoreAttachments: setChatDraftAttachments,
            });
            confirmInterrupt.request(perform, { prompt, onDecline });
            return;
          }
          case SlashBusyDispatch.RejectBusy:
            // Idle-only mutators submitted mid-run surface an explicit receipt
            // and never mutate the live run; they are neither queued nor
            // silently dropped.
            emitIdleOnlyCommandReceipt(trimmedText.split(/\s+/)[0]);
            return;
          case SlashBusyDispatch.ErrorUnknown:
            addEmphemeralSystemMessage(
              getI18n().t('commands:slashMessages.unknownCommand', {
                command: trimmedText.split(/\s+/)[0],
              }),
              {
                messageType: MessageType.SystemNotification,
                visibility: MessageVisibility.UserOnly,
              }
            );
            return;
          default:
            return assertNever(dispatch);
        }
      }

      // processAndRun → runAgent → DaemonSessionController.addUserMessage
      // already gates on DroidWorkingState: it streams immediately when the
      // droid is idle and queues the message in SSM when the droid is busy.
      // Enter uses the steering queue drained between tool calls; Ctrl+Enter
      // uses the end-of-loop queue.
      // A rejection already told the user why (RejectedWithNotice), so this
      // only unwinds the auto-drain arming instead of adding a second,
      // less specific error on top of it.
      const outcome = await processAndRun(submittedText, images, options);
      if (shouldArmAutoDrain) {
        localPausedAutoDrainArmedRef.current =
          outcome === MessageSubmissionOutcome.Accepted;
      }
    },
    [
      processAndRun,
      isAgentRunning,
      allModelsBlocked,
      allModelsBlockedMessageKey,
      addEmphemeralSystemMessage,
      emitIdleOnlyCommandReceipt,
      hasLocalDeferredQueuedMessages,
      shouldBlockForLocalPausedAfterEscQueuedMessages,
      queueLocalDeferredMessage,
      queueLocalPausedMessage,
      hasLocalPausedAfterEscQueuedMessages,
      isCompactProcessing,
      isCurrentSessionArchived,
      queueManualCompactionMessage,
      exitTranscriptHistoryToLiveChat,
      confirmInterrupt,
      setChatInputValue,
    ]
  );

  /**
   * Runs a slash command typed in the Droids view composer. Panes and notices
   * show in the view, settings commands change the next droid, prompt
   * commands start one, and session commands run in the conversation.
   */
  const runDroidsViewCommand = async (
    text: string,
    images?: ImageAttachment[],
    options?: ChatSubmitOptions
  ): Promise<boolean> => {
    const view = droidsViewRef.current;
    const trimmedText = text.trim();
    const commandText = trimmedText.slice(1);
    const name = extractSlashCommandName(trimmedText) ?? '';

    if (DROIDS_VIEW_CHAT_COMMANDS.includes(name)) {
      // The command runs in the conversation, which no pick may switch
      // away from afterwards.
      await droidScreenSwitches.abandonPicks();
      const previousSessionId = getSessionService().getCurrentSessionId();
      const chatDraft = chatDraftRef.current;
      const chatCursor = chatCursorPositionRef.current;
      const chatAttachments = chatDraftAttachmentsRef.current;
      // The conversation's draft belongs to that conversation, so it leaves
      // the composer before the command runs; text typed while the command is
      // in flight belongs to whatever conversation is on screen afterwards.
      setChatInputValue('');
      handleCloseDroidsView();
      await handleSubmit(trimmedText, images, options);
      if (getSessionService().getCurrentSessionId() === previousSessionId) {
        if (chatDraft) setChatInputValue(chatDraft);
      } else if (previousSessionId && chatDraft) {
        view.conversationDrafts.current.set(previousSessionId, {
          text: chatDraft,
          cursor: chatCursor,
          attachments: chatAttachments,
        });
      }
      return true;
    }

    await ensureSlashCommandExecutionReady(commandText);
    const showNotice = (content: string) => view.setFeedback(content);
    if (commandRegistry.rejectUnsupportedCommand(commandText, showNotice)) {
      return false;
    }
    if (commandRegistry.hasDeferredPromptResolver(commandText)) {
      // The new droid resolves custom commands, skills and prompt commands.
      return await view.submit(trimmedText, images, options);
    }
    // The interval, bare and subcommand forms schedule on the conversation.
    if (name === 'loop') {
      view.setFeedback(
        getI18n().t('common:droidsView.commandUnavailable', { command: name })
      );
      return false;
    }
    // /settings opens the composer's target, never the conversation behind
    // the view.
    const settingsTarget = name === 'settings' ? view.context : undefined;
    if (settingsTarget?.template) {
      view.setFeedback(
        getI18n().t('common:settings.remote.startDroidFirst', {
          machine: safeDroidText(settingsTarget.template.name),
        })
      );
      return false;
    }
    if (settingsTarget && settingsTarget.machineId !== LOCAL_MACHINE_ID) {
      setRemoteSettingsTarget({
        machineId: settingsTarget.machineId,
        machine: getDroidComputerName(
          settingsTarget.machineId,
          view.targetMachine,
          view.templateNames
        ),
        cwd: settingsTarget.cwd,
        connect: () => view.connectMachine(settingsTarget.machineId),
      });
      return true;
    }

    const result = await commandRegistry.execute(commandText, {
      ...buildCommandContext(),
      ...(name === 'settings' && { remoteDroid: undefined }),
      addEphemeralSystemMessage: showNotice,
      receipt: showNotice,
      // Repaints redraw the conversation, which is not on screen.
      clearTerminal: undefined,
      forceUIRefresh: undefined,
      currentModelId: view.context
        ? getNewDroidModel(view.context).model || undefined
        : undefined,
      updateSettings: async (settings) =>
        view.updateContext(
          view.context
            ? toNewDroidModelSettings(view.context, settings)
            : settings
        ),
      showReviewFlow: () => {
        void reviewManager.open((_openingLine, fullMessage) => {
          void droidsViewRef.current.submit(fullMessage);
        });
      },
    });
    if (!result.handled) {
      return await view.submit(
        escapeUserMessageSystemTags(trimmedText),
        images,
        options
      );
    }
    if (typeof result.insertText === 'string') {
      view.inputApiRef.current?.setInput(result.insertText);
      return true;
    }
    const overrides = {
      ...(result.modelOverride && { modelId: result.modelOverride }),
      ...(result.reasoningEffortOverride && {
        reasoningEffort: result.reasoningEffortOverride,
      }),
    };
    if (result.messageText) {
      return await view.submit(result.messageText, images, options, overrides);
    }
    if (result.shouldRunAgent) {
      return await view.submit(
        escapeUserMessageSystemTags(trimmedText),
        images,
        options,
        overrides
      );
    }
    return true;
  };

  // The inline prompt and the shell's staged Enter both take the path a typed
  // Enter takes, so the same gates (enterprise policy, blocked models) refuse
  // them with the same message instead of a turn-owner error.
  useEffect(() => {
    const trimmedInitialPrompt = initialPrompt?.trim();
    if (
      initialPromptSubmittedRef.current ||
      !trimmedInitialPrompt ||
      !initialResumeSettled ||
      sessionStatus !== AgentStatusState.Idle
    ) {
      return;
    }

    initialPromptSubmittedRef.current = true;
    void handleSubmit(trimmedInitialPrompt);
  }, [handleSubmit, initialPrompt, initialResumeSettled, sessionStatus]);

  const finalizeModelSwitch = useCallback(
    async (model: string, effort?: ReasoningEffort) => {
      // Read the drain-open flag synchronously up front (the /model pane calls
      // this on apply, before it closes), so a drain-opened switch is detected
      // even though the draining ref was already cleared when the /model
      // command's dispatch resolved. Only reachable from the /model pane, so an
      // idle inline picker / spec switch never contaminates it (VAL-CROSS-011).
      const sessionService = getSessionService();
      // Use async switchModel from SessionController
      // This handles compaction automatically when switching providers
      const result = await switchModelWithNotice(model, effort);

      if (!result.success) {
        logWarn('[App] Model switch failed', {
          cause: result.error || 'Unknown error',
        });
        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.modelSwitchFailed'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return;
      }

      // Propagate the model switch to the daemon, awaited so it is durable
      // before the /model pane closes.
      await updateSettings({ modelId: model, reasoningEffort: effort });

      // In orchestrator sessions, warn when switching away from GPT-5.2 + High
      if (
        isMissionOrchestratorSession(sessionService.getCurrentSessionTags())
      ) {
        // Determine the effective reasoning effort
        // If effort was explicitly passed, use it; otherwise get from model config
        const effectiveEffort =
          effort ?? getTuiModelConfig(model).defaultReasoningEffort;
        const isRecommendedConfig =
          MISSION_ORCHESTRATOR_RECOMMENDED_MODELS.includes(model) &&
          MISSION_ORCHESTRATOR_MIN_REASONING_EFFORTS.includes(effectiveEffort);

        if (!isRecommendedConfig) {
          addEmphemeralSystemMessage(MISSION_ORCHESTRATOR_MODEL_WARNING, {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          });
        }
      }
    },
    [switchModelWithNotice, addEmphemeralSystemMessage, updateSettings]
  );

  const finalizeSpecModeModelSwitch = useCallback(
    async (model: string, effort?: ReasoningEffort) => {
      const result = await switchSpecModeModelWithNotice(model, effort);

      if (!result.success) {
        logWarn('[App] Spec mode model switch failed (finalize)', {
          cause: result.error || 'Unknown error',
        });
        return;
      }

      void updateSettings({
        specModeModelId: model,
        specModeReasoningEffort: effort,
        ...(interactionMode !== null && { interactionMode }),
      });
    },
    [interactionMode, switchSpecModeModelWithNotice, updateSettings]
  );

  // ── ModelSelector pane wiring ─────────────────────────────────────────────
  // The /model picker pane (ModelSelectorPane) owns its pending-selection and
  // reasoning-effort sub-view state; app.tsx owns the actual switches, default
  // persistence, and settings propagation, exposed here via context.
  const applyMissionModel = useCallback(
    async (
      target: 'orchestrator' | 'worker' | 'validator',
      model: string,
      effort?: ReasoningEffort
    ) => {
      missionModelTabRef.current = target;
      if (target === 'orchestrator') {
        await finalizeModelSwitch(model, effort);
        return;
      }
      const resolvedEffort =
        effort ??
        getTuiModelConfig(model).supportedReasoningEfforts[0] ??
        ReasoningEffort.None;
      if (target === 'validator') {
        await updateMissionSessionSettings({
          validationWorkerModel: model,
          validationWorkerReasoningEffort: resolvedEffort,
        });
      } else {
        await updateMissionSessionSettings({
          workerModel: model,
          workerReasoningEffort: resolvedEffort,
        });
      }
    },
    [finalizeModelSwitch, updateMissionSessionSettings]
  );

  const setMainDefaultModel = useCallback(
    async (modelId: string, reasoningEffort?: ReasoningEffort) => {
      const effort = reasoningEffort ?? getModelDefaultReasoningEffort(modelId);
      const modelName = getTuiModelConfig(modelId).shortDisplayName;
      const effortName = getReasoningEffortDisplayName(effort);
      try {
        await getTuiDaemonAdapter().updateDefaultSettings({
          modelId,
          reasoningEffort: effort,
        });
        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.defaultModelSet', {
            model: modelName,
            effort: effortName,
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      } catch (error) {
        logWarn('[App] Failed to set default model', { cause: error });
        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.defaultModelFailed'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      }
    },
    [addEmphemeralSystemMessage]
  );

  const setSpecDefaultModel = useCallback(
    async (modelId: string, reasoningEffort?: ReasoningEffort) => {
      const effort = reasoningEffort ?? getModelDefaultReasoningEffort(modelId);
      const modelName = getTuiModelConfig(modelId).shortDisplayName;
      const effortName = getReasoningEffortDisplayName(effort);
      try {
        await getTuiDaemonAdapter().updateDefaultSettings({
          specModeModelId: modelId,
          specModeReasoningEffort: effort,
        });
        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.defaultModelSet', {
            model: `${modelName} (spec)`,
            effort: effortName,
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      } catch (error) {
        logWarn('[App] Failed to set default spec model', { cause: error });
        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.defaultModelFailed'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      }
    },
    [addEmphemeralSystemMessage]
  );

  const setMissionDefaultModel = useCallback(
    (target: 'orchestrator' | 'worker' | 'validator', modelId: string) => {
      const settingsService = getSettingsService();
      const effectiveModelId =
        target === 'orchestrator'
          ? modelId
          : resolveIfFactoryRouterOrFallback(modelId, {
              slotLabel:
                target === 'worker'
                  ? 'missionWorkerModel'
                  : 'missionValidationWorkerModel',
              sessionId: getSessionService().getCurrentSessionId() ?? undefined,
            });
      const effort = getTuiModelConfig(effectiveModelId).defaultReasoningEffort;
      if (target === 'orchestrator') {
        settingsService.setMissionOrchestratorModel(effectiveModelId);
        settingsService.setMissionOrchestratorReasoningEffort(effort);
      } else if (target === 'worker') {
        settingsService.setMissionWorkerModel(effectiveModelId);
        settingsService.setMissionWorkerReasoningEffort(effort);
      } else {
        settingsService.setMissionValidationWorkerModel(effectiveModelId);
        settingsService.setMissionValidationWorkerReasoningEffort(effort);
      }
      addEmphemeralSystemMessage(
        `Saved ${getTuiModelConfig(effectiveModelId).shortDisplayName} as the default ${target} model.`,
        { messageType: MessageType.Text }
      );
    },
    [addEmphemeralSystemMessage]
  );

  const clearSpecModelSelection = useCallback(() => {
    void updateSettings({
      specModeModelId: null,
      specModeReasoningEffort: null,
    });
    setShowSpecModeOption(false);
  }, [updateSettings]);

  const openSpecModeConfigFromModelPane = useCallback(() => {
    paneController.closePane();
    setShowSpecModeConfigurator(true);
  }, [paneController]);

  const modelSelectorWiring = useMemo<ModelSelectorPaneWiring>(
    () => ({
      mainModel,
      mainReasoningEffort,
      specModeModel,
      specReasoningEffort,
      interactionMode,
      isMissionMode: isLegacyMissionMode,
      defaultModel,
      defaultSpecModeModel,
      missionInitialTab: missionModelTabRef.current,
      missionWorkerModel,
      missionWorkerReasoningEffort,
      missionValidatorModel,
      missionValidatorReasoningEffort,
      missionDefaults: {
        orchestrator: missionDefaults.orchestrator,
        workerModel: missionDefaults.workerModel,
        validationWorkerModel: missionDefaults.validationWorkerModel,
      },
      sessionModels: remoteSessionModels,
      applyMainModel: finalizeModelSwitch,
      applySpecModel: finalizeSpecModeModelSwitch,
      applyMissionModel,
      setMainDefault: setMainDefaultModel,
      setSpecDefault: setSpecDefaultModel,
      setMissionDefault: setMissionDefaultModel,
      clearSpecModel: clearSpecModelSelection,
      openSpecModeConfig: openSpecModeConfigFromModelPane,
    }),
    [
      mainModel,
      mainReasoningEffort,
      specModeModel,
      specReasoningEffort,
      interactionMode,
      isLegacyMissionMode,
      defaultModel,
      defaultSpecModeModel,
      missionWorkerModel,
      missionWorkerReasoningEffort,
      missionValidatorModel,
      missionValidatorReasoningEffort,
      missionDefaults,
      remoteSessionModels,
      finalizeModelSwitch,
      finalizeSpecModeModelSwitch,
      applyMissionModel,
      setMainDefaultModel,
      setSpecDefaultModel,
      setMissionDefaultModel,
      clearSpecModelSelection,
      openSpecModeConfigFromModelPane,
    ]
  );

  const handleCompactCancel = useCallback(() => {
    resetCompressionState();
  }, [resetCompressionState]);

  const handleCompactAbort = useCallback(() => {
    try {
      compactionAbortRef.current?.abort();
    } catch (error) {
      setIsCompactProcessing(false);
      resetCompressionState();
      logWarn('[App] Failed to abort compaction from confirmation', {
        cause: error,
      });
      clearManualCompactionProcessingState();
    }
  }, [resetCompressionState, clearManualCompactionProcessingState]);

  const handleCompactConfirm = useCallback(
    async (
      instructionsOverride?: string,
      modeOverride?: 'compress' | 'handoff'
    ) => {
      setChatInputValue('');
      let currentSessionId: string | null = null;
      let compactionQueued: QueuedUserMessageState[] = [];
      try {
        setIsCompactProcessing(true);

        currentSessionId = getSessionService().getCurrentSessionId();
        if (!currentSessionId) {
          addEmphemeralSystemMessage(
            getI18n().t('common:appMessages.noActiveSessionToCompact'),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
          resetCompressionState();
          return;
        }
        const isHandoff = (modeOverride ?? compressionMode) === 'handoff';
        if (
          isHandoff &&
          !confirmScheduledTaskLeave({
            actionKey: 'compact-session',
            repeatInstruction:
              'Confirm handoff again to continue in a new session.',
          })
        ) {
          resetCompressionState();
          return;
        }
        manualCompactionQueueSessionIdRef.current = currentSessionId;

        const adapter = getTuiDaemonAdapter();
        const instructions = (
          instructionsOverride ?? compressionInstructions
        )?.trim();
        const compactionResult = await adapter.compactSession(
          currentSessionId,
          instructions,
          isHandoff ? 'handoff' : undefined
        );

        resetCompressionState();

        if (isHandoff) {
          if (adapter.getRemoteDroidMachineId(currentSessionId)) {
            // The summary session lives on the droid's machine. Static only
            // appends, so the previous conversation stays printed without a
            // replay.
            await showDroidSession(compactionResult.newSessionId);
            redrawSession();
          } else {
            await resumeSession({
              sessionId: compactionResult.newSessionId,
              skipDaemonEnsure: true,
              skipScheduledTaskLeaveWarning: true,
            });
            await initializeDaemonSession(compactionResult.newSessionId);
          }
          // The daemon closes the old session asynchronously; take its queue
          // immediately after initialization and before the next await.
          compactionQueued =
            takeManualCompactionQueuedMessages(currentSessionId);
        } else if (compactionResult.newSessionId !== currentSessionId) {
          throw new MetaError('Compression changed the active session');
        } else {
          compactionQueued =
            takeManualCompactionQueuedMessages(currentSessionId);
        }
        addEmphemeralSystemMessage(
          isHandoff
            ? getI18n().t('common:appMessages.loadedSummary', {
                sessionId: currentSessionId,
              })
            : instructions
              ? getI18n().t('common:compaction.completedWithInstructions', {
                  instructions,
                })
              : getI18n().t('common:compaction.completed'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );

        await drainManualCompactionQueuedMessages(
          compactionQueued,
          currentSessionId
        );
      } catch (error) {
        if (!isAbortError(error)) {
          logException(error, 'Error running /compact flow');
          const detail = error instanceof Error ? error.message : String(error);
          addEmphemeralSystemMessage(
            getI18n().t('errors:agent.compactFailed', { detail }),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
        }
        resetCompressionState();
        if (currentSessionId) {
          // Replay the snapshot plus anything still queued if we failed before the
          // snapshot ran (the second take no-ops once the snapshot already drained).
          await drainManualCompactionQueuedMessages(
            [
              ...compactionQueued,
              ...takeManualCompactionQueuedMessages(currentSessionId),
            ],
            currentSessionId
          );
        }
      } finally {
        clearManualCompactionProcessingState();
      }
    },
    [
      setChatInputValue,
      addEmphemeralSystemMessage,
      confirmScheduledTaskLeave,
      compressionInstructions,
      compressionMode,
      resetCompressionState,
      resumeSession,
      initializeDaemonSession,
      showDroidSession,
      redrawSession,
      takeManualCompactionQueuedMessages,
      drainManualCompactionQueuedMessages,
      clearManualCompactionProcessingState,
    ]
  );
  handleCompactConfirmRef.current = handleCompactConfirm;

  const handleLoginSuccess = useCallback(async () => {
    // The login flow has already persisted the new credentials. Tear down the
    // old authenticated connection before constructing a daemon for the new
    // account.
    await rotateTuiDaemonAuthenticationContext();
    resetFeatureFlagCache();
    if (getRuntimeAuthConfig().deployment?.kind === 'customer-prem') {
      const user = await getValidAuthedUser(getRuntimeAuthConfig());
      if (!user?.orgId) {
        await onLoggedOut();
        return;
      }
    }
    // Await org-managed settings reload so policies are applied before
    // creating the replacement session.
    await getSettingsService().reloadOrgSettings();
    const newSessionId = await createSessionViaController();
    if (!(await initializeDaemonSession(newSessionId))) {
      throw new MetaError(getI18n().t('errors:sessionInitAfterLoginFailed'), {
        sessionId: newSessionId,
      });
    }
    redrawSession();
    addEmphemeralSystemMessage(getI18n().t('common:appMessages.authSuccess'), {
      messageType: MessageType.Text,
    });
    const notice = getLoginSavedToDiskNotice();
    if (notice) {
      addEmphemeralSystemMessage(notice, {
        messageType: MessageType.SystemNotification,
      });
    }
  }, [
    addEmphemeralSystemMessage,
    createSessionViaController,
    initializeDaemonSession,
    onLoggedOut,
    redrawSession,
  ]);

  const handleIdeExtensionComplete = useCallback(
    ({ installed, connected }: { installed: boolean; connected: boolean }) => {
      const wasUpdate = ideExtensionPromptState.isUpdate;
      setIdeExtensionPromptState({ show: false, isUpdate: false });
      if (installed && !connected) {
        const action = wasUpdate ? 'updated' : 'installed';
        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.ideExtensionSuccess', { action }),
          { messageType: MessageType.Text }
        );
      }
    },
    [ideExtensionPromptState.isUpdate, addEmphemeralSystemMessage]
  );

  const handleIdeExtensionConnected = useCallback(() => {
    refreshClientFromManager();
    const manager = IdeContextManager.getInstance();
    const instanceInfo = manager.getConnectedInstanceInfo();
    const ideName = instanceInfo?.ideName || 'IDE';
    addEmphemeralSystemMessage(
      getI18n().t('common:appMessages.ideConnected', { name: ideName }),
      { messageType: MessageType.Text }
    );
  }, [refreshClientFromManager, addEmphemeralSystemMessage]);

  const handleIdeInstanceConnecting = useCallback(() => {
    setConnectionStatus(IdeConnectionStatus.Connecting);
  }, [setConnectionStatus]);

  const handleIdeInstanceComplete = useCallback(
    (connected: boolean, instanceName?: string) => {
      const wasConnected = ideInstanceSelectorState.initialConnectedInstance;
      setIdeInstanceSelectorState({ show: false });
      if (connected) {
        refreshClientFromManager();
        if (instanceName) {
          addEmphemeralSystemMessage(
            getI18n().t('common:appMessages.ideConnected', {
              name: instanceName,
            }),
            { messageType: MessageType.Text }
          );
        }
      } else {
        setConnectionStatus(IdeConnectionStatus.Disconnected);
        if (wasConnected) {
          addEmphemeralSystemMessage(
            getI18n().t('common:appMessages.ideDisconnected', {
              name: wasConnected.ideName,
            }),
            { messageType: MessageType.Text }
          );
        }
      }
    },
    [
      ideInstanceSelectorState.initialConnectedInstance,
      refreshClientFromManager,
      addEmphemeralSystemMessage,
      setConnectionStatus,
    ]
  );

  const handleIdeInstanceDisconnect = useCallback(async () => {
    await ideInstanceSelectorState.onDisconnect?.();
  }, [ideInstanceSelectorState.onDisconnect]);

  const handleLimitsSelect = useCallback(
    (action: LimitsAction) => {
      // `/limits` is `immediate`, so the panel opens over a live stream. But the
      // "Switch to Droid Core" choice swaps the session model, so block just
      // that action with an idle-only receipt while the agent runs. The Extra
      // Usage actions only open a browser or update an org setting and are
      // always safe. The automatic 402 flow uses the reserved token-limit
      // surface, not this command pane.
      if (action === TokenLimitAction.DroidCore && isAgentRunning()) {
        dismissTokenLimitChoice();
        emitIdleOnlyCommandReceipt(
          getI18n().t('common:usageLimits.preferences.switchToDroidCore')
        );
        return;
      }
      void handleTokenLimitChoice(action);
    },
    [
      handleTokenLimitChoice,
      isAgentRunning,
      dismissTokenLimitChoice,
      emitIdleOnlyCommandReceipt,
    ]
  );

  const handleLimitsCancel = useCallback(() => {
    void handleTokenLimitChoice(TokenLimitAction.Cancel);
  }, [handleTokenLimitChoice]);

  const pickerPanesWiring = useMemo<PickerPanesWiring>(
    () => ({
      redraw: redrawSession,
      onThemeSelect: (themeName) => {
        if (!applyThemeSelection(themeName)) {
          return false;
        }
        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.themeChanged', { name: themeName }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return true;
      },
      onLanguageSelect: async (locale) => {
        await applyLanguage(locale);
        addEmphemeralSystemMessage(
          getI18n().t('common:language.switched', { locale }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        redrawSession();
      },
      onCopySelect: (selection) => {
        void handleCopySelectorSelect(selection);
      },
      onRewindSelect: (option) => {
        void handleRewindSelect(option);
      },
      onSessionTreeSelect: (selection) => {
        void handleSessionTreeSelect(selection);
      },
      onLoginSuccess: handleLoginSuccess,
      isAgentRunning,
      onInterruptRun: () => stopAgentWithTimeout(2000),
      onCompactConfirm: handleCompactConfirm,
      onCompactCancel: handleCompactCancel,
      onCompactAbort: handleCompactAbort,
      onArchiveConfirm: handleArchiveConfirm,
      onArchiveCancel: handleArchiveCancel,
      onDroidsExitConfirm: handleDroidsExitConfirm,
      onDroidsExitCancel: handleDroidsExitCancel,
      droidsExitImpact,
      droidsExiting,
      onLimitsSelect: handleLimitsSelect,
      onLimitsCancel: handleLimitsCancel,
      onIdeExtensionComplete: handleIdeExtensionComplete,
      onIdeExtensionConnected: handleIdeExtensionConnected,
      onIdeInstanceComplete: handleIdeInstanceComplete,
      onIdeInstanceConnecting: handleIdeInstanceConnecting,
      onIdeInstanceDisconnect: handleIdeInstanceDisconnect,
    }),
    [
      redrawSession,
      addEmphemeralSystemMessage,
      handleCopySelectorSelect,
      handleRewindSelect,
      handleSessionTreeSelect,
      handleLoginSuccess,
      isAgentRunning,
      stopAgentWithTimeout,
      handleCompactConfirm,
      handleCompactCancel,
      handleCompactAbort,
      handleArchiveConfirm,
      handleArchiveCancel,
      handleDroidsExitConfirm,
      handleDroidsExitCancel,
      droidsExitImpact,
      droidsExiting,
      handleLimitsSelect,
      handleLimitsCancel,
      handleIdeExtensionComplete,
      handleIdeExtensionConnected,
      handleIdeInstanceComplete,
      handleIdeInstanceConnecting,
      handleIdeInstanceDisconnect,
    ]
  );

  const btwPaneWiring = useMemo<BtwPaneWiring>(
    () => ({
      entries: btwEntries,
      onSubmitQuestion: handleSubmitBtwQuestion,
      onRemoveEntry: (id) => btwManager?.removeEntry(id),
      onDismiss: handleDismissBtwScrollView,
    }),
    [
      btwEntries,
      handleSubmitBtwQuestion,
      btwManager,
      handleDismissBtwScrollView,
    ]
  );

  // A session or mission chosen from a picker opened in the Droids view opens
  // in the conversation, so the view closes first, as leaveDroidsView does.
  const leavingDroidsView = useCallback(
    <Args extends unknown[]>(action: (...args: Args) => unknown) =>
      async (...args: Args): Promise<void> => {
        if (showDroidsView) await leaveDroidsView();
        await action(...args);
      },
    [showDroidsView, leaveDroidsView]
  );

  // Opens a session chosen in the picker or named by `/sessions <id>`.
  const selectSession = useCallback(
    (session: SelectableSession) => {
      // The Droids view keeps the droid on screen running, as when opening
      // a row, so there is no run to interrupt. A Missions 1.0 mission holds
      // the screen and cannot return to the view, so it takes the
      // conversation path instead.
      const inDroidsView =
        showDroidsView && session.decompSessionType === undefined;
      if (inDroidsView) setSessionSelectorData(null);
      void (async () => {
        // The daemon refuses to load an archived session, so opening one
        // restores it first, as sending a message to it would. The interrupt
        // check runs after the restore so it sees a run started meanwhile.
        if (session.archivedAt) {
          try {
            await getTuiDaemonAdapter().unarchiveSession(session.id);
          } catch (error) {
            logException(error, 'Failed to restore archived session to open');
            const message = getI18n().t(
              'commands:slashMessages.errorRestoringSession'
            );
            if (inDroidsView) {
              droidsView.setFeedback(message);
            } else {
              addEmphemeralSystemMessage(message, {
                messageType: MessageType.Text,
              });
            }
            return;
          }
        }
        if (inDroidsView) {
          await openDroid(session.id);
          return;
        }
        requestLeaveSession(
          leavingDroidsView(() => handleSessionSelect(session.id))
        );
      })();
    },
    [
      showDroidsView,
      droidsView,
      openDroid,
      requestLeaveSession,
      leavingDroidsView,
      handleSessionSelect,
      addEmphemeralSystemMessage,
    ]
  );
  selectSessionRef.current = selectSession;

  // A lead on this machine replaces the session on screen, so a running turn
  // that would stop asks first. A lead elsewhere, or here in a new worktree,
  // starts as a session of its own with New Mission showing its progress.
  // Only switching to a lead elsewhere may interrupt the session on screen.
  const handleStartMissionV2 = useCallback(
    async (
      { title, choice, snapshot, cwd, worktree }: NewMissionV2Request,
      onProgress: (line: string) => void
    ) => {
      // A /missions opened again during the start is not this start's to
      // close or to show its failure in.
      const pickerId = missionsMenuDataRef.current?.requestId;
      const isStartingPicker = () =>
        pickerId !== undefined &&
        missionsMenuDataRef.current?.requestId === pickerId;
      const startedElsewhere = () =>
        addEmphemeralSystemMessage(
          getI18n().t('common:newMission.startedElsewhere', { title }),
          USER_NOTICE
        );
      // Resolves to null when the lead did not start and the reason was
      // shown here, as New Mission no longer shows.
      const startLeadSession = async (): Promise<string | null> => {
        const sessionId = generateUUID();
        try {
          await startMissionLeadSession({
            sessionId,
            title,
            choice,
            snapshot,
            cwd,
            worktree,
            connectMachine: droidsView.connectMachine,
            onProgress,
          });
        } catch (error) {
          // New Mission shows the reason while it is still the one showing.
          if (isStartingPicker()) {
            throw error;
          }
          logException(error, 'Failed to start a Mission V2 lead', {
            machineType: choice.kind,
          });
          addEmphemeralSystemMessage(
            getI18n().t('common:newMission.startFailed', {
              error: safeErrorText(error),
            }),
            USER_NOTICE
          );
          return null;
        }
        return sessionId;
      };
      if (choice.kind === MissionMachineTargetKind.Local) {
        // The confirm's close clears the menu before a decline, so the list
        // as New Mission last saw it is the fallback.
        const menu = missionsMenuDataRef.current;
        const reopen = (error?: string) => {
          setMissionsMenuData((current) => {
            const base = current ?? menu;
            return base
              ? {
                  ...base,
                  newMissionV2Draft: {
                    title,
                    choiceKey: missionLeadChoiceKey(choice),
                    ...(error ? { error } : {}),
                  },
                }
              : null;
          });
        };
        // The session loads the folder's project hooks and MCP servers as it
        // starts there, so an untrusted folder asks first, as `/cwd` does.
        if (cwd && !(await requestFolderTrust(cwd))) {
          reopen();
          return;
        }
        if (worktree) {
          // The daemon makes the worktree as the lead's session starts, so
          // the lead starts as a session of its own, as a droid in a new
          // worktree does, and opens once made; opening it moves this TUI
          // into the worktree. A running turn still asks first, before
          // anything is made, and the lead then opens without asking again.
          const openLeadInWorktree = async () => {
            const pickerShown = isStartingPicker();
            const sessionId = await startLeadSession();
            if (sessionId === null) return;
            // Leaving New Mission during the start, or a /missions opened
            // after a confirm closed it, leaves the screen as it is.
            if (
              !isStartingPicker() &&
              (pickerShown || missionsMenuDataRef.current !== null)
            ) {
              startedElsewhere();
              return;
            }
            onProgress(getI18n().t('common:newMission.progressOpening'));
            // The lead runs already, so failing to open it must not send New
            // Mission back to a step that would start another.
            await leavingDroidsView(() =>
              openMissionLeadSession(sessionId)
            )().catch(reportMissionOpenFailure);
          };
          // New Mission shows the progress and a failed start's reason while
          // this waits; a confirm that closes it may leave this pending.
          await new Promise<void>((resolve, reject) => {
            requestLeaveSession(
              () => openLeadInWorktree().then(resolve, reject),
              {
                onDecline: () => {
                  reopen();
                  resolve();
                },
              }
            );
          });
          return;
        }
        // The confirm dialog takes the Missions pane's slot, and its close
        // clears the menu; declining or a scheduled-task warning reopens New
        // Mission as it was, and a failed start reopens it with the reason.
        requestLeaveSession(
          leavingDroidsView(() =>
            handleNewMissionV2(title, cwd).then(
              (sessionId) => {
                if (sessionId === null) reopen();
              },
              (error: unknown) => {
                logException(error, 'Failed to create Mission V2 session');
                reopen(
                  getI18n().t('common:newMission.startFailed', {
                    error: safeErrorText(error),
                  })
                );
              }
            )
          ),
          { onDecline: () => reopen() }
        );
        return;
      }
      const sessionId = await startLeadSession();
      if (sessionId === null) return;
      // Leaving New Mission during the start leaves the screen as it is.
      if (!isStartingPicker()) {
        startedElsewhere();
        return;
      }
      onProgress(getI18n().t('common:newMission.progressOpening'));
      // The lead already runs on its machine, so declining the switch keeps
      // it running and says where to find it rather than reopening the form.
      requestLeaveSession(
        leavingDroidsView(() => openMissionLeadSession(sessionId)),
        { onDecline: startedElsewhere }
      );
    },
    [
      requestLeaveSession,
      leavingDroidsView,
      handleNewMissionV2,
      requestFolderTrust,
      droidsView.connectMachine,
      openMissionLeadSession,
      reportMissionOpenFailure,
      addEmphemeralSystemMessage,
    ]
  );

  // Live wiring for the tall manager bottom panes (§4 Manager variant). The
  // data mutates while a pane is open (list reloads, settings-file reloads, MCP
  // auth prompts) so the current lists/objects + hook controllers travel here;
  // the host mirrors open/close via the effect-syncs below.
  const managerPanesWiring = useMemo<ManagerPanesWiring>(
    () => ({
      sessions: sessionSelectorData ?? [],
      currentSessionId:
        activeSessionId ||
        getSessionService().getCurrentSessionId() ||
        undefined,
      onSessionSelect: (sessionId) =>
        selectSession(
          sessionSelectorData?.find(({ id }) => id === sessionId) ?? {
            id: sessionId,
          }
        ),
      onSessionCancel: () => {
        setSessionSelectorData(null);
        setSessionListMode('browse');
        setSessionRowCount(undefined);
        redrawSession();
      },
      onSessionArchive: handleSessionArchive,
      onSessionRestore: handleSessionRestore,
      onSessionRename: handleSessionRename,
      onSessionModeChange: setSessionListMode,
      sessionListMode,
      onSessionShowTree: (sessionId) => {
        void handleSessionShowTree(sessionId);
      },
      sessionRowCount,
      onSessionRowCountChange: setSessionRowCount,
      // Recomputed with the list, and every listing has settled whether the
      // index opened before it sets the list.
      sessionNotice: isSessionIndexDiskFull()
        ? getI18n().t('commands:slashMessages.errorLoadingSessionsDiskFull')
        : undefined,
      missions: missionsMenuData?.missions ?? [],
      missionsV2: missionsMenuData?.missionsV2 ?? [],
      missionsV2Availability:
        missionsMenuData?.missionsV2Availability ??
        MissionV2EntryAvailability.Disabled,
      currentMissionId: missionsMenuData?.currentMissionId ?? null,
      currentMissionV2Id: missionsMenuData?.currentMissionV2Id ?? null,
      ...buildMissionPaneCallbacks(confirmInterrupt, {
        handleMissionSelect: leavingDroidsView(handleMissionSelect),
        handleNewMission: leavingDroidsView(handleNewMission),
        handleExitMission: leavingDroidsView(handleExitMission),
      }),
      onMissionV2Select: (mission) => {
        const pickerId = missionsMenuData?.requestId;
        requestLeaveSession(
          leavingDroidsView(() => handleMissionV2Select(mission, pickerId))
        );
      },
      missionV2Opening,
      onMissionV2OpenCancel: cancelMissionV2Open,
      missionDefaults: {
        templateCatalog: droidsView.templateCatalog,
        templatesEnabled: droidsView.missionTemplatesEnabled,
        onOpen: () => {
          void getMachineInventory().refresh();
          // Past the catalog's freshness window, which an organization
          // switch since the last load does not reset.
          void droidsViewRef.current.loadTemplates(true);
        },
      },
      onStartMissionV2: handleStartMissionV2,
      missionV2Draft: missionsMenuData?.newMissionV2Draft,
      missionConnectMachine: droidsView.connectMachine,
      onMissionRename: handleMissionRename,
      onMissionV2Rename: handleMissionV2Rename,
      onMissionV2Archive: handleMissionV2Archive,
      missionsRenaming: missionsMenuData?.renaming === true,
      onMissionRenamingChange: (renaming) =>
        setMissionsMenuData((current) =>
          current ? { ...current, renaming } : current
        ),
      missionsPickedVersion,
      onMissionsVersionPicked: setMissionsPickedVersion,
      ...(missionsMenuData?.remote
        ? buildRemoteMissionPaneCallbacks(
            missionsMenuData.remote,
            handleRemoteMissionOpen
          )
        : {}),
      onMissionCancel: () => setMissionsMenuData(null),
      settings: settingsSelectorData,
      remoteSettings: remoteSettingsTarget,
      settingsInitialRow,
      onOpenLocalSettings: (row) => {
        setRemoteSettingsTarget(null);
        setSettingsInitialRow(row);
        setSettingsSelectorData(getSettingsService().getSettings());
      },
      settingsEditorStatus,
      onSettingsTranscriptRenderChanged: redrawSession,
      onActiveOrganizationChanged: refreshManagedSettingsAfterOrgChange,
      onEditSettingsFile: handleEditSettingsFile,
      onSettingsClose: () => {
        resetSettingsPane();
        setSettingsRowCount(undefined);
      },
      settingsRowCount,
      onSettingsRowCountChange: setSettingsRowCount,
      mcpSessionId: activeSessionId ?? '',
      isAgentRunning: isAgentActive,
      mcpAuthPending,
      addEphemeralSystemMessage: addEmphemeralSystemMessage,
      remoteSessionId: remoteSessionId ?? undefined,
      onRemoteSkillsChanged: refreshRemoteSkills,
      droidsMenu,
      skillsMenu,
      pluginMenu,
      hooksManager,
      missionRoster: hasMissionRoster
        ? {
            controller: missionRoster,
            onOpenDroidsView: droidsViewEnabled
              ? handleOpenDroidsViewFromRoster
              : undefined,
            onPastEnd: handleMissionRosterPastEnd,
          }
        : undefined,
    }),
    [
      sessionSelectorData,
      activeSessionId,
      selectSession,
      missionsPickedVersion,
      leavingDroidsView,
      confirmInterrupt,
      requestLeaveSession,
      handleSessionArchive,
      handleSessionRestore,
      handleSessionRename,
      handleSessionShowTree,
      redrawSession,
      sessionRowCount,
      sessionListMode,
      missionsMenuData,
      missionV2Opening,
      cancelMissionV2Open,
      handleMissionSelect,
      handleMissionV2Select,
      handleNewMission,
      handleStartMissionV2,
      droidsView.connectMachine,
      droidsView.templateCatalog,
      droidsView.missionTemplatesEnabled,
      handleExitMission,
      handleMissionRename,
      handleMissionV2Rename,
      handleMissionV2Archive,
      handleRemoteMissionOpen,
      settingsSelectorData,
      remoteSettingsTarget,
      settingsInitialRow,
      settingsEditorStatus,
      refreshManagedSettingsAfterOrgChange,
      handleEditSettingsFile,
      settingsRowCount,
      mcpAuthPending,
      isAgentActive,
      addEmphemeralSystemMessage,
      remoteSessionId,
      refreshRemoteSkills,
      droidsMenu,
      skillsMenu,
      pluginMenu,
      hooksManager,
      hasMissionRoster,
      missionRoster,
      droidsViewEnabled,
      handleOpenDroidsViewFromRoster,
      handleMissionRosterPastEnd,
    ]
  );

  const handleCreateSkillCancel = useCallback(() => {
    Metrics.addToCounter(Metric.SKILL_CREATE_COMMAND_CANCELLED_COUNT, 1);
    paneController.closePane();
  }, [paneController]);

  const handleCreateSkillStart = useCallback(
    async (description: string) => {
      Metrics.addToCounter(Metric.SKILL_CREATE_COMMAND_CONFIRMED_COUNT, 1);
      try {
        let created: { skillCreatorMessage: SkillCreatorMessageComponents };
        if (remoteSessionId) {
          // A droid on another machine keeps running there after the user
          // leaves it, scheduled tasks included.
          created = await createRemoteSkillSession({
            description,
            sessionId: remoteSessionId,
            openSession: async (sessionId) => {
              await showDroidSession(sessionId);
            },
          });
        } else {
          if (
            !confirmScheduledTaskLeave({
              actionKey: 'create-skill-session',
              repeatInstruction:
                'Start skill creation again to continue in a new session.',
            })
          ) {
            return;
          }

          const local = await createSkillSession({ description });

          // Load the new session via SessionController (updates activeSessionId)
          await loadSessionViaController({ sessionId: local.newSessionId });
          loadSession(local.newSession);
          created = local;
        }
        const { skillCreatorMessage } = created;

        paneController.closePane();

        setTimeout(() => {
          redrawSession();
          addEmphemeralSystemMessage(skillCreatorMessage.openingLine, {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          });
          void runAgent({
            message: skillCreatorMessage.instructionsMessage,
          });
        }, 50);
      } catch (error) {
        logException(error, 'Error creating skill session');
        addEmphemeralSystemMessage(
          error instanceof Error
            ? error.message
            : getI18n().t('errors:skillSessionFailed'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        paneController.closePane();
      }
    },
    [
      remoteSessionId,
      showDroidSession,
      confirmScheduledTaskLeave,
      loadSessionViaController,
      loadSession,
      paneController,
      redrawSession,
      addEmphemeralSystemMessage,
      runAgent,
    ]
  );

  // From the Droids view the skill creator starts as a new droid instead of
  // forking the conversation on screen.
  const handleCreateSkillDroid = useCallback(
    async (description: string) => {
      Metrics.addToCounter(Metric.SKILL_CREATE_COMMAND_CONFIRMED_COUNT, 1);
      paneController.closePane();
      try {
        const { instructionsMessage } =
          await getSkillCreatorMessage(description);
        await droidsViewRef.current.submit(
          instructionsMessage,
          undefined,
          undefined,
          { interactionMode: DroidInteractionMode.Spec }
        );
      } catch (error) {
        logException(error, 'Error starting a skill creation droid');
        droidsViewRef.current.setFeedback(
          error instanceof Error
            ? error.message
            : getI18n().t('errors:skillSessionFailed')
        );
      }
    },
    [paneController]
  );

  // Live wiring for the wizard/flow/modal bottom panes (§4 Wizard/flow
  // variant). Like the managers, the data mutates while a pane is open (the
  // review controller advances steps, the loop/automations lists reload on
  // create/stop), so the live controller/lists travel here; /review mirrors
  // open/close via effect-sync below while the rest open directly from their
  // command handlers.
  const flowPanesWiring = useMemo<FlowPanesWiring>(
    () => ({
      reviewController: reviewManager,
      onCreateSkillStart: (description) => {
        if (showDroidsView) {
          void handleCreateSkillDroid(description);
          return;
        }
        confirmInterrupt.request(() => handleCreateSkillStart(description), {
          // The confirm dialog replaces the create-skill wizard pane it guards;
          // on decline reopen the wizard with the typed draft so the request
          // text is not lost (the wizard has no backing state / reverse-mirror).
          onDecline: () =>
            paneController.openPane({
              kind: PaneKind.CreateSkill,
              payload: { draft: description } satisfies CreateSkillPanePayload,
            }),
        });
      },
      onCreateSkillCancel: handleCreateSkillCancel,
      scheduledTasks,
      cronHistory,
      loopSessionId,
      // A remote droid's loops run in its folder on its machine, never in one
      // of this machine's.
      loopSessionCwd: remoteSessionId
        ? remoteDroid?.cwd
        : (getSessionService().getCurrentSessionCwd() ??
          getAgentWorkingDirectory()),
      onLoopCancel: () => paneController.closePane(),
      onLoopChanged: refreshScheduledTasks,
      onLoopCreated: (cron) =>
        addEmphemeralSystemMessage(formatLoopScheduledMessage(cron), {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }),
      automations: automationsList.entries,
      automationsLoading,
      automationsMachine,
      onAutomationsCancel: () => paneController.closePane(),
      onAutomationsChanged: refreshAutomations,
      // Resuming an automation run abandons the active turn, so it joins the
      // other §4.2 in-pane callers behind the confirm-interrupt guard. Idle it
      // resumes directly and returns the real result so the modal can flag an
      // unavailable run; mid-run it defers behind an explicit confirm (whose
      // dialog replaces this pane) and returns handled=true so the modal does
      // not show a spurious "unavailable" error while the confirm is pending.
      onAutomationSessionSelect: (sessionId) => {
        if (automationsMachine || !isAgentRunning()) {
          return handleAutomationSessionSelect(sessionId);
        }
        confirmInterrupt.request(() => {
          void handleAutomationSessionSelect(sessionId);
        });
        return Promise.resolve(true);
      },
    }),
    [
      reviewManager,
      showDroidsView,
      handleCreateSkillDroid,
      handleCreateSkillStart,
      confirmInterrupt,
      handleCreateSkillCancel,
      scheduledTasks,
      cronHistory,
      loopSessionId,
      remoteSessionId,
      remoteDroid?.cwd,
      paneController,
      refreshScheduledTasks,
      addEmphemeralSystemMessage,
      automationsList.entries,
      automationsLoading,
      automationsMachine,
      refreshAutomations,
      handleAutomationSessionSelect,
      isAgentRunning,
    ]
  );

  // Reverse-sync: when a command pane mirrored from hook-owned/command-set state
  // leaves the slot (PaneHost Esc / surface-opening chord close, controller
  // replacement, or reserved preemption), clear the backing state that opened
  // it. Otherwise the one-way mirror effects below would re-open the pane on the
  // next render (the state is still truthy) and resurrect it after
  // replace/preempt -- violating single-occupancy and no-restore-after-preempt.
  // The user-opened /limits and /ide panes (command priority) are reverse-synced
  // here too -- clearing their hook-owned state -- because as command panes a
  // surface chord can close them or a reserved surface can preempt them.
  // Genuinely reserved system panes (tool approval, AskUser, and the reserved
  // token-limit / IDE-prompt variants) own their own lifecycle through their
  // resolvers and are intentionally not force-cleared; their mirror effects are
  // transition-guarded instead (they run only on their own trigger, never on
  // activePane churn).
  const handlePaneClose = useCallback(
    (closed: PaneRequest) => {
      switch (closed.kind) {
        case PaneKind.Review:
          reviewManager.close();
          break;
        case PaneKind.Compress:
          // Closing because processing started (confirm -> in-flight) is not a
          // dismissal: keep the compaction state so the "Compressing history..."
          // status keeps rendering. Only a real idle dismissal resets it.
          if (!isCompactProcessingRef.current) {
            resetCompressionState();
          }
          break;
        case PaneKind.Sessions:
          setSessionSelectorData(null);
          setSessionListMode('browse');
          redrawSession();
          break;
        case PaneKind.Missions:
          setMissionsMenuData(null);
          break;
        case PaneKind.Settings:
          resetSettingsPane();
          break;
        case PaneKind.CustomModels:
          void customModelsWiring.manager.hide();
          setCustomModelsMachine(null);
          break;
        case PaneKind.Mcp:
          setShowMcpManager(false);
          break;
        case PaneKind.Droids:
          droidsMenu.close();
          break;
        case PaneKind.Skills:
          skillsMenu.close();
          break;
        case PaneKind.Plugins:
          pluginMenu.close();
          break;
        case PaneKind.Hooks:
          hooksManager.close();
          break;
        case PaneKind.Limits:
          dismissTokenLimitChoice();
          break;
        case PaneKind.Ide:
          setIdeExtensionPromptState({ show: false, isUpdate: false });
          setIdeInstanceSelectorState({ show: false });
          break;
        case PaneKind.ConfirmInterrupt:
          // The confirm dialog left the slot by a path other than its own
          // closeConfirm (a surface chord, or an on-decline reopen replacing it).
          // Mark it closed so a following closeConfirm is inert, then cancel so a
          // surface-chord close still abandons the pending action and runs its
          // onDecline (draft restore / wizard reopen). cancel() no-ops when the
          // dialog was already settled, so accept/decline closes stay clean.
          confirmInterruptOpenRef.current = false;
          confirmInterrupt.cancel();
          break;
        default:
          break;
      }
    },
    [
      reviewManager,
      resetCompressionState,
      redrawSession,
      droidsMenu,
      skillsMenu,
      pluginMenu,
      hooksManager,
      dismissTokenLimitChoice,
      confirmInterrupt,
      customModelsWiring.manager,
      resetSettingsPane,
    ]
  );
  handlePaneCloseRef.current = handlePaneClose;

  // System-initiated preemption (§4, invariant reserved > command): when a
  // reserved surface needs the input slot while a command pane is open, evict
  // the command pane with a receipt and do NOT restore it (manual reopen only).
  // Reserved surfaces render via the fallback ternary (tool approval, AskUser,
  // file-restore, mission-onboarding, folder-trust) or their own panes
  // (token-limit -> Limits, IDE prompt -> Ide) once the slot is free, so this
  // only evicts an open command pane that would otherwise hide them. Eviction
  // reuses `closePane(Preempted) -> onPaneClose -> handlePaneClose`, which
  // clears the command pane's backing state (the m1 reverse-sync); the reserved
  // surfaces keep their own resolvers. A typed input draft is untouched here, so
  // it survives in `chatDraftRef` and is restored when the reserved surface
  // resolves and `ChatInput` remounts. Placed before the command-pane mirror
  // effects so a token-limit/IDE condition evicts a foreign pane before its own
  // pane opens.
  // A prompt parked behind the Droids view waits there, so it must not evict
  // the panes the view opens.
  const reservedSurfaceState = useMemo<ReservedSurfaceState>(
    () => ({
      toolApproval: Boolean(pendingConfirmation) && !showDroidsView,
      askUser: Boolean(pendingAskUser) && !showDroidsView,
      tokenLimit: Boolean(tokenLimitChoice),
      idePrompt: ideExtensionPromptState.show || ideInstanceSelectorState.show,
      folderTrust: Boolean(cwdTrustPrompt),
      fileRestore: Boolean(fileRestoreData),
      missionOnboarding: showMissionOnboarding || missionGateEvaluating,
    }),
    [
      pendingConfirmation,
      pendingAskUser,
      showDroidsView,
      tokenLimitChoice,
      ideExtensionPromptState.show,
      ideInstanceSelectorState.show,
      cwdTrustPrompt,
      fileRestoreData,
      showMissionOnboarding,
      missionGateEvaluating,
    ]
  );
  const emitPreemptionReceipt = useCallback(
    (receipt: string) => {
      addEmphemeralSystemMessage(receipt, { messageType: MessageType.Text });
    },
    [addEmphemeralSystemMessage]
  );
  // Depends on `paneController.activePane` (not just the reserved triggers) so a
  // reserved surface that turns pending during the async gap before a command
  // pane opens is still caught when the pane lands (VAL-CROSS preemption).
  usePanePreemption({
    paneControllerRef,
    activePane: paneController.activePane,
    reserved: reservedSurfaceState,
    emitReceipt: emitPreemptionReceipt,
  });

  // Mirror the compaction-confirm state onto the Compress pane. Confirm/cancel
  // mutate the compaction state, which this effect reflects into pane open/close
  // (the in-flight processing status renders in the fallback, not a pane).
  // Transition-guarded: it reads/opens/closes via `paneControllerRef` and
  // depends only on its own trigger, so activePane churn never re-runs it.
  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Compress,
    isOpen: showCompactConfirm && !isCompactProcessing,
    getPayload: () =>
      ({
        instructions: compressionInstructions,
        mode: compressionMode,
        currentSessionId: activeSessionId || undefined,
      }) satisfies CompressPanePayload,
    deps: [
      showCompactConfirm,
      isCompactProcessing,
      compressionInstructions,
      compressionMode,
      activeSessionId,
    ],
  });

  // Mirror the token-limit choice onto the user-opened /limits pane. This is the
  // command-priority variant (PaneKind.Limits): opened by the `/limits` slash
  // command, it yields to surface chords like any command pane. The reserved
  // PaneKind.TokenLimit stays available for the system-prompted flow.
  // Transition-guarded (acts via `paneControllerRef`, depends only on its own
  // trigger) and reverse-synced in `handlePaneClose` so a surface-chord close or
  // reserved preemption can't resurrect it.
  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Limits,
    isOpen: Boolean(tokenLimitChoice),
    getPayload: () =>
      ({
        limitsData: tokenLimitChoice?.limitsData,
        extraUsageBalanceCents: tokenLimitChoice?.extraUsageBalanceCents,
        currentPreference: tokenLimitChoice?.overagePreference,
        extraUsageAllowed: tokenLimitChoice?.extraUsageAllowed,
        canManageOverage: tokenLimitChoice?.canManageOverage,
        isCurrentModelCore: tokenLimitChoice?.isCurrentModelCore,
      }) satisfies LimitsPanePayload,
    deps: [tokenLimitChoice],
  });

  // Mirror the IDE prompt/selector state onto the user-opened /ide pane. This is
  // the command-priority variant (PaneKind.Ide): opened by the `/ide` slash
  // command, it yields to surface chords like any command pane. The reserved
  // PaneKind.IdePrompt stays available for the system-prompted flow.
  // Transition-guarded and reverse-synced in `handlePaneClose`.
  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Ide,
    isOpen: ideExtensionPromptState.show || ideInstanceSelectorState.show,
    getPayload: () =>
      ideExtensionPromptState.show
        ? ({
            mode: 'extension',
            isUpdate: ideExtensionPromptState.isUpdate,
          } satisfies IdePanePayload)
        : ({
            mode: 'instance',
            initialConnectedInstance:
              ideInstanceSelectorState.initialConnectedInstance,
          } satisfies IdePanePayload),
    deps: [
      ideExtensionPromptState.show,
      ideExtensionPromptState.isUpdate,
      ideInstanceSelectorState.show,
      ideInstanceSelectorState.initialConnectedInstance,
    ],
  });

  // Mirror the tall manager surfaces onto their bottom panes (§4 Manager
  // variant). Each keeps its data-bearing/hook-owned state as the source of
  // truth (set by command handlers, list reloads, and the overlay controllers)
  // and this reflects that state into pane open/close so geometry is owned by
  // the single height-budget path.
  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Sessions,
    isOpen: Boolean(sessionSelectorData),
    deps: [sessionSelectorData],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Missions,
    isOpen: Boolean(missionsMenuData),
    deps: [missionsMenuData],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Settings,
    isOpen: Boolean(settingsSelectorData || remoteSettingsTarget),
    deps: [settingsSelectorData, remoteSettingsTarget],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Mcp,
    isOpen: showMcpManager,
    deps: [showMcpManager],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Droids,
    isOpen: droidsMenu.show,
    deps: [droidsMenu.show],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Skills,
    isOpen: skillsMenu.show,
    deps: [skillsMenu.show],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Plugins,
    isOpen: pluginMenu.show,
    deps: [pluginMenu.show],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Hooks,
    isOpen: hooksManager.show,
    deps: [hooksManager.show],
  });

  // Mirror the /review flow onto the Review pane (§4 Wizard/flow variant). The
  // review controller (opened async by the command handler) owns the multi-step
  // state; this reflects `reviewManager.show` into pane open/close. Step-back
  // and close on Esc stay owned by the app-level Navigation handler because
  // `ReviewOverlay` has no internal Esc handler. Transition-guarded (depends
  // only on `reviewManager.show`, acts via `paneControllerRef`) and paired with
  // the `handlePaneClose` reverse-sync above so a replace/preempt that closes
  // the pane also clears `reviewManager.show` and never resurrects it.
  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Review,
    isOpen: reviewManager.show,
    deps: [reviewManager.show],
  });

  const handleModelCycle = useCallback(() => {
    const currentCycleModel =
      interactionMode === DroidInteractionMode.Spec &&
      specModeModel !== undefined
        ? specModeModel || mainModel
        : mainModel;
    const cycleModels = modelCycleCandidates.modelIds;
    if (
      cycleModels.length === 0 ||
      (cycleModels.length === 1 && cycleModels[0] === currentCycleModel)
    ) {
      return;
    }
    setShowInlineModelPicker((prev) => !prev);
  }, [interactionMode, mainModel, modelCycleCandidates, specModeModel]);

  const handleInlineModelSelect = useCallback(
    async (modelId: string) => {
      setShowInlineModelPicker(false);
      const isSpecMode = interactionMode === DroidInteractionMode.Spec;

      if (isSpecMode && specModeModel !== undefined) {
        const currentSpecModel = specModeModel;
        if (modelId === currentSpecModel) return;
        const defaultEffort = getTuiModelConfig(modelId).defaultReasoningEffort;
        const result = await switchSpecModeModelWithNotice(
          modelId,
          defaultEffort
        );
        if (!result.success) return;
        void updateSettings({
          specModeModelId: modelId,
          specModeReasoningEffort: defaultEffort,
          ...(interactionMode !== null && { interactionMode }),
        });
      } else {
        const currentModel = mainModel;
        if (modelId === currentModel) return;
        const defaultEffort = getTuiModelConfig(modelId).defaultReasoningEffort;
        const result = await switchModelWithNotice(modelId, defaultEffort);
        if (!result.success) return;
        void updateSettings({
          modelId,
          reasoningEffort: defaultEffort,
        });
      }
    },
    [
      interactionMode,
      mainModel,
      specModeModel,
      switchModelWithNotice,
      switchSpecModeModelWithNotice,
      updateSettings,
    ]
  );

  // Determine current model label
  const modelLabelInfo = useMemo(() => {
    const isSpecMode = interactionMode === DroidInteractionMode.Spec;
    const hasExplicitSpecModel = specModeModel !== undefined;
    const modelId =
      isSpecMode && hasExplicitSpecModel
        ? specModeModel || mainModel
        : mainModel;
    if (!modelId) {
      return {
        modelText: '',
        explicitModelText: '',
        showSpecHint: false,
      };
    }
    // Routed pair present = the active slot is Auto Model. Label the
    // concrete pick and format the effort the router chose against the
    // pick's supported efforts, not the router pseudo-model's.
    const routedModelId = isRouterModel(modelId) ? routedModel : null;
    const { config, displayName: activeDisplayName } = getTuiModelDisplayInfo(
      routedModelId ?? modelId
    );
    const displayName =
      routedModelId !== null
        ? `${getTuiModelDisplayInfo(modelId).displayName} · ${activeDisplayName}`
        : activeDisplayName;
    const supportedEfforts = config.supportedReasoningEfforts || [];
    let explicitFormattedReasoning = '';
    let formattedReasoning = '';
    if (supportedEfforts.length > 0) {
      const reasoningEffort =
        routedModelId !== null
          ? routedReasoningEffort
          : isSpecMode && hasExplicitSpecModel
            ? specReasoningEffort
            : mainReasoningEffort;

      const isSupported =
        reasoningEffort !== null && supportedEfforts.includes(reasoningEffort);
      if (isSupported) {
        const reasoningDisplay = getReasoningEffortDisplayName(reasoningEffort);
        explicitFormattedReasoning = `(${reasoningDisplay})`;
        formattedReasoning =
          reasoningDisplay === 'Reasoning disabled' ||
          reasoningDisplay === 'Dynamic'
            ? ''
            : `(${reasoningDisplay})`;
      }
    }

    const modelText =
      displayName + (formattedReasoning ? ` ${formattedReasoning}` : '');
    const explicitModelText =
      displayName +
      (explicitFormattedReasoning ? ` ${explicitFormattedReasoning}` : '');

    // Check if we should show the spec mode hint
    const showSpecHint = isSpecMode && !hasExplicitSpecModel;

    return {
      modelText,
      explicitModelText,
      showSpecHint,
    };
  }, [
    interactionMode,
    autonomyLevel,
    mainModel,
    specModeModel,
    mainReasoningEffort,
    specReasoningEffort,
    routedModel,
    routedReasoningEffort,
  ]);

  const missionModelLabelInfo =
    isLegacyMissionMode &&
    mainModel &&
    missionWorkerModel &&
    missionValidatorModel
      ? (() => {
          // The orchestrator slot is the session model, so it can be Auto
          // Model; surface the routed concrete pick like the main label does.
          const orchestratorModelText =
            isRouterModel(mainModel) && routedModel
              ? `${formatCompactModelLabel(mainModel)} · ${formatCompactModelLabel(routedModel, routedReasoningEffort)}`
              : formatCompactModelLabel(mainModel);
          const workerModelText = formatCompactModelLabel(missionWorkerModel);
          const validatorModelText = formatCompactModelLabel(
            missionValidatorModel
          );

          const t = getI18n().t.bind(getI18n());
          const labels = {
            orch: t('common:missionModelLabels.orchestratorLabel'),
            work: t('common:missionModelLabels.workerLabel'),
            val: t('common:missionModelLabels.validatorLabel'),
            orchShort: t('common:missionModelLabels.orchestratorLabelShort'),
            workShort: t('common:missionModelLabels.workerLabelShort'),
            valShort: t('common:missionModelLabels.validatorLabelShort'),
          };
          const models = {
            orch: orchestratorModelText,
            work: workerModelText,
            val: validatorModelText,
          };
          const fullLen = getDisplayWidth(
            `${labels.orch}${models.orch} · ${labels.work}${models.work} · ${labels.val}${models.val}`
          );

          return { labels, models, fullLen };
        })()
      : null;

  const statusBanner = resolveTuiSpinnerStatusBanner({
    pendingConnectionName: isSubmissionPending
      ? remoteDroid?.machine
      : undefined,
    isRewindProcessing,
    isCancelling,
    isStartingNewSession,
    sessionStatus,
    isPendingSpecEditConfirmation,
    isInvokingTools,
    plannedActionCount,
    isReviewingSpecChanges,
    llmRetryAttempt: llmRetryStatus?.attempt,
    workingState,
  });

  const modelLabelSegments: TerminalSegment[] = missionModelLabelInfo
    ? (() => {
        const { labels, models, fullLen } = missionModelLabelInfo;
        const short = fullLen > inputBoxWidth - 4;
        return [
          textSegment(short ? labels.orchShort : labels.orch, {
            color: COLORS.text.muted,
          }),
          textSegment(models.orch, { color: COLORS.text.secondary }),
          textSegment(' · ', { color: COLORS.text.muted }),
          textSegment(short ? labels.workShort : labels.work, {
            color: COLORS.text.muted,
          }),
          textSegment(models.work, { color: COLORS.text.secondary }),
          textSegment(' · ', { color: COLORS.text.muted }),
          textSegment(short ? labels.valShort : labels.val, {
            color: COLORS.text.muted,
          }),
          textSegment(models.val, { color: COLORS.text.secondary }),
        ];
      })()
    : [textSegment(modelLabelInfo.modelText, { color: COLORS.text.primary })];

  const statusBannerHint = getStatusBannerHint({
    isRewindProcessing,
    isInterruptPending:
      escInterruptRequestedRef.current &&
      sessionStatus !== AgentStatusState.Idle,
    isStartingNewSession,
  });
  const managedChatWarningDescription =
    getSettingsService().getChatWarningDescription();
  const sanitizedOrganizationChatWarningDescription =
    managedChatWarningDescription
      ? sanitizeTerminalDisplayText(managedChatWarningDescription, {
          stripSgr: true,
        }).trim()
      : undefined;

  const headerLeftSegments: TerminalSegment[] = (() => {
    const withAutoCompactionOffHint = (
      segments: TerminalSegment[]
    ): TerminalSegment[] => {
      if (compactionThresholdCheckEnabled) {
        return segments;
      }

      const disabledSegment = textSegment(
        getI18n().t('common:statusBar.autoCompressionOff'),
        {
          color: AUTONOMY_INDICATOR_COLOR,
        }
      );

      if (segments.length === 0) {
        return [disabledSegment];
      }

      return [
        ...segments,
        textSegment(' · ', { color: COLORS.text.muted }),
        disabledSegment,
      ];
    };
    const splitAutonomyHint = (key: string) => {
      const [label, description] = getI18n()
        .t(key)
        .split(/\s[·-]\s/, 2);
      return { label, description };
    };
    const autonomySegments = (key: string): TerminalSegment[] => {
      const { label, description } = splitAutonomyHint(key);
      const labelSegment = textSegment(label, {
        color: AUTONOMY_INDICATOR_COLOR,
      });

      if (!compactionThresholdCheckEnabled || !description) {
        return [labelSegment];
      }

      return [
        labelSegment,
        textSegment(' · ', { color: COLORS.text.muted }),
        textSegment(description, {
          color: AUTONOMY_INDICATOR_COLOR,
        }),
      ];
    };

    if (isMissionMode) {
      return compactionThresholdCheckEnabled
        ? [textSegment(' ')]
        : withAutoCompactionOffHint([]);
    }
    if (bashMode.isActive) {
      return withAutoCompactionOffHint([
        textSegment(
          bashMode.isExecuting
            ? getI18n().t('common:statusBar.bashExecuting')
            : getI18n().t('common:statusBar.bashModeActive'),
          { color: bashMode.isExecuting ? COLORS.warning : COLORS.success }
        ),
      ]);
    }
    if (autonomyLevel === AutonomyLevel.Low) {
      return withAutoCompactionOffHint(
        autonomySegments('common:statusBar.autonomyLow')
      );
    }
    if (autonomyLevel === AutonomyLevel.Medium) {
      return withAutoCompactionOffHint(
        autonomySegments('common:statusBar.autonomyMedium')
      );
    }
    if (autonomyLevel === AutonomyLevel.High) {
      return withAutoCompactionOffHint(
        autonomySegments('common:statusBar.autonomyHigh')
      );
    }
    return withAutoCompactionOffHint([
      textSegment(getI18n().t('common:statusBar.autonomyOffLabel'), {
        color: COLORS.text.primary,
      }),
      ...(compactionThresholdCheckEnabled
        ? [
            textSegment(
              getI18n().t('common:statusBar.autonomyOffDescription'),
              {
                color: COLORS.text.muted,
              }
            ),
          ]
        : []),
    ]);
  })();

  const withProgramStatus = (screen: ReactNode): ReactNode => (
    <>
      <ProgramStatusReporter
        key={effectiveSessionId}
        sessionId={effectiveSessionId}
      />
      {screen}
    </>
  );

  // If editor is suspended, render nothing to give editor full control
  // This must be after all hooks to avoid React hooks violation
  if (isTUISuspended) {
    return withProgramStatus(null);
  }

  const messagePane = (
    // Never key this Box (or any ancestor of MessageList) by view state such
    // as plan windowing: a key flip remounts MessageList, which rebuilds the
    // transcript commit ledger as 'initial' (no epoch-reset notification, no
    // terminal clear) and Ink's <Static> replays the entire committed
    // transcript below the live screen (CLI-1708).
    <Box flexDirection="column" width="100%">
      {daemonStartupFailed && isConversationEmpty && (
        <Box width={inputBoxWidth} justifyContent="center" marginBottom={1}>
          <Banner
            variant="footer"
            title="⚠ Daemon startup failed"
            body="The background daemon could not be started. Session features may be limited. Check ~/.factory/logs/daemon-stderr.log for details."
            width={inputBoxWidth}
          />
        </Box>
      )}
      {showMcpOAuthReconnectionBanner && isConversationEmpty && (
        <Box width={inputBoxWidth} justifyContent="center" marginBottom={1}>
          <Banner
            variant="header"
            title={MCP_OAUTH_RECONNECTION_BANNER_TITLE}
            body={MCP_OAUTH_RECONNECTION_BANNER_BODY}
            width={inputBoxWidth}
          />
        </Box>
      )}
      {bannerContent.header && isConversationEmpty && (
        <Box width={inputBoxWidth} justifyContent="center" marginBottom={1}>
          <Banner
            variant="header"
            title={bannerContent.header.title}
            body={bannerContent.header.body}
            width={inputBoxWidth}
          />
        </Box>
      )}
      <Box width={contentBoxWidth} flexDirection="column">
        {showDetailedTranscript ? (
          <StaticDetailedTranscriptPanel
            messages={detailedTranscriptMessages}
            contentWidth={contentWidth}
            isConversationEmpty={isConversationEmpty}
            staticKey={transcriptStaticKey}
          />
        ) : transcriptHistory ? (
          <TranscriptHistoryPanel
            historyWindow={transcriptHistory.window}
            contentWidth={contentWidth}
            maxRows={transcriptHistoryMaxRows}
            error={transcriptHistory.error}
            showThinking={getSettingsService().getShowThinkingInMainView()}
            onPageHeight={recordTranscriptHistoryPageHeight}
          />
        ) : (
          <ProfiledRegion id="MessageList">
            <MessageList
              groupedMessages={mainChatMessages}
              contentWidth={contentWidth}
              headerWidth={inputBoxWidth}
              staticKey={staticKey}
              isConversationEmpty={isConversationEmpty}
              incrementalRenderingEnabled={incrementalRenderingEnabled}
              showThinking={getSettingsService().getShowThinkingInMainView()}
              permissionToolIds={permissionExecuteToolIds}
              staticToolIds={permissionStaticToolIds}
              pendingPermissionToolIds={pendingPermissionToolIds}
              toolInputOverridesById={permissionToolInputOverridesById}
              liveTailMaxRows={
                paneController.activePane
                  ? STREAMING_TAIL_RESERVE_ROWS
                  : streamingLiveTailMaxRows
              }
              // An epoch reset (retracted segment or order violation) re-emits
              // the committed ledger; the full replacement replays it so the
              // terminal holds exactly one ordered copy of the transcript.
              onStaticEpochReset={redrawSession}
              activeMachineId={remoteDroid?.machineId}
              activeMachineName={remoteDroid?.machine}
            />
          </ProfiledRegion>
        )}
      </Box>
    </Box>
  );

  // The running-turn status/spinner row. It renders inside the input-area
  // fallback (below), and is also handed to PaneHost as `reservedChrome` so it
  // stays visible ABOVE an open pane mid-stream instead of being replaced by it
  // (RENDER-008, DISPATCH-008). Null when idle so an idle pane gains no row.
  const agentStatusBannerContent = statusBanner ? (
    <Box marginTop={1} marginBottom={1} paddingLeft={1} width={contentBoxWidth}>
      <Text>
        <Text color={COLORS.primary}>
          <Spinner
            preset={statusBanner.preset}
            intervalMs={statusBanner.intervalMs}
          />
        </Text>
        {renderTerminalLine(
          [
            textSegment(statusBanner.text, {
              color: COLORS.primary,
            }),
            textSegment(` ${statusBannerHint}`, {
              color: COLORS.text.muted,
              dim: true,
            }),
          ],
          Math.max(1, contentBoxWidth - 2)
        )}
      </Text>
    </Box>
  ) : null;

  const inputAreaFallback = showDetailedTranscript ? (
    <Box width={contentBoxWidth} flexDirection="column" paddingY={1}>
      {pendingAskUser && 'questions' in pendingAskUser && (
        <Box marginBottom={1}>
          <AskUserReadOnlyPreview
            questions={pendingAskUser.questions}
            state={askUserFormState}
            width={contentBoxWidth}
          />
        </Box>
      )}
      <Box justifyContent="center">
        <Text color={COLORS.text.muted}>
          {getI18n().t('common:hints.pressCtrlOOrEscToReturn')}
        </Text>
      </Box>
    </Box>
  ) : missionGateEvaluating ? (
    <Box width={terminalWidth} paddingLeft={1}>
      <Text color={COLORS.primary}>
        <Spinner />
      </Text>
      <Text color={COLORS.primary}>
        {' '}
        {getI18n().t('common:missionOnboarding.checkingReadiness')}
      </Text>
    </Box>
  ) : showMissionOnboarding ? (
    <Box width={terminalWidth}>
      <MissionOnboardingModal
        width={contentBoxWidth}
        showOnboarding={!getSettingsService().getHasSeenMissionOnboarding()}
        gateState={missionGate?.state ?? MissionReadinessGateState.Ok}
        level={missionGate?.level}
        onContinue={() => {
          getSettingsService().setHasSeenMissionOnboarding(true);
          setShowMissionOnboarding(false);
          if (
            missionGate &&
            missionGate.state !== MissionReadinessGateState.Ok
          ) {
            acknowledgeMissionReadinessWarningForCwd().catch((error) => {
              logException(
                error,
                'Failed to persist mission readiness warning acknowledgement'
              );
            });
          }
          // Only a pending NEW mission entry should convert the session here;
          // the resume path is already in Mission mode.
          if (pendingMissionEntry) {
            setPendingMissionEntry(false);
            void performEnterMission();
          }
        }}
        onCancel={() => {
          setShowMissionOnboarding(false);
          setMissionGate(null);
          if (pendingMissionEntry) {
            // New mission was never converted; nothing to undo.
            setPendingMissionEntry(false);
          } else {
            // Resumed session: leave Mission mode as before.
            getSessionService().setInteractionMode(DroidInteractionMode.Auto);
          }
        }}
        onRunReport={() => {
          setShowMissionOnboarding(false);
          setMissionGate(null);
          void processAndRun('/readiness-report');
        }}
        onFixReport={() => {
          setShowMissionOnboarding(false);
          setMissionGate(null);
          void processAndRun('/readiness-fix');
        }}
      />
    </Box>
  ) : showBgProcessManager ? (
    <Box width={terminalWidth} key="bg-process-manager">
      <BgProcessManager onClose={() => setShowBgProcessManager(false)} />
    </Box>
  ) : showMissionControl && !pendingConfirmation ? (
    <MissionControlOverlay
      ref={missionControlRef}
      width={terminalWidth}
      onInterruptGeneration={() => stopAgentWithTimeout(2000)}
      onResume={handleMissionResume}
      onAutoExit={closeMissionControl}
    />
  ) : showSpecModeConfigurator ? (
    <Box width={terminalWidth}>
      <SessionSpecModeModelConfigurator
        ref={specModeConfiguratorRef}
        currentMainModel={mainModel ?? ''}
        currentSpecModel={specModeModel ?? null}
        currentMainReasoningEffort={mainReasoningEffort ?? ReasoningEffort.None}
        currentSpecReasoningEffort={specReasoningEffort ?? ReasoningEffort.None}
        onClose={() => {
          setShowSpecModeConfigurator(false);
          setShowSpecModeOption(false);
        }}
        onBack={() => {
          setShowSpecModeConfigurator(false);
          paneController.openPane({
            kind: PaneKind.Model,
            payload: { missionMode: false },
          });
        }}
        onSpecModelSet={async (model, effort) => {
          const [result] = await Promise.all([
            switchSpecModeModel(model, effort),
            updateSettings({
              specModeModelId: model,
              specModeReasoningEffort: effort,
            }),
          ]);
          if (!result.success) {
            logWarn('[App] Spec mode model switch failed (config)', {
              cause: result.error || 'Unknown error',
            });
            return;
          }
          redrawSession();
        }}
        onSpecModelCleared={async () => {
          await updateSettings({
            specModeModelId: null,
            specModeReasoningEffort: null,
          });
          redrawSession();
        }}
      />
    </Box>
  ) : fileRestoreData && !fileRestoreData.showFileSelection ? (
    <Box width={terminalWidth}>
      <FileRestoreChoiceMenu
        restoreCount={fileRestoreData.snapshotInfo.availableFiles.length}
        deleteCount={fileRestoreData.snapshotInfo.createdFiles.length}
        evictedCount={fileRestoreData.snapshotInfo.evictedFiles.length}
        onSelect={(choice: FileRestoreChoice) => {
          if (choice === FileRestoreChoice.All) {
            // Restore all files immediately
            void executeRewind(
              fileRestoreData.pendingRewind,
              fileRestoreData.snapshotInfo.availableFiles,
              fileRestoreData.snapshotInfo.createdFiles
            );
          } else if (choice === FileRestoreChoice.Select) {
            // Show file selection menu
            setFileRestoreData({
              ...fileRestoreData,
              showFileSelection: true,
            });
          } else {
            // Don't restore files, just rewind
            void executeRewind(fileRestoreData.pendingRewind, [], []);
          }
        }}
        onCancel={() => setFileRestoreData(null)}
      />
    </Box>
  ) : fileRestoreData?.showFileSelection ? (
    <Box width={terminalWidth}>
      <FileRestoreMenu
        availableFiles={fileRestoreData.snapshotInfo.availableFiles.map(
          (f) => ({ ...f, capturedAt: 0 })
        )}
        evictedFiles={fileRestoreData.snapshotInfo.evictedFiles}
        createdFiles={fileRestoreData.snapshotInfo.createdFiles.map((f) => ({
          ...f,
          createdAt: 0,
        }))}
        onConfirm={(selection) => {
          void executeRewind(
            fileRestoreData.pendingRewind,
            selection.filesToRestore,
            selection.filesToDelete
          );
        }}
        onSkip={() => {
          void executeRewind(fileRestoreData.pendingRewind, [], []);
        }}
        onCancel={() => {
          setFileRestoreData(null);
        }}
      />
    </Box>
  ) : pendingConfirmation ? (
    <Box width={terminalWidth} flexDirection="column">
      <BatchToolConfirmationMessage
        key={pendingApprovalDetailsKey ?? undefined}
        confirmationDetails={pendingConfirmation}
        ctrlCPressed={ctrlCPressed}
        isFocused
        width={terminalWidth}
        ideClient={ideClient}
        onSpecNewSessionHandoff={handleSpecNewSessionHandoff}
        onReasoningCycle={handleReasoningCycle}
        defaultAutonomyLevel={defaultAutonomyLevel ?? undefined}
        pendingPermissionCount={pendingPermissionCount}
        pendingPermissionTotal={pendingPermissionTotal}
      />
      {droidsViewPromptHint}
    </Box>
  ) : pendingAskUser && 'picker' in pendingAskUser ? (
    <Box marginLeft={ASK_USER_INDENT} flexDirection="column">
      {optionsPickerForm && (
        <OptionsPicker
          request={pendingAskUser.picker}
          onComplete={(result) => {
            resolvePickerSelection(pendingAskUser.toolCallId, result);
          }}
          onCancel={() => {
            rejectAskUserAnswers(pendingAskUser.toolCallId);
          }}
          width={Math.max(1, terminalWidth - ASK_USER_INDENT)}
          state={optionsPickerForm.state}
          onStateChange={optionsPickerForm.onStateChange}
        />
      )}
      {droidsViewPromptHint}
    </Box>
  ) : pendingAskUser ? (
    <Box marginLeft={ASK_USER_INDENT} flexDirection="column">
      <AskUserConfirmation
        questions={pendingAskUser.questions}
        onComplete={(answers) => {
          resolveAskUserAnswers(pendingAskUser.toolCallId, answers);
        }}
        onCancel={() => {
          rejectAskUserAnswers(pendingAskUser.toolCallId);
        }}
        isFocused
        width={Math.max(1, terminalWidth - ASK_USER_INDENT)}
        state={askUserFormState}
        onStateChange={setAskUserFormState}
      />
      {droidsViewPromptHint}
    </Box>
  ) : (
    <Box flexDirection="column" width="100%">
      <Box flexDirection="column">
        {/* Pinned Todo Display - above status line */}
        {sessionTodos &&
          getSettingsService().getTodoDisplayMode() ===
            TodoDisplayMode.Pinned && (
            <PinnedTodoDisplay
              todos={sessionTodos}
              width={contentBoxWidth}
              maxVisibleRows={pinnedTodoMaxRows}
            />
          )}

        {showCompactConfirm && isCompactProcessing && (
          <Box width={contentBoxWidth} marginTop={1}>
            <CompactionConfirmation
              currentSessionId={activeSessionId || undefined}
              isProcessing
              instructions={compressionInstructions}
              mode={compressionMode}
              variant="status"
              width={Math.min(contentBoxWidth, 78)}
            />
          </Box>
        )}

        {/* Pending queued user messages from SSM */}
        {pendingQueuedMessages.length > 0 && (
          <PendingMessagesList
            items={pendingQueuedMessages}
            width={Math.floor(terminalWidth * 0.9)}
            reviewActive={queuedReviewModeActive}
            selectedItemId={selectedQueuedReviewMessage?.id}
            maxVisibleItems={QUEUED_MESSAGES_RESERVE_CAP}
          />
        )}

        {showMissionIntro && (
          <MissionIntro
            title={missionIntroTitle}
            machines={missionV2Machines}
            defaultMachineLabel={missionV2DefaultMachineLabel}
          />
        )}

        {/* Agent Status Indicator — pinned above chat input (also mirrored above
            an open pane via PaneHost `reservedChrome`). The spacer keeps the row
            reserved when idle so the input does not jump when the spinner starts. */}
        {agentStatusBannerContent ?? <Box marginTop={1} />}

        {/* Header row above input: autonomy indicator (left) + model name (right) */}
        {/* Spec mode indicator is shown in the chat input prompt itself */}
        {sanitizedOrganizationChatWarningDescription && (
          <Box marginBottom={1}>
            <Banner
              body={sanitizedOrganizationChatWarningDescription}
              title="Compliance warning"
              variant="header"
              width={inputBoxWidth}
            />
          </Box>
        )}

        <Box marginTop={0} marginBottom={0}>
          {showInlineModelPicker ? (
            <Box justifyContent="flex-end" width={inputBoxWidth}>
              <InlineModelCyclePicker
                availableModels={modelCycleCandidates.modelIds}
                currentModel={
                  (interactionMode === DroidInteractionMode.Spec &&
                  specModeModel !== undefined
                    ? specModeModel || mainModel
                    : mainModel) ?? ''
                }
                onSelect={handleInlineModelSelect}
                onCancel={() => setShowInlineModelPicker(false)}
              />
            </Box>
          ) : (
            <Text>
              {renderTwoSidedTerminalRow({
                left: [textSegment(' '), ...headerLeftSegments],
                right: [...modelLabelSegments, textSegment(' ')],
                width: inputBoxWidth,
              })}
            </Text>
          )}
        </Box>

        {allModelsBlocked && (
          <Box marginLeft={1} marginBottom={0}>
            <Text color={COLORS.error}>
              {getI18n().t(allModelsBlockedMessageKey)}
            </Text>
          </Box>
        )}

        <ProfilerOverlay />
        <MigrationStatusRow
          sessionId={effectiveSessionId}
          width={contentBoxWidth}
        />

        <ProfiledRegion id="ChatInput">
          <ChatInput
            onEmptyLeft={
              composerNavigationHandlers[composerNavigation.emptyLeft]
            }
            // Stays undefined when nothing can open: the input expands
            // collapsed pastes before calling it.
            onDroidsViewShortcut={
              composerNavigationHandlers[composerNavigation.droidsViewShortcut]
            }
            currentModel={mainModel ?? ''}
            onSubmit={handleSubmit}
            restoreDraftOnRejectedSubmit
            onRewindShortcut={handleOpenRewindMenu}
            initialValue={chatDraftRef.current}
            initialCursorPosition={chatCursorPositionRef.current}
            // Present only until App records this mount's consumption, so a
            // later composer remount restores `chatDraftRef` without
            // reopening a menu the user already dismissed.
            suggestInitialValueOnMount={Boolean(initialDraft)}
            initialRandomPlaceholder={initialPlaceholder}
            draftAttachments={chatDraftAttachments}
            setDraftAttachments={setChatDraftAttachments}
            draftPastedBlocksRef={chatDraftPastedBlocksRef}
            onInputChange={(value) => {
              if (value !== chatDraftRef.current) {
                dismissUpdateNoticeAfterDraftEdit();
              }
              setChatInputValue(value, { updateInput: false });
            }}
            onCursorPositionChange={(position) => {
              chatCursorPositionRef.current = position;
            }}
            width={inputBoxWidth}
            terminalHeight={terminalHeight}
            isFocused={isChatInputFocused}
            onOpenHelp={openShortcutsPane}
            isBashMode={bashMode.isActive}
            isFirstMessage={sessionMessages.length === 0}
            isBashExecuting={bashMode.isExecuting}
            isSessionRunning={
              sessionStatus !== AgentStatusState.Idle &&
              !bashMode.isActive &&
              !bashMode.isExecuting &&
              !isCancelling
            }
            isAgentActive={isAgentActive}
            onInputRegionChange={setRenderedInputRegion}
            onBashSubmit={handleBashSubmit}
            onModeToggle={isMissionMode ? undefined : handleModeToggle}
            onAutonomyLevelCycle={handleAutonomyLevelCycle}
            onModelCycle={handleModelCycle}
            onReasoningCycle={handleReasoningCycle}
            onToggleBashMode={
              remoteDroid ? showRemoteBashNotice : toggleBashMode
            }
            hiddenCommands={
              remoteDroid
                ? getRemoteDroidHiddenCommands(remoteDroid.machineKind)
                : undefined
            }
            workingDirectory={remoteDroid?.cwd}
            searchFiles={searchRemoteFiles}
            skills={remoteDroid?.skills}
            inputApiRef={chatInputApiRef}
            onWarning={(warning) => {
              addEmphemeralSystemMessage(warning, {
                messageType: MessageType.Text,
                visibility: MessageVisibility.UserOnly,
                transient: true,
              });
            }}
            onCopied={(text) => {
              addEmphemeralSystemMessage(
                getI18n().t('commands:slashMessages.copy.copied', {
                  count: countLines(text),
                }),
                {
                  messageType: MessageType.SystemNotification,
                  visibility: MessageVisibility.UserOnly,
                }
              );
            }}
            interactionMode={interactionMode ?? undefined}
            isMissionActive={isMissionActive}
            isMissionV2={isMissionV2}
            missionV2Kind={missionV2Kind}
            missionTitle={
              missionRosterModel
                ? getMissionComposerTitle(
                    missionRosterModel,
                    effectiveSessionId
                  )
                : undefined
            }
            onDownArrowAtBottom={
              composerNavigationHandlers[composerNavigation.downAtBottom]
            }
            onQueuedMessagesReviewShortcut={handleOpenQueuedMessageReview}
            onPullQueuedMessageShortcut={handlePullTopQueuedMessageIntoInput}
            onCommandMenuVisibilityChange={setCommandMenuVisible}
          />
        </ProfiledRegion>
      </Box>
      {missionRoster.model && (
        <MissionRosterLine
          model={missionRoster.model}
          width={inputBoxWidth}
          openingTitle={missionRoster.loadingTitle}
        />
      )}
      <BackgroundTasksPanel
        getToolExecutions={getDaemonToolExecutions}
        isFocused={composerFocus === ComposerFocusTarget.BackgroundTasks}
        onFocusReturn={(reason) => {
          // ↑ goes back to the roster pane it came down from.
          if (
            reason === BackgroundTasksFocusReturn.Up &&
            canShowMissionRosterPane
          ) {
            handleOpenMissionRosterPane(true);
          } else {
            setComposerFocus(ComposerFocusTarget.Composer);
          }
        }}
        onHasTasksChange={setHasBackgroundTasks}
        onCancelTool={handleCancelTool}
        onProcessKilled={(label, pid) => {
          const pidInfo = pid ? `PID ${pid} - ` : '';
          addEmphemeralSystemMessage(
            getI18n().t('common:appMessages.bgProcessStopped', {
              pidInfo,
              label,
            }),
            { visibility: MessageVisibility.UserOnly }
          );
        }}
        width={inputBoxWidth}
      />
      {bannerContent.footer && (
        <Banner
          variant="footer"
          title={bannerContent.footer.title}
          body={bannerContent.footer.body}
          width={inputBoxWidth}
        />
      )}
      {!commandMenuVisible && (
        <FooterStatusRow
          width={inputBoxWidth}
          chatDraftEmpty={chatDraftEmpty}
          timerState={timerStateRef}
          statusState={sessionStatus}
          sessionId={activeSessionId}
          lastTokenUsage={sessionTokenUsage}
          scheduledTasks={scheduledTasks}
          pullRequest={
            // A remote session keeps its pull request or branch at any width;
            // the footer drops hints and cuts the location to make room.
            isRemoteSession || terminalWidth >= 60
              ? getFooterPullRequest({
                  isRemoteSession,
                  prState,
                  // Archiving the open droid drops its row but keeps it open.
                  sessionPullRequest:
                    remoteDroidRow?.pullRequest ??
                    (isRemoteSession && effectiveSessionId
                      ? getTuiDaemonAdapter().getSessionPullRequest(
                          effectiveSessionId
                        )
                      : null),
                  remoteBranch: remoteDroidBranch,
                })
              : null
          }
          sandboxEnabled={sandboxEnabled}
          mcpVisible={mcpVisible}
          mcpStatus={mcpStatus}
          ideState={ideState}
          getSelectedLineCount={getSelectedLineCount}
          hasSelection={hasSelection}
          isSessionArchived={isCurrentSessionArchived}
          remoteDroidLocation={remoteDroidLocation}
          updateNoticeDisplay={updateNoticeDisplay}
          droidsHint={getDroidsFooterHint({
            droidsViewEnabled,
            missionHoldsScreen,
            canOpenDroidsView: footerKeyOpensDroidsView,
            attentionCount: droidsNeedingAttention,
            unseenCount: unseenDroidCount,
          })}
        />
      )}
      {/* Status line - separate row below footer, hidden when command menu is open */}
      {!commandMenuVisible && showStatusLine && (
        <StatusLine
          sessionId={activeSessionId}
          modelId={mainModel ?? ''}
          reasoningEffort={mainReasoningEffort ?? ''}
          width={contentBoxWidth}
          lastTokenUsage={sessionTokenUsage}
          prState={prState}
        />
      )}
    </Box>
  );

  // Queued rows count toward the pane's height-budget reserve so a pane opened
  // with a populated queue stays within the terminal height. The block is
  // mirrored above the pane with both steering and queued groups capped ("+N
  // more"), and the reserve subtracts the same rows so the pane shrinks to fit.
  const steeringQueuedMessages = pendingQueuedMessages.filter(
    (queuedMessage) =>
      getQueuedUserMessageDisplayGroup(queuedMessage.kind) !==
      QueuedUserMessageDisplayGroup.Queued
  );
  const endOfLoopQueuedMessages = pendingQueuedMessages.filter(
    (queuedMessage) =>
      getQueuedUserMessageDisplayGroup(queuedMessage.kind) ===
      QueuedUserMessageDisplayGroup.Queued
  );
  const steeringCount = steeringQueuedMessages.length;
  const queuedCount = endOfLoopQueuedMessages.length;
  const queuedMessagesReservedRows = computeQueuedMessagesReservedRows({
    steeringCount,
    queuedCount,
  });
  const paneReservedRows =
    PANE_HOST_DEFAULT_RESERVED_ROWS + queuedMessagesReservedRows;
  const paneReservedChrome = (
    <>
      {agentStatusBannerContent}
      {pendingQueuedMessages.length > 0 ? (
        // Clip the mirror to its reserved height so a wrapped preview can never
        // exceed the reserved rows and push the pane past the terminal. A no-op in
        // the common single-line case.
        <Box
          flexDirection="column"
          height={queuedMessagesReservedRows}
          overflow="hidden"
        >
          <PendingMessagesList
            items={pendingQueuedMessages}
            width={Math.floor(terminalWidth * 0.9)}
            maxVisibleItems={QUEUED_MESSAGES_RESERVE_CAP}
          />
        </Box>
      ) : null}
    </>
  );

  // PaneHost is the single render site in the input-area slot. It wraps the
  // legacy inputArea ternary as an adapter: with no active pane it renders the
  // fallback unchanged, so behavior is preserved until surfaces are migrated
  // onto the registry.
  const inputArea = (
    <PaneProviders
      customModelsWiring={customModelsWiring}
      modelSelectorWiring={modelSelectorWiring}
      pickerPanesWiring={pickerPanesWiring}
      btwPaneWiring={btwPaneWiring}
      managerPanesWiring={managerPanesWiring}
      flowPanesWiring={flowPanesWiring}
      confirmInterruptWiring={confirmInterruptWiring}
    >
      <PaneHost
        activePane={paneController.activePane}
        onClosePane={paneController.closePane}
        fallback={inputAreaFallback}
        reservedChrome={paneReservedChrome}
        reservedRows={paneReservedRows}
        terminalRows={terminalHeight}
        width={terminalWidth}
        isAgentRunning={sessionStatus !== AgentStatusState.Idle}
      />
    </PaneProviders>
  );

  // Mid-session folder trust prompt (CLI-897): /cwd into an untrusted folder
  // must be confirmed before the chdir + daemon child respawn load the
  // target folder's project hooks/MCP servers. Takes precedence so no other
  // overlay or input can run while the decision is pending.
  if (cwdTrustPrompt) {
    return withProgramStatus(
      <FolderTrustPrompt
        width={terminalWidth}
        folderPath={getFolderTrustService().getTrustRootForPath(
          cwdTrustPrompt.targetPath
        )}
        trustTargetPath={cwdTrustPrompt.targetPath}
        declineBehavior="cancel"
        onTrust={() => settleCwdTrustPrompt(true)}
        onCancel={() => settleCwdTrustPrompt(false)}
      />
    );
  }

  if (showMissionControl) {
    return withProgramStatus(<MissionControlScreen content={inputArea} />);
  }

  // A pane opened over a full screen, such as the exit confirm, has no input
  // slot to take there, so the screen renders it itself.
  const fullScreenPane = paneController.activePane ? (
    <PaneProviders
      customModelsWiring={customModelsWiring}
      modelSelectorWiring={modelSelectorWiring}
      pickerPanesWiring={pickerPanesWiring}
      btwPaneWiring={btwPaneWiring}
      managerPanesWiring={managerPanesWiring}
      flowPanesWiring={flowPanesWiring}
      confirmInterruptWiring={confirmInterruptWiring}
    >
      <PaneHost
        activePane={paneController.activePane}
        onClosePane={paneController.closePane}
        fallback={null}
        terminalRows={terminalHeight}
        width={terminalWidth}
      />
    </PaneProviders>
  ) : undefined;

  if (showDroidsView) {
    return withProgramStatus(
      <DroidsView
        view={droidsView}
        width={inputBoxWidth}
        height={terminalHeight}
        modelIds={modelCycleCandidates.modelIds}
        exitArmed={ctrlCPressed}
        onOpenDroid={openDroid}
        onBack={() => {
          void leaveDroidsView();
        }}
        onQuit={async () => {
          await processAndRun('/quit');
        }}
        onOpenHelp={openDroidsViewHelp}
        requestFolderTrust={requestFolderTrust}
        onCommand={runDroidsViewCommand}
        pane={fullScreenPane}
      />
    );
  }

  if (showApprovalDetails && approvalDetailsConfirmation) {
    return withProgramStatus(
      <ApprovalDetailsScreen
        key={detailsRepaintKey}
        confirmationDetails={approvalDetailsConfirmation}
        staticKey={`${pendingApprovalDetailsKey ?? 'approval-details'}:${contentBoxWidth}`}
        width={contentBoxWidth}
      />
    );
  }

  if (showRenderablePlanDetails) {
    return withProgramStatus(
      <PlanDetailsScreen
        key={detailsRepaintKey}
        todos={sessionTodos}
        width={contentBoxWidth}
      />
    );
  }

  if (showDetailedTranscript) {
    return withProgramStatus(
      <TranscriptScreen transcript={messagePane} footer={inputArea} />
    );
  }

  if (pendingMissionControlExit) {
    // Transient Mission Control exit frame: render only the input area while
    // the controller leaves the alternate screen; the chat commit that
    // follows remounts the message pane and repaints the transcript.
    return withProgramStatus(
      <ChatScreen messages={null} inputArea={inputArea} />
    );
  }

  return withProgramStatus(
    <ChatScreen
      messages={messagePane}
      inputArea={inputArea}
      inputAreaRef={chatInputAreaRef}
    />
  );
}

interface AppProps {
  startup?: AppStartup;
  terminalNudgeTextReady?: Promise<string | undefined>;
  resume?: StartupResume;
  originalCwd?: string;
  daemonStartupFailed?: boolean;
  incrementalRenderingEnabled?: boolean;
  initialFolderTrustRequired?: boolean;
  showSessionPickerOnStartup?: boolean;
}

export function App({
  startup = { kind: 'standard' },
  terminalNudgeTextReady,
  resume,
  originalCwd,
  daemonStartupFailed,
  incrementalRenderingEnabled = false,
  initialFolderTrustRequired,
  showSessionPickerOnStartup,
}: AppProps) {
  const handoffStore =
    startup.kind === 'early-shell' ? startup.handoff : undefined;
  const readHandoff = useCallback(
    () => handoffStore?.getSnapshot(),
    [handoffStore]
  );
  const subscribeHandoff = useCallback(
    (listener: () => void) => handoffStore?.subscribe(listener) ?? (() => {}),
    [handoffStore]
  );
  const liveHandoff = useSyncExternalStore(
    subscribeHandoff,
    readHandoff,
    readHandoff
  );
  const [claimedHandoff, setClaimedHandoff] =
    useState<Readonly<EarlyInputHandoff>>();
  const startupHandoff = claimedHandoff ?? liveHandoff;
  const { width: terminalWidth } = useTerminalDimensions();
  const { exit: appExit } = useApp();
  const { setRawMode } = useStdin();
  const { adoptEarlyInputParserTransfer } =
    useEarlyInputParserTransferAdoption();
  const { stdout, write: writeToStdout, invalidateOutput } = useStdout();
  const clearInkTerminal = useCallback(() => {
    clearInkOutput({
      clearTerminalSequence: getClearTerminalSequence(getTerminalRows(stdout)),
      writeToStdout,
      invalidateOutput,
    });
  }, [stdout, invalidateOutput, writeToStdout]);
  const [authStatus, refreshStatus, authErrorMessage] = useAuthentication();
  const { status: vsCodeExtensionStatus, setStatus: setVSCodeExtensionStatus } =
    useVSCodeExtension();
  const [showVSCodePrompt, setShowVSCodePrompt] = useState(false);
  // Folder trust gate (CLI-897): computed once on mount; flips to resolved
  // when the user accepts the prompt (declining exits the process).
  const [folderTrustResolved, setFolderTrustResolved] = useState(
    () =>
      !(
        initialFolderTrustRequired ?? getFolderTrustService().needsTrustPrompt()
      )
  );
  const hasPrecreatedSessionRef = useRef(false);
  // Incremented to force re-render when the pre-created session is ready,
  // so effectiveSessionId picks up the new session ID.
  const [, setPrecreatedTick] = useState(0);
  // Defers session pre-creation while the `droid resume` startup picker is
  // pending, or a session resumed on another machine isn't on screen yet, so
  // a resume-intent launch never mints (and counts) a fresh session.
  // AppContent reports resolution on every path.
  const [startupSessionPending, setStartupSessionPending] = useState(
    Boolean(showSessionPickerOnStartup) ||
      (resume !== undefined && resume.kind !== 'local')
  );
  const handleStartupSessionResolved = useCallback(() => {
    setStartupSessionPending(false);
  }, []);
  const [loginNotice, setLoginNotice] = useState<string | null>(null);
  // Startup input belongs to the first AppContent that mounts. A later mount
  // (logout/login, org onboarding) starts as clean as its new session.
  const [startupInputConsumed, setStartupInputConsumed] = useState(false);
  const handleStartupInputConsumed = useCallback(() => {
    setStartupInputConsumed(true);
  }, []);

  useMountEffect(() => {
    recordStartupBoundary('first_paint');
  });

  // The full App owns the interactive terminal from its first commit,
  // including authentication and onboarding surfaces. Register in a layout
  // effect so an update restart cannot interleave with a painted frame before
  // the owner is visible to the updater. Last registration wins, so this
  // replaces the startup shell's preparer on shell launches too.
  useLayoutEffect(
    () =>
      registerTerminalProcessHandoffPreparer(async () => {
        const exitSettled = armProcessHandoffExitSignal();
        // A restart that lands before the claim below finds the shell's raw
        // stdin listener still attached and its provisional palette applied.
        detachEarlyInputShellForProcessHandoff();
        getThemeEngine().restoreTheme();
        await restoreShellTerminalState({ setRawMode, stdout });
        appExit();

        // The replacement process rebuilds session state. Reap only local
        // child resources that must not outlive this parked parent.
        void Promise.all([
          processTracker.killAllProcesses().catch(() => {}),
          getTerminalService()
            .releaseAll()
            .catch(() => {}),
        ]);

        try {
          await withTimeout(exitSettled, PROCESS_HANDOFF_EXIT_TIMEOUT_MS);
        } catch (error) {
          if (!isTimeoutError(error)) {
            throw error;
          }
          logWarn(
            '[App] Timed out waiting for exit continuation during process handoff'
          );
        }
        await writeUpdateRestartNotice(stdout);
      }),
    [appExit, setRawMode, stdout]
  );

  useEffect(() => {
    if (
      authStatus !== AuthStatus.Authenticated ||
      // Defer session pre-creation (and its SessionStart hooks) until the
      // folder trust prompt has been resolved...
      !folderTrustResolved ||
      // ...and until the startup session resolves: resuming from the picker
      // or on another machine must not mint a fresh session.
      startupSessionPending ||
      hasPrecreatedSessionRef.current
    ) {
      return;
    }

    hasPrecreatedSessionRef.current = true;

    const sessionService = getSessionService();

    // Initialize snapshot service for file restoration on rewind
    const initializeSnapshots = async (sessionId: string) => {
      try {
        const snapshotService = getFileSnapshotService();
        if (!snapshotService.isInitialized()) {
          await snapshotService.initialize();
        }
        await snapshotService.startSession(sessionId);
      } catch (error) {
        logWarn(
          '[Session] Failed to initialize file snapshot service on initial session',
          { sessionId, cause: error }
        );
      }
    };

    const existingSessionId = sessionService.getCurrentSessionId();
    if (existingSessionId) {
      // Files of a session on another machine change there, not here.
      if (!getTuiDaemonAdapter().isRemoteSession(existingSessionId)) {
        void initializeSnapshots(existingSessionId);
      }
      return;
    }

    void sessionService
      .ensureCurrentSession()
      .then((sessionId) => {
        logInfo('[App] Pre-created new session', { sessionId });

        // Initialize SSM so ephemeral system messages can be rendered
        // before the daemon session is created (e.g. /rewind on empty session).
        const adapter = getTuiDaemonAdapter();
        const ssm = adapter.getSessionStateManager();
        if (!ssm.getSessionManager(sessionId)) {
          ssm.markSessionLoading(sessionId, 'local');
          ssm.initializeSession(sessionId, []);
        }

        // Force re-render so effectiveSessionId picks up this session.
        setPrecreatedTick((n) => n + 1);

        void initializeSnapshots(sessionId);
      })
      .catch((error) =>
        logException(error, '[App] Failed to pre-create session')
      );
  }, [authStatus, folderTrustResolved, startupSessionPending]);

  // In-flight probes are decisions, not surfaces: while auth or the VS Code
  // extension check resolves, the shell keeps stdin (typing keeps echoing in
  // the raw composer) and a staged Enter stays eligible to submit on the
  // happy path. Claiming here would detach the live composer's listener and
  // fold the staged Enter for launches that resolve straight into ChatInput.
  const preChatSurfaceUndecided =
    authStatus === AuthStatus.Checking ||
    (authStatus === AuthStatus.Authenticated &&
      folderTrustResolved &&
      !showVSCodePrompt &&
      vsCodeExtensionStatus === VSCodeExtensionStatus.CHECKING);
  const preChatSurfaceShowing =
    !preChatSurfaceUndecided &&
    (authStatus !== AuthStatus.Authenticated ||
      !folderTrustResolved ||
      vsCodeExtensionStatus === VSCodeExtensionStatus.SHOULD_PROMPT ||
      showVSCodePrompt);
  // The raw composer remains interactive while the first chat tree renders
  // in a background lane, including when an auth/IDE probe finishes later.
  const chatMountReady = useDeferredValue(
    !preChatSurfaceUndecided && !preChatSurfaceShowing,
    handoffStore ? false : undefined
  );

  // React checks the external snapshot before committing an interruptible
  // render. Claim in that commit, before another input event can arrive;
  // aborted renders leave the raw owner attached.
  useLayoutEffect(() => {
    if (
      !startupHandoff ||
      preChatSurfaceUndecided ||
      claimedHandoff ||
      (!preChatSurfaceShowing && !chatMountReady)
    ) {
      return;
    }

    let nextHandoff = startupHandoff;
    if (preChatSurfaceShowing) {
      const pending = startupHandoff.pendingSubmission;
      if (pending !== undefined) {
        // Auth and trust gates outrank the staged Enter: nothing sends before
        // they pass, but the typed prompt must survive. Fold it in front of
        // the residual draft so the post-gate composer carries every byte.
        const prefix = startupHandoff.draft ? `${pending}\n` : pending;
        nextHandoff = {
          ...startupHandoff,
          draft: `${prefix}${startupHandoff.draft}`,
          cursor: startupHandoff.cursor + prefix.length,
          pendingSubmission: undefined,
        };
      }
    }
    const transfer = claimEarlyInputHandoff();
    if (transfer) adoptEarlyInputParserTransfer(transfer);
    setClaimedHandoff(nextHandoff);
    // The bridge publishes only a frame committed after the claim, and that
    // frame must be a full repaint: Ink's diff against the hidden frames it
    // rendered so far would carry cursor moves relative to rows that were
    // never on screen. AppContent's Static remount batches into this render.
    invalidateOutput?.(true);
  }, [
    adoptEarlyInputParserTransfer,
    chatMountReady,
    claimedHandoff,
    invalidateOutput,
    preChatSurfaceShowing,
    preChatSurfaceUndecided,
    startupHandoff,
  ]);

  // The full provider decodes Kitty CSI-u; the startup shell's parser holds
  // any it cannot apply, and every byte behind it, until the claim. Enable
  // the protocol only once this app owns stdin: from the first commit on a
  // standard launch, from the commit that records the claim on a shell launch.
  const appOwnsRawInput =
    handoffStore === undefined || claimedHandoff !== undefined;
  useLayoutEffect(() => {
    if (!appOwnsRawInput) return;
    void applyKittyProtocolIfSupported();
  }, [appOwnsRawInput]);

  // While checking stored credentials / env vars, show startup progress.
  if (authStatus === AuthStatus.Checking) {
    return (
      <Text color={COLORS.text.muted}>
        {getI18n().t('common:login.checking')}
      </Text>
    );
  }

  const width = Math.max(1, terminalWidth);

  const onFinishAuthStep = async () => {
    // The device-code iterator only completes after credentials are saved.
    // Validate them here before any settings or session work so a failed or
    // incomplete persistence cannot create an unowned local session.
    const authenticatedUser = await getValidAuthedUser(getRuntimeAuthConfig());
    if (!authenticatedUser) {
      throw new MetaError(
        getI18n().t('errors:authenticationCredentialsUnreadable')
      );
    }
    // Clear stale default flags so hooks refetch with valid auth
    resetFeatureFlagCache();
    // Await org-managed settings reload so policies are applied before
    // transitioning to authenticated state.
    await getSettingsService().reloadOrgSettings();
    if (authenticatedUser.orgId) {
      // SessionService may still point at the session that was active before
      // logout. Replace it before remounting AppContent so no old-org
      // transcript or daemon target can survive the authentication boundary.
      await getSessionService().createNewSession();
    }
    setLoginNotice(getLoginSavedToDiskNotice());
    // Clear any leftover authentication UI before rendering the main app
    clearInkTerminal();
    await refreshStatus();
  };

  const handleLoggedOut = async () => {
    // Unmount AppContent after logout so its closed daemon session refs and
    // transcript subscriptions cannot be reused by the next account.
    clearInkTerminal();
    await refreshStatus();
  };

  // CLI-135: an invalid Factory API key is terminal, not a login/deployment menu.
  if (authStatus === AuthStatus.InvalidApiKey) {
    return (
      <InvalidApiKeyExit message={authErrorMessage ?? invalidApiKeyMessage()} />
    );
  }

  // If the user needs to authenticate, render AuthenticationCheck UI
  if (authStatus === AuthStatus.NeedsAuth) {
    return (
      <AuthenticationCheck
        width={width}
        message={authErrorMessage}
        onAuthenticated={onFinishAuthStep}
      />
    );
  }

  // If the user doesn't have an org, redirect them to web onboarding
  if (authStatus === AuthStatus.AuthenticatedWithoutOrg) {
    return (
      <OrganizationOnboardingRedirect
        width={width}
        onCheckComplete={
          getRuntimeAuthConfig().deployment?.kind === 'customer-prem'
            ? onFinishAuthStep
            : refreshStatus
        }
      />
    );
  }

  // Folder trust prompt (CLI-897): must resolve before session pre-creation,
  // the droid child spawn, and statusLine execution (all gated behind
  // AppContent or the pre-create effect above). Declining exits the process.
  if (authStatus === AuthStatus.Authenticated && !folderTrustResolved) {
    return (
      <FolderTrustPrompt
        width={width}
        folderPath={getFolderTrustService().getTrustRoot()}
        // No clear here: the prompt is a live Ink frame, and the chat's
        // first Static commit erases exactly that frame before writing the
        // header where it stood. A viewport-sized clear would also erase
        // shell rows above the prompt that this process never wrote.
        onTrust={() => setFolderTrustResolved(true)}
      />
    );
  }

  // After authentication, check if we should show VSCode extension prompt
  if (
    authStatus === AuthStatus.Authenticated &&
    vsCodeExtensionStatus === VSCodeExtensionStatus.CHECKING
  ) {
    return (
      <Text color={COLORS.text.muted}>
        {getI18n().t('common:onboarding.checking')}
      </Text>
    );
  }

  if (
    authStatus === AuthStatus.Authenticated &&
    vsCodeExtensionStatus === VSCodeExtensionStatus.SHOULD_PROMPT &&
    !showVSCodePrompt
  ) {
    // Show the VSCode extension prompt once
    setShowVSCodePrompt(true);
  }

  if (showVSCodePrompt) {
    return (
      <VSCodeExtensionPrompt
        width={width}
        onComplete={() => {
          // Clear any leftover prompt UI before rendering the main app
          clearInkTerminal();
          setShowVSCodePrompt(false);
        }}
        onStatusUpdate={setVSCodeExtensionStatus}
      />
    );
  }

  if (startupHandoff && !claimedHandoff && !chatMountReady) {
    return null;
  }

  // The snapshot is checked again before commit: the staged Enter submits
  // as the initial prompt and later input survives as the residual draft.
  const startupInput = startupInputConsumed
    ? undefined
    : {
        prompt:
          startup.kind === 'standard'
            ? startup.initialPrompt
            : startupHandoff?.pendingSubmission,
        draft: startupHandoff?.draft,
        cursor: startupHandoff?.cursor,
        resume,
        showSessionPicker: showSessionPickerOnStartup,
      };
  return (
    <AppContent
      initialPrompt={startupInput?.prompt}
      initialDraft={startupInput?.draft}
      initialCursorPosition={startupInput?.cursor}
      initialPlaceholder={startupHandoff?.placeholder}
      initialTerminalNudgeText={startupHandoff?.terminalNudgeText}
      terminalNudgeTextReady={terminalNudgeTextReady}
      replayInitialFrame={
        startupHandoff !== undefined && claimedHandoff === undefined
      }
      resume={startupInput?.resume}
      originalCwd={originalCwd}
      daemonStartupFailed={daemonStartupFailed}
      incrementalRenderingEnabled={incrementalRenderingEnabled}
      showSessionPickerOnStartup={startupInput?.showSessionPicker}
      onStartupSessionResolved={handleStartupSessionResolved}
      onStartupInputConsumed={handleStartupInputConsumed}
      onLoggedOut={handleLoggedOut}
      loginNotice={loginNotice}
    />
  );
}

export function displayResumeCommandIfNeeded(): void {
  try {
    const sessionService = getSessionService();
    const sessionId = sessionService.getCurrentSessionId();
    const adapter = getTuiDaemonAdapter();

    // A session on another machine has no local transcript. `droid --resume`
    // finds it through the Droids view or, with the view off, only as a
    // Missions 2.0 session.
    if (
      sessionId &&
      (adapter.isRemoteSession(sessionId)
        ? isDroidsViewEnabled() || adapter.isMissionParticipant(sessionId)
        : sessionService.sessionHasMessages(sessionId))
    ) {
      // Use process.stderr.write to ensure immediate output before exit
      // stderr is unbuffered and will display immediately
      process.stderr.write(
        getI18n().t('common:process.resumeSession', { sessionId })
      );
    }
    const droidsNotice = formatDroidsExitNotice(
      getRememberedDroidsExitImpact()
    );
    if (droidsNotice) process.stderr.write(`${droidsNotice}\n`);
  } catch (error) {
    logWarn('[App] Failed to restore terminal state before exit', {
      errorName: error instanceof Error ? error.name : typeof error,
    });
  }
}

export async function showFullScreenAnimation(): Promise<void> {
  const { FullScreenAnimation } =
    await import('@/components/FullScreenAnimation');

  return new Promise<void>((resolve) => {
    let resolved = false;
    let animationApp: ReturnType<typeof render> | null = null;

    const handleComplete = () => {
      if (!resolved) {
        resolved = true;
        if (animationApp) {
          animationApp.unmount();
          animationApp.clear();
        }
        // Clear screen completely before TUI renders
        clearTerminal();
        resolve();
      }
    };

    animationApp = render(<FullScreenAnimation onComplete={handleComplete} />, {
      exitOnCtrlC: false,
      patchConsole: false,
    });

    // Safety timeout - force continue after 10 seconds
    setTimeout(() => {
      handleComplete();
    }, 10000);
  });
}
