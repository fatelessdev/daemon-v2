import { EventEmitter } from 'eventemitter3';
import { v4 as uuidv4 } from 'uuid';

import {
  ConnectionState,
  DaemonAskUserSchema,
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
  type DaemonAuthenticateResult,
  type DaemonAuthenticateMcpServerRequest,
  type DaemonCancelMcpAuthRequest,
  type DaemonClearMcpAuthRequest,
  type DaemonAddMcpServerRequest,
  DaemonListAvailableSessionsRequestParams,
  type DaemonGetDefaultSettingsResult,
  type DaemonGetDefaultSettingsRequestParams,
  type DaemonUpdateSessionSettingsRequestParams,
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
  type DaemonGetMcpConfigResult,
  type DaemonRequestPermission,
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
  type DaemonSfListWorkstreamsRequestParams,
  type DaemonSfListWorkstreamsResult,
  type DaemonSfGetWorkstreamRequestParams,
  type DaemonSfGetWorkstreamResult,
  type DaemonSfCreateWorkstreamRequestParams,
  type DaemonSfCreateWorkstreamResult,
  type DaemonSfUpdateWorkstreamRequestParams,
  type DaemonSfUpdateWorkstreamResult,
  type DaemonSfDeleteWorkstreamRequestParams,
  type DaemonSfDeleteWorkstreamResult,
  type DaemonSfListSignalsRequestParams,
  type DaemonSfListSignalsResult,
  type DaemonSfListChangesRequestParams,
  type DaemonSfListChangesResult,
  type DaemonSfListActivitiesRequestParams,
  type DaemonSfListActivitiesResult,
  type DaemonSfResolveActivityReviewRequestParams,
  type DaemonSfResolveActivityReviewResult,
  type DaemonSfListEventsRequestParams,
  type DaemonSfListEventsResult,
  type DaemonSfMarkEventsReadRequestParams,
  type DaemonSfMarkEventsReadResult,
  type DaemonSfMarkEventsUnreadRequestParams,
  type DaemonSfMarkEventsUnreadResult,
  type DaemonListCronsRequestParams,
  type DaemonListCronsResult,
  type DaemonCreateCronRequestParams,
  type DaemonCreateCronResult,
  type DaemonUpdateCronRequestParams,
  type DaemonUpdateCronResult,
  type DaemonDeleteCronRequestParams,
  type DaemonDeleteCronResult,
  type DaemonRemoveMcpServerRequest,
  type DaemonDesktopResult,
  type DaemonRelayGetStatusResult,
  type DaemonRelayStartResult,
  type DaemonRelayStopResult,
  type DaemonGetContextBreakdownResult,
  type DaemonKillBackgroundProcessResult,
  type DaemonGetProxyTokenResult,
  type DaemonGetWorkspaceFileContentRequestParams,
  type DaemonGetWorkspaceFileContentResult,
  type DaemonListFilesRequestParams,
  type DaemonListFilesResult,
  type DaemonSearchFilesRequestParams,
  type DaemonWriteWorkspaceFileContentRequestParams,
  type DaemonWriteWorkspaceFileContentResult,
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
  SessionLoadState,
  SessionSearchDocKind,
  MachineConnectionType,
  MachineType,
  DaemonDroidMethod,
  DaemonTerminalMethod,
} from '@factory/droid-sdk-core/protocol/daemon';
import { TerminalStatus } from '@factory/droid-sdk-core/protocol/daemon';
import {
  FACTORY_PROTOCOL_VERSION,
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
  type AskUserResult,
  type PickOptionsResult,
  type InitializeSessionResult,
  type LoadSessionResult,
  type AddUserMessageParams as AddUserMessageRequestParams,
  type AddUserMessageResult,
  type ResolveQueuedUserMessageParams,
  type ResolveQueuedUserMessageResult,
  type InterruptSessionResult,
  type WorkerStateInfo,
  type UpdateSessionSettingsResult,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  isMissionV2AgentSession,
  isMissionV2OrchestratorSession,
} from '@factory/droid-sdk-core/protocol/session';
import {
  FactoryDroidMessage,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  ClientType,
  WebSocketCloseCode,
  type BugReportSource,
  JsonRpcErrorCode,
  type JsonRpcMessage,
} from '@factory/droid-sdk-core/protocol/shared';

import { SESSION_REQUEST_TIMEOUT } from '../constants';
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
  Metric,
  Metrics,
  isAuthenticationError,
  MetaError,
  PermissionNotFoundError,
  ClientUiSurface,
  OtelTracing,
  SpanAttribute,
  SpanName,
  machineTypeToMachineConnectionType,
  buildUserMessageContentBlocks,
  getSubagentCallingMetadata,
  summarizeSessionToolUsage,
} from '../deps';
import { ComputerConnectStartType, DaemonAuthenticationMode } from '../enums';
import {
  JsonRpcRequestError as DaemonClientJsonRpcRequestError,
  RequestTimeoutError as DaemonClientRequestTimeoutError,
  OperationCanceledError,
} from '../errors';
import {
  classifyConnectError,
  classifyDaemonAuthenticateError,
  createConnectionFailure,
  failureReasonFromCloseCode,
} from './connection-failure';
import { isUsableConnectionStatus } from './connection-status';
import {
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
  SessionNotFoundError,
  JsonRpcRequestError,
} from './errors';
import { reconcileQueuedMessagesAfterLoad } from './queueLoadReconciliation';
import { SessionStateEvent } from './state/enums';
import { MultiMissionStateManager } from './state/MultiMissionStateManager';
import { MultiSessionStateManager } from './state/MultiSessionStateManager';
import { getQueuedUserMessageKindForQueuePlacement } from './state/queuedUserMessageHelpers';
import { decodeWorkingState } from './state/SessionStateManager';

import type { ComputerConnectSliRunContext, IDaemonClient } from '../types';
import type {
  PendingAskUserRequest,
  PendingPickOptionsRequest,
  PendingPermission,
  PromptResolutionContext,
} from './handlers/types';
import type {
  SharedAskUserRequests,
  SharedPickOptionsRequests,
  SharedPendingUserActions,
  SharedPermissionRequests,
} from './state/MultiSessionStateManager';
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
  TerminalMetadata,
  LinkHealth,
} from './types';
import type {
  ListModelsOptions,
  ModelInfo,
} from '@factory/droid-sdk-core/protocol/models';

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
  DaemonDroidMethod.INITIALIZE_SESSION,
  // Closing: loading a session in order to close it is incoherent.
  DaemonDroidMethod.CLOSE_SESSION,
  // Interrupting: auto-loading a reaped session in order to interrupt it
  // resurrects the worker and replays its before the interrupt lands.
  DaemonDroidMethod.INTERRUPT_SESSION,
  // Session metadata served from disk; no live worker required.
  DaemonDroidMethod.ARCHIVE_SESSION,
  DaemonDroidMethod.UNARCHIVE_SESSION,
  DaemonDroidMethod.RENAME_SESSION,
  // Durable turn evidence is read from the transcript on disk. Loading the
  // session to read it would resurrect the worker the caller is trying to
  // avoid touching, and would make the read report on a live session instead
  // of the finished turn it asked about.
  DaemonDroidMethod.GET_SESSION_TURN_OUTCOME,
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
  // Diff file reads likewise only need the session's cwd, and a reviewer
  // expanding a hunk on a finished session has no worker to wait for.
  DaemonDroidMethod.GET_GIT_DIFF_FILE_CONTENTS,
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
  // A session without a worker has no background processes left to stop, and
  // loading one would start a worker just to report that.
  DaemonDroidMethod.KILL_BACKGROUND_PROCESS,
]);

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

interface RespondToAskUserParams {
  requestId: string;
  sessionId: string;
  result: {
    cancelled?: boolean;
    answers: Array<{ index: number; question: string; answer: string }>;
  };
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

type SessionSettingsUpdateParams = Pick<
  DaemonUpdateSessionSettingsRequestParams,
  | 'modelId'
  | 'reasoningEffort'
  | 'interactionMode'
  | 'autonomyLevel'
  | 'specModeModelId'
  | 'specModeReasoningEffort'
  | 'missionSettings'
  | 'tags'
  | 'enabledToolIds'
  | 'disabledToolIds'
  | 'compactionThresholdCheckEnabled'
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

  // Teardown hooks for this controller's listeners on the shared prompt
  // stores. The stores outlive the controller, so destroy() must detach
  // exactly this controller's listeners (removeAllListeners would detach
  // other controllers' too).
  private readonly promptStoreUnsubscribes: Array<() => void> = [];

  // Prompt-owning sessions interrupted specifically by transport loss. Unlike
  // daemon inactivity, their first reconnect snapshot can transiently omit a
  // still-pending prompt while the worker is being restored.
  private transportInterruptedPromptSessions = new Set<string>();

  // A reconnect may preserve an omitted prompt for one snapshot. If the user
  // answers during that grace window, the session remains in the inactive
  // response path so the answer is buffered and replayed against the worker's
  // restored request id instead of being sent to a stale pre-disconnect id.
  private reconnectPromptSnapshotGraceConsumedSessions = new Set<string>();

  // Whether a session's worker is paused (buffer responses), whether a session
  // is draining a concurrent prompt batch (suppress resume-driven auto-clear),
  // and the spawn options replayed on self-resume all describe the *session*,
  // not this connection, so they live on the shared app-lifetime
  // MultiSessionStateManager and survive controller teardown/recreation.

  // Sessions with a self-resume loadSession already in flight. Stays on this
  // controller: it dedupes an in-flight RPC/retry loop on this connection's
  // daemonClient, not session state.
  private selfResumeInFlight = new Set<string>();

  // addUserMessage responses can resolve after their CREATE_MESSAGE notification.
  // Track that ordering so an already-confirmed turn is not added to the
  // visible queue after its real user message has been rendered.
  private inFlightAddUserMessageRequests = new Set<string>();

  private confirmedInFlightAddUserMessageRequests = new Set<string>();

  private pendingChildSessionHydrations = new Set<string>();

  private trackedChildSessionIds = new Set<string>();

  private childSessionAttachmentGeneration = new Map<string, number>();

  private connectionGeneration = 0;

  private lastConnectionId: string | null = null;

  private lastTransportClose: LinkHealth['lastClose'];

  /**
   * In-flight loadSession promises keyed by sessionId. ensureSessionLoaded
   * awaits the tracked promise so concurrent guarded RPCs are gated on a
   * single load instead of racing against a session in `Loading` state.
   */
  private sessionLoadInFlight = new Map<string, Promise<unknown>>();

  private sessionStateManager: MultiSessionStateManager;

  private missionStateManager: MultiMissionStateManager | null;

  private reconnectionStrategy: ReconnectionStrategy;

  private config: FactoryDaemonConfig;

  private connectAttemptContext: ComputerConnectSliRunContext | null = null;

  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  private delegatedReconnectAbort: AbortController | null = null;

  private isReconnecting = false;

  private hasEverConnected = false;

  /** Tracks whether doEstablishConnection is actively polling (used for diagnostics) */
  private isPolling = false;

  private pendingConnection: Promise<boolean> | null = null;

  private _isAuthenticated = false;

  private lastConnectionFailure: ConnectionFailureError | null = null;

  private manuallyDisconnected = false;

  private destroyed = false;

  private authenticationPromise: Promise<DaemonAuthenticateResult> | null =
    null;

  private machineInfo: MachineInfo | null = null;

  constructor(params: {
    sessionStateManager: MultiSessionStateManager;
    config: FactoryDaemonConfig;
    daemonClient?: IDaemonClient;
    missionStateManager?: MultiMissionStateManager;
  }) {
    super();

    const { sessionStateManager, config, daemonClient, missionStateManager } =
      params;

    // Initialize config with defaults
    this.config = config;

    // Use the provided client or preserve the default WebSocket behavior for
    // direct controller consumers.
    this.daemonClient =
      daemonClient ?? createWebSocketDaemonClientFromConfig(config);

    this.messageRouter = new MessageRouter({
      emitReceiveSpans: config.clientType !== 'cli',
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
  private getClientType(): 'desktop' | 'web' | 'cli' | 'sdk' {
    return this.config.clientType ?? 'web';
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
    switch (this.getClientType()) {
      case 'desktop':
        return ClientType.WebDesktop;
      case 'cli':
        return ClientType.CLI;
      case 'sdk':
        return ClientType.SDK;
      case 'web':
        return ClientType.WebApp;
    }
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

    // Start new connection attempt
    this.pendingConnection = this.doEstablishConnection(options);

    try {
      return await this.pendingConnection;
    } finally {
      this.pendingConnection = null;
    }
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
          if (error instanceof ConnectionFailureError) {
            this.lastConnectionFailure = error;
            if (
              !error.retryable ||
              stopOnRetryableErrors?.includes(error.reason)
            ) {
              break;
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
        }

        // Wait before next attempt (skip once the budget is exhausted). Bail
        // early if the caller aborts mid-sleep.
        if (attempt < effectiveMax) {
          await new Promise<void>((resolve, reject) => {
            const handle = setTimeout(() => {
              signal?.removeEventListener('abort', onAbort);
              resolve();
            }, DaemonSessionController.CONNECTION_POLL_INTERVAL_MS);
            const onAbort = () => {
              clearTimeout(handle);
              reject(new MetaError('pollUntilConnected aborted'));
            };
            if (signal?.aborted) {
              clearTimeout(handle);
              reject(new MetaError('pollUntilConnected aborted'));
              return;
            }
            signal?.addEventListener('abort', onAbort, { once: true });
          });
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
  private async establishUsableConnection(signal?: AbortSignal): Promise<void> {
    this.assertConnectionAttemptActive(signal);
    if (this.isFullyConnected()) {
      return;
    }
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
        await this.autoAuthenticate();
        this.assertConnectionAttemptActive(signal);
      });
      return;
    }
    await this.connectAndAuthenticate(signal);
  }

  /**
   * Single path for establishing a WebSocket connection and authenticating.
   * Wraps connect errors as ConnectionFailureError(DaemonUnreachable) and delegates
   * authentication to autoAuthenticate which throws ConnectionFailureError directly.
   * Used by both initial connection and reconnection paths.
   */
  private async connectAndAuthenticate(signal?: AbortSignal): Promise<void> {
    this.assertConnectionAttemptActive(signal);
    // For managed computers, ensure the sandbox is running before connecting.
    // Kept outside the request hold below, so requests made while the sandbox
    // starts fail fast as not connected instead of waiting on a cold start.
    if (
      this.config.machineType === MachineType.Computer &&
      this.config.isManaged
    ) {
      const { ensureRunning } = this.config;
      try {
        const { wasRestarted } = await OtelTracing.trace(
          SpanName.COMPUTER_ENSURE_RUNNING,
          async (span) => {
            const result = await ensureRunning();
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
              [SpanAttribute.FACTORY_MACHINE_PROVIDER]:
                this.config.providerType,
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
      // Unmanaged (BYOM) computers are never woken by Factory, so every connect
      // attaches to the machine as-is; label it warm so its terminal outcome
      // still carries a startType (mirrors the backend internal connect path).
      this.connectAttemptContext?.setStartType(ComputerConnectStartType.Warm);
    }

    // A canceled warmup may still resolve. Never dial a removed controller.
    this.assertConnectionAttemptActive(signal);

    // The transport reports connected once its socket opens, before the relay
    // handshake (inside connect()) and daemon authentication finish. Hold
    // requests across both so none reaches a relay that drops it or a daemon
    // that refuses it. Each held request waits at most its own timeout.
    await this.daemonClient.holdRequestsDuringSetup(async () => {
      // connect() handles WebSocket open + relay auth (via transport config).
      try {
        await this.daemonClient.connect(this.config.url);
        this.assertConnectionAttemptActive(signal);
        this.lastConnectionId = this.daemonClient.getConnectionId();
      } catch (error) {
        throw classifyConnectError(error);
      }

      logInfo('[Daemon] Initial connection established', {
        machineId: this.config.machineId,
        connectionId: this.lastConnectionId ?? undefined,
      });

      await this.autoAuthenticate();
      this.assertConnectionAttemptActive(signal);
    });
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
        });
        break;
      }

      case SessionNotificationType.PERMISSION_RESOLVED: {
        // Emit working state change event
        // State update happens in SessionStateManager
        this.emit(DroidEvent.DroidWorkingStateChanged, {
          sessionId,
          newState: DroidWorkingState.StreamingAssistantMessage,
        });
        break;
      }

      case SessionNotificationType.SETTINGS_UPDATED: {
        const { type: _, ...settingsNotification } = notification;
        this.emit(DroidEvent.SessionSettingsUpdated, {
          sessionId,
          settings: {
            modelId: settingsNotification.settings.modelId,
            reasoningEffort: settingsNotification.settings.reasoningEffort,
            routedModelId: settingsNotification.settings.routedModelId,
            routedReasoningEffort:
              settingsNotification.settings.routedReasoningEffort,
            interactionMode: settingsNotification.settings.interactionMode,
            autonomyLevel: settingsNotification.settings.autonomyLevel,
            specModeModelId: settingsNotification.settings.specModeModelId,
            specModeReasoningEffort:
              settingsNotification.settings.specModeReasoningEffort,
            missionSettings: settingsNotification.settings.missionSettings,
            tags: settingsNotification.settings.tags,
            artifacts: settingsNotification.settings.artifacts,
            migrationActive: settingsNotification.settings.migrationActive,
            migrationDirectory:
              settingsNotification.settings.migrationDirectory,
            hasPendingStandardRestore:
              settingsNotification.settings.hasPendingStandardRestore,
            compactionThresholdCheckEnabled:
              settingsNotification.settings.compactionThresholdCheckEnabled,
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
        const workerSessionManager = this.sessionStateManager.getSessionManager(
          notification.workerSessionId
        );
        if (
          workerSessionManager &&
          workerSessionManager.getDroidWorkingState() !== DroidWorkingState.Idle
        ) {
          workerSessionManager.stopStreaming();
        }
        this.emit(DroidEvent.DroidWorkingStateChanged, {
          sessionId: notification.workerSessionId,
          newState: DroidWorkingState.Idle,
        });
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
              .setLastCallTokenUsage(notification.lastCallTokenUsage ?? null);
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
          .setAgentTurnCompletionReason(notification.reason);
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
          text: notification.text,
          requestId: notification.requestId,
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

      case SessionNotificationType.BACKGROUND_PROCESSES_CHANGED:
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
      if (
        this.permissionHandler.associateSessions(
          pending.requestId,
          associatedSessionIds
        )
      ) {
        this.markConcurrentPermissionSurfaces(associatedSessionIds);
      }
    }
  }

  private clearPendingUserActionsForSession(
    sessionId: string,
    options?: { preserveRelayedPermissions?: boolean }
  ): void {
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
      preserveRelayed: options?.preserveRelayedPermissions,
    });
    this.askUserHandler.clearSessionAskUserRequests(sessionId);
    this.pickOptionsHandler.clearSessionPickOptionsRequests(sessionId);
    this.sessionStateManager.clearConcurrentPrompts(sessionId);
  }

  private getPendingPermissionCountForSession(sessionId: string): number {
    return this.permissionHandler
      .getPendingPermissions()
      .filter((permission) =>
        permission.associatedSessionIds.includes(sessionId)
      ).length;
  }

  private hasPendingUserActionForSession(sessionId: string): boolean {
    return (
      this.getPendingPermissionCountForSession(sessionId) > 0 ||
      this.askUserHandler.getPendingAskUserRequestsForSession(sessionId)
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
   * Rewrite ONLY the inactivity-companion Idle: a paused worker reports Idle
   * while its session still owes a prompt owned by this controller, and that
   * bare Idle must not terminalize the composite state. A non-Idle
   * notification is a genuine wake (a respawned worker or another attached
   * client) and must pass through untouched — rewriting it would plant a
   * Waiting state whose revision bump then defeats the load hydration guards
   * while reconciliation clears the prompt, stranding the session in
   * WaitingForToolConfirmation with zero answerable prompts.
   */
  private getEffectiveStateNotification(
    notification: DaemonSessionNotificationParams['notification'],
    sessionId: string
  ): DaemonSessionNotificationParams['notification'] {
    if (
      notification.type ===
        SessionNotificationType.DROID_WORKING_STATE_CHANGED &&
      notification.newState === DroidWorkingState.Idle &&
      this.sessionStateManager.isSessionInactive(sessionId) &&
      this.hasPendingUserActionForSession(sessionId)
    ) {
      return {
        ...notification,
        newState: DroidWorkingState.WaitingForToolConfirmation,
      };
    }
    return notification;
  }

  private markConcurrentPermissionSurfaces(sessionIds: Iterable<string>): void {
    const pendingPermissions = this.permissionHandler.getPendingPermissions();
    for (const sessionId of sessionIds) {
      const pendingForSession = pendingPermissions.filter((permission) =>
        permission.associatedSessionIds.includes(sessionId)
      );
      if (pendingForSession.length <= 1) {
        continue;
      }
      for (const permission of pendingForSession) {
        for (const associatedSessionId of permission.associatedSessionIds) {
          this.sessionStateManager.markConcurrentPrompts(associatedSessionId);
        }
      }
    }
  }

  private clearDrainedConcurrentPromptMarkers(
    sessionIds: Iterable<string>
  ): void {
    for (const sessionId of sessionIds) {
      if (
        this.sessionStateManager.hasConcurrentPrompts(sessionId) &&
        !this.hasPendingUserActionForSession(sessionId)
      ) {
        this.sessionStateManager.clearConcurrentPrompts(sessionId);
      }
    }
  }

  /**
   * Clear a stale, abandoned prompt when the droid resumes (its working state
   * leaves WaitingForToolConfirmation) without the prompt being resolved.
   *
   * A session can have MULTIPLE concurrent prompts outstanding — e.g. two
   * parallel foreground subagents that each relay an Execute permission to the
   * parent session. There a resume means ONE prompt was answered while the
   * rest are still genuinely pending, so blanket-clearing by session would
   * strand the siblings (and a later response to them would fail with "No
   * pending permission found"). We therefore only auto-clear when a single
   * prompt of a kind is outstanding and the session is not mid-way through
   * draining a concurrent batch.
   *
   * An inactive session has NOT resumed — it paused (inactivity timeout /
   * process exit). SESSION_INACTIVITY deliberately preserves outstanding
   * prompts "for later replay", so a raw Idle worker-state notification that
   * accompanies the pause must not be mistaken for a resume and clear them.
   * The controller keeps the effective session state waiting until the next
   * successful loadSession reconciles prompts from the daemon.
   */
  private clearStalePromptsOnResume(sessionId: string): void {
    if (this.sessionStateManager.isSessionInactive(sessionId)) {
      return;
    }

    const pendingPermissionCount =
      this.getPendingPermissionCountForSession(sessionId);
    const pendingAskUserCount =
      this.askUserHandler.getPendingAskUserRequestsForSession(sessionId).length;

    if (pendingPermissionCount === 0 && pendingAskUserCount === 0) {
      this.sessionStateManager.clearConcurrentPrompts(sessionId);
      return;
    }

    // More than one prompt of either kind means a concurrent batch is in
    // flight; remember it so the eventual single-prompt tail isn't cleared.
    if (pendingPermissionCount > 1 || pendingAskUserCount > 1) {
      this.sessionStateManager.markConcurrentPrompts(sessionId);
      return;
    }

    // A single remaining prompt that is the tail of a concurrent batch is a
    // legitimately pending sibling, not an abandoned prompt — keep it.
    if (this.sessionStateManager.hasConcurrentPrompts(sessionId)) {
      return;
    }

    this.clearPendingUserActionsForSession(sessionId, {
      preserveRelayedPermissions: true,
    });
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
        // (kept until this point so reloads could re-apply it). Prefer the
        // permission's own tool-use ids; fall back to the notification's.
        const resolvedToolUseIds = permission
          ? permission.toolUses.map((toolUse) => toolUse.toolUse.id)
          : (resolvedNotification.toolUseIds ?? []);
        for (const resolvedToolUseId of resolvedToolUseIds) {
          this.pendingUserActionStore.takeForToolUse(resolvedToolUseId);
        }

        // The other associated sessions (e.g. a relayed subagent's parent) keep
        // their real working state, driven by their own notifications; we only
        // need them here to drain concurrent-prompt markers.
        const associatedWaitingSessionIds =
          permission?.associatedSessionIds.filter((id) => id !== sessionId) ??
          [];

        if (permission) {
          // Clear the permission from our handler
          this.permissionHandler.resolvePermission(
            resolvedNotification.requestId,
            resolvedNotification.selectedOption
          );
        }

        // Once a session's concurrent prompt batch fully drains, forget the
        // suppression marker so a future lone abandoned prompt clears normally.
        this.clearDrainedConcurrentPromptMarkers([
          sessionId,
          ...associatedWaitingSessionIds,
        ]);
        // Note: State update happens in SessionStateManager.handleNotification
        break;
      }

      case DaemonSpecificNotificationType.SESSION_INACTIVITY:
      case DaemonSpecificNotificationType.SESSION_PROCESS_EXITED: {
        // Keep prompts visible; responses are buffered until reload succeeds.
        this.sessionStateManager.markSessionInactive(sessionId);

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
        this.transportInterruptedPromptSessions.delete(sessionId);
        this.reconnectPromptSnapshotGraceConsumedSessions.delete(sessionId);
        this.trackedChildSessionIds.delete(sessionId);
        this.childSessionAttachmentGeneration.delete(sessionId);
        this.clearPendingUserActionsForSession(sessionId);
        // Drop any buffered relayed-answer entries for this session. Once it is
        // closed a buffered answer whose PERMISSION_RESOLVED never arrived would
        // otherwise leak for the controller's lifetime.
        this.pendingUserActionStore.clearSession(sessionId);
        // removeSession drops the inactive flag, concurrent-prompt marker,
        // stashed load options and pending spec handoff start for this
        // session along with its manager state, so report the handoff first.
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
        // A resumed worker executes its pending tool before reissuing the
        // restored prompt. That transition is not an answered/abandoned prompt.
        if (
          notification.newState === DroidWorkingState.ExecutingTool &&
          (this.askUserHandler
            .getPendingAskUserRequestsForSession(sessionId)
            .some((request) => request.isRestored) ||
            this.permissionHandler
              .getPendingPermissionsForSession(sessionId)
              .some((request) => request.isRestored))
        ) {
          break;
        }
        // The companion Idle of an inactive session never reaches here as
        // Idle — getEffectiveStateNotification already rewrote it to Waiting
        // in the state layer — and clearStalePromptsOnResume early-returns
        // for inactive sessions, so no inactive-prompt special case is
        // needed at this layer.
        if (
          notification.newState !== DroidWorkingState.WaitingForToolConfirmation
        ) {
          if (this.transportInterruptedPromptSessions.has(sessionId)) {
            this.sessionStateManager.markSessionActive(sessionId);
            this.transportInterruptedPromptSessions.delete(sessionId);
            this.reconnectPromptSnapshotGraceConsumedSessions.delete(sessionId);
          }
          this.clearStalePromptsOnResume(sessionId);
        }
        break;
      }

      case SessionNotificationType.AGENT_TURN_COMPLETED:
        this.sessionStateManager
          .getSessionManager(sessionId)
          ?.getStore()
          .setAgentTurnCompletionReason(notification.reason);
        // When a subagent wraps up a turn, refresh its invocation summary in
        // the SSM so the parent's Task renderer reflects the latest tool-use
        // count/duration without waiting for a reload.
        this.updateSubagentInvocationSummaryFromState(
          sessionId,
          notification.reason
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
      case SessionNotificationType.HOOK_EXECUTION_STARTED:
      case SessionNotificationType.HOOK_EXECUTION_COMPLETED:
      case SessionNotificationType.CREATE_MESSAGE:
      case SessionNotificationType.TOOL_RESULT:
      case SessionNotificationType.TOOL_PROGRESS_UPDATE:
      case SessionNotificationType.TOOL_CALL:
      case SessionNotificationType.TOOL_EXECUTION_PHASE_CHANGED:
      case SessionNotificationType.QUEUED_MESSAGES_DISCARDED:
      case SessionNotificationType.LOOP_STATE_CHANGED:
      case SessionNotificationType.TOOL_EXECUTION_HEARTBEAT:
      case SessionNotificationType.LLM_RETRY:
      case SessionNotificationType.SPEC_HANDOFF_SESSION_CREATED:
      case SessionNotificationType.BACKGROUND_PROCESSES_CHANGED:
        // No side effects for these notification types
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
    completionReason: AgentTurnCompletionReason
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
    const messages = manager.getMessages();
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

  /** Replay a buffered permission response matched by toolUseId. */
  private async tryReplayBufferedPermission(
    sessionId: string,
    requestId: string
  ): Promise<void> {
    const pending = this.permissionHandler.getPendingPermission(requestId);
    if (!pending) return;
    const toolUseId = pending.toolUses[0]?.toolUse.id;
    if (!toolUseId) return;

    // Peek (don't consume): the buffered answer must survive until the daemon
    // confirms resolution (PERMISSION_RESOLVED), so a later reload of any
    // associated session can re-apply it instead of re-surfacing the prompt.
    const stored = this.pendingUserActionStore.getForToolUse(toolUseId);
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
      this.pendingUserActionStore.takeForToolUse(toolUseId);
      return;
    }

    try {
      await this.daemonClient.sendPermissionResponse(requestId, {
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
      });
      this.permissionHandler.resolvePermission(
        requestId,
        stored.selectedOption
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
   * the reloaded prompt. Returns true when a buffered answer was applied (so the
   * caller must not re-add the prompt); false when there is nothing to replay or
   * the buffered option is stale (so the caller should surface it normally).
   *
   * The buffer is keyed globally by tool-use id and is NOT consumed here — it
   * persists until the daemon confirms resolution (PERMISSION_RESOLVED) so every
   * reload (self-resume plus a manual open) keeps suppressing the already-
   * answered prompt instead of re-rendering it.
   */
  private async replayBufferedPermissionOnLoad({
    sessionId,
    requestId,
    toolUseId,
    options,
  }: {
    sessionId: string;
    requestId: string;
    toolUseId: string;
    options: ReadonlyArray<{ value: ToolConfirmationOutcome }>;
  }): Promise<boolean> {
    const stored = this.pendingUserActionStore.getForToolUse(toolUseId);
    if (!stored) {
      return false;
    }

    const validOption = options.some(
      (opt) => opt.value === stored.selectedOption
    );
    if (!validOption) {
      // The option set changed since the answer was recorded; drop the stale
      // record and surface the prompt so the user can re-answer.
      this.pendingUserActionStore.takeForToolUse(toolUseId);
      logWarn(
        '[Daemon] Discarding buffered permission on load: selectedOption no longer valid',
        {
          sessionId,
          requestId,
          toolUseId,
          selectedOptionLabel: stored.selectedOption,
        }
      );
      return false;
    }

    try {
      await this.daemonClient.sendPermissionResponse(requestId, {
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
      });
      logInfo('[Daemon] Replayed buffered permission response on load', {
        sessionId,
        requestId,
        toolUseId,
        selectedOptionLabel: stored.selectedOption,
      });
      return true;
    } catch (error) {
      // Leave the record in place for a later retry and surface the prompt so
      // the session is never silently stranded.
      logException(
        error,
        '[Daemon] Failed to replay buffered permission on load',
        { sessionId, requestId, toolUseId }
      );
      return false;
    }
  }

  /** Replay a buffered AskUser response matched by toolCallId. */
  private async tryReplayBufferedAskUser(
    sessionId: string,
    requestId: string
  ): Promise<void> {
    const pending = this.askUserHandler.getPendingAskUserRequest(requestId);
    if (!pending) return;

    const stored = this.pendingUserActionStore.takeForToolCall(
      sessionId,
      pending.toolCallId
    );
    if (!stored) return;

    if (stored.result.cancelled !== true) {
      const validIndices = new Set(pending.questions.map((q) => q.index));
      const allValid = stored.result.answers.every((a) =>
        validIndices.has(a.index)
      );
      if (!allValid) {
        logWarn(
          '[Daemon] Discarding buffered ask-user answer: question set changed',
          { sessionId, toolCallId: pending.toolCallId }
        );
        return;
      }
    }

    try {
      await this.daemonClient.sendAskUserResponse(requestId, {
        sessionId,
        ...stored.result,
      });
      this.askUserHandler.resolveAskUser(requestId, stored.result);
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

  /** Replay buffered permission responses returned by loadSession. */
  private async replayBufferedPermissionResponses(
    sessionId: string,
    pendingPermissions: ReadonlyArray<{ requestId: string }>
  ): Promise<void> {
    if (
      this.pendingUserActionStore.getPermissionsForSession(sessionId).length ===
      0
    ) {
      return;
    }
    await Promise.allSettled(
      pendingPermissions.map((p) =>
        this.tryReplayBufferedPermission(sessionId, p.requestId)
      )
    );
  }

  /** Replay buffered AskUser responses returned by loadSession. */
  private async replayBufferedAskUserResponses(
    sessionId: string,
    pendingAskUserRequests: ReadonlyArray<{ requestId: string }>
  ): Promise<void> {
    if (
      this.pendingUserActionStore.getAskUsersForSession(sessionId).length === 0
    ) {
      return;
    }
    await Promise.allSettled(
      pendingAskUserRequests.map((r) =>
        this.tryReplayBufferedAskUser(sessionId, r.requestId)
      )
    );
  }

  private setupEventHandlers(): void {
    // DaemonClient connection events
    this.daemonClient.onConnectionOpen(async () => {
      await this.handleConnectionOpen();
    });

    this.daemonClient.onConnectionClose((code: number, reason: string) => {
      this.handleConnectionClose(code, reason);
    });

    this.daemonClient.onTransportMessage((data) => {
      this.handleTransportMessage(data);
    });

    this.daemonClient.onConnectionError((error: Error) => {
      this.emit('error', error);
    });

    // Message router events - responses are now handled by DaemonClient internally
    // We only need to route notifications
    this.messageRouter.on('response', ({ response, requestId }) => {
      // DaemonClient handles responses internally via its pendingRequests map
      // This is only for logging/debugging
      if (!requestId) {
        this.emit(
          'error',
          new MetaError('Response missing requestId', { cause: response })
        );
      }
    });

    this.messageRouter.on('notification', ({ notification, sessionId }) => {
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

      if (
        notification.type === SessionNotificationType.CREATE_MESSAGE &&
        notification.requestId &&
        this.inFlightAddUserMessageRequests.has(notification.requestId)
      ) {
        this.confirmedInFlightAddUserMessageRequests.add(
          notification.requestId
        );
      }

      // Delegate the effective composite state, not a transient worker state
      // that this controller already knows is superseded by a preserved prompt.
      const isInactiveNotification =
        notification.type ===
          DaemonSpecificNotificationType.SESSION_INACTIVITY ||
        notification.type ===
          DaemonSpecificNotificationType.SESSION_PROCESS_EXITED;
      this.sessionStateManager.handleNotification(
        {
          sessionId,
          notification: this.getEffectiveStateNotification(
            notification,
            sessionId
          ),
        },
        {
          preserveWorkingStateOnInactive:
            isInactiveNotification &&
            this.hasPendingUserActionForSession(sessionId),
        }
      );

      // Handle side effects (permission management, session cleanup)
      this.handleNotificationSideEffects(notification, sessionId);

      // Emit UI events after side effects are complete
      // For optimistic updates, the real message will replace the optimistic one
      // which was already removed synchronously in MessageRouter.handleInboundMessage()
      this.emitDroidEventForNotification(notification, sessionId);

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
        homedir: params.homedir,
        platform: params.platform,
        hostId: params.hostId,
        supportsRequestCwd: params.supportsRequestCwd,
        supportsPullRequestRecords: params.supportsPullRequestRecords,
        supportsRemoteDesktop: params.supportsRemoteDesktop,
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

    this.messageRouter.on('sessionArchiveStateChanged', (params) => {
      if (params.archivedAt === undefined) {
        this.sessionStateManager.clearSessionNotFound(params.sessionId);
      }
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

        const associatedSessionIds = Array.from(
          new Set([
            sessionId,
            ...(request.params.associatedSessionIds ?? []),
            ...this.getAssociatedSessionIdsForPermission(sessionId),
          ])
        );

        const requestWithAssociatedSessions: DaemonRequestPermission = {
          ...request,
          params: {
            ...request.params,
            sessionId,
            associatedSessionIds,
          },
        };

        logInfo('[Daemon] Forwarding permission request to handler', {
          requestId,
          sessionId,
          sessionIds: associatedSessionIds,
        });
        this.permissionHandler.handlePermissionRequest(
          requestWithAssociatedSessions,
          requestId,
          sessionId,
          // Stamp the owning machine: this controller's daemon sent the
          // request, so ownership filtering keeps working even when the
          // session's manager binding is empty or later evicted.
          { machineId: this.config.machineId }
        );
        this.markConcurrentPermissionSurfaces(
          new Set([sessionId, ...associatedSessionIds])
        );

        void this.tryReplayBufferedPermission(sessionId, requestId);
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

        // Treat this as a "waiting for user" state similar to tool confirmation
        const sessionManager =
          this.sessionStateManager.getSessionManager(sessionId);
        sessionManager?.setWaitingForConfirmation();
        this.emit(DroidEvent.DroidWorkingStateChanged, {
          sessionId,
          newState: DroidWorkingState.WaitingForToolConfirmation,
        });

        this.askUserHandler.handleAskUserRequest(
          request,
          requestId,
          sessionId,
          {
            machineId: this.config.machineId,
          }
        );

        void this.tryReplayBufferedAskUser(sessionId, requestId);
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

        // A client with no picker UI (web, desktop) must answer rather than
        // leave the agent's tool call parked forever; the TUI subscribes to
        // this event before any session can issue a picker. It answers with a
        // failure, not a cancel: a cancel reads as the user's Esc and stops
        // the turn, while a failure lets the tool carry on without the picker.
        if (this.listenerCount(DroidEvent.PickOptionsRequested) === 0) {
          logWarn(
            '[Daemon] No picker UI attached; failing pick-options request',
            { sessionId, requestId }
          );
          this.daemonClient.sendPickOptionsFailure(requestId, {
            code: JsonRpcErrorCode.METHOD_NOT_FOUND,
            message: 'No picker UI attached',
          });
          return;
        }

        const sessionManager =
          this.sessionStateManager.getSessionManager(sessionId);
        sessionManager?.setWaitingForConfirmation();
        this.emit(DroidEvent.DroidWorkingStateChanged, {
          sessionId,
          newState: DroidWorkingState.WaitingForToolConfirmation,
        });

        this.pickOptionsHandler.handlePickOptionsRequest(
          request,
          requestId,
          sessionId,
          { machineId: this.config.machineId }
        );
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

  private handleTransportMessage(data: JsonRpcMessage): void {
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
    this.hasEverConnected = true;
    this.isReconnecting = false;
    this.manuallyDisconnected = false;
    this.reconnectionStrategy.reset();
  }

  /**
   * Authenticate with the daemon after connection is established.
   * Emits Connected + statusChanged on success.
   * On failure, stores the failure in lastConnectionFailure, emits statusChanged,
   * disconnects, and re-throws so callers can react.
   */
  private async autoAuthenticate(): Promise<void> {
    if (this.config.authenticationMode === DaemonAuthenticationMode.Trusted) {
      this._isAuthenticated = true;
      this.lastConnectionFailure = null;
      logInfo('[Daemon] Trusted daemon IPC connection using inherited auth', {
        machineId: this.config.machineId,
      });
      this.emit(ConnectionState.Connected);
      this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());
      this.reattachLoadedChildSessions();
      return;
    }

    const failureBeforeAttempt = this.lastConnectionFailure;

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
      const sharedSessionGrant = actAsGrant
        ? undefined
        : await this.config.getSharedSessionGrant?.();

      await this.authenticateDaemon(credential, {
        actAsGrant,
        sharedSessionGrant,
      });

      this.lastConnectionFailure = null;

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
      this.emit(ConnectionState.Connected);
      this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());
      this.reattachLoadedChildSessions();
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
    this._isAuthenticated = false;
    this.authenticationPromise = null;
    this.connectionGeneration += 1;

    // Keep prompt-owning sessions in the inactive response path while also
    // distinguishing transport loss from daemon-reported session inactivity.
    // The first reconnect snapshot can temporarily omit a still-pending prompt
    // while the worker is being restored.
    for (const permission of this.permissionHandler.getPendingPermissions()) {
      this.sessionStateManager.markSessionInactive(permission.sessionId);
      this.transportInterruptedPromptSessions.add(permission.sessionId);
      this.reconnectPromptSnapshotGraceConsumedSessions.delete(
        permission.sessionId
      );
    }
    for (const request of this.askUserHandler.getPendingAskUserRequests()) {
      this.sessionStateManager.markSessionInactive(request.sessionId);
      this.transportInterruptedPromptSessions.add(request.sessionId);
      this.reconnectPromptSnapshotGraceConsumedSessions.delete(
        request.sessionId
      );
    }
    for (const request of this.pickOptionsHandler.getPendingPickOptionsRequests()) {
      this.sessionStateManager.markSessionInactive(request.sessionId);
      this.transportInterruptedPromptSessions.add(request.sessionId);
      this.reconnectPromptSnapshotGraceConsumedSessions.delete(
        request.sessionId
      );
    }

    // Prefer the peer's own close code over a generic ConnectionLost.
    if (!this.lastConnectionFailure && !this.manuallyDisconnected) {
      this.lastConnectionFailure = createConnectionFailure(
        failureReasonFromCloseCode(code) ??
          ConnectionFailureReason.ConnectionLost
      );
    }

    // Emit disconnected event first so handlers can access pending requests if needed
    this.emit(ConnectionState.Disconnected, code, reason);
    this.emit(ConnectionEvent.StatusChanged, this.getConnectionStatus());

    // DaemonClient handles clearing its own pending requests on close

    // Don't clear permissions on connection close - they should persist across reconnects
    // Permissions are tied to daemon state, not connection state
    // They will timeout naturally or be cleared on manual disconnect

    // Keep queued messages visible across the drop. The next load reconciles
    // the interrupted entries against the daemon's queue.
    this.sessionStateManager.markDaemonQueuesTransportInterruptedForMachine(
      this.config.machineId
    );

    // Auto-reconnect for non-computer connections (local, workspace).
    // Computer connections skip auto-reconnect to avoid waking hibernating
    // machines: an idle pre-connected tab must not resume a paused sandbox and
    // incur compute. Interactive reconnection is instead triggered by
    // handleUserActivity in the active session page, and automation create/run
    // wakes the computer server-side (verifyComputerReady -> ensureRunning and
    // the backend connect path), independent of this client.
    if (
      this.config.machineType !== MachineType.Computer &&
      this.hasEverConnected &&
      !this.isReconnecting &&
      this.isRetryAllowed() &&
      !this.manuallyDisconnected
    ) {
      if (this.reconnectionStrategy.isReconnectDelegated()) {
        void this.runDelegatedReconnect();
      } else if (this.reconnectionStrategy.shouldReconnect()) {
        this.scheduleReconnect();
      }
    }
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
      await this.establishUsableConnection();

      // Reset reconnection state on success
      this.isReconnecting = false;
      this.reconnectionStrategy.reset();
      this.reconnectTimer = null;
    } catch (error) {
      logWarn('[Daemon] Reconnection attempt failed', {
        machineId: this.config.machineId,
        attempt,
        cause: error,
      });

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
        this.emit(
          ConnectionState.Disconnected,
          WebSocketCloseCode.NORMAL_CLOSURE,
          'Max reconnection attempts reached'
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
    this.emit(
      ConnectionState.Disconnected,
      WebSocketCloseCode.NORMAL_CLOSURE,
      'Daemon did not recover after restart'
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

    // Start authentication and store the promise. metadata.tracing
    // carries client app + machine context so daemon spans have it
    // even when the browser's OTLP export fails (ad blockers).
    const connectionId = this.daemonClient.getConnectionId();
    this.authenticationPromise = this.daemonClient.authenticate({
      ...credential,
      ...(options?.actAsGrant && { actAsGrant: options.actAsGrant }),
      ...(options?.sharedSessionGrant && {
        sharedSessionGrant: options.sharedSessionGrant,
      }),
      ...(connectionId && { connectionId }),
      caller: this.getFactoryClientType(),
      metadata: {
        tracing: {
          ...this.daemonClient.getTracingMetadata(),
          app: this.getClientSurface(),
          ...(this.connectAttemptContext && {
            connectAttemptId: this.connectAttemptContext.connectAttemptId,
            connectAttemptTrigger:
              this.connectAttemptContext.connectAttemptTrigger,
          }),
        },
        ...(this.config.sdk && { sdk: this.config.sdk }),
      },
    });

    try {
      const result = await this.authenticationPromise;
      this._isAuthenticated = true;
      logInfo('[Daemon] Daemon connection authenticated', {
        machineId: this.config.machineId,
        userId: result?.userId,
        orgId: result?.orgId,
      });
    } finally {
      // Clear the promise whether success or failure
      this.authenticationPromise = null;
    }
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
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.pendingChildSessionHydrations.clear();
    this.delegatedReconnectAbort?.abort();
    this.delegatedReconnectAbort = null;
    this.isReconnecting = false;
    this._isAuthenticated = false;
    this.authenticationPromise = null;
    // Pending prompts intentionally survive disconnect: the daemon still
    // holds them (like transcripts), and the loadSession reconcile drops any
    // that went stale while we were away.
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
    options?: { timeout?: number }
  ): Promise<InitializeSessionResult> {
    const perAttemptTimeout = options?.timeout ?? SESSION_REQUEST_TIMEOUT;
    const maxAttempts = INITIALIZE_SESSION_MAX_ATTEMPTS;
    let lastError: unknown;

    for (let attempt = 1; attempt <= maxAttempts; attempt++) {
      try {
        return await this.daemonClient.initializeSession(params, {
          timeout: perAttemptTimeout,
        });
      } catch (error) {
        lastError = error;
        const isTimeout = error instanceof DaemonClientRequestTimeoutError;
        const willRetry = isTimeout && attempt < maxAttempts;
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
      }
    }
    // Unreachable: the loop either returns or throws on the final attempt.
    throw lastError instanceof Error
      ? lastError
      : new Error('initializeSession failed without error');
  }

  async initializeSession(
    params: DaemonInitializeSessionControllerParams,
    options?: { timeout?: number }
  ): Promise<InitializeSessionResult> {
    const initPromise = this.performInitializeSession(params, options);
    if (params.sessionId !== undefined) {
      this.sessionLoadInFlight.set(params.sessionId, initPromise);
      this.daemonClient.setPendingSessionReady?.(params.sessionId, initPromise);
      try {
        return await initPromise;
      } finally {
        if (this.sessionLoadInFlight.get(params.sessionId) === initPromise) {
          this.sessionLoadInFlight.delete(params.sessionId);
        }
      }
    }
    return initPromise;
  }

  private async performInitializeSession(
    params: DaemonInitializeSessionRequestParams,
    options?: { timeout?: number }
  ): Promise<InitializeSessionResult> {
    // Note: Machine ID was already set by markSessionLoading
    // No need to set it again here
    let result: InitializeSessionResult;
    try {
      result = await this.initializeSessionWithRetry(params, options);
    } catch (error) {
      logWarn('[Daemon] Session initialization failed', {
        sessionId: params.sessionId,
        cause: error,
      });
      throw error;
    }
    if (result.session.title) {
      this.sessionStateManager
        .getSessionManager(result.sessionId)
        ?.getStore()
        .setTitle(result.session.title);
    }
    this.sessionStateManager.initializeSession(
      result.sessionId,
      result.session.messages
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
    if (callingSessionId) {
      sessionManager?.getStore().setCallingSessionId(callingSessionId);
    }
    if (callingToolUseId) {
      sessionManager?.getStore().setCallingToolUseId(callingToolUseId);
    }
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

    return result;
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
    options: Pick<DaemonLoadSessionControllerParams, 'beforeDispatch'> = {}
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

    const inFlight = this.sessionLoadInFlight.get(sessionId);
    if (inFlight) {
      try {
        await inFlight;
      } catch (error) {
        this.sessionStateManager.markSessionNotLoaded(sessionId);
        throw error;
      }
      return;
    }
    if (loadState === SessionLoadState.Loading) {
      return;
    }

    const stashed =
      this.sessionStateManager.getSessionLoadOptions(sessionId) ?? {};
    try {
      await this.loadSession({
        ...stashed,
        sessionId,
        sessionOriginHint: undefined,
        sessionSource: undefined,
      });
    } catch (error) {
      this.sessionStateManager.markSessionNotLoaded(sessionId);
      throw error;
    }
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

  async loadSession(
    params: DaemonLoadSessionControllerParams
  ): Promise<LoadSessionResult> {
    const connectionGeneration = this.connectionGeneration;
    const loadPromise = this.performLoadSession(params);
    this.sessionLoadInFlight.set(params.sessionId, loadPromise);
    try {
      const result = await loadPromise;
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
      if (
        error instanceof OperationCanceledError &&
        this.sessionLoadInFlight.get(params.sessionId) === loadPromise &&
        this.sessionStateManager.getSessionLoadState(params.sessionId) ===
          SessionLoadState.Loading
      ) {
        this.sessionStateManager.markSessionNotLoaded(params.sessionId);
      }
      throw error;
    } finally {
      // Reference check: a newer concurrent load may have replaced this entry.
      if (this.sessionLoadInFlight.get(params.sessionId) === loadPromise) {
        this.sessionLoadInFlight.delete(params.sessionId);
      }
    }
  }

  private async performLoadSession({
    beforeDispatch,
    ...params
  }: DaemonLoadSessionControllerParams): Promise<LoadSessionResult> {
    if (beforeDispatch?.() === false) {
      throw new OperationCanceledError('loadSession');
    }
    // Register session as loading if it's currently inactive
    this.sessionStateManager.markSessionLoading(
      params.sessionId,
      this.config.machineId
    );
    this.sessionStateManager.discardQueuedWorkingStateNotifications(
      params.sessionId
    );
    const workingStateRevisionBeforeLoad =
      this.sessionStateManager
        .getSessionManager(params.sessionId)
        ?.getWorkingStateRevision() ?? 0;
    const subagentSummaryRevisionBeforeLoad =
      this.sessionStateManager.captureSubagentInvocationSummaryRevision();
    const backgroundProcessesRevisionBeforeLoad =
      this.sessionStateManager
        .getSessionManager(params.sessionId)
        ?.getStore()
        .getBackgroundProcessesRevision() ?? 0;

    const credential = await getDaemonAuthenticationCredential(this.config);
    if (credential === null) {
      throw new MetaError('No credential available for loadSession', {
        sessionId: params.sessionId,
      });
    }

    // Merge any previously stashed spawn options beneath the explicitly
    // supplied params. A normal frontend reload calls loadSession with only
    // sessionId + mcpOAuthCallbackUri, so without this merge that bare reload
    // would both reload with the wrong flags and wipe the options an earlier
    // explicit load stashed for self-resume. Explicit params win.
    const stashedOptions =
      this.sessionStateManager.getSessionLoadOptions(params.sessionId) ?? {};
    const structuredOutputFormat = resolveStructuredOutputFormat(
      stashedOptions,
      params
    );
    const spawnCredential =
      credential.token !== undefined ? credential.token : credential.apiKey;
    const resolvedParams: DaemonLoadSessionRequestParams = {
      ...params,
      structuredOutputFormat,
      // The daemon currently discards this legacy spawn-auth field on load.
      // Connection authentication above preserves the credential kind.
      token: spawnCredential,
      loadAllMessages:
        this.getClientType() === 'cli' ? params.loadAllMessages : true,
      messageLimit: params.messageLimit ?? this.config.defaultMessageLimit,
      disableInactivityTimeout:
        params.disableInactivityTimeout ??
        stashedOptions.disableInactivityTimeout ??
        this.config.disableInactivityTimeout,
      disableBuiltinSkills:
        params.disableBuiltinSkills ?? stashedOptions.disableBuiltinSkills,
      skipPermissionsUnsafe:
        params.skipPermissionsUnsafe ?? stashedOptions.skipPermissionsUnsafe,
      runtimeSettingsPath:
        params.runtimeSettingsPath ?? stashedOptions.runtimeSettingsPath,
      mcpOAuthCallbackUri:
        params.mcpOAuthCallbackUri ?? stashedOptions.mcpOAuthCallbackUri,
      mcpServers: params.mcpServers ?? stashedOptions.mcpServers,
      autoRejectPermissionRequests:
        params.autoRejectPermissionRequests ??
        stashedOptions.autoRejectPermissionRequests,
    };

    // Preserve the resolved spawn options for later self-resume.
    this.sessionStateManager.setSessionLoadOptions(params.sessionId, {
      ...DaemonLoadSessionSpawnOptionsSchema.parse({
        disableInactivityTimeout: resolvedParams.disableInactivityTimeout,
        disableBuiltinSkills: resolvedParams.disableBuiltinSkills,
        skipPermissionsUnsafe: resolvedParams.skipPermissionsUnsafe,
        runtimeSettingsPath: resolvedParams.runtimeSettingsPath,
        structuredOutputFormat,
        taskSubagentProcess: resolvedParams.taskSubagentProcess,
      }),
      mcpOAuthCallbackUri: resolvedParams.mcpOAuthCallbackUri,
      mcpServers: resolvedParams.mcpServers,
      autoRejectPermissionRequests: resolvedParams.autoRejectPermissionRequests,
    });

    let result: LoadSessionResult;
    let reportedWorkingState: DroidWorkingState;
    let didHydrateReportedWorkingState = false;
    let shouldApplyLoadedBackgroundProcesses = false;
    // Queue reconciliation runs after the prompt restoration awaits below, so a
    // close can land in between. Pin the interruption state `result` answers.
    let connectionGenerationAtResult: number;
    let transportInterruptedRequestIdsAtResult: ReadonlySet<string>;
    // Share the in-flight load with in-process transports.
    if (beforeDispatch?.() === false) {
      throw new OperationCanceledError('loadSession');
    }
    const loadPromise = beforeDispatch
      ? this.daemonClient.loadSession(resolvedParams, { beforeDispatch })
      : this.daemonClient.loadSession(resolvedParams);
    this.daemonClient.setPendingSessionReady?.(params.sessionId, loadPromise);
    try {
      result = await loadPromise;
      connectionGenerationAtResult = this.connectionGeneration;
      transportInterruptedRequestIdsAtResult =
        this.sessionStateManager
          .getSessionManager(params.sessionId)
          ?.getTransportInterruptedQueuedRequestIds() ?? new Set();
      reportedWorkingState = decodeWorkingState(
        result.workingState !== undefined &&
          result.workingState !== DroidWorkingState.Idle
          ? result.workingState
          : result.isAgentLoopInProgress
            ? DroidWorkingState.StreamingAssistantMessage
            : DroidWorkingState.Idle,
        result.activity
      );
      const sessionManager = this.sessionStateManager.getSessionManager(
        params.sessionId
      );
      const shouldHydrateReportedWorkingState =
        sessionManager?.getWorkingStateRevision() ===
        workingStateRevisionBeforeLoad;
      // The manager is stable across this synchronous window, so hydration
      // outcome is computable here: loadSession hydrates exactly when the
      // revision guard passes and the reported state differs.
      didHydrateReportedWorkingState =
        shouldHydrateReportedWorkingState &&
        sessionManager?.getDroidWorkingState() !== reportedWorkingState;
      // A process notification that landed during the load is newer than the
      // snapshot the response captured.
      shouldApplyLoadedBackgroundProcesses =
        (sessionManager?.getStore().getBackgroundProcessesRevision() ?? 0) ===
        backgroundProcessesRevisionBeforeLoad;
      // inactiveSessions flag is cleared after replay below (see try/finally).
      this.sessionStateManager.loadSession(
        params.sessionId,
        this.config.machineId,
        result.session.messages,
        {
          cwd: result.cwd ?? null,
          hasOlderMessages: result.hasOlderMessages ?? false,
          restoresTerminals:
            this.config.supportsTerminalRestoreOnLoad !== false,
          ...(shouldHydrateReportedWorkingState
            ? {
                workingState: reportedWorkingState,
              }
            : {}),
        }
      );
      // A not-found load elsewhere unbinds a child from that computer; this
      // load proves this computer hosts it.
      if (
        sessionManager?.getMachineId() === '' &&
        sessionManager.getStore().getCallingSessionId() !== null
      ) {
        this.sessionStateManager.setMachineId(
          params.sessionId,
          this.config.machineId
        );
      }
      // Hydrate persisted subagent tool-use summaries so the Task renderer can
      // show real counts for subagents whose child sessions are no longer live.
      if (result.subagentInvocations && result.subagentInvocations.length > 0) {
        this.sessionStateManager.hydrateSubagentInvocationSummaries(
          result.subagentInvocations,
          subagentSummaryRevisionBeforeLoad,
          params.sessionId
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
      const isSessionNotFound = errorCode === JsonRpcErrorCode.ENTITY_NOT_FOUND;

      if (isSessionNotFound) {
        const notFoundError = new SessionNotFoundError();
        // Marking the session not found removes its pending spec handoff
        // start, so report the handoff first.
        this.failPendingSpecHandoff(params.sessionId, notFoundError);
        if (this.trackedChildSessionIds.has(params.sessionId)) {
          // A parent references this child, which may run on a computer this
          // daemon does not host; its updates then arrive over the client's
          // connection to that computer. Keep its state, working state
          // included, so they still apply instead of queueing behind a
          // removed manager. Unbind it from this machine so clients route its
          // own page by the backend's record of its host. The cost: a tracked
          // child that is truly gone stays not loaded rather than being
          // reported not found. Its host may have become known while this load
          // ran; keep that binding.
          this.sessionStateManager.markSessionNotLoaded(params.sessionId, {
            preserveWorkingState: true,
          });
          if (
            this.sessionStateManager
              .getSessionManager(params.sessionId)
              ?.getMachineId() === this.config.machineId
          ) {
            this.sessionStateManager.setMachineId(params.sessionId, '');
          }
        } else {
          // Mark session as not found in state manager (persists across remounts)
          this.sessionStateManager.markSessionNotFound(params.sessionId);
          this.emit(DroidEvent.SessionNotFound, params.sessionId);
        }
        throw notFoundError;
      }
      throw error;
    }

    // Store settings in the session store
    const sessionManager = this.sessionStateManager.getSessionManager(
      params.sessionId
    );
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
      if (result.settings.tags !== undefined) {
        sessionManager.getStore().setTags(result.settings.tags);
        this.reassociatePermissionsThrough(params.sessionId);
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

    // Store token usage from load response (ensures it's available even without notification)
    if (sessionManager && result.tokenUsage) {
      sessionManager
        .getStore()
        .setTokenUsage(result.tokenUsage, result.inclusiveTokenUsage);
    }

    // Seed the context/compaction meter from the load response so a resumed
    // session shows context usage before its first turn (CLI-1143). Mirrors the
    // cumulative tokenUsage seeding above and avoids relying on a token-usage
    // notification that can race session registration during load.
    if (sessionManager && result.lastCallTokenUsage) {
      sessionManager
        .getStore()
        .setLastCallTokenUsage(result.lastCallTokenUsage);
    }

    this.emit(DroidEvent.SessionSettingsUpdated, {
      sessionId: params.sessionId,
      settings: result.settings,
    });

    // Drain buffered responses before clearing inactiveSessions so user
    // clicks during the restore+replay window can't race the replay.
    let hasPendingAskUserRequests = false;
    let hasPendingPickOptionsRequests = false;
    let shouldKeepPromptSessionInactive = false;
    try {
      const isReconnectingPromptSession =
        this.transportInterruptedPromptSessions.has(params.sessionId);
      const reconnectGraceAlreadyConsumed =
        this.reconnectPromptSnapshotGraceConsumedSessions.has(params.sessionId);
      const localPermissions = this.permissionHandler
        .getPendingPermissions()
        .filter((permission) => permission.sessionId === params.sessionId);
      const localAskUserRequests =
        this.askUserHandler.getPendingAskUserRequestsForSession(
          params.sessionId
        );
      const localPickOptionsRequests =
        this.pickOptionsHandler.getPendingPickOptionsRequestsForSession(
          params.sessionId
        );
      const reloadedPermissions = result.pendingPermissions ?? [];
      const reloadedPermissionToolUseIds = new Set(
        reloadedPermissions.flatMap((permission) =>
          (permission.toolUses ?? []).map((toolUse) => toolUse.toolUse.id)
        )
      );
      const reloadedAskUserToolCallIds = new Set(
        (result.pendingAskUserRequests ?? []).map(
          (request) => request.toolCallId
        )
      );
      const reloadedPickOptionsToolCallIds = new Set(
        (result.pendingPickOptionsRequests ?? []).map(
          (request) => request.toolCallId
        )
      );
      const reconnectSnapshotConfirmsLocalPrompts =
        localPermissions.every((permission) =>
          permission.toolUses.some((toolUse) =>
            reloadedPermissionToolUseIds.has(toolUse.toolUse.id)
          )
        ) &&
        localAskUserRequests.every((request) =>
          reloadedAskUserToolCallIds.has(request.toolCallId)
        ) &&
        localPickOptionsRequests.every((request) =>
          reloadedPickOptionsToolCallIds.has(request.toolCallId)
        );
      const shouldPreserveLocalPrompts =
        isReconnectingPromptSession && !reconnectGraceAlreadyConsumed;
      shouldKeepPromptSessionInactive =
        shouldPreserveLocalPrompts && !reconnectSnapshotConfirmsLocalPrompts;

      // Restore any pending permissions from the loaded session
      // (Need to do this before setting working state)
      // Counts only prompts actually surfaced to the UI. Permissions already
      // answered (buffered by tool-use id) are replayed silently below and must
      // not leave the session in WaitingForToolConfirmation or flash a prompt.
      const restorePermissions = async () => {
        let surfacedPermissionCount = 0;

        if (reloadedPermissions.length === 0) {
          return;
        }
        const invalidPermissions: Array<{
          requestId: string;
          toolUseId: string;
          error: string;
        }> = [];

        for (const permissionRequest of reloadedPermissions) {
          const reloadedToolUseId =
            permissionRequest.toolUses?.[0]?.toolUse?.id;
          if (reloadedToolUseId) {
            const replayed = await this.replayBufferedPermissionOnLoad({
              sessionId: params.sessionId,
              requestId: permissionRequest.requestId,
              toolUseId: reloadedToolUseId,
              options: permissionRequest.options,
            });
            if (replayed) {
              continue;
            }
          }

          // A mission agent's calling session is its orchestrator, which only
          // observes the agent; the prompt stays with the agent's own surface
          // on reload just as it does live.
          const relayToCaller =
            result.callingSessionId !== undefined &&
            !isMissionV2AgentSession(result.settings?.tags);
          const associatedSessionIds = Array.from(
            new Set([
              params.sessionId,
              ...(permissionRequest.associatedSessionIds ?? []),
              ...(relayToCaller ? [result.callingSessionId] : []),
              ...this.getAssociatedSessionIdsForPermission(params.sessionId),
            ])
          );
          // Validate server data before constructing permission object
          const request = DaemonRequestPermissionSchema.safeParse({
            type: 'request' as const,
            jsonrpc: JSONRPC_VERSION,
            factoryApiVersion: LEGACY_FACTORY_API_VERSION,
            factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            id: permissionRequest.requestId,
            method: DaemonDroidEvent.REQUEST_PERMISSION,
            params: {
              sessionId: params.sessionId,
              associatedSessionIds,
              options: permissionRequest.options,
              toolUses: permissionRequest.toolUses,
            },
          });

          if (!request.success) {
            logError('[Daemon] Invalid permission data from server', {
              sessionId: params.sessionId,
              requestId: permissionRequest.requestId,
              error: request.error,
            });

            // Track invalid permission for auto-rejection
            invalidPermissions.push({
              requestId: permissionRequest.requestId,
              toolUseId:
                permissionRequest.toolUses?.[0]?.toolUse?.id ?? 'unknown',
              error: request.error.message,
            });
            continue;
          }

          // Reuse existing handler logic (sets up state, emits events)
          this.permissionHandler.handlePermissionRequest(
            request.data,
            permissionRequest.requestId,
            params.sessionId,
            { isRestored: true, machineId: this.config.machineId }
          );
          surfacedPermissionCount += 1;
        }

        // Auto-reject invalid permissions to prevent session from hanging
        // If auto-rejection fails, daemon will timeout on its own
        if (invalidPermissions.length > 0) {
          await Promise.allSettled(
            invalidPermissions.map(async (invalid) => {
              try {
                await this.daemonClient.sendPermissionResponse(
                  invalid.requestId,
                  {
                    sessionId: params.sessionId,
                    selectedOption: ToolConfirmationOutcome.Cancel,
                  }
                );
              } catch (error) {
                // Auto-rejection failed - daemon will timeout
                logException(
                  error,
                  '[Daemon] Failed to auto-reject invalid permission - daemon will timeout',
                  {
                    sessionId: params.sessionId,
                    requestId: invalid.requestId,
                  }
                );
              }
            })
          );
        }

        logInfo('[Daemon] Restored pending permissions on load', {
          sessionId: params.sessionId,
          totalCount: reloadedPermissions.length,
          succeeded: surfacedPermissionCount,
          errorCount: invalidPermissions.length,
        });

        // Defensive: drain any buffered responses not consumed above (e.g. a
        // surfaced prompt whose buffered answer arrived during this load).
        await this.replayBufferedPermissionResponses(
          params.sessionId,
          reloadedPermissions
        );
      };

      if (shouldPreserveLocalPrompts) {
        await restorePermissions();
      } else {
        // A normal load treats the daemon snapshot as authoritative. The
        // handler publishes only the final restored snapshot. The first
        // reconnect snapshot gets one grace load because the worker can
        // temporarily omit a still-pending request while it is restored.
        await this.permissionHandler.reconcileSessionPermissions(
          params.sessionId,
          restorePermissions
        );
      }

      // Restore any pending ask-user requests from the loaded session
      const hasReloadedAskUserRequests = !!(
        result.pendingAskUserRequests &&
        result.pendingAskUserRequests.length > 0
      );

      const restoreAskUserRequests = async () => {
        if (!hasReloadedAskUserRequests) {
          return;
        }
        for (const askUserRequest of result.pendingAskUserRequests!) {
          const request = DaemonAskUserSchema.safeParse({
            type: 'request' as const,
            jsonrpc: JSONRPC_VERSION,
            factoryApiVersion: LEGACY_FACTORY_API_VERSION,
            factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            id: askUserRequest.requestId,
            method: DaemonDroidEvent.ASK_USER,
            params: {
              sessionId: params.sessionId,
              toolCallId: askUserRequest.toolCallId,
              questions: askUserRequest.questions,
            },
          });

          if (!request.success) {
            logError('[Daemon] Invalid ask-user data from server', {
              sessionId: params.sessionId,
              requestId: askUserRequest.requestId,
              error: request.error,
            });
            continue;
          }

          this.askUserHandler.handleAskUserRequest(
            request.data,
            askUserRequest.requestId,
            params.sessionId,
            { isRestored: true, machineId: this.config.machineId }
          );
        }

        logInfo('[Daemon] Restored pending ask-user requests on load', {
          sessionId: params.sessionId,
          count: result.pendingAskUserRequests!.length,
        });

        await this.replayBufferedAskUserResponses(
          params.sessionId,
          result.pendingAskUserRequests!
        );
      };

      if (shouldPreserveLocalPrompts) {
        await restoreAskUserRequests();
      } else {
        // As above, only a normal load clears stale local AskUser requests.
        // Reconnect restoration reconciles duplicate request ids in place so
        // the offline placeholder never disappears between connection states.
        await this.askUserHandler.reconcileSessionAskUserRequests(
          params.sessionId,
          restoreAskUserRequests
        );
      }

      hasPendingAskUserRequests =
        this.askUserHandler.getPendingAskUserRequestsForSession(
          params.sessionId
        ).length > 0;

      // Pending pickers restore like questionnaires: the rows travel in the
      // params, so a reload can re-render the same list.
      const restorePickOptionsRequests = async () => {
        for (const pickRequest of result.pendingPickOptionsRequests ?? []) {
          const { requestId, ...pickParams } = pickRequest;
          const request = DaemonPickOptionsSchema.safeParse({
            type: 'request' as const,
            jsonrpc: JSONRPC_VERSION,
            factoryApiVersion: LEGACY_FACTORY_API_VERSION,
            factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
            id: requestId,
            method: DaemonDroidEvent.PICK_OPTIONS,
            params: { sessionId: params.sessionId, ...pickParams },
          });
          if (!request.success) {
            logError('[Daemon] Invalid pick-options data from server', {
              sessionId: params.sessionId,
              requestId,
              error: request.error,
            });
            continue;
          }
          this.pickOptionsHandler.handlePickOptionsRequest(
            request.data,
            requestId,
            params.sessionId,
            { isRestored: true, machineId: this.config.machineId }
          );
        }
      };

      if (shouldPreserveLocalPrompts) {
        await restorePickOptionsRequests();
      } else {
        await this.pickOptionsHandler.reconcileSessionPickOptionsRequests(
          params.sessionId,
          restorePickOptionsRequests
        );
      }
      hasPendingPickOptionsRequests =
        this.pickOptionsHandler.getPendingPickOptionsRequestsForSession(
          params.sessionId
        ).length > 0;
    } finally {
      if (shouldKeepPromptSessionInactive) {
        this.reconnectPromptSnapshotGraceConsumedSessions.add(params.sessionId);
      } else {
        this.sessionStateManager.markSessionActive(params.sessionId);
        this.transportInterruptedPromptSessions.delete(params.sessionId);
        this.reconnectPromptSnapshotGraceConsumedSessions.delete(
          params.sessionId
        );
      }
    }

    if (sessionManager) {
      await reconcileQueuedMessagesAfterLoad({
        daemonClient: this.daemonClient,
        result,
        sessionId: params.sessionId,
        sessionManager,
        transportInterruptedRequestIds: transportInterruptedRequestIdsAtResult,
        transportClosedSinceResult:
          this.connectionGeneration !== connectionGenerationAtResult,
      });
    }

    // Handle agent loop state from load.
    // A pending permission ASSOCIATED with this session (including a relayed
    // subagent permission preserved across reload) means we are waiting for
    // confirmation — even if this session's own agent loop isn't "in progress"
    // (e.g. returning to a parent whose subagent is blocked on approval).
    // Otherwise prefer the precise working state the worker reported for an
    // in-flight run, then the coarse isAgentLoopInProgress fallback, and
    // finally reset any stale non-idle local state back to Idle.
    const hasAssociatedPendingPermission =
      this.permissionHandler.getPendingPermissionsForSession(params.sessionId)
        .length > 0;
    const loadedWorkingState =
      hasAssociatedPendingPermission ||
      hasPendingAskUserRequests ||
      hasPendingPickOptionsRequests
        ? DroidWorkingState.WaitingForToolConfirmation
        : reportedWorkingState;
    if (
      sessionManager &&
      (this.connectionGeneration !== connectionGenerationAtResult ||
        sessionManager.getWorkingStateRevision() !==
          workingStateRevisionBeforeLoad)
    ) {
      logInfo('[Daemon] Skipping stale working state from load', {
        sessionId: params.sessionId,
        value: loadedWorkingState,
        state: sessionManager.getDroidWorkingState(),
      });
    } else if (sessionManager) {
      const didApplyLoadedWorkingState =
        sessionManager.getDroidWorkingState() !== loadedWorkingState;
      if (didApplyLoadedWorkingState) {
        sessionManager.applyDroidWorkingState(loadedWorkingState);
      }
      if (
        loadedWorkingState !== DroidWorkingState.Idle ||
        didHydrateReportedWorkingState ||
        didApplyLoadedWorkingState
      ) {
        this.emit(DroidEvent.DroidWorkingStateChanged, {
          sessionId: params.sessionId,
          newState: loadedWorkingState,
        });
        logInfo('[Daemon] Restored working state on load', {
          sessionId: params.sessionId,
          value: loadedWorkingState,
          pendingCount: hasAssociatedPendingPermission ? 1 : 0,
          totalQuestions: hasPendingAskUserRequests ? 1 : 0,
        });
      }
    }

    // Load any existing terminals for the session when the current transport
    // supports terminal restoration on load.
    if (this.config.supportsTerminalRestoreOnLoad !== false) {
      await this.loadTerminals(params.sessionId);
      // Left set when the load fails: a reconnect reloads, and clearing it
      // here would pass the unlisted terminals off as ended in the meantime.
      this.sessionStateManager
        .getSessionManager(params.sessionId)
        ?.setRestoringTerminals(false);
    }

    // Store available models if provided
    if (sessionManager && result.availableModels) {
      sessionManager.getStore().setAvailableModels(result.availableModels);
    }

    if (sessionManager && result.session.title) {
      sessionManager.getStore().setTitle(result.session.title);
    }

    // Store decomposition session type if provided
    if (sessionManager && result.decompSessionType) {
      sessionManager.getStore().setDecompSessionType(result.decompSessionType);
    }

    // Store calling session ID if provided
    if (sessionManager && result.callingSessionId) {
      sessionManager.getStore().setCallingSessionId(result.callingSessionId);
    }
    if (sessionManager && result.callingToolUseId) {
      sessionManager.getStore().setCallingToolUseId(result.callingToolUseId);
    }
    // Store session tags if provided so consumers (e.g. the automation
    // backlink) can read them for live sessions whose backend query is
    // disabled while the daemon manager is the source of truth.
    if (sessionManager && result.settings?.tags !== undefined) {
      sessionManager.getStore().setTags(result.settings.tags);
    }
    if (sessionManager && result.settings?.artifacts !== undefined) {
      sessionManager.getStore().setArtifacts(result.settings.artifacts);
    }

    // Populate mission store if this session has mission state
    if (result.mission) {
      const missionStore = this.getMissionStoreForSession(params.sessionId);
      if (missionStore) {
        missionStore.setTitle?.(result.mission.title ?? null);
        missionStore.setState(result.mission.state);
        missionStore.setFeatures(result.mission.features);
        missionStore.setProgressLog(result.mission.progressLog);
        missionStore.setTokenUsageBySessionId(
          result.mission.tokenUsageBySessionId ?? {}
        );

        // Populate workers with their completion status from workerStates
        const workerStates = (
          result.mission as {
            workerStates?: Record<string, WorkerStateInfo>;
          }
        ).workerStates;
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
    if (this.missionStateManager) {
      if (result.mission) {
        this.missionStateManager.associateSessionWithMission(
          params.sessionId,
          params.sessionId
        );
        for (const workerSessionId of result.mission.workerSessionIds) {
          this.missionStateManager.associateSessionWithMission(
            workerSessionId,
            params.sessionId
          );
        }
      } else if (result.callingSessionId) {
        this.missionStateManager.associateWorkerWithParentMission(
          result.callingSessionId,
          params.sessionId
        );
      }
    }

    this.emit(DroidEvent.SessionLoaded, {
      sessionId: params.sessionId,
      hostId: result.hostId,
      cwd: result.cwd,
      updatedAt: result.updatedAt,
      callingSessionId: result.callingSessionId,
      callingToolUseId: result.callingToolUseId,
      decompSessionType: result.decompSessionType,
      tags: result.settings?.tags,
      messagesCount: sessionManager?.getStore().getMessageCount(),
    });
    logInfo('[Daemon] Session loaded', {
      sessionId: params.sessionId,
    });
    return result;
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
    externalRequestId?: string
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

    // Send request with explicit ID
    this.inFlightAddUserMessageRequests.add(requestId);
    let result: AddUserMessageResult;
    try {
      result = await this.daemonClient.addUserMessage(
        {
          ...params,
          sessionId,
        },
        requestId
      );
    } catch (error) {
      this.inFlightAddUserMessageRequests.delete(requestId);
      this.confirmedInFlightAddUserMessageRequests.delete(requestId);
      throw error;
    }
    this.inFlightAddUserMessageRequests.delete(requestId);
    const wasConfirmedWhileRequestPending =
      this.confirmedInFlightAddUserMessageRequests.delete(requestId);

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
    } else if (wasConfirmedWhileRequestPending) {
      // The daemon's CREATE_MESSAGE notification beat this RPC response, so
      // the daemon has already started processing the turn and emits its own
      // working-state notifications. Skip the optimistic startStreaming /
      // queue transitions below to avoid re-adding an already-confirmed turn.
      logInfo(
        '[Daemon] User message already confirmed before request completed',
        { sessionId, requestId }
      );
    } else if (
      params.queuePlacement !== QueuePlacement.EndOfLoop &&
      (isDroidIdle || wasOptimisticallySubmittedWhileIdle)
    ) {
      if (isDroidIdle) {
        // Droid was idle - message will be processed immediately
        // Skip queued state and go straight to streaming
        sessionManager?.startStreaming();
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
      this.sessionStateManager.queueUserMessage({
        sessionId,
        requestId,
        content,
        kind: getQueuedUserMessageKindForQueuePlacement(params.queuePlacement),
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

  async interruptSession(sessionId: string): Promise<InterruptSessionResult> {
    const result = await this.daemonClient.interruptSession({
      sessionId,
    });

    // Clear pending permissions for this session (user cancelled by
    // stopping). emitResolved routes the resolution through the shared store
    // so every controller that surfaced the prompt (e.g. a relayed subagent
    // permission on another machine's parent) updates its UI, not just this
    // one.
    this.permissionHandler.clearSessionPermissions(sessionId, {
      emitResolved: true,
    });

    // Cancel pending ask-user requests for this session (user cancelled by stopping)
    const askUserToClose =
      this.askUserHandler.getPendingAskUserRequestsForSession(sessionId);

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
    const sessionManager =
      this.sessionStateManager.getSessionManager(sessionId);
    if (sessionManager) {
      const streamingIds = sessionManager.getStreamingMessageIds();
      if (streamingIds.length > 0) {
        const store = sessionManager.getStore();
        for (const id of streamingIds) {
          store.removeMessage(id);
        }
        store.notify(SessionStateEvent.MessageThreadUpdated);
      }

      // QUEUED_MESSAGES_DISCARDED can race with this client-side cleanup.
      // Drop steering entries and pause queued end-of-loop remainders in the
      // canonical post-Esc local state.
      sessionManager.pauseDaemonQueuedMessagesAfterEsc();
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
    options?: { preserveEmptyDraft?: boolean }
  ): Promise<void> {
    await this.daemonClient.closeSession({
      sessionId,
      ...(options?.preserveEmptyDraft !== undefined && {
        preserveEmptyDraft: options.preserveEmptyDraft,
      }),
    });
    this.sessionStateManager.deleteSessionLoadOptions(sessionId);
    this.sessionLoadInFlight.delete(sessionId);
    this.trackedChildSessionIds.delete(sessionId);
    this.childSessionAttachmentGeneration.delete(sessionId);
  }

  /**
   * List all opened sessions from the daemon registry (fast, in-memory)
   */
  async listOpenedSessions(
    params: DaemonListOpenedSessionsRequestParams = {}
  ): Promise<DaemonListOpenedSessionsResult['sessions']> {
    if (this.isSharedSessionConnection()) {
      return [];
    }
    const result = await this.daemonClient.listOpenedSessions(params);
    return result.sessions;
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
   * Whether this connection is a shared-session member's, limited to one
   * session. The daemon refuses catalog methods on it, so the session lists
   * above answer empty without a request: the member's one session reaches
   * the client through `load_session`, never through a catalog.
   */
  isSharedSessionConnection(): boolean {
    return this.config.sharedSessionId !== undefined;
  }

  async listModels(params: ListModelsOptions = {}): Promise<ModelInfo[]> {
    return (await this.daemonClient.listModels(params)).models;
  }

  getSessionMessages(
    params: Parameters<IDaemonClient['getSessionMessages']>[0],
    options?: Parameters<IDaemonClient['getSessionMessages']>[1]
  ): ReturnType<IDaemonClient['getSessionMessages']> {
    return this.daemonClient.getSessionMessages(params, options);
  }

  /**
   * Read one exact turn's durable outcome from the daemon's transcript.
   *
   * Deliberately a bare delegation: the session-load guard is skipped for
   * this method (see {@link SKIP_ENSURE_LOADED}), so nothing here loads,
   * resumes, or otherwise touches the session's worker. The daemon still
   * applies its own authentication and session-ownership checks.
   */
  getSessionTurnOutcome(
    params: Parameters<IDaemonClient['getSessionTurnOutcome']>[0],
    options?: Parameters<IDaemonClient['getSessionTurnOutcome']>[1]
  ): ReturnType<IDaemonClient['getSessionTurnOutcome']> {
    return this.daemonClient.getSessionTurnOutcome(params, options);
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
  ) {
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
    params: DaemonGetWorkspaceFileContentRequestParams
  ): Promise<DaemonGetWorkspaceFileContentResult> {
    return this.daemonClient.getWorkspaceFileContent(params);
  }

  async writeWorkspaceFileContent(
    params: DaemonWriteWorkspaceFileContentRequestParams
  ): Promise<DaemonWriteWorkspaceFileContentResult> {
    return this.daemonClient.writeWorkspaceFileContent(params);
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

  private async loadTerminals(sessionId: string): Promise<void> {
    const daemonTerminals = await this.listTerminals(sessionId, {});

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
    const { specModeModelId, specModeReasoningEffort, ...settings } = params;
    const requestParams: DaemonUpdateSessionSettingsRequestParams = {
      sessionId,
      ...settings,
      ...(specModeModelId !== undefined && { specModeModelId }),
      ...(specModeModelId !== null &&
        specModeReasoningEffort !== undefined && {
          specModeReasoningEffort,
        }),
    };

    const result = await this.daemonClient.updateSessionSettings(requestParams);
    return result;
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
    params: {
      messageId: string;
      filesToRestore: Array<{
        filePath: string;
        contentHash: string;
        size: number;
      }>;
      filesToDelete: Array<{ filePath: string }>;
      forkTitle: string;
    }
  ): Promise<{
    newSessionId: string;
    restoredCount: number;
    deletedCount: number;
    failedRestoreCount: number;
    failedDeleteCount: number;
  }> {
    return this.daemonClient.executeRewind({
      sessionId,
      ...params,
    });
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

  async getContextBreakdown(
    sessionId: string
  ): Promise<DaemonGetContextBreakdownResult> {
    return this.daemonClient.getContextBreakdown({ sessionId });
  }

  async killBackgroundProcess(
    sessionId: string,
    processId: string
  ): Promise<DaemonKillBackgroundProcessResult> {
    return this.daemonClient.killBackgroundProcess({ sessionId, processId });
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

  async triggerUpdate(): Promise<DaemonTriggerUpdateResult> {
    return this.daemonClient.triggerUpdate();
  }

  installSshKey(publicKey: string): ReturnType<IDaemonClient['installSshKey']> {
    return this.daemonClient.installSshKey(publicKey);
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
   * Archive a session (persists to .settings.json on daemon).
   * Returns the timestamp when the session was archived.
   *
   * A session whose agent is mid-turn is refused with a `CONFLICT` error unless
   * `force` is set, because archiving hides the session without stopping it.
   */
  async archiveSession(
    sessionId: string,
    { force }: { force?: boolean } = {}
  ): Promise<{ success: boolean; archivedAt: string }> {
    return this.daemonClient.archiveSession({
      sessionId,
      ...(force === undefined ? {} : { force }),
    });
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
    title: string
  ): Promise<{ success: boolean }> {
    return this.daemonClient.renameSession({ sessionId, title });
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
   * would, and return once the run's session exists. Accepts the automation's
   * UUID or directory slug.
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

  async sfListWorkstreams(
    params: DaemonSfListWorkstreamsRequestParams = {}
  ): Promise<DaemonSfListWorkstreamsResult> {
    return this.daemonClient.sfListWorkstreams(params);
  }

  async sfGetWorkstream(
    params: DaemonSfGetWorkstreamRequestParams
  ): Promise<DaemonSfGetWorkstreamResult> {
    return this.daemonClient.sfGetWorkstream(params);
  }

  async sfCreateWorkstream(
    params: DaemonSfCreateWorkstreamRequestParams
  ): Promise<DaemonSfCreateWorkstreamResult> {
    return this.daemonClient.sfCreateWorkstream(params);
  }

  async sfUpdateWorkstream(
    params: DaemonSfUpdateWorkstreamRequestParams
  ): Promise<DaemonSfUpdateWorkstreamResult> {
    return this.daemonClient.sfUpdateWorkstream(params);
  }

  async sfDeleteWorkstream(
    params: DaemonSfDeleteWorkstreamRequestParams
  ): Promise<DaemonSfDeleteWorkstreamResult> {
    return this.daemonClient.sfDeleteWorkstream(params);
  }

  async sfListSignals(
    params: DaemonSfListSignalsRequestParams = {}
  ): Promise<DaemonSfListSignalsResult> {
    return this.daemonClient.sfListSignals(params);
  }

  async sfListChanges(
    params: DaemonSfListChangesRequestParams = {}
  ): Promise<DaemonSfListChangesResult> {
    return this.daemonClient.sfListChanges(params);
  }

  async sfListActivities(
    params: DaemonSfListActivitiesRequestParams = {}
  ): Promise<DaemonSfListActivitiesResult> {
    return this.daemonClient.sfListActivities(params);
  }

  async sfResolveActivityReview(
    params: DaemonSfResolveActivityReviewRequestParams
  ): Promise<DaemonSfResolveActivityReviewResult> {
    return this.daemonClient.sfResolveActivityReview(params);
  }

  async sfListEvents(
    params: DaemonSfListEventsRequestParams = {}
  ): Promise<DaemonSfListEventsResult> {
    return this.daemonClient.sfListEvents(params);
  }

  async sfMarkEventsRead(
    params: DaemonSfMarkEventsReadRequestParams
  ): Promise<DaemonSfMarkEventsReadResult> {
    return this.daemonClient.sfMarkEventsRead(params);
  }

  async sfMarkEventsUnread(
    params: DaemonSfMarkEventsUnreadRequestParams
  ): Promise<DaemonSfMarkEventsUnreadResult> {
    return this.daemonClient.sfMarkEventsUnread(params);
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
    if (this.selfResumeInFlight.has(sessionId)) {
      return;
    }
    this.selfResumeInFlight.add(sessionId);
    void this.runSelfResumeWithRetry(sessionId).finally(() => {
      this.selfResumeInFlight.delete(sessionId);
    });
  }

  private async runSelfResumeWithRetry(sessionId: string): Promise<void> {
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
        if (this.destroyed) return;
        lastError = err;
        logWarn('[Daemon] Self-resume loadSession failed', {
          cause: err,
          sessionId,
          attempt,
          maxAttempts: SELF_RESUME_MAX_ATTEMPTS,
        });
        if (attempt < SELF_RESUME_MAX_ATTEMPTS) {
          const delayMs = Math.min(
            SELF_RESUME_INITIAL_DELAY_MS *
              SELF_RESUME_BACKOFF_FACTOR ** (attempt - 1),
            SELF_RESUME_MAX_DELAY_MS
          );
          await new Promise<void>((resolve) => {
            setTimeout(resolve, delayMs);
          });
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

    // The local resolve above means the daemon's PERMISSION_RESOLVED will find
    // no pending permission and skip the parent surface; drain the markers here
    // so the parent is not left stuck in sessionsWithConcurrentPrompts.
    this.clearDrainedConcurrentPromptMarkers(permission.associatedSessionIds);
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
          workerSessionId: executionSessionId,
        }
      );
    }

    // While inactive, buffer the response and close the local prompt.
    if (this.sessionStateManager.isSessionInactive(executionSessionId)) {
      const toolUseId = permission.toolUses[0]?.toolUse.id;
      if (toolUseId) {
        this.pendingUserActionStore.savePermission({
          kind: 'permission',
          sessionId: executionSessionId,
          requestId: permissionId,
          toolUseId,
          selectedOption,
          comment,
          ...(editedSpecContent !== undefined && { editedSpecContent }),
          ...(clientStartsHandoffSession !== undefined && {
            clientStartsHandoffSession,
          }),
          ...(specHandoffId !== undefined && { specHandoffId }),
          storedAt: Date.now(),
        });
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

    // Record the answer (keyed globally by tool-use id) for relayed subagent
    // permissions BEFORE sending: the daemon's PERMISSION_RESOLVED can arrive
    // (and drain the buffer) during the await below, so saving afterwards would
    // leave a stale entry that never clears and could replay on a later reload.
    // The buffer lets a reload of any associated session that happens before the
    // daemon persists the resolution re-apply the answer instead of re-surfacing
    // the prompt. Cleared on the daemon's PERMISSION_RESOLVED.
    const isRelayedPermission = permission.associatedSessionIds.some(
      (id) => id !== executionSessionId
    );
    const responseToolUseId = permission.toolUses[0]?.toolUse.id;
    if (isRelayedPermission && responseToolUseId) {
      this.pendingUserActionStore.savePermission({
        kind: 'permission',
        sessionId: executionSessionId,
        requestId: permissionId,
        toolUseId: responseToolUseId,
        selectedOption,
        comment,
        ...(editedSpecContent !== undefined && { editedSpecContent }),
        ...(clientStartsHandoffSession !== undefined && {
          clientStartsHandoffSession,
        }),
        ...(specHandoffId !== undefined && { specHandoffId }),
        storedAt: Date.now(),
      });
    }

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
        this.pendingUserActionStore.takeForToolUse(stored.toolUseId);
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
    const pending = this.askUserHandler.getPendingAskUserRequest(requestId);
    if (!pending) {
      throw new MetaError('No pending ask-user request found with ID', {
        requestId,
      });
    }

    // While inactive, buffer the answer and close the local prompt.
    if (this.sessionStateManager.isSessionInactive(sessionId)) {
      this.pendingUserActionStore.saveAskUser({
        kind: 'askUser',
        sessionId,
        requestId,
        toolCallId: pending.toolCallId,
        result,
        storedAt: Date.now(),
      });

      this.askUserHandler.resolveAskUser(requestId, result);
      this.triggerSelfResume(sessionId);
      return;
    }

    // Send the response to the daemon
    await this.daemonClient.sendAskUserResponse(requestId, {
      sessionId,
      ...result,
    });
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
    this.pickOptionsHandler.assertValidPickOptionsResult(requestId, result);
    this.daemonClient.sendPickOptionsResponse(requestId, {
      sessionId,
      ...result,
    });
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
   * completed and no close has been observed since. There is no heartbeat, so
   * a half-open socket still reports true and its RPCs fail on timeout.
   */
  isFullyConnected(): boolean {
    return isUsableConnectionStatus(this.getConnectionStatus());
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
    this.sessionPermissionSubscribers.clear();
    this.sessionLoadInFlight.clear();
    this.trackedChildSessionIds.clear();
    this.childSessionAttachmentGeneration.clear();
    this.transportInterruptedPromptSessions.clear();
    this.reconnectPromptSnapshotGraceConsumedSessions.clear();
  }
}
