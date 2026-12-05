import { EventEmitter } from 'eventemitter3';
import { v4 as uuidv4 } from 'uuid';

import { PeerProtocolTooOldError } from '@factory/droid-sdk-core/errors';
import {
  ConnectionState,
  DaemonAskUserSchema,
  type DaemonPickOptions,
  DaemonPickOptionsSchema,
  DaemonDroidEvent,
  DaemonLoadSessionSpawnOptionsSchema,
  type DaemonLoadSessionSpawnOptions,
  DaemonRequestPermissionSchema,
  DaemonSpecificNotificationType,
  DaemonTerminalEvent,
  type CreateTerminalRequestParams,
  type CreateTerminalResult,
  type WriteDataRequestParams,
  type WriteDataResult,
  type ResizeRequestParams,
  type ResizeResult,
  type CloseTerminalRequestParams,
  type CloseTerminalResult,
  type ListTerminalsRequestParams,
  type ListTerminalsResult,
  DaemonSessionNotificationParams,
  type DaemonInitializeSessionRequestParams,
  type DaemonLoadSessionRequestParams,
  DaemonListOpenedSessionsResult,
  type DaemonListOpenedSessionsRequestParams,
  DaemonListAvailableSessionsResult,
  type DaemonAuthenticateMcpServerRequest,
  type DaemonCancelMcpAuthRequest,
  type DaemonClearMcpAuthRequest,
  type DaemonAddMcpServerRequest,
  DaemonListAvailableSessionsRequestParams,
  type DaemonGetDefaultSettingsResult,
  type DaemonGetDefaultSettingsRequestParams,
  type DaemonUpdateSessionSettingsRequestParams,
  type DaemonUpdateSessionSettingsFieldsParams,
  type DaemonUpdateSessionDefaultsRequestParams,
  type DaemonUpdateSessionDefaultsResult,
  type DaemonApplyUserPreferencesRequestParams,
  type DaemonApplyUserPreferencesResult,
  type DaemonGetUserPreferencesStateResult,
  type DaemonGetUserPreferencesStateRequestParams,
  type DaemonResolveUserPreferencesRequestParams,
  type DaemonResolveUserPreferencesResult,
  type DaemonListCustomModelsResult,
  type DaemonSyncConnectedModelProvidersResult,
  type DaemonUpsertCustomModelRequestParams,
  type DaemonUpsertCustomModelResult,
  type DaemonDeleteCustomModelRequestParams,
  type DaemonDeleteCustomModelResult,
  type DaemonTriggerUpdateResult,
  type DaemonDiskPressureResult,
  type DaemonReclaimDiskResult,
  type DaemonListListeningPortsResult,
  type DaemonGetMcpConfigResult,
  type DaemonGetMessageBlocksRequestParams,
  type DaemonGetMessageBlocksResult,
  type DaemonRequestPermissionResult,
  type DaemonListMcpRegistryResult,
  type DaemonListMcpServersResult,
  type DaemonListMcpToolsResult,
  type DaemonListSkillsRequestParams,
  type DaemonListSkillsResult,
  type DaemonSetSkillDisabledRequestParams,
  type DaemonSetSkillDisabledResult,
  type DaemonListCommandsResult,
  type DaemonListAvailablePluginsResult,
  type DaemonListInstalledPluginsResult,
  type DaemonInstallPluginResult,
  type DaemonUninstallPluginResult,
  type DaemonSetPluginEnabledResult,
  type DaemonUpdatePluginResult,
  type DaemonListMarketplacesResult,
  type DaemonAddMarketplaceResult,
  type DaemonAddMarketplaceRequestParams,
  type DaemonRemoveMarketplaceResult,
  type DaemonUpdateMarketplaceResult,
  type DaemonListAutomationsResult,
  type DaemonDispatchAutomationRunResult,
  type DaemonRunAutomationResult,
  type DaemonPauseAutomationResult,
  type DaemonResumeAutomationResult,
  type DaemonGetAutomationHistoryResult,
  type DaemonGetAutomationVisualResult,
  type DaemonCreateAutomationRequestParams,
  type DaemonCreateAutomationResult,
  type DaemonUpdateAutomationModelRequestParams,
  type DaemonUpdateAutomationModelResult,
  type DaemonUpdateAutomationPrivacyRequestParams,
  type DaemonUpdateAutomationPrivacyResult,
  type DaemonUpdateAutomationPromptRequestParams,
  type DaemonUpdateAutomationPromptResult,
  type DaemonUpdateAutomationScheduleRequestParams,
  type DaemonUpdateAutomationScheduleResult,
  type DaemonUpdateAutomationRequest,
  type DaemonUpdateAutomationResult,
  type DaemonRenameAutomationRequestParams,
  type DaemonRenameAutomationResult,
  type DaemonDeleteAutomationRequestParams,
  type DaemonDeleteAutomationResult,
  type DaemonForkAutomationRequestParams,
  type DaemonForkAutomationResult,
  type DaemonListCronsRequestParams,
  type DaemonListCronsResult,
  type DaemonCreateCronRequestParams,
  type DaemonCreateCronResult,
  type DaemonUpdateCronRequestParams,
  type DaemonUpdateCronResult,
  type DaemonDeleteCronRequestParams,
  type DaemonDeleteCronResult,
  type DaemonCreateSessionGoalRequestParams,
  type DaemonCreateSessionGoalResult,
  type DaemonCancelSessionGoalRequestParams,
  type DaemonCancelSessionGoalResult,
  type DaemonRemoveMcpServerRequest,
  type DaemonDesktopResult,
  type DaemonRelayGetStatusResult,
  type DaemonRelayStartResult,
  type DaemonRelayStopResult,
  type DaemonExecuteRewindRequest,
  type DaemonExecuteRewindResult,
  type DaemonGetContextBreakdownResult,
  type DaemonGetContextStatsResult,
  type DaemonGetSessionTurnOutcomeRequestParams,
  type DaemonGetSessionTurnOutcomeResult,
  type DaemonListToolsRequestParams,
  type DaemonListToolsResult,
  type DaemonCheckSessionCopyRequestParams,
  type DaemonCheckSessionCopyResult,
  type DaemonSendSessionRequestParams,
  type DaemonSendSessionResult,
  type DaemonKillBackgroundProcessResult,
  type DaemonClearAttentionRequestRequestParams,
  type DaemonClearAttentionRequestResult,
  type DaemonMessageReactionRequestParams,
  type DaemonMessageReactionResult,
  type DaemonGetProxyTokenResult,
  type DaemonGetWorkspaceFileContentRequestParams,
  type DaemonGetWorkspaceFileContentResult,
  type DaemonGetTranscriptMediaRequestParams,
  type DaemonGetTranscriptMediaResult,
  type DaemonListFilesRequestParams,
  type DaemonListFilesResult,
  type DaemonSearchFilesRequestParams,
  type DaemonResolveFileLinksRequestParams,
  type DaemonResolveFileLinksResult,
  type DaemonWriteWorkspaceFileContentRequestParams,
  type DaemonWriteWorkspaceFileContentResult,
  type DaemonListSharedFolderRequestParams,
  type DaemonListSharedFolderResult,
  type DaemonWriteSharedFolderFileRequestParams,
  type DaemonWriteSharedFolderFileResult,
  type DaemonDeleteSharedFolderEntryRequestParams,
  type DaemonDeleteSharedFolderEntryResult,
  type DaemonGetGitDiffFileContentsRequestParams,
  type DaemonGetGitDiffFileContentsResult,
  type DaemonPushCwdFileToUrlRequestParams,
  type DaemonPushCwdFileToUrlResult,
  type DaemonPullUrlToCwdFileRequestParams,
  type DaemonPullUrlToCwdFileResult,
  type DaemonResolvePullRequestStatusesRequestParams,
  type DaemonToggleMcpServerRequest,
  type DaemonUpdateMcpConfigResult,
  type DaemonUpdateMcpConfigRequestParams,
  type DaemonSubmitMcpAuthCodeRequest,
  type DaemonSubmitMcpAuthErrorRequest,
  type DaemonGetGitDiffRequestParams,
  type DaemonGetCheckoutMetadataRequestParams,
  type DaemonCheckoutGitBranchRequestParams,
  type DaemonValidateWorkingDirectoryResult,
  type DaemonCreatePRRequestParams,
  type DaemonGenerateSemanticDiffRequestParams,
  type DaemonStartPullRequestLayerManifestGenerationRequestParams,
  type McpSuccessResult,
  DAEMON_SESSION_MESSAGES_MAX_PAGE_SIZE,
  SessionLoadState,
  SessionSearchDocKind,
  MachineConnectionType,
  MachineType,
  DaemonDroidMethod,
  DaemonTerminalMethod,
  DaemonSessionNotFoundReason,
  SessionPresenceActivity,
} from '@factory/droid-sdk-core/protocol/daemon';
import { TerminalStatus } from '@factory/droid-sdk-core/protocol/daemon';
import {
  FACTORY_PROTOCOL_VERSION,
  DroidHookEventSchema,
  getDiscardedQueuedMessages,
  isHandBackCopyForOlderClients,
  SessionNotificationType,
  QueuePlacement,
  ResolveQueuedUserMessageAction,
  JSONRPC_VERSION,
  LEGACY_FACTORY_API_VERSION,
  AgentTurnCompletionReason,
  DroidErrorType,
  ToolConfirmationOutcome,
  DroidWorkingState,
  MissionState,
  ProgressLogEntryType,
  TaskInvocationStatus,
  TERMINAL_TASK_INVOCATION_STATUSES,
  decodeDisplayState,
  decodeWorkingState,
  type AskUserResult,
  type PickOptionsResult,
  type InitializeSessionResult,
  type LoadSessionResult,
  type SessionPage,
  type AddUserMessageParams as AddUserMessageRequestParams,
  type AddUserMessageResult,
  type ResolveQueuedUserMessageParams,
  type ResolveQueuedUserMessageResult,
  type InterruptSessionResult,
  type UpdateSessionSettingsResult,
  type ChildSessionSettledNotification,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  isMissionV2AgentSession,
  isMissionV2OrchestratorSession,
  type SessionTagsUpdate,
} from '@factory/droid-sdk-core/protocol/session';
import {
  FactoryDroidMessage,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  ClientType,
  WebSocketCloseCode,
  type BugReportSource,
  isProtocolVersionAtLeast,
  JsonRpcErrorCode,
  type JsonRpcMessage,
  RelayCloseCode,
} from '@factory/droid-sdk-core/protocol/shared';

import { getComputerSpanIdentity } from '../computer-connect-sli';
import {
  SESSION_REQUEST_TIMEOUT,
  STOP_DRAIN_PROTOCOL_VERSION,
} from '../constants';
import {
  createWebSocketDaemonClientFromConfig,
  getDaemonAuthenticationCredential,
  getDaemonClientSurface,
} from '../createWebSocketDaemonClient';
import {
  logError,
  logException,
  logInfo,
  logWarn,
  isAuthenticationError,
  OtelTracing,
  machineTypeToMachineConnectionType,
  buildUserMessageContentBlocks,
  getSubagentCallingMetadata,
  summarizeSessionToolUsage,
} from '../deps';
import {
  Metric,
  SpanAttribute,
  SpanName,
  ComputerConnectStartType,
  DaemonAuthenticationMode,
} from '../enums';
import {
  MetaError,
  PermissionNotFoundError,
  DaemonMethodUnsupportedError,
  JsonRpcRequestError as DaemonClientJsonRpcRequestError,
  RelayConnectionError,
  RequestTimeoutError as DaemonClientRequestTimeoutError,
  OperationCanceledError,
} from '../errors';
import { Metrics } from '../metrics';
import { ClientUiSurface } from '../telemetry-values';
import {
  createTakenOverLoadError,
  getSessionNotFoundReason,
  isTakenOverLoadError,
  raceWithAbort,
  waitForPeerClose,
} from '../utils';
import {
  classifyConnectError,
  classifyDaemonAuthenticateError,
  createConnectionFailure,
  failureReasonFromCloseCode,
} from './connection-failure';
import { isUsableConnectionStatus } from './connection-status';
import {
  CONNECTION_STATUS_WAIT_MS,
  INITIALIZE_SESSION_MAX_ATTEMPTS,
  SELF_RESUME_BACKOFF_FACTOR,
  SELF_RESUME_INITIAL_DELAY_MS,
  SELF_RESUME_MAX_ATTEMPTS,
  SELF_RESUME_MAX_DELAY_MS,
} from './constants';
import { MessageRouter } from './core/MessageRouter';
import { ReconnectionStrategy } from './core/ReconnectionStrategy';
import {
  ConnectionEvent,
  ConnectionFailureReason,
  DroidEvent,
  TransportState,
} from './enums';
import {
  ConnectionFailureError,
  SessionArchivedError,
  SessionNotFoundError,
  JsonRpcRequestError,
} from './errors';
import {
  isSameWorker,
  requestWorkerSessionId,
} from './handlers/PermissionRequestHandler';
import { InFlightUserMessageCustody } from './inFlightUserMessageCustody';
import { ConnectionLivenessMonitor } from './liveness-probe';
import {
  reconcileQueuedMessagesAfterLoad,
  resubmitQueuedMessages,
} from './queueLoadReconciliation';
import { SessionStateEvent } from './state/enums';
import { MultiMissionStateManager } from './state/MultiMissionStateManager';
import { MultiSessionStateManager } from './state/MultiSessionStateManager';
import {
  getQueuedUserMessageKindForQueuePlacement,
  pickQueuedRequestFields,
} from './state/queuedUserMessageHelpers';

import type {
  ComputerConnectSliRunContext,
  DaemonUpdateSessionSettingsParams,
  DispatchAdmission,
  IDaemonClient,
} from '../types';
import type { ActivityStore } from './activity/ActivityStore';
import type {
  PendingAskUserRequest,
  PendingPickOptionsRequest,
  PendingPermission,
  PromptIntakeContext,
  PromptResolutionContext,
  StoredPermissionAction,
} from './handlers/types';
import type { SessionStateManager } from './state/SessionStateManager';
import type {
  QueuedUserMessageState,
  SharedAskUserRequests,
  SharedPickOptionsRequests,
  SharedPendingUserActions,
  SharedPermissionRequests,
} from './state/types';
import type {
  ConnectionAttemptProgress,
  ConnectionStatus,
  DaemonAuthenticationCredential,
  DaemonInitializeSessionControllerParams,
  DaemonLoadSessionControllerParams,
  FactoryDaemonConfig,
  FactoryDroidEvents,
  MachineInfo,
  MissionStoreInterface,
  PollUntilConnectedOptions,
  SessionLoadReplayOptions,
  TerminalMetadata,
  LinkHealth,
} from './types';
import type {
  ListModelsOptions,
  ModelInfo,
} from '@factory/droid-sdk-core/protocol/models';

/**
 * Serialized message-window budget for display-projected loads. The daemon
 * always includes at least one message, so a single oversized message can
 * exceed it.
 */
const DISPLAY_WINDOW_MAX_BYTES = 48_000;

/**
 * Modestly wider serialized byte budget (2x initial window) for
 * display-projected history pages so each page still transfers and renders
 * fast while cutting backward-pagination round-trips in half.
 */
const DISPLAY_OLDER_PAGE_MAX_BYTES = 96_000;

function resolveStructuredOutputFormat(
  current: DaemonLoadSessionSpawnOptions,
  requested: Pick<DaemonLoadSessionSpawnOptions, 'structuredOutputFormat'>
): DaemonLoadSessionSpawnOptions['structuredOutputFormat'] {
  return requested.structuredOutputFormat === undefined
    ? current.structuredOutputFormat
    : requested.structuredOutputFormat;
}

/**
 * RPC methods exempt from the ensureSessionLoaded guard. Every other
 * session-scoped RPC routed through DaemonClient.sendRequest goes through
 * the guard. Without these exemptions the guard would either recurse (on
 * RPCs that themselves transition the session into Loaded) or trigger an
 * unnecessary load before operations that don't depend on the live droid
 * worker (terminals, plugins, session metadata). Entries are grouped by
 * exemption reason.
 *
 * Exported so the categorization test in DaemonSessionController.test.ts
 * can enforce that every protocol RPC method is explicitly classified.
 */
export const SKIP_ENSURE_LOADED: ReadonlySet<string> = new Set<string>([
  // Lifecycle: these RPCs themselves transition the session into Loaded.
  DaemonDroidMethod.LOAD_SESSION,
  DaemonDroidMethod.LOAD_SESSION_PAGE,
  DaemonDroidMethod.INITIALIZE_SESSION,
  // Closing: loading a session in order to close it is incoherent.
  DaemonDroidMethod.CLOSE_SESSION,
  // Interrupting: auto-loading a reaped session in order to interrupt it
  // resurrects the worker and replays its before the interrupt lands.
  DaemonDroidMethod.INTERRUPT_SESSION,
  // Answering: a prompt is pending only while its session is loaded, so
  // loading the session cannot make the answer apply; the daemon reports
  // not_pending instead.
  DaemonDroidMethod.ANSWER_ELICITATION,
  // Session metadata served from disk; no live worker required.
  DaemonDroidMethod.ARCHIVE_SESSION,
  DaemonDroidMethod.UNARCHIVE_SESSION,
  DaemonDroidMethod.RENAME_SESSION,
  // The orchestrator's agent records are read and written on disk; neither
  // may load the orchestrator.
  DaemonDroidMethod.GET_MISSION_AGENT_ROSTER,
  DaemonDroidMethod.RECORD_MISSION_AGENT_TITLE,
  // The Task ledger is read on disk, and observing must neither load the
  // session nor start a worker for it: it follows only one already running.
  DaemonDroidMethod.LIST_SUBAGENT_SESSION_IDS,
  DaemonDroidMethod.OBSERVE_SESSION,
  // Durable turn evidence is read from the transcript on disk. Loading the
  // session to read it would resurrect the worker the caller is trying to
  // avoid touching, and would make the read report on a live session instead
  // of the finished turn it asked about.
  DaemonDroidMethod.GET_SESSION_TURN_OUTCOME,
  // External session deliveries answer from the transcript on disk and open
  // the session on the daemon's own authority rather than through the
  // controller's client-side load guard.
  DaemonDroidMethod.ADMIT_SESSION_EVENT,
  // Hydrated blocks are read from the transcript on disk and only fill in
  // messages a load already delivered; no live worker is involved.
  DaemonDroidMethod.GET_MESSAGE_BLOCKS,
  // A check or a send reads the source transcript and checkout from disk,
  // and an import stages pieces for a session that does not exist until its
  // last piece.
  DaemonDroidMethod.CHECK_SESSION_COPY,
  DaemonDroidMethod.SEND_SESSION,
  DaemonDroidMethod.IMPORT_SESSION,
  // Terminal lifecycle is tracked by TerminalManager, independent of the
  // droid worker.
  DaemonTerminalMethod.CREATE,
  DaemonTerminalMethod.WRITE_DATA,
  DaemonTerminalMethod.RESIZE,
  DaemonTerminalMethod.CLOSE,
  DaemonTerminalMethod.LIST,
  // Plugin/marketplace operations are served by PluginMarketplaceManager;
  // sessionId is passed only for cwd resolution.
  DaemonDroidMethod.LIST_AVAILABLE_PLUGINS,
  DaemonDroidMethod.LIST_INSTALLED_PLUGINS,
  DaemonDroidMethod.INSTALL_PLUGIN,
  DaemonDroidMethod.UNINSTALL_PLUGIN,
  DaemonDroidMethod.SET_PLUGIN_ENABLED,
  DaemonDroidMethod.UPDATE_PLUGIN,
  DaemonDroidMethod.LIST_MARKETPLACES,
  DaemonDroidMethod.ADD_MARKETPLACE,
  DaemonDroidMethod.REMOVE_MARKETPLACE,
  DaemonDroidMethod.UPDATE_MARKETPLACE,
  // Automation-scoped; sessionId is optional and used only for telemetry.
  DaemonDroidMethod.GET_AUTOMATION_VISUAL,
  // Workspace file reads and writes use sessionId only for cwd resolution;
  // the daemon does not require a live worker to stat/read/write a file.
  DaemonDroidMethod.GET_WORKSPACE_FILE_CONTENT,
  DaemonDroidMethod.WRITE_WORKSPACE_FILE_CONTENT,
  // Embedded media is found in the transcript on disk and read from disk.
  DaemonDroidMethod.GET_TRANSCRIPT_MEDIA,
  // A workstream's shared folder is a directory the daemon finds from the
  // orchestrator's tags; no worker is involved.
  DaemonDroidMethod.LIST_SHARED_FOLDER,
  DaemonDroidMethod.WRITE_SHARED_FOLDER_FILE,
  DaemonDroidMethod.DELETE_SHARED_FOLDER_ENTRY,
  // Diff file reads likewise only need the session's cwd, and a reviewer
  // expanding a hunk on a finished session has no worker to wait for.
  DaemonDroidMethod.GET_GIT_DIFF_FILE_CONTENTS,
  // File links resolve against the persisted cwd and transcript, so opening a
  // link in an idle session must not wait on (or fail because of) worker
  // startup.
  DaemonDroidMethod.RESOLVE_FILE_LINKS,
  // Cron registry operations are durable control-plane mutations; they do not
  // depend on a live worker.
  DaemonDroidMethod.LIST_CRONS,
  DaemonDroidMethod.CREATE_CRON,
  DaemonDroidMethod.UPDATE_CRON,
  DaemonDroidMethod.DELETE_CRON,
  // Retired cron hold/resume requests are served as compatibility no-ops;
  // they must not load a session worker.
  DaemonDroidMethod.HOLD_SESSION_CRONS,
  DaemonDroidMethod.RESUME_SESSION_CRONS,
  // A goal lives with the worker the hosting daemon already runs; loading
  // the session to ask about one would start a host that has none.
  DaemonDroidMethod.CREATE_SESSION_GOAL,
  DaemonDroidMethod.CANCEL_SESSION_GOAL,
  // A session without a worker has no background processes left to stop, and
  // loading one would start a worker just to report that.
  DaemonDroidMethod.KILL_BACKGROUND_PROCESS,
]);

type ConnectionSetupOptions = {
  /**
   * Connect without waking the Computer: no `ensureRunning`, and a grant
   * minted with `skipWake`. A paused Computer then fails the attempt as
   * offline.
   */
  skipWake?: boolean;
};

type RespondToPermissionParams = {
  permissionId: string;
  /** Source recorded on the opening prompt of a client-started handoff. */
  specHandoffUserMessageSource?: AddUserMessageRequestParams['userMessageSource'];
} & DaemonRequestPermissionResult;

type ListFilesOptions = Partial<
  Pick<DaemonListFilesRequestParams, 'cwd' | 'showHidden'>
>;
type SearchFilesOptions = Pick<DaemonSearchFilesRequestParams, 'query'> &
  Partial<
    Pick<DaemonSearchFilesRequestParams, 'cwd' | 'maxResults' | 'showHidden'>
  >;
type ResolveFileLinksOptions = Omit<
  DaemonResolveFileLinksRequestParams,
  'sessionId'
>;

interface RespondToAskUserParams {
  requestId: string;
  sessionId: string;
  result: AskUserResult;
}

interface RespondToPickOptionsParams {
  requestId: string;
  sessionId: string;
  result: PickOptionsResult;
}

function taskInvocationStatusForCompletionReason(
  reason: AgentTurnCompletionReason
): TaskInvocationStatus {
  switch (reason) {
    case AgentTurnCompletionReason.Completed:
    case AgentTurnCompletionReason.SpecHandoff:
      return TaskInvocationStatus.Completed;
    case AgentTurnCompletionReason.Cancelled:
    case AgentTurnCompletionReason.ProcessExit:
      return TaskInvocationStatus.Cancelled;
    default:
      return TaskInvocationStatus.Failed;
  }
}

// The tool use a prompt asks about. A fork copies its source's tool-use ids,
// so only the id and the worker that asked name one prompt; a worker a relay
// left unnamed could be either.
interface PromptTool {
  toolId: string;
  workerSessionId: string | undefined;
}

/**
 * When a load's request went out: the archive report sequence then and, if
 * the client was not authenticated, the authentication it waited for, by the
 * count of authentications that made a connection usable.
 */
interface LoadDispatch {
  readonly seq: number;
  readonly beforeUsable?: number;
}

// What this client learns about a session's prompts since its load began; it
// can be newer than the worker's snapshot, so every snapshot write checks it.
interface LoadPromptEvidence {
  // Request ids PERMISSION_RESOLVED or an answer sent from here ended. An
  // answer buffered while the session is inactive does not count: the load
  // must still restore its prompt and replay it.
  endedRequestIds: Set<string>;
  // Request ids ASK_USER_RESOLVED reported since the load asked for a reply,
  // which yields to them. A page read after the report lists a request that
  // is pending again, so a load that asks for no reply keeps none.
  reportedResolvedRequestIds?: Set<string>;
  // The tool uses of those, and the ones a TOOL_RESULT ended.
  endedTools: PromptTool[];
  // Queued sets whose answer or dismissal this client sent. A live request
  // for the same tool call (the worker asking again after a failed record)
  // reopens it.
  answeredToolCallIds: Set<string>;
  // Request ids the worker issued live: pending whatever the snapshot omits.
  issuedRequestIds: Set<string>;
  // Live request id per tool, newest first. A snapshot request for that tool
  // under any other id is stale (a picker refresh reissues it) and would
  // supersede it.
  issuedTools: Array<PromptTool & { requestId: string }>;
  // The session closed or the controller was destroyed: no further writes.
  cancelled: boolean;
  // Settles this load's initial message-readiness gate when cancelled or superseded.
  settleMessagesLoaded?: (committed: boolean) => void;
  // The later load whose newer snapshot this load must not write over, and
  // when its request went out; this load resolves with its result.
  supersededBy?: { load: Promise<LoadSessionResult>; sent: LoadDispatch };
}

type SessionSettingsUpdateField =
  | 'modelId'
  | 'reasoningEffort'
  | 'interactionMode'
  | 'autonomyLevel'
  | 'specModeModelId'
  | 'specModeReasoningEffort'
  | 'missionSettings'
  | 'missionMachines'
  | 'enabledToolIds'
  | 'disabledToolIds'
  | 'compactionThresholdCheckEnabled'
  | 'fusion';
type SessionSettingsUpdateParams =
  | (Pick<DaemonUpdateSessionSettingsFieldsParams, SessionSettingsUpdateField> &
      SessionTagsUpdate)
  | Pick<
      Exclude<
        DaemonUpdateSessionSettingsRequestParams,
        DaemonUpdateSessionSettingsFieldsParams
      >,
      SessionSettingsUpdateField | 'tags' | 'tagPatch'
    >;

type ReloadedPermission = NonNullable<
  LoadSessionResult['pendingPermissions']
>[number];
type ReloadedAskUserRequest = NonNullable<
  LoadSessionResult['pendingAskUserRequests']
>[number];

/**
 * What a load read before it sent `load_session`. The reply can arrive after
 * notifications the agent sent later, so each entry keeps one field of a late
 * reply from replacing newer state.
 */
type LoadReplyGuards = {
  workingStateRevision: number;
  // Of the manager the load held, when it held one.
  idleActivityRevision: number | undefined;
  agentTurnCompletionRevision: number | undefined;
  backgroundProcessesRevision: number;
  queueSnapshotRevision: number;
  attentionRequestsRevision: number;
  messageReactionsRevision: number;
  availableModelsRevision: number;
  cachedMessageIds: ReadonlySet<string>;
};

/**
 * How a load's result reached this client. A page was read from the
 * session's notification stream, so it is newer than everything that stream
 * sent before it and its fields apply as read, all but the Task records,
 * which the stream announces ahead of. A reply needs its guards.
 */
type LoadArrival =
  | { page: SessionPage }
  | { reply: LoadSessionResult; guards: LoadReplyGuards };

type SubagentSummaryRevision = ReturnType<
  MultiSessionStateManager['captureSubagentInvocationSummaryRevision']
>;

/**
 * DaemonSessionController is the main client for WebSocket JSON-RPC communication
 * with the factory daemon server. It orchestrates all the components and provides
 * a clean API for session management.
 */
export class DaemonSessionController extends EventEmitter<FactoryDroidEvents> {
  private daemonClient: IDaemonClient;

  private messageRouter: MessageRouter;

  // Session-scoped prompt state (pending permissions, pending ask-user
  // requests, buffered answers) lives on the shared app-lifetime
  // MultiSessionStateManager, not on this per-connection controller, so it
  // survives controller teardown/recreation. These accessors keep call sites
  // unchanged.
  private get permissionHandler(): SharedPermissionRequests {
    return this.sessionStateManager.permissionRequests;
  }

  // Per-session permission subscribers. A subagent (child Task) permission is
  // fanned out to every subscribed session in its `associatedSessionIds`, so a
  // child's prompt surfaces on both the child and its parent.
  private sessionPermissionSubscribers = new Map<
    string,
    Set<(permission: PendingPermission) => void | Promise<void>>
  >();

  private get askUserHandler(): SharedAskUserRequests {
    return this.sessionStateManager.askUserRequests;
  }

  private get pickOptionsHandler(): SharedPickOptionsRequests {
    return this.sessionStateManager.pickOptionsRequests;
  }

  // Buffered prompt responses for inactive sessions.
  private get pendingUserActionStore(): SharedPendingUserActions {
    return this.sessionStateManager.pendingUserActions;
  }

  private get activity(): ActivityStore {
    return this.sessionStateManager.getActivityStore();
  }

  // Teardown hooks for this controller's listeners on the shared prompt
  // stores. The stores outlive the controller, so destroy() must detach
  // exactly this controller's listeners (removeAllListeners would detach
  // other controllers' too).
  private readonly promptStoreUnsubscribes: Array<() => void> = [];

  // Prompt-owning sessions interrupted specifically by transport loss. Unlike
  // daemon inactivity, their first reconnect snapshot can transiently omit a
  // still-pending prompt while the worker is being restored.
  private transportInterruptedPromptSessions = new Set<string>();

  // Prompts a session's first reconnect snapshot omitted, kept for one
  // snapshot. While the entry exists the session stays in the inactive
  // response path, so an answer is buffered and replayed against the worker's
  // restored request id rather than sent to a stale pre-disconnect id.
  private reconnectSnapshotOmittedPromptIds = new Map<string, Set<string>>();

  // Whether a session's worker is paused (buffer responses) and the spawn
  // options replayed on self-resume both describe the *session*, not this
  // connection, so they live on the shared app-lifetime
  // MultiSessionStateManager and survive controller teardown/recreation.

  // Sessions with a self-resume loadSession already in flight, each with the
  // one cancellable lifetime its attempts and backoffs share. Stays on this
  // controller: it dedupes an in-flight RPC/retry loop on this connection's
  // daemonClient, not session state.
  private selfResumeInFlight = new Map<string, LoadPromptEvidence>();

  // Sent prompts the daemon has not answered yet. Stays on this controller:
  // it tracks this connection's requests, not session state.
  private readonly inFlightUserMessages = new InFlightUserMessageCustody();

  // Prompts this client sent, until the daemon delivers or hands them back.
  // Every member of a shared session gets the same hand-back notice, and a
  // prompt sent while idle leaves no queued or optimistic entry to show it
  // was this client's once the daemon acknowledges it.
  private submittedPromptRequestIds = new Set<string>();

  private pendingChildSessionHydrations = new Set<string>();

  private trackedChildSessionIds = new Set<string>();

  private childSessionAttachmentGeneration = new Map<string, number>();

  private connectionGeneration = 0;

  /**
   * How many authentications made a connection usable, of a new connection
   * or of the same one after a logout, and the archive report sequence when
   * the last one did.
   */
  private usable = { count: 0, seq: 0 };

  private lastConnectionId: string | null = null;

  private lastTransportClose: LinkHealth['lastClose'];

  /**
   * In-flight loadSession promises keyed by sessionId. ensureSessionLoaded
   * awaits the tracked promise so concurrent guarded RPCs are gated on a
   * single load instead of racing against a session in `Loading` state.
   */
  private sessionLoadInFlight = new Map<string, Promise<unknown>>();

  // Overlapping loads and self-resume loops each keep their own lifetime.
  private loadPromptEvidence = new Map<string, Set<LoadPromptEvidence>>();

  /**
   * The loads waiting for their page, by the request id the page names. Each
   * takes its page in the step that reads it from the notification stream.
   */
  private readonly pageTakers = new Map<string, (page: SessionPage) => void>();

  /**
   * Tracks the initial message-window commit phase of an in-flight
   * `loadSession` so history pagination can proceed once the newest page and
   * `olderMessagesCursor` land, without waiting on post-load chores such as
   * `terminal.list`.
   */
  private sessionMessagesLoadInFlight = new Map<
    string,
    {
      promise: Promise<boolean>;
      settle: (committed: boolean) => void;
    }
  >();

  private sessionStateManager: MultiSessionStateManager;

  private missionStateManager: MultiMissionStateManager | null;

  private reconnectionStrategy: ReconnectionStrategy;

  private config: FactoryDaemonConfig;

  private connectAttemptContext: ComputerConnectSliRunContext | null = null;

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  /**
   * Pending automatic fresh-handshake reconnect scheduled after a retryable
   * secure-channel failure (local failure, handshake failure, or first
   * peer/record violation). Carries the tracker's capped backoff delay.
   */
  private pendingSecureAutoReconnect: { delayMs: number } | null = null;

  private delegatedReconnectAbort: AbortController | null = null;

  private isReconnecting = false;

  private hasEverConnected = false;

  /** Tracks whether doEstablishConnection is actively polling (used for diagnostics) */
  private isPolling = false;

  private pendingConnection: Promise<boolean> | null = null;

  /** The {@link establishUsableConnection} setup in flight, which others join. */
  private establishInFlight: Promise<void> | null = null;

  /**
   * In-flight background dial owned by {@link attemptSecureReconnect}. Kept
   * separate from {@link pendingConnection} so a foreground
   * {@link pollUntilConnected} waits for it abort-aware and falls through to
   * {@link doEstablishConnection} (with `ensureRunning` / polling) if that
   * background dial fails.
   */
  private pendingSecureReconnect: Promise<boolean> | null = null;

  private _isAuthenticated = false;

  private lastConnectionFailure: ConnectionFailureError | null = null;

  /**
   * `lastConnectionFailure` as the current connection opened. A failure still
   * identical to it was recorded for an earlier connection, not this one.
   */
  private failureBeforeConnectionOpen: ConnectionFailureError | null = null;

  private manuallyDisconnected = false;

  /** Ends each {@link waitForPeerClose} in progress. */
  private readonly peerCloseWaits = new Set<() => void>();

  private destroyed = false;

  private authenticationPromise: Promise<void> | null = null;

  private machineInfo: MachineInfo | null = null;

  /** Opens the read-only connection of {@link readTranscriptsDuringWake}. */
  private readonly createReadClient: (() => IDaemonClient) | undefined;

  /** Ends each {@link readTranscriptsDuringWake} scheduled or in progress. */
  private readonly wakeReadEnds = new Set<() => void>();

  private readonly livenessMonitor: ConnectionLivenessMonitor;

  constructor(params: {
    sessionStateManager: MultiSessionStateManager;
    config: FactoryDaemonConfig;
    daemonClient?: IDaemonClient;
    missionStateManager?: MultiMissionStateManager;
    /**
     * Creates another client for this machine, with the same transport and
     * credentials as `daemonClient`. Without it, a managed computer's
     * transcripts show only once its wake finishes.
     */
    createReadClient?: () => IDaemonClient;
  }) {
    super();

    const {
      sessionStateManager,
      config,
      daemonClient,
      missionStateManager,
      createReadClient,
    } = params;

    // Initialize config with defaults
    this.config = config;
    this.createReadClient = createReadClient;

    // Use the provided client or preserve the default WebSocket behavior for
    // direct controller consumers.
    this.daemonClient =
      daemonClient ?? createWebSocketDaemonClientFromConfig(config);

    this.messageRouter = new MessageRouter({
      emitReceiveSpans: config.clientType !== 'cli',
    });
    this.livenessMonitor = new ConnectionLivenessMonitor({
      daemonClient: this.daemonClient,
      machineId: this.config.machineId,
      getSharedSessionId: () => this.config.sharedSessionId,
      isUsable: () => this.isFullyConnected(),
      isManuallyDisconnected: () => this.manuallyDisconnected,
      getConnectionGeneration: () => this.connectionGeneration,
      getConnectionId: () =>
        this.lastConnectionId ?? this.getConnectionId() ?? undefined,
      onHeartbeatTimeout: () => {
        this.lastConnectionFailure = createConnectionFailure(
          ConnectionFailureReason.HeartbeatTimeout
        );
      },
      onFallbackClose: (code, reason) => {
        this.handleConnectionClose(code, reason);
      },
    });
    this.sessionStateManager = sessionStateManager;
    this.missionStateManager = missionStateManager ?? null;
    const reconnectDelegated =
      config.machineType === MachineType.Local
        ? (config.reconnectDelegated ?? false)
        : false;
    this.reconnectionStrategy = new ReconnectionStrategy(
      this.config.maxReconnectAttempts,
      this.config.reconnectInterval,
      this.config.maxReconnectDelay,
      this.config.reconnectBackoffFactor,
      reconnectDelegated
    );

    this.daemonClient.setBeforeRequest?.(async (sessionId, method) => {
      if (SKIP_ENSURE_LOADED.has(method)) return;
      await this.ensureSessionLoaded(sessionId);
      if (method === DaemonDroidMethod.ADD_USER_MESSAGE) {
        this.assertMessageSendingAllowed(sessionId);
      }
    });

    this.setupEventHandlers();
  }

  /**
   * Get the client type from config, defaulting to 'web'.
   */
  private getClientType(): 'desktop' | 'web' | 'cli' | 'sdk' | 'ios' {
    return this.config.clientType ?? 'web';
  }

  /**
   * The read params that display-project loads and history pages. Only the
   * web and desktop transcripts hydrate elided blocks, and a local daemon has
   * no slow link to save, so CLI, SDK, and Local machines keep full messages.
   */
  private getDisplayReadParams(maxBytes = DISPLAY_WINDOW_MAX_BYTES): {
    display?: true;
    maxBytes?: number;
  } {
    const clientType = this.getClientType();
    return this.config.machineType !== MachineType.Local &&
      (clientType === 'web' || clientType === 'desktop')
      ? { display: true, maxBytes }
      : {};
  }

  /**
   * Get the current client interaction surface for RPC requests.
   * Uses injectable clientType from config instead of checking window.electronAPI.
   */
  private getClientSurface(): ClientUiSurface {
    return getDaemonClientSurface(this.getClientType());
  }

  async withConnectAttemptContext<T>(
    context: ComputerConnectSliRunContext,
    fn: () => Promise<T>
  ): Promise<T> {
    const previous = this.connectAttemptContext;
    this.connectAttemptContext = context;
    try {
      return await fn();
    } finally {
      this.connectAttemptContext = previous;
    }
  }

  private getFactoryClientType(): ClientType {
    return {
      desktop: ClientType.WebDesktop,
      cli: ClientType.CLI,
      sdk: ClientType.SDK,
      web: ClientType.WebApp,
      ios: ClientType.Ios,
    }[this.getClientType()];
  }

  /**
   * Get the mission store for a session.
   * Uses injectable getMissionStore from config if provided.
   */
  private getMissionStoreForSession(
    sessionId: string
  ): MissionStoreInterface | null {
    if (this.config.getMissionStore) {
      return this.config.getMissionStore(sessionId);
    }
    return null;
  }

  /**
   * Non-creating mission store lookup for notifications that fire on every
   * session (e.g. token usage). Falls back to the creating lookup when the
   * transport does not provide getMissionStoreIfKnown.
   */
  private getMissionStoreForSessionIfKnown(
    sessionId: string
  ): MissionStoreInterface | null {
    if (this.config.getMissionStoreIfKnown) {
      return this.config.getMissionStoreIfKnown(sessionId);
    }
    return this.getMissionStoreForSession(sessionId);
  }

  private static readonly CONNECTION_POLL_INTERVAL_MS = 1000;

  private static readonly DELEGATED_RECONNECT_MAX_POLL_ATTEMPTS = 30;

  /**
   * Minimum extra attempts granted for authentication once the WebSocket
   * connects for the first time. Prevents the poll budget from being
   * exhausted entirely on connection failures (e.g., cloud workspace boot),
   * leaving no room for auth to succeed.
   */
  private static readonly MIN_AUTH_ATTEMPTS_AFTER_CONNECT = 3;

  /**
   * Wall-clock cap on how long pre-spawn failures ({@link
   * ConnectionFailureReason.DaemonNotSpawned}) are exempt from the counted
   * attempt budget. On desktop, the renderer can start polling seconds
   * before the main process spawns the daemon child (spawn waits on the
   * shell-env load); those attempts would otherwise exhaust the budget
   * before the daemon even exists. Past this cap they count normally so the
   * loop stays bounded.
   */
  private static readonly PRE_SPAWN_MAX_WAIT_MS = 120_000;

  /**
   * Wait for connection by polling until connected.
   * If a connection attempt is already in progress, returns the pending promise.
   * @returns true if connected successfully, false if max attempts reached
   */
  async pollUntilConnected(
    options: PollUntilConnectedOptions
  ): Promise<boolean> {
    this.assertConnectionAttemptActive();
    // Already usable - nothing to do.
    if (this.isFullyConnected()) {
      return true;
    }

    // If connection attempt already in progress, return the pending promise.
    // Caller-supplied loop options are honored only by the call that owns the
    // in-flight loop; joiners share its lifetime.
    if (this.pendingConnection) {
      return this.pendingConnection;
    }

    // Start new connection attempt. Setting pendingConnection around any wait
    // on an in-flight background secure reconnect coalesces concurrent
    // foreground callers and signals attemptSecureReconnect's catch block not
    // to arm a duplicate background timer if that dial fails.
    this.pendingConnection = (async () => {
      if (this.pendingSecureReconnect) {
        const connected = await raceWithAbort(
          this.pendingSecureReconnect,
          options.signal
        );
        this.assertConnectionAttemptActive(options.signal);
        if (connected && this.isFullyConnected()) {
          return true;
        }
      }
      return await this.doEstablishConnection(options);
    })();

    try {
      return await this.pendingConnection;
    } finally {
      this.pendingConnection = null;
    }
  }

  /**
   * Whether a connection attempt is in flight, which {@link pollUntilConnected}
   * joins instead of starting another.
   */
  hasPendingConnection(): boolean {
    return (
      this.pendingConnection !== null || this.pendingSecureReconnect !== null
    );
  }

  private async doEstablishConnection({
    maxAttempts,
    signal,
    preConnectionAttempt,
    stopOnRetryableErrors,
  }: PollUntilConnectedOptions): Promise<boolean> {
    logInfo('[Daemon] Waiting for connection', {
      machineId: this.config.machineId,
      numTurns: maxAttempts,
    });

    if (this.reconnectTimer !== null) {
      this.clearReconnectTimer();
      this.isReconnecting = false;
    }
    this.pendingSecureAutoReconnect = null;
    this.isPolling = true;
    const loopStartMs = Date.now();
    let uncountedPreSpawnAttempts = 0;
    let hasLoggedPreSpawnFailure = false;
    try {
      let effectiveMax = maxAttempts;
      let attempt = 0;

      while (attempt < effectiveMax) {
        this.assertConnectionAttemptActive(signal);
        this.notifyPollAttempt(preConnectionAttempt, {
          attempt: attempt + 1,
          maxAttempts: effectiveMax,
        });
        const hadConnected = this.hasEverConnected;

        try {
          await this.attemptInitialConnection(signal);
          this.assertConnectionAttemptActive(signal);
          // The connection reached a usable state: record the time-to-ready
          // instant on the enclosing computer-connect SLI episode so the
          // readiness/polling tail can be measured independently of the
          // connection's total lifetime.
          // Like poll-progress observers, readiness observers cannot consume
          // the connection budget or reject an already usable connection.
          void (async () => this.connectAttemptContext?.markReady?.())().catch(
            (error) => {
              logWarn('[Daemon] Session controller markReady callback failed', {
                machineId: this.config.machineId,
                cause: error,
              });
            }
          );
          return true;
        } catch (error) {
          this.assertConnectionAttemptActive(signal);
          const isPreSpawnFailure =
            error instanceof ConnectionFailureError &&
            error.reason === ConnectionFailureReason.DaemonNotSpawned;
          // Pre-spawn failures repeat identically every poll for up to
          // PRE_SPAWN_MAX_WAIT_MS (~120 enriched warns per loop), so only
          // the first one is logged; the terminal "Connection attempts
          // reached max" log carries the count via uncountedPreSpawnAttempts.
          if (!isPreSpawnFailure || !hasLoggedPreSpawnFailure) {
            logWarn('[Daemon] Initial connection attempt failed', {
              cause: error,
            });
          }
          if (isPreSpawnFailure) {
            hasLoggedPreSpawnFailure = true;
          }
          let countsTowardBudget = true;
          let nextPollDelayMs =
            DaemonSessionController.CONNECTION_POLL_INTERVAL_MS;
          if (error instanceof ConnectionFailureError) {
            this.lastConnectionFailure = error;
            if (
              !error.retryable ||
              stopOnRetryableErrors?.includes(error.reason)
            ) {
              break;
            }
            if (
              (error.reason === ConnectionFailureReason.SecureLocalFailure ||
                error.reason ===
                  ConnectionFailureReason.SecureHandshakeFailed) &&
              error.originalError instanceof RelayConnectionError
            ) {
              if (error.originalError.retryDelayMs === undefined) {
                // Respect the secure tracker's automatic retry cap while
                // leaving lastConnectionFailure.retryable === true for explicit
                // user retries.
                break;
              }
              nextPollDelayMs = error.originalError.retryDelayMs;
            }
            // Pre-spawn failures are free (only the desktop IPC transport
            // ever throws this reason), bounded by the wall-clock cap so the
            // loop can't spin forever if the daemon never spawns.
            if (
              error.reason === ConnectionFailureReason.DaemonNotSpawned &&
              Date.now() - loopStartMs <
                DaemonSessionController.PRE_SPAWN_MAX_WAIT_MS
            ) {
              countsTowardBudget = false;
              uncountedPreSpawnAttempts++;
            }
          }

          // When the WebSocket connects for the first time but auth fails,
          // ensure enough remaining attempts for authentication to succeed.
          // This prevents the entire poll budget from being consumed by
          // connection failures (e.g., cloud workspace still booting).
          if (!hadConnected && this.hasEverConnected) {
            const remaining = effectiveMax - attempt - 1;
            if (
              remaining <
              DaemonSessionController.MIN_AUTH_ATTEMPTS_AFTER_CONNECT
            ) {
              effectiveMax =
                attempt +
                1 +
                DaemonSessionController.MIN_AUTH_ATTEMPTS_AFTER_CONNECT;
              logInfo(
                '[Daemon] Connection established, extending poll budget for auth',
                {
                  machineId: this.config.machineId,
                  attempt,
                  limit: effectiveMax,
                }
              );
            }
          }

          if (countsTowardBudget) {
            attempt++;
          }

          // Wait before next attempt (skip once the budget is exhausted). Bail
          // early if the caller aborts mid-sleep.
          if (attempt < effectiveMax) {
            await new Promise<void>((resolve, reject) => {
              let handle: ReturnType<typeof setTimeout>;
              const onAbort = () => {
                clearTimeout(handle);
                reject(new MetaError('pollUntilConnected aborted'));
              };
              handle = setTimeout(() => {
                signal?.removeEventListener('abort', onAbort);
                resolve();
              }, nextPollDelayMs);
              if (signal?.aborted) {
                clearTimeout(handle);
                reject(new MetaError('pollUntilConnected aborted'));
                return;
              }
              signal?.addEventListener('abort', onAbort, { once: true });
            });
          }
        }
      }
    } finally {
      this.isPolling = false;
    }

    logInfo('[Daemon] Connection attempts reached max', {
      machineId: this.config.machineId,
      numTurns: maxAttempts,
      durationMs: Date.now() - loopStartMs,
      uncountedPreSpawnAttempts,
    });
    this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());
    return false;
  }

  /**
   * Invoke the caller-supplied poll progress callback without letting it
   * disturb the connection loop. Callback failures (synchronous throws, and
   * rejections from async callbacks assignable to `() => void`) are observed
   * here and logged; the polling loop, the shared pending-connection promise,
   * and any joiners awaiting it are never affected.
   */
  private notifyPollAttempt(
    preConnectionAttempt:
      | ((progress: ConnectionAttemptProgress) => void)
      | undefined,
    progress: ConnectionAttemptProgress
  ): void {
    if (!preConnectionAttempt) {
      return;
    }
    // The async wrapper converts synchronous throws into rejections so both
    // failure modes land in the single catch below.
    void (async () => preConnectionAttempt(progress))().catch((error) => {
      logWarn(
        '[Daemon] pollUntilConnected preConnectionAttempt callback failed',
        {
          machineId: this.config.machineId,
          cause: error,
        }
      );
    });
  }

  /**
   * Attempt initial connection.
   * Throws ConnectionFailureError on failure without retries.
   * No-op if the connection is already usable.
   */
  async attemptInitialConnection(signal?: AbortSignal): Promise<void> {
    await this.establishUsableConnection(signal);
  }

  private assertConnectionAttemptActive(signal?: AbortSignal): void {
    if (this.destroyed) {
      throw new MetaError('Daemon session controller has been destroyed', {
        machineId: this.config.machineId,
      });
    }
    if (signal?.aborted) {
      throw new MetaError('pollUntilConnected aborted');
    }
  }

  /**
   * Bring the connection to a usable state. Throws ConnectionFailureError if
   * it cannot.
   *
   * An open-but-unauthenticated socket is repaired by authenticating in place,
   * not by reconnecting: `WebSocketConnection.doConnect` throws on a socket
   * that is already OPEN. `autoAuthenticate` disconnects on failure, so the
   * next attempt takes the full connect path.
   */
  private async establishUsableConnection(
    signal?: AbortSignal,
    options: ConnectionSetupOptions = {}
  ): Promise<void> {
    this.assertConnectionAttemptActive(signal);
    if (this.isFullyConnected()) {
      return;
    }
    // Two setups on one socket race: the one whose authentication fails
    // disconnects the socket the other just authenticated. An automatic
    // reconnect and a foreground poll therefore share one setup.
    if (this.establishInFlight) {
      await this.establishInFlight;
      this.assertConnectionAttemptActive(signal);
      return;
    }
    const setup = this.runConnectionSetup(signal, options);
    this.establishInFlight = setup;
    try {
      await setup;
    } finally {
      if (this.establishInFlight === setup) {
        this.establishInFlight = null;
      }
    }
  }

  private async runConnectionSetup(
    signal: AbortSignal | undefined,
    options: ConnectionSetupOptions
  ): Promise<void> {
    if (this.daemonClient.isConnected()) {
      await this.daemonClient.holdRequestsDuringSetup(async () => {
        // The transport is already open, so the daemon is demonstrably up: this
        // path only re-authenticates in place rather than booting or
        // reconnecting a computer. Label it warm so a
        // connected-but-unauthenticated computer reconnect doesn't emit
        // startType-null SLI rows (mirrors the fast-path and unmanaged/BYOM
        // classifications in connectAndAuthenticate).
        if (this.config.machineType === MachineType.Computer) {
          this.connectAttemptContext?.setStartType(
            ComputerConnectStartType.Warm
          );
        }
        this.startEarlyLoads();
        await this.autoAuthenticate(options);
        this.assertConnectionAttemptActive(signal);
      });
      return;
    }
    await this.connectAndAuthenticate(signal, options);
  }

  /**
   * Single path for establishing a WebSocket connection and authenticating.
   * Wraps connect errors as ConnectionFailureError(DaemonUnreachable) and delegates
   * authentication to autoAuthenticate which throws ConnectionFailureError directly.
   * Used by both initial connection and reconnection paths.
   */
  private async connectAndAuthenticate(
    signal?: AbortSignal,
    options: ConnectionSetupOptions = {}
  ): Promise<void> {
    this.assertConnectionAttemptActive(signal);
    // For managed computers, ensure the sandbox is running before connecting.
    // Kept outside the request hold below, so requests made while the sandbox
    // starts fail fast as not connected instead of waiting on a cold start.
    // In-place fresh-handshake secure retries pass skipWake so they never wake
    // a hibernated sandbox.
    if (
      this.config.machineType === MachineType.Computer &&
      this.config.isManaged &&
      !options.skipWake
    ) {
      const { ensureRunning } = this.config;
      try {
        const { wasRestarted } = await OtelTracing.trace(
          SpanName.COMPUTER_ENSURE_RUNNING,
          async (span) => {
            const result = await this.preconnectDuringWake(
              ensureRunning(),
              signal
            );
            span.setAttributes({
              [SpanAttribute.FACTORY_COMPUTER_CONNECT_START_TYPE]:
                result.wasRestarted
                  ? ComputerConnectStartType.Cold
                  : ComputerConnectStartType.Warm,
            });
            return result;
          },
          {
            attributes: {
              ...getComputerSpanIdentity({
                computerId: this.config.computerId ?? this.config.machineId,
                provider: this.config.providerType,
              }),
              [SpanAttribute.FACTORY_CLIENT_SURFACE]: this.getClientSurface(),
            },
          }
        );
        this.connectAttemptContext?.setStartType(
          wasRestarted
            ? ComputerConnectStartType.Cold
            : ComputerConnectStartType.Warm
        );
      } catch (error) {
        throw classifyConnectError(error);
      }
    } else if (this.config.machineType === MachineType.Computer) {
      // Unmanaged (BYOM) computers are never woken by Factory, and a skipWake
      // connect never wakes one, so the connect attaches to the machine as-is;
      // label it warm so its terminal outcome still carries a startType
      // (mirrors the backend internal connect path).
      this.connectAttemptContext?.setStartType(ComputerConnectStartType.Warm);
    }

    try {
      // A canceled warmup may still resolve. Never dial a removed controller.
      this.assertConnectionAttemptActive(signal);

      // The transport reports connected once its socket opens, before the
      // relay handshake (inside connect()) and daemon authentication finish.
      // Hold requests across both so none reaches a relay that drops it or a
      // daemon that refuses it. Each held request waits at most its own
      // timeout.
      await this.daemonClient.holdRequestsDuringSetup(async () => {
        this.startEarlyLoads();
        // connect() handles WebSocket open + relay auth (via transport config).
        try {
          await this.daemonClient.connect(this.config.url);
          this.assertConnectionAttemptActive(signal);
          this.lastConnectionId = this.daemonClient.getConnectionId();
          this.livenessMonitor.onConnectionOpened();
        } catch (error) {
          throw classifyConnectError(error);
        }

        logInfo('[Daemon] Initial connection established', {
          machineId: this.config.machineId,
          connectionId: this.lastConnectionId ?? undefined,
        });

        await this.autoAuthenticate(options);
        this.assertConnectionAttemptActive(signal);
      });
    } catch (error) {
      // A wake's relay dial waits for connect() to adopt it; one the attempt
      // never reached is dropped here. A no-op once adopted.
      this.daemonClient.cancelPreconnect?.();
      throw error;
    }
  }

  /**
   * Dials the relay while `wake` runs, so the relay authorizes the client
   * meanwhile and admits it once the daemon attaches; the connect that
   * follows adopts the dial. A wake that settles before the next macrotask
   * (a computer known to be running) leaves the connect to dial as usual. The
   * dial is dropped if the wake fails or the attempt is aborted. Alongside
   * it, {@link readTranscriptsDuringWake} reads the transcripts the UI waits on.
   */
  private async preconnectDuringWake<T>(
    wake: Promise<T>,
    signal?: AbortSignal
  ): Promise<T> {
    const cancel = () => this.daemonClient.cancelPreconnect?.();
    // Ends the read if the wake fails or the controller disconnects, also
    // before the timer starts it.
    const readEnd = new AbortController();
    const endRead = () => readEnd.abort();
    this.wakeReadEnds.add(endRead);
    const timer = setTimeout(() => {
      if (this.destroyed || signal?.aborted) return;
      this.daemonClient.preconnect?.(this.config.url);
      this.readTranscriptsDuringWake([readEnd.signal, signal]);
    }, 0);
    signal?.addEventListener('abort', cancel, { once: true });
    try {
      return await wake;
    } catch (error) {
      cancel();
      endRead();
      throw error;
    } finally {
      clearTimeout(timer);
      this.wakeReadEnds.delete(endRead);
      signal?.removeEventListener('abort', cancel);
    }
  }

  /**
   * Reads the newest page of each transcript the UI waits on over a second,
   * read-only connection while the computer wakes, and shows it before the
   * session loads. A resumed daemon redials the relay while the wake is
   * still refreshing Git credentials, and it serves this read from disk
   * without starting the session, so the transcript can show seconds before
   * the connection is ready. The connection passes the same relay and daemon
   * authentication as the main one and sends nothing but the reads. The
   * sessions stay Loading, so messages sent meanwhile wait for their load.
   *
   * Reads the sessions requested when the relay admits the connection, and
   * then any requested while earlier reads were out. Stages each page as it
   * lands. Skips a session that already shows a transcript (its own
   * messages, or a cloud or cached copy a view offered), and drops a page
   * that lands after the session's load started or the view stopped
   * waiting. Ends, closing the connection, once the reads settle or any of
   * `signals` aborts (the wake failed or the controller disconnected, the
   * attempt was aborted), or when the controller disconnects.
   */
  private readTranscriptsDuringWake(
    signals: readonly (AbortSignal | undefined)[]
  ): void {
    const { createReadClient } = this;
    // Act-as and shared-session grants scope a connection to another
    // principal; those sessions wait for the main connection.
    if (
      !createReadClient ||
      signals.some((signal) => signal?.aborted) ||
      this.isSharedSessionConnection() ||
      this.config.getActAsGrant !== undefined ||
      this.getSessionIdsAwaitingTranscript().length === 0
    ) {
      return;
    }
    const client = createReadClient();
    // Only a client of its own is a second connection.
    if (client === this.daemonClient) return;

    const lifetime = new AbortController();
    const end = () => lifetime.abort();
    lifetime.signal.addEventListener('abort', () => client.destroy(), {
      once: true,
    });
    for (const signal of signals) {
      signal?.addEventListener('abort', end, { once: true });
    }
    this.wakeReadEnds.add(end);
    const startedAt = Date.now();
    const readSessionIds = new Set<string>();
    let stagedCount = 0;
    let failedCount = 0;
    /** Reads each newly awaited transcript, staging its page as it lands. */
    const readNewlyAwaited = (): Promise<void>[] =>
      this.getSessionIdsAwaitingTranscript()
        .filter((sessionId) => !readSessionIds.has(sessionId))
        .map((sessionId) => {
          readSessionIds.add(sessionId);
          return client
            .getSessionMessages(
              {
                sessionId,
                limit: DAEMON_SESSION_MESSAGES_MAX_PAGE_SIZE,
                ...this.getDisplayReadParams(),
              },
              { skipBeforeRequest: true }
            )
            .then(
              (page) => {
                if (
                  lifetime.signal.aborted ||
                  !this.isAwaitingTranscript(sessionId)
                ) {
                  return;
                }
                // Pages are newest first.
                const messages = [...page.messages].reverse();
                if (
                  messages.length > 0 &&
                  this.sessionStateManager.loadOptimisticMessages(
                    sessionId,
                    this.config.machineId,
                    messages,
                    { hasOlderMessages: page.hasMore }
                  )
                ) {
                  stagedCount += 1;
                }
              },
              (error: unknown) => {
                if (lifetime.signal.aborted) return;
                failedCount += 1;
                // The session's load still delivers the transcript.
                logWarn('[Daemon] Wake transcript page read failed', {
                  machineId: this.config.machineId,
                  sessionId,
                  cause: error,
                });
              }
            );
        });

    void (async () => {
      try {
        const credential = await getDaemonAuthenticationCredential(this.config);
        if (!credential || lifetime.signal.aborted) return;
        let reads: Promise<void>[] = [];
        await client.holdRequestsDuringSetup(async () => {
          client.preconnect?.(this.config.url);
          await client.connect(this.config.url);
          // Picked once admitted, so a view opened while the relay held the
          // dial is read too. Sent before authenticating, so each read rides
          // its flight.
          reads = readNewlyAwaited();
          if (reads.length === 0) return;
          await client.authenticate(
            this.buildAuthenticateParams(client, credential, {})
          );
        });
        while (reads.length > 0 && !lifetime.signal.aborted) {
          await Promise.all(reads);
          reads = lifetime.signal.aborted ? [] : readNewlyAwaited();
        }
        logInfo('[Daemon] Transcripts read while the computer wakes', {
          machineId: this.config.machineId,
          requestedCount: readSessionIds.size,
          stagedCount,
          failedCount,
          durationMs: Date.now() - startedAt,
        });
      } catch (error) {
        if (lifetime.signal.aborted) return;
        // The session's load still delivers the transcript.
        logWarn('[Daemon] Transcript read while the computer wakes failed', {
          machineId: this.config.machineId,
          durationMs: Date.now() - startedAt,
          cause: error,
        });
      } finally {
        end();
        for (const signal of signals) {
          signal?.removeEventListener('abort', end);
        }
        this.wakeReadEnds.delete(end);
      }
    })();
  }

  /** The sessions for which {@link isAwaitingTranscript} holds. */
  private getSessionIdsAwaitingTranscript(): string[] {
    return this.sessionStateManager
      .peekSessionLoadRequests(this.config.machineId)
      .map(({ sessionId }) => sessionId)
      .filter((sessionId) => this.canStageWakeTranscript(sessionId));
  }

  /**
   * Whether a wake read may still stage the session's transcript: a view
   * requested its load of this machine and {@link canStageWakeTranscript}
   * holds.
   */
  private isAwaitingTranscript(sessionId: string): boolean {
    return (
      this.canStageWakeTranscript(sessionId) &&
      this.sessionStateManager
        .peekSessionLoadRequests(this.config.machineId)
        .some((request) => request.sessionId === sessionId)
    );
  }

  /**
   * The session's load has not started and it shows no transcript yet. A
   * started load counts the rows already in the store as cached history, so
   * it would merge a page staged afterwards as live arrivals.
   */
  private canStageWakeTranscript(sessionId: string): boolean {
    return (
      !this.isSessionLoadInFlight(sessionId) &&
      !this.sessionStateManager.hasTranscript(sessionId)
    );
  }

  /**
   * Emit UI events based on notification type.
   * This method is responsible ONLY for event emission, no side effects.
   */
  private emitDroidEventForNotification(
    notification: DaemonSessionNotificationParams['notification'],
    sessionId: string
  ): void {
    switch (notification.type) {
      case SessionNotificationType.CREATE_MESSAGE: {
        const sessionManager =
          this.sessionStateManager.getSessionManager(sessionId);
        const messagesCount = sessionManager?.getStore().getMessageCount();
        this.emit(DroidEvent.MessageThreadUpdated, {
          sessionId,
          messagesCount,
        });
        break;
      }

      case SessionNotificationType.TOOL_RESULT: {
        const { type: _, ...toolResultNotification } = notification;
        this.emit(DroidEvent.ToolResult, toolResultNotification);
        const sessionManager =
          this.sessionStateManager.getSessionManager(sessionId);
        this.emit(DroidEvent.MessageThreadUpdated, {
          sessionId,
          messagesCount: sessionManager?.getStore().getMessageCount(),
        });
        break;
      }

      case SessionNotificationType.TOOL_PROGRESS_UPDATE: {
        // Emit tool progress update for live streaming (e.g., Task tool subagent activity)
        const { type: _, ...progressNotification } = notification;
        this.emit(DroidEvent.ToolProgressUpdate, {
          sessionId,
          ...progressNotification,
        });
        const sessionManager =
          this.sessionStateManager.getSessionManager(sessionId);
        this.emit(DroidEvent.MessageThreadUpdated, {
          sessionId,
          messagesCount: sessionManager?.getStore().getMessageCount(),
        });
        break;
      }

      case SessionNotificationType.ERROR: {
        // No event emission needed for ERROR
        break;
      }

      case SessionNotificationType.DROID_WORKING_STATE_CHANGED: {
        const { type: _, ...stateNotification } = notification;
        const effectiveState =
          this.sessionStateManager
            .getSessionManager(sessionId)
            ?.getDroidWorkingState() ?? stateNotification.newState;
        this.emit(DroidEvent.DroidWorkingStateChanged, {
          sessionId,
          newState: effectiveState,
          activity: stateNotification.activity,
        });
        break;
      }

      case SessionNotificationType.PERMISSION_RESOLVED:
        // The worker publishes the state it settles into, which can still be
        // waiting on another prompt.
        break;

      case SessionNotificationType.SETTINGS_UPDATED: {
        // Subscribers see what the session's state shows: a pending
        // command's value stays over an older echo.
        const settings =
          this.sessionStateManager
            .getSessionManager(sessionId)
            ?.reconcileDaemonSettings(notification) ?? notification.settings;
        this.emit(DroidEvent.SessionSettingsUpdated, {
          sessionId,
          settings: {
            modelId: settings.modelId,
            reasoningEffort: settings.reasoningEffort,
            routedModelId: settings.routedModelId,
            routedReasoningEffort: settings.routedReasoningEffort,
            interactionMode: settings.interactionMode,
            autonomyLevel: settings.autonomyLevel,
            specModeModelId: settings.specModeModelId,
            specModeReasoningEffort: settings.specModeReasoningEffort,
            missionSettings: settings.missionSettings,
            tags: settings.tags,
            artifacts: settings.artifacts,
            migrationActive: settings.migrationActive,
            migrationDirectory: settings.migrationDirectory,
            sharedFolderPath: settings.sharedFolderPath,
            hasPendingStandardRestore: settings.hasPendingStandardRestore,
            compactionThresholdCheckEnabled:
              settings.compactionThresholdCheckEnabled,
            availableModels: settings.availableModels,
            fusion: settings.fusion,
          },
        });
        break;
      }

      case SessionNotificationType.SESSION_TITLE_UPDATED: {
        const { type: _, ...titleNotification } = notification;
        this.emit(DroidEvent.SessionTitleUpdated, {
          sessionId,
          title: titleNotification.title,
        });
        break;
      }

      case SessionNotificationType.SESSION_WORKING_DIRECTORY_CHANGED:
        // Handled in the state-updating switch (updates the store cwd).
        break;

      case DaemonSpecificNotificationType.SESSION_INACTIVITY:
      case DaemonSpecificNotificationType.SESSION_PROCESS_EXITED:
        this.emit(DroidEvent.SessionInactive, sessionId);
        break;

      case DaemonSpecificNotificationType.SESSION_CLOSED:
        break;

      case DaemonSpecificNotificationType.SESSION_UNSUBSCRIBED: {
        this.emit(DroidEvent.SessionUnsubscribed, sessionId);
        break;
      }

      case SessionNotificationType.CHILD_SESSION_AVAILABLE:
      case SessionNotificationType.CHILD_SESSION_SETTLED:
        break;

      case DaemonTerminalEvent.DATA:
        // DO NOT EMIT - handled by SessionStateManager's registry pattern
        // Data is routed to mounted terminals or buffered for unmounted ones
        break;

      case DaemonTerminalEvent.EXIT:
        this.emit(DroidEvent.TerminalExit, {
          terminalId: notification.terminalId,
          exitCode: notification.exitCode,
          signal: notification.signal,
          sessionId,
        });
        break;

      case SessionNotificationType.MCP_STATUS_CHANGED:
        // MCP status changes are emitted for UI to display
        this.emit(DroidEvent.McpStatusChanged, {
          sessionId,
          servers: notification.servers,
          summary: notification.summary,
        });
        break;

      case SessionNotificationType.ASSISTANT_TEXT_DELTA:
      case SessionNotificationType.THINKING_TEXT_DELTA:
      case SessionNotificationType.ASSISTANT_TEXT_COMPLETE:
      case SessionNotificationType.THINKING_TEXT_COMPLETE:
        // Streaming deltas are handled by SessionStateManager (via handleNotification above).
        // No additional DroidEvent emission needed here.
        // For thinking deltas, the frontend subscribes to store changes directly
        // to stream thinking traces in real-time without triggering forced scroll.
        break;

      // Mission notifications - update MissionStore directly
      case SessionNotificationType.MISSION_STATE_CHANGED: {
        const missionStore = this.getMissionStoreForSession(sessionId);
        if (missionStore) {
          const stateMap: Record<string, MissionState> = {
            planning: MissionState.Planning,
            awaiting_input: MissionState.AwaitingInput,
            initializing: MissionState.Initializing,
            running: MissionState.Running,
            paused: MissionState.Paused,
            orchestrator_turn: MissionState.OrchestratorTurn,
            completed: MissionState.Completed,
          };
          const mappedState = stateMap[notification.state];
          if (mappedState !== undefined) {
            missionStore.setState(mappedState);
          }
        }
        break;
      }

      case SessionNotificationType.MISSION_FEATURES_CHANGED: {
        const missionStore = this.getMissionStoreForSession(sessionId);
        missionStore?.setFeatures(notification.features);
        break;
      }

      case SessionNotificationType.MISSION_PROGRESS_ENTRY: {
        const missionStore = this.getMissionStoreForSession(sessionId);
        if (missionStore) {
          missionStore.setProgressLog(notification.progressLog);
          const acceptedMissionEntry = notification.progressLog.find(
            (entry) => entry.type === ProgressLogEntryType.MissionAccepted
          );
          if (acceptedMissionEntry) {
            missionStore.setTitle?.(acceptedMissionEntry.title);
          }
        }
        break;
      }

      case SessionNotificationType.MISSION_HEARTBEAT:
        // Heartbeat notifications don't require store updates
        break;

      case SessionNotificationType.MISSION_WORKER_STARTED: {
        const missionStore = this.getMissionStoreForSession(sessionId);
        missionStore?.addWorker(notification.workerSessionId);
        this.emit(DroidEvent.MissionWorkerStarted, {
          sessionId,
          workerSessionId: notification.workerSessionId,
        });
        break;
      }

      case SessionNotificationType.MISSION_WORKER_COMPLETED: {
        const missionStore = this.getMissionStoreForSession(sessionId);
        missionStore?.completeWorker(
          notification.workerSessionId,
          notification.exitCode
        );
        this.settleFinishedSession(notification.workerSessionId);
        break;
      }

      case SessionNotificationType.SESSION_TOKEN_USAGE_CHANGED: {
        // Store token usage in session store for the current session
        if (sessionId === notification.sessionId) {
          const sessionManager =
            this.sessionStateManager.getSessionManager(sessionId);
          if (sessionManager) {
            sessionManager
              .getStore()
              .setTokenUsage(
                notification.tokenUsage,
                notification.inclusiveTokenUsage
              );
            sessionManager
              .getStore()
              .setLastCallTokenUsage(
                notification.lastCallTokenUsage ?? null,
                notification.contextUsageRatio ?? null
              );
          }
        }

        // Also update mission store if this is an orchestrator or worker
        // session. Use the non-creating lookup: token usage fires for every
        // session, and minting a provisional store here would let a later
        // mission re-association wipe the real mission store.
        const missionStore = this.getMissionStoreForSessionIfKnown(sessionId);
        if (missionStore) {
          if (
            sessionId === notification.sessionId ||
            missionStore.hasWorkerSession(notification.sessionId)
          ) {
            missionStore.setSessionTokenUsage(
              notification.sessionId,
              notification.inclusiveTokenUsage ?? notification.tokenUsage
            );
          }
        }

        this.emit(DroidEvent.SessionTokenUsageChanged, {
          sessionId: notification.sessionId,
          tokenUsage: notification.tokenUsage,
          inclusiveTokenUsage:
            notification.inclusiveTokenUsage ?? notification.tokenUsage,
        });
        break;
      }

      case SessionNotificationType.AGENT_TURN_COMPLETED:
        this.sessionStateManager
          .getSessionManager(sessionId)
          ?.getStore()
          .setAgentTurnCompletionReason(
            notification.reason,
            notification.usageLimit
          );
        // The agent sends SPEC_HANDOFF_SESSION_CREATED before completing the
        // turn, and handling it clears the entry synchronously, so an entry
        // still here means the turn ended without creating the session.
        this.failPendingSpecHandoff(
          sessionId,
          new MetaError(
            'Agent turn ended without creating the spec handoff session',
            { sessionId }
          )
        );
        // Raw session-notification subscribers consume turn-completion details.
        break;

      case SessionNotificationType.MCP_AUTH_REQUIRED:
        // MCP OAuth auth required - emit event for UI to display auth URL
        this.emit(DroidEvent.McpAuthRequired, {
          sessionId,
          serverName: notification.serverName,
          authUrl: notification.authUrl,
          message: notification.message,
          state: notification.state,
        });
        break;

      case SessionNotificationType.MCP_AUTH_COMPLETED:
        this.emit(DroidEvent.McpAuthCompleted, {
          sessionId,
          serverName: notification.serverName,
          outcome: notification.outcome,
          message: notification.message,
        });
        break;

      case SessionNotificationType.HOOK_EXECUTION_STARTED:
      case SessionNotificationType.HOOK_EXECUTION_COMPLETED:
      case SessionNotificationType.STRUCTURED_OUTPUT:
      case SessionNotificationType.SESSION_COMPACTED:
      case SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED:
        // Handled by SessionStateManager
        break;

      case SessionNotificationType.TOOL_CALL: {
        const sessionManager =
          this.sessionStateManager.getSessionManager(sessionId);
        this.emit(DroidEvent.MessageThreadUpdated, {
          sessionId,
          messagesCount: sessionManager?.getStore().getMessageCount(),
        });
        break;
      }

      case SessionNotificationType.TOOL_EXECUTION_PHASE_CHANGED: {
        const sessionManager =
          this.sessionStateManager.getSessionManager(sessionId);
        this.emit(DroidEvent.MessageThreadUpdated, {
          sessionId,
          messagesCount: sessionManager?.getStore().getMessageCount(),
        });
        break;
      }

      case SessionNotificationType.QUEUED_MESSAGES_DISCARDED:
        this.emit(DroidEvent.QueuedMessagesDiscarded, {
          sessionId,
          messages: getDiscardedQueuedMessages(notification),
          interrupted: true,
        });
        break;

      case SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK:
        this.emit(DroidEvent.QueuedMessagesDiscarded, {
          sessionId,
          messages: [notification],
          interrupted: false,
        });
        break;

      case SessionNotificationType.SPEC_HANDOFF_SESSION_CREATED:
        void this.startSpecHandoffSession({
          sessionId,
          newSessionId: notification.newSessionId,
          initialPrompt: notification.initialPrompt,
          specHandoffId: notification.specHandoffId,
        });
        break;

      case SessionNotificationType.TOOL_EXECUTION_HEARTBEAT:
        // Keep-alive for inactivity timers and subagent liveness; no
        // client-side side effects.
        break;

      case SessionNotificationType.LOOP_STATE_CHANGED:
        // Deprecated legacy notification; durable cron events are the source of truth.
        break;

      case SessionNotificationType.LLM_RETRY:
        // Transient retry status; applied to session state by SessionStateManager.
        break;

      case SessionNotificationType.ASK_USER_RESOLVED:
        // Prompt store cleanup happens in handleNotificationSideEffects.
        break;

      case SessionNotificationType.BACKGROUND_PROCESSES_CHANGED:
        // Applied to session state by SessionStateManager.
        break;

      case SessionNotificationType.SCRIPT_ORACLE_CHANGED:
        // Applied to the Script's tool-use block by SessionStateManager.
        break;

      case SessionNotificationType.QUEUED_MESSAGES_CHANGED:
        // Applied to session state by SessionStateManager.
        break;

      case SessionNotificationType.USER_MESSAGE_SETTLED:
        // Its turn's anticipated stream is ended where notifications are
        // routed, in settleInFlightAddUserMessage.
        break;

      case SessionNotificationType.MESSAGE_REACTIONS_CHANGED:
      case SessionNotificationType.ATTENTION_REQUESTS_CHANGED:
        // Applied to session state by SessionStateManager.
        break;

      default: {
        const exhaustiveCheck: never = notification;
        throw new MetaError('Unhandled notification type:', {
          type: exhaustiveCheck,
        });
      }
    }
  }

  /**
   * The requesting session and the Task parents that relay its prompt. A
   * mission agent ends the chain: its calling session is the orchestrator,
   * which observes the agent instead of answering for it, so the prompt
   * stays with the agent's own surface.
   *
   * A session's tags arrive with its load, so a child announced under an
   * orchestrator is unidentified until then and may be a mission agent. The
   * chain stops at such a child; a Task child of the orchestrator reaches it
   * once the load identifies the child and re-sends its pending prompt.
   */
  private getAssociatedSessionIdsForPermission(sessionId: string): string[] {
    const associated = new Set<string>([sessionId]);
    let currentSessionId: string | undefined = sessionId;

    for (let depth = 0; depth < 10 && currentSessionId; depth++) {
      const manager =
        this.sessionStateManager.getSessionManager(currentSessionId);
      const tags = manager?.getStore().getTags();
      if (isMissionV2AgentSession(tags ?? undefined)) {
        break;
      }
      const parentSessionId = manager?.getStore().getCallingSessionId();
      if (!parentSessionId || associated.has(parentSessionId)) {
        break;
      }
      const parentTags = this.sessionStateManager
        .getSessionManager(parentSessionId)
        ?.getStore()
        .getTags();
      if (
        tags === null &&
        isMissionV2OrchestratorSession(parentTags ?? undefined)
      ) {
        break;
      }
      associated.add(parentSessionId);
      currentSessionId = parentSessionId;
    }

    return Array.from(associated);
  }

  /**
   * Re-derive the surfaces of every pending prompt that routes through
   * `sessionId` once its tags have arrived. A descendant's chain stopped at
   * this session while it was unidentified; now that its tags prove it a Task
   * child, the prompt reaches the orchestrator beyond it. Surfaces only grow,
   * so a chain that still ends here leaves the prompt as it is.
   */
  private reassociatePermissionsThrough(sessionId: string): void {
    for (const pending of this.permissionHandler.getPendingPermissions()) {
      if (!pending.associatedSessionIds.includes(sessionId)) {
        continue;
      }
      const associatedSessionIds = this.getAssociatedSessionIdsForPermission(
        pending.sessionId
      );
      this.permissionHandler.associateSessions(
        pending.requestId,
        associatedSessionIds
      );
    }
  }

  private clearPendingUserActionsForSession(sessionId: string): void {
    const pendingPermissionCount = this.permissionHandler
      .getPendingPermissions()
      .filter((permission) => permission.sessionId === sessionId).length;
    const pendingAskUserCount =
      this.askUserHandler.getPendingAskUserRequestsForSession(sessionId).length;
    const pendingPickOptionsCount =
      this.pickOptionsHandler.getPendingPickOptionsRequestsForSession(
        sessionId
      ).length;

    if (
      pendingPermissionCount === 0 &&
      pendingAskUserCount === 0 &&
      pendingPickOptionsCount === 0
    ) {
      return;
    }

    logInfo('[Daemon] Clearing pending user actions', {
      sessionId,
      pendingCount: pendingPermissionCount,
      totalQuestions: pendingAskUserCount,
      count: pendingPickOptionsCount,
    });

    this.permissionHandler.clearSessionPermissions(sessionId, {
      emitResolved: true,
    });
    this.askUserHandler.clearSessionAskUserRequests(sessionId);
    this.pickOptionsHandler.clearSessionPickOptionsRequests(sessionId);
  }

  private getPendingPermissionCountForSession(sessionId: string): number {
    return this.permissionHandler
      .getPendingPermissions()
      .filter((permission) =>
        permission.associatedSessionIds.includes(sessionId)
      ).length;
  }

  /** Queued question sets do not count: the agent does not wait on them. */
  private hasPendingUserActionForSession(sessionId: string): boolean {
    return (
      this.getPendingPermissionCountForSession(sessionId) > 0 ||
      this.askUserHandler.getBlockingAskUserRequestsForSession(sessionId)
        .length > 0 ||
      this.pickOptionsHandler.getPendingPickOptionsRequestsForSession(sessionId)
        .length > 0
    );
  }

  /**
   * A dead worker can be idle while its session is still waiting on a prompt
   * owned by this controller. Keep the composite session state waiting until
   * the buffered response is replayed or the prompt is explicitly cleared.
   */
  private preserveInactivePendingUserActionState(sessionId: string): boolean {
    if (
      !this.sessionStateManager.isSessionInactive(sessionId) ||
      !this.hasPendingUserActionForSession(sessionId)
    ) {
      return false;
    }

    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (
      sessionManager?.getDroidWorkingState() !==
      DroidWorkingState.WaitingForToolConfirmation
    ) {
      sessionManager?.setWaitingForConfirmation();
    }
    return true;
  }

  /**
   * The state the session shows for one its worker reports, in a notification
   * or a load snapshot. Rewrite ONLY the inactivity-companion Idle: a paused
   * worker reports Idle while its session still owes a prompt owned by this
   * controller, and that bare Idle must not terminalize the composite state.
   * A non-Idle state is a genuine wake (a respawned worker or another attached
   * client) and must pass through untouched — rewriting it would plant a
   * Waiting state whose revision bump then defeats the load hydration guards
   * while reconciliation clears the prompt, stranding the session in
   * WaitingForToolConfirmation with zero answerable prompts.
   */
  private getEffectiveWorkingState(
    state: DroidWorkingState,
    sessionId: string
  ): DroidWorkingState {
    return state === DroidWorkingState.Idle &&
      this.sessionStateManager.isSessionInactive(sessionId) &&
      this.hasPendingUserActionForSession(sessionId)
      ? DroidWorkingState.WaitingForToolConfirmation
      : state;
  }

  private getEffectiveStateNotification(
    notification: DaemonSessionNotificationParams['notification'],
    sessionId: string
  ): DaemonSessionNotificationParams['notification'] {
    if (
      notification.type !== SessionNotificationType.DROID_WORKING_STATE_CHANGED
    ) {
      return notification;
    }
    const newState = this.getEffectiveWorkingState(
      notification.newState,
      sessionId
    );
    return newState === notification.newState
      ? notification
      : { ...notification, newState };
  }

  private openLoadPromptEvidence(sessionId: string): LoadPromptEvidence {
    const evidence: LoadPromptEvidence = {
      endedRequestIds: new Set(),
      endedTools: [],
      answeredToolCallIds: new Set(),
      issuedRequestIds: new Set(),
      issuedTools: [],
      cancelled: false,
    };
    let records = this.loadPromptEvidence.get(sessionId);
    if (!records) {
      records = new Set();
      this.loadPromptEvidence.set(sessionId, records);
    }
    records.add(evidence);
    return evidence;
  }

  private closeLoadPromptEvidence(
    sessionId: string,
    evidence: LoadPromptEvidence
  ): void {
    const records = this.loadPromptEvidence.get(sessionId);
    records?.delete(evidence);
    if (records?.size === 0) {
      this.loadPromptEvidence.delete(sessionId);
    }
  }

  private cancelLoadPromptEvidence(sessionId: string): void {
    for (const evidence of this.loadPromptEvidence.get(sessionId) ?? []) {
      evidence.cancelled = true;
      evidence.settleMessagesLoaded?.(false);
    }
    this.loadPromptEvidence.delete(sessionId);
  }

  // Every session whose snapshot could list a copy of the prompt: a relayed
  // permission appears in its worker's and its parent's.
  private recordPromptEnded(
    sessionIds: readonly string[],
    workerSessionId: string | undefined,
    toolIds: readonly string[],
    requestId?: string
  ): void {
    for (const sessionId of sessionIds) {
      for (const evidence of this.loadPromptEvidence.get(sessionId) ?? []) {
        if (requestId !== undefined) {
          evidence.endedRequestIds.add(requestId);
        }
        for (const toolId of toolIds) {
          evidence.endedTools.push({ toolId, workerSessionId });
        }
      }
    }
  }

  private clearBlockingAskUser(
    sessionId: string,
    toolCallId: string,
    options: { answeredElsewhere: boolean }
  ): void {
    for (const request of this.askUserHandler.getBlockingAskUserRequestsForSession(
      sessionId
    )) {
      if (request.toolCallId === toolCallId) {
        this.askUserHandler.clearAskUser(request.requestId, options);
      }
    }
  }

  // A queued set answered while a load is in flight stays answered whatever
  // that load's snapshot lists.
  private recordQueuedAnswer(sessionId: string, toolCallId: string): void {
    for (const evidence of this.loadPromptEvidence.get(sessionId) ?? []) {
      evidence.answeredToolCallIds.add(toolCallId);
    }
  }

  // A live prompt is pending whatever an in-flight or earlier snapshot omits.
  private recordPromptIssued(
    sessionId: string,
    workerSessionId: string | undefined,
    requestId: string,
    toolIds: readonly string[]
  ): void {
    for (const evidence of this.loadPromptEvidence.get(sessionId) ?? []) {
      evidence.issuedRequestIds.add(requestId);
      for (const toolId of toolIds) {
        evidence.issuedTools.unshift({ toolId, workerSessionId, requestId });
      }
    }
    this.reconnectSnapshotOmittedPromptIds.get(sessionId)?.delete(requestId);
  }

  /**
   * Takes in a picker the daemon sent as a request or listed in a load's
   * result, and returns whether it is now pending here.
   *
   * A client with no picker UI (web, desktop) must answer rather than leave
   * the agent's tool call parked forever; the TUI subscribes to this event
   * before any session can issue a picker. It answers with a failure, not a
   * cancel: a cancel reads as the user's Esc and stops the turn, while a
   * failure lets the tool carry on without the picker. The failure ends the
   * picker like an answer, so a result read later in the same load, cut
   * before the agent had the failure, does not list it to be failed again.
   */
  private takePickOptions(
    request: DaemonPickOptions,
    sessionId: string,
    context?: Pick<PromptIntakeContext, 'isRestored'>
  ): boolean {
    if (this.listenerCount(DroidEvent.PickOptionsRequested) === 0) {
      logWarn('[Daemon] No picker UI attached; failing pick-options request', {
        sessionId,
        requestId: request.id,
      });
      this.daemonClient.sendPickOptionsFailure(request.id, {
        code: JsonRpcErrorCode.METHOD_NOT_FOUND,
        message: 'No picker UI attached',
      });
      this.recordPromptEnded(
        [sessionId],
        sessionId,
        [request.params.toolCallId],
        request.id
      );
      return false;
    }
    this.pickOptionsHandler.handlePickOptionsRequest(
      request,
      request.id,
      sessionId,
      { ...context, machineId: this.config.machineId }
    );
    return true;
  }

  // An omitted prompt answered during the grace window is already gone from
  // its store; only one still pending is cleared.
  private clearOmittedReconnectPrompt(requestId: string): void {
    if (this.permissionHandler.getPendingPermission(requestId)) {
      this.permissionHandler.clearPermission(requestId, { emitResolved: true });
    } else if (this.askUserHandler.getPendingAskUserRequest(requestId)) {
      this.askUserHandler.clearAskUser(requestId);
    } else if (
      this.pickOptionsHandler.getPendingPickOptionsRequest(requestId)
    ) {
      this.pickOptionsHandler.clearPickOptions(requestId);
    }
  }

  /**
   * Handle permission-related side effects for notifications.
   * This method handles permission resolution and cleanup for inactive sessions.
   */
  private handleNotificationSideEffects(
    notification: DaemonSessionNotificationParams['notification'],
    sessionId: string
  ): void {
    switch (notification.type) {
      case SessionNotificationType.PERMISSION_RESOLVED: {
        const { type: _, ...resolvedNotification } = notification;

        // Log permission resolution
        logInfo('[Daemon] Permission resolved', {
          sessionId,
          value: resolvedNotification.selectedOption,
          requestId: resolvedNotification.requestId,
        });

        // Check if permission exists before trying to resolve
        // It might already be resolved if this client initiated the response
        const permission = this.permissionHandler.getPendingPermission(
          resolvedNotification.requestId
        );

        // The daemon has now confirmed resolution, so drop the buffered answer
        // (kept until this point so reloads could re-apply it): the one given
        // or replayed under this request, and its worker's to these tool uses.
        // A request this client never saw is taken as this session's own.
        // Prefer the permission's own tool-use ids; fall back to the
        // notification's.
        const resolvedToolUseIds = permission
          ? permission.toolUses.map((toolUse) => toolUse.toolUse.id)
          : (resolvedNotification.toolUseIds ?? []);
        const resolvedWorkerSessionId = permission
          ? permission.workerSessionId
          : sessionId;
        this.pendingUserActionStore.takePermissionSentUnder(
          resolvedNotification.requestId
        );
        for (const resolvedToolUseId of resolvedToolUseIds) {
          this.pendingUserActionStore.takeForToolUse(
            resolvedToolUseId,
            resolvedWorkerSessionId
          );
        }
        this.recordPromptEnded(
          permission?.associatedSessionIds ?? [sessionId],
          resolvedWorkerSessionId,
          resolvedToolUseIds,
          resolvedNotification.requestId
        );

        if (
          this.permissionHandler.awaitsWorkerReport(
            resolvedNotification.requestId
          )
        ) {
          // Clear the permission from our handler
          this.permissionHandler.resolvePermission(
            resolvedNotification.requestId,
            resolvedNotification.selectedOption,
            {
              reportedByWorker: true,
              respondedBy: resolvedNotification.respondedBy,
            }
          );
        }
        break;
      }

      case DaemonSpecificNotificationType.SESSION_INACTIVITY:
      case DaemonSpecificNotificationType.SESSION_PROCESS_EXITED: {
        // Keep prompts visible; responses are buffered until reload succeeds.
        this.sessionStateManager.markSessionInactive(sessionId);
        // The process that would start or refuse a held prompt's turn is gone.
        this.inFlightUserMessages.releaseKept(sessionId);

        const pendingPermissionCount = this.permissionHandler
          .getPendingPermissions()
          .filter((p) => p.sessionId === sessionId).length;
        const pendingAskUserCount =
          this.askUserHandler.getPendingAskUserRequestsForSession(
            sessionId
          ).length;

        logInfo(
          '[Daemon] Session became inactive; preserving pending prompts for later replay',
          {
            sessionId,
            pendingCount: pendingPermissionCount,
            totalQuestions: pendingAskUserCount,
          }
        );

        const sessionManager =
          this.sessionStateManager.getSessionManager(sessionId);
        if (sessionManager) {
          const preservesPendingUserAction =
            this.preserveInactivePendingUserActionState(sessionId);
          if (
            !preservesPendingUserAction &&
            sessionManager.getDroidWorkingState() !== DroidWorkingState.Idle
          ) {
            sessionManager.applyDroidWorkingState(DroidWorkingState.Idle);
          }
          this.emit(DroidEvent.DroidWorkingStateChanged, {
            sessionId,
            newState: sessionManager.getDroidWorkingState(),
          });
        }
        break;
      }

      case DaemonSpecificNotificationType.SESSION_CLOSED: {
        this.cancelLoadPromptEvidence(sessionId);
        this.inFlightUserMessages.forget(sessionId);
        this.transportInterruptedPromptSessions.delete(sessionId);
        this.reconnectSnapshotOmittedPromptIds.delete(sessionId);
        this.trackedChildSessionIds.delete(sessionId);
        this.childSessionAttachmentGeneration.delete(sessionId);
        this.clearPendingUserActionsForSession(sessionId);
        // Drop any buffered relayed-answer entries for this session. Once it is
        // closed a buffered answer whose PERMISSION_RESOLVED never arrived would
        // otherwise leak for the controller's lifetime.
        this.pendingUserActionStore.clearSession(sessionId);
        // removeSession drops the inactive flag, stashed load options and
        // pending spec handoff start for this session along with its manager
        // state, so report the handoff first.
        this.failPendingSpecHandoff(
          sessionId,
          new MetaError(
            'Session closed before creating the spec handoff session',
            { sessionId }
          )
        );
        this.sessionStateManager.removeSession(sessionId);
        break;
      }

      case SessionNotificationType.DROID_WORKING_STATE_CHANGED: {
        // A prompt is removed only by the notification that ends it
        // (PERMISSION_RESOLVED, or the owning TOOL_RESULT for ask-user and
        // pick-options). A running state says nothing about a prompt that
        // outlives its turn, such as a background Script's nested Execute.
        if (
          notification.newState ===
            DroidWorkingState.WaitingForToolConfirmation ||
          !this.transportInterruptedPromptSessions.has(sessionId)
        ) {
          break;
        }
        // The worker is live again after a transport loss, so the prompts its
        // reconnect snapshot omitted are settled rather than still restoring.
        for (const requestId of this.reconnectSnapshotOmittedPromptIds.get(
          sessionId
        ) ?? []) {
          this.clearOmittedReconnectPrompt(requestId);
        }
        this.sessionStateManager.markSessionActive(sessionId);
        this.transportInterruptedPromptSessions.delete(sessionId);
        this.reconnectSnapshotOmittedPromptIds.delete(sessionId);
        break;
      }

      case SessionNotificationType.AGENT_TURN_COMPLETED:
        this.sessionStateManager
          .getSessionManager(sessionId)
          ?.getStore()
          .setAgentTurnCompletionReason(
            notification.reason,
            notification.usageLimit
          );
        // When a subagent wraps up a turn, refresh its invocation summary in
        // the SSM so the parent's Task renderer reflects the latest tool-use
        // count/duration without waiting for a reload.
        this.updateSubagentInvocationSummaryFromState(
          sessionId,
          notification.reason,
          notification.turnId
        );
        break;

      case SessionNotificationType.ERROR: {
        const sessionManager =
          this.sessionStateManager.getSessionManager(sessionId);
        if (!sessionManager) {
          break;
        }
        // A delegated worker self-exits after its turn completes, and that
        // exit surfaces here as a trailing PROCESS_EXIT_ERROR. When the turn
        // already reported a terminal reason, keep that reason instead of
        // reclassifying the run as an error (AC-597). The reason is cleared
        // when a new turn starts streaming, so a stale one cannot mask a
        // genuine mid-turn crash.
        const currentReason = sessionManager
          .getStore()
          .getAgentTurnCompletionReason();
        const isExpectedSelfExit =
          notification.errorType === DroidErrorType.PROCESS_EXIT_ERROR &&
          currentReason !== null &&
          currentReason !== AgentTurnCompletionReason.Error;
        if (isExpectedSelfExit) {
          break;
        }
        sessionManager
          .getStore()
          .setAgentTurnCompletionReason(AgentTurnCompletionReason.Error);
        // The worker's own error is diagnostic: its turn's completion follows.
        if (notification.errorType === DroidErrorType.ERROR) break;
        this.updateSubagentInvocationSummaryFromState(
          sessionId,
          AgentTurnCompletionReason.Error
        );
        break;
      }
      case SessionNotificationType.SESSION_WORKING_DIRECTORY_CHANGED:
        this.sessionStateManager
          .getSessionManager(sessionId)
          ?.getStore()
          .setCwd(notification.cwd);
        break;
      case SessionNotificationType.CHILD_SESSION_AVAILABLE:
        this.handleChildSessionAvailable(notification, sessionId);
        break;
      case SessionNotificationType.CHILD_SESSION_SETTLED:
        // Loaded-manager and summary effects follow ActivityStore's decision.
        break;
      case SessionNotificationType.TOOL_RESULT: {
        // A blocking question has no resolution notification: the owning tool
        // call's result is what every listener gets when the prompt ends. A
        // picker from an older worker, which never names pickers in
        // ASK_USER_RESOLVED, ends the same way. A queued AskUser set is the
        // exception: its tool call returns as soon as the set is queued, and
        // ASK_USER_RESOLVED ends it.
        this.recordPromptEnded([sessionId], sessionId, [
          notification.toolUseId,
        ]);
        // The call returns without an error only with a person's answers,
        // here given on another client.
        this.clearBlockingAskUser(sessionId, notification.toolUseId, {
          answeredElsewhere: notification.isError !== true,
        });
        for (const request of this.pickOptionsHandler.getPendingPickOptionsRequestsForSession(
          sessionId
        )) {
          if (request.toolCallId === notification.toolUseId) {
            this.pickOptionsHandler.clearPickOptions(request.requestId);
          }
        }
        break;
      }
      case SessionNotificationType.SESSION_COMPACTED:
      case SessionNotificationType.SETTINGS_UPDATED:
      case SessionNotificationType.SESSION_TITLE_UPDATED:
      case SessionNotificationType.MCP_STATUS_CHANGED:
      case SessionNotificationType.ASSISTANT_TEXT_DELTA:
      case SessionNotificationType.STRUCTURED_OUTPUT:
      case SessionNotificationType.THINKING_TEXT_DELTA:
      case SessionNotificationType.ASSISTANT_TEXT_COMPLETE:
      case SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED:
      case SessionNotificationType.THINKING_TEXT_COMPLETE:
      case SessionNotificationType.MCP_AUTH_REQUIRED:
      case SessionNotificationType.MCP_AUTH_COMPLETED:
      case DaemonSpecificNotificationType.SESSION_UNSUBSCRIBED:
      case DaemonTerminalEvent.DATA:
      case DaemonTerminalEvent.EXIT:
      case SessionNotificationType.MISSION_STATE_CHANGED:
      case SessionNotificationType.MISSION_FEATURES_CHANGED:
      case SessionNotificationType.MISSION_PROGRESS_ENTRY:
      case SessionNotificationType.MISSION_HEARTBEAT:
      case SessionNotificationType.MISSION_WORKER_STARTED:
      case SessionNotificationType.MISSION_WORKER_COMPLETED:
      case SessionNotificationType.SESSION_TOKEN_USAGE_CHANGED:
      case SessionNotificationType.HOOK_EXECUTION_COMPLETED:
      case SessionNotificationType.CREATE_MESSAGE:
      case SessionNotificationType.TOOL_PROGRESS_UPDATE:
      case SessionNotificationType.TOOL_CALL:
      case SessionNotificationType.TOOL_EXECUTION_PHASE_CHANGED:
      case SessionNotificationType.QUEUED_MESSAGES_DISCARDED:
      case SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK:
      case SessionNotificationType.LOOP_STATE_CHANGED:
      case SessionNotificationType.TOOL_EXECUTION_HEARTBEAT:
      case SessionNotificationType.LLM_RETRY:
      case SessionNotificationType.SPEC_HANDOFF_SESSION_CREATED:
      case SessionNotificationType.BACKGROUND_PROCESSES_CHANGED:
      case SessionNotificationType.SCRIPT_ORACLE_CHANGED:
      case SessionNotificationType.QUEUED_MESSAGES_CHANGED:
      case SessionNotificationType.USER_MESSAGE_SETTLED:
      case SessionNotificationType.MESSAGE_REACTIONS_CHANGED:
      case SessionNotificationType.ATTENTION_REQUESTS_CHANGED:
        // No side effects for these notification types
        break;
      case SessionNotificationType.HOOK_EXECUTION_STARTED:
        // A worker runs a call's PostToolUse hooks only once the call has
        // returned without an error, and sends its result after them. A
        // blocking question answered on another client is answered by now,
        // and its result would time the answer after the hooks' work.
        if (
          notification.hookEventName ===
            DroidHookEventSchema.enum.PostToolUse &&
          notification.hookToolCallId !== undefined
        ) {
          this.recordPromptEnded([sessionId], sessionId, [
            notification.hookToolCallId,
          ]);
          this.clearBlockingAskUser(sessionId, notification.hookToolCallId, {
            answeredElsewhere: true,
          });
        }
        break;
      case SessionNotificationType.ASK_USER_RESOLVED:
        // Recorded even for requests this client does not hold: a load in
        // flight may know them only from its snapshot. A worker ends only
        // the prompts its own session asked.
        for (const requestId of notification.requestIds) {
          for (const evidence of this.loadPromptEvidence.get(sessionId) ?? []) {
            evidence.reportedResolvedRequestIds?.add(requestId);
          }
          if (
            this.askUserHandler.getPendingAskUserRequest(requestId)
              ?.sessionId === sessionId
          ) {
            this.askUserHandler.clearAskUser(requestId);
          }
          if (
            this.pickOptionsHandler.getPendingPickOptionsRequest(requestId)
              ?.sessionId === sessionId
          ) {
            this.pickOptionsHandler.clearPickOptions(requestId);
          }
        }
        break;
      default: {
        const exhaustiveCheck: never = notification;
        logError('[Daemon] Unhandled notification type in side effects:', {
          type: exhaustiveCheck,
        });
        break;
      }
    }
  }

  /**
   * Record a subagent's terminal status and, when messages exist, recompute its
   * tool-use summary. No-op for non-subagent sessions. Lets the parent's Task
   * renderer settle even when cancellation happens before the child emits its
   * first message.
   */
  private updateSubagentInvocationSummaryFromState(
    sessionId: string,
    completionReason: AgentTurnCompletionReason,
    turnId?: string
  ): void {
    const manager = this.sessionStateManager.getSessionManager(sessionId);
    if (!manager) return;
    // Merge into the summary seeded at child-session availability (or hydrated
    // from loadSession). The summary itself is authoritative evidence that this
    // is a Task child; optimistic children can finish before their tags hydrate.
    // Without a seed there is nothing to attach the live counts to, so skip.
    const existing =
      this.sessionStateManager.getSubagentInvocationSummary(sessionId);
    if (!existing) return;
    const loadedMessages = manager.getMessages();
    // A turn whose prompt carries a source was typed by a client, not the Task.
    if (loadedMessages.find((m) => m.id === turnId)?.userMessageSource) return;
    // A windowed load holds only recent messages, so recounting would replace
    // the full-history counts the summary already carries.
    const messages = manager.getHasOlderMessages() ? [] : loadedMessages;
    const summary =
      messages.length > 0 ? summarizeSessionToolUsage(messages) : undefined;
    this.sessionStateManager.setSubagentInvocationSummary(sessionId, {
      ...existing,
      status: taskInvocationStatusForCompletionReason(completionReason),
      ...(summary && { toolUseCount: summary.toolUseCount }),
      ...(summary?.durationMs !== undefined && {
        durationMs: summary.durationMs,
      }),
    });
  }

  private handleChildSessionAvailable(
    notification: Extract<
      DaemonSessionNotificationParams['notification'],
      { type: SessionNotificationType.CHILD_SESSION_AVAILABLE }
    >,
    parentSessionId: string
  ): void {
    const { childSessionId, toolUseId, subagentType, description } =
      notification;
    this.trackedChildSessionIds.add(childSessionId);
    this.sessionStateManager.registerOptimisticChildSession({
      parentSessionId,
      childSessionId,
      machineId: this.config.machineId,
      toolUseId,
      isLiveInvocation: true,
    });

    // Seed the invocation summary with the metadata the live-state producer
    // cannot recover on its own, so a subagent launched after the parent loaded
    // still has status/subagentType/description before any reload. Don't clobber
    // a richer summary already hydrated from loadSession.
    const existingSummary =
      this.sessionStateManager.getSubagentInvocationSummary(childSessionId);
    if (existingSummary === undefined) {
      if (subagentType !== undefined && description !== undefined) {
        this.sessionStateManager.setSubagentInvocationSummary(childSessionId, {
          childSessionId,
          status: TaskInvocationStatus.Running,
          subagentType,
          description,
        });
      }
    } else if (TERMINAL_TASK_INVOCATION_STATUSES.has(existingSummary.status)) {
      // The child session becoming available again means the invocation was
      // resumed, so drop the terminal status: it is what reconnect
      // reattachment uses to decide the session no longer needs a listener.
      this.sessionStateManager.setSubagentInvocationSummary(childSessionId, {
        ...existingSummary,
        status: TaskInvocationStatus.Running,
      });
    }

    if (this.config.hydrateChildSessionsOnAvailable === false) {
      return;
    }

    this.hydrateChildSession(childSessionId);
  }

  /**
   * The parent's settle notification is the only signal that reaches a client
   * connected only to the parent's computer when the child runs on another
   * one, so it applies wherever the child runs. Its status is authoritative
   * even over a terminal one recorded earlier.
   */
  private handleChildSessionSettled(
    notification: ChildSessionSettledNotification
  ): void {
    const { childSessionId, status } = notification;
    const existingSummary =
      this.sessionStateManager.getSubagentInvocationSummary(childSessionId);
    if (existingSummary && existingSummary.status !== status) {
      this.sessionStateManager.setSubagentInvocationSummary(childSessionId, {
        ...existingSummary,
        status,
      });
    }
    this.settleFinishedSession(childSessionId);
  }

  private settleFinishedSession(sessionId: string): void {
    this.sessionStateManager.getSessionManager(sessionId)?.settleFinished();
    this.emit(DroidEvent.DroidWorkingStateChanged, {
      sessionId,
      newState: DroidWorkingState.Idle,
    });
  }

  private hydrateChildSession(sessionId: string): void {
    if (
      this.sessionStateManager.getSessionLoadState(sessionId) !==
        SessionLoadState.NotLoaded ||
      this.pendingChildSessionHydrations.has(sessionId)
    ) {
      return;
    }

    this.pendingChildSessionHydrations.add(sessionId);
    // Self-hydration of a child session: an internal resume that must not
    // claim a client surface, so no origin/source hint is supplied. The
    // hosting worker serves this load from live state whenever its turn is
    // queued or in flight, so hydrating immediately cannot clobber the
    // child's startup (AC-597).
    void this.ensureChildSessionAttached(sessionId)
      .catch((error) => {
        logWarn('[Daemon] Failed to hydrate child session', {
          sessionId,
          cause: error,
        });
      })
      .finally(() => {
        this.pendingChildSessionHydrations.delete(sessionId);
      });
  }

  /**
   * Send a buffered answer to the request its prompt now stands under. That
   * request's resolution confirms the answer like the one it was given under,
   * also when this send fails.
   */
  private sendBufferedPermission(
    stored: StoredPermissionAction,
    sessionId: string,
    requestId: string
  ): ReturnType<IDaemonClient['sendPermissionResponse']> {
    this.pendingUserActionStore.notePermissionSentUnder(stored, requestId);
    return this.daemonClient.sendPermissionResponse(
      requestId,
      {
        sessionId,
        selectedOption: stored.selectedOption,
        comment: stored.comment,
        ...(stored.editedSpecContent !== undefined && {
          editedSpecContent: stored.editedSpecContent,
        }),
        ...(stored.clientStartsHandoffSession !== undefined && {
          clientStartsHandoffSession: stored.clientStartsHandoffSession,
        }),
        ...(stored.specHandoffId !== undefined && {
          specHandoffId: stored.specHandoffId,
        }),
      },
      { requestAttribution: stored.requestAttribution }
    );
  }

  /** Replay a buffered permission response matched by tool use and worker. */
  private tryReplayBufferedPermission(
    sessionId: string,
    requestId: string
  ): void {
    const pending = this.permissionHandler.getPendingPermission(requestId);
    if (!pending) return;
    const toolUseId = pending.toolUses[0]?.toolUse.id;
    if (!toolUseId) return;

    // Peek (don't consume): the buffered answer must survive until the daemon
    // confirms resolution (PERMISSION_RESOLVED), so a later reload of any
    // associated session can re-apply it instead of re-surfacing the prompt.
    const stored = this.pendingUserActionStore.getForToolUse(
      toolUseId,
      pending.workerSessionId
    );
    if (!stored) return;

    const validOption = pending.options.some(
      (opt) => opt.value === stored.selectedOption
    );
    if (!validOption) {
      logWarn(
        '[Daemon] Discarding buffered permission: selectedOption no longer valid',
        {
          sessionId,
          toolUseId,
          selectedOptionLabel: stored.selectedOption,
        }
      );
      this.pendingUserActionStore.takeForToolUse(
        toolUseId,
        pending.workerSessionId
      );
      return;
    }

    try {
      this.sendBufferedPermission(stored, sessionId, requestId);
      this.recordPromptEnded(
        pending.associatedSessionIds,
        pending.workerSessionId,
        [toolUseId],
        requestId
      );
      this.permissionHandler.resolvePermission(
        requestId,
        stored.selectedOption,
        { answeredAtMs: stored.storedAt }
      );
      logInfo('[Daemon] Replayed buffered permission response', {
        sessionId,
        requestId,
        toolUseId,
        selectedOptionLabel: stored.selectedOption,
      });
    } catch (error) {
      logException(
        error,
        '[Daemon] Failed to replay buffered permission response',
        { sessionId, requestId }
      );
    }
  }

  /**
   * During loadSession, replay a buffered permission response WITHOUT surfacing
   * the reloaded prompt. Returns when the person gave the answer once a
   * buffered answer was applied (so the caller must not re-add the prompt);
   * undefined when there is nothing to replay or the buffered option is stale
   * (so the caller should surface it normally).
   *
   * The buffer is keyed by tool use and worker and is NOT consumed here — it
   * persists until the daemon confirms resolution (PERMISSION_RESOLVED) so
   * every reload (self-resume plus a manual open) keeps suppressing the
   * already-answered prompt instead of re-rendering it.
   */
  private replayBufferedPermissionOnLoad({
    sessionId,
    workerSessionId,
    requestId,
    toolUseId,
    options,
  }: {
    sessionId: string;
    workerSessionId: string | undefined;
    requestId: string;
    toolUseId: string;
    options: ReadonlyArray<{ value: ToolConfirmationOutcome }>;
  }): number | undefined {
    const stored = this.pendingUserActionStore.getForToolUse(
      toolUseId,
      workerSessionId
    );
    if (!stored) {
      return undefined;
    }

    const validOption = options.some(
      (opt) => opt.value === stored.selectedOption
    );
    if (!validOption) {
      // The option set changed since the answer was recorded; drop the stale
      // record and surface the prompt so the user can re-answer.
      this.pendingUserActionStore.takeForToolUse(toolUseId, workerSessionId);
      logWarn(
        '[Daemon] Discarding buffered permission on load: selectedOption no longer valid',
        {
          sessionId,
          requestId,
          toolUseId,
          selectedOptionLabel: stored.selectedOption,
        }
      );
      return undefined;
    }

    try {
      this.sendBufferedPermission(stored, sessionId, requestId);
      logInfo('[Daemon] Replayed buffered permission response on load', {
        sessionId,
        requestId,
        toolUseId,
        selectedOptionLabel: stored.selectedOption,
      });
      return stored.storedAt;
    } catch (error) {
      // Leave the record in place for a later retry and surface the prompt so
      // the session is never silently stranded.
      logException(
        error,
        '[Daemon] Failed to replay buffered permission on load',
        { sessionId, requestId, toolUseId }
      );
      return undefined;
    }
  }

  /** Replay a buffered AskUser response matched by toolCallId. */
  private tryReplayBufferedAskUser(sessionId: string, requestId: string): void {
    const pending = this.askUserHandler.getPendingAskUserRequest(requestId);
    if (!pending) return;

    const stored = this.pendingUserActionStore.takeForToolCall(
      sessionId,
      pending.toolCallId
    );
    if (!stored) return;

    try {
      this.askUserHandler.assertValidAskUserResult(requestId, stored.result);
    } catch (error) {
      logWarn(
        '[Daemon] Discarding buffered ask-user answer: it no longer fits the reloaded questions',
        { sessionId, toolCallId: pending.toolCallId, cause: error }
      );
      return;
    }

    try {
      this.daemonClient.sendAskUserResponse(
        requestId,
        {
          sessionId,
          ...stored.result,
        },
        { requestAttribution: stored.requestAttribution }
      );
      this.recordPromptEnded(
        [pending.sessionId],
        pending.sessionId,
        [pending.toolCallId],
        requestId
      );
      this.askUserHandler.resolveAskUser(requestId, stored.result, {
        answeredAtMs: stored.storedAt,
      });
      if (pending.blocking === false) {
        this.recordQueuedAnswer(sessionId, pending.toolCallId);
      }
      logInfo('[Daemon] Replayed buffered ask-user response', {
        sessionId,
        requestId,
        toolCallId: pending.toolCallId,
      });
    } catch (error) {
      logException(
        error,
        '[Daemon] Failed to replay buffered ask-user response',
        { sessionId, requestId }
      );
      this.pendingUserActionStore.saveAskUser(stored);
    }
  }

  private setupEventHandlers(): void {
    // DaemonClient connection events
    this.daemonClient.onConnectionOpen(async () => {
      await this.handleConnectionOpen();
    });

    this.daemonClient.onConnectionClose((code: number, reason: string) => {
      if (this.livenessMonitor.shouldSuppressTransportClose()) {
        return;
      }
      this.handleConnectionClose(code, reason);
    });

    this.daemonClient.onTransportMessage((data) => {
      this.handleTransportMessage(data);
    });

    this.daemonClient.onConnectionError((error: Error) => {
      this.handleConnectionError(error);
      this.emit('error', error);
    });

    // Message router events - responses are now handled by DaemonClient internally
    // We only need to route notifications
    this.messageRouter.on('response', ({ response, requestId }) => {
      // DaemonClient resolves the request itself; this only reports a reply
      // nothing can be matched to.
      if (!requestId) {
        this.emit(
          'error',
          new MetaError('Response missing requestId', { cause: response })
        );
      }
    });

    // A load's result arrives in order with the notifications around it, and
    // its load applies it in this step.
    this.messageRouter.on('sessionPage', ({ requestId, page }) => {
      const take = this.pageTakers.get(requestId);
      if (!take) {
        logInfo('[Daemon] No load is waiting for this session page', {
          requestId,
        });
        return;
      }
      take(page);
    });

    this.messageRouter.on('notification', (received) => {
      if (isHandBackCopyForOlderClients(received.notification)) return;
      const { sessionId } = received;
      // An observed copy is for this connection's observer of the session,
      // which drives nothing: applied below it could hydrate a child, settle
      // prompts or unload the session. It reaches raw listeners with its
      // marker, which tells it from a frame of a session this connection
      // loaded. Queued prompts it discards were never an observer's to get
      // back.
      if (received.observed) {
        if (
          received.notification.type !==
          SessionNotificationType.QUEUED_MESSAGES_DISCARDED
        ) {
          this.emit(DroidEvent.SessionNotification, received);
        }
        return;
      }
      this.settleInFlightAddUserMessage(received.notification, sessionId);
      const sessionManager =
        this.sessionStateManager.getSessionManager(sessionId);
      // Resolved once the in-flight prompts are in the queue, so the state
      // managers, the typed event and raw subscribers all see the same
      // prompts behind an older daemon's notice. Every member of a shared
      // session gets the same notice, but only the member who sent a prompt
      // gets it back.
      const notification =
        received.notification.type ===
        SessionNotificationType.QUEUED_MESSAGES_DISCARDED
          ? {
              ...received.notification,
              messages: (
                sessionManager?.resolveDiscardedQueuedMessages(
                  received.notification
                ) ?? getDiscardedQueuedMessages(received.notification)
              ).filter((message) =>
                this.isOwnHandedBackRequest(sessionManager, message.requestId)
              ),
            }
          : received.notification;
      const isOtherMembersHandBack =
        notification.type ===
          SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK &&
        !this.isOwnHandedBackRequest(sessionManager, notification.requestId);
      this.forgetSettledPromptRequestIds(received.notification);
      const associatedPermissionSessionIds =
        notification.type === SessionNotificationType.PERMISSION_RESOLVED
          ? (this.permissionHandler
              .getPendingPermission(notification.requestId)
              ?.associatedSessionIds.filter((id) => id !== sessionId) ?? [])
          : [];

      // Emit raw notification event for subscribers that need all notification types
      this.emit(DroidEvent.SessionNotification, {
        sessionId,
        notification,
      });

      // Delegate the effective composite state, not a transient worker state
      // that this controller already knows is superseded by a preserved prompt.
      const isInactiveNotification =
        notification.type ===
          DaemonSpecificNotificationType.SESSION_INACTIVITY ||
        notification.type ===
          DaemonSpecificNotificationType.SESSION_PROCESS_EXITED;
      const effectiveNotification = this.getEffectiveStateNotification(
        notification,
        sessionId
      );
      this.sessionStateManager.handleNotification(
        { sessionId, notification: effectiveNotification },
        {
          preserveWorkingStateOnInactive:
            isInactiveNotification &&
            this.hasPendingUserActionForSession(sessionId),
        }
      );

      // Handle side effects (permission management, session cleanup)
      this.handleNotificationSideEffects(notification, sessionId);

      // The store is the state manager's sibling reader and sees the same input.
      const accepted = this.activity.observe({
        machineId: this.config.machineId,
        sessionId,
        notification: effectiveNotification,
      });
      if (
        accepted &&
        notification.type === SessionNotificationType.CHILD_SESSION_SETTLED
      ) {
        this.handleChildSessionSettled(notification);
      }

      // Emit UI events after side effects are complete
      // For optimistic updates, the real message will replace the optimistic one
      // which was already removed synchronously in MessageRouter.handleInboundMessage()
      if (!isOtherMembersHandBack) {
        this.emitDroidEventForNotification(notification, sessionId);
      }

      for (const associatedSessionId of associatedPermissionSessionIds) {
        this.emit(DroidEvent.SessionNotification, {
          sessionId: associatedSessionId,
          notification,
        });
      }
    });

    // Connection status notification (no sessionId)
    this.messageRouter.on('connectionStatus', (params) => {
      // Store machine info for later retrieval
      this.machineInfo = {
        isDroidCLIInPath: params.isDroidCLIInPath,
        droidCLIVersion: params.droidCLIVersion,
        droidCommand: params.droidCommand,
        homedir: params.homedir,
        platform: params.platform,
        hostId: params.hostId,
        supportsRequestCwd: params.supportsRequestCwd,
        supportsMissionMachineEdits: params.supportsMissionMachineEdits,
        supportsPullRequestRecords: params.supportsPullRequestRecords,
        supportsRemoteDesktop: params.supportsRemoteDesktop,
        supportsReadOnlySideChats: params.supportsReadOnlySideChats,
        supportsSharedSessionSideChats: params.supportsSharedSessionSideChats,
        supportsSessionPresence: params.supportsSessionPresence,
        supportsMessageReactions: params.supportsMessageReactions,
        supportsSharedSessionRename: params.supportsSharedSessionRename,
        supportsThreadReplies: params.supportsThreadReplies,
        supportsListeningPorts: params.supportsListeningPorts,
      };

      // Emit event for components that want to listen
      this.emit('connectionStatus', params);
    });

    this.messageRouter.on('relayStatusChanged', (params) => {
      this.emit(DroidEvent.RelayStatusChanged, params);
    });

    this.messageRouter.on('cronStateChanged', (params) => {
      this.emit(DroidEvent.CronStateChanged, params);
    });

    this.messageRouter.on('sessionTransferProgress', (params) => {
      this.emit(DroidEvent.SessionTransferProgress, params);
    });

    this.messageRouter.on('sessionArchiveStateChanged', (params) => {
      const archived = params.archivedAt !== undefined;
      if (!archived) {
        this.sessionStateManager.clearSessionNotFound(params.sessionId);
      }
      // An archive by another client, or by this one: a page still showing
      // the session must stop offering it before a send is refused.
      this.sessionStateManager.reportSessionArchiveState(
        params.sessionId,
        this.config.machineId,
        archived
      );
      if (!archived) {
        this.reloadAfterUnarchive(params.sessionId);
      }
      this.activity.setArchived({
        machineId: this.config.machineId,
        sessionId: params.sessionId,
        archived,
      });
      this.emit(DroidEvent.SessionArchiveStateChanged, params);
    });

    this.messageRouter.on('optimisticMessage', (params) => {
      this.emit(DroidEvent.OptimisticMessage, params);
    });

    this.messageRouter.on('worktreeBranchChanged', (params) => {
      this.emit(DroidEvent.WorktreeBranchChanged, params);
    });

    this.messageRouter.on('worktreeRemoved', (params) => {
      this.emit(DroidEvent.WorktreeRemoved, params);
    });

    this.messageRouter.on('sessionPresence', (params) => {
      this.emit(DroidEvent.SessionPresence, params);
    });

    this.messageRouter.on(
      'permissionRequest',
      ({ request, requestId, sessionId }) => {
        logInfo('[Daemon] Received permission request', {
          requestId,
          sessionId,
          count: request.params.toolUses.length,
        });

        // Filter out permission requests for sessions we're not managing.
        if (!this.sessionStateManager.getSessionManager(sessionId)) {
          logWarn('[Daemon] Dropping permission request for unknown session', {
            sessionId,
            requestId,
          });
          return;
        }

        const associatedSessionIds =
          this.getAssociatedSessionIdsForPermission(sessionId);

        logInfo('[Daemon] Forwarding permission request to handler', {
          requestId,
          sessionId,
          sessionIds: associatedSessionIds,
        });
        this.permissionHandler.handlePermissionRequest(
          request,
          requestId,
          sessionId,
          // Stamp the owning machine: this controller's daemon sent the
          // request, so ownership filtering keeps working even when the
          // session's manager binding is empty or later evicted.
          { machineId: this.config.machineId, associatedSessionIds }
        );
        this.recordPromptIssued(
          sessionId,
          requestWorkerSessionId(sessionId, request.params),
          requestId,
          request.params.toolUses.map((toolUse) => toolUse.toolUse.id)
        );

        this.tryReplayBufferedPermission(sessionId, requestId);
      }
    );

    this.messageRouter.on(
      'askUserRequest',
      ({ request, requestId, sessionId }) => {
        logInfo('[Daemon] Received ask-user request', {
          requestId,
          sessionId,
          count: request.params.questions.length,
          toolCallId: request.params.toolCallId,
        });

        // Filter out ask-user requests for sessions we're not managing.
        if (!this.sessionStateManager.getSessionManager(sessionId)) {
          logWarn('[Daemon] Dropping ask-user request for unknown session', {
            sessionId,
            requestId,
          });
          return;
        }

        this.askUserHandler.handleAskUserRequest(
          request,
          requestId,
          sessionId,
          {
            machineId: this.config.machineId,
          }
        );
        this.recordPromptIssued(sessionId, sessionId, requestId, [
          request.params.toolCallId,
        ]);

        this.tryReplayBufferedAskUser(sessionId, requestId);
      }
    );

    this.messageRouter.on(
      'pickOptionsRequest',
      ({ request, requestId, sessionId }) => {
        if (!this.sessionStateManager.getSessionManager(sessionId)) {
          logWarn(
            '[Daemon] Dropping pick-options request for unknown session',
            { sessionId, requestId }
          );
          return;
        }

        if (this.takePickOptions(request, sessionId)) {
          this.recordPromptIssued(sessionId, sessionId, requestId, [
            request.params.toolCallId,
          ]);
        }
      }
    );

    // Prompt store events - forward to client. The stores are shared across
    // every machine's controller, so every event is re-emitted only when this
    // controller's machine is involved (machineOwnsPrompt): `requested`
    // payloads carry the session ids and stamped owning machine directly;
    // `resolved`/`timeout` events carry the same identity in their resolution
    // context (built from the store record at clear time). Resolution events
    // without a context (the record was already gone) pass through so
    // id-keyed listeners can still no-op on requests they never surfaced.
    const onPermissionRequested = (permission: PendingPermission) => {
      if (!this.machineOwnsPrompt(permission)) {
        return;
      }
      this.emit(DroidEvent.PermissionRequested, permission);
      this.dispatchPermissionToSessionSubscribers(permission);
    };
    this.permissionHandler.on('permissionRequested', onPermissionRequested);
    this.promptStoreUnsubscribes.push(() =>
      this.permissionHandler.off('permissionRequested', onPermissionRequested)
    );

    const onPermissionResolved = (
      id: string,
      option?: ToolConfirmationOutcome,
      context?: PromptResolutionContext
    ) => {
      if (context && !this.machineOwnsPrompt(context)) {
        return;
      }
      this.emit(DroidEvent.PermissionResolved, id, option);
    };
    this.permissionHandler.on('permissionResolved', onPermissionResolved);
    this.promptStoreUnsubscribes.push(() =>
      this.permissionHandler.off('permissionResolved', onPermissionResolved)
    );

    const onPermissionTimeout = (
      id: string,
      context?: PromptResolutionContext
    ) => {
      if (context && !this.machineOwnsPrompt(context)) {
        return;
      }
      this.emit(DroidEvent.PermissionTimeout, id);
    };
    this.permissionHandler.on('permissionTimeout', onPermissionTimeout);
    this.promptStoreUnsubscribes.push(() =>
      this.permissionHandler.off('permissionTimeout', onPermissionTimeout)
    );

    const onAskUserRequested = (req: PendingAskUserRequest) => {
      if (!req.isRestored) {
        for (const evidence of this.loadPromptEvidence.get(req.sessionId) ??
          []) {
          evidence.answeredToolCallIds.delete(req.toolCallId);
        }
      }
      if (!this.machineOwnsPrompt(req)) {
        return;
      }
      this.emit(DroidEvent.AskUserRequested, req);
    };
    this.askUserHandler.on('askUserRequested', onAskUserRequested);
    this.promptStoreUnsubscribes.push(() =>
      this.askUserHandler.off('askUserRequested', onAskUserRequested)
    );

    const onAskUserResolved = (
      id: string,
      result?: AskUserResult,
      context?: PromptResolutionContext
    ) => {
      if (context && !this.machineOwnsPrompt(context)) {
        return;
      }
      this.emit(DroidEvent.AskUserResolved, id, result);
    };
    this.askUserHandler.on('askUserResolved', onAskUserResolved);
    this.promptStoreUnsubscribes.push(() =>
      this.askUserHandler.off('askUserResolved', onAskUserResolved)
    );

    const onPickOptionsRequested = (req: PendingPickOptionsRequest) => {
      if (!this.machineOwnsPrompt(req)) {
        return;
      }
      this.emit(DroidEvent.PickOptionsRequested, req);
    };
    this.pickOptionsHandler.on('pickOptionsRequested', onPickOptionsRequested);
    this.promptStoreUnsubscribes.push(() =>
      this.pickOptionsHandler.off(
        'pickOptionsRequested',
        onPickOptionsRequested
      )
    );

    const onPickOptionsResolved = (
      id: string,
      result?: PickOptionsResult,
      context?: PromptResolutionContext
    ) => {
      if (context && !this.machineOwnsPrompt(context)) {
        return;
      }
      this.emit(DroidEvent.PickOptionsResolved, id, result);
    };
    this.pickOptionsHandler.on('pickOptionsResolved', onPickOptionsResolved);
    this.promptStoreUnsubscribes.push(() =>
      this.pickOptionsHandler.off('pickOptionsResolved', onPickOptionsResolved)
    );
  }

  /**
   * A hand-back for a request this controller still holds is published to
   * the queue first, so the session manager's handling of the same notice
   * finds the prompt and keeps an attachment-bearing one for the app to
   * restore whole. Under an older daemon's Stop notice, a request dequeued
   * into the turn whose CREATE_MESSAGE has not arrived yet is published too,
   * as the daemon-backed entry it is; the session manager leaves it so, and
   * its CREATE_MESSAGE removes it.
   *
   * An entry the queue already shows is the prompt, whoever queued it: a
   * reload restores the daemon's own, and a client queues a placeholder
   * before it sends. The held copy fills in only for a prompt with no entry.
   *
   * A prompt that fails before its turn starts produces no CREATE_MESSAGE:
   * only an error, which names no turn, and the turn's completion, which
   * does. That completion settles the request while it is in flight. After
   * the response resolves, the continuation may already have started
   * streaming for the turn. The error stops that stream without publishing
   * its end, so the completion ends it unless the turn has reported a
   * running state since. A daemon that reports the failing turn streaming,
   * as it does for an idle message whose attachments fail, ends it with its
   * own Idle after the completion.
   *
   * A resend of a finished turn runs no turn and so reports no completion:
   * its stored row confirms it, and the receipt that follows names the turn
   * and ends the stream the same way. So does the receipt of a queued
   * prompt deleted before it ran. A receipt reports nothing about the
   * worker, so a load in flight still applies the state it was given.
   */
  private settleInFlightAddUserMessage(
    notification: DaemonSessionNotificationParams['notification'],
    sessionId: string
  ): void {
    for (const message of this.inFlightUserMessages.settle(
      sessionId,
      notification
    )) {
      if (
        !this.sessionStateManager.getQueuedMessage(sessionId, message.requestId)
      ) {
        this.sessionStateManager.queueUserMessages({
          sessionId,
          messages: [{ ...message, createdAt: Date.now() }],
        });
      }
    }
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (
      (notification.type === SessionNotificationType.AGENT_TURN_COMPLETED ||
        notification.type === SessionNotificationType.USER_MESSAGE_SETTLED) &&
      notification.turnId !== undefined &&
      sessionManager?.endAnticipatedStream(notification.turnId)
    ) {
      this.emit(DroidEvent.DroidWorkingStateChanged, {
        sessionId,
        newState: DroidWorkingState.Idle,
        // The turn never ran, so what the worker last reported owing still
        // stands, and subscribers that follow this event must keep it too.
        activity: sessionManager.getWorkingStateReport().activity,
      });
    }
  }

  private isOwnHandedBackRequest(
    sessionManager: SessionStateManager | null,
    requestId: string | undefined
  ): boolean {
    return (
      (requestId !== undefined &&
        this.submittedPromptRequestIds.has(requestId)) ||
      (sessionManager?.isOwnHandedBackRequest(requestId) ?? true)
    );
  }

  private forgetSettledPromptRequestIds(
    notification: DaemonSessionNotificationParams['notification']
  ): void {
    if (
      notification.type === SessionNotificationType.CREATE_MESSAGE ||
      notification.type === SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK
    ) {
      if (notification.requestId !== undefined) {
        this.submittedPromptRequestIds.delete(notification.requestId);
      }
    } else if (
      notification.type === SessionNotificationType.QUEUED_MESSAGES_DISCARDED
    ) {
      for (const requestId of notification.drainedRequestIds ?? []) {
        this.submittedPromptRequestIds.delete(requestId);
      }
      for (const { requestId } of getDiscardedQueuedMessages(notification)) {
        if (requestId !== undefined) {
          this.submittedPromptRequestIds.delete(requestId);
        }
      }
    }
  }

  private handleTransportMessage(data: JsonRpcMessage): void {
    this.livenessMonitor.onInboundFrame();
    try {
      this.messageRouter.route(data);
    } catch (error) {
      logWarn('[Daemon] Error routing daemon message', {
        cause: error,
      });
      this.emit(
        'error',
        error instanceof Error ? error : new Error('Parse error')
      );
    }
  }

  private handleConnectionOpen(): void {
    this.livenessMonitor.onConnectionOpened();
    this.hasEverConnected = true;
    this.manuallyDisconnected = false;
    this.failureBeforeConnectionOpen = this.lastConnectionFailure;
  }

  /**
   * Resolves on the next {@link ConnectionState.Disconnected} (normally the
   * transport close), after the shared peer-close grace, or on
   * {@link disconnect}, whose intentional close emits no close event.
   */
  private async waitForPeerClose(): Promise<void> {
    await waitForPeerClose((settle) => {
      this.on(ConnectionState.Disconnected, settle);
      this.peerCloseWaits.add(settle);
      return () => {
        this.off(ConnectionState.Disconnected, settle);
        this.peerCloseWaits.delete(settle);
      };
    });
  }

  /**
   * The connection became usable. Recovery ends and the retry budget is
   * refunded here, not on transport open: a socket that opens and then fails
   * authentication must keep consuming attempts.
   */
  private markConnectionUsable(): void {
    this.livenessMonitor.onConnectionOpened();
    // A retry scheduled before another path recovered would otherwise fire
    // after a later close that schedules none, and reconnect (or wake) then.
    this.clearReconnectTimer();
    this.lastConnectionFailure = null;
    this.pendingSecureAutoReconnect = null;
    this.isReconnecting = false;
    this.reconnectionStrategy.reset();
    this.activity.connect(this.config.machineId);
    this.emit(ConnectionState.Connected);
    this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());
    this.livenessMonitor.syncStallWatch();
    this.sessionStateManager.noteMachineReconnected(this.config.machineId);
    this.usable = {
      count: this.usable.count + 1,
      seq: this.sessionStateManager.getArchiveReportSeq(),
    };
    this.reattachLoadedChildSessions();
  }

  /**
   * Authenticate with the daemon after connection is established.
   * Emits Connected + statusChanged on success.
   * On failure, stores the failure in lastConnectionFailure, emits statusChanged,
   * disconnects, and re-throws so callers can react.
   */
  private async autoAuthenticate({
    skipWake = false,
  }: ConnectionSetupOptions = {}): Promise<void> {
    if (this.config.authenticationMode === DaemonAuthenticationMode.Trusted) {
      this._isAuthenticated = true;
      logInfo('[Daemon] Trusted daemon IPC connection using inherited auth', {
        machineId: this.config.machineId,
      });
      this.markConnectionUsable();
      return;
    }

    const failureBeforeAttempt = this.lastConnectionFailure;
    const generationBeforeAttempt = this.connectionGeneration;

    // Track total authentication attempts
    Metrics.addToCounter(
      Metric.FACTORY_APP_JSONRPC_AUTHENTICATION_TOTAL_COUNT,
      1,
      {
        machineConnectionType: this.getMachineConnectionType(),
        clientSurface: this.getClientSurface(),
      }
    );

    try {
      const credential = await getDaemonAuthenticationCredential(this.config);
      if (!credential) {
        // A Local connection only exists on desktop, where the Electron main
        // process owns credential state and the renderer's boot-time connect
        // can race it: a single empty token read there is transient, not
        // proof of sign-out, so keep it retryable and let the poll/reconnect
        // budgets absorb it. A genuinely signed-out user still exhausts the
        // poll and surfaces this same NoToken failure. Non-local connections
        // keep the permanent classification ("please sign in").
        throw createConnectionFailure(ConnectionFailureReason.NoToken, {
          retryable: this.config.machineType === MachineType.Local,
        });
      }

      const actAsGrant = await this.config.getActAsGrant?.();
      const { getSharedSessionGrant } = this.config;
      const sharedSessionGrant =
        actAsGrant || !getSharedSessionGrant
          ? undefined
          : skipWake
            ? await getSharedSessionGrant({ skipWake: true })
            : await getSharedSessionGrant();

      await this.authenticateDaemon(credential, {
        actAsGrant,
        sharedSessionGrant,
      });

      // Track authentication success metric
      Metrics.addToCounter(
        Metric.FACTORY_APP_JSONRPC_AUTHENTICATION_SUCCESS_COUNT,
        1,
        {
          machineConnectionType: this.getMachineConnectionType(),
          clientSurface: this.getClientSurface(),
        }
      );

      logInfo('[Daemon] Auto-authentication successful on connection', {
        machineId: this.config.machineId,
      });
      this.markConnectionUsable();
    } catch (error) {
      const failure =
        error instanceof ConnectionFailureError
          ? error
          : isAuthenticationError(error)
            ? createConnectionFailure(ConnectionFailureReason.NoToken, {
                cause: error,
              })
            : createConnectionFailure(ConnectionFailureReason.Unknown, {
                cause: error instanceof Error ? error : undefined,
              });

      // A relay that refuses the route (ComputerOffline, for one) acks relay
      // auth and then closes. The socket stops being OPEN when the close frame
      // arrives, but the close event that carries the code can land after
      // daemon.authenticate has already failed as not connected. Disconnecting
      // first would swallow that event (an intentional WebSocket close emits
      // none), so let the peer's close classify the failure. A manual
      // disconnect closed the socket itself, so no close event is coming.
      if (
        failure.reason === ConnectionFailureReason.Unknown &&
        !this.manuallyDisconnected &&
        this.connectionGeneration === generationBeforeAttempt &&
        !this.daemonClient.isConnected()
      ) {
        await this.waitForPeerClose();
      }

      // handleConnectionClose runs synchronously on the transport close and
      // may already have classified this from the peer's close code; this
      // catch lands afterwards as a microtask, so it must not clobber a more
      // specific reason with Unknown. Only a classification made during this
      // attempt counts: lastConnectionFailure survives failed attempts, so
      // comparing against null would resurface a previous attempt's failure.
      const classifiedDuringAttempt =
        this.lastConnectionFailure !== failureBeforeAttempt
          ? this.lastConnectionFailure
          : null;
      const preserved =
        failure.reason === ConnectionFailureReason.Unknown &&
        classifiedDuringAttempt != null
          ? classifiedDuringAttempt
          : failure;
      this.lastConnectionFailure = preserved;
      logWarn('[Daemon] Daemon authentication failed', {
        reason: preserved.reason,
        retryable: preserved.retryable,
        cause: failure.originalError ?? failure,
      });
      if (!preserved.retryable) {
        this.config.onAuthenticationError?.(preserved);
      }
      this.daemonClient.disconnect();
      this.emit('error', preserved);
      this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());

      throw preserved;
    }
  }

  /**
   * Authenticate with the daemon. Translates daemon auth errors into
   * ConnectionFailureError.
   */
  private async authenticateDaemon(
    credential: DaemonAuthenticationCredential,
    grants: { actAsGrant?: string; sharedSessionGrant?: string }
  ): Promise<void> {
    try {
      await this.authenticate(credential, grants);
    } catch (error) {
      if (error instanceof ConnectionFailureError) {
        throw error;
      }
      if (error instanceof DaemonClientJsonRpcRequestError) {
        const { reason, message } = classifyDaemonAuthenticateError(
          error.error
        );
        throw createConnectionFailure(reason, { cause: error, message });
      }
      if (isAuthenticationError(error)) {
        throw createConnectionFailure(ConnectionFailureReason.AuthRejected, {
          cause: error,
        });
      }
      if (error instanceof DaemonClientRequestTimeoutError) {
        throw createConnectionFailure(ConnectionFailureReason.DaemonTimeout, {
          cause: error,
        });
      }
      throw createConnectionFailure(ConnectionFailureReason.Unknown, {
        cause: error instanceof Error ? error : undefined,
      });
    }
  }

  private handleConnectionError(error: Error): void {
    if (
      error instanceof RelayConnectionError ||
      error instanceof ConnectionFailureError
    ) {
      this.lastConnectionFailure = classifyConnectError(error);
      if (
        error instanceof RelayConnectionError &&
        error.retryDelayMs !== undefined
      ) {
        this.pendingSecureAutoReconnect = { delayMs: error.retryDelayMs };
      } else {
        this.pendingSecureAutoReconnect = null;
      }
    }
  }

  private handleConnectionClose(code: number, reason: string): void {
    const sessionIds = this.sessionStateManager
      .getAllSessionIds()
      .filter((sessionId) => {
        const sessionManager =
          this.sessionStateManager.getSessionManager(sessionId);
        return (
          sessionManager?.getMachineId() === this.config.machineId &&
          sessionManager.getLoadState() === SessionLoadState.Loaded
        );
      });
    const sessionIdLimit = 5;
    logWarn('[Daemon] Connection closed', {
      machineId: this.config.machineId,
      connectionId: this.lastConnectionId ?? undefined,
      sessionIds: sessionIds.slice(0, sessionIdLimit),
      count: sessionIds.length,
      limit: sessionIdLimit,
      truncated: sessionIds.length > sessionIdLimit,
      code,
      reason,
      graceful: this.manuallyDisconnected,
    });
    this.lastConnectionId = null;
    this.lastTransportClose = { code, at: Date.now() };

    // Reset authentication state on disconnect
    const wasAuthenticated = this._isAuthenticated;
    this._isAuthenticated = false;
    this.authenticationPromise = null;
    this.connectionGeneration += 1;
    const { resolveDead } = this.livenessMonitor.onConnectionClosed();

    // Keep prompt-owning sessions in the inactive response path while also
    // distinguishing transport loss from daemon-reported session inactivity.
    // The first reconnect snapshot can temporarily omit a still-pending prompt
    // while the worker is being restored.
    for (const permission of this.permissionHandler.getPendingPermissions()) {
      this.sessionStateManager.markSessionInactive(permission.sessionId);
      this.transportInterruptedPromptSessions.add(permission.sessionId);
      this.reconnectSnapshotOmittedPromptIds.delete(permission.sessionId);
    }
    for (const request of this.askUserHandler.getPendingAskUserRequests()) {
      this.sessionStateManager.markSessionInactive(request.sessionId);
      this.transportInterruptedPromptSessions.add(request.sessionId);
      this.reconnectSnapshotOmittedPromptIds.delete(request.sessionId);
    }
    for (const request of this.pickOptionsHandler.getPendingPickOptionsRequests()) {
      this.sessionStateManager.markSessionInactive(request.sessionId);
      this.transportInterruptedPromptSessions.add(request.sessionId);
      this.reconnectSnapshotOmittedPromptIds.delete(request.sessionId);
    }

    // Prefer the peer's own close code over a generic ConnectionLost. Only a
    // failure recorded since this connection opened outranks it: one left over
    // from an earlier connection would hide every later close code.
    const failureForThisConnection =
      this.lastConnectionFailure === this.failureBeforeConnectionOpen
        ? null
        : this.lastConnectionFailure;
    if (!failureForThisConnection && !this.manuallyDisconnected) {
      this.lastConnectionFailure = createConnectionFailure(
        failureReasonFromCloseCode(code) ??
          ConnectionFailureReason.ConnectionLost
      );
    }

    this.activity.disconnect(this.config.machineId);
    // A live encrypted session that failed locally or on its first peer/record
    // violation reconnects automatically with a fresh handshake (including for
    // Computers, without calling ensureRunning so a hibernated sandbox is never
    // woken). The delay and retry cap come from SecureChannelRetryTracker.
    // Arm the timer BEFORE emitting Disconnected and StatusChanged so listeners
    // (such as frontend ConnectionRuntime and CLI MachineInventory) observe
    // Reconnecting directly without a transient Paused/Failed snapshot.
    const secureReconnect =
      wasAuthenticated &&
      !this.isPolling &&
      this.pendingConnection === null &&
      this.pendingSecureReconnect === null &&
      !this.isReconnecting &&
      this.isRetryAllowed() &&
      !this.manuallyDisconnected &&
      !this.destroyed
        ? this.pendingSecureAutoReconnect
        : null;
    if (secureReconnect) {
      this.pendingSecureAutoReconnect = null;
      this.armSecureReconnectTimer(secureReconnect.delayMs);
    } else if (!this.isReconnecting) {
      this.pendingSecureAutoReconnect = null;
    }
    try {
      // Emit disconnected event first so handlers can access pending requests if needed
      this.emit(
        ConnectionState.Disconnected,
        code,
        reason,
        !this.isReconnecting && !this.reconnectsAfterClose(code)
      );

      // DaemonClient handles clearing its own pending requests on close

      // Don't clear permissions on connection close - they should persist across reconnects
      // Permissions are tied to daemon state, not connection state
      // They will timeout naturally or be cleared on manual disconnect

      // Keep queued messages visible across the drop. The next load reconciles
      // the interrupted entries against the daemon's queue.
      this.sessionStateManager.markDaemonQueuesTransportInterruptedForMachine(
        this.config.machineId
      );

      this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());
    } finally {
      resolveDead();
    }
    if (secureReconnect) {
      return;
    }

    // Asked again rather than reused: a Disconnected handler may have
    // disconnected this controller.
    if (!this.isReconnecting && this.reconnectsAfterClose(code)) {
      if (this.reconnectionStrategy.isReconnectDelegated()) {
        void this.runDelegatedReconnect();
      } else {
        this.scheduleReconnect();
      }
    }
  }

  /**
   * Whether a close starts a reconnect, for non-computer connections (local,
   * workspace). Computer connections skip auto-reconnect to avoid waking
   * hibernating machines: an idle pre-connected tab must not resume a paused
   * sandbox and incur compute. Interactive reconnection is instead triggered
   * by handleUserActivity in the active session page, and automation
   * create/run wakes the computer server-side (verifyComputerReady ->
   * ensureRunning and the backend connect path), independent of this client.
   * The exception is a daemon restarting to apply an update: the computer
   * stays running, so reconnecting cannot wake it, and waiting for user
   * activity would leave every open tab disconnected after each update.
   */
  private reconnectsAfterClose(code?: number): boolean {
    return (
      (this.config.machineType !== MachineType.Computer ||
        code === RelayCloseCode.DaemonUpdating) &&
      this.hasEverConnected &&
      this.isRetryAllowed() &&
      !this.manuallyDisconnected &&
      (this.reconnectionStrategy.isReconnectDelegated() ||
        this.reconnectionStrategy.shouldReconnect())
    );
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private armSecureReconnectTimer(delayMs: number): void {
    this.clearReconnectTimer();
    this.isReconnecting = true;
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.attemptSecureReconnect();
    }, delayMs);
  }

  private scheduleSecureReconnect(delayMs: number): void {
    this.armSecureReconnectTimer(delayMs);
    this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());
  }

  private async attemptSecureReconnect(): Promise<void> {
    if (
      this.destroyed ||
      this.manuallyDisconnected ||
      this.isPolling ||
      this.pendingConnection !== null ||
      this.pendingSecureReconnect !== null
    ) {
      this.pendingSecureAutoReconnect = null;
      this.isReconnecting = false;
      return;
    }
    if (this.isFullyConnected()) {
      this.isReconnecting = false;
      return;
    }

    logInfo('[Daemon] Attempting fresh secure-channel reconnect', {
      machineId: this.config.machineId,
    });

    const failureBeforeAttempt = this.lastConnectionFailure;
    let attemptPromise: Promise<boolean> | null = null;
    attemptPromise = (async (): Promise<boolean> => {
      try {
        await this.establishUsableConnection(undefined, {
          skipWake: true,
        });
        return true;
      } catch (error) {
        logWarn('[Daemon] Secure-channel reconnect attempt failed', {
          machineId: this.config.machineId,
          cause: error,
        });
        if (
          this.destroyed ||
          this.manuallyDisconnected ||
          this.isPolling ||
          this.pendingConnection !== null
        ) {
          this.pendingSecureAutoReconnect = null;
          this.isReconnecting = false;
          return false;
        }

        // Preserve this attempt's classified rejection when transport/auth
        // handlers did not already record a new failure (e.g. a non-retryable
        // relay auth rejection that disconnects without emitting 'error').
        if (this.lastConnectionFailure === failureBeforeAttempt) {
          this.lastConnectionFailure = classifyConnectError(error);
        }

        const fallbackRelayError =
          error instanceof RelayConnectionError
            ? error
            : error instanceof ConnectionFailureError &&
                error.originalError instanceof RelayConnectionError
              ? error.originalError
              : undefined;
        const nextReconnect =
          this.pendingSecureAutoReconnect ??
          (fallbackRelayError?.retryDelayMs !== undefined
            ? { delayMs: fallbackRelayError.retryDelayMs }
            : null);
        this.pendingSecureAutoReconnect = null;

        const shouldRetry =
          error instanceof ConnectionFailureError
            ? error.retryable
            : this.isRetryAllowed();

        if (shouldRetry && nextReconnect) {
          this.scheduleSecureReconnect(nextReconnect.delayMs);
          return false;
        }

        this.isReconnecting = false;
        this.activity.disconnect(this.config.machineId);
        this.emit(
          ConnectionState.Disconnected,
          this.lastTransportClose?.code ?? WebSocketCloseCode.NORMAL_CLOSURE,
          'Secure channel reconnection failed',
          true
        );
        this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());
        return false;
      } finally {
        if (this.pendingSecureReconnect === attemptPromise) {
          this.pendingSecureReconnect = null;
        }
      }
    })();

    this.pendingSecureReconnect = attemptPromise;
    await attemptPromise;
  }

  private scheduleReconnect(): void {
    if (!this.reconnectionStrategy.shouldReconnect()) {
      this.emit('error', new Error('Max reconnection attempts reached'));
      this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());
      return;
    }

    this.isReconnecting = true;
    this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());

    // Exponential backoff for reconnection
    const delay = this.reconnectionStrategy.getNextDelay();

    this.reconnectionStrategy.incrementAttempts();

    this.reconnectTimer = setTimeout(() => {
      void this.attemptReconnect();
    }, delay);
  }

  private async attemptReconnect(): Promise<void> {
    this.reconnectTimer = null;
    // The initial connection may have landed after this was scheduled. Only a
    // usable connection cancels it.
    if (this.isFullyConnected()) {
      logInfo('[Daemon] Already connected, skipping reconnection attempt', {
        machineId: this.config.machineId,
      });
      this.isReconnecting = false;
      return;
    }

    // Note: attempts were already incremented in scheduleReconnect()
    const attempt = this.reconnectionStrategy.getAttempts();

    logInfo('[Daemon] Attempting connection', {
      machineId: this.config.machineId,
      attempt,
    });

    try {
      // Computers reconnect automatically only after a daemon update, which
      // leaves them running. The Computer can still pause during the retries,
      // and only the user's own activity may wake it again.
      await this.establishUsableConnection(undefined, {
        skipWake: this.config.machineType === MachineType.Computer,
      });
    } catch (error) {
      logWarn('[Daemon] Reconnection attempt failed', {
        machineId: this.config.machineId,
        attempt,
        cause: error,
      });

      // Teardown already ended recovery; a replacement controller for this
      // machine owns its activity now.
      if (this.destroyed || this.manuallyDisconnected) {
        return;
      }

      // Non-retryable failures (auth rejected, no token) should stop immediately
      const shouldRetry =
        error instanceof ConnectionFailureError
          ? error.retryable
          : this.isRetryAllowed();

      if (shouldRetry && this.reconnectionStrategy.shouldReconnect()) {
        this.scheduleReconnect();
      } else {
        this.emit(
          'error',
          new MetaError('Failed to connect after max attempts')
        );
        this.activity.disconnect(this.config.machineId);
        this.emit(
          ConnectionState.Disconnected,
          WebSocketCloseCode.NORMAL_CLOSURE,
          'Max reconnection attempts reached',
          true
        );
        this.isReconnecting = false;
        this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());
      }
    }
  }

  private async runDelegatedReconnect(): Promise<void> {
    if (this.isReconnecting) {
      return;
    }
    this.isReconnecting = true;
    this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());

    const abortController = new AbortController();
    this.delegatedReconnectAbort = abortController;

    let recovered = false;
    try {
      recovered = await this.pollUntilConnected({
        maxAttempts:
          DaemonSessionController.DELEGATED_RECONNECT_MAX_POLL_ATTEMPTS,
        signal: abortController.signal,
      });
    } catch (error) {
      logWarn('[Daemon] Delegated reconnect poll aborted', {
        machineId: this.config.machineId,
        cause: error,
      });
    } finally {
      if (this.delegatedReconnectAbort === abortController) {
        this.delegatedReconnectAbort = null;
      }
    }

    // A manual disconnect/teardown during the poll aborts the loop; don't fight
    // it by reconnecting or emitting a terminal Disconnected after teardown.
    if (abortController.signal.aborted) {
      return;
    }

    if (recovered) {
      this.isReconnecting = false;
      return;
    }

    this.isReconnecting = false;
    logWarn('[Daemon] Delegated reconnect exhausted; daemon did not recover', {
      machineId: this.config.machineId,
    });
    this.activity.disconnect(this.config.machineId);
    this.emit(
      ConnectionState.Disconnected,
      WebSocketCloseCode.NORMAL_CLOSURE,
      'Daemon did not recover after restart',
      true
    );
    this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());
  }

  get isConnectionPolling(): boolean {
    return this.isPolling;
  }

  /**
   * Authenticate the WebSocket connection with the daemon.
   * Requires an open transport and must complete before session operations.
   * Prevents concurrent authentication attempts.
   * @param credential - WorkOS JWT access token or Factory API key.
   * @param options.actAsGrant - act-as delegation grant (`fdg-...`). When
   *   provided, the operator's `token` plus this grant authenticate the
   *   connection as the target service account on an SA-owned daemon.
   * @param options.sharedSessionGrant - shared-session member grant
   *   (`fdg-...`). When provided, the user's own `token` plus this grant
   *   open a connection limited to one shared session on an SA-owned daemon.
   */
  async authenticate(
    credential: DaemonAuthenticationCredential,
    options?: { actAsGrant?: string; sharedSessionGrant?: string }
  ): Promise<void> {
    // If already authenticated, return immediately
    if (this._isAuthenticated) {
      logInfo(
        '[Daemon] Already authenticated, skipping duplicate authenticate call'
      );
      return;
    }

    // If authentication is already in progress, wait for it to complete
    if (this.authenticationPromise) {
      logInfo('[Daemon] Authentication in progress, waiting for completion');
      await this.authenticationPromise;
      return;
    }

    // Start authentication and store the promise.
    this.authenticationPromise = this.daemonClient
      .authenticate(
        this.buildAuthenticateParams(this.daemonClient, credential, {
          ...options,
          connectAttempt: this.connectAttemptContext,
        })
      )
      .then(
        (result) => {
          // Checked before the flag is set, so a daemon under the floor is
          // never usable: every connection and reconnect becomes usable only
          // through here. Part of the promise every concurrent caller waits
          // on, so a refusal reaches them all.
          this.refuseBelowMinimum(this.daemonClient.peerProtocolVersion);
          this._isAuthenticated = true;
          logInfo('[Daemon] Daemon connection authenticated', {
            machineId: this.config.machineId,
            userId: result?.userId,
            orgId: result?.orgId,
          });
        },
        (error: unknown) => {
          // A daemon under the floor that also refuses the credential is
          // refused for its version: no credential would make it usable.
          if (
            error instanceof DaemonClientJsonRpcRequestError &&
            error.peerProtocolVersion !== undefined
          ) {
            this.refuseBelowMinimum(error.peerProtocolVersion);
          }
          throw error;
        }
      );

    try {
      await this.authenticationPromise;
    } finally {
      // Clear the promise whether success or failure
      this.authenticationPromise = null;
    }
  }

  /**
   * Refuses a daemon that reports a protocol below
   * `config.minimumPeerProtocolVersion`, or none. Permanent for this daemon:
   * only updating it clears the failure.
   */
  private refuseBelowMinimum(peer: string | undefined): void {
    const minimum = this.config.minimumPeerProtocolVersion;
    if (minimum === undefined || isProtocolVersionAtLeast(peer, minimum)) {
      return;
    }
    throw new ConnectionFailureError(ConnectionFailureReason.ProtocolMismatch, {
      retryable: false,
      cause: new PeerProtocolTooOldError(peer, minimum),
      message: `The daemon reports protocol ${peer ?? 'unknown'}; this client needs ${minimum} or newer.`,
    });
  }

  /**
   * `daemon.authenticate` params for a connection of this controller.
   * metadata.tracing carries client app + machine context so daemon spans
   * have it even when the browser's OTLP export fails (ad blockers).
   */
  private buildAuthenticateParams(
    client: IDaemonClient,
    credential: DaemonAuthenticationCredential,
    options: {
      actAsGrant?: string;
      sharedSessionGrant?: string;
      connectAttempt?: ComputerConnectSliRunContext | null;
    }
  ): Parameters<IDaemonClient['authenticate']>[0] {
    const connectionId = client.getConnectionId();
    const { connectAttempt } = options;
    return {
      ...credential,
      ...(options.actAsGrant && { actAsGrant: options.actAsGrant }),
      ...(options.sharedSessionGrant && {
        sharedSessionGrant: options.sharedSessionGrant,
      }),
      ...(connectionId && { connectionId }),
      caller: this.getFactoryClientType(),
      metadata: {
        tracing: {
          ...client.getTracingMetadata(),
          app: this.getClientSurface(),
          ...(connectAttempt && {
            connectAttemptId: connectAttempt.connectAttemptId,
            connectAttemptTrigger: connectAttempt.connectAttemptTrigger,
          }),
        },
        ...(this.config.sdk && { sdk: this.config.sdk }),
      },
    };
  }

  async logout(): Promise<void> {
    if (!this._isAuthenticated) {
      return;
    }

    await this.daemonClient.logout();
    this._isAuthenticated = false;
    this.authenticationPromise = null;
    // Logout invalidates the daemon-side state behind this machine's
    // sessions, so their prompts can never be answered; clear them. Prompts
    // owned by other machines' sessions live in the same shared stores and
    // must be left alone.
    this.clearPromptsForOwnedSessions();
    this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());
  }

  disconnect(): void {
    this.manuallyDisconnected = true;
    this.connectionGeneration += 1;
    this.livenessMonitor.onManualDisconnect();
    for (const endWait of [...this.peerCloseWaits]) {
      endWait();
    }
    for (const endRead of [...this.wakeReadEnds]) {
      endRead();
    }
    this.clearReconnectTimer();
    this.pendingSecureAutoReconnect = null;
    this.pendingChildSessionHydrations.clear();
    this.delegatedReconnectAbort?.abort();
    this.delegatedReconnectAbort = null;
    this.isReconnecting = false;
    this._isAuthenticated = false;
    this.authenticationPromise = null;
    // Pending prompts intentionally survive disconnect: the daemon still
    // holds them (like transcripts), and the loadSession reconcile drops any
    // that went stale while we were away.
    // An intentional close raises no close event on the WebSocket transport,
    // so the machine's activity rows go stale here, not in handleConnectionClose.
    this.activity.disconnect(this.config.machineId);
    this.daemonClient.destroy();
    this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());
  }

  /**
   * Clear pending prompts owned by this controller's machine, leaving other
   * machines' prompt state in the shared stores untouched.
   *
   * Ownership resolves from the machineId stamped on the record at intake,
   * falling back to the session's manager binding when absent — the same
   * identity the emission predicate uses, so a prompt this machine surfaced
   * (including one taken in while its session was still `''`-bound optimistic
   * or whose manager was since evicted) is cleared by this machine's logout.
   */
  private clearPromptsForOwnedSessions(): void {
    for (const permission of this.permissionHandler.getPendingPermissions()) {
      if (this.getPromptOwnership(permission) === 'owned') {
        this.permissionHandler.clearPermission(permission.requestId, {
          emitResolved: true,
        });
      }
    }
    this.permissionHandler.forgetDroppedAnswers(
      (permission) => this.getPromptOwnership(permission) === 'owned'
    );
    for (const request of this.askUserHandler.getPendingAskUserRequests()) {
      if (this.getPromptOwnership(request) === 'owned') {
        this.askUserHandler.clearAskUser(request.requestId);
      }
    }
    for (const request of this.pickOptionsHandler.getPendingPickOptionsRequests()) {
      if (this.getPromptOwnership(request) === 'owned') {
        this.pickOptionsHandler.clearPickOptions(request.requestId);
      }
    }
  }

  /**
   * Holds a session's manager for the reply that installs it. Other messages
   * read in the reply's pass can register sessions and must not evict this
   * one, so release once that pass is left. The release ends the hold on the
   * manager held: a lookup by id may return a replacement by then.
   */
  private holdSessionManager(sessionId: string) {
    const manager = this.sessionStateManager.getSessionManager(sessionId);
    if (!manager) return undefined;
    const load = manager.beginLoad();
    return { manager, load, release: () => manager.endLoad(load) };
  }

  /**
   * Send `initialize_session` to the daemon, transparently retrying on
   * RequestTimeoutError up to INITIALIZE_SESSION_MAX_ATTEMPTS. Other errors
   * (auth failure, JSON-RPC error, transport closed) are not retried — they
   * indicate a non-transient problem the user must see immediately.
   *
   * On the daemon side, `handleInitializeSession` is keyed by `sessionId`
   * (which is generated client-side and reused across retries), so a retry
   * with the same sessionId will be deduped if the previous attempt
   * eventually succeeded; otherwise it spawns a fresh attempt.
   */
  private async initializeSessionWithRetry(
    params: DaemonInitializeSessionRequestParams,
    options: { timeout?: number } | undefined,
    reply: { answered: boolean },
    lifetime: LoadPromptEvidence | undefined
  ): Promise<InitializeSessionResult> {
    const perAttemptTimeout = options?.timeout ?? SESSION_REQUEST_TIMEOUT;
    const maxAttempts = INITIALIZE_SESSION_MAX_ATTEMPTS;
    let lastError: unknown;

    const daemonParams = this.toDaemonInitializeSessionParams(params);
    const held: {
      session?: ReturnType<DaemonSessionController['holdSessionManager']>;
    } = {};

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        const result = await this.daemonClient.initializeSession(daemonParams, {
          timeout: perAttemptTimeout,
          onResponse: (answer) => {
            reply.answered = true;
            // A closed session's state is gone; the cancel below rejects.
            if (lifetime?.cancelled) return;
            held.session = this.holdSessionManager(answer.sessionId);
            this.installInitializedSession(params, answer);
          },
        });
        if (lifetime?.cancelled) {
          throw new OperationCanceledError('initializeSession');
        }
        // A close read behind the answer removed the session it was installed
        // into, so it is installed into the session registered now, and that
        // install fails when there is none.
        if (
          this.sessionStateManager.getSessionManager(result.sessionId) !==
          held.session?.manager
        ) {
          this.installInitializedSession(params, result);
        }
        return result;
      } catch (error) {
        lastError = error;
        // Once the daemon has answered, a failure is the install's own: no
        // other attempt would answer it, whatever error a listener threw.
        const isTimeout =
          !reply.answered && error instanceof DaemonClientRequestTimeoutError;
        // A closed session's caller is gone: a retry landing after the daemon
        // finished and closed this attempt would open a worker nothing closes.
        const willRetry =
          isTimeout && attempt < maxAttempts && !lifetime?.cancelled;
        if (!willRetry) {
          throw error;
        }
        logWarn('[Daemon] initializeSession timed out; retrying', {
          sessionId: params.sessionId,
          machineId: params.machineId,
          attempt,
          maxAttempts,
          timeout: perAttemptTimeout,
        });
      } finally {
        held.session?.release();
      }
    }
    // Unreachable: the loop either returns or throws on the final attempt.
    throw lastError instanceof Error
      ? lastError
      : new Error('initializeSession failed without error');
  }

  /**
   * The initialize as the daemon is sent it: with this client's declared
   * capabilities unless the call declared its own, and with the Computer's id
   * in place of a shared-session member's routing key. Such a connection is
   * keyed `<computerId>/<sessionId>`, but the daemon records `machineId` as
   * the session's Computer only when it is a bare Computer id, so the routing
   * key would store the session without a `computerId`, which makes it
   * unjoinable by link.
   */
  private toDaemonInitializeSessionParams(
    params: DaemonInitializeSessionRequestParams
  ): DaemonInitializeSessionRequestParams {
    const declared = {
      ...params,
      clientCapabilities:
        params.clientCapabilities ?? this.config.clientCapabilities,
    };
    if (
      this.config.machineType !== MachineType.Computer ||
      this.config.computerId === undefined ||
      params.machineId !== this.config.machineId
    ) {
      return declared;
    }
    return { ...declared, machineId: this.config.computerId };
  }

  async initializeSession(
    params: DaemonInitializeSessionControllerParams,
    options?: { timeout?: number }
  ): Promise<InitializeSessionResult> {
    if (params.sessionId === undefined) {
      return await this.performInitializeSession(params, options);
    }
    const lifetime = this.openLoadPromptEvidence(params.sessionId);
    const initPromise = this.performInitializeSession(
      params,
      options,
      lifetime
    );
    this.sessionLoadInFlight.set(params.sessionId, initPromise);
    this.daemonClient.setPendingSessionReady?.(params.sessionId, initPromise);
    try {
      return await initPromise;
    } finally {
      this.closeLoadPromptEvidence(params.sessionId, lifetime);
      if (this.sessionLoadInFlight.get(params.sessionId) === initPromise) {
        this.sessionLoadInFlight.delete(params.sessionId);
      }
    }
  }

  private async performInitializeSession(
    params: DaemonInitializeSessionRequestParams,
    options?: { timeout?: number },
    lifetime?: LoadPromptEvidence
  ): Promise<InitializeSessionResult> {
    const reply = { answered: false };
    try {
      return await this.initializeSessionWithRetry(
        params,
        options,
        reply,
        lifetime
      );
    } catch (error) {
      if (!reply.answered) {
        logWarn('[Daemon] Session initialization failed', {
          sessionId: params.sessionId,
          cause: error,
        });
      }
      throw error;
    }
  }

  /**
   * Installs an initialize answer in the pass that matches it, so a load
   * reply or notification read behind it lands on top of it.
   */
  private installInitializedSession(
    params: DaemonInitializeSessionRequestParams,
    result: InitializeSessionResult
  ): void {
    // Note: Machine ID was already set by markSessionLoading
    // No need to set it again here
    if (result.session.title) {
      this.sessionStateManager
        .getSessionManager(result.sessionId)
        ?.getStore()
        .setTitle(result.session.title);
    }
    this.sessionStateManager.initializeSession(
      result.sessionId,
      result.session.messages,
      { hasOlderMessages: result.hasOlderMessages ?? false }
    );

    // An explicitly requested worktree runs at the checkout root the daemon
    // selected. A plain session can instead adopt metadata for a checkout
    // while keeping the subdirectory the caller requested as its cwd.
    const effectiveCwd =
      params.worktree === true
        ? (result.worktree?.path ?? params.cwd)
        : params.cwd;
    const sessionManager = this.sessionStateManager.getSessionManager(
      result.sessionId
    );
    sessionManager?.getStore().setCwd(effectiveCwd ?? null);
    const {
      callingSessionId: tagCallingSessionId,
      callingToolUseId: tagCallingToolUseId,
    } = getSubagentCallingMetadata(params.tags);
    // Use explicit callingMetadata if provided, otherwise fall back to tags.
    const callingSessionId =
      params.callingMetadata?.callingSessionId ?? tagCallingSessionId;
    const callingToolUseId =
      params.callingMetadata?.callingToolUseId ?? tagCallingToolUseId;
    if (result.session.title) {
      sessionManager?.getStore().setTitle(result.session.title);
    }
    this.sessionStateManager.recordCallingInvocation(result.sessionId, {
      machineId: this.config.machineId,
      callingSessionId,
      callingToolUseId,
      isLiveInvocation: true,
    });
    // Seed spawn options so ensureSessionLoaded can replay them on re-load.
    this.sessionStateManager.setSessionLoadOptions(result.sessionId, {
      ...DaemonLoadSessionSpawnOptionsSchema.parse({
        disableInactivityTimeout: params.disableInactivityTimeout,
        disableBuiltinSkills: params.disableBuiltinSkills,
        runtimeSettingsPath: params.runtimeSettingsPath,
        structuredOutputFormat: params.structuredOutputFormat,
      }),
      mcpOAuthCallbackUri: params.mcpOAuthCallbackUri,
      mcpServers: params.mcpServers,
      autoRejectPermissionRequests: params.autoRejectPermissionRequests,
      clientCapabilities: params.clientCapabilities,
    });

    // Emit AFTER terminal is created so listeners see the terminal already exists
    this.emit(DroidEvent.SessionInitialized, {
      sessionId: result.sessionId,
      hostId: result.hostId,
      cwd: effectiveCwd,
      repoRoot: result.worktree?.repoRoot,
      // Reflect only what the connected daemon actually reported. Never
      // synthesize a lifecycle from `params.worktreeLifecycle` (the value the
      // client asked for, which an older daemon may not have honored). A
      // reported worktree with no lifecycle is passed through as it stands:
      // the daemon records none for a checkout it adopted rather than created.
      worktree: result.worktree?.repoRoot
        ? {
            branch: result.worktree.branch,
            lifecycle: result.worktree.lifecycle,
            ...(result.worktree.parentWorktreePath
              ? { parentWorktreePath: result.worktree.parentWorktreePath }
              : {}),
            path: result.worktree.path,
            repoRoot: result.worktree.repoRoot,
          }
        : undefined,
      selectedWorkspaceId: params.workspaceId,
      callingSessionId,
      callingToolUseId,
      decompSessionType: params.decompSessionType,
      tags: params.tags,
    });

    logInfo('[Daemon] Session initialized', {
      sessionId: result.sessionId,
    });

    // Populate SSM store with initial settings from the daemon response
    if (sessionManager) {
      const store = sessionManager.getStore();
      const s = result.settings;
      if (s.modelId !== undefined) store.setModelId(s.modelId);
      if (s.reasoningEffort !== undefined)
        store.setReasoningEffort(s.reasoningEffort);
      // Absent = active slot is not routed, so clear.
      store.setRoutedModelId(s.routedModelId ?? null);
      store.setRoutedReasoningEffort(s.routedReasoningEffort ?? null);
      if (s.interactionMode !== undefined)
        store.setInteractionMode(s.interactionMode);
      if (s.autonomyLevel !== undefined)
        store.setAutonomyLevel(s.autonomyLevel);
      if (s.specModeModelId !== undefined)
        store.setSpecModeModelId(s.specModeModelId ?? null);
      if (s.specModeReasoningEffort !== undefined)
        store.setSpecModeReasoningEffort(s.specModeReasoningEffort ?? null);
      store.setMissionSettings(s.missionSettings ?? null);
      store.setFusion(s.fusion);
      if (s.tags !== undefined || params.tags !== undefined) {
        store.setTags(s.tags ?? params.tags ?? null);
      }
      if (s.artifacts !== undefined) {
        store.setArtifacts(s.artifacts);
      }
      store.setMigrationActive(
        s.migrationActive ?? false,
        s.migrationDirectory
      );
      store.setSharedFolderPath(s.sharedFolderPath ?? null);
      store.setContentsCloudSync(s.contentsCloudSync === true);
      store.setHasPendingStandardRestore(s.hasPendingStandardRestore ?? false);
      if (s.compactionThresholdCheckEnabled !== undefined) {
        store.setCompactionThresholdCheckEnabled(
          s.compactionThresholdCheckEnabled
        );
      }
      if (s.sandbox !== undefined) {
        store.setSandbox(s.sandbox);
      }
      if (result.availableModels) {
        store.setAvailableModels(result.availableModels);
      }
      store.notify(SessionStateEvent.SettingsUpdated);
    }

    this.emit(DroidEvent.SessionSettingsUpdated, {
      sessionId: result.sessionId,
      settings: result.settings,
    });
  }

  /**
   * Auto-loads sessions that the controller has previously loaded but that
   * have since transitioned out of `Loaded` (e.g. daemon-side inactivity
   * cleanup). An owned initialize/load is awaited even when a local snapshot
   * is already Loaded. Unknown sessions and Loading sessions without an owned
   * operation pass through without a speculative load.
   */
  async ensureSessionLoaded(
    sessionId: string,
    options: DispatchAdmission = {}
  ): Promise<void> {
    if (options.beforeDispatch?.() === false) {
      throw new OperationCanceledError('loadSession');
    }
    const inFlight = this.sessionLoadInFlight.get(sessionId);
    if (inFlight) {
      await inFlight;
      return;
    }
    const manager = this.sessionStateManager.getSessionManager(sessionId);
    if (!manager) {
      return;
    }
    const loadState = manager.getLoadState();
    if (loadState === SessionLoadState.Loaded) {
      return;
    }
    if (loadState !== SessionLoadState.NotLoaded) {
      return;
    }
    const stashed =
      this.sessionStateManager.getSessionLoadOptions(sessionId) ?? {};
    // Speculative self-resume: an internal resume that must not claim a client
    // surface, so no origin/source hint is supplied.
    await this.loadSession({
      ...stashed,
      ...options,
      sessionId,
      sessionOriginHint: undefined,
      sessionSource: undefined,
    });
  }

  /**
   * Whether this controller currently owns an initialize or load operation for
   * the session. A false result after a failed operation means shared Loading
   * or Loaded state has no newer operation responsible for completing it.
   */
  isSessionLoadInFlight(sessionId: string): boolean {
    return this.sessionLoadInFlight.has(sessionId);
  }

  /**
   * Waits for an in-flight `loadSession` only until its newest message window
   * and `olderMessagesCursor` have been committed to `sessionStateManager`,
   * without waiting on post-load work such as `terminal.list`.
   */
  async awaitSessionMessagesLoaded(sessionId: string): Promise<boolean> {
    const inFlight = this.sessionMessagesLoadInFlight.get(sessionId);
    if (inFlight) {
      return await inFlight.promise;
    }
    return (
      this.sessionStateManager.getSessionLoadState(sessionId) ===
      SessionLoadState.Loaded
    );
  }

  /**
   * Follows the Task subagents a loaded parent still runs, as their launch
   * notification does for a client attached then: a client that loads the
   * parent after they started never receives that notification. A pending
   * subagent has no session yet; its launch notification still comes.
   */
  attachRunningChildSessions(parentSessionId: string): void {
    for (const {
      childSessionId,
      status,
    } of this.sessionStateManager.getSubagentInvocationSummariesForParent(
      parentSessionId
    )) {
      if (status !== TaskInvocationStatus.Running) continue;
      this.trackedChildSessionIds.add(childSessionId);
      this.sessionStateManager.registerOptimisticChildSession({
        parentSessionId,
        childSessionId,
        machineId: this.config.machineId,
      });
      this.hydrateChildSession(childSessionId);
    }
  }

  /**
   * Ensures the current daemon connection is subscribed to a child session.
   * Loaded state only describes the local snapshot; listener attachment is
   * scoped to one daemon connection and must be restored after reconnect.
   */
  async ensureChildSessionAttached(sessionId: string): Promise<void> {
    const manager = this.sessionStateManager.getSessionManager(sessionId);
    if (!manager) {
      return;
    }
    this.trackedChildSessionIds.add(sessionId);

    const loadState = manager.getLoadState();
    if (
      loadState === SessionLoadState.Loaded &&
      this.childSessionAttachmentGeneration.get(sessionId) ===
        this.connectionGeneration
    ) {
      return;
    }

    // A failed load releases only the Loading claim it made (loadSession), so
    // a child that stays Loaded is retried on the next attachment.
    const inFlight = this.sessionLoadInFlight.get(sessionId);
    if (inFlight) {
      await inFlight;
      return;
    }
    if (loadState === SessionLoadState.Loading) {
      return;
    }

    const stashed =
      this.sessionStateManager.getSessionLoadOptions(sessionId) ?? {};
    await this.loadSession({
      ...stashed,
      sessionId,
      sessionOriginHint: undefined,
      sessionSource: undefined,
    });
  }

  private reattachLoadedChildSessions(): void {
    for (const sessionId of this.trackedChildSessionIds) {
      if (
        this.sessionStateManager.getSessionLoadState(sessionId) !==
        SessionLoadState.Loaded
      ) {
        continue;
      }

      // Terminal invocations can never produce another event, so their local
      // snapshot stays accurate without a listener. Reattaching them would cost
      // one loadSession (and its full transcript payload) per child ever seen
      // in this connection, so restore only the still-running ones. A user who
      // opens a finished child's panel reattaches it on demand via
      // ensureChildSessionAttached.
      const invocationSummary =
        this.sessionStateManager.getSubagentInvocationSummary(sessionId);
      if (
        invocationSummary !== undefined &&
        TERMINAL_TASK_INVOCATION_STATUSES.has(invocationSummary.status)
      ) {
        continue;
      }

      void this.ensureChildSessionAttached(sessionId).catch((error) => {
        logWarn('[Daemon] Failed to reattach child session after reconnect', {
          sessionId,
          cause: error,
        });
      });
    }
  }

  loadSession(
    params: DaemonLoadSessionControllerParams
  ): Promise<LoadSessionResult> {
    // Earlier loads and in-flight waiters join this promise, so it must already
    // resolve through this load's own supersession: a load superseded while
    // others wait on it hands them its superseder's result. Joining this
    // promise, not an inner attempt, also resumes joiners after the caller
    // that started the load, once its cleanup has run.
    const load: Promise<LoadSessionResult> = this.runLoadSession(
      params,
      () => load
    );
    this.sessionLoadInFlight.set(params.sessionId, load);
    return load;
  }

  private async runLoadSession(
    params: DaemonLoadSessionControllerParams,
    self: () => Promise<LoadSessionResult>
  ): Promise<LoadSessionResult> {
    const connectionGeneration = this.connectionGeneration;
    const evidence = this.openLoadPromptEvidence(params.sessionId);
    // Close, teardown, or a newer snapshot ends the load: each continuation
    // checks before acting.
    const live = <T>(value: T): T => {
      if (evidence.cancelled || evidence.supersededBy) {
        throw new OperationCanceledError('loadSession');
      }
      return value;
    };
    let resolveMessagesLoaded!: (committed: boolean) => void;
    let messagesSettled = false;
    const messagesLoadedEntry = {
      promise: new Promise<boolean>((resolve) => {
        resolveMessagesLoaded = resolve;
      }),
      settle: (committed: boolean) => {
        if (messagesSettled) return;
        messagesSettled = true;
        if (
          this.sessionMessagesLoadInFlight.get(params.sessionId) ===
          messagesLoadedEntry
        ) {
          this.sessionMessagesLoadInFlight.delete(params.sessionId);
        }
        resolveMessagesLoaded(committed);
      },
    };
    evidence.settleMessagesLoaded = messagesLoadedEntry.settle;
    this.sessionMessagesLoadInFlight.set(params.sessionId, messagesLoadedEntry);
    const attempt = this.performLoadSession(params, {
      evidence,
      live,
      supersedeEarlierLoads: (sent) => {
        // Loads open in start order, so every load opened before this one
        // holds an older snapshot.
        for (const earlier of this.loadPromptEvidence.get(params.sessionId) ??
          []) {
          if (earlier === evidence) break;
          earlier.supersededBy = { load: self(), sent };
        }
      },
      onMessagesCommitted: () => {
        messagesLoadedEntry.settle(true);
        for (const earlier of this.loadPromptEvidence.get(params.sessionId) ??
          []) {
          if (earlier === evidence) break;
          if (earlier.supersededBy?.load === self()) {
            earlier.settleMessagesLoaded?.(true);
          }
        }
      },
    });
    try {
      const result = live(await attempt);
      if (
        this.trackedChildSessionIds.has(params.sessionId) &&
        connectionGeneration === this.connectionGeneration
      ) {
        this.childSessionAttachmentGeneration.set(
          params.sessionId,
          connectionGeneration
        );
      }
      return result;
    } catch (error) {
      if (!evidence.cancelled && evidence.supersededBy) {
        return await evidence.supersededBy.load;
      }
      // A Loading entry counts as an active user of its machine, so this load
      // releases the claim it made, and only that: a session that was already
      // Loaded was never downgraded, a missing session recorded its own state,
      // and a newer load or hydration that took the session over keeps it.
      if (
        !isTakenOverLoadError(error) &&
        this.sessionLoadInFlight.get(params.sessionId) === self() &&
        this.sessionStateManager.getSessionLoadState(params.sessionId) ===
          SessionLoadState.Loading
      ) {
        this.sessionStateManager.markSessionNotLoaded(params.sessionId);
      }
      live(undefined);
      throw error;
    } finally {
      messagesLoadedEntry.settle(false);
      this.closeLoadPromptEvidence(params.sessionId, evidence);
      // Reference check: a newer concurrent load may have replaced this entry.
      if (this.sessionLoadInFlight.get(params.sessionId) === self()) {
        this.sessionLoadInFlight.delete(params.sessionId);
      }
    }
  }

  private async performLoadSession(
    { beforeDispatch, ...params }: DaemonLoadSessionControllerParams,
    {
      evidence,
      live,
      supersedeEarlierLoads,
      onMessagesCommitted,
    }: {
      evidence: LoadPromptEvidence;
      live: <T>(value: T) => T;
      supersedeEarlierLoads: (sent: LoadDispatch) => void;
      onMessagesCommitted: () => void;
    }
  ): Promise<LoadSessionResult> {
    const issuedAt = this.sessionStateManager.getArchiveReportSeq();
    let sent = this.loadDispatchNow();
    if (beforeDispatch?.() === false) {
      throw new OperationCanceledError('loadSession');
    }
    // Register session as loading if it's currently inactive
    this.sessionStateManager.markSessionLoading(
      params.sessionId,
      this.config.machineId
    );
    const isBoundHereAtLoadStart =
      this.sessionStateManager
        .getSessionManager(params.sessionId)
        ?.getMachineId() === this.config.machineId;
    const subagentSummaryRevisionBeforeLoad =
      this.sessionStateManager.captureSubagentInvocationSummaryRevision();
    // Held before the first await, to keep the manager's streaming oracle rows.
    const sessionLoad = this.holdSessionManager(params.sessionId);

    // Read when the result arrives: the load may have ended, or another
    // connection may have taken the session over, while it was in flight.
    const arrivalRefusal = (): Error | undefined => {
      if (evidence.cancelled || evidence.supersededBy) {
        return new OperationCanceledError('loadSession');
      }
      const boundMachineId = this.sessionStateManager
        .getSessionManager(params.sessionId)
        ?.getMachineId();
      return isBoundHereAtLoadStart &&
        boundMachineId &&
        boundMachineId !== this.config.machineId
        ? createTakenOverLoadError(params.sessionId, boundMachineId)
        : undefined;
    };
    // The not-found handling below covers the request and the install as far
    // as the result's rows. A failure after them is the install's own, or the
    // answer to a load whose page already loaded the session, whatever its
    // error says.
    let rowsInstalled = false;
    // The queued messages the applied result found the daemon no longer
    // holds: the load that applied it owes their resend, whether or not its
    // call then resolves.
    let queuedMessagesToResubmit: QueuedUserMessageState[] | undefined;
    // The result is applied in the step that reads it, whichever way it
    // arrived, so a notification or another answer read behind it lands on
    // top of it and not under it.
    const apply = (arrival: LoadArrival): Error | undefined => {
      const error = arrivalRefusal();
      if (error) {
        return error;
      }
      // The machine admits only a live session, so its answer outranks an
      // archive report recorded before the load was issued, as a refusal is
      // outranked by a report after it (`recordArchivedRefusal`). One recorded
      // since means the machine admitted this load and then archived it.
      if (
        this.sessionStateManager
          .machinesHoldingArchived(params.sessionId)
          .has(this.config.machineId)
      ) {
        if (
          this.sessionStateManager
            .getArchiveReportsSince(params.sessionId, issuedAt)
            .has(this.config.machineId)
        ) {
          return new SessionArchivedError();
        }
        this.sessionStateManager.reportSessionArchiveState(
          params.sessionId,
          this.config.machineId,
          false
        );
      }
      supersedeEarlierLoads(sent);
      return this.applyLoadResult(params.sessionId, arrival, {
        evidence,
        summaryRevisionAtRequest: subagentSummaryRevisionBeforeLoad,
        held: sessionLoad,
        onMessagesCommitted: () => {
          rowsInstalled = true;
          onMessagesCommitted();
        },
        onQueueReconciled: (queuedMessages) => {
          queuedMessagesToResubmit = queuedMessages;
        },
      });
    };
    const dispatches = () => {
      if (!live(beforeDispatch?.() !== false)) return false;
      // Held through a reconnect, it reads the connection it goes out on.
      sent = this.loadDispatchNow();
      return true;
    };
    let result: LoadSessionResult;
    try {
      const credential = live(
        await getDaemonAuthenticationCredential(this.config)
      );
      if (credential === null) {
        throw new MetaError('No credential available for loadSession', {
          sessionId: params.sessionId,
        });
      }

      // A load's options over the ones kept for the session's self-resume: a
      // normal frontend reload names only sessionId + mcpOAuthCallbackUri, and
      // every option it does not name stays as kept. Explicit params win.
      const loadOptionsOver = (
        kept: SessionLoadReplayOptions = {}
      ): SessionLoadReplayOptions => ({
        disableInactivityTimeout:
          params.disableInactivityTimeout ??
          kept.disableInactivityTimeout ??
          this.config.disableInactivityTimeout,
        disableBuiltinSkills:
          params.disableBuiltinSkills ?? kept.disableBuiltinSkills,
        skipPermissionsUnsafe:
          params.skipPermissionsUnsafe ?? kept.skipPermissionsUnsafe,
        runtimeSettingsPath:
          params.runtimeSettingsPath ?? kept.runtimeSettingsPath,
        structuredOutputFormat: resolveStructuredOutputFormat(kept, params),
        mcpOAuthCallbackUri:
          params.mcpOAuthCallbackUri ?? kept.mcpOAuthCallbackUri,
        mcpServers: params.mcpServers ?? kept.mcpServers,
        autoRejectPermissionRequests:
          params.autoRejectPermissionRequests ??
          kept.autoRejectPermissionRequests,
        // What a call declared for itself, never the controller's default:
        // the default is read again at each load.
        clientCapabilities:
          params.clientCapabilities ?? kept.clientCapabilities,
      });
      const spawnCredential =
        credential.token !== undefined ? credential.token : credential.apiKey;
      const keptOptions = loadOptionsOver(
        this.sessionStateManager.getSessionLoadOptions(params.sessionId)
      );
      const resolvedParams: DaemonLoadSessionRequestParams = {
        ...params,
        ...keptOptions,
        clientCapabilities:
          keptOptions.clientCapabilities ?? this.config.clientCapabilities,
        // The daemon currently discards this legacy spawn-auth field on load.
        // Connection authentication above preserves the credential kind.
        token: spawnCredential,
        loadAllMessages:
          this.getClientType() === 'cli' ? params.loadAllMessages : true,
        messageLimit: params.messageLimit ?? this.config.defaultMessageLimit,
        ...this.getDisplayReadParams(),
      };

      if (beforeDispatch?.() === false) {
        throw new OperationCanceledError('loadSession');
      }
      const keepLoadOptions = () => {
        // Kept once the daemon takes the load, a superseded one too, over
        // what the loads it took before kept: a refused load leaves
        // nothing, and a load answered later never puts back an option
        // an earlier answer replaced.
        if (!evidence.cancelled) {
          const kept = loadOptionsOver(
            this.sessionStateManager.getSessionLoadOptions(params.sessionId)
          );
          this.sessionStateManager.setSessionLoadOptions(params.sessionId, {
            ...DaemonLoadSessionSpawnOptionsSchema.parse(kept),
            mcpOAuthCallbackUri: kept.mcpOAuthCallbackUri,
            mcpServers: kept.mcpServers,
            autoRejectPermissionRequests: kept.autoRejectPermissionRequests,
            clientCapabilities: kept.clientCapabilities,
          });
        }
      };

      const paged = live(
        await this.loadByPage(resolvedParams, {
          beforeDispatch: dispatches,
          take: (page) => {
            keepLoadOptions();
            return apply({ page });
          },
        })
      );
      if (paged) {
        result = paged;
      } else {
        // TODO(CLI-4915): delete this arrival, `LoadReplyGuards` and the
        // other reply-only records once nothing calls `load_session`.
        // A daemon from before `load_session_page`: its reply carries the
        // result, applied in the pass that matches the reply. Share the
        // in-flight load with in-process transports.
        // The reply can arrive after notifications the agent sent later, so
        // what the session holds as the request leaves is read here.
        this.sessionStateManager.discardQueuedNotificationsCoveredByLoad(
          params.sessionId
        );
        evidence.reportedResolvedRequestIds = new Set();
        const requested = this.sessionStateManager.getSessionManager(
          params.sessionId
        );
        const requestedStore = requested?.getStore();
        const guards: LoadReplyGuards = {
          workingStateRevision: requested?.getWorkingStateRevision() ?? 0,
          idleActivityRevision: sessionLoad?.manager.getIdleActivityRevision(),
          agentTurnCompletionRevision: sessionLoad?.manager
            .getStore()
            .getAgentTurnCompletionRevision(),
          backgroundProcessesRevision:
            requestedStore?.getBackgroundProcessesRevision() ?? 0,
          queueSnapshotRevision:
            requestedStore?.getQueueSnapshotRevision() ?? 0,
          attentionRequestsRevision:
            requestedStore?.getAttentionRequestsRevision() ?? 0,
          messageReactionsRevision:
            requestedStore?.getMessageReactionsRevision() ?? 0,
          availableModelsRevision:
            requestedStore?.getAvailableModelsRevision() ?? 0,
          cachedMessageIds: new Set(
            requested?.getMessages().map((message) => message.id)
          ),
        };
        const loadPromise = this.daemonClient.loadSession(resolvedParams, {
          beforeDispatch: dispatches,
          onResponse: (reply) => {
            keepLoadOptions();
            const refusal = apply({ reply, guards });
            if (refusal) {
              throw refusal;
            }
          },
        });
        this.daemonClient.setPendingSessionReady?.(
          params.sessionId,
          loadPromise
        );
        result = live(await loadPromise);
      }
      if (!queuedMessagesToResubmit) {
        throw new MetaError(
          'loadSession resolved without applying its result',
          { sessionId: params.sessionId }
        );
      }
    } catch (error) {
      // Check if this is a "Session not found" error using JSON-RPC error code.
      // Note: DaemonClient throws its own JsonRpcRequestError (from ../errors)
      // which is different from the session-level JsonRpcRequestError (from ./errors).
      // We check both to handle errors from either source.
      const sessionRpcError =
        error instanceof JsonRpcRequestError ? error.rpcError : undefined;
      const daemonRpcError =
        error instanceof DaemonClientJsonRpcRequestError
          ? error.error
          : undefined;
      const errorCode =
        sessionRpcError?.code ?? daemonRpcError?.code ?? undefined;
      const isSessionNotFound =
        !rowsInstalled && errorCode === JsonRpcErrorCode.ENTITY_NOT_FOUND;
      let refusal: SessionNotFoundError | undefined;
      if (error instanceof SessionArchivedError) {
        // The archive check turned the load down: the report is already recorded.
        refusal = error;
      } else if (
        isSessionNotFound &&
        getSessionNotFoundReason(error) === DaemonSessionNotFoundReason.Archived
      ) {
        refusal = new SessionArchivedError();
        // Recorded even by a superseded load: what the machine reported
        // since, not which load owns the session, decides whether the answer
        // is still current.
        this.recordArchivedRefusal(params.sessionId, issuedAt);
      } else if (isSessionNotFound) {
        refusal = new SessionNotFoundError();
      }
      live(undefined);
      if (!refusal) {
        const sessionManager = this.sessionStateManager.getSessionManager(
          params.sessionId
        );
        if (sessionManager && queuedMessagesToResubmit?.length) {
          // A close marks these interrupted, and the next load drops an
          // interrupted entry its daemon does not admit: they cannot wait
          // for it.
          const queueStage = resubmitQueuedMessages({
            daemonClient: this.daemonClient,
            sessionId: params.sessionId,
            sessionManager,
            queuedMessages: queuedMessagesToResubmit,
            live,
          });
          live(await queueStage);
        }
        throw error;
      }
      // Marking the session not found removes its pending spec handoff
      // start, so report the handoff first.
      this.failPendingSpecHandoff(params.sessionId, refusal);
      if (!(refusal instanceof SessionArchivedError)) {
        this.recordSessionNotFound(params.sessionId);
      }
      throw refusal;
    } finally {
      sessionLoad?.release();
    }

    await this.runLoadFollowUps(params.sessionId, {
      result,
      queuedMessagesToResubmit,
      live,
    });
    return result;
  }

  /**
   * Loads with `load_session_page`. The result arrives as a page in the
   * session's notification stream, and `take` applies it in the step that
   * reads it, before the acknowledgement this waits for; an error `take`
   * returns instead fails the load. Resolves undefined, with nothing
   * applied, when the daemon is from before the method, and with the page
   * otherwise.
   *
   * An applied page loads the session. A load that fails after its page
   * rejects and leaves the session loaded, whatever the failure says: the
   * daemon admitted this connection in the step that sent the page, so the
   * session holds that page and every notification since.
   */
  private async loadByPage(
    params: DaemonLoadSessionRequestParams,
    {
      beforeDispatch,
      take,
    }: DispatchAdmission & {
      take: (page: SessionPage) => Error | undefined;
    }
  ): Promise<SessionPage | undefined> {
    const requestId = uuidv4();
    const load: { taken?: { page: SessionPage } | { error: unknown } } = {};
    this.pageTakers.set(requestId, (page) => {
      try {
        const refusal = take(page);
        load.taken = refusal ? { error: refusal } : { page };
      } catch (error) {
        load.taken = { error };
        throw error;
      }
    });
    try {
      const acknowledged = this.daemonClient.loadSessionPage(params, {
        requestId,
        beforeDispatch,
      });
      this.daemonClient.setPendingSessionReady?.(
        params.sessionId,
        acknowledged
      );
      await acknowledged;
    } catch (error) {
      const refused = error instanceof DaemonMethodUnsupportedError;
      if (load.taken === undefined) {
        if (refused) return undefined;
        throw error;
      }
      // A daemon that sent the page has the method: this is the failure.
      if (refused) throw error.cause;
      throw error;
    } finally {
      this.pageTakers.delete(requestId);
    }
    if (load.taken === undefined) {
      throw new MetaError('Load acknowledged before its page', {
        sessionId: params.sessionId,
        requestId,
      });
    }
    if ('error' in load.taken) {
      throw load.taken.error;
    }
    return load.taken.page;
  }

  /**
   * Applies a load's result to the session in one synchronous step: every
   * field, with no await between two of them, so no notification is handled
   * against a half-applied result. Returns the cancellation when a subscriber
   * or sending a buffered answer ended the load.
   *
   * `load` is what the load kept since its request: what this client learned
   * about the session's prompts meanwhile, the summary revision read then,
   * and the manager it held.
   */
  private applyLoadResult(
    sessionId: string,
    arrival: LoadArrival,
    load: {
      evidence: LoadPromptEvidence;
      summaryRevisionAtRequest: SubagentSummaryRevision;
      held: ReturnType<DaemonSessionController['holdSessionManager']>;
      onMessagesCommitted: () => void;
      /**
       * Takes the queued messages the daemon no longer holds, for the load
       * to send again, before anything the step still announces can throw.
       */
      onQueueReconciled: (queuedMessages: QueuedUserMessageState[]) => void;
    }
  ): Error | undefined {
    const result = 'page' in arrival ? arrival.page : arrival.reply;
    const guards = 'page' in arrival ? undefined : arrival.guards;
    const { evidence } = load;
    // The result answers interruptions recorded before it, not later closes.
    const connectionGenerationAtResult = this.connectionGeneration;
    const transportInterruptedRequestIdsAtResult =
      this.sessionStateManager
        .getSessionManager(sessionId)
        ?.getTransportInterruptedQueuedRequestIds() ?? new Set();
    const reportedWorkingState = decodeWorkingState(
      result.workingState !== undefined &&
        result.workingState !== DroidWorkingState.Idle
        ? result.workingState
        : result.isAgentLoopInProgress
          ? DroidWorkingState.StreamingAssistantMessage
          : DroidWorkingState.Idle,
      result.activity
    );
    const managerAtResult =
      this.sessionStateManager.getSessionManager(sessionId);
    const turnStateStands =
      guards === undefined ||
      managerAtResult?.getWorkingStateRevision() ===
        guards.workingStateRevision;
    // The reports a page is newer than are the ones up to this step. The
    // hydrate below is not one, and a session with no manager has had none.
    const workingStateRevisionAtResult =
      managerAtResult?.getWorkingStateRevision() ?? 0;
    // Only turns ended since the load began: nothing has written the idle
    // refinement, so a sample of a worker at rest, over a session at rest,
    // still says what the worker owes. The revisions are one manager's, so
    // this holds only on the manager the load began on.
    const restingSampleStands =
      !turnStateStands &&
      managerAtResult !== null &&
      managerAtResult === load.held?.manager &&
      managerAtResult.getIdleActivityRevision() ===
        guards?.idleActivityRevision &&
      reportedWorkingState === DroidWorkingState.Idle &&
      managerAtResult.getDroidWorkingState() === DroidWorkingState.Idle;
    const shouldHydrateReportedWorkingState =
      turnStateStands || restingSampleStands;
    // The manager is stable across this synchronous window, so whether the
    // hydration below changes what the session shows is computable here.
    const didHydrateReportedWorkingState =
      shouldHydrateReportedWorkingState &&
      managerAtResult?.getDisplayState() !==
        decodeDisplayState(reportedWorkingState, result.activity);
    // A process notification that landed during the load is newer than the
    // snapshot the response captured.
    const shouldApplyLoadedBackgroundProcesses =
      guards === undefined ||
      (managerAtResult?.getStore().getBackgroundProcessesRevision() ?? 0) ===
        guards.backgroundProcessesRevision;
    // So is a queue notification.
    const shouldApplyLoadedQueueSnapshot =
      guards === undefined ||
      (managerAtResult?.getStore().getQueueSnapshotRevision() ?? 0) ===
        guards.queueSnapshotRevision;
    const shouldApplyLoadedAttentionRequests =
      guards === undefined ||
      (managerAtResult?.getStore().getAttentionRequestsRevision() ?? 0) ===
        guards.attentionRequestsRevision;
    // The last turn ending on record, for a session at rest on the manager the
    // load held. A page's is read at the worker's cut, so it is newer than
    // every ending received before it; a reply's is older than one received
    // during the load.
    const latestAgentTurnOutcome = result.latestAgentTurnOutcome;
    const agentTurnCompletionRevisionAtResult = managerAtResult
      ?.getStore()
      .getAgentTurnCompletionRevision();
    const shouldHydrateLatestAgentTurnOutcome =
      latestAgentTurnOutcome !== undefined &&
      agentTurnCompletionRevisionAtResult !== undefined &&
      managerAtResult === load.held?.manager &&
      (guards === undefined ||
        agentTurnCompletionRevisionAtResult ===
          guards.agentTurnCompletionRevision) &&
      this.getEffectiveWorkingState(reportedWorkingState, sessionId) ===
        DroidWorkingState.Idle;
    // Read before the hydrate, so an unload that lands inside it, from a
    // replayed notification or a subscriber, is later than this.
    const loadStateRevisionBeforeHydrate =
      managerAtResult?.getLoadStateRevision() ?? 0;
    // inactiveSessions flag is cleared after replay below (see try/finally).
    this.sessionStateManager.loadSession(
      sessionId,
      this.config.machineId,
      result.session.messages,
      {
        cwd: result.cwd ?? null,
        hasOlderMessages: result.hasOlderMessages ?? false,
        // The rows a reply can be older than are the ones received during
        // the load; a page is newer than every row held when it is read.
        newestPage: { cachedMessageIdsAtRequest: guards?.cachedMessageIds },
        ...('page' in arrival ? { fromStream: arrival.page } : {}),
        restoresTerminals: this.config.supportsTerminalRestoreOnLoad !== false,
        ...(shouldHydrateReportedWorkingState
          ? {
              workingState: reportedWorkingState,
              activity: result.activity,
            }
          : {}),
        ...(shouldHydrateLatestAgentTurnOutcome && {
          latestAgentTurnOutcome: {
            outcome: latestAgentTurnOutcome,
            liveRevision: agentTurnCompletionRevisionAtResult,
          },
        }),
      }
    );
    load.onMessagesCommitted();
    // A turn the transcript shows has started, though its CREATE_MESSAGE may
    // have been lost with a dropped connection.
    this.inFlightUserMessages.releaseKept(
      sessionId,
      new Set(result.session.messages.map((message) => message.id))
    );
    // A not-found load elsewhere unbinds a child from that computer; this
    // load proves this computer hosts it.
    if (
      managerAtResult?.getMachineId() === '' &&
      managerAtResult.getStore().getCallingSessionId() !== null
    ) {
      this.sessionStateManager.setMachineId(sessionId, this.config.machineId);
    }
    // Hydrate persisted subagent tool-use summaries so the Task renderer can
    // show real counts for subagents whose child sessions are no longer live.
    // A worker announces a child's ending before the ledger this list is read
    // from records it, and a child's own stream is in no order with this one,
    // so a child updated since the request keeps its live summary, however
    // the result arrived.
    if (result.subagentInvocations && result.subagentInvocations.length > 0) {
      this.sessionStateManager.hydrateSubagentInvocationSummaries(
        result.subagentInvocations,
        load.summaryRevisionAtRequest,
        sessionId
      );
    }
    // A Task child's own record settles it when this client attached only
    // after its completion was broadcast. It names no parent: the session
    // is that record's child, not its parent. Its status reads as absent
    // when a newer daemon recorded one this client does not know; that
    // record says nothing this client can act on. The parent's stream writes
    // the same summary and no order holds between two streams, so the record
    // fills in only what the parent's stream has not updated since the load
    // was requested, however the result arrived.
    const ownInvocation = result.taskInvocation;
    if (ownInvocation?.status !== undefined) {
      this.sessionStateManager.hydrateSubagentInvocationSummaries(
        [{ ...ownInvocation, status: ownInvocation.status }],
        load.summaryRevisionAtRequest
      );
    }
    // The oracle's rows for Scripts still streaming, so a client that
    // reconnects mid-stream shows the same preview as a live one.
    load.held?.manager.hydrateScriptOracles(
      result.scriptOracles,
      load.held.load
    );

    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    // A turn ended during the load, so the stage that publishes the load's
    // working state skips it; the refinement the hydrate changed is published
    // here, in the hydrate's own synchronous run. A subscriber of the
    // session's state has run in between, and after an unload nothing is
    // published, here as at that stage.
    if (
      sessionManager &&
      restingSampleStands &&
      didHydrateReportedWorkingState &&
      sessionManager.getNotLoadedRevision() <= loadStateRevisionBeforeHydrate
    ) {
      const report = sessionManager.getWorkingStateReport();
      this.emit(DroidEvent.DroidWorkingStateChanged, {
        sessionId,
        newState: report.workingState,
        activity: report.activity,
      });
    }
    // Store settings in the session store
    if (sessionManager && result.settings) {
      if (result.settings.modelId !== undefined) {
        sessionManager.getStore().setModelId(result.settings.modelId);
      }
      if (result.settings.reasoningEffort !== undefined) {
        sessionManager
          .getStore()
          .setReasoningEffort(result.settings.reasoningEffort);
      }
      // Absent = active slot is not routed, so clear.
      sessionManager
        .getStore()
        .setRoutedModelId(result.settings.routedModelId ?? null);
      sessionManager
        .getStore()
        .setRoutedReasoningEffort(
          result.settings.routedReasoningEffort ?? null
        );
      sessionManager.applyInteractionSettings(result.settings);
      if (result.settings.specModeModelId !== undefined) {
        sessionManager
          .getStore()
          .setSpecModeModelId(result.settings.specModeModelId);
      }
      if (result.settings.specModeReasoningEffort !== undefined) {
        sessionManager
          .getStore()
          .setSpecModeReasoningEffort(result.settings.specModeReasoningEffort);
      }
      sessionManager
        .getStore()
        .setMissionSettings(result.settings.missionSettings ?? null);
      sessionManager.getStore().setFusion(result.settings.fusion);
      if (result.settings.tags !== undefined) {
        sessionManager.getStore().setTags(result.settings.tags);
        this.reassociatePermissionsThrough(sessionId);
      }
      if (result.settings.artifacts !== undefined) {
        sessionManager.getStore().setArtifacts(result.settings.artifacts);
      }
      sessionManager
        .getStore()
        .setMigrationActive(
          result.settings.migrationActive ?? false,
          result.settings.migrationDirectory
        );
      // The folder's creation is announced once, and a load that started
      // before it answers without the path; the path is kept, since a
      // folder never moves once made.
      if (result.settings.sharedFolderPath !== undefined) {
        sessionManager
          .getStore()
          .setSharedFolderPath(result.settings.sharedFolderPath);
      }
      sessionManager
        .getStore()
        .setContentsCloudSync(result.settings.contentsCloudSync === true);
      sessionManager
        .getStore()
        .setHasPendingStandardRestore(
          result.settings.hasPendingStandardRestore ?? false
        );
      if (result.settings.compactionThresholdCheckEnabled !== undefined) {
        sessionManager
          .getStore()
          .setCompactionThresholdCheckEnabled(
            result.settings.compactionThresholdCheckEnabled
          );
      }
      if (result.settings.sandbox !== undefined) {
        sessionManager.getStore().setSandbox(result.settings.sandbox);
      }
    }

    if (
      sessionManager &&
      result.backgroundProcesses &&
      shouldApplyLoadedBackgroundProcesses
    ) {
      sessionManager
        .getStore()
        .setBackgroundProcesses(result.backgroundProcesses);
    }

    if (sessionManager && shouldApplyLoadedQueueSnapshot) {
      sessionManager
        .getStore()
        .setQueueSnapshot(result.queuedMessagesSnapshot ?? null);
    }
    if (sessionManager && shouldApplyLoadedAttentionRequests) {
      sessionManager
        .getStore()
        .setAttentionRequests(result.pendingAttentionRequests ?? []);
    }
    // A page is newer than every reaction held when it is read.
    sessionManager
      ?.getStore()
      .applyLoadedMessageReactions(
        result.messageReactions ?? [],
        guards?.messageReactionsRevision ??
          sessionManager.getStore().getMessageReactionsRevision()
      );

    // A resumed session shows its token usage and context meter before its
    // first turn, without relying on a token-usage notification, which can
    // race session registration during load.
    if (sessionManager && result.tokenUsage) {
      sessionManager
        .getStore()
        .setTokenUsage(result.tokenUsage, result.inclusiveTokenUsage);
    }
    if (
      sessionManager &&
      (result.lastCallTokenUsage || result.contextUsageRatio !== undefined)
    ) {
      sessionManager
        .getStore()
        .setLastCallTokenUsage(
          result.lastCallTokenUsage ?? null,
          result.contextUsageRatio ?? null
        );
    }

    // A page restates the MCP status the stream last reported, and it is
    // taken in the way that report is.
    if ('page' in arrival && arrival.page.mcpStatus) {
      const notification = arrival.page.mcpStatus;
      sessionManager?.handleNotification({ sessionId, notification });
      this.emitDroidEventForNotification(notification, sessionId);
    }

    // A page restates each hook start published during its load with no end
    // after it. One the session holds came on the stream and stays as it is;
    // any other is taken in the way that start is, so its end finds the row.
    if ('page' in arrival) {
      const held = sessionManager?.getStore().getHookExecutions() ?? [];
      for (const notification of arrival.page.runningHooks) {
        if (!held.some(({ hookId }) => hookId === notification.hookId)) {
          sessionManager?.handleNotification({ sessionId, notification });
        }
      }
    }

    // A model list the session pushed during the load is newer than the
    // reply's and stays. The report carries the list the store keeps, so a
    // subscriber that registers the session from it starts from that list.
    const store = sessionManager?.getStore();
    const shouldKeepLiveAvailableModels =
      guards !== undefined &&
      (store?.getAvailableModelsRevision() ?? 0) !==
        guards.availableModelsRevision;
    if (store && result.availableModels && !shouldKeepLiveAvailableModels) {
      store.setAvailableModels(result.availableModels);
    }
    const availableModels = shouldKeepLiveAvailableModels
      ? (store?.getAvailableModels() ?? undefined)
      : result.availableModels;
    this.emit(DroidEvent.SessionSettingsUpdated, {
      sessionId,
      settings: { ...result.settings, availableModels },
    });

    // A subscriber of the events above can have closed the session, and
    // the result's title, type, mission and prompts are for one still
    // loading.
    if (evidence.cancelled || evidence.supersededBy) {
      return new OperationCanceledError('loadSession');
    }

    if (sessionManager && result.session.title) {
      sessionManager.getStore().setTitle(result.session.title);
    }

    // Store decomposition session type if provided
    if (sessionManager && result.decompSessionType) {
      sessionManager.getStore().setDecompSessionType(result.decompSessionType);
    }

    // Populate mission store if this session has mission state
    if (result.mission) {
      const missionStore = this.getMissionStoreForSession(sessionId);
      if (missionStore) {
        missionStore.setTitle?.(result.mission.title ?? null);
        missionStore.setState(result.mission.state);
        missionStore.setFeatures(result.mission.features);
        missionStore.setProgressLog(result.mission.progressLog);
        missionStore.setTokenUsageBySessionId(
          result.mission.tokenUsageBySessionId ?? {}
        );

        // Populate workers with their completion status from workerStates
        const workerStates = result.mission.workerStates;
        for (const workerSessionId of result.mission.workerSessionIds) {
          const workerState = workerStates?.[workerSessionId];
          if (workerState) {
            missionStore.addWorkerWithState(workerSessionId, workerState);
          } else {
            missionStore.addWorker(workerSessionId);
          }
        }
      }
    }

    // Keep mission association bookkeeping consistent across consumers.
    if (this.missionStateManager && result.mission) {
      this.missionStateManager.associateSessionWithMission(
        sessionId,
        sessionId
      );
      for (const workerSessionId of result.mission.workerSessionIds) {
        this.missionStateManager.associateSessionWithMission(
          workerSessionId,
          sessionId
        );
      }
    }

    // A subscriber of the title, type or mission can have closed the session
    // as well, and the prompts are for one still loading.
    if (evidence.cancelled || evidence.supersededBy) {
      return new OperationCanceledError('loadSession');
    }

    // A reloaded prompt the user already answered is held back: its buffered
    // answer is sent once every field of the result is applied.
    const answeredPermissions: Array<{
      permissionRequest: ReloadedPermission;
      toolUseId: string;
      workerSessionId: string | undefined;
    }> = [];
    const answeredAskUserRequests: ReloadedAskUserRequest[] = [];
    const invalidPermissionIds: string[] = [];
    // A mission agent's calling session is its orchestrator, which only
    // observes the agent; the prompt stays with the agent's own surface
    // on reload just as it does live.
    const callerSessionId = isMissionV2AgentSession(result.settings?.tags)
      ? undefined
      : result.callingSessionId;
    const permissionSurfaceSessionIds = [
      ...(callerSessionId ? [callerSessionId] : []),
      ...this.getAssociatedSessionIdsForPermission(sessionId),
    ];
    const surfacePermission = (
      permissionRequest: ReloadedPermission
    ): boolean => {
      // Validate server data before constructing permission object
      const request = DaemonRequestPermissionSchema.safeParse({
        type: 'request' as const,
        jsonrpc: JSONRPC_VERSION,
        factoryApiVersion: LEGACY_FACTORY_API_VERSION,
        factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
        id: permissionRequest.requestId,
        method: DaemonDroidEvent.REQUEST_PERMISSION,
        params: {
          sessionId,
          associatedSessionIds: permissionRequest.associatedSessionIds,
          workerSessionId: permissionRequest.workerSessionId,
          options: permissionRequest.options,
          toolUses: permissionRequest.toolUses,
        },
      });

      if (!request.success) {
        logError('[Daemon] Invalid permission data from server', {
          sessionId,
          requestId: permissionRequest.requestId,
          error: request.error,
        });

        // Rejected once the result is applied.
        invalidPermissionIds.push(permissionRequest.requestId);
        return false;
      }

      // Reuse existing handler logic (sets up state, emits events)
      this.permissionHandler.handlePermissionRequest(
        request.data,
        permissionRequest.requestId,
        sessionId,
        {
          isRestored: true,
          machineId: this.config.machineId,
          associatedSessionIds: permissionSurfaceSessionIds,
        }
      );
      return true;
    };
    const surfaceAskUserRequest = (
      askUserRequest: ReloadedAskUserRequest
    ): boolean => {
      const request = DaemonAskUserSchema.safeParse({
        type: 'request' as const,
        jsonrpc: JSONRPC_VERSION,
        factoryApiVersion: LEGACY_FACTORY_API_VERSION,
        factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
        id: askUserRequest.requestId,
        method: DaemonDroidEvent.ASK_USER,
        params: {
          sessionId,
          toolCallId: askUserRequest.toolCallId,
          questions: askUserRequest.questions,
          blocking: askUserRequest.blocking,
        },
      });

      if (!request.success) {
        logError('[Daemon] Invalid ask-user data from server', {
          sessionId,
          requestId: askUserRequest.requestId,
          error: request.error,
        });
        return false;
      }

      this.askUserHandler.handleAskUserRequest(
        request.data,
        askUserRequest.requestId,
        sessionId,
        { isRestored: true, machineId: this.config.machineId }
      );
      return true;
    };

    // The session leaves the inactive response path only once its prompts
    // are restored, so an answer given while they are restored is buffered.
    let omittedReconnectPromptIds: Set<string> | undefined;
    try {
      const isReconnectingPromptSession =
        this.transportInterruptedPromptSessions.has(sessionId);
      const reconnectGraceAlreadyConsumed =
        this.reconnectSnapshotOmittedPromptIds.has(sessionId);
      const localPermissions = this.permissionHandler
        .getPendingPermissions()
        .filter((permission) => permission.sessionId === sessionId);
      const localAskUserRequests =
        this.askUserHandler.getPendingAskUserRequestsForSession(sessionId);
      const localPickOptionsRequests =
        this.pickOptionsHandler.getPendingPickOptionsRequestsForSession(
          sessionId
        );
      // What this client learned since the load began can be newer than the
      // snapshot: a snapshot prompt must not have ended or had its tool
      // reissued under another id. A reply cut before the agent reported a
      // request resolved still lists it, and yields to the report; a page
      // read after the report lists a request that is pending again. Read
      // again at each write: a listener of the prompt written before it can
      // have ended the load.
      const snapshotPromptPending = (
        requestId: string,
        workerSessionId: string | undefined,
        toolIds: string[],
        { endedByToolResult = true } = {}
      ) =>
        !evidence.cancelled &&
        !evidence.supersededBy &&
        !evidence.endedRequestIds.has(requestId) &&
        !evidence.reportedResolvedRequestIds?.has(requestId) &&
        toolIds.every((toolId) => {
          const isThisTool = (tool: PromptTool) =>
            tool.toolId === toolId &&
            isSameWorker(tool.workerSessionId, workerSessionId);
          return (
            !(endedByToolResult && evidence.endedTools.some(isThisTool)) &&
            (evidence.issuedTools.find(isThisTool)?.requestId ?? requestId) ===
              requestId
          );
        });
      const permissionPending = (
        permission: Parameters<typeof requestWorkerSessionId>[1] & {
          requestId: string;
          toolUses?: ReadonlyArray<{ toolUse: { id: string } }>;
        }
      ) =>
        snapshotPromptPending(
          permission.requestId,
          requestWorkerSessionId(sessionId, permission),
          (permission.toolUses ?? []).map((toolUse) => toolUse.toolUse.id)
        );
      // A queued AskUser set outlives its tool result; only its own request
      // id ends it.
      const toolPromptPending = (request: {
        requestId: string;
        toolCallId: string;
        blocking?: boolean;
      }) =>
        snapshotPromptPending(
          request.requestId,
          sessionId,
          [request.toolCallId],
          { endedByToolResult: request.blocking !== false }
        );
      const reloadedPermissions = (result.pendingPermissions ?? []).filter(
        permissionPending
      );
      const reloadedAskUserRequests = (
        result.pendingAskUserRequests ?? []
      ).filter(toolPromptPending);
      const reloadedPickOptionsRequests = (
        result.pendingPickOptionsRequests ?? []
      ).filter(toolPromptPending);
      const reloadedPermissionTools = reloadedPermissions.flatMap(
        (permission) =>
          (permission.toolUses ?? []).map((toolUse) => ({
            toolId: toolUse.toolUse.id,
            workerSessionId: requestWorkerSessionId(sessionId, permission),
          }))
      );
      const reloadedAskUserToolCallIds = new Set(
        reloadedAskUserRequests.map((request) => request.toolCallId)
      );
      const reloadedPickOptionsToolCallIds = new Set(
        reloadedPickOptionsRequests.map((request) => request.toolCallId)
      );
      const shouldPreserveLocalPrompts =
        isReconnectingPromptSession && !reconnectGraceAlreadyConsumed;
      if (shouldPreserveLocalPrompts) {
        const omitted = [
          ...localPermissions.filter(
            (permission) =>
              !permission.toolUses.some((toolUse) =>
                reloadedPermissionTools.some(
                  (reloaded) =>
                    reloaded.toolId === toolUse.toolUse.id &&
                    isSameWorker(
                      reloaded.workerSessionId,
                      permission.workerSessionId
                    )
                )
              )
          ),
          ...localAskUserRequests.filter(
            (request) => !reloadedAskUserToolCallIds.has(request.toolCallId)
          ),
          ...localPickOptionsRequests.filter(
            (request) => !reloadedPickOptionsToolCallIds.has(request.toolCallId)
          ),
        ]
          .map((prompt) => prompt.requestId)
          .filter((requestId) => !evidence.issuedRequestIds.has(requestId));
        if (omitted.length > 0) {
          omittedReconnectPromptIds = new Set(omitted);
          this.reconnectSnapshotOmittedPromptIds.set(
            sessionId,
            omittedReconnectPromptIds
          );
        }
      }

      // Restore any pending permissions from the loaded session
      // (Need to do this before setting working state)
      const restorePermissions = () => {
        if (reloadedPermissions.length === 0) {
          return;
        }
        let surfacedPermissionCount = 0;
        for (const permissionRequest of reloadedPermissions) {
          if (!permissionPending(permissionRequest)) {
            continue;
          }
          const toolUseId = permissionRequest.toolUses?.[0]?.toolUse?.id;
          const workerSessionId = requestWorkerSessionId(
            sessionId,
            permissionRequest
          );
          if (
            toolUseId &&
            this.pendingUserActionStore.getForToolUse(
              toolUseId,
              workerSessionId
            )
          ) {
            answeredPermissions.push({
              permissionRequest,
              toolUseId,
              workerSessionId,
            });
          } else if (surfacePermission(permissionRequest)) {
            surfacedPermissionCount += 1;
          }
        }

        logInfo('[Daemon] Restored pending permissions on load', {
          sessionId,
          totalCount: reloadedPermissions.length,
          succeeded: surfacedPermissionCount,
          errorCount: invalidPermissionIds.length,
        });
      };

      if (shouldPreserveLocalPrompts) {
        restorePermissions();
      } else {
        // A normal load reconciles prompts older than itself to the snapshot
        // and keeps live reissues; the first reconnect snapshot gets one
        // grace load for omitted prompts. The handler publishes only the
        // restored snapshot.
        this.permissionHandler.reconcileSessionPermissions(
          sessionId,
          restorePermissions,
          evidence.issuedRequestIds
        );
      }
      // A listener of a prompt restored above can have closed the session:
      // the load is over, and applies no field after the one it was on.
      if (evidence.cancelled || evidence.supersededBy) {
        return new OperationCanceledError('loadSession');
      }
      // Recorded only once the snapshot has reconciled the session's prompts.
      // A caller known when the result's tags arrived would route a prompt
      // the snapshot omits on to the parent, and the reconcile keeps a prompt
      // that spans two sessions. It precedes the load's follow-up requests,
      // which can evict the session: an eviction keeps the pair the store
      // holds.
      this.sessionStateManager.recordCallingInvocation(sessionId, {
        machineId: this.config.machineId,
        callingSessionId: result.callingSessionId,
        callingToolUseId: result.callingToolUseId,
      });

      // Restore any pending ask-user requests from the loaded session
      const restoreAskUserRequests = () => {
        if (reloadedAskUserRequests.length === 0) {
          return;
        }
        for (const askUserRequest of reloadedAskUserRequests) {
          if (!toolPromptPending(askUserRequest)) {
            continue;
          }
          if (evidence.answeredToolCallIds.has(askUserRequest.toolCallId)) {
            logInfo('[Daemon] Skipped ask-user request resolved during load', {
              sessionId,
              requestId: askUserRequest.requestId,
              toolCallId: askUserRequest.toolCallId,
            });
            continue;
          }
          if (
            this.pendingUserActionStore.getForToolCall(
              sessionId,
              askUserRequest.toolCallId
            )
          ) {
            answeredAskUserRequests.push(askUserRequest);
          } else {
            surfaceAskUserRequest(askUserRequest);
          }
        }

        logInfo('[Daemon] Restored pending ask-user requests on load', {
          sessionId,
          count: reloadedAskUserRequests.length,
        });
      };

      if (shouldPreserveLocalPrompts) {
        restoreAskUserRequests();
      } else {
        // Reconnects reconcile AskUser ids in place, keeping the placeholders.
        this.askUserHandler.reconcileSessionAskUserRequests(
          sessionId,
          restoreAskUserRequests,
          evidence.issuedRequestIds
        );
      }
      if (evidence.cancelled || evidence.supersededBy) {
        return new OperationCanceledError('loadSession');
      }

      // Pending pickers restore like questionnaires: the rows travel in the
      // params, so a reload can re-render the same list.
      const restorePickOptionsRequests = () => {
        for (const pickRequest of reloadedPickOptionsRequests) {
          if (!toolPromptPending(pickRequest)) {
            continue;
          }
          const { requestId, ...pickParams } = pickRequest;
          const request = DaemonPickOptionsSchema.safeParse({
            type: 'request' as const,
            jsonrpc: JSONRPC_VERSION,
            factoryApiVersion: LEGACY_FACTORY_API_VERSION,
            factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            id: requestId,
            method: DaemonDroidEvent.PICK_OPTIONS,
            params: { sessionId, ...pickParams },
          });
          if (!request.success) {
            logError('[Daemon] Invalid pick-options data from server', {
              sessionId,
              requestId,
              error: request.error,
            });
            continue;
          }
          this.takePickOptions(request.data, sessionId, { isRestored: true });
        }
      };

      if (shouldPreserveLocalPrompts) {
        restorePickOptionsRequests();
      } else {
        this.pickOptionsHandler.reconcileSessionPickOptionsRequests(
          sessionId,
          restorePickOptionsRequests,
          evidence.issuedRequestIds
        );
      }
      if (evidence.cancelled || evidence.supersededBy) {
        return new OperationCanceledError('loadSession');
      }
    } finally {
      // The session stays in the inactive response path while this load's
      // omitted prompts are the ones awaited; a live reissue of each, the
      // worker's first live state, or a session close retires them. A load
      // that ended in this step leaves the path to what ended it: the close,
      // or the newer load, which owns the grace.
      if (
        !evidence.cancelled &&
        !evidence.supersededBy &&
        !omittedReconnectPromptIds
      ) {
        this.sessionStateManager.markSessionActive(sessionId);
        this.transportInterruptedPromptSessions.delete(sessionId);
        this.reconnectSnapshotOmittedPromptIds.delete(sessionId);
      }
    }

    load.onQueueReconciled(
      sessionManager
        ? reconcileQueuedMessagesAfterLoad({
            result,
            sessionId,
            sessionManager,
            transportInterruptedRequestIds:
              transportInterruptedRequestIdsAtResult,
            transportClosedSinceResult:
              this.connectionGeneration !== connectionGenerationAtResult,
          })
        : []
    );
    if (evidence.cancelled || evidence.supersededBy) {
      return new OperationCanceledError('loadSession');
    }

    const loadedWorkingState = this.getEffectiveWorkingState(
      reportedWorkingState,
      sessionId
    );
    if (
      sessionManager &&
      (this.connectionGeneration !== connectionGenerationAtResult ||
        // A report or a settled turn since the result's cut is newer than
        // the result: since a reply's request, or, for a page, written by a
        // subscriber while this step applied it.
        sessionManager.getWorkingStateRevision() !==
          (guards?.workingStateRevision ?? workingStateRevisionAtResult) ||
        // A NotLoaded write, later than the capture before the hydrate, on
        // the manager this stage holds: the session shows what that unload
        // left, also once something has loaded it again.
        sessionManager.getNotLoadedRevision() > loadStateRevisionBeforeHydrate)
    ) {
      logInfo('[Daemon] Skipping stale working state from load', {
        sessionId,
        value: loadedWorkingState,
        state: sessionManager.getDroidWorkingState(),
      });
    } else if (sessionManager) {
      const didChangeLoadedDisplayState =
        sessionManager.getDisplayState() !==
        decodeDisplayState(loadedWorkingState, result.activity);
      sessionManager.applyLoadedWorkingState(
        loadedWorkingState,
        result.activity
      );
      if (
        loadedWorkingState !== DroidWorkingState.Idle ||
        didHydrateReportedWorkingState ||
        didChangeLoadedDisplayState
      ) {
        this.emit(DroidEvent.DroidWorkingStateChanged, {
          sessionId,
          newState: loadedWorkingState,
          activity: result.activity,
        });
        logInfo('[Daemon] Restored working state on load', {
          sessionId,
          value: loadedWorkingState,
        });
      }
    }

    // Buffered answers go out once every field of the result is applied: a
    // send can close the transport, and what runs on a close reads this
    // session. It can also close the session or destroy this controller, so
    // the load's end is read after each send, before the step does anything
    // more. A prompt whose answer could not be sent is surfaced here.
    for (const {
      permissionRequest,
      toolUseId,
      workerSessionId,
    } of answeredPermissions) {
      if (evidence.cancelled) {
        break;
      }
      const { requestId } = permissionRequest;
      if (this.permissionHandler.getPendingPermission(requestId)) {
        // Kept showing since before the load: its answer also closes it.
        this.tryReplayBufferedPermission(sessionId, requestId);
        continue;
      }
      const answeredAtMs = this.replayBufferedPermissionOnLoad({
        sessionId,
        workerSessionId,
        requestId,
        toolUseId,
        options: permissionRequest.options,
      });
      if (answeredAtMs !== undefined) {
        // A relay names its worker only on the wire.
        const promptSessionIds = [
          ...permissionSurfaceSessionIds,
          ...(permissionRequest.associatedSessionIds ?? []),
        ];
        this.recordPromptEnded(
          promptSessionIds,
          workerSessionId,
          [toolUseId],
          requestId
        );
        // The prompt is never taken in, so no resolution reports the
        // answer this replay may be the first to deliver.
        this.sessionStateManager.recordPromptAnswered({
          sessionId,
          associatedSessionIds: promptSessionIds,
          decidedToolUseIds: [toolUseId],
          decidedAtMs: answeredAtMs,
        });
      } else if (!evidence.cancelled) {
        surfacePermission(permissionRequest);
      }
    }
    // An answered question set is surfaced and answered as when the agent
    // asks it live. A listener of the set can have ended the load, and an
    // ended load sends nothing: the answer stays buffered.
    for (const askUserRequest of answeredAskUserRequests) {
      if (evidence.cancelled) {
        break;
      }
      if (
        surfaceAskUserRequest(askUserRequest) &&
        !evidence.cancelled &&
        !evidence.supersededBy
      ) {
        this.tryReplayBufferedAskUser(sessionId, askUserRequest.requestId);
      }
    }
    // Auto-reject invalid permissions to prevent session from hanging
    // If auto-rejection fails, daemon will timeout on its own
    for (const requestId of invalidPermissionIds) {
      if (evidence.cancelled) {
        break;
      }
      try {
        this.daemonClient.sendPermissionResponse(requestId, {
          sessionId,
          selectedOption: ToolConfirmationOutcome.Cancel,
        });
      } catch (error) {
        // Auto-rejection failed - daemon will timeout
        logException(
          error,
          '[Daemon] Failed to auto-reject invalid permission - daemon will timeout',
          { sessionId, requestId }
        );
      }
    }
    if (evidence.cancelled) {
      return new OperationCanceledError('loadSession');
    }
    return undefined;
  }

  /**
   * What a load still owes once its result is applied: its requests to the
   * daemon, then the announcement that the session loaded. Listeners read the
   * session's terminals when they hear it, so it follows their listing.
   */
  private async runLoadFollowUps(
    sessionId: string,
    {
      result,
      queuedMessagesToResubmit,
      live,
    }: {
      result: LoadSessionResult;
      queuedMessagesToResubmit: QueuedUserMessageState[];
      live: <T>(value: T) => T;
    }
  ): Promise<void> {
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (sessionManager) {
      const queueStage = resubmitQueuedMessages({
        daemonClient: this.daemonClient,
        sessionId,
        sessionManager,
        queuedMessages: queuedMessagesToResubmit,
        live,
      });
      live(await queueStage);
    }

    // Load any existing terminals for the session when the current transport
    // supports terminal restoration on load.
    if (this.config.supportsTerminalRestoreOnLoad !== false) {
      try {
        await this.loadTerminals(sessionId, live);
      } catch (error) {
        // Daemons from before member terminals refuse terminal.list on a
        // member connection, and every daemon refuses it to a viewer; the
        // session still loads, without terminals.
        const isRefusedToMember =
          error instanceof DaemonMethodUnsupportedError ||
          (error instanceof DaemonClientJsonRpcRequestError &&
            error.isSharedSessionViewerRefusal);
        if (!this.isSharedSessionConnection() || !isRefusedToMember) {
          throw error;
        }
        logWarn('[Daemon] Failed to restore shared-session terminals', {
          sessionId,
          cause: error,
        });
      }
      live(undefined);
      // Left set when the load fails: a reconnect reloads, and clearing it
      // here would pass the unlisted terminals off as ended in the meantime.
      this.sessionStateManager
        .getSessionManager(sessionId)
        ?.setRestoringTerminals(false);
    }

    // A worker's mission is its caller's, which another session's load can
    // have named since the result.
    if (
      this.missionStateManager &&
      !result.mission &&
      result.callingSessionId
    ) {
      this.missionStateManager.associateWorkerWithParentMission(
        result.callingSessionId,
        sessionId
      );
    }

    // The load's awaits are behind this, and notifications applied during
    // them are newer than the result: what a store holds is read from it. The
    // store is the resident manager's, as the caller is: the session can have
    // been evicted and resumed meanwhile. A session no manager holds any more
    // is reported as the result described it, with the message count of the
    // manager these follow-ups began on.
    const store = this.sessionStateManager
      .getSessionManager(sessionId)
      ?.getStore();
    const caller = this.sessionStateManager.getCallingRelationship(sessionId);
    this.emit(DroidEvent.SessionLoaded, {
      sessionId,
      hostId: result.hostId,
      updatedAt: result.updatedAt,
      ...(store
        ? {
            cwd: store.getCwd() ?? undefined,
            title: store.getTitle() ?? undefined,
            decompSessionType: store.getDecompSessionType() ?? undefined,
            tags: store.getTags() ?? undefined,
          }
        : {
            cwd: result.cwd,
            title: result.session.title,
            decompSessionType: result.decompSessionType,
            tags: result.settings?.tags,
          }),
      callingSessionId: caller?.callingSessionId ?? undefined,
      callingToolUseId: caller?.callingToolUseId ?? undefined,
      messagesCount: (store ?? sessionManager?.getStore())?.getMessageCount(),
    });
    logInfo('[Daemon] Session loaded', {
      sessionId,
    });
  }

  /**
   * Records the machine's refusal of a session as archived, of a load or of
   * a message, unless the machine's newest report since the request was
   * issued (`issuedAt`, from `getArchiveReportSeq`) is an unarchive: the
   * refusal is then older than what it announced. The session keeps its
   * state (see `MultiSessionStateManager.reportSessionArchiveState`).
   */
  private recordArchivedRefusal(sessionId: string, issuedAt: number): void {
    const reportedSince = this.sessionStateManager
      .getArchiveReportsSince(sessionId, issuedAt)
      .get(this.config.machineId);
    if (reportedSince !== false) {
      this.sessionStateManager.reportSessionArchiveState(
        sessionId,
        this.config.machineId,
        true
      );
    }
  }

  /**
   * Records the machine's answer that it does not have a session. A tracked
   * child keeps its state: a parent references it, and it may run on a
   * computer this daemon does not host, whose updates then arrive over the
   * client's connection to that computer. Its state, working state included,
   * is kept so they still apply instead of queueing behind a removed manager,
   * and it is unbound from this machine so clients route its own page by the
   * backend's record of its host. The cost: a tracked child that is truly
   * gone stays not loaded rather than being reported not found. Its host may
   * have become known meanwhile; that binding is kept. Any other session is
   * marked not found.
   */
  private recordSessionNotFound(sessionId: string): void {
    if (this.trackedChildSessionIds.has(sessionId)) {
      this.sessionStateManager.markSessionNotLoaded(sessionId, {
        preserveWorkingState: true,
      });
      if (
        this.sessionStateManager
          .getSessionManager(sessionId)
          ?.getMachineId() === this.config.machineId
      ) {
        this.sessionStateManager.setMachineId(sessionId, '');
      }
      return;
    }
    // Persists across remounts.
    this.sessionStateManager.markSessionNotFound(sessionId);
    this.emit(DroidEvent.SessionNotFound, sessionId);
  }

  /**
   * Restarts the session's open loads once its machine unarchived it: each
   * may have been refused as archived before the restore, and that answer
   * must not land after it. The fresh load supersedes them, so they resolve
   * with its result. That includes a load already superseded, by an earlier
   * reload or a newer load, when the machine archived the session or
   * reconnected after its superseder's request went out: that superseder may
   * have read the copy before this restore. The machine announces every
   * unarchive, of a session it never archived too, so any other superseder
   * keeps its result, failure included, unless the fresh load loads and
   * supersedes every earlier load itself.
   */
  private reloadAfterUnarchive(sessionId: string): void {
    const openLoads = [...(this.loadPromptEvidence.get(sessionId) ?? [])];
    if (openLoads.length === 0) return;
    const restarted = openLoads.filter(
      ({ supersededBy }) =>
        supersededBy === undefined ||
        this.sessionStateManager.mayHaveArchivedSince(
          sessionId,
          this.config.machineId,
          this.loadReadFrom(supersededBy.sent)
        )
    );
    const sent = this.loadDispatchNow();
    const reload = this.loadSession({
      ...this.sessionStateManager.getSessionLoadOptions(sessionId),
      sessionId,
      sessionOriginHint: undefined,
      sessionSource: undefined,
    });
    for (const evidence of restarted) {
      evidence.supersededBy = { load: reload, sent };
    }
    // The superseded loads' callers receive this result, failure included.
    reload.catch((error: unknown) => {
      logWarn('[Daemon] Reload after unarchive failed', {
        sessionId,
        cause: error,
      });
    });
  }

  private loadDispatchNow(): LoadDispatch {
    const seq = this.sessionStateManager.getArchiveReportSeq();
    return this._isAuthenticated
      ? { seq }
      : { seq, beforeUsable: this.usable.count + 1 };
  }

  /**
   * The archive report sequence a load's answer is at least as new as. A
   * request that went out before the client authenticated, carried in the
   * authenticate pipeline of a new connection or of the same one after a
   * logout, reaches the machine only once that authentication makes the
   * connection usable, after the reconnect it ends with. Any later
   * authentication reconnects after that, so its own sequence answers then.
   */
  private loadReadFrom({ seq, beforeUsable }: LoadDispatch): number {
    return beforeUsable === this.usable.count ? this.usable.seq : seq;
  }

  private assertMessageSendingAllowed(sessionId: string): void {
    const reason = this.config.getMessageSendDisabledReason?.();
    if (reason) {
      throw new MetaError(reason, { sessionId });
    }
  }

  async addUserMessage(
    sessionId: string,
    // `pullFromOrigin` exists only on the daemon side of the protocol, so it
    // is widened here rather than on the shared client-facing params. It
    // updates the checked-out branch; checkout creation uses
    // `createFromOrigin` on the separate branch-checkout request.
    params: AddUserMessageRequestParams & {
      pullFromOrigin?: boolean;
    },
    externalRequestId?: string,
    options?: DispatchAdmission & { timeout?: number; onDispatch?: () => void }
  ): Promise<AddUserMessageResult> {
    this.assertMessageSendingAllowed(sessionId);
    // Check if droid is idle before sending - if so, skip queued state
    let sessionManager = this.sessionStateManager.getSessionManager(sessionId);

    // Use caller-provided requestId if available (enables optimistic message tracking)
    const requestId = externalRequestId ?? uuidv4();
    // Capture immediate-turn intent before the request. Reconciliation may
    // replace the optimistic row while this RPC is in flight, and the daemon
    // may already report a working state by the time the response arrives.
    // Neither transition should reclassify this idle submit as steering.
    const wasOptimisticallySubmittedWhileIdleBeforeRequest =
      sessionManager?.getDroidWorkingState() === DroidWorkingState.Idle &&
      sessionManager.getOptimisticMessage(requestId) !== undefined;

    const content = buildUserMessageContentBlocks({
      text: params.text,
      content: params.content,
      images: params.images,
      files: params.files,
    });

    // Debug logging for file attachments
    if (params.files && params.files.length > 0) {
      const fileInfo = params.files.map((f) => ({
        name: f.name,
        type: f.type,
        mediaType: f.mediaType,
        hasData: Boolean(f.data),
        dataLength: f.data?.length ?? 0,
        hasParsedData: 'parsedData' in f && Boolean(f.parsedData),
        parsedDataLength: 'parsedData' in f ? (f.parsedData?.length ?? 0) : 0,
      }));
      logInfo('[Daemon] Sending files with message', {
        sessionId,
        fileCount: params.files.length,
        data: fileInfo,
      });
    }

    const turnId = params.messageId ?? requestId;
    const queueEntry = {
      content,
      kind: getQueuedUserMessageKindForQueuePlacement(params.queuePlacement),
      ...pickQueuedRequestFields(params),
      ...(params.mentions?.length ? { mentions: params.mentions } : {}),
    };
    // A persist-only message runs no turn, so no hook refuses it and no Stop
    // drains it: there is no answer to hold it for.
    const inFlight = params.skipAgentLoop
      ? undefined
      : this.inFlightUserMessages.hold(sessionId, requestId, {
          entry: queueEntry,
          turnId,
          drainedByStop: params.sender === undefined,
        });
    if (!params.skipAgentLoop) {
      this.submittedPromptRequestIds.add(requestId);
    }
    const issuedAt = this.sessionStateManager.getArchiveReportSeq();
    let result: AddUserMessageResult;
    try {
      result = await this.daemonClient.addUserMessage(
        {
          ...params,
          sessionId,
          messageId: turnId,
        },
        requestId,
        { ...options, onResponse: () => inFlight?.acknowledge() }
      );
    } catch (error) {
      inFlight?.release();
      this.submittedPromptRequestIds.delete(requestId);
      // The session was archived on its machine after it loaded here, so it
      // is recorded as a refused load would be. Other failures keep their
      // error.
      if (
        getSessionNotFoundReason(error) === DaemonSessionNotFoundReason.Archived
      ) {
        this.recordArchivedRefusal(sessionId, issuedAt);
        throw new SessionArchivedError();
      }
      throw error;
    }

    // Compute idle state AFTER the await — beforeRequest may auto-load
    // the session and restore streaming/waiting state.
    sessionManager =
      this.sessionStateManager.getSessionManager(sessionId) ?? sessionManager;
    const isDroidIdle =
      sessionManager?.getDroidWorkingState() === DroidWorkingState.Idle;
    const wasOptimisticallySubmittedWhileIdle =
      wasOptimisticallySubmittedWhileIdleBeforeRequest ||
      sessionManager?.getOptimisticMessage(requestId) !== undefined;

    if (params.skipAgentLoop) {
      // Message was persisted without starting the agent loop.
      // No working state change needed.
      logInfo('[Daemon] User message added without agent loop', {
        sessionId,
        requestId,
      });
    } else if (inFlight?.settled) {
      // The daemon already started the turn, ended it, or handed the prompt
      // back, and its own notifications carry the working state.
      logInfo('[Daemon] User message settled before request completed', {
        sessionId,
        requestId,
      });
    } else if (
      params.queuePlacement !== QueuePlacement.EndOfLoop &&
      (isDroidIdle || wasOptimisticallySubmittedWhileIdle)
    ) {
      if (wasOptimisticallySubmittedWhileIdle) {
        inFlight?.release();
      } else {
        // No optimistic message shows this prompt, as for a Workstream tab's
        // send, so until its turn starts the held request is the only copy a
        // hook refusing it can hand back whole.
        inFlight?.keepUntilSettled();
      }
      if (isDroidIdle) {
        // Droid was idle - message will be processed immediately
        // Skip queued state and go straight to streaming
        sessionManager?.startStreamingForTurn(turnId);
        this.emit(DroidEvent.DroidWorkingStateChanged, {
          sessionId,
          newState: DroidWorkingState.StreamingAssistantMessage,
        });
      }

      logInfo('[Daemon] User message processing immediately', {
        sessionId,
        requestId,
        state: sessionManager?.getDroidWorkingState(),
        reason: wasOptimisticallySubmittedWhileIdle
          ? 'optimistically_submitted_while_idle'
          : 'droid_idle',
      });
    } else {
      // Droid is busy - message is queued for UI display until the daemon
      // either processes it or discards it during an interrupt. Client-local
      // post-ESC deferrals use LocalDeferredAfterEsc and auto-drain separately.
      inFlight?.release();
      this.sessionStateManager.queueUserMessages({
        sessionId,
        messages: [{ ...queueEntry, requestId, createdAt: Date.now() }],
      });

      // Create full message for event emission only
      const queuedMessage: FactoryDroidMessage = {
        id: `queued-${requestId}`,
        role: params.role ?? MessageRole.User,
        content,
        createdAt: Date.now(),
        updatedAt: Date.now(),
        ...(params.visibility && { visibility: params.visibility }),
      };

      // Emit queued event
      this.emit(DroidEvent.MessageQueued, {
        sessionId,
        requestId,
        message: queuedMessage,
      });

      logInfo('[Daemon] User message queued (droid was busy)', {
        sessionId,
        requestId,
      });
    }

    return result;
  }

  async resolveQueuedUserMessage(
    sessionId: string,
    params: ResolveQueuedUserMessageParams
  ): Promise<ResolveQueuedUserMessageResult> {
    if (params.action !== ResolveQueuedUserMessageAction.Delete) {
      this.assertMessageSendingAllowed(sessionId);
    }
    const result = await this.daemonClient.resolveQueuedUserMessage({
      sessionId,
      ...params,
    });

    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (!sessionManager) {
      return result;
    }

    if (params.action === ResolveQueuedUserMessageAction.Delete) {
      sessionManager.clearQueuedMessage(params.requestId);
      return result;
    }

    const queuedMessage = sessionManager.getQueuedMessage(params.requestId);
    if (!queuedMessage) {
      return result;
    }

    sessionManager.restoreQueuedMessageToFront({
      ...queuedMessage,
      kind: getQueuedUserMessageKindForQueuePlacement(params.queuePlacement),
    });
    return result;
  }

  async interruptSession(
    sessionId: string,
    options: DispatchAdmission = {}
  ): Promise<InterruptSessionResult> {
    if (options.beforeDispatch?.() === false) {
      throw new OperationCanceledError('interruptSession');
    }
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    // Stop cancels the reconnect flush it finds; a message submitted while
    // the daemon answers is new work it never covered.
    sessionManager?.pausePendingConnectionMessages();
    const result = await this.daemonClient.interruptSession(
      { sessionId },
      options
    );

    // Clear pending permissions for this session (user cancelled by
    // stopping). emitResolved routes the resolution through the shared store
    // so every controller that surfaced the prompt (e.g. a relayed subagent
    // permission on another machine's parent) updates its UI, not just this
    // one.
    this.permissionHandler.clearSessionPermissions(sessionId, {
      emitResolved: true,
    });

    // Cancel pending ask-user requests for this session (user cancelled by
    // stopping). Queued question sets stay pending: stopping the agent does
    // not answer or dismiss them.
    const askUserToClose =
      this.askUserHandler.getBlockingAskUserRequestsForSession(sessionId);

    for (const req of askUserToClose) {
      try {
        this.askUserHandler.cancelAskUser(req.requestId);
      } catch (error) {
        logException(
          error,
          '[Daemon] Failed to cancel pending ask-user request on interrupt'
        );
      }
    }
    for (const req of this.pickOptionsHandler.getPendingPickOptionsRequestsForSession(
      sessionId
    )) {
      try {
        this.pickOptionsHandler.cancelPickOptions(req.requestId);
      } catch (error) {
        logException(
          error,
          '[Daemon] Failed to cancel pending pick-options request on interrupt'
        );
      }
    }

    // Remove in-progress streaming messages so partial assistant text
    // is not rendered after cancellation. The daemon will send a finalized
    // CREATE_MESSAGE if needed, which re-adds the message to the store.
    if (sessionManager) {
      const streamingIds = sessionManager.getStreamingMessageIds();
      if (streamingIds.length > 0) {
        const store = sessionManager.getStore();
        for (const id of streamingIds) {
          store.removeMessage(id);
        }
        store.notify(SessionStateEvent.MessageThreadUpdated);
      }

      // A current daemon reports exactly what its drain took, before this
      // response. An older one reports nothing for an end-of-loop-only queue,
      // so its whole daemon-backed queue pauses here.
      if (
        !isProtocolVersionAtLeast(
          this.daemonClient.peerProtocolVersion,
          STOP_DRAIN_PROTOCOL_VERSION
        )
      ) {
        sessionManager.pauseDaemonQueuedMessagesAfterEsc();
      }
    }

    return result;
  }

  /**
   * Kill a worker session. This is different from interruptSession in that it:
   * - Logs WorkerFailed with "Killed by user" reason
   * - Requeues the feature to Pending
   * - Sets mission state to OrchestratorTurn
   * - Interrupts both the worker and orchestrator sessions
   */
  async killWorkerSession(
    sessionId: string,
    workerSessionId: string
  ): Promise<void> {
    await this.daemonClient.killWorkerSession({
      sessionId,
      workerSessionId,
    });
  }

  /**
   * Close a session. Used to terminate a worker session cleanly.
   */
  async closeSession(
    sessionId: string,
    options?: { preserveEmptyDraft?: boolean; deleteBtwForkFiles?: boolean }
  ): Promise<void> {
    // Cancelled before the send, so the reply cannot reach a load started
    // after it. A cancelled load releases its own entry and Loading claim.
    this.cancelLoadPromptEvidence(sessionId);
    await this.daemonClient.closeSession({
      sessionId,
      ...(options?.preserveEmptyDraft !== undefined && {
        preserveEmptyDraft: options.preserveEmptyDraft,
      }),
      ...(options?.deleteBtwForkFiles !== undefined && {
        deleteBtwForkFiles: options.deleteBtwForkFiles,
      }),
    });
    this.sessionStateManager.deleteSessionLoadOptions(sessionId);
    this.trackedChildSessionIds.delete(sessionId);
    this.childSessionAttachmentGeneration.delete(sessionId);
  }

  /**
   * List all opened sessions from the daemon registry (fast, in-memory)
   */
  async listOpenedSessions(
    params: DaemonListOpenedSessionsRequestParams = {}
  ): Promise<DaemonListOpenedSessionsResult['sessions']> {
    // Only an owner's answer without a filter is the machine's opened set,
    // which is what lets the store read absence as the session no longer
    // running here. A member's answer names only its own side chats.
    const { machineId } = this.config;
    const token =
      params.filter === undefined && !this.isSharedSessionConnection()
        ? this.activity.beginListing()
        : undefined;
    try {
      const result = await this.daemonClient.listOpenedSessions(params);
      if (token !== undefined) {
        this.activity.applyListing({
          machineId,
          token,
          listed: result.sessions,
          includeArchived: params.includeArchived === true,
        });
      }
      return result.sessions;
    } catch (error) {
      // A daemon from before member side chats refuses the listing on a
      // member connection; such a member has no side chats to list.
      if (
        this.isSharedSessionConnection() &&
        error instanceof DaemonMethodUnsupportedError
      ) {
        return [];
      }
      throw error;
    }
  }

  /**
   * List all available sessions from filesystem with pagination support
   */
  async listAvailableSessions(
    params: DaemonListAvailableSessionsRequestParams
  ): Promise<DaemonListAvailableSessionsResult> {
    if (this.isSharedSessionConnection()) {
      return { sessions: [], hasMore: false };
    }
    return this.daemonClient.listAvailableSessions(params);
  }

  /**
   * Whether this connection is a shared-session member's. The daemon refuses
   * the available-sessions catalog and the managed-worktree inventory on it,
   * so those lists answer empty without a request: the member's shared
   * session reaches the client through `load_session`, and a member removes
   * no checkout. The opened-sessions list answers with the member's own side
   * chats.
   */
  isSharedSessionConnection(): boolean {
    return this.config.sharedSessionId !== undefined;
  }

  async listModels(params: ListModelsOptions = {}): Promise<ModelInfo[]> {
    return (await this.daemonClient.listModels(params)).models;
  }

  /**
   * One page of history older than `cursor`, or the newest saved page
   * without one, projected with the wider page budget. Callers wait for
   * `awaitSessionMessagesLoaded` first; a page asked for before a load
   * commits its messages waits for the whole load.
   */
  async getOlderMessagesPage(params: {
    sessionId: string;
    cursor: string | undefined;
    limit: number;
  }): ReturnType<IDaemonClient['getSessionMessages']> {
    const requestParams = {
      ...params,
      ...this.getDisplayReadParams(DISPLAY_OLDER_PAGE_MAX_BYTES),
    };
    // Once `daemon.load_session` has committed its newest page and cursor,
    // `sessionLoadInFlight` only tracks post-RPC chores such as `terminal.list`.
    // Bypass `beforeRequest`'s `ensureSessionLoaded` wait in that window so
    // disk-backed history pages dispatch right away.
    const isPostMessagesLoadInFlight =
      this.sessionLoadInFlight.has(params.sessionId) &&
      !this.sessionMessagesLoadInFlight.has(params.sessionId) &&
      this.sessionStateManager.getSessionLoadState(params.sessionId) ===
        SessionLoadState.Loaded;
    return isPostMessagesLoadInFlight
      ? await this.daemonClient.getSessionMessages(requestParams, {
          skipBeforeRequest: true,
        })
      : await this.daemonClient.getSessionMessages(requestParams);
  }

  getSessionMessages(
    params: Parameters<IDaemonClient['getSessionMessages']>[0],
    options?: Parameters<IDaemonClient['getSessionMessages']>[1]
  ): ReturnType<IDaemonClient['getSessionMessages']> {
    return this.daemonClient.getSessionMessages(params, options);
  }

  /** Read full blocks of display-projected messages from the daemon's transcript. */
  getMessageBlocks(
    params: DaemonGetMessageBlocksRequestParams
  ): Promise<DaemonGetMessageBlocksResult> {
    return this.daemonClient.getMessageBlocks(params);
  }

  /**
   * Load the sessions the UI opened before this connection was up. Called
   * inside connection setup, before `daemon.authenticate` is sent, so each
   * load folds into the authenticate flight; the UI's own load joins it
   * through {@link isSessionLoadInFlight}.
   */
  private startEarlyLoads(): void {
    for (const params of this.sessionStateManager.takeSessionLoadRequests(
      this.config.machineId
    )) {
      void this.loadSession(params).catch((error: unknown) => {
        logInfo('[Daemon] Early session load failed', {
          sessionId: params.sessionId,
          cause: error,
        });
      });
    }
  }

  /**
   * Get MCP configuration from daemon
   */
  async getMcpConfig(): Promise<DaemonGetMcpConfigResult> {
    return this.daemonClient.getMcpConfig();
  }

  /**
   * Update MCP configuration via daemon
   */
  async updateMcpConfig(
    params: DaemonUpdateMcpConfigRequestParams
  ): Promise<DaemonUpdateMcpConfigResult> {
    return this.daemonClient.updateMcpConfig(params);
  }

  async createTerminal(
    sessionId: string,
    params: CreateTerminalRequestParams
  ): Promise<CreateTerminalResult> {
    const sessionManagerForCwd =
      this.sessionStateManager.getSessionManager(sessionId);
    const cwd = params.cwd ?? sessionManagerForCwd?.getStore().getCwd();

    const requestParams = {
      ...params,
      sessionId,
    };

    if (cwd !== null && cwd !== undefined) {
      requestParams.cwd = cwd;
    }

    const result = await this.daemonClient.createTerminal(requestParams);

    // Add terminal to session store
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (sessionManager) {
      sessionManager.addTerminal({
        id: params.terminalId,
        status: TerminalStatus.CONNECTED,
      });
    }

    return result;
  }

  async getGitDiff(params: DaemonGetGitDiffRequestParams) {
    return await this.daemonClient.getGitDiff(params);
  }

  async resolvePullRequestStatuses(
    params: DaemonResolvePullRequestStatusesRequestParams
  ) {
    return await this.daemonClient.resolvePullRequestStatuses(params);
  }

  async listGitBranches(
    cwd: string,
    options?: { includeOriginBranches?: boolean }
  ) {
    return this.daemonClient.listGitBranches({
      cwd,
      ...(options?.includeOriginBranches === true
        ? { includeOriginBranches: true }
        : {}),
    });
  }

  async getFolderStarterSignals(cwd: string) {
    return await this.daemonClient.getFolderStarterSignals({ cwd });
  }

  /** The agents the mission's orchestrator recorded on this daemon's machine. */
  async getMissionAgentRoster(missionId: string) {
    return await this.daemonClient.getMissionAgentRoster({
      sessionId: missionId,
    });
  }

  /** The sessions `parentSessionId` started with the Task tool and still owns. */
  async listSubagentSessionIds(parentSessionId: string): Promise<string[]> {
    const { sessionIds } = await this.daemonClient.listSubagentSessionIds({
      sessionId: parentSessionId,
    });
    return sessionIds;
  }

  /**
   * Starts or stops this connection observing the session's current worker,
   * and resolves with whether it now does. Observed frames reach only the raw
   * `DroidEvent.SessionNotification`; nothing else in this controller reads
   * them.
   */
  async observeSession(
    sessionId: string,
    observe: boolean,
    options?: DispatchAdmission
  ): Promise<boolean> {
    const { observing } = await this.daemonClient.observeSession(
      { sessionId, observe },
      options
    );
    return observing;
  }

  /**
   * Tells the mission's orchestrator, if it runs on this daemon's machine,
   * the title a person gave one of its agents on another machine.
   */
  async recordMissionAgentTitle(params: {
    missionId: string;
    agentSessionId: string;
    title: string;
  }) {
    return await this.daemonClient.recordMissionAgentTitle({
      sessionId: params.missionId,
      agentSessionId: params.agentSessionId,
      title: params.title,
    });
  }

  async getCheckoutMetadata(params: DaemonGetCheckoutMetadataRequestParams) {
    return await this.daemonClient.getCheckoutMetadata(params);
  }

  async checkoutGitBranch(params: DaemonCheckoutGitBranchRequestParams) {
    return this.daemonClient.checkoutGitBranch(params);
  }

  async listWorktreeSetupProfiles(
    params: Parameters<IDaemonClient['listWorktreeSetupProfiles']>[0]
  ) {
    return this.daemonClient.listWorktreeSetupProfiles(params);
  }

  async saveWorktreeSetupProfile(
    params: Parameters<IDaemonClient['saveWorktreeSetupProfile']>[0]
  ) {
    return this.daemonClient.saveWorktreeSetupProfile(params);
  }

  async deleteWorktreeSetupProfile(
    params: Parameters<IDaemonClient['deleteWorktreeSetupProfile']>[0]
  ) {
    return this.daemonClient.deleteWorktreeSetupProfile(params);
  }

  async listManagedWorktrees(
    params: Parameters<IDaemonClient['listManagedWorktrees']>[0] = {}
  ): ReturnType<IDaemonClient['listManagedWorktrees']> {
    if (this.isSharedSessionConnection()) {
      return { worktrees: [] };
    }
    return this.daemonClient.listManagedWorktrees(params);
  }

  async cleanupWorktree(
    params: Parameters<IDaemonClient['cleanupWorktree']>[0]
  ) {
    return this.daemonClient.cleanupWorktree(params);
  }

  async inspectWorktreeDeletion(
    params: Parameters<IDaemonClient['inspectWorktreeDeletion']>[0]
  ) {
    return this.daemonClient.inspectWorktreeDeletion(params);
  }

  async inspectMissionReadiness(cwd: string) {
    return this.daemonClient.inspectMissionReadiness({ cwd });
  }

  async acknowledgeMissionReadinessWarning(cwd: string) {
    return this.daemonClient.acknowledgeMissionReadinessWarning({ cwd });
  }

  async gitPush(sessionId: string) {
    return this.daemonClient.gitPush({ sessionId });
  }

  async gitCommit(sessionId: string, message: string) {
    return this.daemonClient.gitCommit({ sessionId, message });
  }

  async createPR(params: DaemonCreatePRRequestParams) {
    return this.daemonClient.createPR(params);
  }

  async getSemanticDiffCache(params: {
    currentBranch: string;
    baseBranch: string;
  }) {
    return this.daemonClient.getSemanticDiffCache(params);
  }

  async saveSemanticDiffCache(params: {
    currentBranch: string;
    baseBranch: string;
    commitHash: string;
    content: string;
    truncated: boolean;
  }) {
    return this.daemonClient.saveSemanticDiffCache(params);
  }

  async generateSemanticDiff(params: DaemonGenerateSemanticDiffRequestParams) {
    return this.daemonClient.generateSemanticDiff(params);
  }

  /** @deprecated See `DaemonClient.startPullRequestLayerManifestGeneration`. */
  async startPullRequestLayerManifestGeneration(
    params: DaemonStartPullRequestLayerManifestGenerationRequestParams
  ) {
    return this.daemonClient.startPullRequestLayerManifestGeneration(params);
  }

  async getProxyToken(): Promise<DaemonGetProxyTokenResult> {
    return this.daemonClient.getProxyToken();
  }

  async getWorkspaceFileContent(
    params: DaemonGetWorkspaceFileContentRequestParams,
    options?: { timeout?: number }
  ): Promise<DaemonGetWorkspaceFileContentResult> {
    return this.daemonClient.getWorkspaceFileContent(params, options);
  }

  async getTranscriptMedia(
    params: DaemonGetTranscriptMediaRequestParams
  ): Promise<DaemonGetTranscriptMediaResult> {
    return this.daemonClient.getTranscriptMedia(params);
  }

  async writeWorkspaceFileContent(
    params: DaemonWriteWorkspaceFileContentRequestParams
  ): Promise<DaemonWriteWorkspaceFileContentResult> {
    return this.daemonClient.writeWorkspaceFileContent(params);
  }

  async listSharedFolder(
    params: DaemonListSharedFolderRequestParams
  ): Promise<DaemonListSharedFolderResult> {
    return this.daemonClient.listSharedFolder(params);
  }

  async writeSharedFolderFile(
    params: DaemonWriteSharedFolderFileRequestParams
  ): Promise<DaemonWriteSharedFolderFileResult> {
    return this.daemonClient.writeSharedFolderFile(params);
  }

  async deleteSharedFolderEntry(
    params: DaemonDeleteSharedFolderEntryRequestParams
  ): Promise<DaemonDeleteSharedFolderEntryResult> {
    return this.daemonClient.deleteSharedFolderEntry(params);
  }

  async getGitDiffFileContents(
    params: DaemonGetGitDiffFileContentsRequestParams
  ): Promise<DaemonGetGitDiffFileContentsResult> {
    return this.daemonClient.getGitDiffFileContents(params);
  }

  async pushCwdFileToUrl(
    params: DaemonPushCwdFileToUrlRequestParams
  ): Promise<DaemonPushCwdFileToUrlResult> {
    return this.daemonClient.pushCwdFileToUrl(params);
  }

  async pullUrlToCwdFile(
    params: DaemonPullUrlToCwdFileRequestParams
  ): Promise<DaemonPullUrlToCwdFileResult> {
    return this.daemonClient.pullUrlToCwdFile(params);
  }

  private async loadTerminals(
    sessionId: string,
    live: <T>(value: T) => T
  ): Promise<void> {
    const daemonTerminals = live(await this.listTerminals(sessionId, {}));

    if (daemonTerminals.terminals.length > 0) {
      // Restore terminals to frontend state
      const sessionManager =
        this.sessionStateManager.getSessionManager(sessionId);
      if (sessionManager) {
        for (const terminalInfo of daemonTerminals.terminals) {
          // Add terminal metadata to frontend state
          sessionManager.addTerminal({
            id: terminalInfo.id,
            status: TerminalStatus.CONNECTED,
          });

          // Store the daemon's terminal state so it can be restored when component mounts
          // The daemon's serialized state is the source of truth and already includes
          // any data that may have been buffered on the frontend during disconnect
          if (terminalInfo.state) {
            sessionManager.storeTerminalState(terminalInfo.id, {
              serialized: terminalInfo.state.serialized,
              cols: terminalInfo.state.cols,
              rows: terminalInfo.state.rows,
              timestamp: terminalInfo.state.timestamp.getTime(),
              cursorHidden: terminalInfo.state.cursorHidden,
            });

            // Clear any buffered data since it's already included in daemon's serialized state
            // This prevents duplicate output when the terminal component mounts
            sessionManager.clearTerminalBufferedData(terminalInfo.id);
          }
        }
      }
    }
  }

  async writeTerminalData(
    sessionId: string,
    params: WriteDataRequestParams
  ): Promise<WriteDataResult> {
    return this.daemonClient.writeTerminalData({
      ...params,
      sessionId,
    });
  }

  async resizeTerminal(
    sessionId: string,
    params: ResizeRequestParams
  ): Promise<ResizeResult> {
    return this.daemonClient.resizeTerminal({
      ...params,
      sessionId,
    });
  }

  async closeTerminal(
    sessionId: string,
    params: CloseTerminalRequestParams
  ): Promise<CloseTerminalResult> {
    return this.daemonClient.closeTerminal({
      ...params,
      sessionId,
    });
  }

  removeTerminalFromStore(sessionId: string, terminalId: string): void {
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (sessionManager) {
      sessionManager.removeTerminal(terminalId);
    }
  }

  updateTerminalStatus(
    sessionId: string,
    terminalId: string,
    status: TerminalStatus
  ): void {
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (sessionManager) {
      sessionManager.updateTerminalStatus(terminalId, status);
    }
  }

  async listTerminals(
    sessionId: string,
    params: ListTerminalsRequestParams
  ): Promise<ListTerminalsResult> {
    const result = await this.daemonClient.listTerminals({
      ...params,
      sessionId,
    });
    return result;
  }

  getTerminals(sessionId: string): Map<string, TerminalMetadata> {
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (!sessionManager) {
      return new Map();
    }
    return sessionManager.getTerminals();
  }

  setActiveTerminalId(sessionId: string, terminalId: string | null): void {
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (sessionManager) {
      sessionManager.setActiveTerminalId(terminalId);
    }
  }

  getActiveTerminalId(sessionId: string): string | null {
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    return sessionManager?.getActiveTerminalId() ?? null;
  }

  async updateSessionSettings(
    sessionId: string,
    params: SessionSettingsUpdateParams
  ): Promise<UpdateSessionSettingsResult> {
    // The daemon tags its SETTINGS_UPDATED answer with this request id, so
    // the session's state can tell the answer to this command from older
    // echoes and from changes made elsewhere.
    const requestId = uuidv4();
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    const store = sessionManager?.getStore();
    const previousFusion = store?.getFusion();
    let optimisticFusion: boolean | undefined;
    let requestParams: DaemonUpdateSessionSettingsParams;
    if (params.missionMachines !== undefined) {
      // An older daemon drops the field and acknowledges an ordinary update.
      if (this.machineInfo?.supportsMissionMachineEdits !== true) {
        throw new MetaError(
          'Update Droid on the orchestrator computer to change workstream machines.',
          { sessionId, reason: 'mission_machine_edits_unsupported' }
        );
      }
      // The edited tags reach session state through the daemon's
      // SETTINGS_UPDATED broadcast, like every other settings change.
      requestParams = { sessionId, missionMachines: params.missionMachines };
    } else {
      const { specModeModelId, specModeReasoningEffort, ...settings } = params;
      requestParams = {
        sessionId,
        ...settings,
        ...(specModeModelId !== undefined && { specModeModelId }),
        ...(specModeModelId !== null &&
          specModeReasoningEffort !== undefined && {
            specModeReasoningEffort,
          }),
      };
      // Show a Fusion change at once, but only for a session the daemon
      // reported as able to use Fusion; the settings notification confirms it.
      if (
        store &&
        previousFusion !== undefined &&
        settings.fusion !== undefined
      ) {
        optimisticFusion = settings.fusion;
        store.setFusion(optimisticFusion);
      }
      sessionManager?.beginLocalSettingsUpdate(requestId, params);
    }
    const settle = (accepted: boolean) => {
      // An evicted session has no manager: its answer was published as received.
      const settled = this.sessionStateManager
        .getSessionManager(sessionId)
        ?.settleLocalSettingsUpdate(requestId, accepted);
      if (settled) {
        this.emit(DroidEvent.SessionSettingsUpdated, {
          sessionId,
          settings: settled,
        });
      }
    };
    let accepted = false;
    try {
      // An answer settles in the pass that matches it, so a load reply read
      // behind it lands on top of it.
      const result = await this.daemonClient.updateSessionSettings(
        requestParams,
        requestId,
        { onResponse: () => settle(true), onError: () => settle(false) }
      );
      accepted = true;
      return result;
    } catch (error) {
      if (
        store &&
        optimisticFusion !== undefined &&
        store.getFusion() === optimisticFusion
      ) {
        store.setFusion(previousFusion);
      }
      throw error;
    } finally {
      // A command settled some other way (an ACK and its tagged report, a
      // timeout, a close) settles here; one already settled is no longer
      // pending, so settling it again changes nothing.
      settle(accepted);
    }
  }

  /**
   * Reads one prompt turn's stored outcome from the daemon's copy of the
   * session's transcript, without loading the session.
   */
  async getSessionTurnOutcome(
    params: DaemonGetSessionTurnOutcomeRequestParams
  ): Promise<DaemonGetSessionTurnOutcomeResult> {
    return this.daemonClient.getSessionTurnOutcome(params);
  }

  async getRewindInfo(
    sessionId: string,
    messageId: string
  ): Promise<{
    availableFiles: Array<{
      filePath: string;
      contentHash: string;
      size: number;
    }>;
    createdFiles: Array<{ filePath: string }>;
    evictedFiles: Array<{ filePath: string; reason: string }>;
  }> {
    return this.daemonClient.getRewindInfo({ sessionId, messageId });
  }

  async executeRewind(
    sessionId: string,
    params: Omit<DaemonExecuteRewindRequest['params'], 'sessionId'>,
    options?: { timeout?: number }
  ): Promise<DaemonExecuteRewindResult> {
    return this.daemonClient.executeRewind({ sessionId, ...params }, options);
  }

  async compactSession(
    sessionId: string,
    customInstructions?: string,
    mode?: 'handoff'
  ): Promise<{
    newSessionId: string;
    removedCount: number;
  }> {
    return this.daemonClient.compactSession({
      sessionId,
      customInstructions,
      mode,
    });
  }

  async forkSession(
    sessionId: string,
    options?: {
      title?: string;
      tags?: Array<{ name: string; metadata?: Record<string, string> }>;
    }
  ): Promise<{
    newSessionId: string;
  }> {
    return this.daemonClient.forkSession({
      sessionId,
      title: options?.title,
      tags: options?.tags,
    });
  }

  async checkSessionCopy(
    params: DaemonCheckSessionCopyRequestParams
  ): Promise<DaemonCheckSessionCopyResult> {
    return this.daemonClient.checkSessionCopy(params);
  }

  async sendSession(
    params: DaemonSendSessionRequestParams
  ): Promise<DaemonSendSessionResult> {
    return this.daemonClient.sendSession(params);
  }

  async getContextBreakdown(
    sessionId: string
  ): Promise<DaemonGetContextBreakdownResult> {
    return this.daemonClient.getContextBreakdown({ sessionId });
  }

  async getContextStats(
    sessionId: string
  ): Promise<DaemonGetContextStatsResult> {
    return this.daemonClient.getContextStats({ sessionId });
  }

  async listTools(
    sessionId: string,
    params: Omit<DaemonListToolsRequestParams, 'sessionId'> = {}
  ): Promise<DaemonListToolsResult> {
    return this.daemonClient.listTools({ ...params, sessionId });
  }

  async killBackgroundProcess(
    sessionId: string,
    processId: string
  ): Promise<DaemonKillBackgroundProcessResult> {
    return this.daemonClient.killBackgroundProcess({ sessionId, processId });
  }

  async clearAttentionRequest(
    params: DaemonClearAttentionRequestRequestParams
  ): Promise<DaemonClearAttentionRequestResult> {
    return this.daemonClient.clearAttentionRequest(params);
  }

  async addMessageReaction(
    params: DaemonMessageReactionRequestParams
  ): Promise<DaemonMessageReactionResult> {
    return this.daemonClient.addMessageReaction(params);
  }

  async removeMessageReaction(
    params: DaemonMessageReactionRequestParams
  ): Promise<DaemonMessageReactionResult> {
    return this.daemonClient.removeMessageReaction(params);
  }

  warmupCache(_sessionId: string): Promise<void> {
    return Promise.resolve();
  }

  /**
   * Get default settings when no session is active.
   * This reads the settings.json file directly via the daemon.
   */
  async getDefaultSettings(
    params: DaemonGetDefaultSettingsRequestParams = {}
  ): Promise<DaemonGetDefaultSettingsResult> {
    const result = await this.daemonClient.getDefaultSettings(params);
    return result;
  }

  async updateSessionDefaults(
    params: DaemonUpdateSessionDefaultsRequestParams
  ): Promise<DaemonUpdateSessionDefaultsResult> {
    return this.daemonClient.updateSessionDefaults(params);
  }

  /** Bind configuration reviews and writes to this client's current connection. */
  bindConfigurationControls() {
    return this.daemonClient.bindConfigurationControls();
  }

  waitForConfigPull(timeoutMs: number, signal?: AbortSignal) {
    return this.daemonClient.waitForConfigPull(timeoutMs, signal);
  }

  /** Publish local preferences only in response to an explicit Apply action. */
  async applyUserPreferences(
    params: DaemonApplyUserPreferencesRequestParams = {}
  ): Promise<DaemonApplyUserPreferencesResult> {
    return await this.daemonClient.applyUserPreferences(params);
  }

  /** Read pending local reconciliation from this daemon connection. */
  async getUserPreferencesState(
    params: DaemonGetUserPreferencesStateRequestParams = {}
  ): Promise<DaemonGetUserPreferencesStateResult> {
    return await this.daemonClient.getUserPreferencesState(params);
  }

  /** Resolve locally without uploading; the daemon revalidates the view token. */
  async resolveUserPreferences(
    params: DaemonResolveUserPreferencesRequestParams
  ): Promise<DaemonResolveUserPreferencesResult> {
    return await this.daemonClient.resolveUserPreferences(params);
  }

  async listCustomModels(): Promise<DaemonListCustomModelsResult> {
    return this.daemonClient.listCustomModels();
  }

  async syncConnectedModelProviders(): Promise<DaemonSyncConnectedModelProvidersResult> {
    return this.daemonClient.syncConnectedModelProviders();
  }

  listModelProviders(
    params: Parameters<IDaemonClient['listModelProviders']>[0] = {}
  ) {
    return this.daemonClient.listModelProviders(params);
  }

  previewModelProvider(
    params: Parameters<IDaemonClient['previewModelProvider']>[0]
  ) {
    return this.daemonClient.previewModelProvider(params);
  }

  upsertModelProvider(
    params: Parameters<IDaemonClient['upsertModelProvider']>[0]
  ) {
    return this.daemonClient.upsertModelProvider(params);
  }

  deleteModelProvider(
    params: Parameters<IDaemonClient['deleteModelProvider']>[0]
  ) {
    return this.daemonClient.deleteModelProvider(params);
  }

  deleteModelProviderEntry(
    params: Parameters<IDaemonClient['deleteModelProviderEntry']>[0]
  ) {
    return this.daemonClient.deleteModelProviderEntry(params);
  }

  async upsertCustomModel(
    params: DaemonUpsertCustomModelRequestParams
  ): Promise<DaemonUpsertCustomModelResult> {
    return this.daemonClient.upsertCustomModel(params);
  }

  async deleteCustomModel(
    params: DaemonDeleteCustomModelRequestParams
  ): Promise<DaemonDeleteCustomModelResult> {
    return this.daemonClient.deleteCustomModel(params);
  }

  testCustomModel(params: Parameters<IDaemonClient['testCustomModel']>[0]) {
    return this.daemonClient.testCustomModel(params);
  }

  async triggerUpdate(): Promise<DaemonTriggerUpdateResult> {
    return this.daemonClient.triggerUpdate();
  }

  installSshKey(publicKey: string): ReturnType<IDaemonClient['installSshKey']> {
    return this.daemonClient.installSshKey(publicKey);
  }

  /** The daemon's own disk report and, under low/full, its biggest consumers. */
  getDiskPressure(): Promise<DaemonDiskPressureResult> {
    return this.daemonClient.getDiskPressure();
  }

  /**
   * The TCP ports a tunnel to this machine can reach right now. A daemon
   * that does not advertise the request answers `supported: false` without
   * being asked: it would reject the unknown method and count the request as
   * someone using its computer.
   */
  async listListeningPorts(): Promise<DaemonListListeningPortsResult> {
    const machineInfo = this.machineInfo ?? (await this.waitForMachineInfo());
    if (machineInfo.supportsListeningPorts !== true) {
      return { supported: false, ports: [] };
    }
    return await this.daemonClient.listListeningPorts();
  }

  /**
   * The daemon sends its connection status just after answering
   * authentication, so a request made the moment the connection becomes
   * usable can arrive before it.
   */
  private async waitForMachineInfo(): Promise<MachineInfo> {
    return await new Promise((resolve, reject) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const onStatus = (params: MachineInfo) => {
        clearTimeout(timer);
        resolve(params);
      };
      this.once('connectionStatus', onStatus);
      timer = setTimeout(() => {
        this.off('connectionStatus', onStatus);
        reject(
          new MetaError('Daemon did not report its connection status', {
            machineId: this.config.machineId,
          })
        );
      }, CONNECTION_STATUS_WAIT_MS);
    });
  }

  /** Runs one reclaim pass behind any pressure response already in flight. */
  reclaimDisk(): Promise<DaemonReclaimDiskResult> {
    return this.daemonClient.reclaimDisk();
  }

  /** Starts the Computer's VNC desktop if needed and reports when it accepts connections. */
  async ensureRemoteDesktop(): Promise<DaemonDesktopResult> {
    return await this.daemonClient.ensureRemoteDesktop();
  }

  async reportRemoteDesktopInput(): Promise<void> {
    await this.daemonClient.reportRemoteDesktopInput();
  }

  async startRelay(options?: {
    timeout?: number;
  }): Promise<DaemonRelayStartResult> {
    return this.daemonClient.startRelay(options);
  }

  async stopRelay(): Promise<DaemonRelayStopResult> {
    return this.daemonClient.stopRelay();
  }

  async getRelayStatus(): Promise<DaemonRelayGetStatusResult> {
    return this.daemonClient.getRelayStatus();
  }

  async validateWorkingDirectory(
    workingDirectory: string
  ): Promise<DaemonValidateWorkingDirectoryResult> {
    const result = await this.daemonClient.validateWorkingDirectory({
      workingDirectory,
    });
    return result;
  }

  async checkFolderTrust(path: string): Promise<{
    isTrusted: boolean;
    trustRootPath: string;
    promptRequired: boolean;
  }> {
    return await this.daemonClient.checkFolderTrust({ path });
  }

  async trustFolder(path: string): Promise<{ trustRootPath: string }> {
    return await this.daemonClient.trustFolder({ path });
  }

  async changeWorkingDirectory(params: {
    sessionId: string;
    workingDirectory: string;
  }): Promise<{ resolvedPath: string }> {
    const result = await this.daemonClient.changeWorkingDirectory(params);
    this.sessionStateManager
      .getSessionManager(params.sessionId)
      ?.getStore()
      .setCwd(result.resolvedPath);
    return result;
  }

  async toggleMcpServer(
    params: DaemonToggleMcpServerRequest['params']
  ): Promise<McpSuccessResult> {
    const result = await this.daemonClient.toggleMcpServer(params);
    return result;
  }

  async refreshConnectorToolCatalog() {
    return await this.daemonClient.refreshConnectorToolCatalog();
  }

  async authenticateMcpServer(
    params: DaemonAuthenticateMcpServerRequest['params']
  ): Promise<McpSuccessResult> {
    const result = await this.daemonClient.authenticateMcpServer(params);
    return result;
  }

  async cancelMcpAuth(
    params: DaemonCancelMcpAuthRequest['params']
  ): Promise<McpSuccessResult> {
    const result = await this.daemonClient.cancelMcpAuth(params);
    return result;
  }

  async clearMcpAuth(
    params: DaemonClearMcpAuthRequest['params']
  ): Promise<McpSuccessResult> {
    const result = await this.daemonClient.clearMcpAuth(params);
    return result;
  }

  /**
   * List all files in a session's working directory.
   * Used for fuzzy file search in chat input.
   */
  async listFiles(
    sessionId: string,
    options?: ListFilesOptions
  ): Promise<string[]> {
    return (await this.listFilesWithMetadata(sessionId, options)).files;
  }

  async listFilesWithMetadata(
    sessionId: string,
    options?: { showHidden?: boolean; path?: string; cwd?: string }
  ): Promise<DaemonListFilesResult> {
    const result = await this.daemonClient.listFiles({
      sessionId,
      showHidden: options?.showHidden ?? false,
      ...(options?.path !== undefined ? { path: options.path } : {}),
      ...(options?.cwd !== undefined ? { cwd: options.cwd } : {}),
    });
    return result;
  }

  /**
   * Search files in a session's working directory with fuzzy matching.
   * Runs ripgrep and FuseSearch on daemon side for fresh results.
   */
  async searchFiles(
    sessionId: string,
    options: SearchFilesOptions
  ): Promise<string[]> {
    const result = await this.daemonClient.searchFiles({
      sessionId,
      ...(options.cwd !== undefined ? { cwd: options.cwd } : {}),
      query: options.query,
      maxResults: options.maxResults ?? 50,
      showHidden: options.showHidden ?? false,
    });
    return result.files;
  }

  /**
   * Decide which entry each chat file link opens, one decision per token in
   * request order. Rejects with `DaemonMethodUnsupportedError` on daemons
   * that predate the method.
   */
  async resolveFileLinks(
    sessionId: string,
    params: ResolveFileLinksOptions
  ): Promise<DaemonResolveFileLinksResult> {
    return this.daemonClient.resolveFileLinks({
      sessionId,
      messageId: params.messageId,
      tokens: params.tokens,
    });
  }

  /**
   * Search across all sessions for matching content.
   * Returns sessions with matching hits including context snippets.
   */
  async searchSessions(
    params: {
      query: string;
      kind?: SessionSearchDocKind | 'all';
      limitSessions?: number;
      limitHitsPerSession?: number;
      contextChars?: number;
      /** Epoch milliseconds; only sessions updated at or after this are scanned. */
      updatedAfterMs?: number;
      /** Epoch milliseconds; only sessions updated strictly before this are scanned. */
      updatedBeforeMs?: number;
    },
    options?: { signal?: AbortSignal }
  ) {
    return this.daemonClient.searchSessions(params, options);
  }

  /** The connected daemon's protocol version, once it has authenticated. */
  get peerProtocolVersion(): string | undefined {
    return this.daemonClient.peerProtocolVersion;
  }

  /**
   * Whether the connected daemon applies workstream machine computer sizes;
   * sized writes to one that does not are refused before send.
   */
  get supportsWorkstreamMachineSizes(): boolean {
    return this.daemonClient.supportsWorkstreamMachineSizes;
  }

  /**
   * Archive a session (persists to .settings.json on daemon).
   * Returns the timestamp when the session was archived.
   *
   * A session whose agent is mid-turn, or whose worker still counts background
   * work for it, is refused with a `CONFLICT` error unless `force` is set,
   * because archiving hides the session without stopping it.
   */
  async archiveSession(
    sessionId: string,
    { force, ...admission }: { force?: boolean } & DispatchAdmission = {}
  ): Promise<{ success: boolean; archivedAt: string }> {
    return this.daemonClient.archiveSession(
      { sessionId, ...(force === undefined ? {} : { force }) },
      admission
    );
  }

  /**
   * Unarchive a session (updates .settings.json on daemon).
   */
  async unarchiveSession(sessionId: string): Promise<{ success: boolean }> {
    return this.daemonClient.unarchiveSession({ sessionId });
  }

  /**
   * Rename a session (updates title in .jsonl on daemon).
   */
  async renameSession(
    sessionId: string,
    title: string,
    { announce }: { announce?: boolean } = {}
  ): Promise<{ success: boolean }> {
    return this.daemonClient.renameSession({
      sessionId,
      title,
      ...(announce === true && { announce }),
    });
  }

  async addMcpServer(
    params: DaemonAddMcpServerRequest['params']
  ): Promise<McpSuccessResult> {
    const result = await this.daemonClient.addMcpServer(params);
    return result;
  }

  async removeMcpServer(
    params: DaemonRemoveMcpServerRequest['params']
  ): Promise<McpSuccessResult> {
    const result = await this.daemonClient.removeMcpServer(params);
    return result;
  }

  async listMcpRegistry(
    sessionId: string
  ): Promise<DaemonListMcpRegistryResult> {
    const result = await this.daemonClient.listMcpRegistry({
      sessionId,
    });
    return result;
  }

  async listMcpServers(sessionId: string): Promise<DaemonListMcpServersResult> {
    const result = await this.daemonClient.listMcpServers({
      sessionId,
    });
    return result;
  }

  async listMcpTools(sessionId: string): Promise<DaemonListMcpToolsResult> {
    const result = await this.daemonClient.listMcpTools({
      sessionId,
    });
    return result;
  }

  async toggleMcpTool(
    sessionId: string,
    serverName: string,
    toolName: string,
    enabled: boolean
  ): Promise<McpSuccessResult> {
    const result = await this.daemonClient.toggleMcpTool({
      sessionId,
      serverName,
      toolName,
      enabled,
    });
    return result;
  }

  async submitMcpAuthCode(
    params: DaemonSubmitMcpAuthCodeRequest['params']
  ): Promise<McpSuccessResult> {
    const result = await this.daemonClient.submitMcpAuthCode(params);
    return result;
  }

  async submitMcpAuthError(
    params: DaemonSubmitMcpAuthErrorRequest['params']
  ): Promise<McpSuccessResult> {
    const result = await this.daemonClient.submitMcpAuthError(params);
    return result;
  }

  async listSkills(
    sessionId: string,
    options: Omit<DaemonListSkillsRequestParams, 'sessionId'> = {}
  ): Promise<DaemonListSkillsResult> {
    const result = await this.daemonClient.listSkills({
      ...options,
      sessionId,
    });
    return result;
  }

  async setSkillDisabled(
    params: DaemonSetSkillDisabledRequestParams
  ): Promise<DaemonSetSkillDisabledResult> {
    return this.daemonClient.setSkillDisabled(params);
  }

  async listCommands(sessionId: string): Promise<DaemonListCommandsResult> {
    const result = await this.daemonClient.listCommands({
      sessionId,
    });
    return result;
  }

  async listAvailablePlugins(
    sessionId: string
  ): Promise<DaemonListAvailablePluginsResult> {
    return this.daemonClient.listAvailablePlugins({ sessionId });
  }

  async listInstalledPlugins(
    sessionId: string,
    scope?: string
  ): Promise<DaemonListInstalledPluginsResult> {
    return this.daemonClient.listInstalledPlugins({ sessionId, scope });
  }

  async installPlugin(
    sessionId: string,
    marketplace: string,
    pluginName: string,
    scope: string
  ): Promise<DaemonInstallPluginResult> {
    return this.daemonClient.installPlugin({
      sessionId,
      marketplace,
      pluginName,
      scope,
    });
  }

  async uninstallPlugin(
    sessionId: string,
    pluginId: string,
    scope: string
  ): Promise<DaemonUninstallPluginResult> {
    return this.daemonClient.uninstallPlugin({ sessionId, pluginId, scope });
  }

  async setPluginEnabled(
    sessionId: string,
    pluginId: string,
    scope: string,
    enabled: boolean
  ): Promise<DaemonSetPluginEnabledResult> {
    return this.daemonClient.setPluginEnabled({
      sessionId,
      pluginId,
      scope,
      enabled,
    });
  }

  async updatePlugin(
    sessionId: string,
    pluginId?: string,
    scope?: string
  ): Promise<DaemonUpdatePluginResult> {
    return this.daemonClient.updatePlugin({ sessionId, pluginId, scope });
  }

  async listMarketplaces(
    sessionId: string
  ): Promise<DaemonListMarketplacesResult> {
    return this.daemonClient.listMarketplaces({ sessionId });
  }

  async addMarketplace(
    sessionId: string,
    source: DaemonAddMarketplaceRequestParams['source']
  ): Promise<DaemonAddMarketplaceResult> {
    return this.daemonClient.addMarketplace({ sessionId, source });
  }

  async removeMarketplace(
    sessionId: string,
    name: string
  ): Promise<DaemonRemoveMarketplaceResult> {
    return this.daemonClient.removeMarketplace({ sessionId, name });
  }

  async updateMarketplace(
    sessionId: string,
    name?: string
  ): Promise<DaemonUpdateMarketplaceResult> {
    return this.daemonClient.updateMarketplace({ sessionId, name });
  }

  async listAutomations(
    basePath?: string
  ): Promise<DaemonListAutomationsResult> {
    const result = await this.daemonClient.listAutomations({
      basePath,
    });
    return result;
  }

  /**
   * Start a headless run of an automation this daemon hosts, as its scheduler
   * would, and return once the run's session exists, or, for an automation
   * that delivers into an existing session, once that delivery settles.
   * Accepts the automation's UUID or directory slug.
   */
  async dispatchAutomationRun(
    automationId: string
  ): Promise<DaemonDispatchAutomationRunResult> {
    return await this.daemonClient.dispatchAutomationRun({ automationId });
  }

  async submitBugReport(
    sessionId: string,
    userComment: string,
    clientLogs?: string,
    source?: BugReportSource,
    tuiLogs?: string
  ): Promise<{ bugReportId: string }> {
    const result = await this.daemonClient.submitBugReport({
      sessionId,
      userComment,
      clientLogs,
      source,
      tuiLogs,
    });
    return result;
  }

  async runAutomation(
    automationId: string,
    basePath?: string,
    computerId?: string
  ): Promise<DaemonRunAutomationResult> {
    return this.daemonClient.runAutomation({
      automationId,
      automationDirName: automationId,
      basePath,
      computerId,
    });
  }

  async pauseAutomation(
    automationId: string,
    basePath?: string
  ): Promise<DaemonPauseAutomationResult> {
    return this.daemonClient.pauseAutomation({
      automationId,
      automationDirName: automationId,
      basePath,
    });
  }

  async resumeAutomation(
    automationId: string,
    basePath?: string
  ): Promise<DaemonResumeAutomationResult> {
    return this.daemonClient.resumeAutomation({
      automationId,
      automationDirName: automationId,
      basePath,
    });
  }

  async getAutomationHistory(
    automationId: string,
    limit?: number,
    offset?: number,
    basePath?: string
  ): Promise<DaemonGetAutomationHistoryResult> {
    return this.daemonClient.getAutomationHistory({
      automationId,
      automationDirName: automationId,
      limit,
      offset,
      basePath,
    });
  }

  async getAutomationVisual(
    automationId: string,
    basePath?: string,
    sessionId?: string
  ): Promise<DaemonGetAutomationVisualResult> {
    return this.daemonClient.getAutomationVisual({
      automationId,
      automationDirName: automationId,
      basePath,
      ...(sessionId ? { sessionId } : {}),
    });
  }

  async createAutomation(
    params: DaemonCreateAutomationRequestParams
  ): Promise<DaemonCreateAutomationResult> {
    return this.daemonClient.createAutomation(params);
  }

  async updateAutomationModel(
    params: DaemonUpdateAutomationModelRequestParams
  ): Promise<DaemonUpdateAutomationModelResult> {
    return this.daemonClient.updateAutomationModel(params);
  }

  async updateAutomationPrivacy(
    params: DaemonUpdateAutomationPrivacyRequestParams
  ): Promise<DaemonUpdateAutomationPrivacyResult> {
    return this.daemonClient.updateAutomationPrivacy(params);
  }

  async updateAutomationPrompt(
    params: DaemonUpdateAutomationPromptRequestParams
  ): Promise<DaemonUpdateAutomationPromptResult> {
    return this.daemonClient.updateAutomationPrompt(params);
  }

  async updateAutomationSchedule(
    params: DaemonUpdateAutomationScheduleRequestParams
  ): Promise<DaemonUpdateAutomationScheduleResult> {
    return this.daemonClient.updateAutomationSchedule(params);
  }

  async updateAutomation(
    params: DaemonUpdateAutomationRequest['params']
  ): Promise<DaemonUpdateAutomationResult> {
    return this.daemonClient.updateAutomation(params);
  }

  async renameAutomation(
    params: DaemonRenameAutomationRequestParams
  ): Promise<DaemonRenameAutomationResult> {
    return this.daemonClient.renameAutomation(params);
  }

  async deleteAutomation(
    params: DaemonDeleteAutomationRequestParams
  ): Promise<DaemonDeleteAutomationResult> {
    return this.daemonClient.deleteAutomation(params);
  }

  async forkAutomation(
    params: DaemonForkAutomationRequestParams
  ): Promise<DaemonForkAutomationResult> {
    return this.daemonClient.forkAutomation(params);
  }

  applyAutomationConfig(
    params: Parameters<IDaemonClient['applyAutomationConfig']>[0]
  ): ReturnType<IDaemonClient['applyAutomationConfig']> {
    return this.daemonClient.applyAutomationConfig(params);
  }

  async listCrons(
    params: DaemonListCronsRequestParams = {}
  ): Promise<DaemonListCronsResult> {
    return this.daemonClient.listCrons(params);
  }

  async createCron(
    params: DaemonCreateCronRequestParams
  ): Promise<DaemonCreateCronResult> {
    return this.daemonClient.createCron(params);
  }

  async updateCron(
    params: DaemonUpdateCronRequestParams
  ): Promise<DaemonUpdateCronResult> {
    return this.daemonClient.updateCron(params);
  }

  async deleteCron(
    params: DaemonDeleteCronRequestParams
  ): Promise<DaemonDeleteCronResult> {
    return this.daemonClient.deleteCron(params);
  }

  async createSessionGoal(
    params: DaemonCreateSessionGoalRequestParams
  ): Promise<DaemonCreateSessionGoalResult> {
    return this.daemonClient.createSessionGoal(params);
  }

  async cancelSessionGoal(
    params: DaemonCancelSessionGoalRequestParams
  ): Promise<DaemonCancelSessionGoalResult> {
    return this.daemonClient.cancelSessionGoal(params);
  }

  /**
   * Resume an inactive session after buffering a user response.
   *
   * Uses bounded retry with exponential backoff to recover from transient
   * loadSession failures (network blip, daemon respawn). The buffered response
   * remains in pendingUserActionStore and will be replayed on any later
   * successful loadSession, except a client-started spec handoff approval,
   * which giving up reports as failed and drops.
   */
  private triggerSelfResume(sessionId: string): void {
    // A cancelled loop still draining its last RPC no longer owns the session.
    if (this.selfResumeInFlight.get(sessionId)?.cancelled === false) {
      return;
    }
    const lifetime = this.openLoadPromptEvidence(sessionId);
    this.selfResumeInFlight.set(sessionId, lifetime);
    void this.runSelfResumeWithRetry(sessionId, lifetime).finally(() => {
      if (this.selfResumeInFlight.get(sessionId) === lifetime) {
        this.selfResumeInFlight.delete(sessionId);
      }
      this.closeLoadPromptEvidence(sessionId, lifetime);
    });
  }

  private async runSelfResumeWithRetry(
    sessionId: string,
    lifetime: LoadPromptEvidence
  ): Promise<void> {
    let lastError: unknown;
    for (let attempt = 1; attempt <= SELF_RESUME_MAX_ATTEMPTS; attempt++) {
      // A replacement controller owns the session now and replays the shared
      // buffer on its own load. Giving up here would drop the buffered answer
      // and any pending spec handoff out from under it.
      if (this.destroyed) return;
      const stashed =
        this.sessionStateManager.getSessionLoadOptions(sessionId) ?? {};
      try {
        await this.loadSession({
          sessionId,
          ...stashed,
          // Internal self-resume: must not claim a client surface.
          sessionOriginHint: undefined,
          sessionSource: undefined,
        });
        return;
      } catch (err) {
        if (lifetime.cancelled) return;
        lastError = err;
        logWarn('[Daemon] Self-resume loadSession failed', {
          cause: err,
          sessionId,
          attempt,
          maxAttempts: SELF_RESUME_MAX_ATTEMPTS,
        });
        // A retry would start another worker from the same executable and
        // be refused the same way.
        if (
          err instanceof Error &&
          err.cause instanceof PeerProtocolTooOldError
        ) {
          this.failPendingSpecHandoff(sessionId, err);
          return;
        }
        if (attempt < SELF_RESUME_MAX_ATTEMPTS) {
          const delayMs = Math.min(
            SELF_RESUME_INITIAL_DELAY_MS *
              SELF_RESUME_BACKOFF_FACTOR ** (attempt - 1),
            SELF_RESUME_MAX_DELAY_MS
          );
          await new Promise<void>((resolve) => {
            setTimeout(resolve, delayMs);
          });
          if (lifetime.cancelled) return;
        }
      }
    }

    logException(lastError, '[Daemon] Self-resume exhausted retries', {
      sessionId,
      maxAttempts: SELF_RESUME_MAX_ATTEMPTS,
    });
    // A buffered handoff approval never reaches an agent that never resumes.
    this.failPendingSpecHandoff(sessionId, lastError);
  }

  /**
   * Optimistically clear a relayed subagent permission the moment it is
   * answered, instead of waiting for the worker session to broadcast its
   * post-wait activity. A relayed permission is surfaced on multiple associated
   * sessions (the worker plus the parent that approves it), and the worker is
   * frequently backgrounded/reaped when the parent answers. Without this, the
   * subagent keeps showing a stale "Waiting" sidebar status and re-renders the
   * already-answered prompt when opened before it finishes reloading.
   *
   * No-op for non-relayed (single-session) permissions, which already resolve
   * promptly via the daemon's own PERMISSION_RESOLVED broadcast.
   */
  private clearRelayedSubagentPermission(
    permission: PendingPermission,
    selectedOption: ToolConfirmationOutcome
  ): void {
    const isRelayed = permission.associatedSessionIds.some(
      (id) => id !== permission.sessionId
    );
    if (!isRelayed) {
      return;
    }

    // Remove the prompt from every associated surface (keyed by requestId, so
    // a single resolve clears the parent and subagent views together).
    if (this.permissionHandler.getPendingPermission(permission.requestId)) {
      this.permissionHandler.resolvePermission(
        permission.requestId,
        selectedOption
      );
    }
  }

  /**
   * Tells the session's other clients this user is typing in or viewing it.
   * Fire and forget: a lost report is replaced by the next one.
   */
  reportSessionPresence(
    sessionId: string,
    activity: SessionPresenceActivity
  ): void {
    this.daemonClient.reportSessionPresence({ sessionId, activity });
  }

  async respondToPermission({
    permissionId,
    selectedOption,
    sessionId,
    comment,
    editedSpecContent,
    clientStartsHandoffSession,
    specHandoffUserMessageSource,
  }: RespondToPermissionParams): Promise<void> {
    const permission =
      this.permissionHandler.getPendingPermission(permissionId);
    if (!permission) {
      // A response targeting an untracked id means the permission was already
      // resolved or deleted (session closed, answered on another surface) but
      // this client's UI still renders it. Emit the resolution before
      // throwing so every subscribed surface evicts the dead prompt — the
      // user's retry is itself the recovery signal — instead of each client
      // having to translate the typed error into queue eviction. Cancel
      // mirrors interruptSession's outcome for permissions cleared without a
      // real answer.
      this.emit(
        DroidEvent.PermissionResolved,
        permissionId,
        ToolConfirmationOutcome.Cancel
      );
      throw new PermissionNotFoundError(permissionId);
    }
    const executionSessionId = permission.sessionId;
    const pendingHandoff =
      this.sessionStateManager.getPendingSpecHandoffStart(executionSessionId);
    const repeatedHandoff =
      pendingHandoff?.permissionId === permissionId
        ? pendingHandoff
        : undefined;
    let specHandoffId: string | undefined;
    if (repeatedHandoff) {
      // The agent keeps only the first answer to a prompt, so answering it
      // again must not replace the handoff the first answer started.
      specHandoffId = clientStartsHandoffSession
        ? repeatedHandoff.specHandoffId
        : undefined;
    } else if (clientStartsHandoffSession) {
      specHandoffId = uuidv4();
      this.sessionStateManager.setPendingSpecHandoffStart(executionSessionId, {
        specHandoffId,
        permissionId,
        surfaceSessionId: sessionId,
        userMessageSource: specHandoffUserMessageSource,
      });
    } else {
      this.sessionStateManager.deletePendingSpecHandoffStart(
        executionSessionId
      );
    }
    if (!permission.associatedSessionIds.includes(sessionId)) {
      logWarn(
        '[Daemon] Permission response came from non-associated session surface',
        {
          requestId: permissionId,
          sessionId,
          executionSessionId,
        }
      );
    }

    const toolUseId = permission.toolUses[0]?.toolUse.id;
    const answeredAtMs = Date.now();
    // An answer is kept by tool use; a prompt with none has nowhere to keep it.
    const bufferAnswer = toolUseId
      ? (): void =>
          this.pendingUserActionStore.savePermission({
            kind: 'permission',
            sessionId: executionSessionId,
            ...(permission.workerSessionId && {
              workerSessionId: permission.workerSessionId,
            }),
            requestId: permissionId,
            toolUseId,
            selectedOption,
            comment,
            ...(editedSpecContent !== undefined && { editedSpecContent }),
            ...(clientStartsHandoffSession !== undefined && {
              clientStartsHandoffSession,
            }),
            ...(specHandoffId !== undefined && { specHandoffId }),
            requestAttribution: this.daemonClient.currentRequestAttribution(),
            storedAt: answeredAtMs,
          })
      : undefined;

    // While inactive, buffer the response and close the local prompt.
    if (this.sessionStateManager.isSessionInactive(executionSessionId)) {
      if (bufferAnswer) {
        bufferAnswer();
      } else {
        logWarn(
          '[Daemon] Cannot buffer permission while inactive: missing toolUseId',
          { sessionId: executionSessionId, requestId: permissionId }
        );
      }

      this.permissionHandler.resolvePermission(permissionId, selectedOption);
      this.clearRelayedSubagentPermission(permission, selectedOption);
      this.triggerSelfResume(executionSessionId);
      return;
    }

    // Record the answer (keyed by tool use and worker) for relayed subagent
    // permissions BEFORE sending: the daemon's PERMISSION_RESOLVED can arrive
    // (and drain the buffer) during the await below, so saving afterwards would
    // leave a stale entry that never clears and could replay on a later reload.
    // The buffer lets a reload of any associated session that happens before the
    // daemon persists the resolution re-apply the answer instead of re-surfacing
    // the prompt. Cleared on the daemon's PERMISSION_RESOLVED.
    const isRelayedPermission = permission.associatedSessionIds.some(
      (id) => id !== executionSessionId
    );
    if (isRelayedPermission) {
      bufferAnswer?.();
    }

    // Held before sending: the daemon's PERMISSION_RESOLVED can arrive
    // during the await below, and has to find this client's answer.
    const heldAnswered =
      this.permissionHandler.markPermissionAnswered(permissionId);

    // Send the response to the daemon
    try {
      await this.daemonClient.sendPermissionResponse(permissionId, {
        sessionId: executionSessionId,
        selectedOption,
        comment,
        ...(editedSpecContent !== undefined && { editedSpecContent }),
        ...(clientStartsHandoffSession !== undefined && {
          clientStartsHandoffSession,
        }),
        ...(specHandoffId !== undefined && { specHandoffId }),
      });
    } catch (error) {
      // Only this send's hold goes: another send of the answer keeps its own.
      if (heldAnswered) {
        this.permissionHandler.unmarkPermissionAnswered(permissionId);
      }
      // A relayed answer stays buffered and a replay can deliver it once
      // its sessions have moved on to a later turn, so each session records
      // it here, in the turn it was given.
      if (isRelayedPermission && bufferAnswer) {
        this.sessionStateManager.recordPromptAnswered({
          sessionId: executionSessionId,
          associatedSessionIds: permission.associatedSessionIds,
          decidedToolUseIds: permission.toolUses.map(
            (toolUse) => toolUse.toolUse.id
          ),
          decidedAtMs: answeredAtMs,
        });
      }
      // The caller sees this rejection; a later turn end must not also
      // report the handoff as failed. A repeated answer leaves the entry to
      // the first answer, which was sent.
      if (
        specHandoffId &&
        !repeatedHandoff &&
        this.sessionStateManager.getPendingSpecHandoffStart(executionSessionId)
          ?.specHandoffId === specHandoffId
      ) {
        this.sessionStateManager.deletePendingSpecHandoffStart(
          executionSessionId
        );
      }
      throw error;
    }
    this.recordPromptEnded(
      permission.associatedSessionIds,
      permission.workerSessionId,
      permission.toolUses.map((toolUse) => toolUse.toolUse.id),
      permissionId
    );

    // For a relayed subagent permission, clear it across associated surfaces
    // now rather than waiting for the (possibly backgrounded) worker to
    // broadcast post-wait activity. Non-relayed permissions still clear via the
    // daemon's PERMISSION_RESOLVED broadcast.
    this.clearRelayedSubagentPermission(permission, selectedOption);
  }

  /**
   * Reports a client-started spec handoff that will not start, so the
   * approving client always gets a terminal event for it. A buffered copy of
   * the approval goes too: replayed on the session's next load, it would have
   * the agent create a session no client starts, so that load asks again.
   */
  private failPendingSpecHandoff(sessionId: string, error: unknown): void {
    const pending =
      this.sessionStateManager.getPendingSpecHandoffStart(sessionId);
    if (!pending) return;
    this.sessionStateManager.deletePendingSpecHandoffStart(sessionId);
    for (const stored of this.pendingUserActionStore.getPermissionsForSession(
      sessionId
    )) {
      if (stored.specHandoffId === pending.specHandoffId) {
        this.pendingUserActionStore.takeForToolUse(
          stored.toolUseId,
          stored.workerSessionId
        );
      }
    }
    logWarn('[Daemon] Spec handoff session not started', {
      sessionId,
      cause: error,
    });
    this.emit(DroidEvent.SpecHandoffSessionFailed, {
      sessionId: pending.surfaceSessionId,
      permissionId: pending.permissionId,
      error,
    });
  }

  /**
   * Opens the session the agent created for a spec this client approved and
   * sends its opening prompt. Runs here rather than in a view so it completes
   * even if the approving view unmounts. When the agent kept another client's
   * approval instead, that client starts the session and this one only
   * follows it there.
   */
  private async startSpecHandoffSession({
    sessionId,
    newSessionId,
    initialPrompt,
    specHandoffId,
  }: {
    sessionId: string;
    newSessionId: string;
    initialPrompt: string;
    specHandoffId: string | undefined;
  }): Promise<void> {
    const pending =
      this.sessionStateManager.getPendingSpecHandoffStart(sessionId);
    if (!pending) {
      logInfo('[Daemon] Spec handoff session created without a pending start', {
        sessionId,
        newSessionId,
      });
      return;
    }
    this.sessionStateManager.deletePendingSpecHandoffStart(sessionId);
    const { surfaceSessionId, permissionId } = pending;
    if (pending.specHandoffId !== specHandoffId) {
      this.emit(DroidEvent.SpecHandoffSessionStarted, {
        sessionId: surfaceSessionId,
        newSessionId,
        permissionId,
      });
      return;
    }
    try {
      await this.loadSession({
        sessionId: newSessionId,
        mcpOAuthCallbackUri:
          this.sessionStateManager.getSessionLoadOptions(sessionId)
            ?.mcpOAuthCallbackUri,
        sessionOriginHint: undefined,
        sessionSource: undefined,
      });
      await this.addUserMessage(newSessionId, {
        text: initialPrompt,
        ...(pending.userMessageSource !== undefined && {
          userMessageSource: pending.userMessageSource,
        }),
      });
      this.emit(DroidEvent.SpecHandoffSessionStarted, {
        sessionId: surfaceSessionId,
        newSessionId,
        permissionId,
      });
    } catch (error) {
      logWarn('[Daemon] Failed to start spec handoff session', {
        sessionId,
        newSessionId,
        cause: error,
      });
      this.emit(DroidEvent.SpecHandoffSessionFailed, {
        sessionId: surfaceSessionId,
        permissionId,
        error,
      });
    }
  }

  async respondToAskUser({
    requestId,
    sessionId,
    result,
  }: RespondToAskUserParams): Promise<void> {
    // Throws for an unknown request or an answer that does not fit its
    // questions, so nothing reaches the daemon or the offline buffer for a
    // bad result. The worker itself accepts any answer index.
    const pending = this.askUserHandler.assertValidAskUserResult(
      requestId,
      result
    );

    // While inactive, buffer the answer and close the local prompt.
    if (this.sessionStateManager.isSessionInactive(sessionId)) {
      this.pendingUserActionStore.saveAskUser({
        kind: 'askUser',
        sessionId,
        requestId,
        toolCallId: pending.toolCallId,
        result,
        requestAttribution: this.daemonClient.currentRequestAttribution(),
        storedAt: Date.now(),
      });

      this.askUserHandler.resolveAskUser(requestId, result);
      this.triggerSelfResume(sessionId);
      return;
    }

    // This answer replaces one buffered for the same question set.
    this.pendingUserActionStore.takeForToolCall(sessionId, pending.toolCallId);
    await this.daemonClient.sendAskUserResponse(requestId, {
      sessionId,
      ...result,
    });
    this.recordPromptEnded(
      [pending.sessionId],
      pending.sessionId,
      [pending.toolCallId],
      requestId
    );
    this.askUserHandler.resolveAskUser(requestId, result);
    if (pending.blocking === false) {
      this.recordQueuedAnswer(sessionId, pending.toolCallId);
    }
  }

  /**
   * Answer a picker. Unlike ask-user there is no offline buffer: a picker's
   * rows are a point-in-time snapshot, so an answer for an inactive session
   * is not worth replaying later.
   */
  async respondToPickOptions({
    requestId,
    sessionId,
    result,
  }: RespondToPickOptionsParams): Promise<void> {
    // Throws for an unknown request or a selection that does not fit the
    // offered rows, so nothing reaches the daemon for a bad result.
    const pending = this.pickOptionsHandler.assertValidPickOptionsResult(
      requestId,
      result
    );
    this.daemonClient.sendPickOptionsResponse(requestId, {
      sessionId,
      ...result,
    });
    this.recordPromptEnded(
      [pending.sessionId],
      pending.sessionId,
      [pending.toolCallId],
      requestId
    );
    this.pickOptionsHandler.resolvePickOptions(requestId, result);
  }

  getPendingPermissions(): PendingPermission[] {
    return this.permissionHandler.getPendingPermissions();
  }

  /**
   * Pending permissions a given session should render, including relayed
   * subagent permissions whose `associatedSessionIds` include this session
   * (e.g. a child's Execute prompt surfaced on its parent). Use this rather
   * than filtering `getPendingPermissions()` by `sessionId`, which misses
   * relayed prompts and hides them when returning to the parent session.
   */
  getPendingPermissionsForSession(sessionId: string): PendingPermission[] {
    return this.permissionHandler.getPendingPermissionsForSession(sessionId);
  }

  /**
   * Subscribe to permission requests for a specific session, including relayed
   * subagent permissions whose `associatedSessionIds` include this session
   * (e.g. a child Task's Execute prompt surfaced on its parent). Returns an
   * unsubscribe function.
   */
  subscribeToPermissionRequests(
    sessionId: string,
    handler: (permission: PendingPermission) => void | Promise<void>
  ): () => void {
    const handlers =
      this.sessionPermissionSubscribers.get(sessionId) ?? new Set();
    handlers.add(handler);
    this.sessionPermissionSubscribers.set(sessionId, handlers);

    return () => {
      const existing = this.sessionPermissionSubscribers.get(sessionId);
      if (!existing) return;
      existing.delete(handler);
      if (existing.size === 0) {
        this.sessionPermissionSubscribers.delete(sessionId);
      }
    };
  }

  /**
   * Surface a permission request owned by another daemon's controller (e.g. a
   * subagent delegated to a remote computer) to this controller's per-session
   * subscribers, so remote children prompt through the same UI pathway as
   * local ones. The caller is responsible for routing the response back to
   * the owning daemon; this controller only fans the request out.
   */
  dispatchExternalPermissionRequest(permission: PendingPermission): void {
    this.dispatchPermissionToSessionSubscribers(permission);
  }

  /**
   * Fan a permission out to the subscribers of every session it is associated
   * with, deduplicating handlers subscribed to more than one of those sessions.
   */
  private dispatchPermissionToSessionSubscribers(
    permission: PendingPermission
  ): void {
    const associatedSessionIds =
      permission.associatedSessionIds.length > 0
        ? permission.associatedSessionIds
        : [permission.sessionId];
    const notified = new Set<(p: PendingPermission) => void | Promise<void>>();
    for (const sessionId of associatedSessionIds) {
      const handlers = this.sessionPermissionSubscribers.get(sessionId);
      if (!handlers) {
        continue;
      }
      for (const handler of handlers) {
        if (notified.has(handler)) {
          continue;
        }
        notified.add(handler);
        void Promise.resolve(handler(permission)).catch((error) => {
          logWarn('[Daemon] Permission subscriber failed', {
            requestId: permission.requestId,
            sessionId: permission.sessionId,
            cause: error,
          });
        });
      }
    }
  }

  getPendingAskUserRequests(): PendingAskUserRequest[] {
    return this.askUserHandler.getPendingAskUserRequests();
  }

  getPendingPickOptionsRequests(): PendingPickOptionsRequest[] {
    return this.pickOptionsHandler.getPendingPickOptionsRequests();
  }

  /** Identifies the current transport connection; null while disconnected. */
  getConnectionId(): string | null {
    return this.daemonClient.getConnectionId();
  }

  getConnectionStatus(): ConnectionStatus {
    const transport = this.daemonClient.isConnected()
      ? TransportState.Connected
      : TransportState.Disconnected;

    const recovery =
      this.isReconnecting || this.reconnectionStrategy.isMaxAttemptsReached()
        ? { isReconnecting: this.isReconnecting }
        : null;

    return {
      transport,
      lastConnectionFailure: this.lastConnectionFailure,
      recovery,
      isAuthenticated: this._isAuthenticated,
    };
  }

  getLinkHealth(): LinkHealth {
    return {
      silentSince: this.daemonClient.getSilentSince?.(),
      lastRttMs: this.daemonClient.getLastRttMs?.(),
      lastInboundAt: this.daemonClient.getLastInboundAt?.(),
      lastClose: this.lastTransportClose,
    };
  }

  /**
   * Whether auto-reconnection is allowed based on the last failure.
   * Returns true when there's no failure, or the failure is retryable.
   */
  private isRetryAllowed(): boolean {
    return this.lastConnectionFailure?.retryable !== false;
  }

  /**
   * Whether this connection can serve RPCs: socket open AND authenticated.
   * The only connectivity predicate on the controller; for transport state
   * alone, read `getConnectionStatus().transport`.
   *
   * This is remembered state, not verified state: it means the handshake
   * completed and no close has been observed since. Idle connections are not
   * probed automatically; call {@link checkLiveness} when you need an active
   * check (for example on resume, focus, or online events).
   */
  isFullyConnected(): boolean {
    return isUsableConnectionStatus(this.getConnectionStatus());
  }

  /**
   * Probes whether this connection can still exchange frames with the daemon.
   * Never rejects:
   * - `'not_connected'`: not connected and authenticated (or intentionally
   *   disconnected while probing); nothing is sent when already disconnected.
   * - `'alive'`: the daemon answered the probe or any inbound frame arrived
   *   within `timeoutMs`.
   * - `'dead'`: no frame arrived within `timeoutMs` (the connection is closed
   *   through the normal close path with {@link ConnectionFailureReason.HeartbeatTimeout}
   *   before this promise resolves), or the transport closed during the probe.
   *
   * Concurrent calls on the same connection share one in-flight probe.
   */
  checkLiveness(options?: {
    timeoutMs?: number;
  }): ReturnType<ConnectionLivenessMonitor['checkLiveness']> {
    return this.livenessMonitor.checkLiveness(options);
  }

  /**
   * Get the machine ID for this daemon client.
   */
  getMachineId(): string {
    return this.config.machineId;
  }

  /**
   * Whether a prompt (or its resolution) involves this controller's machine.
   *
   * A prompt is owned by this machine when its stamped `machineId` (set at
   * intake by the controller that received it) matches, or when any involved
   * session's manager is bound to this machine (a relayed subagent prompt
   * surfaces on the parent's machine via `associatedSessionIds`). Sessions
   * with no registered manager (or no machine binding yet) don't count either
   * way; if the prompt carries no stamp and none of the sessions has a known
   * binding, this returns true so pre-registration edge cases keep the
   * pre-shared-store behavior of emitting.
   *
   * Public so the CLI's TuiDaemonAdapter can dedupe the legacy remote relay
   * against this controller's native shared-store fan-out.
   */
  machineOwnsPrompt(prompt: {
    sessionId: string;
    associatedSessionIds?: readonly string[];
    machineId?: string;
  }): boolean {
    const sessionIds = new Set([
      prompt.sessionId,
      ...(prompt.associatedSessionIds ?? []),
    ]);
    const ownerships = [...sessionIds].map((sessionId) =>
      this.getPromptOwnership({
        sessionId,
        machineId:
          sessionId === prompt.sessionId ? prompt.machineId : undefined,
      })
    );
    return (
      ownerships.includes('owned') ||
      ownerships.every((ownership) => ownership === 'unknown')
    );
  }

  /**
   * Resolve one prompt record or involved session against this controller.
   * Emission treats an all-unknown prompt as visible. Logout clears only an
   * exact owned record.
   */
  private getPromptOwnership(prompt: {
    sessionId: string;
    machineId?: string;
  }): 'owned' | 'foreign' | 'unknown' {
    const machineId =
      prompt.machineId ||
      this.sessionStateManager
        .getSessionManager(prompt.sessionId)
        ?.getMachineId();
    if (!machineId) {
      return 'unknown';
    }
    return machineId === this.config.machineId ? 'owned' : 'foreign';
  }

  /**
   * Get the machine type for this daemon client.
   */
  getMachineType(): MachineType {
    return this.config.machineType;
  }

  /**
   * Refresh connection lifecycle data that may change while a Computer
   * controller remains registered under the same machine id.
   */
  updateComputerEnsureRunning(
    ensureRunning: () => Promise<{ wasRestarted: boolean }>
  ): void {
    if (this.config.machineType !== MachineType.Computer) {
      return;
    }
    this.config = {
      ...this.config,
      ensureRunning,
    };
  }

  /**
   * Refreshes the plaintext transport selection reason on a reused unpinned
   * Computer controller without reconnecting healthy sockets or downgrading a
   * pinned identity.
   */
  updateComputerPlaintextTransportReason(
    plaintextTransportReason: Extract<
      FactoryDaemonConfig,
      { machineType: MachineType.Computer }
    >['plaintextTransportReason']
  ): void {
    if (
      this.config.machineType !== MachineType.Computer ||
      this.config.trustedIdentity !== null
    ) {
      return;
    }
    this.config = {
      ...this.config,
      plaintextTransportReason,
    };
    this.daemonClient.setPlaintextTransportReason?.(plaintextTransportReason);
  }

  /**
   * Get the machine connection type for this daemon client.
   *
   * @deprecated Retained for telemetry labels only; prefer `getMachineType`.
   */
  getMachineConnectionType(): MachineConnectionType {
    return machineTypeToMachineConnectionType(this.config.machineType);
  }

  /**
   * Get the WebSocket URL this client is configured to connect to.
   */
  getWebSocketUrl(): string {
    return this.config.url;
  }

  /**
   * Get the HTTP base URL derived from the WebSocket URL.
   * Converts ws:// to http:// and wss:// to https://.
   */
  getHttpBaseUrl(): string {
    return this.config.url
      .replace(/^wss:\/\//, 'https://')
      .replace(/^ws:\/\//, 'http://');
  }

  /**
   * Get machine information (CLI installation status, platform, etc.)
   * Returns null if connection status notification has not been received yet
   */
  getMachineInfo(): MachineInfo | null {
    return this.machineInfo;
  }

  // ============ Terminal Serialization Methods ============

  /**
   * Register a terminal's write handler (called on mount).
   * This marks the terminal as mounted and enables direct data routing.
   * Also flushes any buffered data that arrived while unmounted.
   */
  registerTerminalWriteHandler(
    sessionId: string,
    terminalId: string,
    writeHandler: (data: string) => void
  ): void {
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (sessionManager) {
      sessionManager.registerTerminal(terminalId, writeHandler);
    }
  }

  /**
   * Unregister a terminal's write handler (called on unmount).
   * This marks the terminal as unmounted - future data will be buffered.
   */
  unregisterTerminalWriteHandler(sessionId: string, terminalId: string): void {
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (sessionManager) {
      sessionManager.unregisterTerminal(terminalId);
    }
  }

  /**
   * Store terminal state when unmounting.
   * Preserves the serialized terminal content and dimensions.
   */
  storeTerminalState(
    sessionId: string,
    terminalId: string,
    state: {
      serialized: string;
      cols: number;
      rows: number;
      cursorHidden?: boolean;
    }
  ): void {
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (sessionManager) {
      sessionManager.storeTerminalState(terminalId, {
        ...state,
        timestamp: Date.now(),
      });
    }
  }

  /**
   * Get serialized terminal state for restoration.
   * Returns the serialized content and dimensions from when terminal was unmounted.
   */
  getTerminalSerializedState(
    sessionId: string,
    terminalId: string
  ):
    | {
        serialized: string;
        cols: number;
        rows: number;
        timestamp: number;
        cursorHidden?: boolean;
      }
    | undefined {
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    return sessionManager?.getTerminalSerializedState(terminalId);
  }

  /**
   * Get buffered data that arrived while terminal was unmounted.
   */
  getTerminalBufferedData(
    sessionId: string,
    terminalId: string
  ): string | undefined {
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    return sessionManager?.getTerminalBufferedData(terminalId);
  }

  /**
   * Clear restoration state after terminal is successfully restored.
   * Should be called after serialized state and buffered data are written to xterm.
   */
  clearTerminalRestorationState(sessionId: string, terminalId: string): void {
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (sessionManager) {
      sessionManager.clearTerminalRestorationState(terminalId);
    }
  }

  getSessionStateManager(): MultiSessionStateManager {
    return this.sessionStateManager;
  }

  /**
   * Destroy the client and clean up resources
   */
  destroy(): void {
    if (this.destroyed) return;
    this.destroyed = true;
    this.livenessMonitor.destroy();
    this.disconnect();
    this.removeAllListeners();
    this.messageRouter.removeAllListeners();
    // Detach only this controller's listeners from the shared prompt stores;
    // the stores and their contents belong to MultiSessionStateManager and
    // must survive controller teardown.
    for (const unsubscribe of this.promptStoreUnsubscribes) {
      unsubscribe();
    }
    this.promptStoreUnsubscribes.length = 0;
    for (const entry of this.sessionMessagesLoadInFlight.values()) {
      entry.settle(false);
    }
    this.sessionMessagesLoadInFlight.clear();
    this.sessionPermissionSubscribers.clear();
    this.sessionLoadInFlight.clear();
    for (const sessionId of this.loadPromptEvidence.keys()) {
      this.cancelLoadPromptEvidence(sessionId);
    }
    this.trackedChildSessionIds.clear();
    this.childSessionAttachmentGeneration.clear();
    this.transportInterruptedPromptSessions.clear();
    this.reconnectSnapshotOmittedPromptIds.clear();
  }
}
