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
  type ReactNode,
} from 'react';

import { MissionReadinessGateState } from '@factory/common/agentReadiness';
import { TodoDisplayMode, TuiDisplay } from '@factory/common/cli';
import {
  MissionV2SessionKind,
  SESSION_TAG_REVIEW_GUIDELINES_CONTEXT,
} from '@factory/common/session';
import { SlashCommandName } from '@factory/common/slash-commands';
import { SessionInUseError } from '@factory/daemon-core/session-host-admission';
import {
  DroidEvent,
  JsonRpcRequestError,
  QueuedUserMessageKind,
  RequestFailureKind,
  classifyRequestFailure,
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
  SessionNotificationType,
  ToolConfirmationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { MissionMachineTargetKind } from '@factory/droid-sdk-core/protocol/session';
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
import { getMcpOAuthReconnectionBannerStatus } from '@factory/runtime/settings';
import { expandTilde, findGitRoot } from '@factory/runtime/shell';
import { getNextAutonomyLevelInCycle } from '@factory/utils/autonomy';
import { isUserVisibleCron } from '@factory/utils/crons';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever } from '@factory/utils/errors';
import { isTimeoutError, withTimeout } from '@factory/utils/function';
import {
  FUSION_PRESET,
  isRouterModel,
  MISSION_ORCHESTRATOR_MIN_REASONING_EFFORTS,
  MISSION_ORCHESTRATOR_MODEL_WARNING,
} from '@factory/utils/llm';
import { isMissionOrchestratorRecommendedModel } from '@factory/utils/models';
import {
  hasMissionV2SessionTag,
  isImportedMessageId,
} from '@factory/utils/session';

import { hasExpandableDiff } from '@/agent/tool-confirmation';
import type { ApprovedSpecNewSessionPayload } from '@/agent/types';
import { getCommandSessionStore } from '@/commands/_helpers/commandSession';
import { withSessionStartFeedback } from '@/commands/_helpers/startNewSession';
import { ensureSlashCommandExecutionReady } from '@/commands/commandCatalog';
import { compactionFailureNotice } from '@/commands/compact';
import { REMOTE_DROID_HIDDEN_COMMANDS } from '@/commands/constants';
import { getSkillCreatorMessage } from '@/commands/create-skill';
import { getCwdErrorMessage } from '@/commands/cwd';
import {
  SlashBusyDispatch,
  TuiDisplayFallback,
  TuiDisplayNotice,
  TuiDisplaySwitch,
} from '@/commands/enums';
import { applyLanguage } from '@/commands/language';
import {
  formatLoopScheduledMessage,
  loopsOutliveSession,
} from '@/commands/loop';
import {
  extractSlashCommandName,
  isSlashCommandInput,
} from '@/commands/parseCommandText';
import { commandRegistry } from '@/commands/registry';
import {
  applyTuiDisplay,
  getTuiDisplayFallbackNotice,
  getTuiDisplayNoMouseNotice,
  switchTuiDisplay,
} from '@/commands/tui';
import type { CommandContext } from '@/commands/types';
import {
  getRemoteCommandOffMessage,
  isHiddenOnRemoteDroid,
} from '@/commands/visibility';
import { ApprovalDetailsView } from '@/components/ApprovalDetailsView';
import { PENDING_USER_INPUT_INDENT } from '@/components/askUser/constants';
import { PendingUserInputPrompt } from '@/components/askUser/PendingUserInputPrompt';
import { QueuedAskUserForm } from '@/components/askUser/QueuedAskUserForm';
import { AuthenticationCheck } from '@/components/AuthenticationCheck';
import { BackgroundTasksPanel } from '@/components/BackgroundTasksPanel';
import { Banner } from '@/components/Banner';
import { BatchToolConfirmationMessage } from '@/components/BatchToolConfirmationMessage';
import { ChatInput } from '@/components/chat/ChatInput';
import { MESSAGE_CONTENT_INSET } from '@/components/chat/constants';
import { COLORS } from '@/components/chat/themedColors';
import type {
  ChatFileSearch,
  RenderedInputRegion,
} from '@/components/chat/types';
import {
  resolveFullscreenTranscriptHistoryMaxRows,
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
  getRemoteDroidStatusLine,
  safeDroidText,
  safeErrorText,
  splitAutonomyLabel,
  toNewDroidModelSettings,
} from '@/components/droids-view/utils';
import {
  BackgroundTasksFocusReturn,
  ComposerFocusTarget,
  CopyQuickItem,
  CopySelectionKind,
  FileRestoreChoice,
  FolderTrustPromptState,
  FooterNoticeTone,
  MissionsListTab,
  HelpCtrlO,
  SettingsRowId,
  SettingsScope,
  SettingsTab,
} from '@/components/enums';
import { FileRestoreChoiceMenu } from '@/components/FileRestoreChoiceMenu';
import {
  FileRestoreMenu,
  resolveRewindRoot,
} from '@/components/FileRestoreMenu';
import { FolderTrustPrompt } from '@/components/FolderTrustPrompt';
import {
  FooterStatusRow,
  getFooterPullRequest,
  useUpdateNoticeDisplay,
} from '@/components/FooterStatusRow';
import {
  takeFullscreenExitTranscript,
  useFullscreenExitTranscript,
} from '@/components/fullscreen-chat/exitTranscript';
import { FullscreenChat } from '@/components/fullscreen-chat/FullscreenChat';
import {
  FullscreenDetailHint,
  FullscreenDetailScreen,
} from '@/components/fullscreen-chat/FullscreenDetailScreen';
import type {
  FullscreenChatRef,
  FullscreenKeptView,
} from '@/components/fullscreen-chat/types';
import { getFullscreenPinnedRows } from '@/components/fullscreen-chat/utils';
import { Header } from '@/components/Header';
import { InlineModelCyclePicker } from '@/components/InlineModelCyclePicker';
import {
  applyPendingPermissionToolInputs,
  MessageList,
} from '@/components/MessageList';
import { MigrationStatusRow } from '@/components/MigrationStatusRow';
import {
  MissionControlOverlay,
  type MissionControlOverlayRef,
} from '@/components/mission-control';
import { ComposerNavigationAction } from '@/components/mission-roster/enums';
import { MissionIntro } from '@/components/mission-roster/MissionIntro';
import { MissionRosterLine } from '@/components/mission-roster/MissionRosterLine';
import type {
  ComposerNavigationHandlers,
  NewMissionV2Draft,
} from '@/components/mission-roster/types';
import {
  getChatInputNavigation,
  getComposerNavigation,
  getMissionComposerTitle,
  getMissionMachineKeptAwake,
  shouldShowMissionIntro,
  showsMissionRosterLine,
} from '@/components/mission-roster/utils';
import { MissionOnboardingModal } from '@/components/MissionOnboardingModal';
import { OrganizationOnboardingRedirect } from '@/components/OrganizationOnboardingRedirect';
import {
  buildMissionPaneCallbacks,
  buildRemoteMissionPaneCallbacks,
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
import {
  PlanDetailsScreen,
  PlanDetailsView,
} from '@/components/screens/PlanDetailsScreen';
import { TranscriptScreen } from '@/components/screens/TranscriptScreen';
import { SessionSpecModeModelConfigurator } from '@/components/SessionSpecModeModelConfigurator';
import { openSettingsFileForEditing } from '@/components/SettingsList';
import { Spinner } from '@/components/Spinner';
import {
  AskedQuestionReader,
  StaticDetailedTranscriptPanel,
} from '@/components/StaticDetailedTranscriptPanel';
import { StatusLine } from '@/components/StatusLine';
import { createTerminalSetupNudgeMessage } from '@/components/TerminalSetupNudgeRow';
import type { MissionToolsMission } from '@/components/tools/implementations/types';
import {
  getTranscriptHistoryFooterRows,
  TranscriptHistoryPanel,
} from '@/components/TranscriptHistoryPanel';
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
  TuiDisplayControl,
  FooterNotice,
} from '@/components/types';
import { UnverifiedApiKeyExit } from '@/components/UnverifiedApiKeyExit';
import {
  filterMainChatMessages,
  useUiMessages,
} from '@/components/useUiMessages';
import { VSCodeExtensionPrompt } from '@/components/VSCodeExtensionPrompt';
import {
  WorkstreamControlKeyAction,
  WorkstreamLayoutKind,
  type WorkstreamRunState,
} from '@/components/workstream-control/enums';
import type {
  WorkstreamCommandTarget,
  WorkstreamControlOverlayRef,
  WorkstreamKeptTabs,
  WorkstreamOnScreenPrompts,
} from '@/components/workstream-control/types';
import { useWorkstreamLanding } from '@/components/workstream-control/useWorkstreamLanding';
import { useHeldWorkstreamTabs } from '@/components/workstream-control/useWorkstreamLeftTabs';
import {
  computeWorkstreamLayout,
  getLeadCompactConfirmation,
  getRosterAgentNamesKey,
  getWorkstreamRunState,
  isListedInRoster,
  resolveWorkstreamControlKey,
  runLeadSessionCommand,
} from '@/components/workstream-control/utils';
import { WorkstreamControlOverlay } from '@/components/workstream-control/WorkstreamControlOverlay';
import { KeypressLayer } from '@/contexts/enums';
import {
  useEarlyInputParserTransferAdoption,
  useKeypressProvider,
} from '@/contexts/KeypressProvider';
import {
  moveIntoSessionFolder,
  type CreateSessionParams,
} from '@/controllers/SessionController';
import type { StartupResume } from '@/entrypoints/tui/types';
import { getEnv, getRuntimeAuthConfig } from '@/environment';
import {
  areMissionsHidden,
  isTuiFullscreenAvailable,
} from '@/feature-flags/service';
import {
  selectComposerBashMode,
  useComposerDraftField,
} from '@/hooks/composerStore';
import {
  AgentStatusState,
  AuthStatus,
  IdeConnectionStatus,
  MessageRole,
  MessageSubmissionOutcome,
  MessageType,
  MissionControlSurface,
} from '@/hooks/enums';
import { approvalFormKey } from '@/hooks/permissionQueue';
import {
  createRemoteSkillSession,
  createSkillSession,
} from '@/hooks/skill-creation/createSkillSession';
import type { SkillCreatorMessageComponents } from '@/hooks/skill-creation/types';
import { createSpecHandoffSession } from '@/hooks/spec-mode/createSpecImplementationSession';
import type {
  ComposerPort,
  ConfirmInterruptRequestOptions,
  DroidsViewEntryOptions,
  HistoryMessage,
  NoticePort,
  PerformAction,
  UiMessageOptions,
} from '@/hooks/types';
import { useAgentSession } from '@/hooks/useAgentSession';
import { useAuthentication } from '@/hooks/useAuthentication';
import { createBackgroundTaskCallsGetter } from '@/hooks/useBackgroundTasks';
import { useBashMode, formatBashCommandMessage } from '@/hooks/useBashMode';
import { useChatDraft } from '@/hooks/useChatDraft';
import { useCliScreenController } from '@/hooks/useCliScreenController';
import { useConfirmInterrupt } from '@/hooks/useConfirmInterrupt';
import { useDaemonAgent } from '@/hooks/useDaemonAgent';
import { useDaemonMcp } from '@/hooks/useDaemonMcp';
import { useDroidsExitConfirm } from '@/hooks/useDroidsExitConfirm';
import { useDroidsMenu } from '@/hooks/useDroidsMenu';
import { useDroidsView, useMachineEntry } from '@/hooks/useDroidsView';
import { useFolderTrustPrompt } from '@/hooks/useFolderTrustPrompt';
import { useHasActiveSubscription } from '@/hooks/useHasActiveSubscription';
import { useHooksManager } from '@/hooks/useHooksManager';
import { useIdeContext } from '@/hooks/useIdeContext';
import { useKeepComputersAwake } from '@/hooks/useKeepComputersAwake';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMissionDefaultModelSettings } from '@/hooks/useMissionDefaultModelSettings';
import { useMissionRoster } from '@/hooks/useMissionRoster';
import { useMissionV2Navigation } from '@/hooks/useMissionV2Navigation';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useOptionsPickerFormState } from '@/hooks/useOptionsPickerFormState';
import { usePendingAskUser } from '@/hooks/usePendingAskUser';
import { usePendingStoreDefaults } from '@/hooks/usePendingStoreDefaults';
import { usePermissionTranscriptSnapshots } from '@/hooks/usePermissionTranscriptSnapshots';
import { usePluginMenu } from '@/hooks/usePluginMenu';
import { usePrIndicator } from '@/hooks/usePrIndicator';
import { useProgramResumeReporting } from '@/hooks/useProgramResumeReporting';
import { useProgramStatusReporting } from '@/hooks/useProgramStatusReporting';
import { useQueuedAskUser } from '@/hooks/useQueuedAskUser';
import { useQueuedMessageDrain } from '@/hooks/useQueuedMessageDrain';
import { useQueuedMessageReview } from '@/hooks/useQueuedMessageReview';
import { useQueuedMessageWriters } from '@/hooks/useQueuedMessageWriters';
import { useRemoteCheckoutBranch } from '@/hooks/useRemoteCheckoutBranch';
import { useRemoteSkillCommands } from '@/hooks/useRemoteSkillCommands';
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
import {
  useSessionContextUsageRatio,
  useSessionTokenUsage,
} from '@/hooks/useSessionTokenUsage';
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
  liveChatHasEarlierHistory,
  useTranscriptHistoryPaging,
} from '@/hooks/useTranscriptHistoryPaging';
import { useVSCodeExtension } from '@/hooks/useVSCodeExtension';
import { getI18n } from '@/i18n';
import { loginSavedToDiskMessage } from '@/i18n/authMessages';
import {
  formatChordLabelForFooter,
  getKeyboardChords,
  matchKeyboardChord,
} from '@/keyboard/keyboardChords';
import type { KeyEvent } from '@/keyboard/types';
import { useAvailableModels } from '@/models/availability';
import {
  getModelDefaultReasoningEffort,
  getReasoningEffortDisplayName,
  getTuiModelConfig,
  getTuiModelDisplayInfo,
} from '@/models/config';
import { FusionEntryOutcome } from '@/models/enums';
import { resolveIfFactoryRouterOrFallback } from '@/models/factoryRouterAvailability';
import {
  enterFusion,
  getFusionDisplayName,
  switchModelLeavingFusion,
  withFusionExit,
} from '@/models/fusion';
import {
  DEGRADED_TERMINAL_MIN_ROWS,
  QUEUED_MESSAGES_RESERVE_CAP,
  STREAMING_TAIL_RESERVE_ROWS,
} from '@/panes/constants';
import { PaneCloseReason, PaneKind, PanePriority } from '@/panes/enums';
import { PaneHost } from '@/panes/PaneHost';
import { getPaneCommandLabel } from '@/panes/preemption';
import { PANE_REGISTRY } from '@/panes/registry';
import type { PaneRequest, ReservedSurfaceState } from '@/panes/types';
import { usePaneController } from '@/panes/usePaneController';
import { usePanePreemption } from '@/panes/usePanePreemption';
import { usePaneStateMirror } from '@/panes/usePaneStateMirror';
import { ProfiledRegion } from '@/profiling/ProfiledRegion';
import { ProfilerOverlay } from '@/profiling/ProfilerOverlay';
import { getScriptOracle } from '@/repl/scriptOracle';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import type { QueuedAskUserPrompt } from '@/services/askUser/types';
import { listLocalAutomations } from '@/services/automations/automationActions';
import { fetchBanners } from '@/services/BannerService';
import {
  describeBtwSideChatTag,
  disposeBtwManager,
  getBtwManager,
  selectBtwSideChatTag,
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
import {
  getSessionInUseMessage,
  getSettingsUpdateErrorMessage,
} from '@/services/daemon/daemonErrorMessages';
import { getCurrentSessionSettingsSnapshot } from '@/services/daemon/session-settings/store';
import {
  holdSessionHost,
  sessionInUseMessage,
} from '@/services/daemon/sessionHostExclusion';
import {
  getTuiDaemonAdapter,
  rotateTuiDaemonAuthenticationContext,
} from '@/services/daemon/TuiDaemonAdapter';
import type { SessionHold } from '@/services/daemon/types';
import {
  archiveDroid,
  getRememberedDroidsExitImpact,
  renameDroid,
  unarchiveDroid,
} from '@/services/droids-view/droidActions';
import { isDroidsViewEnabled } from '@/services/droids-view/droidState';
import { DroidGroup, DroidSource } from '@/services/droids-view/enums';
import { toRemoteDroid } from '@/services/droids-view/RemoteDroidCatalog';
import { getRemoteSessionWarmer } from '@/services/droids-view/RemoteSessionWarmer';
import type {
  DroidSwitchPreparation,
  DroidToOpen,
} from '@/services/droids-view/types';
import { getEditorService } from '@/services/EditorService';
import { TokenLimitAction, VSCodeExtensionStatus } from '@/services/enums';
import { getExecuteShellSearchDialect } from '@/services/ExecRuntimeConfigService';
import { getFolderTrustService } from '@/services/FolderTrustService';
import { getHistoryService } from '@/services/HistoryService';
import { IdeContextManager } from '@/services/IdeContextManager';
import { locateListedSession } from '@/services/machines/locate';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import {
  assertMissionEntryAllowed,
  enterMissionMode,
} from '@/services/mission/enterMissionMode';
import {
  MissionErrorType,
  MissionV2EntryAvailability,
} from '@/services/mission/enums';
import { gracefulMissionExit } from '@/services/mission/gracefulMissionExit';
import { getMissionFileService } from '@/services/mission/MissionFileService';
import { resolveMissionSettingsSnapshot } from '@/services/mission/missionSettingsSnapshot';
import { isMissionOrchestratorSession } from '@/services/mission/sessionTags';
import type {
  MissionMetadata,
  MissionV2LeadSearch,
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
import { missionComputerPresence } from '@/services/mission-v2/machines';
import type { NewMissionV2Request } from '@/services/mission-v2/types';
import {
  acknowledgeMissionReadinessWarningForCwd,
  evaluateMissionReadinessWarningForCwd,
} from '@/services/missionReadinessGate';
import { processTracker } from '@/services/ProcessTracker';
import { getSandboxService } from '@/services/SandboxService';
import { buildSessionTree } from '@/services/session-tree/buildSessionTree';
import { collectSessionFamily } from '@/services/session-tree/collectSessionFamily';
import { settleBranch } from '@/services/session-tree/treeRows';
import type { SessionTreeSelection } from '@/services/session-tree/types';
import { getSessionService } from '@/services/SessionService';
import {
  getSettingsService,
  subscribeToSettingsAndFlags,
} from '@/services/SettingsService';
import { getFileSnapshotService } from '@/services/snapshots/FileSnapshotService';
import { playCompletionSoundIfRegistered } from '@/services/soundCallbacks';
import { getTerminalService } from '@/services/TerminalService';
import { shouldShowNoPlanNotice } from '@/services/TokenLimitService';
import type {
  BannerContent,
  SelectableSession,
  SelectorSession,
  SessionMetadata,
} from '@/services/types';
import {
  listSessionsElsewhere,
  mergeSelectorSessions,
} from '@/session-selector/sessionsElsewhere';
import { suspendFactoryTelemetryConsent } from '@/telemetry/consent';
import { applyThemeSelection } from '@/theme/applyThemeChange';
import { getThemeEngine } from '@/theme/ThemeEngine';
import {
  BatchToolConfirmationDetails,
  ChatSubmitOptions,
  ImageAttachment,
} from '@/types/types';
import { getAutonomyIndicatorColor } from '@/utils/autonomyIndicatorColor';
import { hasChatDraftAttachments } from '@/utils/chatDraftAttachments';
import {
  clearTerminal,
  getClearTerminalSequence,
  getTerminalRows,
} from '@/utils/clearTerminal';
import { copyToClipboard } from '@/utils/clipboard';
import { LOCAL_SESSION_MODELS } from '@/utils/constants';
import {
  buildConversationTurns,
  countLines,
  findLastTextByRole,
  formatTurnRangeTranscript,
  getConversationHistoryForCopy,
  loadConversationHistoryForCopy,
  loadFullConversationHistoryForCopy,
} from '@/utils/conversationCopy';
import {
  displayWidth as getDisplayWidth,
  getWrappedTextRowCount,
} from '@/utils/displayWidth';
import {
  claimEarlyInputHandoff,
  detachEarlyInputShellForProcessHandoff,
} from '@/utils/earlyInput';
import {
  ExitStage,
  ShutdownTrigger,
  TranscriptHistoryDirection,
  TranscriptViewAction,
  TranscriptViewTrigger,
} from '@/utils/enums';
import {
  escapeUserMessageSystemTags,
  stripUserMessageSystemBlocks,
} from '@/utils/escapeUserMessageSystemTags';
import { saveSpecFile } from '@/utils/factoryPaths';
import { clearInkOutput, refreshInkStaticOutput } from '@/utils/inkRendering';
import {
  applyKittyProtocolIfSupported,
  armProcessHandoffExitSignal,
  isAlternateScreenActive,
  registerTerminalProcessHandoffPreparer,
  ownsInteractiveTerminal,
  restoreShellTerminalState,
  restoreSuspendedKeyboard,
  restoreSuspendedTerminalState,
  takeAlternateScreenExit,
  takeAlternateScreenExitToStderr,
  takeSuspendTerminalState,
  writeInputModesOffBeforeUiExit,
  writeMainKeyboardChange,
  writeUpdateRestartNotice,
} from '@/utils/interactiveTerminalState';
import { isWindowsLike } from '@/utils/isWsl';
import { loadConversationHistory } from '@/utils/loadConversationHistory';
import {
  shouldArmLocalPausedAutoDrain,
  shouldQueueBehindLocalPausedMessages,
  shouldRestoreLocalPausedQueuedHeadAfterInterrupt,
} from '@/utils/localPausedQueueRestore';
import { createRemoteImageScope } from '@/utils/mentionedImages';
import { getSystemNoticeId, resolveQueuePlacement } from '@/utils/messageUtils';
import {
  calculateNextReasoningEffort,
  getDeprecatedModelNotice,
  getExpensiveModelNotice,
  getModelActivationMessage,
  getRemoteSessionModelSource,
  getSessionTurnReasoningEffort,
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
import {
  renderTerminalLine,
  renderTwoSidedTerminalRow,
  segmentsWidth,
  textSegment,
  truncateSegments,
} from '@/utils/terminalSegments';
import type { TerminalSegment } from '@/utils/terminalSegments/types';
import { setTerminalTabScreenTitle } from '@/utils/terminalTitle';
import { hasOlderTranscriptHistoryPages } from '@/utils/transcriptHistoryWindow';
import { isToolExecution } from '@/utils/transcriptLiveness';
import {
  getOtherTranscriptViewLevel,
  getTranscriptViewFooterLines,
  readsTranscriptViewFromHistory,
  recordTranscriptViewAction,
  snapshotTranscriptView,
  TranscriptShellSearchDialectContext,
  TranscriptWorkingDirectoryContext,
} from '@/utils/transcriptView';
import { startTuiExit } from '@/utils/tuiExit';
import { resolveTuiSpinnerStatusBanner } from '@/utils/tuiSpinner/status';
import type {
  TuiExit,
  ConversationTurn,
  RemoteImageScope,
  TranscriptReplayReason,
  TranscriptViewSnapshot,
} from '@/utils/types';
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
import type {
  AskUserQuestion,
  LoadSessionResult,
  SessionStartCause,
} from '@factory/droid-sdk-core/protocol/droid';
import type { MissionReadinessGateResult } from '@factory/utils/agentReadiness';

const REWIND_PREVIEW_LENGTH = 90;
// The column a tool approval's heading and key hints start on.
const APPROVAL_TEXT_INDENT = 2;

/** A chat notice only the user sees; the model never reads it. */
const USER_NOTICE = {
  messageType: MessageType.SystemNotification,
  visibility: MessageVisibility.UserOnly,
};

// A wedged Ink exit continuation must never deadlock an update restart.
const PROCESS_HANDOFF_EXIT_TIMEOUT_MS = 2_000;
const NO_DETAILED_TRANSCRIPT = { messages: [] };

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
      getMcpOAuthReconnectionBannerStatus({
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

/** A Workstream Control tab's session for /copy, with the history it read. */
interface CopySelectorTarget {
  sessionId: string;
  notice: (text: string) => void;
  history: FactoryDroidMessage[];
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

/**
 * A session on a remote droid's machine, such as a mission or an automation
 * run listed there, to open as a droid on that machine. No list placed it,
 * so it lists as started now.
 */
function toListedNowDroid(
  machineId: string,
  { sessionId, cwd, title }: RemoteMissionSession
): DroidToOpen {
  const openedAt = Date.now();
  return {
    sessionId,
    parentSessionId: null,
    cwd: cwd ?? '',
    machineId,
    title: title ?? '',
    lastActivityAt: openedAt,
    joinOrdinal: openedAt,
    source: DroidSource.Elsewhere,
  };
}

/** Asks before a switch to another session stops the loops of the one left. */
const SESSION_SWITCH_LEAVE_WARNING = {
  actionKey: 'session-switch',
  repeatInstruction: 'Select this session again to switch.',
};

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

/**
 * The open picker's sessions on other machines, or where looking for them
 * stands. Signed out or in Airgap Mode there are none.
 */
type SessionsElsewhere = readonly SelectorSession[] | 'loading' | 'unavailable';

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
  initialTuiDisplay: TuiDisplay;
  /** The display changed; a remount after logout starts in it. */
  onTuiDisplayChange: (display: TuiDisplay) => void;
  /** Why a launch that asked for fullscreen runs in scrollback. */
  fullscreenFallback?: TuiDisplayFallback;
  /** This process's frames reach the terminal; see useCliScreenController. */
  ownsTerminal: boolean;
  showSessionPickerOnStartup?: boolean;
  onStartupSessionResolved?: () => void;
  /** This mount took the startup input; App withholds it from later mounts. */
  onStartupInputConsumed: () => void;
  /** Resolves with the status a logout leaves; this mount stays while it is Authenticated. */
  onLoggedOut: () => Promise<AuthStatus>;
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
 * Main's status line while a pane holds the input slot, or null when main is
 * idle with nothing queued. The pane takes the queue chords there, so the
 * queue is only counted: the count keeps its cells and the status is cut to
 * fit the rest.
 */
export function paneStatusLine({
  status,
  hint,
  queuedCount,
  width,
}: {
  /** The running-turn status text; undefined while main is idle. */
  status: string | undefined;
  hint: string;
  queuedCount: number;
  width: number;
}): TerminalSegment[] | null {
  const muted = { color: COLORS.text.muted };
  const queued =
    queuedCount > 0
      ? getI18n().t('common:panes.queuedCount', { count: queuedCount })
      : '';
  if (status === undefined) {
    return queued ? [textSegment(queued, muted)] : null;
  }
  const count = queued ? [textSegment(` · ${queued}`, muted)] : [];
  return [
    ...truncateSegments(
      [
        textSegment(status.trimEnd(), { color: COLORS.primary }),
        ...(hint ? [textSegment(` ${hint}`, muted)] : []),
      ],
      width - segmentsWidth(count)
    ),
    ...count,
  ];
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

function ProgramStatusReporter({
  sessionId,
  workstream,
}: {
  sessionId: string | null;
  workstream?: WorkstreamRunState;
}) {
  useProgramStatusReporting(sessionId, workstream);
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
        daemonVersion?: string;
        cwd?: string;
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
    daemonVersion,
    cwd,
  } = remote;
  return {
    sessionId,
    machineId,
    machine,
    computerName,
    templateName,
    daemonVersion,
    cwd,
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

const FUSION_ENTRY_MESSAGE_KEYS: Record<FusionEntryOutcome, string> = {
  [FusionEntryOutcome.Entered]: 'common:appMessages.fusionSelected',
  [FusionEntryOutcome.Ineligible]: 'common:appMessages.fusionUnavailable',
  [FusionEntryOutcome.ModelSwitchFailed]:
    'common:appMessages.modelSwitchFailed',
  [FusionEntryOutcome.Rejected]: 'common:appMessages.fusionUnavailable',
};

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
  initialTuiDisplay,
  onTuiDisplayChange,
  fullscreenFallback,
  ownsTerminal,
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
  const [showMcpOAuthReconnectionBanner] = useState(
    shouldShowStartupMcpOAuthReconnectionBanner
  );
  useEffect(() => {
    void fetchBanners().then(setBannerContent);
  }, []);
  useEffect(() => {
    if (
      showMcpOAuthReconnectionBanner &&
      !getSettingsService().getReauthBannerShownTui()
    ) {
      getSettingsService().setReauthBannerShownTui(true);
    }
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
  const { bashMode, executeBashCommand, cancelBashCommand } = useBashMode();

  const AUTONOMY_INDICATOR_COLOR = getAutonomyIndicatorColor();

  // UI overlay states - these control which modal/selector is currently shown
  // Session selection for switching between conversation histories
  const [sessionSelectorData, setSessionSelectorData] = useState<
    SessionMetadata[] | null
  >(null);
  // Apart from `sessionSelectorData`, so the refreshes and optimistic writes
  // of this machine's index never touch them.
  const [sessionsElsewhere, setSessionsElsewhere] =
    useState<SessionsElsewhere>('loading');
  // What a pick of a session elsewhere says while the picker stays open.
  const [sessionPickLine, setSessionPickLine] = useState<string>();
  // Aborted as the picker's current open closes, which calls off the
  // listing and any pick made in that open.
  const sessionPickerOpenRef = useRef<AbortSignal | null>(null);
  const [sessionListMode, setSessionListMode] = useState<
    'browse' | 'rename' | 'archive-confirm'
  >('browse');
  // Current-tab row count reported up from SessionList so the host
  // content-sizes the /sessions pane: the tab's unsearched rows with the
  // subagents the user unfolded, grown while a search unfolds callers to more.
  // Undefined until the open pane reports it; reset on close so a reopen
  // re-reports before sizing.
  const [sessionRowCount, setSessionRowCount] = useState<number | undefined>(
    undefined
  );
  const [isRewindProcessing, setIsRewindProcessing] = useState(false);
  // True while /new, /clear or a signed-in /logout replaces the session; drives
  // the "Starting new session..." status banner so the wait never looks stuck.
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
    cwd: string;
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
  const [settingsScope, setSettingsScope] = useState(SettingsScope.All);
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
    setSettingsScope(SettingsScope.All);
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
    /** Where the outcome shows; the main chat when unset. */
    notice?: (text: string) => void;
    /** The history read when it opened; read again on a pick when unset. */
    history?: FactoryDroidMessage[];
  } | null>(null);
  // The Workstream Control tab session /create-skill was typed against, so
  // the skill creator forks it rather than the main chat's.
  const createSkillTargetRef = useRef<{
    sessionId: string;
    remote: boolean;
  } | null>(null);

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
  const workstreamControlRef = useRef<WorkstreamControlOverlayRef>(null);
  const fullscreenChatRef = useRef<FullscreenChatRef>(null);
  const fullscreenKeptViewRef = useRef<FullscreenKeptView>(undefined);
  const workstreamKeptTabsRef = useRef<WorkstreamKeptTabs>(undefined);
  const [fullscreenNotice, setFullscreenNotice] = useState<FooterNotice>();

  // Ink-safe stdout writer. We use this for alternate-screen transitions so Ink stays
  // in sync with the terminal when the screen buffer changes.
  const { stdout, write: writeToStdout, invalidateOutput } = useStdout();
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
    isWorkstreamControlScreen: showWorkstreamControl,
    isTranscriptScreen: showDetailedTranscript,
    missionControlScreenRef: showMissionControlRef,
    pendingMissionControlExit,
    isFullscreen,
    pendingFullscreenExit,
    pendingLaunchEntry,
    setDisplay,
    getFullClearSequence,
    openTranscript,
    closeTranscript,
    openApprovalDetails,
    closeApprovalDetails,
    openPlanDetails,
    closePlanDetails,
    openMissionControl,
    closeMissionControl,
    restoreAlternateScreen,
    takeScreenExit,
    isDroidsViewScreen: showDroidsView,
    isListScreen: showListScreen,
    openListScreen,
    closeListScreen,
  } = useCliScreenController({
    stdout,
    writeToStdout,
    initialDisplay: initialTuiDisplay,
    ownsTerminal,
  });
  const tuiDisplayControl = useMemo<TuiDisplayControl | undefined>(() => {
    if (!isTuiFullscreenAvailable()) return undefined;
    const current = isFullscreen
      ? TuiDisplay.Fullscreen
      : TuiDisplay.Scrollback;
    return {
      current,
      set: (display, source) =>
        switchTuiDisplay(display, {
          current,
          source,
          setDisplay,
          onSwitch: onTuiDisplayChange,
        }),
    };
  }, [isFullscreen, onTuiDisplayChange, setDisplay]);
  // Sized from the live height at write time so the erase covers exactly the
  // current viewport after any resize.
  const clearInkTerminal = useCallback(() => {
    clearInkOutput({
      clearTerminalSequence: getClearTerminalSequence(getTerminalRows(stdout)),
      writeToStdout,
      invalidateOutput,
    });
  }, [stdout, invalidateOutput, writeToStdout]);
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
      clearTerminalSequence: getFullClearSequence(),
      writeToStdout,
      invalidateOutput,
      resetStaticOutput: true,
    });
  }, [getFullClearSequence, invalidateOutput, writeToStdout]);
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
  // - another session taking the chat: its rows replace the previous
  //   session's.
  // - anything that changes how committed rows render (theme, a retracted
  //   streaming segment, a Static order violation).
  // Viewport-only paints (overlay open/close, post-auth cleanup) must not
  // use this: they keep Static rows in place and take `clearInkTerminal`.
  const replaySession = useCallback(
    (replayReason: TranscriptReplayReason) => {
      // While Mission Control owns the alternate screen, skip redrawing
      // the base-chat session to avoid any leaked content.
      if (showMissionControlRef.current) {
        return;
      }
      refreshInkStaticOutput({
        clearTerminalSequence: getFullClearSequence(),
        writeToStdout,
        invalidateOutput,
        bumpStaticKey: () => setStaticKey((prev) => prev + 1),
        replayReason,
      });
    },
    [
      getFullClearSequence,
      invalidateOutput,
      showMissionControlRef,
      writeToStdout,
    ]
  );
  const redrawSession = useCallback(
    () => replaySession('base-key'),
    [replaySession]
  );
  // Replays chat only while it is the screen. Any other screen replays chat
  // when it hands the terminal back, and a replay under it would clear what
  // that screen shows.
  const redrawShownChat = useCallback(() => {
    if (showChatScreen) redrawSession();
  }, [redrawSession, showChatScreen]);
  // The sessions the chat committed under since a switch last published one,
  // and that one. No single id can say whose rows are on screen in the tick
  // that publishes: while the hook's id is null the chat follows the session
  // service, which names an incoming session from the moment a switch selects
  // it and a precreated one whenever its creation finishes.
  const shownSessionIdsRef = useRef(new Set<string>());
  // The one owner of "another session took the chat". It clears and replays
  // in the tick that publishes the session's id, so the commit that shows the
  // session prints its rows once: a replay any later prints them under the
  // previous session's first, and one any earlier replays the previous
  // session's. A chat that showed no session keeps what it printed.
  const replayForSession = useCallback(
    (sessionId: string) => {
      const shown = shownSessionIdsRef.current;
      shownSessionIdsRef.current = new Set([sessionId]);
      if ([...shown].some((id) => id !== sessionId)) redrawShownChat();
    },
    [redrawShownChat]
  );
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
    searchingElsewhere: MissionV2LeadSearch;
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
  const [missionsPickedTab, setMissionsPickedTab] = useState<MissionsListTab>();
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
  // Its rows keep the image scope of the session they were taken from.
  const [detailedTranscript, setDetailedTranscript] = useState<
    TranscriptViewSnapshot & {
      imageScope?: RemoteImageScope;
      askedQuestion?: AskUserQuestion;
    }
  >(NO_DETAILED_TRANSCRIPT);
  const transcriptViewLevelRef = useRef(detailedTranscript.level);
  transcriptViewLevelRef.current = detailedTranscript.level;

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
  // The branch of `inputAreaFallback` below that draws Workstream Control.
  // It stays over the session's own prompts, which it answers in place.
  const workstreamControlShown =
    !showDetailedTranscript &&
    !missionGateEvaluating &&
    !showMissionOnboarding &&
    showWorkstreamControl;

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
  const optionsPickerForm = useOptionsPickerFormState(
    pendingAskUser && 'picker' in pendingAskUser ? pendingAskUser : null
  );

  const [queuedReviewActive, setQueuedReviewActive] = useState(false);

  const {
    chatInputApiRef,
    composerStore,
    promptStash,
    draftNotice,
    isChatDraftTextEmpty,
    chatDraftAttachments,
    restoredQueuedHeadTextRef,
    setChatInputValue,
    setChatDraftAttachments,
    restorePromptIntoChatDraft,
    restoreDiscardedQueuedMessages,
    routeHandBack,
    keepHandedBackDraft,
    keepTabDraft,
    saveConversationDraft,
    restoreConversationDraft,
    runWithChatDraftSetAside,
  } = useChatDraft({
    initialDraft,
    initialCursorPosition,
    setQueuedReviewActive,
  });
  const composerPort = useMemo<ComposerPort>(
    () => ({
      store: composerStore,
      stash: promptStash,
      restoreDraft: restorePromptIntoChatDraft,
    }),
    [composerStore, promptStash, restorePromptIntoChatDraft]
  );
  const isBashMode = useComposerDraftField(
    composerStore,
    selectComposerBashMode
  );
  const toggleBashMode = useCallback(() => {
    composerStore.setBashMode(!composerStore.getState().active.isBashMode);
  }, [composerStore]);

  const initialPromptSubmittedRef = useRef(false);

  // Use unified agent session hook for session state management
  const {
    sessionId: activeSessionId,
    settings: _sessionSettings,
    workingState: _workingState,
    setWorkingState: _setWorkingState,
    applySettings,
    switchModel,
    switchSpecModeModel,
    applyFusionSelection,
    leaveFusion,
    loadSession: loadSessionViaController,
    reloadRemoteSession,
    createSession: createSessionViaController,
  } = useAgentSession({ onSessionId: replayForSession });

  // ── SSM-backed state hooks ──
  // Read messages, working state, and settings directly from the daemon's
  // SessionStateManager via useSyncExternalStore.
  //
  // effectiveSessionId falls back to the SessionService's pre-created
  // session ID so that ephemeral system messages (e.g. /rewind on an
  // empty session) can be rendered before the daemon session is created.
  const effectiveSessionId =
    activeSessionId ?? getSessionService().getCurrentSessionId();
  useProgramResumeReporting(effectiveSessionId);
  // Where the main chat's prompts are answered: the session on screen, which
  // is also its tab's in Workstream Control.
  const promptPlace = effectiveSessionId ?? undefined;
  useLayoutEffect(() => {
    if (effectiveSessionId) shownSessionIdsRef.current.add(effectiveSessionId);
  }, [effectiveSessionId]);
  // A droid or mission participant on another machine: the footer names its
  // machine and folder, and bash mode and commands that act on this machine
  // stay off.
  const remoteDroidMachineId = effectiveSessionId
    ? getTuiDaemonAdapter().getRemoteDroidMachineId(effectiveSessionId)
    : undefined;
  // Its transcript reads Execute searches in its machine's shell.
  const shellSearchDialect = effectiveSessionId
    ? getTuiDaemonAdapter().getShellSearchDialect(effectiveSessionId)
    : getExecuteShellSearchDialect();
  const { listed: remoteSkills, list: refreshRemoteSkills } =
    useRemoteSkillCommands();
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
    fusion: sessionFusion,
  } = useSessionSettings(effectiveSessionId);
  const effectiveSessionTags =
    sessionTags ??
    (effectiveSessionId === getSessionService().getCurrentSessionId()
      ? getSessionService().getCurrentSessionTags()
      : undefined);
  const isMissionV2 = hasMissionV2SessionTag(effectiveSessionTags ?? undefined);
  // A mission's roster nests the Task subagents of the participant on
  // screen; any other session lists them as its own roster.
  const sessionRosterModel = useSessionRoster(effectiveSessionId);
  const missionRosterModel = useMissionRoster(
    effectiveSessionId,
    effectiveSessionTags,
    sessionRosterModel
  );
  const rosterModel = missionRosterModel ?? sessionRosterModel;
  const fullscreenMissionId = missionRosterModel?.identity?.missionId;
  const rosterAgentNames = missionRosterModel
    ? getRosterAgentNamesKey(missionRosterModel.listedAgents)
    : '';
  // Scrollback's rows read the roster as they draw; the fullscreen chat's
  // are built ahead, so a new value on a rename rebuilds them.
  const fullscreenToolsMission = useMemo(
    (): MissionToolsMission | undefined =>
      fullscreenMissionId ? { missionId: fullscreenMissionId } : undefined,
    [fullscreenMissionId, rosterAgentNames]
  );
  // The open session's computer, and its mission lead's when it belongs to
  // one, stay awake for as long as the session is the one open here, input
  // or not.
  useKeepComputersAwake([
    remoteDroidMachineId,
    getMissionMachineKeptAwake(missionRosterModel),
  ]);
  const remoteSessionId = remoteDroidMachineId ? effectiveSessionId : null;
  const isRemoteSession = Boolean(
    effectiveSessionId &&
    getTuiDaemonAdapter().isRemoteSession(effectiveSessionId)
  );
  // Even after the Droids view forgets it, a session on another machine
  // runs with that machine's models and rules.
  const remoteSessionModels = useSessionAvailableModels(
    isRemoteSession ? effectiveSessionId : null
  );
  const sessionModelSource = useMemo(
    () =>
      isRemoteSession
        ? getRemoteSessionModelSource(remoteSessionModels)
        : LOCAL_SESSION_MODELS,
    [isRemoteSession, remoteSessionModels]
  );
  // The level a turn runs follows the organization's rules, which a settings
  // pull or flag change can replace while the footer and status line stay
  // mounted.
  const modelPolicy = useSyncExternalStore(subscribeToSettingsAndFlags, () =>
    getSettingsService().getModelPolicy()
  );
  // The main slot's level a turn runs, which the status line command is told
  // and runs again on: a local session's as this machine's session service
  // resolves it, the getter the command's input reads; a remote session's
  // stepped by its daemon's rules.
  const mainRunningReasoningEffort = isRemoteSession
    ? mainModel
      ? getSessionTurnReasoningEffort(
          mainModel,
          mainReasoningEffort,
          sessionModelSource
        )
      : mainReasoningEffort
    : getSessionService().getReasoningEffort();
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
  // The session on screen, a droid's from the Droids view included, can run
  // in another folder than this TUI, which opening it doesn't move.
  const sessionCwd = effectiveSessionId
    ? getTuiDaemonAdapter().getDroidCwd(effectiveSessionId)
    : undefined;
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
          daemonVersion: remoteDroidMachine?.daemonVersion,
          cwd: remoteDroidRow?.cwd ?? sessionCwd,
          skills:
            remoteSkills?.sessionId === effectiveSessionId
              ? remoteSkills.commands
              : NO_REMOTE_SKILLS,
        }
      : undefined;
  const remoteDroidRef = useRef(remoteDroid);
  remoteDroidRef.current = remoteDroid;
  const transcriptWorkingDirectory = remoteDroid?.cwd ?? sessionCwd;
  // Keyed by session, like the messages on screen, so a transcript keeps its
  // scope until the next session's messages replace it.
  const [remoteImageScopes, setRemoteImageScopes] = useState<
    ReadonlyMap<string, RemoteImageScope>
  >(new Map());
  const remoteImageScope = effectiveSessionId
    ? remoteImageScopes.get(effectiveSessionId)
    : undefined;
  const remoteDroidBranch = useRemoteCheckoutBranch(
    remoteDroid?.machineId,
    remoteDroid?.cwd
  );
  const remoteDroidLocation =
    remoteDroid &&
    getRemoteDroidLocation({
      machine: remoteDroid.machine,
      cwd: remoteDroid.cwd,
      daemonVersion: remoteDroidMachine?.daemonVersion,
    });
  // The status line command runs here, so it is told what the footer reads
  // of a session another machine runs.
  const remoteAsShown =
    isRemoteSession && effectiveSessionId
      ? getRemoteDroidStatusLine({
          sessionId: effectiveSessionId,
          machine: remoteDroidMachine,
          cwd: remoteDroid?.cwd,
          model: mainModel ?? '',
          reasoningEffort: mainRunningReasoningEffort,
          routedReasoningEffort,
        })
      : undefined;
  // One object until a value in it changes: the row asks for a run when its
  // object does.
  const remoteAsShownKey = JSON.stringify(remoteAsShown);
  const statusLineRemote = useMemo(() => remoteAsShown, [remoteAsShownKey]);
  const sessionMessages = useSessionMessages(effectiveSessionId);
  // Latest committed message count, mirrored to a ref so the drain callbacks can
  // snapshot it synchronously (without listing sessionMessages as a dep and
  // churning) to detect when a dispatched drain turn actually completes.
  const sessionMessageCountRef = useRef(sessionMessages.length);
  sessionMessageCountRef.current = sessionMessages.length;
  const workingState = useSessionDroidWorkingState(effectiveSessionId);
  const sessionStatus = mapWorkingState(workingState);
  const isAgentActive = sessionStatus !== AgentStatusState.Idle;
  const addingCalls =
    isAgentActive && sessionStatus !== AgentStatusState.Compressing;
  const [renderedInputRegion, setRenderedInputRegion] =
    useState<RenderedInputRegion>({ rows: 1 });
  const llmRetryStatus = useSessionLlmRetryStatus(effectiveSessionId);

  // MCP (Model Context Protocol) server connection status for the footer.
  // Status is derived from daemon notifications — the daemon owns the
  // MCPService — and scoped to the active session so subagent sessions
  // loading their own MCP servers do not repaint the parent's indicator.
  const {
    status: mcpStatus,
    summary: mcpSummary,
    retry: _retryMcp,
  } = useDaemonMcp(effectiveSessionId);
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
    const { machineId, sessionId } = loopTargetRef.current;
    const requestId = ++cronsRequestRef.current;
    if (!sessionId) {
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
  useEffect(() => {
    refreshScheduledTasks();
  }, [loopSessionId, loopMachineId, refreshScheduledTasks]);
  const scheduledTaskLeaveWarningGateRef = useRef<
    ReturnType<typeof createScheduledTaskLeaveWarningGate> | undefined
  >(undefined);
  const getScheduledTaskLeaveWarning =
    scheduledTaskLeaveWarningGateRef.current ??
    (scheduledTaskLeaveWarningGateRef.current =
      createScheduledTaskLeaveWarningGate());
  // Counts loops that stop when this TUI leaves the session; a remote droid's
  // keep firing on its machine, and a Computer's keep firing until stopped or
  // expired.
  const scheduledTaskCount =
    remoteSessionId || loopsOutliveSession(remoteDroid)
      ? 0
      : scheduledTasks.length;
  const ssmQueuedMessages = useSessionQueuedMessages(effectiveSessionId);
  const sessionTodos = useSessionTodos(effectiveSessionId);
  const showRenderablePlanDetails = showPlanDetails && !!sessionTodos;
  // A plan screen whose plan left renders chat, so it hands the terminal back
  // as its close keys do.
  useEffect(() => {
    if (!showPlanDetails || sessionTodos) {
      return;
    }
    redrawSession();
    closePlanDetails();
  }, [closePlanDetails, redrawSession, sessionTodos, showPlanDetails]);
  const sessionTokenUsage = useSessionTokenUsage(effectiveSessionId);
  const sessionContextUsageRatio =
    useSessionContextUsageRatio(effectiveSessionId);
  const isConversationEmpty = useSessionConversationEmpty(effectiveSessionId);
  const hasActiveSubscription = useHasActiveSubscription(
    effectiveSessionId,
    isConversationEmpty
  );

  // Populate the pending store with resolved defaults from SessionService
  // before useSessionSettings reads from it. This ensures the status bar
  // shows correct model/autonomy values on the very first render.
  // Keyed by the selected session, not effectiveSessionId: precreation only
  // names the pending conversation, and reseeding then would overwrite a
  // setting chosen before the id existed.
  usePendingStoreDefaults(activeSessionId);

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
  // Disposal unregisters the old manager before its async teardown, so the
  // replacement is fresh and the session-change cleanup later disposes it.
  const handleClearBtw = useCallback(() => {
    if (!effectiveSessionId) return;
    void disposeBtwManager(effectiveSessionId);
    const manager = getBtwManager(effectiveSessionId);
    setBtwManager(manager);
    btwManagerRef.current = manager;
  }, [effectiveSessionId]);
  // Selecting the tag keeps streamed answer text from re-rendering the app.
  const subscribeBtwTag = useCallback(
    (onChange: () => void) => btwManager?.subscribe(onChange) ?? (() => {}),
    [btwManager]
  );
  const btwTag = useSyncExternalStore(subscribeBtwTag, () =>
    btwManager ? selectBtwSideChatTag(btwManager.getState()) : null
  );
  const handleSubmitBtwQuestion = useCallback((question: string): void => {
    btwManagerRef.current?.submit(question);
  }, []);
  // A Workstream Control tab's side chat, about that tab's session rather
  // than the main chat's. Null while the side chat is the main chat's.
  const [workstreamBtwManager, setWorkstreamBtwManager] =
    useState<BtwManager | null>(null);
  const workstreamBtwRef = useRef<BtwManager | null>(null);
  const setWorkstreamBtw = useCallback((manager: BtwManager | null) => {
    const previous = workstreamBtwRef.current;
    if (previous === manager) return;
    workstreamBtwRef.current = manager;
    setWorkstreamBtwManager(manager);
    if (previous) void disposeBtwManager(previous.getMainSessionId());
  }, []);
  const sideChatManager = workstreamBtwManager ?? btwManager;
  const sideChatManagerRef = useRef(sideChatManager);
  sideChatManagerRef.current = sideChatManager;
  const handleClearSideChat = useCallback(() => {
    const workstream = workstreamBtwRef.current;
    if (!workstream) {
      handleClearBtw();
      return;
    }
    const sessionId = workstream.getMainSessionId();
    workstreamBtwRef.current = null;
    void disposeBtwManager(sessionId);
    setWorkstreamBtw(getBtwManager(sessionId));
  }, [handleClearBtw, setWorkstreamBtw]);

  const missionV2Identity = missionRosterModel?.identity;
  const hasMissionV2Identity = missionV2Identity != null;
  const missionV2Kind = missionV2Identity?.kind;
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
  // Notices no session could hold because creating one failed (often the
  // failure they report). They head the transcript only while no session is
  // bound and are dropped once one binds, so no later session inherits them.
  const [unboundNotices, setUnboundNotices] = useState<HistoryMessage[]>([]);
  if (effectiveSessionId && unboundNotices.length > 0) {
    setUnboundNotices([]);
  }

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
          const id = options?.noticeKey
            ? getSystemNoticeId(options.noticeKey, generateUUID())
            : `system-${generateUUID()}`;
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
        .catch((error) => {
          logException(
            error,
            '[App] Failed to create session for system message'
          );
          setUnboundNotices((notices) => [
            ...notices,
            {
              id: options?.noticeKey
                ? getSystemNoticeId(options.noticeKey, generateUUID())
                : `system-${generateUUID()}`,
              role: MessageRole.System,
              content,
              messageType: options?.messageType ?? MessageType.Text,
              visibility: options?.visibility ?? MessageVisibility.UserOnly,
            },
          ]);
        });
    },
    []
  );
  const updateMissionSessionSettings = useCallback(
    async (updates: MissionModelSettings) => {
      if (!effectiveSessionId) {
        return;
      }

      try {
        await getTuiDaemonAdapter().updateSessionSettings({
          sessionId: effectiveSessionId,
          missionSettings: updates,
        });
      } catch (error) {
        logWarn('[App] Failed to update mission settings', { cause: error });
        addEmphemeralSystemMessage(getSettingsUpdateErrorMessage(error), {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        });
      }
    },
    [addEmphemeralSystemMessage, effectiveSessionId]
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

  /**
   * Opens the session picker on this machine's index, empty or not; sessions
   * on other machines join it once it is open. Says why when the index can't
   * be read.
   */
  const openSessionPicker = useCallback(async () => {
    try {
      setSessionSelectorData(
        await getSessionService().getSessionsForSelector(
          getAgentWorkingDirectory()
        )
      );
    } catch (error) {
      logException(error, 'Failed to open the session picker');
      // The startup picker resolves as it closes, and this one never opened.
      resolveStartupSession();
      addEmphemeralSystemMessage(
        getI18n().t(
          isSessionIndexDiskFull()
            ? 'commands:slashMessages.errorLoadingSessionsDiskFull'
            : 'commands:slashMessages.errorLoadingSessions'
        ),
        USER_NOTICE
      );
    }
  }, [addEmphemeralSystemMessage, resolveStartupSession]);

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
  // Mid-session folder trust prompt (e.g. /cwd into an untrusted folder).
  // While a folder awaits a decision, the trust prompt holds the pane slot.
  // Every path into another folder asks here before that folder's project
  // hooks, MCP servers, and plugins can load.
  const {
    trustPromptPath: cwdTrustPromptPath,
    trustPromptState: cwdTrustPromptState,
    setTrustPromptState: setCwdTrustPromptState,
    requestFolderTrust,
    settleFolderTrust,
  } = useFolderTrustPrompt(paneControllerRef);
  // Mission Control leaves for the main chat's prompt. Workstream Control
  // answers it in place, and closes a command pane itself for its
  // orchestrator's prompts, which the pane acts on.
  const handleInteractivePromptPending = useCallback(() => {
    if (!workstreamControlShown && showMissionControlRef.current) {
      closeMissionControl();
    }
  }, [closeMissionControl, showMissionControlRef, workstreamControlShown]);
  const preemptWorkstreamPane = useCallback(() => {
    const { activePane } = paneControllerRef.current;
    if (
      activePane &&
      PANE_REGISTRY[activePane.kind].priority === PanePriority.Command
    ) {
      paneControllerRef.current.closePane(PaneCloseReason.Preempted);
    }
  }, []);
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
        .finally(() => {
          writeInputModesOffBeforeUiExit();
          appExit();
        });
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

  const handleOpenSideChat = useCallback(() => {
    setWorkstreamBtw(null);
    paneController.openPane({ kind: PaneKind.Btw });
  }, [paneController, setWorkstreamBtw]);
  // Close the /btw side chat whenever the active session changes.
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
  const contentWidth = Math.max(1, terminalSafeWidth - MESSAGE_CONTENT_INSET);
  const contentWidthRef = useRef(contentWidth);
  contentWidthRef.current = contentWidth;
  const chatInputAreaRef = useRef<DOMElement | null>(null);
  const [transcriptHistoryInputAreaRows, setTranscriptHistoryInputAreaRows] =
    useState<number>();
  const [fullscreenTranscriptRows, setFullscreenTranscriptRows] =
    useState<number>();
  const resolveHistoryMaxRows = (error: string | undefined) =>
    isFullscreen
      ? resolveFullscreenTranscriptHistoryMaxRows(
          fullscreenTranscriptRows ?? terminalHeight,
          getTranscriptHistoryFooterRows(terminalSafeWidth, error)
        )
      : resolveTranscriptHistoryMaxRows({
          terminalHeight,
          renderedInputRegion,
          inputAreaRows: transcriptHistoryInputAreaRows,
        });
  const pinnedTodoMaxRows = resolvePinnedTodoMaxRows({
    terminalHeight,
    isAgentActive,
    renderedInputRegion,
  });
  // The display the history opened in. The fullscreen chat draws it in its
  // transcript area, so nothing leaves the screen as it opens or closes.
  const transcriptHistoryFullscreenRef = useRef(false);
  const openTranscriptHistorySurface = useCallback(() => {
    transcriptHistoryFullscreenRef.current = isFullscreen;
    if (!isFullscreen) clearInkTerminalForSurfaceHandoff();
  }, [isFullscreen, clearInkTerminalForSurfaceHandoff]);
  const closeTranscriptHistorySurface = useCallback(() => {
    if (!isFullscreen) redrawSession();
  }, [isFullscreen, redrawSession]);

  const {
    transcriptHistory,
    pageTranscriptHistory,
    resetTranscriptHistory,
    exitTranscriptHistory: exitTranscriptHistoryToLiveChat,
    recordTranscriptHistoryPageHeight,
    maxRows: transcriptHistoryMaxRows,
  } = useTranscriptHistoryPaging({
    maxRows: resolveHistoryMaxRows,
    onOpen: openTranscriptHistorySurface,
    onExit: closeTranscriptHistorySurface,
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
        canStashDraft: true,
        ctrlO: isFullscreen ? HelpCtrlO.Folds : HelpCtrlO.ChatLevels,
      },
    });
  }, [
    showChatScreen,
    paneController,
    interactionMode,
    autonomyLevel,
    isFullscreen,
  ]);
  // Resize-repaint coordinator: patched Ink repaints the viewport on every
  // resize event, so chat stays correct mid-drag. Once a burst that
  // delivered any width change settles (a drag ending at its starting width
  // included: its intermediate repaints already relaid committed rows), chat
  // replaces the terminal transcript (explicit clear + one full Static replay
  // at the settled width); transcript/details surfaces take the same clear +
  // remount, and Mission Control owns the alternate buffer (no-op here).
  // Height-only bursts stay renderer-owned and never reach either path.
  // A live Auto theme switch repaints the current screen through the same
  // policy, rebuilding chat regardless of width, and so does a change to which
  // transcript rows render (hook output, thinking, inline images) on the chat
  // and transcript screens.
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
      ...unboundNotices,
      ...sessionMessages,
    ],
    [sessionMessages, terminalNudgeText, unboundNotices]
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
  // A streaming Script's rows live in the oracle, not in the messages, so
  // the count follows the oracle's version as well.
  const scriptOracle = getScriptOracle();
  const scriptOracleVersion = useSyncExternalStore(
    (listener) => scriptOracle.subscribe(listener),
    () => scriptOracle.getVersion()
  );
  const plannedActionCount = useMemo(
    () => getPlannedActionCount(effectiveSessionId, sessionStatus, uiMessages),
    [effectiveSessionId, sessionStatus, uiMessages, scriptOracleVersion]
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
  const getBackgroundTaskCalls = useMemo(
    () => createBackgroundTaskCallsGetter(uiMessages),
    [uiMessages]
  );

  // Ctrl+C handling
  const [ctrlCPressed, setCtrlCPressed] = useState(false);
  const ctrlCTimerRef = useRef<NodeJS.Timeout | null>(null);
  const pendingConfirmationRef = useRef<BatchToolConfirmationDetails | null>(
    null
  );
  const pendingAutonomyLevelRef = useRef<AutonomyLevel | null>(null);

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

      // In the side chat, Ctrl+C clears its draft, then stops its answer,
      // before it arms the exit.
      const btw =
        paneControllerRef.current.activePane?.kind === PaneKind.Btw
          ? sideChatManagerRef.current
          : null;
      if (btw && btw.getState().draft !== '') {
        btw.setDraft('');
        return;
      }
      if (btw?.stop()) return;

      if (bashMode.isExecuting) {
        if (ctrlCTimerRef.current) {
          clearTimeout(ctrlCTimerRef.current);
          ctrlCTimerRef.current = null;
        }
        setCtrlCPressed(false);
        void cancelBashCommand();
        return;
      }

      if (showWorkstreamControl) {
        workstreamControlRef.current?.clearDraft();
      } else {
        // Close file/command suggestions dropdown
        chatInputApiRef.current?.closeSuggestions?.();

        // Clear input if it exists
        const currentInput = chatInputApiRef.current?.getInput?.() || '';
        if (currentInput.trim()) {
          chatInputApiRef.current?.clearInput?.();
        }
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
        // Workstream Control says so in its own footer.
        if (!hasSpecConfirmation && !showWorkstreamControl) {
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
    showWorkstreamControl,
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

  // Only Ctrl+Z's released hold is owed back; an editor or external CONT acquires nothing.
  const suspendReleasedRawMode = useRef(false);
  // An editor's resume restores what its suspend took; a CONT in between would
  // hand the editor Kitty-encoded keys.
  const editorHoldsTerminal = useRef(false);
  // Ctrl+Z handling (suspend process like vim/neovim)
  useEffect(() => {
    if (!keypressProvider) return;
    // Only support suspend on Unix-like systems (not Windows)
    if (process.platform === 'win32') return;

    const handler = (event: KeyEvent) => {
      if (!matchKeyboardChord(event, 'ctrl-z')) return;

      // Suspend the process (like vim Ctrl+Z)
      // 1. If Mission Control or the fullscreen chat holds the alternate
      // screen, leave it before suspending (empty otherwise). Ink's Static
      // cache stays in its emptied isolation state: nothing renders while
      // suspended, and the SIGCONT handler re-enters isolation (idempotent)
      // before returning. Marked left, so an exit while suspended doesn't
      // leave it again; SIGCONT re-enters it.
      // 2. Show cursor and stop appearance and mouse reports, which the
      // shell would otherwise receive as typed text; SIGCONT re-enables them.
      process.stdout.write(takeSuspendTerminalState());

      // 3. Disable raw mode
      setRawMode(false);
      suspendReleasedRawMode.current = true;

      // 4. Send SIGTSTP to suspend self
      try {
        process.kill(process.pid, 'SIGTSTP');
      } catch (error) {
        suspendReleasedRawMode.current = false;
        restoreSuspendedTerminalState({ setRawMode });
        logWarn('[App] Failed to suspend process with SIGTSTP', {
          cause: error,
        });
      }
    };

    keypressProvider.subscribe(handler, { layer: KeypressLayer.System });
    return () => {
      keypressProvider?.unsubscribe(handler);
    };
  }, [keypressProvider, setRawMode]);

  // Handle SIGCONT to resume after Ctrl+Z suspend
  useEffect(() => {
    if (process.platform === 'win32') return;

    let redrawTimer: ReturnType<typeof setTimeout> | undefined;
    const handleContinue = () => {
      // A `bg` leaves the terminal to the shell; keep what Ctrl+Z owes for
      // the SIGCONT its `fg` sends.
      if (editorHoldsTerminal.current || !ownsInteractiveTerminal()) return;
      const restoreRawMode = suspendReleasedRawMode.current;
      suspendReleasedRawMode.current = false;
      restoreSuspendedTerminalState(restoreRawMode ? { setRawMode } : {});

      // Re-enter the alternate screen if Mission Control or the fullscreen
      // chat held it (redraw-safe; the controller owns the byte contract).
      // Mission Control skips redrawSession to avoid writing base-chat
      // content.
      restoreAlternateScreen();
      if (showMissionControl) return;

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
    restoreAlternateScreen,
    redrawSession,
    clearInkTerminal,
  ]);

  // Opening a saved session on this machine moves this TUI and the session's
  // droid into the folder it last ran in. A transcript the loader cannot
  // read fails here the same way it would fail to load.
  const requestSessionFolderTrust = useCallback(
    async (
      sessionId: string
    ): Promise<{ trusted: boolean; folder?: string }> => {
      const cwd =
        await getSessionService().getSessionWorkingDirectory(sessionId);
      if (cwd === undefined) return { trusted: true };
      const folder = expandTilde(cwd);
      return { trusted: await requestFolderTrust(folder), folder };
    },
    [requestFolderTrust]
  );

  // Says where this TUI is, when it is no longer in `cwdBefore`.
  const announceRestoredWorkingDir = useCallback(
    (cwdBefore: string) => {
      const cwd = getAgentWorkingDirectory();
      if (cwd === cwdBefore) return;
      addEmphemeralSystemMessage(
        getI18n().t('common:appMessages.restoredWorkingDir', { dir: cwd }),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
    },
    [addEmphemeralSystemMessage]
  );

  // A session opened while its folder was missing left this TUI in the
  // folder it was in. Before that session's load is tried again, this asks
  // about the folder as the open did and moves into the folder it asked
  // about. A folder still missing is left for the load to refuse.
  const askAndEnterSessionFolder = useCallback(
    async (sessionId: string): Promise<boolean> => {
      const { trusted, folder } = await requestSessionFolderTrust(sessionId);
      if (!trusted) return false;
      if (folder !== undefined) {
        const cwdBefore = getAgentWorkingDirectory();
        await moveIntoSessionFolder(sessionId, folder);
        announceRestoredWorkingDir(cwdBefore);
      }
      return true;
    },
    [announceRestoredWorkingDir, requestSessionFolderTrust]
  );

  const {
    runAgent,
    addUserMessage,
    submitAnsweredQueuedAskUserSets,
    stopAgent,
    stopAgentWithTimeout,
    isCancelling,
    isSubmissionPending,
    pendingConfirmation,
    pendingConfirmationRequestId,
    pendingConfirmationFormKey,
    confirmationDraftFor,
    pendingPermissionCount,
    pendingPermissionTotal,
    waitingPermissionToolIds,
    mcpAuthPending,
    loadConversationHistory: loadSession,
    isAgentRunning,
    getDroidWorkingState,
    tokenLimitChoice,
    handleTokenLimitChoice,
    showTokenLimitChoice,
    dismissTokenLimitChoice,
    subscribeToSession,
    attachDroidSession,
    updateSettings,
    hasLiveDaemonSession,
    initializeDaemonSession,
    ensureDaemonSession,
    forkDaemonSession,
  } = useDaemonAgent({
    addMessage: addEmphemeralSystemMessage,
    loadConversationHistory,
    onSessionLoaded: maybeShowLoadedSessionModelNotices,
    activeSessionId,
    onOptimisticMessageWithdrawn: redrawShownChat,
    restoreDiscardedQueuedMessages,
    onInteractivePromptPending: handleInteractivePromptPending,
    askAndEnterSessionFolder,
  });

  // A model switch lands only once the daemon, which owns the session's
  // settings, accepts it: until then there is no receipt, and a refusal
  // (which `updateSettings` reports) puts the previous model back. Receipts
  // name the literal user choice (Auto Model stays "Auto Model"), never the
  // engine-resolved concrete pick behind it. Resolves whether it landed.
  const switchModelWithNotice = useCallback(
    async (model: string, effort?: ReasoningEffort): Promise<boolean> => {
      const sessionService = getSessionService();
      const previousDisplayModel = sessionService.getDisplayActiveModel();
      const previous = {
        modelId: sessionService.getDisplayModel(),
        reasoningEffort: sessionService.getDisplayReasoningEffort(),
      };
      // Picking a model leaves Fusion; the daemon leaves it through the
      // settings update below.
      const result = await switchModelLeavingFusion({
        switchModel: () => switchModel(model, effort),
        leaveFusion,
      });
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
        return false;
      }
      if (
        !(await updateSettings(
          withFusionExit(
            { modelId: model, reasoningEffort: effort },
            sessionFusion
          )
        ))
      ) {
        applySettings(previous);
        return false;
      }
      const nextDisplayModel = sessionService.getDisplayActiveModel();
      if (nextDisplayModel !== previousDisplayModel) {
        showModelActivationNotices(nextDisplayModel, {
          messageKey: 'common:appMessages.modelSwitched',
          // The daemon settings update persists model notices for every
          // client path. Keep the TUI-owned message to the switch receipt so
          // the same high-cost or deprecation notice is not emitted twice.
          includeModelNotices: false,
        });
      }
      return true;
    },
    [
      addEmphemeralSystemMessage,
      applySettings,
      leaveFusion,
      sessionFusion,
      showModelActivationNotices,
      switchModel,
      updateSettings,
    ]
  );

  const switchSpecModeModelWithNotice = useCallback(
    async (model: string, effort?: ReasoningEffort): Promise<boolean> => {
      const sessionService = getSessionService();
      const previousDisplayModel = sessionService.getDisplayActiveModel();
      const hasSpecModeModel = sessionService.hasSpecModeModel();
      const previous = {
        specModeModelId: hasSpecModeModel
          ? sessionService.getDisplaySpecModeModel()
          : null,
        specModeReasoningEffort: hasSpecModeModel
          ? sessionService.getDisplaySpecModeReasoningEffort()
          : null,
      };
      const result = await switchSpecModeModel(model, effort);
      if (!result.success) {
        logWarn('[App] Spec mode model switch failed', {
          cause: result.error || 'Unknown error',
        });
        return false;
      }
      if (
        !(await updateSettings({
          specModeModelId: model,
          specModeReasoningEffort: effort,
          ...(interactionMode !== null && { interactionMode }),
        }))
      ) {
        applySettings(previous);
        return false;
      }
      const nextDisplayModel = sessionService.getDisplayActiveModel();
      if (nextDisplayModel !== previousDisplayModel) {
        showModelActivationNotices(nextDisplayModel, {
          messageKey: 'common:appMessages.modelSwitched',
        });
      }
      return true;
    },
    [
      applySettings,
      interactionMode,
      showModelActivationNotices,
      switchSpecModeModel,
      updateSettings,
    ]
  );

  const queuedAskUser = useQueuedAskUser({
    sessionId: promptPlace,
    submitAnsweredSets: submitAnsweredQueuedAskUserSets,
  });
  // processAndRun is a memoized callback, so the command context it builds
  // would keep a stale `open`; /answer reads the latest one through the ref.
  const openQueuedAskUserRef = useRef(queuedAskUser.open);
  openQueuedAskUserRef.current = queuedAskUser.open;

  // A change of who is signed in, or of their organization, ends the session
  // on screen. Org-managed settings reload first, so their policies apply to
  // the session that replaces it, which starts from defaults unless `kept`
  // says otherwise. Rejects with `loadFailure` when the daemon does not load
  // that session.
  const startSessionAfterAuthChange = useCallback(
    async (
      loadFailure: string,
      kept?: Pick<CreateSessionParams, 'preserveSessionSettings'>
    ) => {
      await getSettingsService().reloadOrgSettings();
      const sessionId = await createSessionViaController({
        ...kept,
        startCause: { source: 'startup' },
      });
      if (!(await initializeDaemonSession(sessionId))) {
        throw new MetaError(loadFailure, { sessionId });
      }
    },
    [createSessionViaController, initializeDaemonSession]
  );

  const refreshManagedSettingsAfterOrgChange = useCallback(async () => {
    // The previous org's telemetry permission must not cover the flag fetch
    // below; reloadOrgSettings suspends again, which is harmless.
    suspendFactoryTelemetryConsent();
    // Flags gate the model list and policy reads, so the replacement session
    // must see the selected org's flags rather than the previous org's.
    resetFeatureFlagCache();
    await fetchFeatureFlags();
    await startSessionAfterAuthChange(
      getI18n().t('errors:sessionInitForSelectedOrganizationFailed')
    );
  }, [startSessionAfterAuthChange]);

  // A logout that leaves the app signed in, by an API key or in airgap mode,
  // keeps this chat mounted on the session it closed. The session that
  // replaces it is created from that session's settings, as after /clear,
  // under the remaining credential's organization policy: a model the policy
  // forbids moves to one it allows, and where it allows none the creation
  // throws and no session starts. A replacement that does not start is told
  // as /new tells it, and is not the logout's failure: the stored login is
  // already removed.
  const replaceSessionAfterLogout = useCallback(async () => {
    const status = await onLoggedOut();
    if (status !== AuthStatus.Authenticated) return status;
    await withSessionStartFeedback(
      {
        addEphemeralSystemMessage: addEmphemeralSystemMessage,
        setIsStartingNewSession,
      },
      SlashCommandName.Logout,
      (showProgress) =>
        showProgress(() =>
          startSessionAfterAuthChange(
            getI18n().t('commands:slashMessages.errorCreatingSession'),
            { preserveSessionSettings: true }
          )
        )
    );
    return status;
  }, [addEmphemeralSystemMessage, onLoggedOut, startSessionAfterAuthChange]);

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
    if (pendingAutonomyLevelRef.current === autonomyLevel) {
      pendingAutonomyLevelRef.current = null;
    }
  }, [autonomyLevel]);

  pendingConfirmationRef.current = pendingConfirmation;
  const pendingApprovalDetailsKey = pendingConfirmation
    ? approvalFormKey(pendingConfirmation)
    : null;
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
      }
    },
    [effectiveSessionId]
  );

  const [permissionExecuteToolIds, setPermissionExecuteToolIds] = useState<
    ReadonlySet<string>
  >(() => new Set());

  const {
    staticToolIds: permissionStaticToolIds,
    pendingPermissionToolIds,
    toolInputOverridesById: permissionToolInputOverridesById,
  } = usePermissionTranscriptSnapshots(effectiveSessionId, pendingConfirmation);
  // Scrollback shows a call awaiting approval with the input its confirmation
  // carries, such as a proposal's body; the fullscreen display and its exit
  // print show the same.
  const fullscreenChatItems = useMemo(
    () =>
      applyPendingPermissionToolInputs(
        mainChatMessages,
        permissionToolInputOverridesById
      ),
    [mainChatMessages, permissionToolInputOverridesById]
  );
  const onMainScreenCommit = useFullscreenExitTranscript(fullscreenChatItems, {
    isFullscreen,
    chatHidden: showMissionControl || pendingMissionControlExit,
    shellSearchDialect,
    workingDirectory: transcriptWorkingDirectory,
  });

  const pendingPermissionExecuteToolIds = useMemo(() => {
    if (!pendingConfirmation) {
      return undefined;
    }

    const executeToolIds = pendingConfirmation.tools
      .filter((tool) => tool.confirmationType === ToolConfirmationType.Execute)
      .map((tool) => tool.toolUseId);

    return executeToolIds.length > 0 ? new Set(executeToolIds) : undefined;
  }, [pendingConfirmation]);
  // Every unanswered approval's calls wait, not only the one on screen.
  const waitingToolIds = useMemo(
    () =>
      new Set([
        ...waitingPermissionToolIds,
        ...(pendingAskUser ? [pendingAskUser.toolCallId] : []),
      ]),
    [waitingPermissionToolIds, pendingAskUser]
  );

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
      // EndOfTurn (steer) via resolveQueuePlacement. Local reviews stamp the
      // review-guidelines context tag on the receiving session; remote reviews
      // stay custom-skill only.
      if (!remoteTarget) {
        getSessionService().patchTags({
          [SESSION_TAG_REVIEW_GUIDELINES_CONTEXT]: {},
        });
      }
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
    async (options: {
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
      /** What the new session reports on its first SessionStart run. */
      startCause: SessionStartCause;
    }): Promise<string | null> => {
      if (
        !options.skipScheduledTaskLeaveWarning &&
        !confirmScheduledTaskLeave(
          options.scheduledTaskLeaveWarning ?? {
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
      const remote = options.missionV2 ? undefined : remoteDroidRef.current;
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
        const settings = options.preserveSessionSettings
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
          startCause: options.startCause,
        });
        await showDroidSessionRef.current(sessionId);
        return sessionId;
      }
      const missionLead = options.missionV2
        ? await prepareLocalMissionLeadSession()
        : undefined;
      const newSessionId = await createSessionViaController({
        ...(options.preserveSessionSettings
          ? { preserveSessionSettings: true }
          : {}),
        ...(options.cwd ? { cwd: options.cwd } : {}),
        ...(options.title ? { title: options.title } : {}),
        startCause: options.startCause,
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
  const handleOpenCopySelectorRef = useRef<
    (target?: CopySelectorTarget) => boolean
  >(() => false);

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
    openSessionPicker: () => {
      void openSessionPicker();
    },
    resumeSession: (session) => selectSessionRef.current(session),
    showSettingsSelector: setSettingsSelectorData,
    showRemoteSettings: setRemoteSettingsTarget,
    showThemeSelector: () => {
      paneController.openPane({ kind: PaneKind.Themes });
    },
    tuiDisplay: tuiDisplayControl,
    showTuiDisplaySelector:
      tuiDisplayControl &&
      (() => {
        paneController.openPane({
          kind: PaneKind.TuiDisplay,
          payload: { current: tuiDisplayControl.current },
        });
      }),
    showLanguageSelector: () => {
      paneController.openPane({ kind: PaneKind.Language });
    },
    showSpecModeConfigurator: () => setShowSpecModeConfigurator(true),
    showLoginSelector: () => {
      paneController.openPane({ kind: PaneKind.Login });
    },
    onLoggedOut: replaceSessionAfterLogout,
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
      createSkillTargetRef.current = null;
      paneController.openPane({
        kind: PaneKind.CreateSkill,
        payload: { draft: description } satisfies CreateSkillPanePayload,
      });
    },
    showRewindMenu: async () => handleOpenRewindMenuRef.current(),
    showCopySelector: () => handleOpenCopySelectorRef.current(),
    openQueuedAskUser: () => openQueuedAskUserRef.current(),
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
    openSideChat: handleOpenSideChat,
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
      {
        busyInterruptConfirmed,
        onPromptTaken,
      }: {
        // Set only on the confirm-interrupt perform path (§4.1): tells a
        // command with its own interactive confirm (e.g. /compress) that the
        // user already consented to stop the run, so it runs directly instead
        // of re-prompting.
        busyInterruptConfirmed?: boolean;
        /** The session took a prompt this submission sent it */
        onPromptTaken?: () => void;
      } = {}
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
      if (remote && isHiddenOnRemoteDroid(commandName)) {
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
      const sendPrompt = async (message: string) => {
        const outcome = await runAgent({ message, ...sendOptions });
        if (outcome === MessageSubmissionOutcome.Accepted) {
          onPromptTaken?.();
        }
        return outcome;
      };
      const runAgentWithEscapedUserMessage = (message: string) =>
        sendPrompt(escapeUserMessageSystemTags(message));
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
        return sendPrompt(trimmedText);
      }

      // Alias "quit" or "exit" to /quit command
      const lowerText = trimmedText.toLowerCase();
      const commandContext = buildCommandContext({ busyInterruptConfirmed });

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
              return await sendPrompt(result.messageText);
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
              return await sendPrompt(result.messageText);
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
      openSessionPicker,
      setSettingsSelectorData,
      setRemoteSettingsTarget,
      droidsMenu.open,
      setChatInputValue,
      exitTui,
      confirmScheduledTaskLeave,
      handleReviewFlow,
      mainModel,
      refreshAutomations,
      refreshScheduledTasks,
      replaceSessionAfterLogout,
    ]
  );

  useMountEffect(() => {
    if (loginNotice) {
      addEmphemeralSystemMessage(loginNotice, {
        messageType: MessageType.SystemNotification,
      });
    }
    if (fullscreenFallback) {
      addEmphemeralSystemMessage(
        getTuiDisplayFallbackNotice(fullscreenFallback),
        {
          messageType: MessageType.SystemNotification,
          noticeKey: TuiDisplayNotice.Fallback,
        }
      );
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
        crons?.every((cron) => cron.scope.sessionId !== target.sessionId)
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
    manualCompactionQueueSessionIdRef,
    restorePromptIntoChatDraft,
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
  // Tool approvals and AskUser prompts belong to the session and survive
  // leaving it, so they are the only blocking surfaces the Droids view may
  // open over.
  // An open queued AskUser form takes the input area like a blocking prompt,
  // and steps aside while Droid waits on one.
  const isQueuedAskUserActive =
    queuedAskUser.isShown && !pendingConfirmation && !pendingAskUser;
  const isSessionPromptActive = Boolean(
    pendingConfirmation || pendingAskUser || isQueuedAskUserActive
  );
  const waitingAskUser =
    pendingAskUser && !('picker' in pendingAskUser)
      ? pendingAskUser
      : undefined;
  const askUserForm = isQueuedAskUserActive
    ? queuedAskUser.current && {
        kind: 'queued' as const,
        call: queuedAskUser.current,
        state: queuedAskUser.formState,
      }
    : waitingAskUser && !pendingConfirmation
      ? {
          kind: 'waiting' as const,
          call: waitingAskUser,
          state: queuedAskUser.formStateFor(waitingAskUser.toolCallId),
        }
      : undefined;
  const askUserTypingGuard = queuedAskUser.typingGuardFor(
    askUserForm?.call.toolCallId
  );
  // The question the form shows; none on its review step.
  const askedQuestion = askUserForm?.call.questions.at(
    askUserForm.state.questionIndex
  );
  const askedCallId = askedQuestion && askUserForm?.call.toolCallId;
  // The fullscreen chat has no Ctrl+O view of its own to end on the form's
  // question, so the form opens a reader of the question alone.
  const readAskedQuestionInFull =
    isFullscreen && askedQuestion
      ? () => {
          setDetailedTranscript({
            ...NO_DETAILED_TRANSCRIPT,
            askedQuestion,
            imageScope: remoteImageScope,
          });
          setShowDetailedTranscript(true);
        }
      : undefined;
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
    showInlineModelPicker ||
    showSpecModeConfigurator ||
    fileRestoreData ||
    showListScreen
  );
  const isBlockingSurfaceActive =
    isNonPromptBlockingSurfaceActive || isSessionPromptActive;
  // A focused Background Tasks list moves its highlight with Alt+↑/↓ too.
  const fullscreenTranscriptKeysTaken =
    isBlockingSurfaceActive ||
    composerFocus === ComposerFocusTarget.BackgroundTasks;
  // Priority-aware variant for the surface-opening chords (Ctrl+O/Ctrl+T):
  // a reserved (system-initiated) pane is modal and blocks the chord, while a
  // command pane yields — PaneHost closes it and the chord opens its surface in
  // the same keystroke (§3.1, VAL-SURF-053).
  const activePaneIsReserved =
    paneController.activePane !== null &&
    PANE_REGISTRY[paneController.activePane.kind].priority ===
      PanePriority.Reserved;
  const queuedReviewNotices = useMemo<NoticePort>(
    () => ({
      notify: (message) => {
        addEmphemeralSystemMessage(message, {
          visibility: MessageVisibility.UserOnly,
        });
      },
    }),
    [addEmphemeralSystemMessage]
  );
  const {
    reviewableQueuedMessages,
    queuedReviewModeActive,
    selectedQueuedReviewMessage,
    handleOpenQueuedMessageReview,
    handlePullTopQueuedMessageIntoInput,
  } = useQueuedMessageReview({
    queue: {
      sessionId: effectiveSessionId,
      messages: pendingQueuedMessages,
      getManager: getOrCreateSessionQueueManager,
      runNow: processAndRun,
    },
    restoreDraft: composerPort.restoreDraft,
    notices: queuedReviewNotices,
    ui: {
      active: queuedReviewActive,
      setActive: setQueuedReviewActive,
      inputBlocked: isBlockingSurfaceActive || composerFocusAway,
      clearBlocked:
        isBlockingSurfaceActive || composerFocusAway || commandMenuVisible,
    },
    keypressProvider,
  });

  const {
    localPausedAutoDrainArmedRef,
    hasLocalDeferredQueuedMessages,
    hasLocalPausedAfterEscQueuedMessages,
    shouldBlockForLocalPausedAfterEscQueuedMessages,
  } = useQueuedMessageDrain({
    sessionMessageCountRef,
    composerStore,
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
        // A cut inside an imported conversation is refused, so its prompts
        // are not offered.
        if (!isVisibleUserMessage(message) || isImportedMessageId(message.id)) {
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

  /** `target` names a Workstream Control tab's session; else the main chat's. */
  const handleOpenCopySelector = useCallback(
    (target?: CopySelectorTarget): boolean => {
      if (
        pendingConfirmation ||
        paneController.activePane !== null ||
        showCompactConfirm ||
        fileRestoreData
      ) {
        return false;
      }

      const sessionId =
        target?.sessionId ?? getSessionService().getCurrentSessionId();
      const history =
        target?.history ?? getConversationHistoryForCopy(sessionId);
      const turns = buildConversationTurns(history);
      const hasLastAssistant =
        findLastTextByRole(history, MessageRole.Assistant) !== null;
      const hasLastUser =
        findLastTextByRole(history, MessageRole.User) !== null;

      if (
        !hasLastAssistant &&
        !hasLastUser &&
        !sessionId &&
        turns.length === 0
      ) {
        return false;
      }

      copySelectorContextRef.current = {
        turns,
        sessionId,
        notice: target?.notice,
        history: target?.history,
      };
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
    },
    [pendingConfirmation, paneController, showCompactConfirm, fileRestoreData]
  );
  handleOpenCopySelectorRef.current = handleOpenCopySelector;

  const handleCopySelectorSelect = useCallback(
    async (selection: CopySelectorSelection) => {
      const data = copySelectorContextRef.current;
      copySelectorContextRef.current = null;
      if (!data) return;

      const notice =
        data.notice ??
        ((noticeText: string) =>
          addEmphemeralSystemMessage(noticeText, {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }));
      let textToCopy: string | null = null;
      const history =
        data.history ?? getConversationHistoryForCopy(data.sessionId);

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
            const fullHistory = await loadFullConversationHistoryForCopy(
              data.sessionId
            );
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
        notice(getI18n().t('commands:slashMessages.copy.noContent'));
        return;
      }

      const copied = await copyToClipboard(textToCopy);
      if (!copied) {
        notice(getI18n().t('commands:slashMessages.copy.clipboardFailed'));
        return;
      }

      notice(
        getI18n().t('commands:slashMessages.copy.copied', {
          count: countLines(textToCopy),
        })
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
  /** Loads a session and puts it on screen, for a switch that admitted it. */
  const hydrateSession = useCallback(
    async ({
      sessionId,
      skipDaemonEnsure = false,
      skipScheduledTaskLeaveWarning = false,
      scheduledTaskLeaveActionKey = SESSION_SWITCH_LEAVE_WARNING.actionKey,
      scheduledTaskLeaveRepeatInstruction = SESSION_SWITCH_LEAVE_WARNING.repeatInstruction,
      onShow,
    }: {
      sessionId: string;
      skipDaemonEnsure?: boolean;
      skipScheduledTaskLeaveWarning?: boolean;
      scheduledTaskLeaveActionKey?: string;
      scheduledTaskLeaveRepeatInstruction?: string;
      /** Runs once the session loaded, as it goes on screen. */
      onShow: () => void;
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
      if (!(await requestSessionFolderTrust(sessionId)).trusted) return false;
      // Taken before the screen changes, so a session another process hosts
      // is refused with the current one still on it.
      let hold: SessionHold | undefined;
      try {
        hold = await holdSessionHost(sessionId);
      } catch (error) {
        if (!(error instanceof SessionInUseError)) throw error;
        addEmphemeralSystemMessage(sessionInUseMessage(error.holder), {
          messageType: MessageType.Text,
        });
        return false;
      }
      const cwdBeforeSwitch = getAgentWorkingDirectory();
      let session: Awaited<ReturnType<typeof loadSessionViaController>>;
      try {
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

        // Load session via SessionController (updates React state, changes to session's directory automatically)
        session = await loadSessionViaController({ sessionId });
      } finally {
        // The session service holds the session it made the active one.
        hold?.release();
      }
      onShow();

      loadSession({
        id: session.sessionId,
        messages: session.messages,
        uiRenderCutoffMessageId: session.uiRenderCutoffMessageId,
      });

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

      // The session's folder may be gone, which leaves this TUI where it was.
      announceRestoredWorkingDir(cwdBeforeSwitch);
      return true;
    },
    [
      confirmScheduledTaskLeave,
      ensureDaemonSession,
      loadSession,
      loadSessionViaController,
      addEmphemeralSystemMessage,
      announceRestoredWorkingDir,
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
    !isBashMode &&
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
  const conversationOnScreen = showChatScreen || showDetailedTranscript;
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
  // Set while a Droids view opened from Workstream Control is up: Esc there
  // goes back to it, to the tab it was opened from.
  const droidsViewFromWorkstreamControlRef = useRef<
    { sessionId: string | null; tabSessionId: string } | undefined
  >(undefined);
  const openDroidsView = useCallback(
    (options?: DroidsViewEntryOptions, workstreamControlTab?: string) => {
      droidsViewFromWorkstreamControlRef.current =
        workstreamControlTab === undefined
          ? undefined
          : {
              sessionId: getSessionService().getCurrentSessionId(),
              tabSessionId: workstreamControlTab,
            };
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
  // A prompt replaces the composer and its footer, so its hint also carries
  // the side chat's state, without Ctrl+Y: the side chat cannot open over it.
  // A degraded terminal shows no hints, so the prompt keeps every row.
  const promptHints =
    terminalHeight < DEGRADED_TERMINAL_MIN_ROWS
      ? []
      : [
          canOpenDroidsViewFromPrompt
            ? getI18n().t('common:droidsView.footerHint', {
                key: formatChordLabelForFooter(
                  getKeyboardChords().droidsViewToggle.label
                ),
              })
            : null,
          btwTag ? describeBtwSideChatTag(btwTag) : null,
        ].filter((hint) => hint !== null);
  const promptHintText = promptHints.join(' · ');
  const promptHint =
    promptHints.length > 0 ? (
      <Box marginTop={1}>
        <Text color={COLORS.text.muted}>{promptHintText}</Text>
      </Box>
    ) : null;
  const askUserPromptHintRows = promptHint
    ? 1 +
      getWrappedTextRowCount(
        promptHintText,
        Math.max(1, terminalWidth - PENDING_USER_INPUT_INDENT)
      )
    : 0;

  const handleCloseDroidsView = useCallback(() => {
    closeListScreen('droidsView');
    setTerminalTabScreenTitle(null);
    redrawSession();
  }, [closeListScreen, redrawSession]);

  const openWorkstreamControlHelp = useCallback(
    (ctrlOCyclesFolds: boolean) => {
      paneController.openPane({
        kind: PaneKind.Shortcuts,
        payload: {
          canStashDraft: true,
          ctrlO: ctrlOCyclesFolds ? HelpCtrlO.Folds : HelpCtrlO.Detailed,
          transcriptKeys: true,
          workstreamControl: true,
        },
      });
    },
    [paneController]
  );

  const openDroidsViewHelp = useCallback(() => {
    paneController.openPane({
      kind: PaneKind.Shortcuts,
      payload: {
        interactionMode: droidsView.context?.interactionMode,
        autonomyLevel: droidsView.context?.autonomyLevel,
      },
    });
  }, [droidsView.context, paneController]);

  const restoreDroidConversationDraft = useCallback(
    (sessionId: string) => {
      restoreConversationDraft(
        droidsView.conversationDrafts.current,
        sessionId
      );
    },
    [droidsView.conversationDrafts, restoreConversationDraft]
  );

  const droidScreenSwitches = droidsView.screenSwitches;
  /** Resumes a session as a switch of the screen, admitted like a pick. */
  const resumeSession = useCallback(
    (params: Omit<Parameters<typeof hydrateSession>[0], 'onShow'>) =>
      droidScreenSwitches.resume(
        params.sessionId,
        () => getSessionService().getCurrentSessionId(),
        (sessionId, onShow) => hydrateSession({ ...params, sessionId, onShow })
      ),
    [droidScreenSwitches, hydrateSession]
  );

  /**
   * Loads a session and puts it on screen. `beforeShow` runs once its
   * machine has loaded it; when it resolves false the session stays loaded
   * but off screen, and this resolves false. `onShow` runs once this TUI
   * has loaded it too, as the screen switches.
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
        setRemoteImageScopes((scopes) => {
          const shown = remoteDroidRef.current?.sessionId;
          const shownScope = shown ? scopes.get(shown) : undefined;
          // Showing the session already on screen again keeps what it read.
          if (shown === sessionId && shownScope?.machineId === machineId) {
            return scopes;
          }
          return new Map([
            ...(shown && shownScope ? [[shown, shownScope] as const] : []),
            [sessionId, createRemoteImageScope(sessionId, machineId)],
          ]);
        });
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
        if (!(await requestSessionFolderTrust(sessionId)).trusted) return false;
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

  /** The switch a pick makes to a session; the draft follows the screen. */
  const droidSwitchRequest = useCallback(
    (sessionId: string, onFailed: (error: unknown) => void) => ({
      sessionId,
      getCurrentSessionId: () => getSessionService().getCurrentSessionId(),
      show: showDroidSession,
      saveDraft: (previousId: string) => {
        saveConversationDraft(
          droidsView.conversationDrafts.current,
          previousId
        );
      },
      restoreDraft: restoreDroidConversationDraft,
      onFailed,
    }),
    [
      droidsView.conversationDrafts,
      restoreDroidConversationDraft,
      saveConversationDraft,
      showDroidSession,
    ]
  );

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
      stillWanted?: () => boolean,
      onWon?: () => void
    ): Promise<boolean> =>
      droidScreenSwitches.switchTo({
        ...droidSwitchRequest(sessionId, onFailed),
        prepare,
        stillWanted,
        onWon,
      }),
    [droidScreenSwitches, droidSwitchRequest]
  );

  // A session closed while on screen is shown again the way a pick shows it.
  useEffect(
    () =>
      droidScreenSwitches.reopenWith((sessionId) => {
        const request = droidSwitchRequest(sessionId, (error) => {
          logException(error, 'Failed to put the closed session back');
          addEmphemeralSystemMessage(
            getI18n().t('common:appMessages.errorLoadingSession', {
              error: getCwdErrorMessage(error),
            }),
            { messageType: MessageType.Text }
          );
        });
        return {
          ...request,
          show: async (...args) => {
            const shown = await request.show(...args);
            // Static only appends: the reloaded rows replay over the old ones.
            if (shown) redrawSession();
            return shown;
          },
        };
      }),
    [
      addEmphemeralSystemMessage,
      droidScreenSwitches,
      droidSwitchRequest,
      redrawSession,
    ]
  );

  /**
   * Returns an opener for a droid. The pick that ends the picking closes the
   * Droids view once it is on screen, then calls `onWon`. `onFailed` hears
   * why it didn't open, in place of the view.
   */
  const pickDroid = useCallback(
    (onWon?: (sessionId: string) => void) =>
      (
        sessionId: string,
        prepare?: DroidSwitchPreparation,
        onFailed?: (error: unknown) => void,
        stillWanted?: () => boolean
      ): Promise<boolean> =>
        switchToSession(
          sessionId,
          onFailed ??
            ((error) =>
              droidsView.setFeedback(
                // A session another process hosts is refused by naming that
                // process, as a resume of it is.
                getSessionInUseMessage(error) ??
                  getI18n().t('common:droidsView.openFailed', {
                    error:
                      error instanceof Error ? error.message : String(error),
                  })
              )),
          prepare,
          stillWanted,
          // A newer pick closes the view once it opens, so the composer
          // mounts with the draft of the droid that ends up on screen. After
          // Esc stopped a newer pick, the view stays open.
          () => {
            handleCloseDroidsView();
            onWon?.(sessionId);
          }
        ),
    [droidsView, handleCloseDroidsView, switchToSession]
  );
  const openDroid = useMemo(() => pickDroid(), [pickDroid]);

  /**
   * Closes the Droids view other than by opening a droid. Picks still
   * switching are dropped and a switch already taking the screen finishes
   * first, so no switch hands the screen over to the mounted composer.
   */
  const leaveDroidsView = useCallback(async () => {
    await droidScreenSwitches.abandonPicks();
    handleCloseDroidsView();
  }, [droidScreenSwitches, handleCloseDroidsView]);

  const sayToUser = useCallback(
    (line: string) => addEmphemeralSystemMessage(line, USER_NOTICE),
    [addEmphemeralSystemMessage]
  );

  const handleRemoteMissionOpen = useCallback(
    (remote: RemoteMissionsMachine, mission: RemoteMissionSession) => {
      setMissionsMenuData(null);
      void droidsView.openDroid(
        toListedNowDroid(remote.machineId, mission),
        openDroid,
        { say: sayToUser }
      );
    },
    [droidsView, openDroid, sayToUser]
  );

  // ── Mission roster ──
  const closeMissionRoster = useCallback(() => {
    if (
      paneControllerRef.current.getActivePane()?.kind === PaneKind.MissionRoster
    ) {
      paneControllerRef.current.closePane(PaneCloseReason.Programmatic);
    }
  }, []);

  const missionRoster = useMissionV2Navigation({
    model: rosterModel,
    currentSessionId: effectiveSessionId,
    switchToSession,
    screenSwitches: droidScreenSwitches,
    registerSession: (sessionId, machineId) =>
      getTuiDaemonAdapter().registerMissionSession(sessionId, machineId),
    connectMachine: droidsView.connectMachine,
    templateNames: droidsView.templateNames,
    loadTemplates: droidsView.loadTemplates,
    onOpened: closeMissionRoster,
  });
  const hasMissionRoster = missionRoster.model !== null;
  const prepareMissionRoster = missionRoster.prepare;

  // The tab Workstream Control opens on when it isn't the chat's session's.
  // Every open sets it, so one landing's tab never reaches the next open.
  const [workstreamControlTab, setWorkstreamControlTab] = useState<string>();
  const openWorkstreamControl = useCallback(
    (tabSessionId?: string) => {
      setWorkstreamControlTab(tabSessionId);
      prepareMissionRoster();
      // A row under the composer would otherwise keep Esc, and Mission
      // Control's screen doesn't draw that row.
      setComposerFocus(ComposerFocusTarget.Composer);
      openMissionControl(MissionControlSurface.WorkstreamControl);
    },
    [prepareMissionRoster, openMissionControl]
  );
  // A workstream session picked or resumed in fullscreen opens in Workstream
  // Control on its tab, as the Workstream Control key opens it. It waits for
  // the roster to list the session, which would otherwise open the
  // orchestrator's tab.
  const landingRosterReady = useMemo(
    () =>
      hasMissionV2Identity &&
      isListedInRoster(missionRosterModel, effectiveSessionId),
    [hasMissionV2Identity, missionRosterModel, effectiveSessionId]
  );
  const landInWorkstreamControl = useWorkstreamLanding({
    fullscreen: isFullscreen,
    sessionId: effectiveSessionId,
    rosterReady: landingRosterReady,
    fits:
      computeWorkstreamLayout(terminalWidth, terminalHeight).kind !==
      WorkstreamLayoutKind.TooSmall,
    droidsViewShown: showDroidsView,
    open: (tabSessionId) => {
      if (!showMissionControlRef.current) openWorkstreamControl(tabSessionId);
    },
  });

  // However the roster closes, Esc or a surface taking the pane's place, an
  // open still connecting must not switch the screen afterwards.
  const missionRosterShown =
    paneController.activePane?.kind === PaneKind.MissionRoster;
  const cancelMissionRosterOpen = missionRoster.cancel;
  useEffect(() => {
    if (!missionRosterShown) cancelMissionRosterOpen();
  }, [missionRosterShown, cancelMissionRosterOpen]);

  // The roster belongs to the session on screen. When the session leaves
  // the mission, or missions_v2 turns off, the mission's roster gives way to
  // the roster of the session's Task subagents, which goes once the session
  // has none.
  // Workstream Control, which shows the same roster, closes with it.
  useEffect(() => {
    if (hasMissionRoster) return;
    closeMissionRoster();
    if (showWorkstreamControl) closeMissionControl();
  }, [
    hasMissionRoster,
    closeMissionRoster,
    showWorkstreamControl,
    closeMissionControl,
  ]);

  // The pane can show over the chat; it opens from the composer only, and
  // only while the line under the composer lists someone to open.
  const canShowMissionRosterPane =
    missionRoster.model !== null &&
    showsMissionRosterLine(missionRoster.model) &&
    showChatScreen &&
    !isBlockingSurfaceActive &&
    !isBashMode;
  const canOpenMissionRoster = canShowMissionRosterPane && !composerFocusAway;

  /** Alt+S in the pane: the Droids view takes its place. */
  const handleOpenDroidsViewFromRoster = useCallback(() => {
    paneControllerRef.current.closePane(PaneCloseReason.Programmatic);
    openDroidsView({ expandMission: true });
  }, [openDroidsView]);

  // A tab's side chat is about a workstream session, so it goes with the
  // screen; the main chat's stays.
  useEffect(() => {
    if (!showWorkstreamControl) setWorkstreamBtw(null);
  }, [showWorkstreamControl, setWorkstreamBtw]);
  const workstreamTabs = useHeldWorkstreamTabs(
    showWorkstreamControl,
    workstreamKeptTabsRef,
    effectiveSessionId,
    fullscreenMissionId ?? null
  );

  /** Closes Workstream Control; `onExited` runs once the chat is back. */
  const closeWorkstreamControl = useCallback(
    (onExited?: () => void) => {
      // A pane it hosts acts on its orchestrator, so it closes with it.
      if (paneControllerRef.current.activePane) {
        paneControllerRef.current.closePane();
      }
      closeMissionControl(onExited);
    },
    [closeMissionControl]
  );

  /** ← on an empty composer in Workstream Control, which closes for the view. */
  const handleOpenDroidsViewFromWorkstreamControl = useCallback(() => {
    const tabSessionId = workstreamControlRef.current?.getShownSessionId();
    closeWorkstreamControl(() =>
      openDroidsView({ expandMission: true }, tabSessionId)
    );
  }, [closeWorkstreamControl, openDroidsView]);

  /**
   * Esc in the Droids view; one Workstream Control opened goes back to it, on
   * the tab it left while the same session is on screen.
   */
  const backFromDroidsView = useCallback(async () => {
    const from = droidsViewFromWorkstreamControlRef.current;
    // Leaving the view can await a switch, so the session is read after it.
    await leaveDroidsView();
    const sessionId = getSessionService().getCurrentSessionId();
    if (from && sessionId) {
      landInWorkstreamControl(
        sessionId,
        sessionId === from.sessionId ? from.tabSessionId : undefined
      );
    }
  }, [leaveDroidsView, landInWorkstreamControl]);

  /** A droid picked in the Droids view lands as any workstream pick. */
  const openDroidFromView = useMemo(
    () => pickDroid(landInWorkstreamControl),
    [pickDroid, landInWorkstreamControl]
  );
  // Opening a droid to answer the question its row names, the AskUser call
  // `toolCallId`: that question's form takes keys at once when it shows
  // there, as one opened with /answer does. A non-blocking (async) AskUser
  // set the person put aside with Esc stays put aside until /answer.
  const { answerWith } = queuedAskUser;
  const openDroidToAnswer = useCallback(
    (toolCallId: string) => answerWith(openDroidFromView, toolCallId),
    [answerWith, openDroidFromView]
  );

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
  const composerNavigationHandlers: ComposerNavigationHandlers = {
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

          // 3. Create new session via SessionController. No tool restrictions:
          // this process's session copy does not hold the worker's current ones.
          const { newSessionId, handoff } = await createSpecHandoffSession(
            { ...payload, filePath },
            {}
          );

          // 4. Resume session (handles all session switching, SSM population, cwd changes)
          await resumeSession({
            sessionId: newSessionId,
            skipDaemonEnsure: true,
            skipScheduledTaskLeaveWarning: true,
          });

          // 5. Initialize daemon session (closes old, spawns new droid process)
          await initializeDaemonSession(newSessionId);

          // 6. Show opening line and run agent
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
    ]
  );

  // Register editor suspend/resume callbacks and sync with keypress provider
  useEffect(() => {
    const editorService = getEditorService();

    editorService.registerCallbacks({
      onSuspend: async () => {
        editorHoldsTerminal.current = true;
        // IMPORTANT: Turn off raw mode and pause stdin synchronously BEFORE state updates
        // This prevents vim from swallowing input characters
        setRawMode(false);
        if (!stdin.isPaused()) {
          stdin.pause();
        }
        // The editor leaves the alternate screen on exit, so whichever
        // surface holds it hands it over as Ctrl+Z does and takes it back on
        // resume.
        process.stdout.write(takeScreenExit());
        setIsTUISuspended(true);
        await keypressProvider?.setEnabledAndWait?.(false);
      },
      onResume: async () => {
        editorHoldsTerminal.current = false;
        // Until input takes raw mode back the TTY is cooked, and only Kitty's
        // encoding keeps a Ctrl+C from being a SIGINT that skips the
        // two-press guard.
        restoreSuspendedKeyboard();
        await keypressProvider?.setEnabledAndWait?.(true);
        // Modes only: re-enabling the provider already acquired Ink's raw-mode hold.
        restoreSuspendedTerminalState({});
        restoreAlternateScreen();
        stdin.resume();
        setIsTUISuspended(false);

        // Redraw session after a brief delay to ensure everything is rendered properly
        setTimeout(() => {
          redrawSession();
        }, 50);
      },
    });
  }, [
    keypressProvider,
    stdin,
    redrawSession,
    setRawMode,
    takeScreenExit,
    restoreAlternateScreen,
  ]);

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
        try {
          if (await resumeSession({ sessionId: resumeSessionId })) {
            landInWorkstreamControl(resumeSessionId);
          }
        } catch (error) {
          logException(error, 'Failed to resume session at startup');
          addEmphemeralSystemMessage(
            getI18n().t('common:appMessages.errorLoadingSession', {
              error: getCwdErrorMessage(error),
            }),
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
        if (originalCwd) announceRestoredWorkingDir(originalCwd);
      })();
    }
  }, [
    resumeSessionId,
    resumeSession,
    landInWorkstreamControl,
    originalCwd,
    addEmphemeralSystemMessage,
    announceRestoredWorkingDir,
  ]);

  // Handle bare `droid resume` / `droid --resume`: open the session picker
  // (the same surface as /sessions) so the user chooses what to resume.
  useMountEffect(() => {
    if (showSessionPickerOnStartup) void openSessionPicker();
  });

  // Resolve the startup picker on its open -> closed transition, which
  // covers every close path (select via Enter, Esc dismissal, etc.). A
  // picker that never opens, as when the index can't be read, resolves as
  // it fails.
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
          // The rewound fork lives on the droid's machine.
          await showDroidSession(result.newSessionId);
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
          const [snapshotInfo, cwd] = await Promise.all([
            adapter.getRewindInfo(currentSessionId, option.messageId),
            resolveRewindRoot(getAgentWorkingDirectory()),
          ]);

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
              cwd,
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

  /**
   * `fromWorkstream`: picked in Workstream Control, so a cut in the main
   * chat's session branches rather than rewinding a session the workstream's
   * tasks and agents follow.
   */
  const applySessionTreeSelection = useCallback(
    async (selection: SessionTreeSelection, fromWorkstream: boolean) => {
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
            getI18n().t('common:appMessages.errorLoadingSession', {
              error: getCwdErrorMessage(error),
            }),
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
        !fromWorkstream &&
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
  // A pick from Workstream Control opens in the main chat, so it closes first.
  const handleSessionTreeSelect = useCallback(
    async (selection: SessionTreeSelection) => {
      if (showWorkstreamControl) {
        closeWorkstreamControl(() => {
          void applySessionTreeSelection(selection, true);
        });
        return;
      }
      await applySessionTreeSelection(selection, false);
    },
    [showWorkstreamControl, closeWorkstreamControl, applySessionTreeSelection]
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

        // The details never open over Workstream Control, whose card answers
        // the confirmation, so the key must not clear the terminal for them.
        if (
          pendingConfirmation &&
          pendingApprovalDetailsKey &&
          !workstreamControlShown
        ) {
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
        if (transcriptViewLevelRef.current) {
          recordTranscriptViewAction(
            TranscriptViewAction.Close,
            TranscriptViewTrigger.Esc,
            transcriptViewLevelRef.current,
            getSettingsService().getToolOutputDisplay()
          );
        }
        setShowDetailedTranscript(false);
        setDetailedTranscript(NO_DETAILED_TRANSCRIPT);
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
      if (showMissionControl) {
        if (showWorkstreamControl) {
          return workstreamControlRef.current?.handleEsc() ?? true;
        }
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
      if (pendingConfirmation || pendingAskUser || tokenLimitChoice) {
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
    showMissionControl,
    showWorkstreamControl,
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
    workstreamControlShown,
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
      const viewLevel = showDetailedTranscript
        ? transcriptViewLevelRef.current
        : undefined;
      // The view is frozen; Tab redraws the same rows at the other level.
      if (viewLevel && matchKeyboardChord(event, 'tab')) {
        const level = getOtherTranscriptViewLevel(viewLevel);
        clearInkTerminalForSurfaceHandoff();
        setDetailedTranscript((current) => ({ ...current, level }));
        setTranscriptStaticKey((prev) => prev + 1);
        recordTranscriptViewAction(
          TranscriptViewAction.SwitchLevel,
          TranscriptViewTrigger.Tab,
          level,
          getSettingsService().getToolOutputDisplay()
        );
        return;
      }
      const isTranscriptKey = matchKeyboardChord(event, 'ctrl-o');
      const isPlanKey = matchKeyboardChord(event, 'plan-screen');
      if (!isTranscriptKey && !isPlanKey) {
        return;
      }
      // The fullscreen chat opens and folds its tool calls on Ctrl+O; its
      // AskUser form opens the reader itself, which Ctrl+O closes here.
      if (isTranscriptKey && isFullscreen && !showDetailedTranscript) {
        return;
      }

      // Alt/Option+P toggles the plan screen closed from wherever it was opened.
      if (isPlanKey && showRenderablePlanDetails) {
        redrawSession();
        closePlanDetails();
        return true;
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

      // Claim the plan chord only when it opens the plan, so macOS Option+P
      // still types π into the composer when there is no plan to show.
      if (isPlanKey) {
        if (!sessionTodos) {
          return;
        }
        clearInkTerminalForSurfaceHandoff();
        openPlanDetails();
        return true;
      }

      const togglingToDetailed = !showDetailedTranscript;
      // A form can show over a session with no messages; its entry is the view.
      if (
        togglingToDetailed &&
        sessionMessages.length === 0 &&
        !askedQuestion
      ) {
        return;
      }
      const chatMode = getSettingsService().getToolOutputDisplay();
      if (togglingToDetailed) {
        clearInkTerminalForSurfaceHandoff();
        const historyWindow =
          transcriptHistory?.window &&
          readsTranscriptViewFromHistory(transcriptHistory.window)
            ? transcriptHistory.window
            : undefined;
        const hasEarlierHistory = historyWindow
          ? hasOlderTranscriptHistoryPages(historyWindow)
          : liveChatHasEarlierHistory(effectiveSessionId);
        // The form's question is the entry after these rows, so its call's
        // own row stays out.
        const snapshot = snapshotTranscriptView(
          (historyWindow
            ? getTranscriptHistoryUiMessages(historyWindow)
            : uiMessagesRef.current
          ).filter((item) => !isToolExecution(item) || item.id !== askedCallId),
          contentWidthRef.current,
          chatMode,
          hasEarlierHistory
        );
        setDetailedTranscript({
          ...snapshot,
          imageScope: remoteImageScope,
          askedQuestion,
        });
        resetTranscriptHistory();
        if (snapshot.level) {
          recordTranscriptViewAction(
            TranscriptViewAction.Open,
            TranscriptViewTrigger.CtrlO,
            snapshot.level,
            chatMode
          );
        }
      } else {
        redrawSession();
        if (transcriptViewLevelRef.current) {
          recordTranscriptViewAction(
            TranscriptViewAction.Close,
            TranscriptViewTrigger.CtrlO,
            transcriptViewLevelRef.current,
            chatMode
          );
        }
        setDetailedTranscript(NO_DETAILED_TRANSCRIPT);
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
    isFullscreen,
    clearInkTerminalForSurfaceHandoff,
    resetTranscriptHistory,
    transcriptHistory,
    remoteImageScope,
    effectiveSessionId,
    askedQuestion,
    askedCallId,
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
      if (isFullscreen) {
        // Outside the history, the fullscreen chat scrolls its own transcript
        // and opens the history from its oldest row.
        if (!transcriptHistory || fullscreenTranscriptKeysTaken) return;
        if (matchKeyboardChord(event, 'transcript-jump-newest')) {
          exitTranscriptHistoryToLiveChat();
          return true;
        }
        // The composer would recall the previous prompt with it.
        if (matchKeyboardChord(event, 'transcript-jump-oldest')) return true;
      }
      const keyStep = getTranscriptHistoryKeyStep(event);
      if (!keyStep) return;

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
    fullscreenTranscriptKeysTaken,
    pageTranscriptHistory,
    exitTranscriptHistoryToLiveChat,
    isFullscreen,
  ]);

  // Exit transcript history automatically when the Ctrl+O detailed view,
  // the Alt/Option+P plan screen, or Mission Control open, or the display
  // switches, so the chat view is not left in an inconsistent state when the
  // user returns.
  useEffect(() => {
    if (!transcriptHistory) return;
    if (
      showDetailedTranscript ||
      showApprovalDetails ||
      showRenderablePlanDetails ||
      showMissionControl ||
      transcriptHistoryFullscreenRef.current !== isFullscreen
    ) {
      resetTranscriptHistory();
    }
  }, [
    transcriptHistory,
    showDetailedTranscript,
    showApprovalDetails,
    showRenderablePlanDetails,
    showMissionControl,
    isFullscreen,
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

  // Global Ctrl+T handler - toggle Mission Control in orchestrator sessions,
  // and Workstream Control (Ctrl+Q on Windows) in Missions 2.0 sessions
  useEffect(() => {
    if (!keypressProvider) return;

    const handler = (event: KeyEvent) => {
      const workstreamKey = hasMissionV2Identity
        ? resolveWorkstreamControlKey(event, isWindowsLike())
        : WorkstreamControlKeyAction.None;
      if (
        workstreamKey === WorkstreamControlKeyAction.None &&
        !matchKeyboardChord(event, 'ctrl-t')
      ) {
        return;
      }

      if (pendingMissionControlExit) {
        return;
      }

      // If Mission Control is already open, close it directly (from any subview)
      if (showMissionControl) {
        // Workstream Control has no mode to toggle and closes on its own chord.
        if (workstreamKey === WorkstreamControlKeyAction.ModeToggle) return;
        closeMissionControl();
        return;
      }

      // Workstream Control's card answers the session's own prompt in place
      // of the main chat's.
      const opensWorkstreamControl =
        hasMissionV2Identity &&
        workstreamKey !== WorkstreamControlKeyAction.ModeToggle;
      // Block the Mission Control shortcut when other overlays are active (not
      // Mission Control). As surface-opening chords, Ctrl+T and Ctrl+Q yield to
      // command panes (PaneHost closes them) and block only on reserved panes
      // (§3.1).
      const hasBlockingOverlay =
        showDetailedTranscript ||
        queuedReviewModeActive ||
        showApprovalDetails ||
        showRenderablePlanDetails ||
        activePaneIsReserved ||
        showListScreen ||
        showSpecModeConfigurator ||
        showCompactConfirm ||
        !!fileRestoreData ||
        (!opensWorkstreamControl &&
          (!!pendingConfirmation || !!pendingAskUser));

      if (hasBlockingOverlay) {
        return;
      }

      // Any Missions 2.0 session, the lead or an agent it started, opens
      // Workstream Control on the same alternate screen Mission Control uses.
      if (hasMissionV2Identity) {
        if (workstreamKey === WorkstreamControlKeyAction.ModeToggle) {
          if (isChatInputFocused && !isMissionMode) handleModeToggle();
          return;
        }
        openWorkstreamControl();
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
    hasMissionV2Identity,
    openWorkstreamControl,
  ]);

  // Ctrl+Y opens or closes the /btw side chat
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
        showInlineModelPicker ||
        showSpecModeConfigurator ||
        showCompactConfirm ||
        !!fileRestoreData ||
        !!pendingConfirmation ||
        !!pendingAskUser ||
        !!tokenLimitChoice;

      if (hasBlockingOverlay) return;

      // A Workstream Control tab's side chat is about the tab on screen now,
      // not the one it was last opened from, which may have closed since.
      const shownSessionId = showWorkstreamControl
        ? workstreamControlRef.current?.getShownSessionId()
        : undefined;
      setWorkstreamBtw(
        shownSessionId === undefined || shownSessionId === effectiveSessionId
          ? null
          : getBtwManager(shownSessionId)
      );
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
    showInlineModelPicker,
    showSpecModeConfigurator,
    showCompactConfirm,
    fileRestoreData,
    pendingConfirmation,
    pendingAskUser,
    tokenLimitChoice,
    showWorkstreamControl,
    effectiveSessionId,
    setWorkstreamBtw,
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
    async (sessionId: string): Promise<boolean> => {
      try {
        const didResume = await resumeSession({ sessionId });
        if (!didResume) {
          return false;
        }
      } catch (error) {
        logException(error, 'Failed to load session from session selector');
        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.errorLoadingSession', {
            error: getCwdErrorMessage(error),
          }),
          {
            messageType: MessageType.Text,
          }
        );
        setSessionSelectorData(null);
        return false;
      }
      setSessionSelectorData(null);
      return true;
    },
    [resumeSession, addEmphemeralSystemMessage]
  );

  const handleAutomationSessionSelect = useCallback(
    async (sessionId: string): Promise<boolean> => {
      // A remote machine's run opens there as a droid; the one on screen
      // keeps running.
      if (automationsMachine) {
        const opened = await droidsView.openDroid(
          toListedNowDroid(automationsMachine.id, { sessionId }),
          openDroid,
          { say: sayToUser }
        );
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
    [automationsMachine, droidsView, openDroid, resumeSession, sayToUser]
  );

  // Whether the ACTIVE session is archived: drives the muted "Archived" label
  // in the footer status row. Hydrated from the session settings on session
  // switch, then set from the daemon's archive notifications below.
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
    async (options?: { pinnedSync?: Promise<unknown> }) => {
      const generation = ++sessionSelectorRefreshGenerationRef.current;
      const sessionService = getSessionService();
      // Only the initial open syncs pins (rename/archive/restore don't change
      // them); its listing waits on that bounded sync to read fresh pins.
      await options?.pinnedSync;
      const sessions = await sessionService.getSessionsForSelector(
        getAgentWorkingDirectory()
      );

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
    async (sessionIds: readonly string[]) => {
      // Optimistic: drop the rows from the open picker before touching disk or
      // network, so the confirm settles instantly. The catch-up refresh below
      // reconciles; on failure the rows are restored from the index. Bumping
      // the generation first invalidates any in-flight refresh that
      // snapshotted the pre-archive list, which would otherwise resurrect them.
      sessionSelectorRefreshGenerationRef.current += 1;
      setSessionSelectorData((current) =>
        current === null
          ? current
          : current.filter((session) => !sessionIds.includes(session.id))
      );
      try {
        const adapter = getTuiDaemonAdapter();
        await settleBranch(
          sessionIds.map((sessionId) =>
            adapter.archiveSession(sessionId, { force: true })
          )
        );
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
    async (sessionIds: readonly string[]) => {
      // Optimistic mirror of handleSessionArchive: clearing archivedAt drops
      // the rows from the Archived tab immediately, and the generation bump
      // invalidates any in-flight refresh holding the pre-restore list.
      sessionSelectorRefreshGenerationRef.current += 1;
      setSessionSelectorData((current) =>
        current === null
          ? current
          : current.map((session) =>
              sessionIds.includes(session.id)
                ? { ...session, archivedAt: undefined }
                : session
            )
      );
      try {
        const adapter = getTuiDaemonAdapter();
        await settleBranch(
          sessionIds.map((sessionId) => adapter.unarchiveSession(sessionId))
        );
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
  // Archiving is a pure label — the session stays usable, and its next
  // message restores it before it is sent (see runAgent in useDaemonAgent).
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

    const open = new AbortController();
    sessionPickerOpenRef.current = open.signal;

    const refresh = async (options?: { pinnedSync?: Promise<unknown> }) => {
      try {
        await refreshSessionSelectorData(options);
      } catch (error) {
        if (!open.signal.aborted) {
          logWarn('[App] Failed to refresh session selector', {
            cause: error,
          });
        }
      }
    };

    const pinnedSync = getSessionService().syncPinnedSessions();
    void refresh({ pinnedSync });
    listSessionsElsewhere(open.signal, pinnedSync, (sessions) => {
      if (!open.signal.aborted) setSessionsElsewhere(sessions);
    }).catch((error: unknown) => {
      if (open.signal.aborted) return;
      logWarn('[App] Failed to list sessions on other machines', {
        cause: error,
      });
      setSessionsElsewhere('unavailable');
    });

    // Registered after the mount-time archive listener, which notes the change
    // in the discovery index this refresh reads.
    const unsubscribe = getTuiDaemonAdapter().onControllerEvent(
      DroidEvent.SessionArchiveStateChanged,
      () => {
        void refresh();
      }
    );

    return () => {
      open.abort();
      sessionPickerOpenRef.current = null;
      unsubscribe();
      // The next open looks again and has picked nothing yet.
      setSessionsElsewhere('loading');
      setSessionPickLine(undefined);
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
      await switchToSession(sessionId, reportMissionOpenFailure);
      setMissionsMenuData(null);
    },
    [switchToSession, reportMissionOpenFailure]
  );

  /**
   * Puts a Missions 2.0 session on another computer on screen once that
   * computer is reachable, or says why it isn't. `onSettled` hears whether
   * it opened once the switch settles. Once `stillWanted` returns false the
   * screen stays as it is.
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
      // A later pick of the same session, or a failed switch putting it back
      // on screen, still needs the registration.
      if (
        !opened &&
        registered &&
        !droidScreenSwitches.isShownOrPending(sessionId)
      ) {
        adapter.forgetMissionSessions([sessionId]);
      }
    },
    [
      connectMissionMachine,
      droidScreenSwitches,
      reportMissionOpenFailure,
      switchToSession,
    ]
  );

  // A session resumed at launch on another machine was opened there before
  // this mount, so it goes on screen without a fresh session first. Should
  // it fail to show, the fresh session opens and says why, and the session
  // stays loaded and routed to its machine, where other clients may use it.
  const hasShownRemoteResume = useRef(false);
  useEffect(() => {
    if (!resume || resume.kind === 'local' || hasShownRemoteResume.current)
      return;
    if (!showChatScreen || isBlockingSurfaceActive) return;
    hasShownRemoteResume.current = true;
    // Nothing was on screen before it, so no redraw.
    void switchToSession(resume.row.id, reportMissionOpenFailure).then(
      (opened) => {
        if (opened) landInWorkstreamControl(resume.row.id);
        resolveStartupSession();
      }
    );
  }, [
    isBlockingSurfaceActive,
    landInWorkstreamControl,
    reportMissionOpenFailure,
    resolveStartupSession,
    resume,
    showChatScreen,
    switchToSession,
  ]);

  /**
   * The archive-state change in flight per mission, with the ones waiting on
   * it: a mission has one archive state, so archiving and restoring it must
   * not interleave.
   */
  const missionArchiveStateOps = useRef(new Map<string, Promise<unknown>>());

  /**
   * Runs `change` once the mission's earlier archive-state change settled,
   * whether or not it failed.
   */
  const runMissionArchiveStateChange = useCallback(
    <Result,>(
      sessionId: string,
      change: () => Promise<Result>
    ): Promise<Result> => {
      const ops = missionArchiveStateOps.current;
      const next = (ops.get(sessionId) ?? Promise.resolve()).then(
        change,
        change
      );
      ops.set(sessionId, next);
      void next
        .then(
          () => undefined,
          () => undefined
        )
        .then(() => {
          if (ops.get(sessionId) === next) ops.delete(sessionId);
        });
      return next;
    },
    []
  );

  /**
   * The mission's row as the picker has it now, or `fallback`: a change ran
   * after the pick that named the mission, so that row may be stale.
   */
  const currentMissionRow = useCallback(
    (fallback: MissionV2SessionMetadata): MissionV2SessionMetadata =>
      missionsMenuDataRef.current?.missionsV2.find(
        ({ sessionId }) => sessionId === fallback.sessionId
      ) ?? fallback,
    []
  );

  /**
   * Restores an archived mission's lead through its machine's daemon, the
   * mirror of {@link handleMissionV2Archive}. A lead whose computer was
   * deleted has no daemon to restore it: its history stays readable in the
   * app, which the message points at. `isNewest` is false once the pick that
   * asked for the restore was cancelled or superseded, which stops it before
   * it changes anything. Resolves to whether the lead is live.
   */
  const handleMissionV2Restore = useCallback(
    async (
      mission: MissionV2SessionMetadata,
      isNewest: () => boolean = () => true
    ): Promise<boolean> => {
      const requestId = missionsMenuData?.requestId;
      const showRow = (row: MissionV2SessionMetadata) =>
        setMissionsMenuData((current) =>
          withMissionV2Listed(current, requestId, row)
        );
      // Read at its turn: an earlier archive or restore moved this row.
      return await runMissionArchiveStateChange(mission.sessionId, async () => {
        const row = await locateListedSession(currentMissionRow(mission));
        const { sessionId, machineId } = row;
        try {
          // Read again: the list cached the answer when it was shown, and
          // the computer may have been deleted since.
          if (
            machineId &&
            !(await missionComputerPresence.check(machineId, {
              fresh: true,
            }))
          ) {
            if (isNewest()) {
              addEmphemeralSystemMessage(
                getI18n().t('commands:slashMessages.missionComputerDeleted', {
                  url: `${getEnv().appBaseUrl}/sessions/${sessionId}`,
                }),
                { messageType: MessageType.Text }
              );
            }
            return false;
          }
          if (
            machineId &&
            !(await connectMissionMachine(machineId, isNewest))
          ) {
            return false;
          }
          if (!isNewest()) return false;
          showRow({ ...row, archivedAt: undefined });
          await unarchiveDroid({
            sessionId,
            machineId: machineId ?? LOCAL_MACHINE_ID,
          });
          return true;
        } catch (error) {
          logException(error, 'Failed to restore Mission V2 session');
          showRow(row);
          if (isNewest()) {
            addEmphemeralSystemMessage(
              getI18n().t('commands:slashMessages.errorRestoringSession'),
              { messageType: MessageType.Text }
            );
          }
          return false;
        }
      });
    },
    [
      addEmphemeralSystemMessage,
      connectMissionMachine,
      currentMissionRow,
      missionsMenuData,
      runMissionArchiveStateChange,
    ]
  );

  /**
   * Archives a mission's lead as /archive does; its agents are left as they
   * are. The row moves to the Archived view at once and comes back if
   * archiving fails. Runs in turn with the mission's restores, so the two
   * neither interleave nor hand each other a stale row.
   */
  const handleMissionV2Archive = useCallback(
    async (mission: MissionV2SessionMetadata) => {
      const requestId = missionsMenuData?.requestId;
      const showRow = (row: MissionV2SessionMetadata) =>
        setMissionsMenuData((current) =>
          withMissionV2Listed(current, requestId, row)
        );
      showRow({ ...mission, archivedAt: new Date() });
      await runMissionArchiveStateChange(mission.sessionId, async () => {
        const row = await locateListedSession(currentMissionRow(mission));
        const { sessionId, machineId } = row;
        try {
          if (machineId && !(await connectMissionMachine(machineId))) {
            showRow(row);
            return;
          }
          await archiveDroid(
            { sessionId, machineId: machineId ?? LOCAL_MACHINE_ID },
            { running: row.orchestratorWorking, showSession: openDroid }
          );
        } catch (error) {
          logException(error, 'Failed to archive Mission V2 session');
          showRow(row);
          addEmphemeralSystemMessage(
            getI18n().t('commands:slashMessages.errorArchivingSession'),
            { messageType: MessageType.Text }
          );
        }
      });
    },
    [
      addEmphemeralSystemMessage,
      connectMissionMachine,
      currentMissionRow,
      missionsMenuData,
      openDroid,
      runMissionArchiveStateChange,
    ]
  );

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
      if (picked.machineId) {
        setMissionV2Opening({
          sessionId: picked.sessionId,
          machineId: picked.machineId,
        });
      }
      const mission = await locateListedSession(picked);
      if (!isNewestPick()) return;
      // The daemon refuses to load an archived lead, so opening one restores
      // it first, as /sessions does. Placing it first is what names the daemon
      // to restore it through.
      if (
        mission.archivedAt &&
        !(await handleMissionV2Restore(mission, isNewestPick))
      ) {
        closePickerIfNewest();
        return;
      }
      if (!isNewestPick()) return;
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
            // opens; no later pick is left to close the picker then. Only
            // then does it land, so a newer pick still connecting keeps the
            // picker and its Esc.
            if (opened && !droidScreenSwitches.isNewestPickPending()) {
              landInWorkstreamControl(mission.sessionId);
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
          show: async (sessionId, beforeShow, onShow) => {
            if (!(await beforeShow())) return false;
            let resumed: boolean;
            try {
              resumed = await hydrateSession({
                sessionId,
                onShow,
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
        if (didResume) {
          closePickerIfNewest();
          // A newer pick still connecting keeps the picker and its Esc.
          if (isNewestPick()) landInWorkstreamControl(mission.sessionId);
        }
      } finally {
        setIsMissionResumeInProgress(false);
      }
    },
    [
      isMissionResumeInProgress,
      landInWorkstreamControl,
      hydrateSession,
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
        startCause: { source: 'startup' },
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
      const applied = await updateSettings({
        interactionMode: DroidInteractionMode.Mission,
        modelId: result.modelId,
        reasoningEffort: result.reasoningEffort,
        tags: result.tags,
      });
      if (!applied) return;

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

      const applied = await updateSettings({
        interactionMode: DroidInteractionMode.Auto,
        tags: sessionService.getCurrentSessionTags() ?? [],
      });
      if (!applied) return;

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
      const listed = missionsMenuData?.missionsV2.find(
        (mission) => mission.sessionId === sessionId
      );
      try {
        const machineId =
          listed && (await locateListedSession(listed)).machineId;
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
    sessionFusion,
    leaveFusion,
  ]);

  // Get available models for cycling
  const availableModels = useAvailableModels();
  const modelFavoritesKey = getSettingsService().getModelFavorites().join('\0');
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
    const currentAutonomyLevel =
      pendingAutonomyLevelRef.current ?? autonomyLevel;
    if (currentAutonomyLevel === null) {
      return;
    }
    const maxLevel = getSettingsService().getMaxAutonomyLevel();
    const nextLevel = getNextAutonomyLevelInCycle(
      currentAutonomyLevel,
      maxLevel
    );
    pendingAutonomyLevelRef.current = nextLevel;
    void (async () => {
      if (await updateSettings({ autonomyLevel: nextLevel })) return;
      // A refused step never reaches the store, so the rendered level never
      // catches up to clear it, and the next press would step from a level
      // that was never applied.
      if (pendingAutonomyLevelRef.current === nextLevel) {
        pendingAutonomyLevelRef.current = null;
      }
    })();
  }, [updateSettings, autonomyLevel, isMissionV2]);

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
      options?: ChatSubmitOptions,
      /**
       * The submission became a prompt: sent to the session, or held in a
       * queue on this client until it can be sent
       */
      onPromptTaken?: () => void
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
      fullscreenChatRef.current?.followNewest();

      if (allModelsBlocked) {
        addEmphemeralSystemMessage(getI18n().t(allModelsBlockedMessageKey), {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        });
        return false;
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

      const decideDispatch = (
        isCompacting = getDroidWorkingState() ===
          DroidWorkingState.CompactingConversation
      ) =>
        decideSlashBusyDispatch({
          command: matchedSlashCommand,
          hasArgs: slashCommandHasArgs,
          isAgentRunning: agentRunning || isCompacting,
          isCompacting,
        });
      const reportAlreadyCompressing = () =>
        addEmphemeralSystemMessage(
          getI18n().t('common:compaction.alreadyRunning'),
          USER_NOTICE
        );

      // This client's own compression may not have reached the working state yet.
      if (manualCompactionQueueSessionIdRef.current !== null) {
        if (
          !blocksRunningSessionQueue ||
          matchedSlashCommand?.name === SlashCommandName.Btw ||
          matchedSlashCommand?.name === SlashCommandName.Side
        ) {
          queueManualCompactionMessage(submittedText, images, options?.files);
          if (!blocksRunningSessionQueue) onPromptTaken?.();
          return;
        }
        if (decideDispatch(true) === SlashBusyDispatch.AlreadyCompressing) {
          reportAlreadyCompressing();
          return;
        }
        addEmphemeralSystemMessage(
          getI18n().t('commands:slashMessages.compact.commandUnavailable'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return false;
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
        onPromptTaken?.();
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
        onPromptTaken?.();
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
        const dispatch = decideDispatch();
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
            confirmInterrupt.request(perform, {
              prompt,
              onDecline,
              // Another client may have started a compression while the
              // dialog was open; stopping now would cancel it.
              canInterrupt: () => {
                const stillAllowed =
                  decideDispatch() !== SlashBusyDispatch.AlreadyCompressing;
                if (!stillAllowed) reportAlreadyCompressing();
                return stillAllowed;
              },
            });
            return;
          }
          case SlashBusyDispatch.AlreadyCompressing:
            reportAlreadyCompressing();
            return;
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
      const outcome = await processAndRun(submittedText, images, options, {
        onPromptTaken,
      });
      if (shouldArmAutoDrain) {
        localPausedAutoDrainArmedRef.current =
          outcome === MessageSubmissionOutcome.Accepted;
      }
    },
    [
      processAndRun,
      isAgentRunning,
      getDroidWorkingState,
      allModelsBlocked,
      allModelsBlockedMessageKey,
      addEmphemeralSystemMessage,
      emitIdleOnlyCommandReceipt,
      hasLocalDeferredQueuedMessages,
      shouldBlockForLocalPausedAfterEscQueuedMessages,
      queueLocalDeferredMessage,
      queueLocalPausedMessage,
      hasLocalPausedAfterEscQueuedMessages,
      queueManualCompactionMessage,
      exitTranscriptHistoryToLiveChat,
      confirmInterrupt,
      setChatInputValue,
    ]
  );

  /**
   * The main composer's submit. Once the session has taken a prompt, the
   * draft parked last comes back; a command that sends no prompt leaves it
   * parked.
   */
  const handleComposerSubmit = useCallback(
    (text: string, images?: ImageAttachment[], options?: ChatSubmitOptions) =>
      handleSubmit(text, images, options, promptStash.startSend()),
    [handleSubmit, promptStash]
  );

  /**
   * Runs a slash command a full-screen view hands to the conversation, after
   * `closeView` closes it.
   */
  const runCommandInConversation = async (
    text: string,
    images: ImageAttachment[] | undefined,
    options: ChatSubmitOptions | undefined,
    closeView?: () => void
  ): Promise<void> => {
    // The command runs in the conversation, which no pick may switch away
    // from afterwards.
    await droidScreenSwitches.abandonPicks();
    await runWithChatDraftSetAside({
      getCurrentSessionId: () => getSessionService().getCurrentSessionId(),
      conversationDrafts: droidsViewRef.current.conversationDrafts.current,
      run: async () => {
        closeView?.();
        await handleSubmit(text, images, options);
      },
    });
  };

  /**
   * A slash command Workstream Control's composer leaves to the conversation:
   * it runs there once Workstream Control has closed.
   */
  const runWorkstreamControlCommand = (
    text: string,
    images?: ImageAttachment[],
    options?: ChatSubmitOptions
  ): Promise<boolean> => {
    // The composer that could take the draft back is gone by then.
    const { draft: _draft, ...submitOptions } = options ?? {};
    // Settles once the command has run, since the composer deletes the
    // images it attached when its submit settles.
    return new Promise((resolve) => {
      const run = () => {
        runCommandInConversation(text, images, submitOptions).then(
          () => resolve(true),
          (error: unknown) => {
            logException(
              error,
              '[WorkstreamControl] Command handed to the chat failed'
            );
            resolve(false);
          }
        );
      };
      // Closed while the command list loaded, nothing would call back.
      if (showMissionControlRef.current) closeMissionControl(run);
      else run();
    });
  };

  /** The side chat about a tab's session: null for the main chat's own. */
  const getWorkstreamSideChat = (sessionId: string): BtwManager | null =>
    sessionId === effectiveSessionId ? null : getBtwManager(sessionId);

  /**
   * Runs a command acting on a session, typed in a Workstream Control tab's
   * composer, against that tab's session: the chat's command context, with
   * its notices, settings, prompts and confirmations aimed at the tab.
   */
  const runWorkstreamSessionCommand = async (
    text: string,
    target: WorkstreamCommandTarget
  ): Promise<boolean> => {
    const trimmedText = text.trim();
    const commandText = trimmedText.slice(1);
    const { session, remote, notice } = target;
    const { sessionId } = session;
    const adapter = getTuiDaemonAdapter();
    // This computer's other settings would change the session the chat shows.
    const offScreen = sessionId !== effectiveSessionId;
    const run = async (busyInterruptConfirmed?: boolean): Promise<boolean> => {
      const result = await commandRegistry.execute(commandText, {
        ...buildCommandContext({ busyInterruptConfirmed }),
        session,
        addEphemeralSystemMessage: notice,
        receipt: notice,
        // The composer checked for drafts before the command looked the
        // session up; one typed meanwhile would close with Workstream Control.
        resumeSession: (picked) => {
          if (target.hasUnsentDraft()) {
            notice(
              getI18n().t('common:workstreamControl.leaveDropsDrafts', {
                command: trimmedText.split(/\s+/)[0],
              })
            );
            return;
          }
          selectSessionRef.current(picked);
        },
        remoteDroid: getCommandRemoteDroid(
          remote && {
            sessionId,
            machineId: remote.machineId,
            machine: remote.machine,
            computerName: remote.computerName,
            templateName: remote.templateName,
            cwd: remote.cwd,
          },
          refreshRemoteSkills
        ),
        showSettingsSelector: (settings) => {
          setSettingsScope(
            offScreen ? SettingsScope.DisplayRows : SettingsScope.All
          );
          setSettingsSelectorData(settings);
        },
        showRemoteSettings: (settingsTarget) =>
          setRemoteSettingsTarget({
            ...settingsTarget,
            connect: remote?.connect,
            localSettingsScope: offScreen
              ? SettingsScope.MachineWide
              : SettingsScope.All,
          }),
        currentModelId:
          getCommandSessionStore({ session })?.getModelId() ?? undefined,
        updateSettings: async (settings) => {
          try {
            await adapter.updateSessionSettings({ sessionId, ...settings });
            return true;
          } catch (error) {
            // A daemon rejection says why, such as the organization's policy.
            const reason =
              error instanceof JsonRpcRequestError
                ? error.error.message.trim()
                : '';
            notice(reason || getI18n().t('common:missionSettings.saveFailed'));
            return false;
          }
        },
        showReviewFlow: () => {
          void reviewManager.open((_openingLine, fullMessage) => {
            void target.submit(fullMessage);
          }, target.review);
        },
        showArchiveConfirmation: target.archive,
        showCompactConfirmation: getLeadCompactConfirmation(
          target,
          (instructions) =>
            paneController.openPane({
              kind: PaneKind.Compress,
              payload: {
                instructions,
                mode: 'compress',
                currentSessionId: sessionId,
              } satisfies CompressPanePayload,
            })
        ),
        showMcpManager: () => paneController.openPane({ kind: PaneKind.Mcp }),
        // The loop manager lists the main chat's session's loops.
        showLoopModal: () =>
          notice(
            getI18n().t('common:workstreamControl.loopManagerUnavailable')
          ),
        openQueuedAskUser: target.answer,
        // The tab may show a session this client never loaded, so the
        // selector opens once its history is read.
        showCopySelector: async () =>
          handleOpenCopySelectorRef.current({
            sessionId,
            notice,
            history: await loadConversationHistoryForCopy(sessionId),
          }),
        showCreateSkillFlow: (description) => {
          createSkillTargetRef.current = { sessionId, remote: Boolean(remote) };
          paneController.openPane({
            kind: PaneKind.CreateSkill,
            payload: { draft: description } satisfies CreateSkillPanePayload,
          });
        },
        openSideChat: () => {
          setWorkstreamBtw(getWorkstreamSideChat(sessionId));
          paneController.openPane({ kind: PaneKind.Btw });
        },
        submitBtwQuestion: (question) => {
          (getWorkstreamSideChat(sessionId) ?? btwManagerRef.current)?.submit(
            question
          );
        },
        submitBugReport: (userComment, tuiLogs) =>
          adapter.submitBugReport(sessionId, userComment, tuiLogs),
        forkSession: async () =>
          (await adapter.forkSession(sessionId)).newSessionId,
      });
      if (!result.handled) {
        return await target.submit(escapeUserMessageSystemTags(trimmedText));
      }
      if (typeof result.insertText === 'string') {
        target.setInput(result.insertText);
        return true;
      }
      if (result.messageText) return await target.submit(result.messageText);
      if (result.shouldRunAgent) {
        return await target.submit(escapeUserMessageSystemTags(trimmedText));
      }
      return true;
    };
    return await runLeadSessionCommand(text, target, confirmInterrupt, run);
  };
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
      await runCommandInConversation(
        trimmedText,
        images,
        options,
        handleCloseDroidsView
      );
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
      currentModelId: view.context
        ? getNewDroidModel(view.context).model || undefined
        : undefined,
      // The composer's settings are local, so nothing can refuse them.
      updateSettings: async (settings) => {
        view.updateContext(
          view.context
            ? toNewDroidModelSettings(view.context, settings)
            : settings
        );
        return true;
      },
      showReviewFlow: () => {
        void reviewManager.open(
          (_openingLine, fullMessage) => {
            void droidsViewRef.current.submit(fullMessage);
          },
          undefined,
          { skipRootReviewMd: true }
        );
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
      // Compacts when switching providers, and is awaited through the
      // daemon's answer so the switch is durable before the /model pane
      // closes.
      if (!(await switchModelWithNotice(model, effort))) return;

      // In orchestrator sessions, warn when switching away from GPT-5.2 + High
      if (
        isMissionOrchestratorSession(sessionService.getCurrentSessionTags())
      ) {
        // Determine the effective reasoning effort
        // If effort was explicitly passed, use it; otherwise get from model config
        const effectiveEffort =
          effort ?? getTuiModelConfig(model).defaultReasoningEffort;
        const isRecommendedConfig =
          isMissionOrchestratorRecommendedModel(
            model,
            getSettingsService().getCustomModels()
          ) &&
          MISSION_ORCHESTRATOR_MIN_REASONING_EFFORTS.includes(effectiveEffort);

        if (!isRecommendedConfig) {
          addEmphemeralSystemMessage(MISSION_ORCHESTRATOR_MODEL_WARNING, {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          });
        }
      }
    },
    [switchModelWithNotice, addEmphemeralSystemMessage]
  );

  const applyFusion = useCallback(
    async (
      reasoningEffort: ReasoningEffort = FUSION_PRESET.lead.reasoningEffort
    ) => {
      const { outcome, cause } = await enterFusion({
        applyLocally: () => applyFusionSelection(reasoningEffort),
        // The preset lead goes along so a session created from the pending
        // settings starts on it rather than on a default model the daemon
        // would reject for Fusion.
        confirmWithDaemon: () =>
          updateSettings({
            fusion: true,
            modelId: FUSION_PRESET.lead.modelId,
            reasoningEffort,
          }),
        leaveLocally: leaveFusion,
      });
      if (outcome !== FusionEntryOutcome.Entered) {
        logWarn('[App] Fusion selection failed', {
          outcome,
          cause: cause ?? 'Unknown error',
        });
      }
      addEmphemeralSystemMessage(
        getI18n().t(FUSION_ENTRY_MESSAGE_KEYS[outcome]),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
    },
    [
      applyFusionSelection,
      leaveFusion,
      addEmphemeralSystemMessage,
      updateSettings,
    ]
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

  // The default settings store holds no Fusion state, so saving a main
  // default re-renders to read it again.
  const [, setDefaultFusionRevision] = useState(0);
  const defaultFusion = getSettingsService().getDefaultFusion();

  const setFusionDefault = useCallback(
    async (
      reasoningEffort: ReasoningEffort = FUSION_PRESET.lead.reasoningEffort
    ) => {
      try {
        await getTuiDaemonAdapter().updateDefaultSettings({
          fusion: true,
          reasoningEffort,
        });
        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.defaultModelSet', {
            model: getFusionDisplayName(),
            effort: getReasoningEffortDisplayName(reasoningEffort),
          }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      } catch (error) {
        logWarn('[App] Failed to set Fusion as the default', { cause: error });
        addEmphemeralSystemMessage(
          getI18n().t('common:appMessages.defaultModelFailed'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      }
      setDefaultFusionRevision((revision) => revision + 1);
    },
    [addEmphemeralSystemMessage]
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
      setDefaultFusionRevision((revision) => revision + 1);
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
      defaultFusion,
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
      modelSource: sessionModelSource,
      applyMainModel: finalizeModelSwitch,
      applySpecModel: async (model, effort) => {
        await switchSpecModeModelWithNotice(model, effort);
      },
      applyMissionModel,
      setMainDefault: setMainDefaultModel,
      setSpecDefault: setSpecDefaultModel,
      setFusionDefault,
      setMissionDefault: setMissionDefaultModel,
      clearSpecModel: clearSpecModelSelection,
      openSpecModeConfig: openSpecModeConfigFromModelPane,
      sessionFusion,
      hasLiveDaemonSession,
      applyFusion,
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
      sessionModelSource,
      finalizeModelSwitch,
      switchSpecModeModelWithNotice,
      applyMissionModel,
      setMainDefaultModel,
      setSpecDefaultModel,
      setFusionDefault,
      defaultFusion,
      setMissionDefaultModel,
      clearSpecModelSelection,
      openSpecModeConfigFromModelPane,
      sessionFusion,
      hasLiveDaemonSession,
      applyFusion,
    ]
  );

  const handleCompactCancel = useCallback(() => {
    resetCompressionState();
  }, [resetCompressionState]);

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
            // The summary session lives on the droid's machine.
            await showDroidSession(compactionResult.newSessionId);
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
        // An in-place compaction shows as the line its persisted notice draws,
        // so only the instructions it followed need a row of their own.
        const completionMessage = isHandoff
          ? getI18n().t('common:appMessages.loadedSummary', {
              sessionId: currentSessionId,
            })
          : instructions
            ? `${getI18n().t('common:compaction.instructions')} ${instructions}`
            : undefined;
        if (completionMessage) {
          addEmphemeralSystemMessage(completionMessage, {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          });
        }
      } catch (error) {
        const failure = classifyRequestFailure(error);
        // Only a failure this client alone saw is its to report.
        if (failure.kind === RequestFailureKind.Failed) {
          logException(error, 'Error running /compact flow');
        }
        const notice = compactionFailureNotice(failure);
        if (notice) {
          addEmphemeralSystemMessage(notice, {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          });
        }
        resetCompressionState();
        if (currentSessionId) {
          compactionQueued = [
            ...compactionQueued,
            ...takeManualCompactionQueuedMessages(currentSessionId),
          ];
        }
      } finally {
        // Close admission before replay can await: later submissions must not
        // enter the manual-compaction queue after its snapshot has been taken.
        clearManualCompactionProcessingState();
      }
      await drainManualCompactionQueuedMessages(
        compactionQueued,
        currentSessionId ?? undefined
      );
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
    await startSessionAfterAuthChange(
      getI18n().t('errors:sessionInitAfterLoginFailed')
    );
    addEmphemeralSystemMessage(getI18n().t('common:appMessages.authSuccess'), {
      messageType: MessageType.Text,
    });
    const notice = getLoginSavedToDiskNotice();
    if (notice) {
      addEmphemeralSystemMessage(notice, {
        messageType: MessageType.SystemNotification,
      });
    }
  }, [addEmphemeralSystemMessage, onLoggedOut, startSessionAfterAuthChange]);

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

  // A ref, not state: a label edit in /tree must not re-render the app.
  const sessionTreeLabelsRef = useRef<ReadonlyMap<string, string>>(new Map());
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
      onTuiDisplaySelect: (display) => {
        if (!tuiDisplayControl) return;
        applyTuiDisplay(display, tuiDisplayControl, (message, noticeKey) =>
          addEmphemeralSystemMessage(message, {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
            noticeKey,
          })
        );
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
      getSessionTreeLabels: () => sessionTreeLabelsRef.current,
      onSessionTreeLabelsChange: (labels) => {
        sessionTreeLabelsRef.current = labels;
      },
      onLoginSuccess: handleLoginSuccess,
      isAgentRunning,
      onInterruptRun: () => stopAgentWithTimeout(2000),
      onCompactConfirm: handleCompactConfirm,
      onCompactCancel: handleCompactCancel,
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
      folderTrustPath: cwdTrustPromptPath,
      folderTrustState: cwdTrustPromptState,
      onFolderTrustStateChange: setCwdTrustPromptState,
      onFolderTrustSettle: settleFolderTrust,
    }),
    [
      redrawSession,
      addEmphemeralSystemMessage,
      tuiDisplayControl,
      handleCopySelectorSelect,
      handleRewindSelect,
      handleSessionTreeSelect,
      handleLoginSuccess,
      isAgentRunning,
      stopAgentWithTimeout,
      handleCompactConfirm,
      handleCompactCancel,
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
      cwdTrustPromptPath,
      cwdTrustPromptState,
      setCwdTrustPromptState,
      settleFolderTrust,
    ]
  );

  const btwPaneWiring = useMemo<BtwPaneWiring>(
    () => ({ manager: sideChatManager, onClear: handleClearSideChat }),
    [sideChatManager, handleClearSideChat]
  );

  // A session or mission chosen from a picker opened in the Droids view or
  // Workstream Control opens in the conversation, so that screen closes
  // first, as leaveDroidsView does.
  const leavingForConversation = useCallback(
    <Args extends unknown[]>(action: (...args: Args) => unknown) =>
      async (...args: Args): Promise<void> => {
        if (showDroidsView) await leaveDroidsView();
        if (showWorkstreamControl) {
          await new Promise<void>((resolve) => {
            closeWorkstreamControl(resolve);
          });
        }
        await action(...args);
      },
    [
      showDroidsView,
      leaveDroidsView,
      showWorkstreamControl,
      closeWorkstreamControl,
    ]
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
      if (session.elsewhere) {
        const droid = toRemoteDroid(
          session.elsewhere.row,
          session.elsewhere.machineId
        );
        if (inDroidsView) {
          void droidsView.openDroid(droid, openDroidFromView);
          return;
        }
        // A pick in the open picker keeps it open, saying why, until the
        // session is on screen; closing that open of the picker calls the
        // pick off. Asking to interrupt a run closes it first. Leaving loops
        // behind asks first, as resuming a session here does.
        requestLeaveSession(
          leavingForConversation(async () => {
            if (
              !confirmScheduledTaskLeave({
                ...SESSION_SWITCH_LEAVE_WARNING,
                targetSessionId: droid.sessionId,
              })
            ) {
              return;
            }
            const pickerOpen = sessionPickerOpenRef.current;
            const opened = await droidsView.openDroid(droid, openDroid, {
              say: pickerOpen
                ? (line) => {
                    if (!pickerOpen.aborted) setSessionPickLine(line);
                  }
                : sayToUser,
              stillWanted: pickerOpen ? () => !pickerOpen.aborted : undefined,
            });
            if (opened) {
              setSessionSelectorData(null);
              landInWorkstreamControl(droid.sessionId);
            }
          })
        );
        return;
      }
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
          await openDroidFromView(session.id);
          return;
        }
        requestLeaveSession(
          leavingForConversation(async () => {
            if (await handleSessionSelect(session.id)) {
              landInWorkstreamControl(session.id);
            }
          })
        );
      })();
    },
    [
      showDroidsView,
      droidsView,
      openDroid,
      openDroidFromView,
      requestLeaveSession,
      leavingForConversation,
      landInWorkstreamControl,
      handleSessionSelect,
      addEmphemeralSystemMessage,
      confirmScheduledTaskLeave,
      sayToUser,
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
            await leavingForConversation(() =>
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
          leavingForConversation(() =>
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
        leavingForConversation(() => openMissionLeadSession(sessionId)),
        { onDecline: startedElsewhere }
      );
    },
    [
      requestLeaveSession,
      leavingForConversation,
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
  const selectorSessions = useMemo(
    () =>
      mergeSelectorSessions(
        sessionSelectorData ?? [],
        typeof sessionsElsewhere === 'string' ? [] : sessionsElsewhere
      ),
    [sessionSelectorData, sessionsElsewhere]
  );
  const managerPanesWiring = useMemo<ManagerPanesWiring>(
    () => ({
      sessions: selectorSessions,
      sessionsSearchingElsewhere: sessionsElsewhere === 'loading',
      currentSessionId:
        activeSessionId ||
        getSessionService().getCurrentSessionId() ||
        undefined,
      onSessionSelect: (sessionId) =>
        selectSession(
          selectorSessions.find(({ id }) => id === sessionId) ?? {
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
      sessionNotice:
        sessionPickLine ??
        (isSessionIndexDiskFull()
          ? getI18n().t('commands:slashMessages.errorLoadingSessionsDiskFull')
          : sessionsElsewhere === 'unavailable'
            ? getI18n().t('common:sessions.elsewhereUnavailable')
            : undefined),
      missions: missionsMenuData?.missions ?? [],
      missionsV2: missionsMenuData?.missionsV2 ?? [],
      missionsV2Availability:
        missionsMenuData?.missionsV2Availability ??
        MissionV2EntryAvailability.Disabled,
      missionsSearchingElsewhere: missionsMenuData?.searchingElsewhere,
      currentMissionId: missionsMenuData?.currentMissionId ?? null,
      currentMissionV2Id: missionsMenuData?.currentMissionV2Id ?? null,
      ...buildMissionPaneCallbacks(confirmInterrupt, {
        handleMissionSelect: leavingForConversation(handleMissionSelect),
        handleNewMission: leavingForConversation(handleNewMission),
        handleExitMission: leavingForConversation(handleExitMission),
      }),
      onMissionV2Select: (mission) => {
        const pickerId = missionsMenuData?.requestId;
        requestLeaveSession(
          leavingForConversation(async () => {
            await handleMissionV2Select(mission, pickerId);
          })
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
      onMissionV2Restore: handleMissionV2Restore,
      missionsRenaming: missionsMenuData?.renaming === true,
      onMissionRenamingChange: (renaming) =>
        setMissionsMenuData((current) =>
          current ? { ...current, renaming } : current
        ),
      missionsPickedTab,
      onMissionsTabPicked: setMissionsPickedTab,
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
      settingsScope,
      onOpenLocalSettings: (row) => {
        setSettingsScope(
          remoteSettingsTarget?.localSettingsScope ?? SettingsScope.All
        );
        setRemoteSettingsTarget(null);
        setSettingsInitialRow(row);
        setSettingsSelectorData(getSettingsService().getSettings());
      },
      settingsEditorStatus,
      onSettingsThemeChanged: redrawSession,
      onActiveOrganizationChanged: refreshManagedSettingsAfterOrgChange,
      // Mission Control holds the screen, so the display can't switch there.
      tuiDisplay:
        tuiDisplayControl && !showMissionControl
          ? {
              current: tuiDisplayControl.current,
              set: (display, source) => {
                // Switching displays remounts the pane; reopen it on this row.
                setSettingsInitialRow({
                  tab: SettingsTab.Preferences,
                  id: SettingsRowId.TuiDisplay,
                });
                const result = tuiDisplayControl.set(display, source);
                if (result === TuiDisplaySwitch.NoMouse) {
                  addEmphemeralSystemMessage(getTuiDisplayNoMouseNotice(), {
                    messageType: MessageType.SystemNotification,
                    visibility: MessageVisibility.UserOnly,
                    noticeKey: TuiDisplayNotice.NoMouse,
                  });
                }
                return result;
              },
            }
          : undefined,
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
      selectorSessions,
      sessionsElsewhere,
      sessionPickLine,
      activeSessionId,
      selectSession,
      missionsPickedTab,
      leavingForConversation,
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
      handleMissionV2Restore,
      handleRemoteMissionOpen,
      settingsSelectorData,
      remoteSettingsTarget,
      settingsInitialRow,
      settingsScope,
      settingsEditorStatus,
      refreshManagedSettingsAfterOrgChange,
      tuiDisplayControl,
      showMissionControl,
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

  const startSkillCreation = useCallback(
    async (
      description: string,
      workstreamTarget: { sessionId: string; remote: boolean } | null
    ) => {
      try {
        let created: { skillCreatorMessage: SkillCreatorMessageComponents };
        const remoteSourceId = workstreamTarget
          ? workstreamTarget.remote
            ? workstreamTarget.sessionId
            : undefined
          : remoteSessionId;
        if (remoteSourceId) {
          // A droid on another machine keeps running there after the user
          // leaves it, scheduled tasks included.
          created = await createRemoteSkillSession({
            description,
            sessionId: remoteSourceId,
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

          const local = await createSkillSession({
            description,
            sessionId: workstreamTarget?.sessionId,
          });

          // Load the new session via SessionController (updates activeSessionId)
          await loadSessionViaController({ sessionId: local.newSessionId });
          loadSession(local.newSession);
          created = local;
        }
        const { skillCreatorMessage } = created;

        paneController.closePane();

        setTimeout(() => {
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
      addEmphemeralSystemMessage,
      runAgent,
    ]
  );

  const handleCreateSkillStart = useCallback(
    async (description: string) => {
      Metrics.addToCounter(Metric.SKILL_CREATE_COMMAND_CONFIRMED_COUNT, 1);
      const workstreamTarget = createSkillTargetRef.current;
      createSkillTargetRef.current = null;
      // The skill creator runs in the main chat, so Workstream Control,
      // where /create-skill was typed, closes first.
      if (workstreamTarget && showWorkstreamControl) {
        closeWorkstreamControl(() => {
          void startSkillCreation(description, workstreamTarget);
        });
        return;
      }
      await startSkillCreation(description, workstreamTarget);
    },
    [showWorkstreamControl, closeWorkstreamControl, startSkillCreation]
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
      // No chat is on screen in the Droids view, where /loop does not open:
      // Automations lists only the machine's jobs, the chat keeps its timers.
      scheduledTasks: showDroidsView ? [] : scheduledTasks,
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

  const clearSessionSelector = useCallback(() => {
    setSessionSelectorData(null);
    setSessionListMode('browse');
  }, []);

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
          // dismissal: keep the compaction state so the "Compacting conversation…"
          // status keeps rendering. Only a real idle dismissal resets it.
          if (!isCompactProcessingRef.current) {
            resetCompressionState();
          }
          break;
        case PaneKind.Sessions:
          clearSessionSelector();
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
      clearSessionSelector,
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
  // file-restore, mission-onboarding) or their own panes (token-limit ->
  // Limits, IDE prompt -> Ide, folder-trust) once the slot is free, so this
  // only evicts an open command pane that would otherwise hide them. Eviction
  // reuses `closePane(Preempted) -> onPaneClose -> handlePaneClose`, which
  // clears the command pane's backing state (the m1 reverse-sync); the reserved
  // surfaces keep their own resolvers. A typed input draft is untouched here, so
  // it survives in the composer store and is restored when the reserved surface
  // resolves and `ChatInput` remounts. Placed before the command-pane mirror
  // effects so a token-limit/IDE condition evicts a foreign pane before its own
  // pane opens.
  // A prompt parked behind the Droids view waits there, so it must not evict
  // the panes the view opens. Workstream Control answers the session's prompt
  // in place, so a pane it opens while one waits stays.
  const reservedSurfaceState = useMemo<ReservedSurfaceState>(
    () => ({
      toolApproval:
        Boolean(pendingConfirmation) &&
        !showDroidsView &&
        !workstreamControlShown,
      askUser:
        Boolean(pendingAskUser || isQueuedAskUserActive) &&
        !showDroidsView &&
        !workstreamControlShown,
      tokenLimit: Boolean(tokenLimitChoice),
      idePrompt: ideExtensionPromptState.show || ideInstanceSelectorState.show,
      folderTrust: cwdTrustPromptPath !== null,
      fileRestore: Boolean(fileRestoreData),
      missionOnboarding: showMissionOnboarding || missionGateEvaluating,
    }),
    [
      pendingConfirmation,
      pendingAskUser,
      isQueuedAskUserActive,
      showDroidsView,
      workstreamControlShown,
      tokenLimitChoice,
      ideExtensionPromptState.show,
      ideInstanceSelectorState.show,
      cwdTrustPromptPath,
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
    onRefused: handlePaneClose,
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
    onRefused: handlePaneClose,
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
    onRefused: handlePaneClose,
    deps: [
      ideExtensionPromptState.show,
      ideExtensionPromptState.isUpdate,
      ideInstanceSelectorState.show,
      ideInstanceSelectorState.initialConnectedInstance,
    ],
  });

  // A pane that takes the slot from the folder trust pane leaves the folder
  // waiting, and the trust pane takes the slot back once it frees.
  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.FolderTrust,
    isOpen:
      cwdTrustPromptPath !== null &&
      (paneController.activePane === null ||
        paneController.activePane.kind === PaneKind.FolderTrust),
    deps: [cwdTrustPromptPath, paneController.activePane?.kind],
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
    // A refused list was never drawn, so it leaves nothing to redraw.
    onRefused: clearSessionSelector,
    deps: [sessionSelectorData],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Missions,
    isOpen: Boolean(missionsMenuData),
    onRefused: handlePaneClose,
    deps: [missionsMenuData],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Settings,
    isOpen: Boolean(settingsSelectorData || remoteSettingsTarget),
    onRefused: handlePaneClose,
    deps: [settingsSelectorData, remoteSettingsTarget],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Mcp,
    isOpen: showMcpManager,
    onRefused: handlePaneClose,
    deps: [showMcpManager],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Droids,
    isOpen: droidsMenu.show,
    onRefused: handlePaneClose,
    deps: [droidsMenu.show],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Skills,
    isOpen: skillsMenu.show,
    onRefused: handlePaneClose,
    deps: [skillsMenu.show],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Plugins,
    isOpen: pluginMenu.show,
    onRefused: handlePaneClose,
    deps: [pluginMenu.show],
  });

  usePaneStateMirror({
    paneControllerRef,
    kind: PaneKind.Hooks,
    isOpen: hooksManager.show,
    onRefused: handlePaneClose,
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
    onRefused: handlePaneClose,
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
        await switchSpecModeModelWithNotice(
          modelId,
          getTuiModelConfig(modelId).defaultReasoningEffort
        );
      } else {
        const currentModel = mainModel;
        if (modelId === currentModel) return;
        await switchModelWithNotice(
          modelId,
          getTuiModelConfig(modelId).defaultReasoningEffort
        );
      }
    },
    [
      interactionMode,
      mainModel,
      specModeModel,
      switchModelWithNotice,
      switchSpecModeModelWithNotice,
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
      const savedReasoningEffort =
        routedModelId !== null
          ? routedReasoningEffort
          : isSpecMode && hasExplicitSpecModel
            ? specReasoningEffort
            : mainReasoningEffort;
      // The footer names the level a turn runs, which a rule can step down.
      const reasoningEffort = getSessionTurnReasoningEffort(
        routedModelId ?? modelId,
        savedReasoningEffort,
        sessionModelSource
      );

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

    // Fusion is dormant in Spec mode, where the spec model applies.
    if (sessionFusion === true && !isSpecMode) {
      const fusionText = getFusionDisplayName();
      return {
        modelText:
          fusionText + (formattedReasoning ? ` ${formattedReasoning}` : ''),
        explicitModelText:
          fusionText +
          (explicitFormattedReasoning ? ` ${explicitFormattedReasoning}` : ''),
        showSpecHint,
      };
    }

    return {
      modelText,
      explicitModelText,
      showSpecHint,
    };
  }, [
    sessionFusion,
    interactionMode,
    autonomyLevel,
    mainModel,
    specModeModel,
    mainReasoningEffort,
    specReasoningEffort,
    routedModel,
    routedReasoningEffort,
    modelPolicy,
    sessionModelSource,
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
    // A manual compaction waits on connection and session load before the
    // daemon reports Compressing; show progress from confirmation.
    sessionStatus: isCompactProcessing
      ? AgentStatusState.Compressing
      : sessionStatus,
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

  const statusBannerPhase = {
    isRewindProcessing,
    isInterruptPending:
      escInterruptRequestedRef.current &&
      sessionStatus !== AgentStatusState.Idle,
    isStartingNewSession,
  };
  const statusBannerHint = getStatusBannerHint(statusBannerPhase);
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
        getI18n().t('common:statusBar.autoCompactionOff'),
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
    const autonomySegments = (key: string): TerminalSegment[] => {
      const { label, description } = splitAutonomyLabel(getI18n().t(key));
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
    if (isBashMode) {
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

  // Over a full-screen surface, a pane that can be a modal draws over the
  // whole screen, which keeps its layout beneath; any other pane takes the
  // input slot. The Droids view and Mission Control draw their panes inside;
  // Workstream Control shows on Mission Control's screen.
  const modalPane =
    paneController.activePane &&
    PANE_REGISTRY[paneController.activePane.kind].modal &&
    !showDroidsView &&
    (workstreamControlShown || (isFullscreen && !showMissionControl))
      ? paneController.activePane
      : null;
  const slotPane = modalPane ? null : paneController.activePane;
  const withProgramStatus = (screen: ReactNode): ReactNode => (
    <>
      <ProgramStatusReporter
        key={effectiveSessionId}
        sessionId={effectiveSessionId}
        workstream={
          missionRosterModel?.identity?.kind ===
          MissionV2SessionKind.Orchestrator
            ? getWorkstreamRunState(missionRosterModel, {
                prioritizeWorkerAttention: true,
              })
            : undefined
        }
      />
      <TranscriptShellSearchDialectContext.Provider value={shellSearchDialect}>
        <TranscriptWorkingDirectoryContext.Provider
          value={transcriptWorkingDirectory}
        >
          {screen}
        </TranscriptWorkingDirectoryContext.Provider>
      </TranscriptShellSearchDialectContext.Provider>
      {modalPane && (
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
            activePane={modalPane}
            onClosePane={paneController.closePane}
            fallback={null}
            terminalRows={terminalHeight}
            width={terminalWidth}
            modal
          />
        </PaneProviders>
      )}
    </>
  );

  // If editor is suspended, render nothing to give editor full control
  // This must be after all hooks to avoid React hooks violation
  if (isTUISuspended) {
    return withProgramStatus(null);
  }

  const conversationBanners = (
    <>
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
    </>
  );

  const transcriptHistoryPanel = transcriptHistory ? (
    <TranscriptHistoryPanel
      historyWindow={transcriptHistory.window}
      contentWidth={contentWidth}
      maxRows={transcriptHistoryMaxRows}
      error={transcriptHistory.error}
      showThinking={getSettingsService().getShowThinkingInMainView()}
      repaintKey={staticKey}
      onPageHeight={recordTranscriptHistoryPageHeight}
      remoteImageScope={remoteImageScope}
    />
  ) : null;

  const messagePane = (
    // Never key this Box (or any ancestor of MessageList) by view state such
    // as plan windowing: a key flip remounts MessageList, which rebuilds the
    // transcript commit ledger as 'initial' (no epoch-reset notification, no
    // terminal clear) and Ink's <Static> replays the entire committed
    // transcript below the live screen (CLI-1708).
    <Box flexDirection="column" width="100%">
      {conversationBanners}
      <Box width={contentBoxWidth} flexDirection="column">
        {showDetailedTranscript ? (
          <StaticDetailedTranscriptPanel
            messages={detailedTranscript.messages}
            contentWidth={contentWidth}
            isConversationEmpty={isConversationEmpty}
            staticKey={transcriptStaticKey}
            remoteImageScope={detailedTranscript.imageScope}
            level={detailedTranscript.level}
            windowHeader={detailedTranscript.windowHeader}
            toolOutputMode={detailedTranscript.toolOutputMode}
            showThinking={getSettingsService().getShowThinkingInMainView()}
            askedQuestion={detailedTranscript.askedQuestion}
          />
        ) : (
          (transcriptHistoryPanel ?? (
            <ProfiledRegion id="MessageList">
              <MessageList
                groupedMessages={mainChatMessages}
                contentWidth={contentWidth}
                headerWidth={inputBoxWidth}
                staticKey={staticKey}
                sessionId={effectiveSessionId ?? undefined}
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
                onStaticEpochReset={replaySession}
                onCommit={onMainScreenCommit}
                activeMachineId={remoteDroid?.machineId}
                activeMachineName={remoteDroid?.machine}
                remoteImageScope={remoteImageScope}
                isAgentActive={isAgentActive}
                addingCalls={addingCalls}
                isSessionPromptActive={isSessionPromptActive}
              />
            </ProfiledRegion>
          ))
        )}
      </Box>
    </Box>
  );

  const statusSpinner = statusBanner ? (
    <Text color={COLORS.primary}>
      <Spinner
        preset={statusBanner.preset}
        intervalMs={statusBanner.intervalMs}
      />
    </Text>
  ) : null;
  const statusLineWidth = Math.max(1, contentBoxWidth - 2);

  // The running-turn status/spinner row of the input-area fallback (below).
  const agentStatusBannerContent = statusBanner ? (
    <Box marginTop={1} marginBottom={1} paddingLeft={1} width={contentBoxWidth}>
      <Text>
        {statusSpinner}
        {renderTerminalLine(
          [
            textSegment(statusBanner.text, {
              color: COLORS.primary,
            }),
            textSegment(` ${statusBannerHint}`, {
              color: COLORS.text.muted,
            }),
          ],
          statusLineWidth
        )}
      </Text>
    </Box>
  ) : null;

  // The same status while a pane holds the input slot: one row directly above
  // the pane instead of being replaced by it (RENDER-008, DISPATCH-008). Esc
  // closes the pane before it can stop the run, so the row does not offer it.
  // PaneHost charges the pane's height budget for the row only when it exists.
  const paneStatusSegments = paneStatusLine({
    status: statusBanner?.text,
    hint: getStatusBannerHint({ ...statusBannerPhase, isEscClaimed: true }),
    queuedCount: pendingQueuedMessages.length,
    width: statusLineWidth,
  });
  const paneStatusRow = paneStatusSegments ? (
    <Box paddingLeft={1} width={contentBoxWidth}>
      <Text>
        {statusSpinner}
        {renderTerminalLine(paneStatusSegments, statusLineWidth)}
      </Text>
    </Box>
  ) : null;

  // The main chat's queued AskUser form, which Workstream Control's card
  // also draws for the session on screen.
  const renderQueuedAskUserForm = (
    prompt: QueuedAskUserPrompt,
    {
      width,
      isFocused = true,
      reservedRows,
      onReadInFull,
    }: {
      width: number;
      isFocused?: boolean;
      reservedRows?: number;
      onReadInFull?: () => void;
    }
  ) => (
    <QueuedAskUserForm
      prompt={prompt}
      place={promptPlace}
      requests={queuedAskUser.requests}
      formState={queuedAskUser.formState}
      round={queuedAskUser.round}
      rounds={queuedAskUser.pendingSetCount}
      onFormStateChange={queuedAskUser.updateFormState}
      onComplete={queuedAskUser.completeSet}
      onNavigatePastEdge={queuedAskUser.showAdjacentSet}
      onClose={queuedAskUser.close}
      onDismiss={queuedAskUser.dismiss}
      width={width}
      reservedRows={reservedRows}
      typingGuard={askUserTypingGuard}
      isFocused={isFocused}
      onReadInFull={onReadInFull}
    />
  );
  const queuedAskUserPrompt = queuedAskUser.current;
  const workstreamOnScreenPrompts: WorkstreamOnScreenPrompts = {
    queuedAskUser:
      isQueuedAskUserActive && queuedAskUserPrompt
        ? {
            set: queuedAskUserPrompt,
            state: queuedAskUser.formState,
            render: (props) =>
              renderQueuedAskUserForm(queuedAskUserPrompt, props),
            requests: queuedAskUser.requests,
          }
        : undefined,
    openQueuedAskUser: queuedAskUser.open,
    askUserFormStateFor: queuedAskUser.formStateFor,
    updateAskUserFormStateFor: queuedAskUser.updateFormStateFor,
    defaultAutonomyLevel: defaultAutonomyLevel ?? undefined,
  };
  // Until its roster loads, a confirmation waiting keeps its place.
  const workstreamControlDrawn =
    workstreamControlShown &&
    (Boolean(missionRoster.model) || !pendingConfirmation);
  // Workstream Control draws an open pane in its orchestrator's pane, in
  // place of the status row and composer, rather than giving it the screen.
  const workstreamControlHostsPane =
    workstreamControlShown && Boolean(missionRoster.model);
  const workstreamControlPane =
    workstreamControlHostsPane && slotPane
      ? (paneWidth: number, paneRows: number) => (
          <PaneHost
            activePane={slotPane}
            onClosePane={paneController.closePane}
            fallback={null}
            terminalRows={paneRows}
            width={paneWidth}
          />
        )
      : undefined;
  // The margins, then the status row, give way before the one row of the
  // non-blocking (async) AskUser form's "Too short" notice.
  const queuedAskUserSpareRows =
    (isFullscreen ? getFullscreenPinnedRows(terminalHeight) : terminalHeight) -
    askUserPromptHintRows -
    1;
  const queuedAskUserMargin = queuedAskUserSpareRows >= 3 ? 1 : 0;
  const queuedAskUserStatusRows = queuedAskUserSpareRows >= 1 ? 1 : 0;
  const inputAreaFallback = showDetailedTranscript ? (
    <Box width={contentBoxWidth} flexDirection="column" paddingY={1}>
      {detailedTranscript.level ? (
        getTranscriptViewFooterLines(
          detailedTranscript.level,
          contentBoxWidth
        ).map((line) => (
          <Box key={line} justifyContent="center">
            <Text color={COLORS.text.muted}>{line}</Text>
          </Box>
        ))
      ) : (
        <Box justifyContent="center">
          <Text color={COLORS.text.muted}>
            {getI18n().t('common:hints.pressCtrlOOrEscToReturn')}
          </Text>
        </Box>
      )}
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
  ) : workstreamControlDrawn ? (
    missionRoster.model ? (
      <WorkstreamControlOverlay
        ref={workstreamControlRef}
        roster={{ ...missionRoster, model: missionRoster.model }}
        width={terminalWidth}
        onChatCommand={runWorkstreamControlCommand}
        onOpenDroidsView={
          droidsViewEnabled
            ? handleOpenDroidsViewFromWorkstreamControl
            : undefined
        }
        initialTabSessionId={workstreamControlTab}
        onOpenHelp={openWorkstreamControlHelp}
        covered={modalPane !== null}
        exitArmed={ctrlCPressed}
        pane={workstreamControlPane}
        onPreemptPane={preemptWorkstreamPane}
        onSessionCommand={runWorkstreamSessionCommand}
        onScreenPrompts={workstreamOnScreenPrompts}
        confirmationDraftFor={confirmationDraftFor}
        routeHandBack={routeHandBack}
        keepHandedBackDraft={(store) => {
          keepHandedBackDraft(store, {
            conversationDrafts: droidsView.conversationDrafts.current,
            shownSessionId: getSessionService().getCurrentSessionId(),
          });
        }}
        keepTabDraft={(sessionId, draft) => {
          keepTabDraft(sessionId, draft, {
            conversationDrafts: droidsView.conversationDrafts.current,
            shownSessionId: getSessionService().getCurrentSessionId(),
          });
        }}
        heldTabs={workstreamTabs}
        keptTabsRef={workstreamKeptTabsRef}
      />
    ) : null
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
          if (await switchSpecModeModelWithNotice(model, effort)) {
            redrawSession();
          }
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
        cwd={fileRestoreData.cwd}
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
        key={pendingConfirmationFormKey}
        confirmationDetails={pendingConfirmation}
        place={promptPlace}
        request={pendingConfirmationRequestId}
        draft={confirmationDraftFor(pendingConfirmationRequestId)}
        ctrlCPressed={ctrlCPressed}
        isFocused
        width={terminalWidth}
        ideClient={ideClient}
        onSpecNewSessionHandoff={
          isMissionV2 ? undefined : handleSpecNewSessionHandoff
        }
        onReasoningCycle={handleReasoningCycle}
        defaultAutonomyLevel={defaultAutonomyLevel ?? undefined}
        pendingPermissionCount={pendingPermissionCount}
        pendingPermissionTotal={pendingPermissionTotal}
      />
      {promptHint && <Box marginLeft={APPROVAL_TEXT_INDENT}>{promptHint}</Box>}
    </Box>
  ) : pendingAskUser && 'picker' in pendingAskUser ? (
    <PendingUserInputPrompt
      prompt={pendingAskUser}
      place={promptPlace}
      width={terminalWidth}
      // A pane drawn over the whole screen has the keys.
      isFocused={!modalPane}
      typingGuard={askUserTypingGuard}
      pickerForm={optionsPickerForm}
      askUserState={queuedAskUser.formStateFor(pendingAskUser.toolCallId)}
      onAskUserStateChange={(state) => {
        queuedAskUser.updateFormStateFor(pendingAskUser.toolCallId, state);
      }}
      hint={promptHint}
    />
  ) : isQueuedAskUserActive && queuedAskUser.current ? (
    <Box flexDirection="column" width="100%">
      <Box
        marginTop={queuedAskUserMargin}
        marginLeft={PENDING_USER_INPUT_INDENT}
        flexDirection="column"
      >
        {renderQueuedAskUserForm(queuedAskUser.current, {
          width: Math.max(1, terminalWidth - PENDING_USER_INPUT_INDENT),
          isFocused: !modalPane,
          // The top margin above, and the status row and its margin below.
          reservedRows:
            2 * queuedAskUserMargin +
            queuedAskUserStatusRows +
            askUserPromptHintRows,
          onReadInFull: readAskedQuestionInFull,
        })}
        {promptHint}
      </Box>
      {/* Below the form, so the form stays put as Droid starts and stops
          working. The pane status row leaves out the Esc hint because Esc
          closes the form. Its row stays while the turn is idle: an inline
          renderer cannot redraw the rows a shrinking frame leaves behind. */}
      {queuedAskUserStatusRows > 0 && (
        <Box marginTop={queuedAskUserMargin} height={1}>
          {paneStatusRow}
        </Box>
      )}
    </Box>
  ) : pendingAskUser ? (
    <PendingUserInputPrompt
      prompt={pendingAskUser}
      place={promptPlace}
      width={terminalWidth}
      pickerForm={optionsPickerForm}
      askUserState={queuedAskUser.formStateFor(pendingAskUser.toolCallId)}
      onAskUserStateChange={(state) => {
        queuedAskUser.updateFormStateFor(pendingAskUser.toolCallId, state);
      }}
      isFocused={!modalPane}
      typingGuard={askUserTypingGuard}
      // The live "Ask User" call row above the form and the margin above it.
      reservedRows={2 + askUserPromptHintRows}
      onReadInFull={readAskedQuestionInFull}
      hint={promptHint}
    />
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

        {isCompactProcessing && (
          <CompactionConfirmation
            instructions={compressionInstructions}
            variant="status"
            width={Math.min(contentBoxWidth, 78)}
          />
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
            leadTags={effectiveSessionTags ?? undefined}
          />
        )}

        {/* Agent Status Indicator — pinned above chat input. The spacer keeps the
            row reserved when idle so the input does not jump when the spinner
            starts. */}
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
        {!allModelsBlocked &&
          isConversationEmpty &&
          shouldShowNoPlanNotice({
            hasActiveSubscription,
            remoteSessionModels,
            hasLocalCustomModel: () =>
              getSettingsService().hasAllowedCustomModel(),
          }) && (
            <Box marginLeft={1} marginBottom={0}>
              <Text color={COLORS.warning}>
                {getI18n().t('common:appMessages.noPlanNotice')}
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
            navigation={getChatInputNavigation(
              composerNavigation,
              composerNavigationHandlers,
              openShortcutsPane
            )}
            currentModel={mainModel ?? ''}
            onSubmit={handleComposerSubmit}
            restoreDraftOnRejectedSubmit
            onRewindShortcut={handleOpenRewindMenu}
            composerStore={composerPort.store}
            promptStash={composerPort.stash}
            onDraftEdited={dismissUpdateNoticeAfterDraftEdit}
            // Present only until App records this mount's consumption, so a
            // later composer remount restores the stored draft without
            // reopening a menu the user already dismissed.
            suggestInitialValueOnMount={Boolean(initialDraft)}
            initialRandomPlaceholder={initialPlaceholder}
            width={inputBoxWidth}
            terminalHeight={terminalHeight}
            isFocused={isChatInputFocused}
            isFirstMessage={sessionMessages.length === 0}
            isBashExecuting={bashMode.isExecuting}
            isSessionRunning={
              sessionStatus !== AgentStatusState.Idle &&
              !isBashMode &&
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
              remoteDroid ? REMOTE_DROID_HIDDEN_COMMANDS : undefined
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
            hasPendingQueuedQuestions={queuedAskUser.pendingSetCount > 0}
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
        getCalls={getBackgroundTaskCalls}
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
          btwTag={btwTag}
          sessionId={activeSessionId}
          lastTokenUsage={sessionTokenUsage}
          contextUsageRatio={sessionContextUsageRatio}
          scheduledTasks={scheduledTasks}
          pendingSetCount={queuedAskUser.pendingSetCount}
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
          mcpSummary={mcpSummary}
          ideState={ideState}
          getSelectedLineCount={getSelectedLineCount}
          hasSelection={hasSelection}
          isSessionArchived={isCurrentSessionArchived}
          remoteDroidLocation={remoteDroidLocation}
          updateNoticeDisplay={updateNoticeDisplay}
          draftNotice={draftNotice}
          droidsHint={getDroidsFooterHint({
            droidsViewEnabled,
            missionHoldsScreen,
            canOpenDroidsView: footerKeyOpensDroidsView,
            attentionCount: droidsNeedingAttention,
            unseenCount: unseenDroidCount,
          })}
          notice={fullscreenNotice}
        />
      )}
      {/* Status line - separate row below footer, hidden when command menu is open */}
      {!commandMenuVisible && (
        <StatusLine
          sessionId={activeSessionId}
          modelId={mainModel ?? ''}
          reasoningEffort={mainRunningReasoningEffort ?? ''}
          width={contentBoxWidth}
          lastTokenUsage={sessionTokenUsage}
          contextUsageRatio={sessionContextUsageRatio}
          prState={prState}
          remote={statusLineRemote}
        />
      )}
    </Box>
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
        activePane={workstreamControlHostsPane ? null : slotPane}
        onClosePane={paneController.closePane}
        fallback={inputAreaFallback}
        statusRow={paneStatusRow}
        terminalRows={terminalHeight}
        width={terminalWidth}
        isAgentRunning={sessionStatus !== AgentStatusState.Idle}
      />
    </PaneProviders>
  );

  if (showMissionControl) {
    return withProgramStatus(<MissionControlScreen content={inputArea} />);
  }

  // A pane opened over a full screen, such as the exit confirm, has no input
  // slot to take there, so the screen renders it itself.
  const fullScreenPane = slotPane ? (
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
        activePane={slotPane}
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
        onOpenDroid={openDroidFromView}
        onShowDroid={openDroid}
        onAnswerDroid={openDroidToAnswer}
        onBack={() => {
          void backFromDroidsView();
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

  // The fullscreen display has no terminal history to print a details
  // screen into, so each scrolls in place on the alternate screen.
  const fullscreenDetails = (
    content: ReactNode,
    footer: ReactNode,
    key?: string
  ) =>
    withProgramStatus(
      <FullscreenDetailScreen
        key={key}
        width={terminalWidth}
        height={terminalHeight}
        footer={footer}
        setNotice={setFullscreenNotice}
      >
        {content}
      </FullscreenDetailScreen>
    );

  if (showApprovalDetails && approvalDetailsConfirmation && isFullscreen) {
    return fullscreenDetails(
      <ApprovalDetailsView
        confirmationDetails={approvalDetailsConfirmation}
        width={contentBoxWidth}
      />,
      <FullscreenDetailHint
        width={contentBoxWidth}
        text={
          fullscreenNotice?.text ??
          getI18n().t('common:approvalDetails.returnHint')
        }
        tone={fullscreenNotice?.tone ?? FooterNoticeTone.Muted}
      />,
      pendingApprovalDetailsKey ?? undefined
    );
  }

  if (showRenderablePlanDetails && isFullscreen) {
    return fullscreenDetails(
      <PlanDetailsView todos={sessionTodos} width={contentBoxWidth} />,
      <FullscreenDetailHint
        width={contentBoxWidth}
        text={
          fullscreenNotice?.text ?? getI18n().t('common:planDetails.returnHint')
        }
        tone={fullscreenNotice?.tone ?? FooterNoticeTone.Muted}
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

  if (
    showDetailedTranscript &&
    isFullscreen &&
    detailedTranscript.askedQuestion
  ) {
    return fullscreenDetails(
      <AskedQuestionReader
        question={detailedTranscript.askedQuestion}
        remoteImageScope={detailedTranscript.imageScope}
        contentWidth={contentWidth}
      />,
      <FullscreenDetailHint
        width={contentBoxWidth}
        text={
          fullscreenNotice?.text ??
          getI18n().t('common:hints.pressCtrlOOrEscToReturn')
        }
        tone={fullscreenNotice?.tone ?? FooterNoticeTone.Muted}
      />
    );
  }

  if (showDetailedTranscript) {
    return withProgramStatus(
      <TranscriptScreen transcript={messagePane} footer={inputArea} />
    );
  }

  if (
    pendingMissionControlExit ||
    pendingFullscreenExit ||
    pendingLaunchEntry
  ) {
    // Transient frame: render only the input area while the controller
    // leaves the alternate screen or Mission Control, or before a fullscreen
    // launch enters; the chat commit that follows mounts the message pane.
    return withProgramStatus(
      <ChatScreen messages={null} inputArea={inputArea} />
    );
  }

  if (isFullscreen) {
    return withProgramStatus(
      <FullscreenChat
        ref={fullscreenChatRef}
        items={fullscreenChatItems}
        width={terminalWidth}
        height={terminalHeight}
        waitingToolIds={waitingToolIds}
        promptActive={isSessionPromptActive}
        repaintKey={staticKey}
        addingCalls={addingCalls}
        promptTakesCtrlO={
          pendingConfirmation !== null &&
          hasExpandableDiff(pendingConfirmation.tools)
        }
        promptTakesAltArrows={fullscreenTranscriptKeysTaken}
        ctrlHomeEndTaken={() =>
          isChatInputFocused && composerStore.getState().active.text !== ''
        }
        pinnedTakesDown={() =>
          !isChatInputFocused ||
          canOpenMissionRoster ||
          hasBackgroundTasks ||
          getHistoryService().getSavedDraft() !== null
        }
        takesKeys={paneController.activePane === null}
        pinned={
          <Box flexDirection="column" width="100%">
            {conversationBanners}
            {inputArea}
          </Box>
        }
        pinnedRef={chatInputAreaRef}
        setNotice={setFullscreenNotice}
        pullRequestUrl={prState.prUrl}
        history={
          transcriptHistoryPanel
            ? {
                panel: transcriptHistoryPanel,
                page: (direction) => pageTranscriptHistory(direction),
              }
            : undefined
        }
        openHistory={() => {
          if (!liveChatHasEarlierHistory(effectiveSessionId)) return false;
          pageTranscriptHistory(TranscriptHistoryDirection.Older);
          return true;
        }}
        onTranscriptRows={setFullscreenTranscriptRows}
        sessionId={activeSessionId ?? undefined}
        keptViewRef={fullscreenKeptViewRef}
        mission={fullscreenToolsMission}
      />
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
  /** Already resolved against the fullscreen gate. */
  initialTuiDisplay?: TuiDisplay;
  /** See AppContentProps. */
  fullscreenFallback?: TuiDisplayFallback;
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
  initialTuiDisplay = TuiDisplay.Scrollback,
  fullscreenFallback,
  initialFolderTrustRequired,
  showSessionPickerOnStartup,
}: AppProps) {
  const [tuiDisplay, setTuiDisplay] = useState(initialTuiDisplay);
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
  const appFrameVisible =
    startup.kind === 'early-shell' ? startup.appFrameVisible : undefined;
  // Only a fullscreen launch waits for the app's first frame before it
  // enters the alternate screen.
  const [ownsTerminal, setOwnsTerminal] = useState(
    !appFrameVisible || initialTuiDisplay !== TuiDisplay.Fullscreen
  );
  useEffect(() => {
    if (!appFrameVisible || ownsTerminal) return;
    let cancelled = false;
    void appFrameVisible.then(() => {
      if (!cancelled) setOwnsTerminal(true);
    });
    return () => {
      cancelled = true;
    };
  }, [appFrameVisible, ownsTerminal]);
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
  const [auth, refreshStatus] = useAuthentication();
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
  const [startupTrustPromptState, setStartupTrustPromptState] = useState(
    FolderTrustPromptState.TrustSelected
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
        await restoreShellTerminalState({
          setRawMode,
          stdout,
          exitAlternateScreen: isAlternateScreenActive(),
        });
        appExit();

        // The replacement process rebuilds session state. Reap only local
        // child resources that must not outlive this parked parent.
        void Promise.all([
          processTracker.killForExit().catch(() => {}),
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
      auth.status !== AuthStatus.Authenticated ||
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
          ssm.initializeSession(
            sessionId,
            sessionService.getCreateModelFallbackNotices()
          );
        }

        // Force re-render so effectiveSessionId picks up this session.
        setPrecreatedTick((n) => n + 1);

        void initializeSnapshots(sessionId);
      })
      .catch((error) =>
        logException(error, '[App] Failed to pre-create session')
      );
  }, [auth.status, folderTrustResolved, startupSessionPending]);

  // In-flight probes are decisions, not surfaces: while auth or the VS Code
  // extension check resolves, the shell keeps stdin (typing keeps echoing in
  // the raw composer) and a staged Enter stays eligible to submit on the
  // happy path. Claiming here would detach the live composer's listener and
  // fold the staged Enter for launches that resolve straight into ChatInput.
  const preChatSurfaceUndecided =
    auth.status === AuthStatus.Checking ||
    (auth.status === AuthStatus.Authenticated &&
      folderTrustResolved &&
      !showVSCodePrompt &&
      vsCodeExtensionStatus === VSCodeExtensionStatus.CHECKING);
  const preChatSurfaceShowing =
    !preChatSurfaceUndecided &&
    (auth.status !== AuthStatus.Authenticated ||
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
  if (auth.status === AuthStatus.Checking) {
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

  const handleLoggedOut = () =>
    // Still signed in, by an API key or in airgap mode, AppContent stays
    // mounted and replaces the session the logout closed. Otherwise it
    // unmounts, so its closed daemon session refs and transcript
    // subscriptions cannot be reused by the next account. The fullscreen
    // chat it unmounts leaves the alternate screen here, ahead of the render
    // that replaces it, which also keeps its chat from printing at an exit
    // from the login screen.
    refreshStatus((status) => {
      if (status !== AuthStatus.Authenticated) {
        process.stdout.write(takeAlternateScreenExit());
        clearInkTerminal();
      }
    });

  // CLI-135: a FACTORY_API_KEY that did not verify is terminal, not a
  // login/deployment menu.
  if (auth.status === AuthStatus.ApiKeyUnverified) {
    return <UnverifiedApiKeyExit message={auth.message} />;
  }

  // If the user needs to authenticate, render AuthenticationCheck UI
  if (auth.status === AuthStatus.NeedsAuth) {
    return (
      <AuthenticationCheck width={width} onAuthenticated={onFinishAuthStep} />
    );
  }

  // If the user doesn't have an org, redirect them to web onboarding
  if (auth.status === AuthStatus.AuthenticatedWithoutOrg) {
    return (
      <OrganizationOnboardingRedirect
        width={width}
        onCheckComplete={
          getRuntimeAuthConfig().deployment?.kind === 'customer-prem'
            ? onFinishAuthStep
            : async () => {
                await refreshStatus();
              }
        }
      />
    );
  }

  // Folder trust prompt (CLI-897): must resolve before session pre-creation,
  // the droid child spawn, and statusLine execution (all gated behind
  // AppContent or the pre-create effect above). Declining exits the process.
  if (auth.status === AuthStatus.Authenticated && !folderTrustResolved) {
    return (
      <Box flexDirection="column" width={width}>
        <Header width={width} />
        <FolderTrustPrompt
          width={width}
          folderPath={getFolderTrustService().getTrustRoot()}
          // No clear here: the prompt is a live Ink frame, and the chat's
          // first Static commit erases exactly that frame before writing the
          // header where it stood. A viewport-sized clear would also erase
          // shell rows above the prompt that this process never wrote.
          onTrust={() => setFolderTrustResolved(true)}
          state={startupTrustPromptState}
          onStateChange={setStartupTrustPromptState}
        />
      </Box>
    );
  }

  // After authentication, check if we should show VSCode extension prompt
  if (
    auth.status === AuthStatus.Authenticated &&
    vsCodeExtensionStatus === VSCodeExtensionStatus.CHECKING
  ) {
    return (
      <Text color={COLORS.text.muted}>
        {getI18n().t('common:onboarding.checking')}
      </Text>
    );
  }

  if (
    auth.status === AuthStatus.Authenticated &&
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
      initialTuiDisplay={tuiDisplay}
      onTuiDisplayChange={setTuiDisplay}
      fullscreenFallback={fullscreenFallback}
      ownsTerminal={ownsTerminal}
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

    // A session on another machine has no transcript here; `droid --resume`
    // finds it from its backend record.
    const canResume =
      !!sessionId &&
      (adapter.isRemoteSession(sessionId) ||
        sessionService.sessionHasMessages(sessionId));
    const resumeLine = canResume
      ? getI18n().t('common:process.resumeSession', { sessionId })
      : '';
    const droidsNotice = formatDroidsExitNotice(
      getRememberedDroidsExitImpact()
    );
    const notice = resumeLine + (droidsNotice ? `${droidsNotice}\n` : '');
    // Printed on the main screen only, so it shares the notice's stream.
    const transcript = process.stderr.isTTY
      ? takeFullscreenExitTranscript(process.stderr.columns || 80)
      : '';
    if (transcript || notice) {
      // stderr is unbuffered, so this shows before the exit. Written on a
      // full-screen surface's alternate screen, leaving it later would wipe
      // it. Redirected, the exit stays with the terminal restore on stdout.
      const leaveScreen = takeAlternateScreenExitToStderr();
      process.stderr.write(leaveScreen + transcript + notice);
      writeMainKeyboardChange();
    }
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
