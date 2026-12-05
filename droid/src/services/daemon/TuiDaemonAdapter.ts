import { v4 as uuidv4 } from 'uuid';

import { type SessionPrivacyLevel } from '@factory/common/session';
import { type MissionModelSettings } from '@factory/common/settings';
import { type DroidAgentDaemonConnection } from '@factory/daemon-core/same-process';
import {
  ConnectionClosedError,
  ControllerEventAggregator,
  DaemonAuthenticationMode,
  DaemonClient,
  DaemonSessionController,
  DroidEvent,
  IpcDaemonClientTransport,
  isRetryableCloseCode,
  JsonRpcRequestError,
  MultiMissionStateManager,
  MultiSessionStateManager,
  OperationCanceledError,
  RequestTimeoutError,
  WebSocketConnectionError,
  type AggregatableDroidEvent,
  type DispatchAdmission,
  type FactoryDaemonConfig,
  type PendingAskUserRequest as DaemonPendingAskUserRequest,
  type PendingPermission,
  type PendingPickOptionsRequest as DaemonPendingPickOptionsRequest,
  type SessionTagsUpdate,
} from '@factory/daemon-sdk';
import { type ActivityStore } from '@factory/daemon-sdk/activity';
import {
  ConnectionFailureError,
  ConnectionFailureReason,
  SessionNotFoundError,
} from '@factory/daemon-sdk/session';
import {
  DaemonDroidMethod,
  DaemonSpecificNotificationType,
  LOCAL_MACHINE_ID,
  MachineType,
  SessionLoadState,
  type DaemonAddMcpServerRequest,
  type DaemonGetContextBreakdownResult,
  type DaemonKillBackgroundProcessResult,
  type DaemonListCommandsResult,
  type DaemonListSkillsRequestParams,
  type DaemonListSkillsResult,
  type DaemonOpenedSessionInfo,
  type DaemonRequestPermissionResult,
  type DaemonGetDefaultSettingsResult,
  type DaemonSessionArchiveStateChangedNotificationParams,
  type DaemonSessionNotificationParams,
  type DaemonSubmitMcpAuthCodeRequest,
  type DaemonSubmitMcpAuthErrorRequest,
  type DaemonWorktreeBranchChangedNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidWorkingState,
  DecompSessionType,
  SessionNotificationType,
  type AskUserResult,
  type QueuePlacement,
  type InitializeSessionResult,
  type ListMcpServersResult,
  type LoadSessionResult,
  type OutputFormat,
  type McpRegistryServer,
  type McpToolInfo,
  type PickOptionsResult,
  type ResolveQueuedUserMessageParams,
  type SessionStartCause,
} from '@factory/droid-sdk-core/protocol/droid';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import {
  getStartedByTopLevelSessionId,
  SessionOrigin,
  type SessionLocation,
  type SessionSource,
  type SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import {
  MessageRole,
  MessageVisibility,
  type DocumentSource,
  type MessageAuthor,
  type MessageSender,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import {
  AutonomyLevel,
  DroidInteractionMode,
  JsonRpcErrorCode,
  type ToolExecutionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { EnvironmentVariable, resolveEnv } from '@factory/environment';
import { logError, logInfo, logWarn, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  getActiveOrganizationId,
  getAuthTokenOrThrow,
} from '@factory/runtime/auth';
import { resolveInteractionSettingsWithLegacyFallback } from '@factory/utils';
import {
  getMissionV2SessionTagPointer,
  isMissionV2OrchestratorSession,
} from '@factory/utils/session';

import { getClientRequestAttribution } from '@/api/config';
import { getRuntimeAuthConfig } from '@/environment';
import {
  convertAttachmentsToBase64Images,
  loadImagePathsAsBase64Images,
} from '@/exec/imageAttachments';
import {
  bindAgentRuntimeScope,
  getAgentRuntimeScope,
  getAgentScopedService,
} from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { getValidatedWholeProcessChildLaunch } from '@/sandbox/wholeProcessSandboxState';
import {
  clearAskUserAnswersByRequestId,
  clearPickerByRequestId,
} from '@/services/AskUserAnswerStore';
import { getCloudSyncService } from '@/services/CloudSyncService';
import {
  buildSameProcessDaemonConnection,
  createSameProcessDaemonClient,
  getTuiSameProcessConnectionOptions,
} from '@/services/daemon/createSameProcessDaemonClient';
import { RemoteMcpOAuthRelay } from '@/services/daemon/RemoteMcpOAuthRelay';
import {
  applySettingsSnapshotToStore,
  getCurrentSessionSettingsSnapshot,
  getSettingsSnapshotFromStore,
  getStoreSettingsFromDaemonDefaults,
} from '@/services/daemon/session-settings/store';
import type {
  ConfigurationControls,
  DefaultSettingsUpdateParams,
  DelegatedConnectionManager,
  HydrateLocalSessionStateParams,
  SameProcessDaemonConnection,
  SessionSettingsStoreSnapshot,
  TuiSessionWorktreeRequest,
} from '@/services/daemon/types';
import { DroidScreenSwitches } from '@/services/droids-view/DroidScreenSwitches';
import {
  getDroidEligibility,
  getDroidPullRequest,
  isDroidsViewEnabled,
  readSubagentInvocation,
} from '@/services/droids-view/droidState';
import { DroidsViewRegistry } from '@/services/droids-view/DroidsViewRegistry';
import {
  DroidEligibility,
  DroidExecutionLocation,
  DroidStartFailureKind,
  DroidStartOutcome,
} from '@/services/droids-view/enums';
import { DroidStartRefusedError } from '@/services/droids-view/errors';
import type {
  Droid,
  DroidPullRequest,
  DroidStartFailure,
  RemoteSessionLoad,
} from '@/services/droids-view/types';
import {
  getExecuteShellSearchDialect,
  getShellSearchDialectForPlatform,
} from '@/services/ExecRuntimeConfigService';
import { setLocalHookDisplayStoreLookup } from '@/services/hook-utils';
import { clearChatPrefixSnapshot } from '@/services/local-signals/chatPrefixCacheContext';
import { MachineReadinessError } from '@/services/machines/errors';
import type { MachineInventory } from '@/services/machines/MachineInventory';
import type { McpAuthRequiredInfo } from '@/services/mcp/types';
import { upsertMissionSessionTag } from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { getCliClientCapabilities } from '@/telemetry/system/cliClientSurface';
import type { ImageAttachment, UserMessageContentBlock } from '@/types/types';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { SettingsModelChangeOrigin } from '@/utils/enums';
import { resolveQueuePlacement } from '@/utils/messageUtils';
import { openBrowser } from '@/utils/openBrowser';
import {
  getShutdownCoordinator,
  startsRefused,
} from '@/utils/shutdownCoordinator';
import { traceStartupDaemonConnect } from '@/utils/startupLatency';
import { classifyStartupProcess } from '@/utils/startupProcess';
import { assertValidStructuredOutputFormat } from '@/utils/structuredOutput';

import type { ShellSearchDialect } from '@factory/utils/shell';

type SessionNotificationHandler = (
  notification: DaemonSessionNotificationParams['notification']
) => void | Promise<void>;

type PermissionRequestHandler = (
  permission: PendingPermission
) => void | Promise<void>;

type AskUserRequestHandler = (
  request: DaemonPendingAskUserRequest
) => void | Promise<void>;

type PickOptionsRequestHandler = (
  request: DaemonPendingPickOptionsRequest
) => void | Promise<void>;

type DisconnectHandler = (code: number, reason: string) => void;

/** A user stop in flight for a droid. */
interface DroidStop {
  /** Hands the prompts the stop drains back to the composer that sent them. */
  handsBackQueue: boolean;
}

interface TuiDaemonAdapterOptions {
  daemonConnection?: DroidAgentDaemonConnection;
}

/** The machine id when it names another machine's daemon, else undefined. */
function toRemoteMachineId(
  machineId: string | null | undefined
): string | undefined {
  return machineId && machineId !== LOCAL_MACHINE_ID ? machineId : undefined;
}

/**
 * A pid other processes on this machine can compare and probe, or undefined
 * inside a whole-process sandbox: its Linux PID namespace makes pids local to
 * the sandbox, and its IPC parent is the sandbox relay rather than a daemon.
 */
export function toHostVisiblePid(pid: number): number | undefined {
  return getValidatedWholeProcessChildLaunch() ? undefined : pid;
}

// TUI sessions disable daemon inactivity timeout unless tests override it.
const DISABLE_TUI_SESSION_INACTIVITY_TIMEOUT = (() => {
  const value = resolveEnv({
    name: EnvironmentVariable.OVERRIDE_DROID_SESSION_TIMEOUT_MS,
  });
  return value === undefined || value === '';
})();

// Max number of most-recent messages the CLI/TUI requests when loading a session
// snapshot. Kept modest since the local render surface streams live history from
// the daemon and heavy snapshots inflate the delivered payload.
const CLI_LOAD_SESSION_MESSAGE_LIMIT = 100;

const NO_DROIDS: readonly Droid[] = [];

// Matches the desktop's budget for creating a worktree before the session
// starts; the default request timeout is too short for large repositories.
const WORKTREE_INITIALIZE_SESSION_TIMEOUT_MS = 120_000;

const noop = (): void => {};

/**
 * How often a remote checkout's branch is re-read, well inside the daemon's
 * 90-second lease on watching its HEAD.
 */
const REMOTE_CHECKOUT_BRANCH_RENEW_MS = 30_000;

/** Backoff between background reloads of a remote droid shown from cache. */
const REMOTE_DROID_RELOAD_RETRY_DELAYS_MS = [1_000, 3_000] as const;

/**
 * A remote link quiet this long is probed before a foreground action. Nothing
 * heartbeats the link, so after a host sleep or a network change a dead socket
 * still reports connected, and requests sent to it only time out.
 */
const REMOTE_LINK_QUIET_MS = 15_000;

/** A remote droid's last load, kept so reopening it can skip the load. */
interface RemoteDroidSnapshot {
  /**
   * The load result without its messages, for the fields its store does not
   * keep (host, calling session, system prompt).
   */
  result: LoadSessionResult;
  /**
   * The machine whose connection loaded it, until that connection drops. Its
   * notifications keep the transcript and settings current, so opening the
   * droid again needs no reload.
   */
  liveMachineId: string | null;
}

/** A background reload of a remote droid shown from cache. */
interface RemoteDroidReload {
  attempt: number;
  connectMachine: (() => Promise<unknown>) | undefined;
  onReloaded: ((result: LoadSessionResult) => void) | undefined;
}

/** A background reload of a remote droid, queued or running. */
interface PendingRemoteDroidReload {
  timer: ReturnType<typeof setTimeout>;
  /** Its timer fired, so its load may be in flight. */
  running: boolean;
  /**
   * The droid was closed while the reload ran and hasn't been opened since,
   * so a load that lands afterwards closes it again.
   */
  closedWhileRunning: boolean;
}

/**
 * Controller events bridged from the LOCAL controller into the adapter's
 * ControllerEventAggregator. PermissionRequested is deliberately absent: the
 * local controller fans permission requests out to per-session subscribers
 * itself (dispatchPermissionToSessionSubscribers), so aggregating it would
 * double-deliver every local prompt. Remote controllers do register it — see
 * REMOTE_CONTROLLER_AGGREGATED_EVENTS in RemoteComputerDaemonService.
 */
const LOCAL_CONTROLLER_AGGREGATED_EVENTS: readonly AggregatableDroidEvent[] = [
  DroidEvent.SessionNotification,
  DroidEvent.SessionSettingsUpdated,
  DroidEvent.QueuedMessagesDiscarded,
  DroidEvent.PermissionResolved,
  DroidEvent.AskUserRequested,
  DroidEvent.AskUserResolved,
  DroidEvent.PickOptionsRequested,
  DroidEvent.PickOptionsResolved,
  DroidEvent.SessionArchiveStateChanged,
  DroidEvent.WorktreeBranchChanged,
  DroidEvent.McpStatusChanged,
  DroidEvent.McpAuthCompleted,
  DroidEvent.CronStateChanged,
];

/**
 * The requests that make a session host start a session, a turn or an
 * agent-backed generation, or that send or import a session. Resolving a
 * queued message is one: moving it in the queue can start its turn on a
 * loaded host with no other request. Creating a loop is one, whether or not
 * it asks to run now: one that does fires its first prompt at once. Setting
 * a goal is one: the host sends the goal's prompt as the session's next turn
 * each time its agent stops on its own, with no other request.
 * `run_automation` is not one: it only resolves the automation, and the
 * requests that then start its session are in this list.
 */
const START_METHODS: ReadonlySet<string> = new Set([
  DaemonDroidMethod.INITIALIZE_SESSION,
  DaemonDroidMethod.LOAD_SESSION,
  DaemonDroidMethod.LOAD_SESSION_PAGE,
  DaemonDroidMethod.ADD_USER_MESSAGE,
  DaemonDroidMethod.ADMIT_SESSION_EVENT,
  DaemonDroidMethod.RESOLVE_QUEUED_USER_MESSAGE,
  DaemonDroidMethod.FORK_SESSION,
  DaemonDroidMethod.COMPACT_SESSION,
  DaemonDroidMethod.EXECUTE_REWIND,
  DaemonDroidMethod.DISPATCH_AUTOMATION_RUN,
  DaemonDroidMethod.CREATE_CRON,
  DaemonDroidMethod.CREATE_SESSION_GOAL,
  DaemonDroidMethod.GENERATE_SEMANTIC_DIFF,
  DaemonDroidMethod.START_PULL_REQUEST_LAYER_MANIFEST_GENERATION,
  DaemonDroidMethod.SEND_SESSION,
  DaemonDroidMethod.IMPORT_SESSION,
]);

/**
 * The going-away admission of the TUI's own same-process client and of the
 * clients of remote machines: once starts are refused, no start method is
 * sent. No agent shares a TUI's client. An agent's own remote clients install
 * it too, and it is asked in the agent's context at each dispatch, so they
 * are admitted.
 */
export function admitUnlessGoingAway(method: string): boolean {
  return !(START_METHODS.has(method) && startsRefused());
}

type DaemonTransportMode = 'parent' | 'ipc-child' | 'async-task';

/**
 * How an agent reaches its daemon: over the connection of the daemon core
 * that hosts it in its own process, over the IPC channel of the daemon that
 * spawned this process, or to a daemon core this process embeds for itself.
 */
function daemonTransportMode(hostedInProcess: boolean): DaemonTransportMode {
  if (hostedInProcess) return 'async-task';
  return typeof process.send === 'function' ? 'ipc-child' : 'parent';
}

/**
 * TuiDaemonAdapter bridges the DaemonSessionController API to the
 * LocalDaemonClient API used by MissionRunner and other CLI components.
 *
 * This adapter manages a DaemonSessionController instance, handles
 * connection and authentication, and exposes methods matching the
 * LocalDaemonClient interface so consumers can be migrated transparently.
 */
export class TuiDaemonAdapter {
  private readonly controller: DaemonSessionController;

  private connected = false;

  private caller: string;

  // Track notification handlers per session for cleanup
  private sessionNotificationHandlers = new Map<
    string,
    Set<SessionNotificationHandler>
  >();

  // Track AskUser request handlers per session
  private sessionAskUserHandlers = new Map<
    string,
    Set<AskUserRequestHandler>
  >();

  // Track picker request handlers per session
  private sessionPickOptionsHandlers = new Map<
    string,
    Set<PickOptionsRequestHandler>
  >();

  /**
   * Pending permissions owned by another daemon's controller (remote-computer
   * subagents), keyed by requestId. The adapter keeps its own replay record
   * because external relay callers are not guaranteed to have inserted the
   * request into the shared prompt store. Entries are cleared on resolution
   * or when the owning session closes.
   */
  private externalPendingPermissions = new Map<string, PendingPermission>();

  // Track disconnect handlers
  private disconnectHandlers = new Set<DisconnectHandler>();

  // Queue for event registrations made before the controller connects.
  // When onControllerEvent() is called while controller is not yet connected,
  // the registration is queued here and replayed once openConnection()
  // completes.
  private pendingEventRegistrations: Array<{
    event: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: (...args: any[]) => void;
  }> = [];

  /**
   * Fan-in for controller events from every controller this process talks
   * to: the local controller (registered per connection in openConnection)
   * and each remote computer's controller (attached by
   * RemoteComputerDaemonService). The adapter's dispatch methods subscribe
   * once, in the constructor, so late-created remote controllers reach the
   * same surface without per-controller bridge wiring.
   */
  private readonly controllerEvents = new ControllerEventAggregator();

  private unregisterLocalControllerEvents: (() => void) | null = null;

  private unsubscribeSettings: (() => void) | null = null;

  private boundDisconnectHandler:
    | ((code: number, reason: string) => void)
    | null = null;

  private boundMissionWorkerStartedHandler:
    | ((params: { sessionId: string; workerSessionId: string }) => void)
    | null = null;

  // Track connection promise to deduplicate concurrent ensureConnected() calls
  private connectingPromise: Promise<DaemonSessionController> | null = null;

  private sameProcessConnectionPromise: Promise<SameProcessDaemonConnection> | null =
    null;

  private readonly missionStateManager = new MultiMissionStateManager();

  private readonly transportMode: DaemonTransportMode;

  private readonly daemonConnection: DroidAgentDaemonConnection | undefined;

  private readonly activeDaemonSessionIds = new Set<string>();

  private readonly daemonSessionCloses = new Map<
    string,
    { closing: Promise<DaemonSessionController>; deletesForkFiles: boolean }
  >();

  private readonly remoteInterruptsInFlight = new Set<string>();

  /**
   * Whether the exit's local load-joining interrupt is still awaiting its
   * load or its interrupt RPC; see `closeOnExit`.
   */
  private exitInterruptHoldsClose = false;

  /**
   * Remote sessions the Droids view may not list, keyed to their machine so
   * every call for them still reaches that daemon: sessions this TUI started
   * there, sessions a remote droid's daemon created from it (forks, handoffs,
   * rewinds), and an on-screen droid the view stopped listing when it was
   * archived. Entries leave only when the session is closed; a lost
   * connection keeps them, so calls fail as not connected instead of falling
   * back to the local daemon.
   */
  private readonly remoteDerivedSessions = new Map<string, string>();

  private readonly remoteLoadResults = new Map<string, RemoteDroidSnapshot>();

  // Resolves the owning controller for sessions hosted by another machine's
  // daemon (remote-computer subagents), so permission/AskUser responses and
  // session-id-only lifecycle calls route there instead of the local daemon.
  // Ownership itself lives in the shared MultiSessionStateManager.
  private delegatedConnectionManager: DelegatedConnectionManager | null = null;

  private machineInventory: Pick<MachineInventory, 'ensureReady'> | undefined;

  /** One liveness probe per machine, shared by concurrent foreground actions. */
  private readonly remoteLinkChecks = new Map<string, Promise<void>>();

  /** The inventory injects its policy without a runtime import cycle. */
  setMachineInventory(inventory: Pick<MachineInventory, 'ensureReady'>): void {
    this.machineInventory = inventory;
  }

  // Created on first use: the droids_view flag is read after startup, later
  // than the adapter is constructed.
  private droidsView: DroidsViewRegistry | null = null;

  /** Switches the conversation on screen; puts a session closed on it back. */
  readonly screenSwitches = new DroidScreenSwitches();

  /**
   * The user stops in flight per droid, whether or not the view lists it.
   * Stops can overlap, so each ends only its own entry.
   */
  private readonly droidStops = new Map<string, Set<DroidStop>>();

  /**
   * Missions 2.0 participants the user can switch between, by session id, to
   * `LOCAL_MACHINE_ID` or the computer running them. Filled from the mission
   * roster, when a mission on another computer opens, when a lead on this
   * machine opens, and by {@link joinDroid} while the Droids view is off.
   */
  private readonly missionSessions = new Map<string, string>();

  /** Sessions {@link joinDroid} placed in `missionSessions`, which a failed open forgets. */
  private readonly joinedWithoutDroidsView = new Set<string>();

  /** Participants {@link resyncDroppedMissionSessions} is loading again. */
  private readonly reloadingMissionSessions = new Set<string>();

  private readonly remoteDroidReloads = new Map<
    string,
    PendingRemoteDroidReload
  >();

  /**
   * Receives MCP OAuth redirects in this machine's browser for sessions on
   * other machines, whose own loopback listener the browser cannot reach.
   */
  private readonly mcpOAuthRelay = new RemoteMcpOAuthRelay({
    submitCode: (params) => this.submitMcpAuthCode(params),
    submitError: (params) => this.submitMcpAuthError(params),
  });

  constructor(caller: string, options: TuiDaemonAdapterOptions = {}) {
    this.caller = caller;
    this.daemonConnection = options.daemonConnection;
    this.transportMode = daemonTransportMode(
      this.daemonConnection !== undefined
    );

    const config: FactoryDaemonConfig = {
      machineId: LOCAL_MACHINE_ID,
      machineType: MachineType.Local,
      url: 'in-process',
      maxReconnectAttempts: 0,
      reconnectInterval: 0,
      maxReconnectDelay: 0,
      reconnectBackoffFactor: 1,
      requestTimeout: 30000,
      connectionTimeoutMs: 5000,
      maxPollAttempts: 1,
      getCredential: async () => {
        try {
          const token = await getAuthTokenOrThrow(getRuntimeAuthConfig());
          return { token };
        } catch (error) {
          logWarn('[Daemon] TUI adapter failed to resolve auth token', {
            cause: error,
          });
          throw error;
        }
      },
      onAuthenticationError: (error: Error) => {
        logWarn('[Daemon] TUI adapter authentication failed', { cause: error });
      },
      authenticationMode:
        this.transportMode !== 'parent'
          ? DaemonAuthenticationMode.Trusted
          : DaemonAuthenticationMode.Token,
      clientType: 'cli',
      supportsTerminalRestoreOnLoad: false,
      disableInactivityTimeout: DISABLE_TUI_SESSION_INACTIVITY_TIMEOUT,
      defaultMessageLimit: CLI_LOAD_SESSION_MESSAGE_LIMIT,
      // An agent's own client is no client of the sessions it opens.
      ...(this.transportMode === 'parent' && {
        clientCapabilities: getCliClientCapabilities(),
      }),
      hydrateChildSessionsOnAvailable: this.transportMode === 'parent',
      ...(this.transportMode === 'parent'
        ? {
            getMissionStore: (sessionId: string) =>
              this.missionStateManager.getMissionStore(sessionId),
            getMissionStoreIfKnown: (sessionId: string) =>
              this.missionStateManager.getMissionStoreIfKnown(sessionId),
          }
        : {}),
    };

    this.controller = new DaemonSessionController({
      sessionStateManager: new MultiSessionStateManager(),
      config,
      daemonClient: this.createDaemonClient(config),
      missionStateManager: this.missionStateManager,
    });

    this.subscribeAggregatedControllerEvents();
    this.applyLocalSettingsToDefaultSettingsStore();
    // Settings can change after the snapshot above (detached cloud
    // session-defaults pull, watched file edit, org reload); republish so the
    // next created session uses the current defaults. The store apply diffs
    // first, so unrelated changes are a no-op. Best-effort like the snapshot
    // call: settings access at adapter construction must not fail
    // construction itself.
    try {
      this.unsubscribeSettings =
        getSettingsService().subscribeToEffectiveSettings(() => {
          this.applyLocalSettingsToDefaultSettingsStore();
        });
    } catch (error) {
      logWarn('[Daemon] Failed to subscribe to settings updates', {
        cause: error,
      });
    }
  }

  /**
   * Route aggregated controller events into the adapter's dispatch surface.
   * Subscribed once for the adapter's lifetime; the controller bridges
   * feeding the aggregator are registered and torn down per connection.
   */
  private subscribeAggregatedControllerEvents(): void {
    this.controllerEvents.on(
      DroidEvent.SessionNotification,
      (machineId, params) => {
        this.trackRemoteMcpOAuth(machineId, params);
        this.dispatchSessionNotification(params);
      }
    );
    this.controllerEvents.on(
      DroidEvent.McpAuthCompleted,
      (machineId, { sessionId, serverName, outcome }) => {
        if (!toRemoteMachineId(machineId)) return;
        this.mcpOAuthRelay.complete(sessionId, serverName, outcome);
      }
    );
    // Remote-only by construction: external permissions need the replay
    // record and controller injection that dispatchPermissionRequest
    // provides, while local requests already reach per-session subscribers
    // through the controller itself.
    this.controllerEvents.on(
      DroidEvent.PermissionRequested,
      (_machineId, permission) => {
        this.dispatchPermissionRequest(permission);
      }
    );
    // Drop the stored external request on any controller's resolution so it
    // is not replayed to later subscribers. UI convergence is not the
    // adapter's job: the permission queue (useDaemonAgent) subscribes to the
    // aggregator's PermissionResolved directly.
    this.controllerEvents.on(
      DroidEvent.PermissionResolved,
      (_machineId, requestId) => {
        this.externalPendingPermissions.delete(requestId);
      }
    );
    this.controllerEvents.on(
      DroidEvent.AskUserRequested,
      (_machineId, request) => {
        this.dispatchAskUserRequest(request);
      }
    );
    // Mirror daemon-side ask-user resolutions onto the local
    // AskUserAnswerStore so dialogs opened by registerDaemonAskUserRequest()
    // get closed when the daemon auto-replays a buffered answer (see
    // tryReplayBufferedAskUser). Without this, the request id resolved
    // server-side never propagates to the CLI store keyed by toolCallId,
    // leaving a ghost dialog on screen.
    this.controllerEvents.on(DroidEvent.AskUserResolved, (_machineId, id) => {
      clearAskUserAnswersByRequestId(id);
    });
    this.controllerEvents.on(
      DroidEvent.PickOptionsRequested,
      (_machineId, request) => {
        this.dispatchPickOptionsRequest(request);
      }
    );
    this.controllerEvents.on(
      DroidEvent.PickOptionsResolved,
      (_machineId, id) => {
        clearPickerByRequestId(id);
      }
    );
    this.controllerEvents.on(
      DroidEvent.WorktreeBranchChanged,
      (machineId, { checkoutPath, branch }) => {
        if (machineId !== LOCAL_MACHINE_ID) return;
        this.droidsView?.setCheckoutBranch(checkoutPath, branch ?? null);
      }
    );
  }

  private trackRemoteMcpOAuth(
    machineId: string,
    {
      sessionId,
      notification,
    }: Pick<DaemonSessionNotificationParams, 'sessionId' | 'notification'>
  ): void {
    const remoteMachineId = toRemoteMachineId(machineId);
    if (
      !remoteMachineId ||
      notification.type !== SessionNotificationType.MCP_AUTH_REQUIRED
    ) {
      return;
    }
    // A daemon redirecting a flow here skips opening a browser itself, and
    // it only announces flows a user started.
    if (
      this.mcpOAuthRelay.track(
        {
          sessionId,
          machineId: remoteMachineId,
          serverName: notification.serverName,
          state: notification.state,
        },
        notification.authUrl
      )
    ) {
      void openBrowser(notification.authUrl, { sensitive: true });
    }
  }

  /**
   * Opens a session's pending MCP authorization page that its notification
   * did not deliver, first waiting for the redirect here when the session is
   * on another machine.
   */
  openMcpAuthorization(
    sessionId: string,
    pending: McpAuthRequiredInfo
  ): Promise<boolean> {
    const machineId = this.getRemoteDroidMachineId(sessionId);
    if (machineId) {
      this.mcpOAuthRelay.track(
        {
          sessionId,
          machineId,
          serverName: pending.serverName,
          state: pending.state,
        },
        pending.authUrl
      );
    }
    return openBrowser(pending.authUrl, { sensitive: true });
  }

  /**
   * The adapter's controller-event fan-in. RemoteComputerDaemonService
   * attaches each remote computer's controller here so remote events flow
   * through the same dispatch surface as local ones.
   */
  getControllerEvents(): ControllerEventAggregator {
    return this.controllerEvents;
  }

  // ============================================================================
  // Droids view
  // ============================================================================

  /** Null unless the Droids view is on and this is the TUI's own adapter. */
  private getDroidsView(): DroidsViewRegistry | null {
    if (this.transportMode !== 'parent' || !isDroidsViewEnabled()) {
      return null;
    }
    if (!this.droidsView) {
      this.droidsView = new DroidsViewRegistry({
        getSessionStateManager: () => this.getSsm(),
        reloadSession: (sessionId, machineId) =>
          this.reloadOpenSession(sessionId, machineId),
        isRemoteMachineConnected: (machineId) =>
          this.isRemoteMachineConnected(machineId),
        closeSession: (sessionId, machineId) =>
          this.closeSession(sessionId, toRemoteMachineId(machineId)),
        isForegroundSession: (sessionId) =>
          this.screenSwitches.isOnScreen(sessionId, () =>
            getSessionService().getCurrentSessionId()
          ),
        isDroidStopping: (sessionId) => this.isDroidStopping(sessionId),
        subscribeToArchiveState: (listener) => {
          const handler = (
            _machineId: string,
            params: DaemonSessionArchiveStateChangedNotificationParams
          ) => {
            // The view stops listing an archived droid, but the one on screen
            // must keep reaching its machine until it is closed.
            const remoteMachineId = this.getRemoteDroidMachineId(
              params.sessionId
            );
            if (
              params.archivedAt &&
              remoteMachineId &&
              getSessionService().getCurrentSessionId() === params.sessionId
            ) {
              this.remoteDerivedSessions.set(params.sessionId, remoteMachineId);
            }
            listener(params);
          };
          this.controllerEvents.on(
            DroidEvent.SessionArchiveStateChanged,
            handler
          );
          return () => {
            this.controllerEvents.off(
              DroidEvent.SessionArchiveStateChanged,
              handler
            );
          };
        },
      });
      this.droidsView.start();
    }
    return this.droidsView;
  }

  readonly subscribeToDroids = (listener: () => void): (() => void) =>
    this.getDroidsView()?.subscribe(listener) ?? noop;

  readonly getDroids = (): readonly Droid[] =>
    this.droidsView?.getSnapshot() ?? NO_DROIDS;

  /** Listed droids stay open when the user switches to another session. */
  ownsDroid(sessionId: string): boolean {
    return this.droidsView?.owns(sessionId) ?? false;
  }

  /**
   * Whether a session runs on another machine's daemon, even after the
   * Droids view forgot it. Other clients may be using it there.
   */
  isRemoteSession(sessionId: string): boolean {
    return this.findRemoteMachineId(sessionId) !== undefined;
  }

  /** The other machine a session runs on, or undefined for this machine. */
  findRemoteMachineId(sessionId: string): string | undefined {
    return (
      this.getRemoteDroidMachineId(sessionId) ??
      toRemoteMachineId(
        this.getSsm().getSessionManager(sessionId)?.getMachineId()
      )
    );
  }

  /**
   * Whether a session on the machine is readable without dialing it: the
   * local daemon, or another machine's daemon this TUI already connected.
   */
  isMachineConnected(machineId: string): boolean {
    return (
      machineId === LOCAL_MACHINE_ID || this.isRemoteMachineConnected(machineId)
    );
  }

  /** Records a Missions 2.0 participant on the machine that runs it. */
  registerMissionSession(sessionId: string, machineId: string): void {
    this.missionSessions.set(sessionId, machineId);
  }

  /**
   * Records a Missions 2.0 lead opened on this machine, so it keeps running
   * while the user switches to its agents and its prompts wait for it.
   */
  private registerLocalMissionLead(
    sessionId: string,
    tags: readonly SessionTag[] | null | undefined
  ): void {
    if (isMissionV2OrchestratorSession(tags ?? undefined)) {
      this.registerMissionSession(sessionId, LOCAL_MACHINE_ID);
    }
  }

  /**
   * Forgets participants that run on another machine and aren't loaded here,
   * such as one that failed to open. Participants on this machine stay, so
   * switching away from one, however it was opened, never closes it.
   */
  forgetMissionSessions(sessionIds: Iterable<string>): void {
    for (const sessionId of sessionIds) {
      if (!toRemoteMachineId(this.missionSessions.get(sessionId))) continue;
      if (
        this.getSsm().getSessionLoadState(sessionId) !==
        SessionLoadState.NotLoaded
      ) {
        continue;
      }
      this.missionSessions.delete(sessionId);
      this.joinedWithoutDroidsView.delete(sessionId);
    }
  }

  /**
   * Loads participants on another machine again once that machine is back,
   * as the Droids view does for its droids: a dropped connection unloads
   * their sessions, and an unloaded session gets no updates from its daemon.
   * Droids the view lists are left to it.
   */
  private resyncDroppedMissionSessions(): void {
    const ssm = this.getSsm();
    for (const [sessionId, machineId] of this.missionSessions) {
      const remoteMachineId = toRemoteMachineId(machineId);
      if (
        !remoteMachineId ||
        this.droidsView?.owns(sessionId) ||
        this.reloadingMissionSessions.has(sessionId) ||
        !ssm.getSessionManager(sessionId) ||
        ssm.getSessionLoadState(sessionId) !== SessionLoadState.NotLoaded ||
        !this.isRemoteMachineConnected(remoteMachineId)
      ) {
        continue;
      }
      this.reloadingMissionSessions.add(sessionId);
      void this.reloadOpenSession(sessionId, remoteMachineId)
        .catch((error: unknown) => {
          logWarn('[Daemon] Could not reload a mission session', {
            sessionId,
            machineId: remoteMachineId,
            cause: error,
          });
        })
        .finally(() => {
          this.reloadingMissionSessions.delete(sessionId);
        });
    }
  }

  private isRemoteMachineConnected(machineId: string): boolean {
    const manager = this.delegatedConnectionManager;
    return Boolean(
      manager?.hasMachine(machineId) &&
      manager.getDaemonConnection(machineId).isFullyConnected()
    );
  }

  /** A reconnect refreshes live sessions, but must not restart an idle worker. */
  private async reloadOpenSession(
    sessionId: string,
    machineId: string
  ): Promise<boolean | void> {
    const remoteMachineId = toRemoteMachineId(machineId);
    if (remoteMachineId) {
      const controller = this.getDelegatedController(
        sessionId,
        remoteMachineId
      );
      if (!controller) return;
      const opened = await controller.listOpenedSessions();
      if (!opened.some((session) => session.sessionId === sessionId))
        return false;
    }
    await this.loadSession({
      sessionId,
      machineId: remoteMachineId,
      sessionOriginHint: undefined,
      background: true,
    });
    return true;
  }

  /**
   * Whether a session stays open after the user switches away from it: a
   * listed droid, or one whose run outlives any switch.
   */
  keepsSessionOpen(sessionId: string): boolean {
    return this.ownsDroid(sessionId) || this.runsOnAfterSwitch(sessionId);
  }

  /**
   * Whether a session's run outlives any switch away from it: a session on
   * another machine, or a mission participant, which the user switches
   * between and which work with each other. A listed droid on this machine
   * stays open too, but leaving its conversation outside the Droids view
   * stops its run.
   */
  runsOnAfterSwitch(sessionId: string): boolean {
    return (
      this.isRemoteSession(sessionId) || this.missionSessions.has(sessionId)
    );
  }

  /** Prompts asked while nobody watched are shown when the session opens. */
  private replaysPendingPrompts(sessionId: string): boolean {
    return Boolean(
      this.droidsView?.owns(sessionId) || this.missionSessions.has(sessionId)
    );
  }

  getDroidParentSessionId(sessionId: string): string | undefined {
    return this.droidsView?.getParentSessionId(sessionId);
  }

  isDroidStopping(sessionId: string): boolean {
    return this.droidStops.has(sessionId);
  }

  /**
   * Queued messages an interrupt discards go back to the composer. On another
   * machine, another client may have interrupted, so only this TUI's own
   * interrupt restores them.
   */
  shouldRestoreDiscardedQueue(sessionId: string): boolean {
    return (
      !this.isRemoteSession(sessionId) ||
      this.remoteInterruptsInFlight.has(sessionId)
    );
  }

  /**
   * Whether a stop in flight discards the session's queue on purpose, so the
   * prompts it drains must not come back to a composer. One such stop is
   * enough: a stop that hands the queue back cannot undo another's discard.
   */
  stopDiscardsQueue(sessionId: string): boolean {
    for (const stop of this.droidStops.get(sessionId) ?? []) {
      if (!stop.handsBackQueue) return true;
    }
    return false;
  }

  /** Marks a user stop in flight; the returned function ends it. */
  startDroidStop(sessionId: string, stop: DroidStop): () => void {
    const entry = { ...stop };
    const stops = this.droidStops.get(sessionId) ?? new Set<DroidStop>();
    stops.add(entry);
    this.droidStops.set(sessionId, stops);
    this.droidsView?.publishStopping(sessionId);
    return () => {
      if (!stops.delete(entry)) return;
      if (stops.size === 0) this.droidStops.delete(sessionId);
      this.droidsView?.publishStopping(sessionId);
    };
  }

  /**
   * Archives a session through its machine's daemon, which owns archive state
   * and broadcasts every change as `DroidEvent.SessionArchiveStateChanged`.
   * Without `force`, the daemon refuses to archive a session that is still
   * working. `machineId` routes a droid the Droids view lists from another
   * client, which this TUI never loaded.
   */
  async archiveSession(
    sessionId: string,
    { force, machineId }: { force: boolean; machineId?: string }
  ): Promise<void> {
    const controller = await this.controllerForSession(sessionId, machineId);
    await controller.archiveSession(sessionId, { force });
  }

  /**
   * Restores an archived session through its machine's daemon, the mirror of
   * {@link archiveSession}. `machineId` routes a lead this TUI never loaded,
   * such as an archived mission on another computer.
   */
  async unarchiveSession(sessionId: string, machineId?: string): Promise<void> {
    const controller = await this.controllerForSession(sessionId, machineId);
    await controller.unarchiveSession(sessionId);
  }

  private trackDroid(
    sessionId: string,
    cwd: string | undefined,
    machineId: string,
    readSession: () => Parameters<typeof getDroidEligibility>[0]
  ): void {
    const registry = this.getDroidsView();
    if (
      registry &&
      cwd &&
      getDroidEligibility(readSession()) === DroidEligibility.Droid
    ) {
      registry.track(sessionId, cwd, machineId);
    }
  }

  /**
   * The machine of a droid the Droids view lists, of a mission participant,
   * or of a session a remote droid's daemon created, on another daemon.
   * Unlike the session cache, these keep it after eviction, so calls for the
   * session never fall back to the local daemon.
   */
  getRemoteDroidMachineId(sessionId: string): string | undefined {
    return toRemoteMachineId(
      this.droidsView?.getMachineId(sessionId) ??
        this.missionSessions.get(sessionId) ??
        this.remoteDerivedSessions.get(sessionId)
    );
  }

  /**
   * Reports the branch checked out at `cwd` on another machine, then each
   * switch while observed: the daemon watches the checkout's HEAD for as long
   * as the lease is renewed and announces switches as branch changes. `null`
   * is a detached HEAD; `undefined` is unknown, as on a daemon that predates
   * checkout metadata or for a folder outside a git checkout.
   */
  observeRemoteCheckoutBranch(
    machineId: string,
    cwd: string,
    onChange: (branch: string | null | undefined) => void
  ): () => void {
    const subscriptionId = `tui-remote-branch:${uuidv4()}`;
    let checkoutPath: string | undefined;
    let disposed = false;
    let inflight: Promise<void> | undefined;
    let branchEvents = 0;
    const getController = () =>
      this.delegatedConnectionManager?.hasMachine(machineId)
        ? this.delegatedConnectionManager.getDaemonConnection(machineId)
        : null;
    const readCheckout = async () => {
      const controller = getController();
      if (!controller?.isFullyConnected()) return;
      const branchEventsBefore = branchEvents;
      try {
        const { checkouts } = await controller.getCheckoutMetadata({
          subscriptionId,
          directories: [cwd],
        });
        if (disposed) return;
        const checkout = checkouts.find((entry) => entry.cwd === cwd);
        checkoutPath = checkout?.checkoutPath;
        if (!checkout?.checkoutPath) onChange(undefined);
        // A failed HEAD read keeps the branch last reported, and a switch
        // announced while the read was in flight is newer than its snapshot.
        else if (checkout.branchKnown && branchEvents === branchEventsBefore) {
          onChange(checkout.branch ?? null);
        }
      } catch (error) {
        // Renewals keep asking so an upgraded daemon is picked up on reconnect.
        if (DaemonClient.isUnsupportedMethodFailure(error)) return;
        logWarn('[Daemon] Could not read a remote checkout branch', {
          machineId,
          cause: error,
        });
      }
    };
    const read = () => {
      const pending = readCheckout().finally(() => {
        if (inflight === pending) inflight = undefined;
      });
      inflight = pending;
    };
    const onBranchChanged = (
      eventMachineId: string,
      params: DaemonWorktreeBranchChangedNotificationParams
    ) => {
      // Both paths come from the remote daemon; local case-folding rules
      // don't apply to its filesystem.
      if (
        eventMachineId === machineId &&
        params.checkoutPath === checkoutPath
      ) {
        branchEvents += 1;
        onChange(params.branch ?? null);
      }
    };
    this.controllerEvents.on(DroidEvent.WorktreeBranchChanged, onBranchChanged);
    const timer = setInterval(read, REMOTE_CHECKOUT_BRANCH_RENEW_MS);
    timer.unref();
    read();
    return () => {
      disposed = true;
      clearInterval(timer);
      this.controllerEvents.off(
        DroidEvent.WorktreeBranchChanged,
        onBranchChanged
      );
      const release = () => {
        const controller = getController();
        if (!controller?.isFullyConnected()) return;
        // The daemon also drops the lease once it goes unrenewed.
        controller
          .getCheckoutMetadata({ subscriptionId, directories: [] })
          .catch((error: unknown) => {
            logWarn('[Daemon] Could not release a remote checkout lease', {
              machineId,
              cause: error,
            });
          });
      };
      // A read still in flight would take the lease back after the release.
      if (inflight) void inflight.then(release);
      else release();
    };
  }

  getDroidCwd(sessionId: string): string | undefined {
    return (
      this.droidsView?.getCwd(sessionId) ??
      this.getSsm().getSessionManager(sessionId)?.getStore().getCwd() ??
      undefined
    );
  }

  getSessionPullRequest(sessionId: string): DroidPullRequest | null {
    return getDroidPullRequest(
      this.getSsm().getSessionManager(sessionId)?.getStore().getArtifacts()
    );
  }

  /**
   * Routes a session a remote droid's daemon just created from it to that
   * daemon, and lists it like the droid it came from when it is one.
   */
  private adoptRemoteDerivedSession(
    sourceSessionId: string,
    newSessionId: string,
    requestedTags?: Parameters<typeof getDroidEligibility>[0]['tags']
  ): void {
    const machineId = this.getRemoteDroidMachineId(sourceSessionId);
    if (!machineId || newSessionId === sourceSessionId) return;
    this.remoteDerivedSessions.set(newSessionId, machineId);
    const cwd = this.getDroidCwd(sourceSessionId);
    // The new session's tags reach the cache only once it loads, so a hidden
    // fork (/btw) is recognised by the tags it was requested with.
    this.trackDroid(newSessionId, cwd, machineId, () => ({
      tags:
        requestedTags ??
        this.getSsm().getSessionManager(newSessionId)?.getStore().getTags(),
    }));
  }

  /**
   * Lists a droid another client started on another machine, which the user
   * is opening from the Droids view; the caller then loads it there.
   */
  joinDroid(droid: Parameters<DroidsViewRegistry['join']>[0]): void {
    const registry = this.getDroidsView();
    if (registry) {
      registry.join(droid);
      return;
    }
    // Without the Droids view, a session listed on another machine, such as
    // a mission there, opens like a mission participant: on its machine.
    if (this.missionSessions.has(droid.sessionId)) return;
    this.missionSessions.set(droid.sessionId, droid.machineId);
    this.joinedWithoutDroidsView.add(droid.sessionId);
  }

  /** Drops a joined droid that didn't open, without closing its session. */
  forgetJoinedDroid(sessionId: string): void {
    this.droidsView?.forgetJoined(sessionId);
    if (this.joinedWithoutDroidsView.delete(sessionId)) {
      this.missionSessions.delete(sessionId);
    }
  }

  /**
   * Drops a droid whose computer was deleted, however it was listed, without
   * closing its session: a close would wait on the computer that is gone.
   */
  forgetDroidOnDeletedComputer(sessionId: string): void {
    this.droidsView?.forget(sessionId);
    if (this.joinedWithoutDroidsView.delete(sessionId)) {
      this.missionSessions.delete(sessionId);
    }
  }

  /**
   * Starts a droid from the Droids view composer: a new session with its
   * first message, without touching the foreground conversation. The send is
   * retried once with the same request and message ids, so a lost
   * acknowledgement can never start the task twice. If the retry also fails
   * without a definitive rejection, the message may already be running, so
   * the droid stays listed and open for the user to check. When both sends
   * are cancelled, the task was never sent, and the start fails.
   *
   * The droid is listed before `prepare` runs, so connecting to its machine
   * shows on its row; `prepare` returns settings that replace the requested
   * ones, such as the folder the machine resolved. With `keepFailedRow`, a
   * droid that doesn't start stays listed with the reason instead of being
   * dropped. `beforeSend` runs once the session is started, right before the
   * task is sent; throwing from it fails the start.
   */
  async submitIndependentDroid(
    initialization: Parameters<TuiDaemonAdapter['initializeTuiSession']>[0],
    message: Parameters<TuiDaemonAdapter['sendTuiMessage']>[0] & {
      messageId: string;
      requestId: string;
    },
    options: {
      prepare?: () => Promise<
        Partial<Parameters<TuiDaemonAdapter['initializeTuiSession']>[0]>
      >;
      keepFailedRow?: boolean;
      beforeSend?: () => void;
      onStartFailure?: () => Promise<void>;
      /**
       * The session was started ahead of its first message on the resolved
       * machine; it gets the droid's settings instead of being started.
       */
      preInitialized?: boolean;
    } = {}
  ): Promise<void> {
    const registry = this.getDroidsView();
    if (!registry) {
      throw new MetaError('The Droids view is not enabled');
    }
    const startedAt = performance.now();
    const { sessionId } = message;
    let resolved = initialization;
    let machineId = resolved.machineId ?? LOCAL_MACHINE_ID;
    registry.track(sessionId, initialization.cwd, machineId);
    registry.accept(sessionId, message.text);
    registry.setStarting(sessionId, true);
    // A session started ahead is already running, so any failure closes it.
    let initialized = options.preInitialized === true;
    let outcome = DroidStartOutcome.Started;
    try {
      const prepared = (await options.prepare?.()) ?? {};
      resolved = { ...initialization, ...prepared };
      machineId = resolved.machineId ?? LOCAL_MACHINE_ID;
      registry.setTarget(sessionId, resolved.cwd, machineId);
      if (options.preInitialized) {
        await this.adoptPreInitSession(sessionId, resolved);
      } else {
        await this.initializeTuiSession({
          ...resolved,
          sessionId,
        });
        initialized = true;
      }
      options.beforeSend?.();
      try {
        await this.sendTuiMessage(message);
      } catch (error) {
        if (TuiDaemonAdapter.isDefinitiveRejection(error)) throw error;
        try {
          await this.sendTuiMessage(message);
        } catch (retryError) {
          if (
            TuiDaemonAdapter.isDefinitiveRejection(retryError) ||
            // A send is cancelled only before its frame goes out.
            (error instanceof OperationCanceledError &&
              retryError instanceof OperationCanceledError)
          ) {
            throw retryError;
          }
          outcome = DroidStartOutcome.Unconfirmed;
          logWarn('[Daemon] Could not confirm a droid received its task', {
            sessionId,
            cause: retryError,
          });
        }
      }
    } catch (error) {
      outcome = TuiDaemonAdapter.getStartOutcome(error);
      if (initialized) {
        await this.closeSession(
          sessionId,
          toRemoteMachineId(resolved.machineId)
        ).catch((cause: unknown) => {
          logWarn('[Daemon] Could not close a droid that failed to start', {
            sessionId,
            cause,
          });
        });
      }
      let cleanupMessage: string | undefined;
      try {
        await options.onStartFailure?.();
      } catch (cleanupError) {
        cleanupMessage =
          cleanupError instanceof Error
            ? cleanupError.message
            : String(cleanupError);
        logWarn(
          '[Daemon] Could not clean up after a droid that failed to start',
          { sessionId, cause: cleanupError }
        );
      }
      if (options.keepFailedRow) {
        // Closing the session dropped the droid; list it again to keep its task.
        registry.track(sessionId, resolved.cwd, machineId);
        registry.accept(sessionId, message.text);
        registry.failStart(
          sessionId,
          cleanupMessage === undefined
            ? TuiDaemonAdapter.describeStartFailure(error)
            : {
                kind: DroidStartFailureKind.Error,
                message: `${error instanceof Error ? error.message : String(error)}\n${cleanupMessage}`,
                // What the cleanup left behind is still there to retry on.
                retryable: true,
              }
        );
      } else {
        registry.forget(sessionId);
      }
      // Thrown as it is: only the row reads both reasons as text.
      throw error;
    } finally {
      registry.setStarting(sessionId, false);
      Metrics.addToCounter(Metric.DROIDS_VIEW_DROID_START_COUNT, 1, {
        outcome,
        executionLocation:
          machineId === LOCAL_MACHINE_ID
            ? DroidExecutionLocation.Local
            : DroidExecutionLocation.Remote,
        worktree: resolved.worktree !== undefined,
        totalDurationMs: Math.round(performance.now() - startedAt),
      });
    }
  }

  /**
   * Gives a session started ahead of its first message the settings its
   * droid starts with, and counts it as a real session from then on.
   */
  private async adoptPreInitSession(
    sessionId: string,
    settings: Parameters<TuiDaemonAdapter['initializeTuiSession']>[0]
  ): Promise<void> {
    const snapshot = TuiDaemonAdapter.getInitialSettingsSnapshot(settings);
    const { missionSettings: _missionSettings, ...sessionSettings } = snapshot;
    await this.updateSessionSettings({ sessionId, ...sessionSettings });
    this.getSsm().clearSessionPreInit(sessionId);
    this.applyInitialSettingsToSessionStore(sessionId, snapshot);
  }

  private static getInitialSettingsSnapshot(
    settings: Parameters<TuiDaemonAdapter['initializeTuiSession']>[0]
  ): SessionSettingsStoreSnapshot {
    return {
      modelId: settings.modelId,
      reasoningEffort: settings.reasoningEffort,
      interactionMode: settings.interactionMode,
      autonomyLevel: settings.autonomyLevel,
      specModeModelId: settings.specModeModelId,
      specModeReasoningEffort: settings.specModeReasoningEffort,
      missionSettings: settings.missionSettings ?? null,
      compactionThresholdCheckEnabled: settings.compactionThresholdCheckEnabled,
    };
  }

  private static getStartOutcome(error: unknown): DroidStartOutcome {
    if (error instanceof DroidStartRefusedError) {
      return DroidStartOutcome.Refused;
    }
    return TuiDaemonAdapter.describeStartFailure(error).kind ===
      DroidStartFailureKind.Unreachable
      ? DroidStartOutcome.Unreachable
      : DroidStartOutcome.Error;
  }

  /** Drops a droid that didn't start; it has no session to close. */
  forgetFailedDroid(sessionId: string): void {
    this.droidsView?.forgetFailedStart(sessionId);
  }

  /**
   * A connection failure that retrying can fix is reported as unreachable:
   * the view names the machine, which is clearer than transport errors.
   */
  private static describeStartFailure(error: unknown): DroidStartFailure {
    const failed = (retryable: boolean): DroidStartFailure => ({
      kind: DroidStartFailureKind.Error,
      message: error instanceof Error ? error.message : String(error),
      retryable,
    });
    if (error instanceof DroidStartRefusedError) return failed(false);
    if (error instanceof ConnectionFailureError) {
      if (error.retryable) {
        return { kind: DroidStartFailureKind.Unreachable, retryable: true };
      }
      // The connection shouldn't retry by itself, but the limit frees up as
      // other sessions close, so the user may retry.
      return failed(
        error.reason === ConnectionFailureReason.ComputerSessionLimitExceeded
      );
    }
    return failed(!TuiDaemonAdapter.isDefinitiveRejection(error));
  }

  private static isDefinitiveRejection(error: unknown): boolean {
    return (
      error instanceof JsonRpcRequestError &&
      (error.error.code === JsonRpcErrorCode.INVALID_PARAMS ||
        error.error.code === JsonRpcErrorCode.AUTHENTICATION_ERROR)
    );
  }

  private createDaemonClient(config: FactoryDaemonConfig): DaemonClient {
    if (this.transportMode === 'ipc-child') {
      return new DaemonClient({
        machineType: MachineType.Local,
        requestTimeout: config.requestTimeout,
        transport: new IpcDaemonClientTransport(),
        getRequestAttribution: getClientRequestAttribution,
      });
    }

    if (this.daemonConnection) {
      // An agent's own client: never refused a start, so it has no admission.
      const connection = this.daemonConnection;
      const { client } = createSameProcessDaemonClient({
        connect: () =>
          Promise.resolve({
            connectionHandler: connection.connectionHandler,
            user: connection.user,
          }),
        requestTimeout: config.requestTimeout,
        connection: {
          caller: connection.caller,
          sourceSessionId: connection.sourceSessionId,
          tracingMetadata: connection.tracingMetadata,
          interactive: connection.interactive,
        },
      });
      return client;
    }

    const { client } = createSameProcessDaemonClient({
      connect: () => {
        this.sameProcessConnectionPromise ??= buildSameProcessDaemonConnection(
          'TUI'
        ).catch((error) => {
          this.sameProcessConnectionPromise = null;
          throw error;
        });
        return this.sameProcessConnectionPromise;
      },
      requestTimeout: config.requestTimeout,
      connection: getTuiSameProcessConnectionOptions(),
      admitRequest: admitUnlessGoingAway,
    });
    return client;
  }

  private applyLocalSettingsToDefaultSettingsStore(): void {
    try {
      const settingsService = getSettingsService();
      const { interactionMode, autonomyLevel } =
        resolveInteractionSettingsWithLegacyFallback(
          {
            interactionMode: settingsService.getInteractionMode(),
            autonomyLevel: settingsService.getAutonomyLevel(),
            autonomyMode: settingsService.getAutonomyMode(),
          },
          settingsService.getMaxAutonomyLevel()
        );
      applySettingsSnapshotToStore(this.getSsm().getDefaultSettingsStore(), {
        modelId: settingsService.getModel(),
        reasoningEffort: settingsService.getReasoningEffort(),
        interactionMode,
        autonomyLevel,
        specModeModelId: settingsService.hasSpecModeModel()
          ? settingsService.getSpecModeModel()
          : null,
        specModeReasoningEffort: settingsService.hasSpecModeModel()
          ? settingsService.getSpecModeReasoningEffort()
          : null,
        missionSettings: settingsService.getMissionModelSettings(),
        compactionThresholdCheckEnabled:
          settingsService.getDefaultCompactionThresholdCheckEnabled(),
      });
    } catch (error) {
      logWarn(
        '[Daemon] Failed to apply local settings to default settings store',
        { cause: error }
      );
    }
  }

  private syncDefaultSettingsStore(
    defaults: DaemonGetDefaultSettingsResult
  ): void {
    applySettingsSnapshotToStore(
      this.getSsm().getDefaultSettingsStore(),
      getStoreSettingsFromDaemonDefaults(defaults)
    );
  }

  private applyInitialSettingsToSessionStore(
    sessionId: string,
    settings: SessionSettingsStoreSnapshot
  ): void {
    const store = this.getSsm().getSessionManager(sessionId)?.getStore();
    if (store) {
      applySettingsSnapshotToStore(store, settings);
    }
  }

  hydrateLocalSessionState({
    sessionId,
    messages = [],
    cwd,
    uiRenderCutoffMessageId,
    workingState,
  }: HydrateLocalSessionStateParams): void {
    const ssm = this.getSsm();
    ssm.loadSession(sessionId, LOCAL_MACHINE_ID, messages, {
      cwd,
      ...(workingState !== undefined ? { workingState } : {}),
    });
    ssm
      .getSessionManager(sessionId)
      ?.setUiRenderCutoff(uiRenderCutoffMessageId ?? null);
    this.applyInitialSettingsToSessionStore(
      sessionId,
      getCurrentSessionSettingsSnapshot()
    );
  }

  private getSsm(): MultiSessionStateManager {
    return this.controller.getSessionStateManager();
  }

  /**
   * Ensure connected and authenticated.
   * Deduplicates concurrent calls — only one connection attempt at a time.
   */
  private async ensureConnected(): Promise<DaemonSessionController> {
    if (this.connected) {
      return this.controller;
    }

    if (!this.connectingPromise) {
      this.connectingPromise = traceStartupDaemonConnect(() =>
        this.openConnection()
      ).finally(() => {
        this.connectingPromise = null;
      });
    }
    return this.connectingPromise;
  }

  private async openConnection(): Promise<DaemonSessionController> {
    logInfo('[Daemon] TUI adapter opening in-process connection', {
      caller: this.caller,
    });

    const controller = this.controller;

    // Connect and authenticate
    await controller.attemptInitialConnection();

    // Bridge the local controller's aggregatable events into the shared
    // fan-in; the constructor-time subscriptions route them on to the
    // adapter's dispatch surface.
    this.unregisterLocalControllerEvents = this.controllerEvents.register(
      LOCAL_MACHINE_ID,
      controller,
      LOCAL_CONTROLLER_AGGREGATED_EVENTS
    );

    // Set up disconnect handler
    this.boundDisconnectHandler = (code: number, reason: string) => {
      this.getSsm().markSessionsNotLoadedForMachine(LOCAL_MACHINE_ID);
      for (const handler of this.disconnectHandlers) {
        try {
          handler(code, reason);
        } catch {
          // Ignore handler errors
        }
      }
    };
    controller.on('disconnected', this.boundDisconnectHandler);

    this.boundMissionWorkerStartedHandler = ({
      sessionId,
      workerSessionId,
    }) => {
      this.missionStateManager.associateWorkerWithParentMission(
        sessionId,
        workerSessionId
      );
    };
    controller.on(
      DroidEvent.MissionWorkerStarted,
      this.boundMissionWorkerStartedHandler
    );

    this.connected = true;

    // Replay any event registrations that were queued before connection.
    // This handles the case where useMultiSession registers event listeners
    // at mount time before the WebSocket controller has connected.
    if (this.pendingEventRegistrations.length > 0) {
      logInfo('[Daemon] Replaying pending event registrations after connect', {
        count: this.pendingEventRegistrations.length,
      });
      for (const { event, handler } of this.pendingEventRegistrations) {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (controller as any).on(event, handler);
      }
      this.pendingEventRegistrations = [];
    }

    logInfo('[Daemon] TUI adapter connected and authenticated', {
      caller: this.caller,
    });

    return controller;
  }

  /**
   * Close the connection and clean up resources. Runs synchronously; the
   * returned promise settles once the same-process daemon core (if any) has
   * finished shutting down, so exit paths can await child droid teardown.
   */
  close(): Promise<void> {
    this.getSsm().markSessionsNotLoadedForMachine(LOCAL_MACHINE_ID);
    logInfo('[Daemon] TUI adapter close() called', {
      caller: this.caller,
      isConnected: this.connected,
    });
    // Torn down at once: the exit hook runs this under a deadline, which a
    // switch still loading must not use up. Nothing shows after it lands.
    void this.screenSwitches.dispose();
    if (this.connected) {
      const controller = this.controller;
      this.unregisterLocalControllerEvents?.();
      this.unregisterLocalControllerEvents = null;
      if (this.boundDisconnectHandler) {
        controller.off('disconnected', this.boundDisconnectHandler);
        this.boundDisconnectHandler = null;
      }
      if (this.boundMissionWorkerStartedHandler) {
        controller.off(
          DroidEvent.MissionWorkerStarted,
          this.boundMissionWorkerStartedHandler
        );
        this.boundMissionWorkerStartedHandler = null;
      }
      controller.disconnect();
      this.connected = false;
    }
    this.unsubscribeSettings?.();
    this.unsubscribeSettings = null;
    const sameProcessShutdown = this.teardownSameProcessHandle();
    this.connectingPromise = null;
    this.pendingEventRegistrations = [];
    this.sessionNotificationHandlers.clear();
    this.sessionAskUserHandlers.clear();
    this.sessionPickOptionsHandlers.clear();
    this.externalPendingPermissions.clear();
    this.disconnectHandlers.clear();
    this.activeDaemonSessionIds.clear();
    for (const { timer } of this.remoteDroidReloads.values()) {
      clearTimeout(timer);
    }
    this.remoteDroidReloads.clear();
    this.remoteLoadResults.clear();
    this.mcpOAuthRelay.close();
    this.droidsView?.dispose();
    this.droidsView = null;
    this.delegatedConnectionManager = null;
    return sameProcessShutdown;
  }

  /**
   * The exit's close. It waits for the exit's turn cancellation, bounded by
   * that stage, in exactly one case: the exit's own interrupt
   * (`interruptSessionForExit`) joined the stopped session's in-flight load
   * on the local daemon and is still awaiting that load or its interrupt
   * RPC. Closing then would reject the load and shut the registry that
   * still has to admit its worker, or close a worker the registry does not
   * interrupt itself (one with a pending elicitation), so the interrupt could
   * never reach it. Everything else closes on schedule: an exit whose session
   * was already loaded (its interrupt left when the exit began), and any
   * other caller's interrupt, whatever it waits on.
   */
  async closeOnExit(): Promise<void> {
    if (this.exitInterruptHoldsClose) {
      await getShutdownCoordinator().waitForTurnCancellation();
    }
    await this.close();
  }

  private teardownSameProcessHandle(): Promise<void> {
    const pending = this.sameProcessConnectionPromise;
    this.sameProcessConnectionPromise = null;
    if (!pending) return Promise.resolve();
    // A build still in flight is shut down once it resolves, so a close()
    // that races startup does not leak the daemon core.
    return pending.then(
      (connection) => connection.shutdown(),
      () => {}
    );
  }

  /**
   * The worker acknowledges a second close at once while the first close's
   * SessionEnd hooks still run, and the daemon then tears the worker down
   * under them, so a session that is already closing is joined. The closes
   * in flight here are this TUI's; their SESSION_CLOSED is no other closer's.
   * A joiner asking for side-chat fork files to go that the joined close
   * keeps closes again once it settles; closing a closed session only runs
   * the cleanup asked for.
   */
  private async closeDaemonSession(
    sessionId: string,
    machineId?: string,
    options?: Parameters<DaemonSessionController['closeSession']>[1]
  ): Promise<DaemonSessionController> {
    const inFlight = this.daemonSessionCloses.get(sessionId);
    if (inFlight) {
      const controller = await inFlight.closing;
      if (!options?.deleteBtwForkFiles || inFlight.deletesForkFiles) {
        return controller;
      }
      return await this.closeDaemonSession(sessionId, machineId, options);
    }
    const closing = (async () => {
      const controller =
        this.getDelegatedController(sessionId, machineId) ??
        (await this.ensureConnected());
      await controller.closeSession(sessionId, options);
      return controller;
    })().finally(() => {
      this.daemonSessionCloses.delete(sessionId);
    });
    this.daemonSessionCloses.set(sessionId, {
      closing,
      deletesForkFiles: options?.deleteBtwForkFiles === true,
    });
    return await closing;
  }

  /**
   * Disconnect from the daemon. Alias for close() that matches
   * the DaemonSessionController.disconnect() API used by shutdownCoordinator.
   */
  disconnect(): Promise<void> {
    return this.close();
  }

  async closeActiveSessionsAndDisconnect(): Promise<void> {
    if (this.connected) {
      // Droids on other machines were never on this controller.
      const sessionIds = Array.from(this.activeDaemonSessionIds).filter(
        (sessionId) => !this.getRemoteDroidMachineId(sessionId)
      );
      await Promise.allSettled(
        sessionIds.map(async (sessionId) => {
          try {
            await this.closeDaemonSession(sessionId);
          } catch (error) {
            logWarn(
              '[Daemon] Failed to close session during authentication rotation',
              { sessionId, cause: error }
            );
          }
        })
      );
    }
    await this.close();
  }

  /**
   * Fan a session notification out to the handlers subscribed to its session.
   * Called for the local daemon's own notifications and by the remote-computer
   * service to surface notifications from delegated daemons through the same
   * pathway.
   */
  dispatchSessionNotification(params: {
    sessionId: string;
    notification: DaemonSessionNotificationParams['notification'];
  }): void {
    this.droidsView?.handleNotification(params.sessionId);
    const handlers = this.sessionNotificationHandlers.get(params.sessionId);
    if (handlers && handlers.size > 0) {
      for (const handler of handlers) {
        void Promise.resolve(handler(params.notification)).catch(() => {});
      }
    }
    // A close this TUI makes puts the session back itself, once settled. A
    // close reported from elsewhere puts back a session this host's ledger
    // runs as a Task child: a Task executor closing its child and another
    // client closing that child look the same here, so both are undone.
    if (
      params.notification.type ===
        DaemonSpecificNotificationType.SESSION_CLOSED &&
      !this.daemonSessionCloses.has(params.sessionId) &&
      readSubagentInvocation(params.sessionId) !== undefined
    ) {
      this.reopenIfOnScreen(params.sessionId);
    }
  }

  // A droid the view listed on another machine lost its listing with its
  // close, so its switch is readied by routing it there again.
  private reopenIfOnScreen(sessionId: string, remoteMachineId?: string): void {
    const archived =
      getSessionService().getCurrentSessionId() === sessionId &&
      getSessionService().getCurrentSessionArchivedAt() !== undefined;
    // The daemon no longer loads an archived session: it stays closed.
    if (archived) return;
    this.screenSwitches
      .sessionClosed(
        sessionId,
        remoteMachineId
          ? async () => {
              this.remoteDerivedSessions.set(sessionId, remoteMachineId);
              return true;
            }
          : undefined
      )
      .catch((error: unknown) => {
        logWarn('[Daemon] Could not put the closed session back on screen', {
          sessionId,
          cause: error,
        });
      });
  }

  /**
   * Subscribe to session notifications for a specific session.
   * Returns an unsubscribe function.
   */
  subscribeToSessionNotifications(
    sessionId: string,
    handler: SessionNotificationHandler
  ): () => void {
    const ownerScope = getAgentRuntimeScope();
    const boundHandler = bindAgentRuntimeScope(
      (notification: Parameters<SessionNotificationHandler>[0]) => {
        if (ownerScope && !ownerScope.isActive) return;
        return handler(notification);
      }
    );
    const handlers =
      this.sessionNotificationHandlers.get(sessionId) ?? new Set();
    handlers.add(boundHandler);
    this.sessionNotificationHandlers.set(sessionId, handlers);

    return () => {
      const existingHandlers = this.sessionNotificationHandlers.get(sessionId);
      if (!existingHandlers) {
        return;
      }
      existingHandlers.delete(boundHandler);
      if (existingHandlers.size === 0) {
        this.sessionNotificationHandlers.delete(sessionId);
      }
    };
  }

  /**
   * Surface a permission request from a delegated daemon (remote-computer
   * subagent) through the local controller's per-session fan-out, so it
   * reaches the same TUI handlers as local requests. Responses route back to
   * the owning daemon via the session's machine ownership in the shared
   * MultiSessionStateManager.
   */
  dispatchPermissionRequest(permission: PendingPermission): void {
    // The shared prompt stores already fan locally-owned prompts out through
    // the local controller's per-session subscribers, so relaying such a
    // prompt again would double-fire subscriber side effects (e.g. the
    // interactive-prompt bell). Only relay prompts this machine does not own.
    if (this.controller.machineOwnsPrompt(permission)) {
      return;
    }
    // External relay callers are not guaranteed to have inserted the prompt
    // into this adapter's shared store. Keep a replay record so a surface that
    // subscribes after this dispatch can still see the request.
    this.externalPendingPermissions.set(permission.requestId, permission);
    this.controller.dispatchExternalPermissionRequest(permission);
  }

  /**
   * Fan a pending AskUser request out to the handlers subscribed to its
   * session, auto-cancelling when no handler exists. Called for the local
   * daemon's own requests and by the remote-computer service for delegated
   * daemons.
   */
  dispatchAskUserRequest(request: DaemonPendingAskUserRequest): void {
    const handlers = this.sessionAskUserHandlers.get(request.sessionId);
    if (handlers && handlers.size > 0) {
      for (const handler of handlers) {
        void Promise.resolve(handler(request)).catch(() => {});
      }
    } else if (this.hasOwnSurface(request.sessionId)) {
      logInfo(
        '[Daemon] Leaving ask-user request pending for a session with its own surface (no local handler)',
        { requestId: request.requestId, sessionId: request.sessionId }
      );
    } else if (this.leavesDroidPromptPending(request.sessionId)) {
      logInfo(
        '[Daemon] Leaving droid ask-user request pending (no local handler)',
        { requestId: request.requestId, sessionId: request.sessionId }
      );
    } else if (!this.hasLoadedSession(request.sessionId)) {
      logInfo(
        '[Daemon] Leaving ask-user request pending for a session not loaded here (no local handler)',
        { requestId: request.requestId, sessionId: request.sessionId }
      );
    } else if (request.blocking === false) {
      // The agent never waits on a queued set, and a cancel would record the
      // user dismissing it.
      logInfo(
        '[Daemon] Leaving queued ask-user request pending (no local handler)',
        { requestId: request.requestId, sessionId: request.sessionId }
      );
    } else {
      // No handler registered for this session — auto-cancel so the
      // requesting session is not blocked forever. This covers worker
      // sessions whose AskUser requests are forwarded via IPC from the
      // daemon but whose orchestrator TUI never subscribes.
      logWarn('[Daemon] Auto-cancelling ask-user request (no handler)', {
        requestId: request.requestId,
        sessionId: request.sessionId,
      });
      void this.respondToAskUser({
        requestId: request.requestId,
        sessionId: request.sessionId,
        result: { cancelled: true, answers: [] },
      }).catch(() => {});
    }
  }

  /**
   * Whether the session has its own surface (its chat in the desktop or an
   * attached terminal): a Missions 2.0 participant, or a session a top-level
   * session started for the user. An adapter inside another session only
   * loaded this one to start or message it, so answering a prompt here would
   * cancel it before that surface shows it.
   */
  private hasOwnSurface(sessionId: string): boolean {
    const tags =
      this.getSsm().getSessionManager(sessionId)?.getStore().getTags() ??
      undefined;
    return (
      getMissionV2SessionTagPointer(tags) !== undefined ||
      getStartedByTopLevelSessionId(tags ?? []) !== undefined
    );
  }

  /**
   * Whether an unanswered prompt from a session with no subscriber stays
   * pending. A droid running in the background asked: the Droids view lists
   * it in Needs attention and the prompt is shown when the user opens it. A
   * mission participant's prompt waits the same way until it opens. On
   * another machine, other clients may answer it, so it is never cancelled
   * from here.
   */
  private leavesDroidPromptPending(sessionId: string): boolean {
    return Boolean(
      (this.droidsView?.owns(sessionId) &&
        this.droidsView.getParentSessionId(sessionId) === undefined) ||
      this.missionSessions.has(sessionId) ||
      this.getRemoteDroidMachineId(sessionId)
    );
  }

  /**
   * Whether this process has finished loading the session, so the checks
   * above could read its tags and ownership. The daemon re-dispatches a
   * session's pending prompts to a connection the moment it becomes a
   * listener, which is inside this process's own load_session call and
   * before the result that carries the session's tags; a prompt that arrives
   * then, or for a session this process never loaded, cannot be classified.
   * Cancelling is irreversible and the surface that owns the session is a
   * listener too, so such a prompt is left pending rather than answered. The
   * load result's snapshot restore dispatches the same prompt again once the
   * session is loaded, so classification is deferred, not skipped.
   */
  private hasLoadedSession(sessionId: string): boolean {
    return (
      this.getSsm().getSessionLoadState(sessionId) === SessionLoadState.Loaded
    );
  }

  /**
   * Fan a pending picker request out to its session's handlers, cancelling
   * when none is registered (and no droid keeps it pending) so the requesting
   * session never hangs.
   */
  dispatchPickOptionsRequest(request: DaemonPendingPickOptionsRequest): void {
    const { requestId, sessionId } = request;
    const handlers = this.sessionPickOptionsHandlers.get(sessionId);
    if (handlers && handlers.size > 0) {
      for (const handler of handlers) {
        // A throwing handler leaves the request pending; the daemon-side
        // store still holds it, so a later subscriber (or reconnect) can
        // pick it up. Log so the hang is diagnosable.
        void Promise.resolve(handler(request)).catch((error: unknown) => {
          logError('[Daemon] Pick-options handler failed', {
            error,
            requestId,
            sessionId,
          });
        });
      }
    } else if (this.hasOwnSurface(sessionId)) {
      logInfo(
        '[Daemon] Leaving pick-options request pending for a session with its own surface (no local handler)',
        { requestId, sessionId }
      );
    } else if (this.leavesDroidPromptPending(sessionId)) {
      logInfo(
        '[Daemon] Leaving droid pick-options request pending (no local handler)',
        { requestId, sessionId }
      );
    } else if (!this.hasLoadedSession(sessionId)) {
      logInfo(
        '[Daemon] Leaving pick-options request pending for a session not loaded here (no local handler)',
        { requestId, sessionId }
      );
    } else {
      logWarn('[Daemon] Auto-cancelling pick-options request (no handler)', {
        requestId,
        sessionId,
      });
      void this.respondToPickOptions({
        requestId,
        sessionId,
        result: { cancelled: true, selectedIds: [] },
      }).catch((error: unknown) => {
        logError('[Daemon] Failed to auto-cancel pick-options', {
          error,
          requestId,
          sessionId,
        });
      });
    }
  }

  /**
   * Share the remote connection owner for session routing and machine-wide
   * refreshes. Unlike the session-state cache, its inventory survives session
   * eviction. The latest registration wins; returns an unregister function.
   */
  setDelegatedConnectionManager(
    manager: DelegatedConnectionManager | null
  ): () => void {
    this.delegatedConnectionManager = manager;
    return () => {
      if (this.delegatedConnectionManager === manager) {
        this.delegatedConnectionManager = null;
      }
    };
  }

  /** Called whenever a remote computer's connection may have changed. */
  handleRemoteConnectionsChanged(): void {
    // A disconnect doesn't mark loaded sessions NotLoaded, and notifications
    // sent while it lasted are lost.
    for (const snapshot of this.remoteLoadResults.values()) {
      if (
        snapshot.liveMachineId &&
        !this.isRemoteMachineConnected(snapshot.liveMachineId)
      ) {
        snapshot.liveMachineId = null;
      }
    }
    this.droidsView?.resyncDroppedDroids();
    this.resyncDroppedMissionSessions();
  }

  /**
   * Resolve the delegated controller for a session owned by another machine's
   * daemon, or null when the session is local (or its owner is unknown, which
   * preserves the local-daemon fallback).
   */
  private getDelegatedController(
    sessionId: string,
    explicitMachineId?: string
  ): DaemonSessionController | null {
    const knownMachineId =
      explicitMachineId ?? this.getRemoteDroidMachineId(sessionId);
    const machineId =
      knownMachineId ??
      this.getSsm().getSessionManager(sessionId)?.getMachineId();
    if (!machineId || machineId === LOCAL_MACHINE_ID) {
      return null;
    }
    const controller = this.delegatedConnectionManager?.hasMachine(machineId)
      ? this.delegatedConnectionManager.getDaemonConnection(machineId)
      : null;
    if (knownMachineId && !controller) {
      throw new MetaError('Remote session machine is not connected', {
        sessionId,
        machineId,
      });
    }
    return controller;
  }

  /**
   * The controller for a session's per-session calls. Only droids the Droids
   * view lists and mission participants on another machine go there; every
   * other session keeps the local daemon. `explicitMachineId` routes a droid
   * the view lists from another client.
   */
  private async controllerForSession(
    sessionId: string,
    explicitMachineId?: string,
    foreground = false
  ): Promise<DaemonSessionController> {
    if (foreground) {
      const readiness = this.ensureRemoteSessionReady(
        sessionId,
        explicitMachineId
      );
      if (readiness) await readiness;
    }
    const machineId =
      explicitMachineId ?? this.getRemoteDroidMachineId(sessionId);
    return (
      (machineId && this.getDelegatedController(sessionId, machineId)) ||
      (await this.ensureConnected())
    );
  }

  /** Foreground actions share inventory policy; passive reads never wake machines. */
  ensureRemoteSessionReady(
    sessionId: string,
    explicitMachineId?: string
  ): Promise<void> | undefined {
    const machineId =
      explicitMachineId ?? this.getRemoteDroidMachineId(sessionId);
    const inventory = this.machineInventory;
    // Without an inventory (droid exec) nothing can redial, so a link is
    // never probed or dropped here.
    if (!machineId || machineId === LOCAL_MACHINE_ID || !inventory) {
      return undefined;
    }
    if (!this.isRemoteMachineConnected(machineId)) {
      return inventory.ensureReady(machineId);
    }
    return this.isRemoteLinkQuiet(machineId)
      ? this.verifyRemoteLink(machineId, inventory)
      : undefined;
  }

  private isRemoteLinkQuiet(machineId: string): boolean {
    const lastInboundAt = this.delegatedConnectionManager
      ?.getDaemonConnection(machineId)
      .getLinkHealth().lastInboundAt;
    return (
      lastInboundAt === undefined ||
      Date.now() - lastInboundAt >= REMOTE_LINK_QUIET_MS
    );
  }

  /**
   * Asks the remote daemon for proof of life. A link that cannot answer is
   * dropped, which marks its sessions for reload, and redialed, so the action
   * runs on a live connection instead of timing out on a dead one.
   */
  private verifyRemoteLink(
    machineId: string,
    inventory: Pick<MachineInventory, 'ensureReady'>
  ): Promise<void> {
    const inFlight = this.remoteLinkChecks.get(machineId);
    if (inFlight) return inFlight;
    const check = this.reconnectUnresponsiveLink(machineId, inventory).finally(
      () => {
        this.remoteLinkChecks.delete(machineId);
      }
    );
    this.remoteLinkChecks.set(machineId, check);
    return check;
  }

  private async reconnectUnresponsiveLink(
    machineId: string,
    inventory: Pick<MachineInventory, 'ensureReady'>
  ): Promise<void> {
    const manager = this.delegatedConnectionManager;
    if (!manager) return;
    if (await manager.dropIfUnresponsive(machineId)) {
      await inventory.ensureReady(machineId);
    }
  }

  /**
   * Subscribe to permission requests for a specific session. Delegates to the
   * daemon controller, which owns the subagent fan-out (a child Task's prompt
   * surfaces on both the child and its parent via `associatedSessionIds`).
   * Returns an unsubscribe function.
   */
  subscribeToPermissionRequests(
    sessionId: string,
    handler: PermissionRequestHandler
  ): () => void {
    const unsubscribe = this.controller.subscribeToPermissionRequests(
      sessionId,
      handler
    );
    const replay = (permission: PendingPermission): void => {
      void Promise.resolve(handler(permission)).catch((error) => {
        logWarn('[Daemon] Permission replay handler failed', {
          requestId: permission.requestId,
          sessionId,
          cause: error,
        });
      });
    };
    // Replay machine-owned pending permissions from the shared store. Their
    // original emission only reached the handlers subscribed at that moment,
    // and dispatchPermissionRequest skips the external replay map for prompts
    // this machine owns, so a surface subscribing later (a parent returning to
    // its session, or a remounted consumer) would otherwise never see them.
    const replayedRequestIds = new Set<string>();
    for (const permission of this.controller.getPendingPermissionsForSession(
      sessionId
    )) {
      replayedRequestIds.add(permission.requestId);
      replay(permission);
    }
    // Replay pending external permissions not present in this machine's
    // shared store, deduped against the store replay above.
    for (const permission of this.externalPendingPermissions.values()) {
      if (replayedRequestIds.has(permission.requestId)) {
        continue;
      }
      const associatedSessionIds =
        permission.associatedSessionIds.length > 0
          ? permission.associatedSessionIds
          : [permission.sessionId];
      if (associatedSessionIds.includes(sessionId)) {
        replay(permission);
      }
    }
    return unsubscribe;
  }

  /**
   * Subscribe to AskUser requests for a specific session.
   * Returns an unsubscribe function.
   */
  subscribeToAskUserRequests(
    sessionId: string,
    handler: AskUserRequestHandler
  ): () => void {
    const handlers = this.sessionAskUserHandlers.get(sessionId) ?? new Set();
    handlers.add(handler);
    this.sessionAskUserHandlers.set(sessionId, handlers);
    // Questions a droid asked while nobody was subscribed stay pending (see
    // dispatchAskUserRequest); show them when the user opens the droid.
    if (this.replaysPendingPrompts(sessionId)) {
      for (const request of this.getSsm().getPendingAskUserRequestsForSession(
        sessionId
      )) {
        void Promise.resolve(handler(request)).catch((error: unknown) => {
          logWarn('[Daemon] AskUser replay failed', {
            requestId: request.requestId,
            sessionId,
            cause: error,
          });
        });
      }
    }

    return () => {
      const existingHandlers = this.sessionAskUserHandlers.get(sessionId);
      if (!existingHandlers) return;
      existingHandlers.delete(handler);
      if (existingHandlers.size === 0) {
        this.sessionAskUserHandlers.delete(sessionId);
      }
    };
  }

  /**
   * Subscribe to picker requests for a specific session.
   * Returns an unsubscribe function.
   */
  subscribeToPickOptionsRequests(
    sessionId: string,
    handler: PickOptionsRequestHandler
  ): () => void {
    const handlers =
      this.sessionPickOptionsHandlers.get(sessionId) ?? new Set();
    handlers.add(handler);
    this.sessionPickOptionsHandlers.set(sessionId, handlers);
    // Pickers a droid opened while nobody was subscribed stay pending (see
    // dispatchPickOptionsRequest); show them when the user opens the droid.
    if (this.replaysPendingPrompts(sessionId)) {
      for (const request of this.getSsm().pickOptionsRequests.getPendingPickOptionsRequestsForSession(
        sessionId
      )) {
        void Promise.resolve(handler(request)).catch((error: unknown) => {
          logWarn('[Daemon] Pick-options replay failed', {
            requestId: request.requestId,
            sessionId,
            cause: error,
          });
        });
      }
    }

    return () => {
      const existingHandlers = this.sessionPickOptionsHandlers.get(sessionId);
      if (!existingHandlers) return;
      existingHandlers.delete(handler);
      if (existingHandlers.size === 0) {
        this.sessionPickOptionsHandlers.delete(sessionId);
      }
    };
  }

  /**
   * Subscribe to daemon disconnect events.
   * Returns an unsubscribe function.
   */
  onDisconnect(handler: DisconnectHandler): () => void {
    this.disconnectHandlers.add(handler);
    return () => {
      this.disconnectHandlers.delete(handler);
    };
  }

  /**
   * Spawn a worker session via the daemon.
   * Maps to DaemonSessionController.initializeSession() with worker params.
   */
  async spawnWorkerSession(params: {
    cwd: string;
    baseSessionId: string;
    modelId?: string;
    autonomyLevel?: AutonomyLevel;
    interactionMode?: DroidInteractionMode;
    reasoningEffort?: ReasoningEffort;
    inactivityTimeoutMs?: number;
    runtimeSettingsPath?: string;
    tags?: Array<{ name: string; metadata?: Record<string, string> }>;
  }): Promise<string> {
    const { sessionId } = await this.initializeSession({
      cwd: params.cwd,
      modelId: params.modelId,
      autonomyLevel: params.autonomyLevel,
      interactionMode: params.interactionMode,
      reasoningEffort: params.reasoningEffort,
      inactivityTimeoutMs: params.inactivityTimeoutMs,
      runtimeSettingsPath: params.runtimeSettingsPath,
      tags: upsertMissionSessionTag(params.tags, {
        role: DecompSessionType.Worker,
        missionId: params.baseSessionId,
      }),
      autoRejectPermissionRequests: true,
      ...(getSessionService().areBuiltinSkillsDisabled()
        ? { disableBuiltinSkills: true }
        : {}),
      sessionOriginHint: undefined,
      sessionSource: getSessionService().getSessionSource(),
      sessionLocation: getSessionService().getSessionLocation(),
    });
    this.missionStateManager.associateSessionWithMission(
      sessionId,
      params.baseSessionId
    );
    return sessionId;
  }

  async initializeSession(
    params: Omit<
      Parameters<DaemonSessionController['initializeSession']>[0],
      'token' | 'machineId'
    >
  ): Promise<InitializeSessionResult> {
    const controller = await this.ensureConnected();
    const token = await getAuthTokenOrThrow(getRuntimeAuthConfig());

    const sessionId = params.sessionId ?? uuidv4();
    if (params.structuredOutputFormat) {
      assertValidStructuredOutputFormat(params.structuredOutputFormat);
    }
    const sessionStateManager = controller.getSessionStateManager();
    sessionStateManager.markSessionLoading(sessionId, LOCAL_MACHINE_ID);
    let result: InitializeSessionResult;
    try {
      result = await controller.initializeSession({
        ...params,
        token,
        machineId: LOCAL_MACHINE_ID,
        sessionId,
      });
    } catch (error) {
      sessionStateManager.removeSession(sessionId);
      throw error;
    }

    this.activeDaemonSessionIds.add(result.sessionId);
    return result;
  }

  /**
   * Send a user message to a session. A `beforeDispatch` that returns false
   * withdraws it and rejects with `OperationCanceledError`; see
   * {@link DispatchAdmission}. `onDispatch` runs as the message is sent.
   */
  async addUserMessage(
    params: DispatchAdmission & {
      onDispatch?: () => void;
      sessionId: string;
      messageId?: string;
      requestId?: string;
      text: string;
      content?: UserMessageContentBlock[];
      images?: ImageAttachment[];
      imagePaths?: string[];
      queuePlacement?: QueuePlacement;
      role?: MessageRole;
      visibility?: MessageVisibility;
      /** Mission peer that authored the message; absent for the human. */
      sender?: MessageSender;
      /** Person a Task child's prompt is attributed to; see AddUserMessage. */
      author?: MessageAuthor;
    }
  ): Promise<void> {
    await this.sendTuiMessage(params);
  }

  async resolveQueuedUserMessage(
    params: { sessionId: string } & ResolveQueuedUserMessageParams
  ): Promise<void> {
    const controller = await this.controllerForSession(params.sessionId);
    const { sessionId, ...resolveParams } = params;
    await this.ensureSessionLoaded(controller, sessionId);
    await controller.resolveQueuedUserMessage(sessionId, resolveParams);
  }

  /** Live sessions on the local daemon, or on a remote machine's daemon. */
  async listOpenedSessions(
    machineId?: string
  ): Promise<DaemonOpenedSessionInfo[]> {
    const controller = await this.controllerForMachine(machineId);
    return await controller.listOpenedSessions();
  }

  /** Authoritative active process membership for Task recovery. */
  async listOpenedSessionIds(): Promise<string[]> {
    return (await this.listOpenedSessions()).map(
      (session) => session.sessionId
    );
  }

  /**
   * Interrupt a running session. Sessions owned by another machine's daemon
   * (remote-computer subagents) are routed to that machine's controller.
   */
  interruptSession(sessionId: string, machineId?: string): Promise<void> {
    return this.interrupt(sessionId, machineId, false);
  }

  /**
   * The exit's interrupt of the session it stops. It is the one interrupt
   * `closeOnExit` holds the exit's daemon close for: when it joins that
   * session's in-flight load on the local daemon, the close waits for this
   * whole interrupt, its load join, its interrupt RPC, and the turn
   * completion it waits for after them, bounded by the turn-cancellation
   * stage. It waits whenever `exitInterruptHoldsClose` is still set as the
   * close begins; that flag is cleared once the interrupt RPC settles, so an
   * exit whose RPC already answered closes on schedule, as an already loaded
   * session does.
   */
  interruptSessionForExit(sessionId: string): Promise<void> {
    return this.interrupt(sessionId, undefined, true);
  }

  private async interrupt(
    sessionId: string,
    machineId: string | undefined,
    forExit: boolean
  ): Promise<void> {
    const delegatedController = this.getDelegatedController(
      sessionId,
      machineId
    );
    const controller = delegatedController ?? (await this.ensureConnected());
    // The daemon drains the queue before it answers the interrupt, so the
    // discard notification arrives while this is set.
    if (delegatedController) this.remoteInterruptsInFlight.add(sessionId);
    // An interrupt before an in-flight load finishes can miss the worker.
    // Join only an existing load; cancellation must never start one.
    const joinsLoad = controller.isSessionLoadInFlight(sessionId);
    const holdsExitClose = joinsLoad && forExit && !delegatedController;
    if (holdsExitClose) this.exitInterruptHoldsClose = true;
    let turnCompletion: (() => Promise<void>) | undefined;
    let unsubscribe: (() => void) | undefined;
    try {
      try {
        if (joinsLoad) {
          try {
            await controller.ensureSessionLoaded(sessionId);
          } catch (error) {
            if (error instanceof OperationCanceledError) return;
            throw error;
          }
        }
        const sessionManager = controller
          .getSessionStateManager()
          .getSessionManager(sessionId);
        if (
          sessionManager?.getDroidWorkingState() !== undefined &&
          sessionManager.getDroidWorkingState() !== DroidWorkingState.Idle
        ) {
          const turnCompleted = Promise.withResolvers<void>();
          unsubscribe = this.subscribeToSessionNotifications(
            sessionId,
            (notification) => {
              if (
                (notification.type ===
                  SessionNotificationType.DROID_WORKING_STATE_CHANGED &&
                  notification.newState === DroidWorkingState.Idle) ||
                notification.type ===
                  DaemonSpecificNotificationType.SESSION_PROCESS_EXITED
              ) {
                turnCompleted.resolve();
              }
            }
          );
          turnCompletion = () =>
            sessionManager.getDroidWorkingState() === DroidWorkingState.Idle
              ? Promise.resolve()
              : turnCompleted.promise;
        }
        await controller.interruptSession(sessionId);
      } finally {
        if (holdsExitClose) this.exitInterruptHoldsClose = false;
      }
      // The child droid acknowledges an interactive interrupt promptly, while
      // durable tool cleanup continues. Keep this public adapter's historical
      // contract stronger by also waiting for the turn to end: callers may
      // treat this method's settlement as the safe boundary for a follow-up
      // prompt, rewind, compaction, or session replacement.
      await turnCompletion?.();
    } finally {
      unsubscribe?.();
      if (delegatedController) this.remoteInterruptsInFlight.delete(sessionId);
    }
  }

  /**
   * Close a session. Used to terminate a worker session cleanly, or to
   * release the previous session when the TUI switches to a new one.
   *
   * In addition to the daemon RPC, this removes the session's state from
   * the client-side MultiSessionStateManager so we don't retain store data
   * for a session whose daemon-side process has been terminated.
   *
   * Sessions owned by another machine's daemon are routed to that machine's
   * controller; the state cleanup below applies to them too since all
   * controllers share the MultiSessionStateManager.
   */
  async closeSession(
    sessionId: string,
    machineId?: string,
    options?: Parameters<DaemonSessionController['closeSession']>[1]
  ): Promise<void> {
    const remoteMachineId =
      toRemoteMachineId(machineId) ?? this.getRemoteDroidMachineId(sessionId);
    // A load already in flight can't be stopped; the reload closes the
    // session again once it lands.
    const reload = this.remoteDroidReloads.get(sessionId);
    if (reload?.running) reload.closedWhileRunning = true;
    // A queued retry would load the session again after its parent stopped it.
    this.forgetRemoteDroidSnapshot(sessionId);
    const controller = await this.closeDaemonSession(
      sessionId,
      machineId,
      options
    );
    this.activeDaemonSessionIds.delete(sessionId);
    this.droidsView?.forget(sessionId);
    this.remoteDerivedSessions.delete(sessionId);
    // Release the session's captured chat-prefix snapshot so LocalSignals
    // reuse state cannot outlive the session (bounds the per-session store).
    clearChatPrefixSnapshot(sessionId);
    // A closed session can never resolve its pending prompts; drop them so
    // they are not replayed to later subscribers.
    for (const [requestId, permission] of this.externalPendingPermissions) {
      if (permission.sessionId === sessionId) {
        this.externalPendingPermissions.delete(requestId);
      }
    }
    // this is only relevant for tui, since switching between sessions frequently
    // is not an expected behavior
    try {
      controller.getSessionStateManager().removeSession(sessionId);
    } catch (err) {
      logWarn('[Daemon] Failed to remove session from SSM', {
        sessionId,
        cause: err instanceof Error ? err.message : String(err),
      });
    }
    this.reopenIfOnScreen(sessionId, remoteMachineId);
  }

  /**
   * Adapter-level guard for the in-process transport.
   *
   * `DaemonSessionController` registers a `beforeRequest` hook on
   * `DaemonClient`; this adapter-level guard keeps direct adapter calls
   * consistent across parent and ipc-child modes.
   */
  private async ensureSessionLoaded(
    controller: DaemonSessionController,
    sessionId: string,
    beforeDispatch?: DispatchAdmission['beforeDispatch']
  ): Promise<void> {
    await (beforeDispatch
      ? controller.ensureSessionLoaded(sessionId, { beforeDispatch })
      : controller.ensureSessionLoaded(sessionId));
    this.activeDaemonSessionIds.add(sessionId);
  }

  /**
   * Load an existing session. A `beforeDispatch` is asked again before each
   * load RPC, retries included, because a load can resume tools; see
   * {@link DispatchAdmission}.
   */
  async loadSession(
    params: DispatchAdmission & {
      sessionId: string;
      machineId?: string;
      agentTurnOutcomeTurnId?: string;
      loadAllMessages?: boolean;
      skipPermissionsUnsafe?: boolean;
      runtimeSettingsPath?: string;
      autoRejectPermissionRequests?: boolean;
      disableBuiltinSkills?: boolean;
      structuredOutputFormat?: OutputFormat | null;
      sessionOriginHint?: SessionOrigin;
      sessionSource?: SessionSource;
      sessionLocation?: SessionLocation;
      /** Passive reloads must not wake a computer. */
      background?: boolean;
    }
  ): Promise<LoadSessionResult> {
    try {
      return await this.loadSessionOnce(params);
    } catch (error) {
      const machineId =
        toRemoteMachineId(params.machineId) ??
        this.getRemoteDroidMachineId(params.sessionId);
      if (
        params.background ||
        error instanceof OperationCanceledError ||
        error instanceof MachineReadinessError ||
        !machineId ||
        !this.isConnectionLossFailure(error, machineId)
      )
        throw error;
      // Only loading is retried. A user message has not been dispatched yet.
      return this.loadSessionOnce(params);
    }
  }

  private async loadSessionOnce(
    params: Parameters<TuiDaemonAdapter['loadSession']>[0]
  ): Promise<LoadSessionResult> {
    if (!params.background) {
      const readiness = this.ensureRemoteSessionReady(
        params.sessionId,
        params.machineId
      );
      if (readiness) await readiness;
    }
    const delegatedController = this.getDelegatedController(
      params.sessionId,
      params.machineId
    );
    const controller = delegatedController ?? (await this.ensureConnected());
    if (params.structuredOutputFormat) {
      assertValidStructuredOutputFormat(params.structuredOutputFormat);
    }
    const disableBuiltinSkills =
      params.disableBuiltinSkills ??
      (getSessionService().areBuiltinSkillsDisabled() ? true : undefined);
    // The session's daemon takes its redirect URI from each load; carrying
    // this machine's on every remote load keeps it current across new
    // controllers and a rebound port.
    const mcpOAuthCallbackUri = delegatedController
      ? await this.mcpOAuthRelay.getCallbackUri()
      : undefined;
    const {
      machineId: _machineId,
      background: _background,
      beforeDispatch,
      ...loadParams
    } = params;
    if (beforeDispatch && !beforeDispatch()) {
      throw new OperationCanceledError('loadSession');
    }
    const result = await controller.loadSession({
      ...loadParams,
      ...(beforeDispatch && { beforeDispatch }),
      sessionId: params.sessionId,
      ...(params.agentTurnOutcomeTurnId && {
        agentTurnOutcomeTurnId: params.agentTurnOutcomeTurnId,
      }),
      ...(params.loadAllMessages !== undefined && {
        loadAllMessages: params.loadAllMessages,
      }),
      skipPermissionsUnsafe: params.skipPermissionsUnsafe,
      runtimeSettingsPath: params.runtimeSettingsPath,
      autoRejectPermissionRequests:
        params.autoRejectPermissionRequests ?? false,
      structuredOutputFormat: params.structuredOutputFormat,
      ...(disableBuiltinSkills !== undefined && { disableBuiltinSkills }),
      // A TUI resume attributes to the TUI surface by default. Internal
      // recovery callers can explicitly preserve the original attribution by
      // passing `sessionOriginHint: undefined`.
      sessionOriginHint: Object.hasOwn(params, 'sessionOriginHint')
        ? params.sessionOriginHint
        : SessionOrigin.CliTui,
      ...(params.sessionSource !== undefined && {
        sessionSource: params.sessionSource,
      }),
      ...(params.sessionLocation !== undefined && {
        sessionLocation: params.sessionLocation,
      }),
      ...(mcpOAuthCallbackUri && { mcpOAuthCallbackUri }),
    });
    this.activeDaemonSessionIds.add(params.sessionId);
    if (!delegatedController) {
      this.registerLocalMissionLead(params.sessionId, result.settings.tags);
    }
    const trackedMachineId = delegatedController
      ? (toRemoteMachineId(params.machineId) ??
        this.getRemoteDroidMachineId(params.sessionId))
      : LOCAL_MACHINE_ID;
    if (trackedMachineId && !result.callingSessionId) {
      this.trackDroid(params.sessionId, result.cwd, trackedMachineId, () => ({
        tags: this.getSsm()
          .getSessionManager(params.sessionId)
          ?.getStore()
          .getTags(),
        interactionMode: result.settings.interactionMode,
        decompSessionType: result.decompSessionType,
      }));
    }
    if (delegatedController && trackedMachineId) {
      this.rememberRemoteLoadResult(params.sessionId, result, trackedMachineId);
      this.publishRemoteMcpStatus(
        delegatedController,
        trackedMachineId,
        params.sessionId
      );
    }
    return result;
  }

  /**
   * Keeps a remote session's load result, without its messages, so opening
   * it while `machineId` stays connected reuses the live session.
   */
  private rememberRemoteLoadResult(
    sessionId: string,
    result: LoadSessionResult,
    machineId: string
  ): void {
    // The session cache evicts without telling this adapter.
    for (const cachedSessionId of this.remoteLoadResults.keys()) {
      if (!this.getSsm().getSessionManager(cachedSessionId)) {
        this.forgetRemoteDroidSnapshot(cachedSessionId);
      }
    }
    this.remoteLoadResults.set(sessionId, {
      result: { ...result, session: { ...result.session, messages: [] } },
      liveMachineId: machineId,
    });
  }

  /**
   * Loads a droid another machine's daemon runs, for display. A droid already
   * loaded on its machine's current connection is shown without loading it
   * again; unless that load finished only now, a check after that reloads it
   * when its newest message is missing and hands the reload to `onReloaded`.
   * When the reload fails on a dropped connection but its transcript is
   * already loaded, returns the cached transcript and keeps retrying in the
   * background, handing a reload that succeeds to `onReloaded` too: the
   * session's notifications never replay what the drop lost. Any other
   * failure, such as the session no longer existing, fails the load and
   * drops the cache. Once shown or reloaded, the droid's still-running Task
   * subagents are followed, as their launch does for a client attached then.
   */
  async loadRemoteDroidSession(params: {
    sessionId: string;
    machineId: string;
    /** A load of the session already started, which this one joins. */
    pendingLoad?: RemoteSessionLoad;
    onReloaded?: (result: LoadSessionResult) => void;
    /**
     * Dials the machine again. A computer connection that drops never
     * reconnects by itself, so a background reload redials it first.
     */
    connectMachine?: () => Promise<unknown>;
  }): Promise<LoadSessionResult> {
    const attachRunningChildSessions = () =>
      this.getDelegatedController(
        params.sessionId,
        params.machineId
      )?.attachRunningChildSessions(params.sessionId);
    const result = await this.resolveRemoteDroidSession({
      ...params,
      // A reload can be the first to list a subagent launched while the
      // connection was down, whose launch notification was lost with it.
      onReloaded: (reloaded) => {
        attachRunningChildSessions();
        params.onReloaded?.(reloaded);
      },
    });
    attachRunningChildSessions();
    return result;
  }

  private async resolveRemoteDroidSession(
    params: Parameters<TuiDaemonAdapter['loadRemoteDroidSession']>[0]
  ): Promise<LoadSessionResult> {
    const { sessionId, machineId, pendingLoad, onReloaded, connectMachine } =
      params;
    // Opening the droid again keeps what a running reload loads.
    const reload = this.remoteDroidReloads.get(sessionId);
    if (reload) reload.closedWhileRunning = false;
    let loadedJustNow = false;
    if (pendingLoad?.machineId === machineId) {
      const loadedBefore = pendingLoad.loaded;
      loadedJustNow = (await pendingLoad.done) && !loadedBefore;
    }
    const live = this.getLiveRemoteDroidSnapshot(sessionId, machineId);
    if (live) {
      if (!loadedJustNow) {
        void this.reloadRemoteDroidIfStale(sessionId, machineId, {
          connectMachine,
          onReloaded,
        });
      }
      return live;
    }
    try {
      const result = await this.loadRemoteDroidSnapshot(sessionId, machineId);
      this.cancelRemoteDroidReload(sessionId);
      return result;
    } catch (error) {
      const cached = this.isConnectionLossFailure(error, machineId)
        ? this.getCachedRemoteDroidSnapshot(sessionId)
        : null;
      if (!cached) {
        this.forgetRemoteDroidSnapshot(sessionId);
        throw error;
      }
      logWarn('[Daemon] Showing a remote droid from cache', {
        sessionId,
        machineId,
        cause: error,
      });
      this.scheduleRemoteDroidReload(sessionId, machineId, {
        attempt: 0,
        lastError: error,
        connectMachine,
        onReloaded,
      });
      return cached;
    }
  }

  private async loadRemoteDroidSnapshot(
    sessionId: string,
    machineId: string
  ): Promise<LoadSessionResult> {
    return await this.loadSession({
      sessionId,
      machineId,
      sessionOriginHint: undefined,
      background: true,
    });
  }

  /**
   * A cached transcript worth showing: one with no messages is reloaded.
   */
  private getCachedRemoteDroidSnapshot(
    sessionId: string
  ): LoadSessionResult | null {
    const loaded = this.getLoadedRemoteSession(sessionId);
    return loaded?.session.messages.length ? loaded : null;
  }

  /**
   * A remote droid's load result rebuilt from its store, so reopening a droid
   * this TUI still has loaded skips the load round trip: its notifications
   * have kept the store current. Undefined when it needs a real load (never
   * loaded here, evicted from the cache, closed, or disconnected).
   */
  getLoadedRemoteSession(sessionId: string): LoadSessionResult | undefined {
    const loaded = this.remoteLoadResults.get(sessionId)?.result;
    if (!loaded) return undefined;
    const ssm = this.getSsm();
    const manager = ssm.getSessionManager(sessionId);
    if (
      !manager ||
      ssm.getSessionLoadState(sessionId) !== SessionLoadState.Loaded
    ) {
      // A reload may bypass this adapter, so this result could go stale.
      this.forgetRemoteDroidSnapshot(sessionId);
      return undefined;
    }
    const store = manager.getStore();
    const settings = getSettingsSnapshotFromStore(store);
    return {
      ...loaded,
      cwd: store.getCwd() ?? loaded.cwd,
      session: {
        ...loaded.session,
        title: store.getTitle() ?? loaded.session.title,
        messages: store.getMessages(),
      },
      settings: {
        ...loaded.settings,
        modelId: settings.modelId ?? loaded.settings.modelId,
        reasoningEffort:
          settings.reasoningEffort ?? loaded.settings.reasoningEffort,
        interactionMode:
          settings.interactionMode ?? loaded.settings.interactionMode,
        autonomyLevel: settings.autonomyLevel ?? loaded.settings.autonomyLevel,
        // These can be cleared, so an empty store value wins over the load.
        specModeModelId: settings.specModeModelId ?? undefined,
        specModeReasoningEffort: settings.specModeReasoningEffort ?? undefined,
        missionSettings: settings.missionSettings ?? undefined,
        tags: store.getTags() ?? loaded.settings.tags,
        compactionThresholdCheckEnabled:
          settings.compactionThresholdCheckEnabled ??
          loaded.settings.compactionThresholdCheckEnabled,
      },
      tokenUsage: store.getTokenUsage() ?? loaded.tokenUsage,
      inclusiveTokenUsage:
        store.getInclusiveTokenUsage() ?? loaded.inclusiveTokenUsage,
      lastCallTokenUsage:
        store.getLastCallTokenUsage() ?? loaded.lastCallTokenUsage,
      contextUsageRatio:
        store.getContextUsageRatio() ?? loaded.contextUsageRatio,
      hasOlderMessages: manager.getHasOlderMessages(),
    };
  }

  /**
   * A load that failed because the connection to the session's machine broke
   * or timed out, which a later load can outlive. A request made while the
   * machine is down fails with an error of its own, such as the transport not
   * being connected. A connection closed for good and an answer from the
   * session's daemon, such as not found, are final.
   */
  isConnectionLossFailure(error: unknown, machineId: string): boolean {
    if (error instanceof ConnectionClosedError) {
      return isRetryableCloseCode(error.closeCode);
    }
    if (error instanceof ConnectionFailureError) return error.retryable;
    // The machine dropping after its daemon answered doesn't undo the answer.
    if (
      error instanceof SessionNotFoundError ||
      error instanceof JsonRpcRequestError
    ) {
      return false;
    }
    return (
      error instanceof RequestTimeoutError ||
      error instanceof WebSocketConnectionError ||
      !this.isRemoteMachineConnected(machineId)
    );
  }

  private forgetRemoteDroidSnapshot(sessionId: string): void {
    this.cancelRemoteDroidReload(sessionId);
    this.remoteLoadResults.delete(sessionId);
  }

  private getLiveRemoteDroidSnapshot(
    sessionId: string,
    machineId: string
  ): LoadSessionResult | null {
    if (
      this.remoteLoadResults.get(sessionId)?.liveMachineId !== machineId ||
      !this.isRemoteMachineConnected(machineId)
    ) {
      return null;
    }
    return this.getCachedRemoteDroidSnapshot(sessionId);
  }

  /**
   * A notification lost without a disconnect would leave a reused transcript
   * behind its daemon's, so it is reloaded when the daemon's newest message
   * isn't in it. A check or reload that loses its connection is retried in
   * the background, since the drop loses notifications too.
   */
  private async reloadRemoteDroidIfStale(
    sessionId: string,
    machineId: string,
    reload: Omit<RemoteDroidReload, 'attempt'>
  ): Promise<void> {
    try {
      const controller = this.getDelegatedController(sessionId, machineId);
      if (!controller) return;
      const { messages } = await controller.getSessionMessages({
        sessionId,
        limit: 1,
      });
      const newest = messages[0];
      const manager = this.getSsm().getSessionManager(sessionId);
      // Closing the droid while the check ran dropped its snapshot.
      if (!this.remoteLoadResults.has(sessionId)) return;
      if (!newest || !manager || manager.getMessage(newest.id)) return;
      const result = await this.loadRemoteDroidSnapshot(sessionId, machineId);
      reload.onReloaded?.(result);
    } catch (error) {
      logWarn('[Daemon] Could not check a reopened remote droid', {
        sessionId,
        machineId,
        cause: error,
      });
      this.scheduleRemoteDroidReload(sessionId, machineId, {
        ...reload,
        attempt: 0,
        lastError: error,
      });
    }
  }

  /**
   * `lastError` is the failure that prompted this reload. Only a lost
   * connection is retried: any other failure, including a connection the
   * remote machine closed for good (bad credentials, wrong region) or the
   * session no longer existing, fails every retry the same way, so it ends
   * the retries and drops the cache.
   */
  private scheduleRemoteDroidReload(
    sessionId: string,
    machineId: string,
    { lastError, ...reload }: RemoteDroidReload & { lastError: unknown }
  ): void {
    const { attempt } = reload;
    const connectionLost = this.isConnectionLossFailure(lastError, machineId);
    const delayMs = connectionLost
      ? REMOTE_DROID_RELOAD_RETRY_DELAYS_MS[attempt]
      : undefined;
    if (delayMs === undefined) {
      if (connectionLost) {
        this.cancelRemoteDroidReload(sessionId);
      } else {
        this.forgetRemoteDroidSnapshot(sessionId);
      }
      logWarn('[Daemon] Gave up reloading a remote droid', {
        sessionId,
        machineId,
        cause: lastError,
      });
      return;
    }
    if (attempt === 0 && this.remoteDroidReloads.has(sessionId)) return;
    // The entry stays until the retry settles, so a reopen that fails while
    // it runs doesn't start a second chain, and a close while it runs is
    // remembered.
    const pending: PendingRemoteDroidReload = {
      timer: setTimeout(() => {
        pending.running = true;
        void this.retryRemoteDroidReload(
          sessionId,
          machineId,
          reload,
          pending
        ).finally(() => {
          if (this.remoteDroidReloads.get(sessionId) === pending) {
            this.remoteDroidReloads.delete(sessionId);
          }
        });
      }, delayMs),
      running: false,
      closedWhileRunning: false,
    };
    pending.timer.unref?.();
    this.cancelRemoteDroidReload(sessionId);
    this.remoteDroidReloads.set(sessionId, pending);
  }

  private async retryRemoteDroidReload(
    sessionId: string,
    machineId: string,
    reload: RemoteDroidReload,
    pending: PendingRemoteDroidReload
  ): Promise<void> {
    const { attempt, connectMachine, onReloaded } = reload;
    try {
      if (!this.awaitsRemoteDroidReload(sessionId)) return;
      if (connectMachine && !this.isRemoteMachineConnected(machineId)) {
        await connectMachine();
        if (!this.awaitsRemoteDroidReload(sessionId)) return;
      }
      const result = await this.loadRemoteDroidSnapshot(sessionId, machineId);
      if (pending.closedWhileRunning) {
        logInfo('[Daemon] Closing a reloaded remote droid again', {
          sessionId,
          machineId,
        });
        await this.closeSession(sessionId, machineId);
        return;
      }
      logInfo('[Daemon] Reloaded a remote droid shown from cache', {
        sessionId,
        machineId,
      });
      onReloaded?.(result);
    } catch (cause) {
      logWarn('[Daemon] Remote droid reload failed', {
        sessionId,
        machineId,
        attempt: attempt + 1,
        cause,
      });
      this.scheduleRemoteDroidReload(sessionId, machineId, {
        ...reload,
        attempt: attempt + 1,
        lastError: cause,
      });
    }
  }

  /**
   * A remote droid shown from cache still waits for its reload: closing it
   * drops its snapshot, and the client cache evicting it means a reload
   * would load it back in.
   */
  private awaitsRemoteDroidReload(sessionId: string): boolean {
    return (
      this.remoteLoadResults.has(sessionId) &&
      this.getSsm().getSessionManager(sessionId) !== null
    );
  }

  private cancelRemoteDroidReload(sessionId: string): void {
    const pending = this.remoteDroidReloads.get(sessionId);
    if (!pending) return;
    clearTimeout(pending.timer);
    // A running reload stays until it settles, for a close while it runs.
    if (!pending.running) this.remoteDroidReloads.delete(sessionId);
  }

  /**
   * A remote session that is already running has finished loading its MCP
   * servers, so no status change arrives on attach; seed it from the list.
   */
  private publishRemoteMcpStatus(
    controller: DaemonSessionController,
    machineId: string,
    sessionId: string
  ): void {
    void controller.listMcpServers(sessionId).then(
      ({ servers, summary }) => {
        this.controllerEvents.emit(DroidEvent.McpStatusChanged, machineId, {
          sessionId,
          servers,
          summary,
        });
      },
      (error: unknown) => {
        logWarn('[Daemon] Failed to read remote MCP status', {
          cause: error,
        });
      }
    );
  }

  /**
   * Restart an already-active TUI session after the parent process changes cwd.
   * A fresh child inherits the parent cwd, so cwd-local command discovery
   * matches the TUI before queued slash prompts are resolved.
   */
  async reloadSessionForCurrentCwd(
    sessionId: string
  ): Promise<LoadSessionResult> {
    // Close-for-respawn: the same session is re-loaded right below, so the
    // daemon must not reap it as an abandoned empty draft (a fresh session
    // with no persisted user message would otherwise be deleted here and the
    // reload would fail with SessionNotFoundError, stranding the TUI).
    const controller = await this.closeDaemonSession(sessionId, undefined, {
      preserveEmptyDraft: true,
    });
    this.activeDaemonSessionIds.delete(sessionId);
    // Restarting the same TUI session: origin is the TUI surface, which the
    // reload re-derives the source from (source is never persisted).
    const result = await controller.loadSession({
      sessionId,
      sessionOriginHint: SessionOrigin.CliTui,
      sessionSource: undefined,
      ...(getSessionService().areBuiltinSkillsDisabled()
        ? { disableBuiltinSkills: true }
        : {}),
    });
    this.activeDaemonSessionIds.add(sessionId);
    return result;
  }

  // ============================================================================
  // TUI Session Methods (for daemon-backed sessions in main TUI flow)
  // ============================================================================

  /**
   * Initialize a TUI session via the daemon. Used for the main interactive session
   * (not a worker session). Creates a session and returns the result.
   */
  async initializeTuiSession(params: {
    cwd: string;
    /** Another machine's daemon to start the session on; local by default. */
    machineId?: string;
    modelId?: string;
    autonomyLevel?: AutonomyLevel;
    interactionMode?: DroidInteractionMode;
    reasoningEffort?: ReasoningEffort;
    specModeModelId?: string;
    specModeReasoningEffort?: ReasoningEffort;
    missionSettings?: MissionModelSettings;
    compactionThresholdCheckEnabled?: boolean;
    tags?: Array<{ name: string; metadata?: Record<string, string> }>;
    title?: string;
    privacyLevel?: SessionPrivacyLevel;
    decompSessionType?: DecompSessionType;
    decompMissionId?: string;
    sessionId?: string;
    disableBuiltinSkills?: boolean;
    toolExecutionMode?: ToolExecutionMode;
    allowSubagentsInScripts?: boolean;
    fusion?: boolean;
    worktree?: TuiSessionWorktreeRequest;
    startCause?: SessionStartCause;
    /**
     * Started ahead of its first message, for the Droids view composer to
     * read the machine's skills and commands: it isn't listed as a droid and
     * doesn't keep its machine's connection open.
     */
    preInit?: boolean;
  }): Promise<InitializeSessionResult> {
    const remoteMachineId = toRemoteMachineId(params.machineId);
    const machineId = remoteMachineId ?? LOCAL_MACHINE_ID;
    const sessionId = params.sessionId ?? uuidv4();
    if (!params.preInit) {
      const readiness = this.ensureRemoteSessionReady(
        sessionId,
        remoteMachineId
      );
      if (readiness) await readiness;
    }
    const controller = await this.controllerForMachine(remoteMachineId);
    // The session's store exists with the requested settings before the
    // auth and organization lookups, which can outlast the user's next
    // change: seeding after them would roll that newer change back.
    const sessionStateManager = controller.getSessionStateManager();
    const existingManager = sessionStateManager.getSessionManager(sessionId);
    const existingLoadState = existingManager
      ? sessionStateManager.getSessionLoadState(sessionId)
      : null;
    sessionStateManager.markSessionLoading(sessionId, machineId);
    const claimedRevision = sessionStateManager.getLoadStateRevision(sessionId);
    this.applyInitialSettingsToSessionStore(
      sessionId,
      TuiDaemonAdapter.getInitialSettingsSnapshot(params)
    );
    const disableBuiltinSkills =
      params.disableBuiltinSkills ||
      getSessionService().areBuiltinSkillsDisabled();

    const missionId =
      params.decompSessionType === DecompSessionType.Orchestrator
        ? (params.decompMissionId ?? sessionId)
        : params.decompMissionId;
    const tags =
      params.decompSessionType !== undefined && missionId !== undefined
        ? upsertMissionSessionTag(params.tags, {
            role: params.decompSessionType,
            missionId,
          })
        : params.tags;

    const { worktree } = params;
    const request: Omit<
      Parameters<typeof controller.initializeSession>[0],
      'token' | 'organizationId'
    > = {
      machineId,
      cwd: params.cwd,
      modelId: params.modelId,
      autonomyLevel: params.autonomyLevel,
      interactionMode: params.interactionMode,
      reasoningEffort: params.reasoningEffort,
      specModeModelId: params.specModeModelId,
      specModeReasoningEffort: params.specModeReasoningEffort,
      missionSettings: params.missionSettings,
      compactionThresholdCheckEnabled: params.compactionThresholdCheckEnabled,
      ...(params.toolExecutionMode !== undefined && {
        toolExecutionMode: params.toolExecutionMode,
      }),
      ...(params.allowSubagentsInScripts !== undefined && {
        allowSubagentsInScripts: params.allowSubagentsInScripts,
      }),
      ...(params.fusion !== undefined && { fusion: params.fusion }),
      ...(disableBuiltinSkills ? { disableBuiltinSkills: true } : {}),
      // A daemon on another machine keeps its inactivity timeout: nothing
      // there closes the session when this TUI goes away.
      disableInactivityTimeout:
        !remoteMachineId && DISABLE_TUI_SESSION_INACTIVITY_TIMEOUT,
      // This adapter only creates interactive TUI sessions (workers/subagents
      // go through their own methods), so attribute the origin to the TUI
      // surface. Without this hint the child self-derives CliExec and the
      // session resolves to an Unknown source.
      sessionOriginHint:
        params.decompSessionType === DecompSessionType.Worker
          ? undefined
          : SessionOrigin.CliTui,
      // The child derives the structured source from the origin hint above.
      sessionSource: undefined,
      tags,
      ...(params.title !== undefined && { title: params.title }),
      ...(params.privacyLevel !== undefined && {
        privacyLevel: params.privacyLevel,
      }),
      sessionId,
      ...(params.startCause && { startCause: params.startCause }),
      ...(worktree && {
        worktree: true,
        worktreeLifecycle: worktree.lifecycle,
        worktreePromptSlug: worktree.promptSlug,
        ...(worktree.newBranch && { worktreeNewBranch: worktree.newBranch }),
      }),
    };
    let result: InitializeSessionResult;
    try {
      const token = await getAuthTokenOrThrow(getRuntimeAuthConfig());
      const organizationId =
        (await getActiveOrganizationId(getRuntimeAuthConfig())) ?? undefined;
      const mcpOAuthCallbackUri = remoteMachineId
        ? await this.mcpOAuthRelay.getCallbackUri()
        : undefined;
      const fullRequest = {
        ...request,
        token,
        organizationId,
        ...(mcpOAuthCallbackUri && { mcpOAuthCallbackUri }),
      };
      result = worktree
        ? await controller.initializeSession(fullRequest, {
            timeout: WORKTREE_INITIALIZE_SESSION_TIMEOUT_MS,
          })
        : await controller.initializeSession(fullRequest);
    } catch (error) {
      // Release the registration this call made and has no confirmation for:
      // a Loading entry is never evicted and counts as an active user of its
      // machine, while a store that existed before this call keeps its state.
      // A load that claimed the session meanwhile (a resume of the same
      // session hydrating its history) advanced the revision and owns the
      // session now, so nothing of it goes back. A timed-out RPC may still
      // have created the session on the daemon; that is not reconciled here.
      if (
        sessionStateManager.getLoadStateRevision(sessionId) === claimedRevision
      ) {
        if (!existingManager) {
          sessionStateManager.removeSession(sessionId);
        } else if (existingLoadState === SessionLoadState.NotLoaded) {
          sessionStateManager.markSessionNotLoaded(sessionId);
        }
      }
      throw error;
    }
    if (missionId) {
      this.missionStateManager.associateSessionWithMission(
        result.sessionId,
        missionId
      );
    }
    this.activeDaemonSessionIds.add(result.sessionId);
    const sessionCwd = (worktree && result.worktree?.path) || params.cwd;
    if (remoteMachineId) {
      // This TUI follows the session from its start, so opening its droid
      // needs no load. Stored before the pre-init return so the composer's
      // session keeps it once `adoptPreInitSession` adopts it.
      this.rememberRemoteLoadResult(
        result.sessionId,
        {
          session: result.session,
          settings: result.settings,
          hostId: result.hostId,
          mcpServers: result.mcpServers,
          gitRepo: result.gitRepo,
          availableModels: result.availableModels,
          cwd: sessionCwd,
          decompSessionType: params.decompSessionType,
        },
        remoteMachineId
      );
    }
    if (params.preInit) {
      sessionStateManager.markSessionPreInit(result.sessionId);
      if (remoteMachineId) {
        this.remoteDerivedSessions.set(result.sessionId, remoteMachineId);
      }
      return result;
    }
    if (remoteMachineId) {
      // The Droids view skips some sessions (mission mode, for one), and
      // calls for those must still reach the machine that started them.
      this.remoteDerivedSessions.set(result.sessionId, remoteMachineId);
    } else {
      this.registerLocalMissionLead(result.sessionId, tags);
    }
    this.trackDroid(result.sessionId, sessionCwd, machineId, () => ({
      tags: tags ?? null,
      interactionMode: params.interactionMode,
      decompSessionType: params.decompSessionType,
    }));
    if (result.worktree) {
      this.droidsView?.setWorktree(result.sessionId, {
        path: result.worktree.path,
        branch: result.worktree.branch || null,
        repoRoot: result.worktree.repoRoot ?? null,
      });
    }
    return result;
  }

  /**
   * Send a user message to the TUI session with full options (images, files, etc.).
   * Only explicit submissions carry a source; shared automated callers omit it.
   * A `beforeDispatch` that returns false withdraws the message and rejects
   * with `OperationCanceledError`; see {@link DispatchAdmission}.
   */
  async sendTuiMessage(
    params: DispatchAdmission & {
      /** Runs as the message is sent, before the daemon answers. */
      onDispatch?: () => void;
      sessionId: string;
      messageId?: string;
      text: string;
      content?: UserMessageContentBlock[];
      images?: ImageAttachment[];
      imagePaths?: string[];
      files?: DocumentSource[];
      requestId?: string;
      skipAgentLoop?: boolean;
      queuePlacement?: QueuePlacement;
      userMessageSource?: SessionOrigin;
      role?: MessageRole;
      visibility?: MessageVisibility;
      sender?: MessageSender;
      author?: MessageAuthor;
    }
  ): Promise<void> {
    const controller = await this.controllerForSession(
      params.sessionId,
      undefined,
      Boolean(params.userMessageSource)
    );
    await this.ensureSessionLoaded(
      controller,
      params.sessionId,
      params.beforeDispatch
    );
    // Another machine can't read this machine's image files.
    const remoteImagePaths = this.getRemoteDroidMachineId(params.sessionId)
      ? params.imagePaths
      : undefined;
    const imagePaths = remoteImagePaths ? undefined : params.imagePaths;
    const base64Images = params.content?.length
      ? undefined
      : [
          ...(convertAttachmentsToBase64Images(params.images) ?? []),
          ...((await loadImagePathsAsBase64Images(remoteImagePaths)) ?? []),
        ];
    const queuePlacement = resolveQueuePlacement(params.queuePlacement);
    const addUserMessageParams = {
      ...(params.messageId && { messageId: params.messageId }),
      text: params.text,
      ...(params.content?.length ? { content: params.content } : {}),
      ...(base64Images?.length && { images: base64Images }),
      ...(imagePaths && { imagePaths }),
      ...(params.files && { files: params.files }),
      ...(params.skipAgentLoop && { skipAgentLoop: params.skipAgentLoop }),
      queuePlacement,
      ...(params.userMessageSource && {
        userMessageSource: params.userMessageSource,
      }),
      ...(params.role && { role: params.role }),
      ...(params.visibility && { visibility: params.visibility }),
      ...(params.sender && { sender: params.sender }),
      ...(params.author && { author: params.author }),
    };

    if (params.beforeDispatch || params.onDispatch) {
      await controller.addUserMessage(
        params.sessionId,
        addUserMessageParams,
        params.requestId,
        {
          ...(params.beforeDispatch && {
            beforeDispatch: params.beforeDispatch,
          }),
          ...(params.onDispatch && { onDispatch: params.onDispatch }),
        }
      );
    } else if (params.requestId) {
      await controller.addUserMessage(
        params.sessionId,
        addUserMessageParams,
        params.requestId
      );
    } else {
      await controller.addUserMessage(params.sessionId, addUserMessageParams);
    }
    // A message that runs no turn, as a bash-mode result is, names no droid.
    this.acceptDroid(params.sessionId, params.skipAgentLoop ? '' : params.text);
  }

  /**
   * Lists a conversation once it has a message. Sessions created before the
   * flag was read are tracked here from their cached state.
   */
  private acceptDroid(sessionId: string, message: string): void {
    const registry = this.getDroidsView();
    if (!registry) return;
    const manager = this.getSsm().getSessionManager(sessionId);
    const store = manager?.getStore();
    if (store && !store.getCallingSessionId()) {
      this.trackDroid(
        sessionId,
        store.getCwd() ?? undefined,
        manager?.getMachineId() || LOCAL_MACHINE_ID,
        () => ({
          tags: store.getTags(),
          interactionMode: manager?.getInteractionMode(),
          decompSessionType: store.getDecompSessionType(),
        })
      );
    }
    registry.accept(sessionId, message);
  }

  /**
   * Respond to a permission request from the daemon. Responses for sessions
   * owned by another machine's daemon (remote-computer subagents) are routed
   * to that machine's controller instead of the local one. Cleanup of the
   * stored external request rides the owning controller's PermissionResolved
   * event through the aggregator rather than happening here.
   */
  async respondToPermission(
    params: { permissionId: string } & DaemonRequestPermissionResult
  ): Promise<void> {
    const machineId =
      this.externalPendingPermissions.get(params.permissionId)?.machineId ??
      this.getSsm().permissionRequests.getPendingPermission(params.permissionId)
        ?.machineId;
    const readiness = this.ensureRemoteSessionReady(
      params.sessionId,
      machineId
    );
    if (readiness) await readiness;
    const controller =
      this.getDelegatedController(params.sessionId, machineId) ??
      (await this.ensureConnected());
    await controller.respondToPermission(params);
  }

  /**
   * Respond to an AskUser request from the daemon. Responses for sessions
   * owned by another machine's daemon are routed to that machine's
   * controller.
   */
  async respondToAskUser(params: {
    requestId: string;
    sessionId: string;
    result: AskUserResult;
  }): Promise<void> {
    const machineId = this.getSsm().askUserRequests.getPendingAskUserRequest(
      params.requestId
    )?.machineId;
    const readiness = this.ensureRemoteSessionReady(
      params.sessionId,
      machineId
    );
    if (readiness) await readiness;
    const controller =
      this.getDelegatedController(params.sessionId, machineId) ??
      (await this.ensureConnected());
    await controller.respondToAskUser(params);
  }

  /**
   * Respond to a picker request from the daemon, routing to the owning
   * machine's controller like {@link respondToAskUser}.
   */
  async respondToPickOptions(params: {
    requestId: string;
    sessionId: string;
    result: PickOptionsResult;
  }): Promise<void> {
    const machineId =
      this.getSsm().pickOptionsRequests.getPendingPickOptionsRequest(
        params.requestId
      )?.machineId;
    const readiness = this.ensureRemoteSessionReady(
      params.sessionId,
      machineId
    );
    if (readiness) await readiness;
    const controller =
      this.getDelegatedController(params.sessionId, machineId) ??
      (await this.ensureConnected());
    await controller.respondToPickOptions(params);
  }

  /**
   * Update session settings on the daemon.
   * Propagates local UI setting changes (model, reasoning effort, interaction mode,
   * autonomy level, spec mode settings, tags) to the daemon so subsequent messages use them.
   */
  async updateSessionSettings(
    params: {
      sessionId: string;
      modelId?: string;
      reasoningEffort?: ReasoningEffort;
      interactionMode?: DroidInteractionMode;
      autonomyLevel?: AutonomyLevel;
      specModeModelId?: string | null;
      specModeReasoningEffort?: ReasoningEffort | null;
      missionSettings?: MissionModelSettings;
      enabledToolIds?: string[];
      compactionThresholdCheckEnabled?: boolean;
      fusion?: boolean;
    } & SessionTagsUpdate
  ): Promise<void> {
    const controller = await this.controllerForSession(
      params.sessionId,
      undefined,
      true
    );
    const { sessionId, missionSettings, ...settings } = params;

    if (
      missionSettings !== undefined &&
      !this.activeDaemonSessionIds.has(sessionId)
    ) {
      return;
    }

    await this.ensureSessionLoaded(controller, sessionId);
    await controller.updateSessionSettings(sessionId, {
      ...settings,
      ...(missionSettings !== undefined ? { missionSettings } : {}),
    });
  }

  async getDefaultSettings(): Promise<DaemonGetDefaultSettingsResult> {
    const controller = await this.ensureConnected();
    const defaults = await controller.getDefaultSettings();
    this.syncDefaultSettingsStore(defaults);
    return defaults;
  }

  /** Bind reviews and writes to one connection, without reconnecting old approvals under new credentials. */
  async getConfigurationControls(): Promise<ConfigurationControls> {
    const controller = await this.ensureConnected();
    const controls = controller.bindConfigurationControls();
    return {
      ...controls,
      setConfigurationPull: async (enabled) => {
        const defaults = await controls.setConfigurationPull(enabled);
        await getSettingsService().refreshFromSettingsManager();
        controls.assertCurrent();
        return defaults;
      },
    };
  }

  /**
   * Apply a session-defaults change. In-memory settings and the default
   * settings store are updated before the first suspension point, so callers
   * that only fire-and-forget still see the new value on the current tick. The
   * returned promise then covers the settings write plus a `getDefaultSettings`
   * round-trip that can block on a daemon (re)connect, so awaiting it holds the
   * caller on the previous value for as long as the daemon takes to answer.
   */
  async updateDefaultSettings(
    params: DefaultSettingsUpdateParams
  ): Promise<void> {
    const settingsService = getSettingsService();

    if (params.fusion) {
      settingsService.setFusionAsDefault({
        origin: SettingsModelChangeOrigin.DefaultSettings,
        reasoningEffort: params.reasoningEffort,
      });
    } else if (params.modelId !== undefined) {
      settingsService.setModel(params.modelId, {
        reasoningEffort: params.reasoningEffort,
        origin: SettingsModelChangeOrigin.DefaultSettings,
      });
    } else if (params.reasoningEffort !== undefined) {
      settingsService.setReasoningEffort(params.reasoningEffort, {
        origin: SettingsModelChangeOrigin.DefaultSettings,
      });
    }

    if (
      params.interactionMode !== undefined ||
      params.autonomyLevel !== undefined
    ) {
      // Uncapped: the half this change leaves alone is saved as the user set
      // it, and readers cap it to the org maximum.
      const { interactionMode, autonomyLevel } =
        resolveInteractionSettingsWithLegacyFallback(
          {
            interactionMode:
              params.interactionMode ?? settingsService.getInteractionMode(),
            autonomyLevel:
              params.autonomyLevel ?? settingsService.getAutonomyLevel(),
            autonomyMode: settingsService.getAutonomyMode(),
          },
          undefined
        );
      settingsService.setInteractionSettings(
        interactionMode ?? DroidInteractionMode.Auto,
        autonomyLevel ?? AutonomyLevel.Off
      );
    }

    if (params.specModeModelId === null) {
      settingsService.clearSpecModeModel({
        origin: SettingsModelChangeOrigin.DefaultSettings,
      });
    } else if (params.specModeModelId !== undefined) {
      settingsService.setSpecModeModel(params.specModeModelId, {
        reasoningEffort: params.specModeReasoningEffort,
        origin: SettingsModelChangeOrigin.DefaultSettings,
      });
    } else if (params.specModeReasoningEffort !== undefined) {
      settingsService.setSpecModeReasoningEffort(
        params.specModeReasoningEffort,
        { origin: SettingsModelChangeOrigin.DefaultSettings }
      );
    }

    if (params.compactionThresholdCheckEnabled !== undefined) {
      settingsService.setDefaultCompactionThresholdCheckEnabled(
        params.compactionThresholdCheckEnabled
      );
    }

    // Publish before suspending: everything below is disk and daemon latency
    // that the repaint has no reason to wait on.
    this.applyLocalSettingsToDefaultSettingsStore();

    await this.settleDefaultSettings();
  }

  /**
   * Disk write plus daemon round-trip for a session-defaults change. Split out
   * of {@link updateDefaultSettings} so it can settle in the background while
   * the store already carries the new value.
   *
   * Deliberately does not re-resolve settings from disk afterwards. Session
   * defaults resolve user-level over org-level, and the setters above already
   * clamp against org model policy and notify their listeners, so a re-resolve
   * can only hand back what was just written - except when a newer commit has
   * landed in memory meanwhile, which it would silently revert.
   */
  private async settleDefaultSettings(): Promise<void> {
    const settingsService = getSettingsService();
    await settingsService.persistSessionDefaultSettings();
    await this.getDefaultSettings();
    // The daemon resolves defaults against its own model catalog and returns
    // `{}` on internal failure, so it can drop or substitute the model that was
    // just persisted. Only for a write do we know better than that resolution.
    this.applyLocalSettingsToDefaultSettingsStore();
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
    const controller = await this.controllerForSession(
      sessionId,
      undefined,
      true
    );
    await this.ensureSessionLoaded(controller, sessionId);
    return controller.getRewindInfo(sessionId, messageId);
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
    const controller = await this.controllerForSession(
      sessionId,
      undefined,
      true
    );
    await this.ensureSessionLoaded(controller, sessionId);
    const result = await controller.executeRewind(sessionId, params);
    this.adoptRemoteDerivedSession(sessionId, result.newSessionId);
    return result;
  }

  async compactSession(
    sessionId: string,
    customInstructions?: string,
    mode?: 'handoff'
  ): Promise<{
    newSessionId: string;
    removedCount: number;
  }> {
    const controller = await this.controllerForSession(
      sessionId,
      undefined,
      true
    );
    await this.ensureSessionLoaded(controller, sessionId);
    const result = await controller.compactSession(
      sessionId,
      customInstructions,
      mode
    );
    this.adoptRemoteDerivedSession(sessionId, result.newSessionId);
    return result;
  }

  /**
   * Whether the droid that forks this session for a side chat refuses writes
   * there. The local daemon runs this binary, so only a session on another
   * machine's daemon, which can be older, depends on that daemon's report.
   */
  supportsReadOnlySideChats(sessionId: string): boolean {
    const machineId = this.getRemoteDroidMachineId(sessionId);
    if (!machineId) return true;
    let controller: DaemonSessionController | null;
    try {
      controller = this.getDelegatedController(sessionId, machineId);
    } catch {
      // Its machine is disconnected, so nothing reports the capability.
      return false;
    }
    return (
      controller === null ||
      controller.getMachineInfo()?.supportsReadOnlySideChats === true
    );
  }

  /**
   * The shell a session's Execute commands run in, which decides which of
   * them draw as searches. A session on another machine runs in that
   * machine's shell, read from its last report so a dropped connection keeps
   * it; a machine that never reported its platform reads as POSIX.
   */
  getShellSearchDialect(sessionId: string): ShellSearchDialect {
    const machineId = this.findRemoteMachineId(sessionId);
    if (!machineId) return getExecuteShellSearchDialect();
    return getShellSearchDialectForPlatform(
      this.delegatedConnectionManager?.getLastKnownMachineInfo(machineId)
        ?.platform
    );
  }

  async forkSession(
    sessionId: string,
    options?: Parameters<DaemonSessionController['forkSession']>[1]
  ): Promise<{
    newSessionId: string;
  }> {
    const controller = await this.controllerForSession(
      sessionId,
      undefined,
      true
    );
    await this.ensureSessionLoaded(controller, sessionId);
    const result = await controller.forkSession(sessionId, options);
    this.adoptRemoteDerivedSession(
      sessionId,
      result.newSessionId,
      options?.tags
    );
    return result;
  }

  warmupCache(_sessionId: string): Promise<void> {
    return Promise.resolve();
  }

  /** A page of a session's durable message history from its owning daemon. */
  async getSessionMessages(
    params: Parameters<DaemonSessionController['getSessionMessages']>[0]
  ): ReturnType<DaemonSessionController['getSessionMessages']> {
    const controller = await this.controllerForSession(params.sessionId);
    return await controller.getSessionMessages(params);
  }

  /**
   * A page of a loaded session's history older than `cursor`, from its
   * owning daemon, projected as its load's pages are.
   */
  async getOlderMessagesPage(
    params: Parameters<DaemonSessionController['getOlderMessagesPage']>[0]
  ): ReturnType<DaemonSessionController['getOlderMessagesPage']> {
    const controller = await this.controllerForSession(
      params.sessionId,
      this.findRemoteMachineId(params.sessionId)
    );
    return await controller.getOlderMessagesPage(params);
  }

  /**
   * Get the underlying DaemonSessionController for direct event subscription.
   * Returns null if not connected.
   */
  getController(): DaemonSessionController | null {
    return this.connected ? this.controller : null;
  }

  /**
   * Get the MultiSessionStateManager for reading session state.
   * Used by useSyncExternalStore hooks to subscribe to state changes.
   */
  getSessionStateManager(): MultiSessionStateManager {
    return this.getSsm();
  }

  /** Shared with every remote controller, which feed the same manager. */
  getActivityStore(): ActivityStore {
    return this.getSsm().getActivityStore();
  }

  getMissionStateManager(): MultiMissionStateManager {
    return this.missionStateManager;
  }

  /**
   * Whether the controller reaches a standalone daemon (`droid daemon`, which
   * is also what the desktop runs) rather than a daemon core a TUI or exec
   * hosts for itself. Only the former outlives the session and runs the
   * automation scheduler, so work handed to it is owned the same way a
   * scheduled run is. The daemon reaches its sessions two ways: an inherited
   * IPC channel when it spawned a child process, and a same-process
   * connection when it hosts the agent in its own process (the default for
   * automation runs); the latter is told apart from a TUI's in-process core by
   * the process being the daemon itself.
   */
  isHostedByStandaloneDaemon(): boolean {
    if (this.transportMode === 'ipc-child') return true;
    return (
      this.transportMode === 'async-task' &&
      classifyStartupProcess().subcommand === 'daemon'
    );
  }

  /**
   * Whether the controller reaches a daemon that hosts this agent, rather than
   * a daemon core this process embeds for itself. Only a hosting daemon's
   * session registry outlives this agent, so only its membership can prove
   * that a recorded child session exited.
   */
  reachesHostingDaemon(): boolean {
    return this.transportMode !== 'parent';
  }

  /**
   * Whether the daemon that hosts this session for the adapter is a core in
   * this process: its own, or the one an agent this process hosts is bound
   * to. Either ends with the process. The daemon that spawned an IPC child,
   * and another machine's, outlive it.
   */
  hostsInThisProcess(sessionId: string): boolean {
    return (
      this.transportMode !== 'ipc-child' &&
      !this.getRemoteDroidMachineId(sessionId)
    );
  }

  /**
   * Pid of the daemon whose session registry hosts the local children this
   * agent starts: this process when it runs the daemon core itself, and the
   * spawning daemon for an IPC child, whose channel is a direct spawn.
   */
  getHostingDaemonPid(): number | undefined {
    return toHostVisiblePid(
      this.transportMode === 'ipc-child' ? process.ppid : process.pid
    );
  }

  /**
   * Ensure the adapter is connected and return the controller.
   * This is useful for startup flows that need to verify the connection.
   */
  async ensureConnectedAndGetController(): Promise<DaemonSessionController> {
    return this.ensureConnected();
  }

  /**
   * The daemon of a machine the Droids view reaches, for calls about that
   * machine rather than one session; this machine's daemon without one.
   */
  async controllerForMachine(
    machineId?: string
  ): Promise<DaemonSessionController> {
    const remoteMachineId = toRemoteMachineId(machineId);
    return (
      (remoteMachineId && this.getDelegatedController('', remoteMachineId)) ||
      (await this.ensureConnected())
    );
  }

  /**
   * The daemon of a machine other than this one. Unlike `controllerForMachine`,
   * it never falls back to this machine's daemon, so a change meant for that
   * machine cannot land in this machine's settings.
   */
  async controllerForRemoteMachine(
    machineId: string
  ): Promise<DaemonSessionController> {
    if (!toRemoteMachineId(machineId)) {
      throw new MetaError('Expected a machine other than this one', {
        machineId,
      });
    }
    return await this.controllerForMachine(machineId);
  }

  /**
   * The daemon that owns a session's loops. A remote droid's crons live and
   * fire on its machine, so they are listed and changed there.
   */
  async getCronControllerForSession(
    sessionId: string | null | undefined
  ): Promise<DaemonSessionController> {
    return sessionId
      ? this.controllerForSession(sessionId)
      : this.ensureConnected();
  }

  /**
   * Subscribe to a specific DroidEvent on the underlying controller.
   * Returns an unsubscribe function.
   */
  onControllerEvent(
    event: string,
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    handler: (...args: any[]) => void
  ): () => void {
    if (!this.connected) {
      // Controller hasn't connected yet — queue the registration so it is
      // replayed once openConnection() completes. This handles the common
      // case where useMultiSession registers event listeners at React mount
      // time before the WebSocket connection is established.
      const registration = { event, handler };
      this.pendingEventRegistrations.push(registration);
      logInfo(
        '[Daemon] Queued event registration (controller not yet connected)',
        { name: event }
      );
      return () => {
        // Remove from pending queue if still queued
        const idx = this.pendingEventRegistrations.indexOf(registration);
        if (idx !== -1) {
          this.pendingEventRegistrations.splice(idx, 1);
        }
        // Also remove from controller if it was already replayed
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        (this.controller as any).off(event, handler);
      };
    }
    // Use type assertion to access the generic EventEmitter methods
    // since DaemonSessionController extends EventEmitter<FactoryDroidEvents>
    // and we need dynamic event name support
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (this.controller as any).on(event, handler);
    return () => {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      (this.controller as any).off(event, handler);
    };
  }

  /**
   * Submit a bug report via the daemon.
   */
  async submitBugReport(
    sessionId: string,
    userComment: string,
    tuiLogs?: string
  ): Promise<{ bugReportId: string }> {
    const controller = await this.controllerForSession(sessionId);
    return controller.submitBugReport(
      sessionId,
      userComment,
      undefined,
      undefined,
      tuiLogs
    );
  }

  /**
   * Rename a session via the daemon. `machineId` routes a droid the Droids
   * view lists from another client.
   */
  async renameSession(
    sessionId: string,
    title: string,
    machineId?: string
  ): Promise<{ success: boolean }> {
    const controller = await this.controllerForSession(sessionId, machineId);
    return controller.renameSession(sessionId, title);
  }

  /**
   * Tells the mission's orchestrator, on its machine, a person's title for one
   * of its agents. `machineId` routes to the orchestrator's machine.
   */
  async recordMissionAgentTitle(
    params: { missionId: string; agentSessionId: string; title: string },
    machineId?: string
  ): Promise<{ recorded: boolean }> {
    const controller = await this.controllerForSession(
      params.missionId,
      machineId
    );
    return await controller.recordMissionAgentTitle(params);
  }

  /**
   * Fetch the /context window usage breakdown for a session via the daemon.
   * The same RPC the web/desktop clients use, so the TUI and remote surfaces
   * share one path through the daemon's JSON-RPC layer.
   */
  async getContextBreakdown(
    sessionId: string
  ): Promise<DaemonGetContextBreakdownResult> {
    const controller = await this.controllerForSession(sessionId);
    return controller.getContextBreakdown(sessionId);
  }

  /** Stops a background process the session's runner started. */
  async killBackgroundProcess(
    sessionId: string,
    processId: string
  ): Promise<DaemonKillBackgroundProcessResult> {
    const controller = await this.controllerForSession(sessionId);
    return controller.killBackgroundProcess(sessionId, processId);
  }

  /** Searches files in the folder of the session's own daemon. */
  async searchFiles(
    sessionId: string,
    options: { query: string; maxResults: number; showHidden: boolean }
  ): Promise<string[]> {
    const controller = await this.controllerForSession(sessionId);
    return controller.searchFiles(sessionId, options);
  }

  /**
   * Reads a file, as base64, on the machine that runs a remote session. Never
   * falls back to the local daemon, which would read this machine's disk.
   * `timeoutMs` bounds the whole call.
   */
  async readRemoteSessionFile(
    sessionId: string,
    machineId: string,
    filePath: string,
    timeoutMs: number
  ) {
    const controller = this.getDelegatedController(sessionId, machineId);
    if (!controller) {
      throw new MetaError('Remote session machine is not connected', {
        sessionId,
        machineId,
      });
    }
    return controller.getWorkspaceFileContent(
      { sessionId, filePath, encoding: 'base64' },
      { timeout: timeoutMs }
    );
  }

  async listSkills(
    sessionId: string,
    options: Omit<DaemonListSkillsRequestParams, 'sessionId'> = {}
  ): Promise<DaemonListSkillsResult> {
    const controller = await this.controllerForSession(sessionId);
    return controller.listSkills(sessionId, options);
  }

  /** Lists the custom commands of the session's machine and folder. */
  async listCommands(sessionId: string): Promise<DaemonListCommandsResult> {
    const controller = await this.controllerForSession(sessionId);
    return controller.listCommands(sessionId);
  }

  /** Enables or disables a skill in the settings of the session's machine. */
  async setSkillDisabled(
    params: Parameters<DaemonSessionController['setSkillDisabled']>[0]
  ): ReturnType<DaemonSessionController['setSkillDisabled']> {
    const controller = await this.controllerForSession(params.sessionId);
    return controller.setSkillDisabled(params);
  }

  /**
   * Changes a session's folder on its own daemon, which resolves the path on
   * its machine.
   */
  async changeWorkingDirectory(
    sessionId: string,
    workingDirectory: string
  ): Promise<string> {
    const controller = await this.controllerForSession(sessionId);
    await this.ensureSessionLoaded(controller, sessionId);
    const { resolvedPath } = await controller.changeWorkingDirectory({
      sessionId,
      workingDirectory,
    });
    const machineId = this.getRemoteDroidMachineId(sessionId);
    if (machineId) {
      this.droidsView?.setTarget(sessionId, resolvedPath, machineId);
    }
    return resolvedPath;
  }

  // ============================================================================
  // Plugin Methods (managed by the session's own daemon)
  // ============================================================================

  async listAvailablePlugins(
    sessionId: string
  ): ReturnType<DaemonSessionController['listAvailablePlugins']> {
    const controller = await this.controllerForSession(sessionId);
    return controller.listAvailablePlugins(sessionId);
  }

  async listInstalledPlugins(
    sessionId: string,
    scope?: string
  ): ReturnType<DaemonSessionController['listInstalledPlugins']> {
    const controller = await this.controllerForSession(sessionId);
    return controller.listInstalledPlugins(sessionId, scope);
  }

  async installPlugin(
    sessionId: string,
    marketplace: string,
    pluginName: string,
    scope: string
  ): ReturnType<DaemonSessionController['installPlugin']> {
    const controller = await this.controllerForSession(sessionId);
    return controller.installPlugin(sessionId, marketplace, pluginName, scope);
  }

  async uninstallPlugin(
    sessionId: string,
    pluginId: string,
    scope: string
  ): ReturnType<DaemonSessionController['uninstallPlugin']> {
    const controller = await this.controllerForSession(sessionId);
    return controller.uninstallPlugin(sessionId, pluginId, scope);
  }

  async setPluginEnabled(
    sessionId: string,
    pluginId: string,
    scope: string,
    enabled: boolean
  ): ReturnType<DaemonSessionController['setPluginEnabled']> {
    const controller = await this.controllerForSession(sessionId);
    return controller.setPluginEnabled(sessionId, pluginId, scope, enabled);
  }

  async updatePlugin(
    sessionId: string,
    pluginId?: string,
    scope?: string
  ): ReturnType<DaemonSessionController['updatePlugin']> {
    const controller = await this.controllerForSession(sessionId);
    return controller.updatePlugin(sessionId, pluginId, scope);
  }

  async listMarketplaces(
    sessionId: string
  ): ReturnType<DaemonSessionController['listMarketplaces']> {
    const controller = await this.controllerForSession(sessionId);
    return controller.listMarketplaces(sessionId);
  }

  async addMarketplace(
    sessionId: string,
    source: Parameters<DaemonSessionController['addMarketplace']>[1]
  ): ReturnType<DaemonSessionController['addMarketplace']> {
    const controller = await this.controllerForSession(sessionId);
    return controller.addMarketplace(sessionId, source);
  }

  async removeMarketplace(
    sessionId: string,
    name: string
  ): ReturnType<DaemonSessionController['removeMarketplace']> {
    const controller = await this.controllerForSession(sessionId);
    return controller.removeMarketplace(sessionId, name);
  }

  async updateMarketplace(
    sessionId: string,
    name?: string
  ): ReturnType<DaemonSessionController['updateMarketplace']> {
    const controller = await this.controllerForSession(sessionId);
    return controller.updateMarketplace(sessionId, name);
  }

  // ============================================================================
  // MCP Methods (delegated to daemon via JSON-RPC)
  // ============================================================================

  async listMcpServers(sessionId: string): Promise<ListMcpServersResult> {
    const controller = await this.controllerForSession(sessionId);
    return controller.listMcpServers(sessionId);
  }

  async listMcpTools(sessionId: string): Promise<{ tools: McpToolInfo[] }> {
    const controller = await this.controllerForSession(sessionId);
    return controller.listMcpTools(sessionId);
  }

  async listMcpRegistry(
    sessionId: string
  ): Promise<{ servers: McpRegistryServer[] }> {
    const controller = await this.controllerForSession(sessionId);
    return controller.listMcpRegistry(sessionId);
  }

  async addMcpServer(
    sessionId: string,
    params: Omit<DaemonAddMcpServerRequest['params'], 'sessionId'>
  ): Promise<{ success: boolean }> {
    const controller = await this.controllerForSession(sessionId);
    return controller.addMcpServer({ sessionId, ...params });
  }

  async removeMcpServer(
    sessionId: string,
    serverName: string
  ): Promise<{ success: boolean }> {
    const controller = await this.controllerForSession(sessionId);
    return controller.removeMcpServer({
      sessionId,
      serverName,
      settingsLevel: SettingsLevel.User,
    });
  }

  /** Once this process is exiting, no later turn here needs the refresh, so its rejection is not a failure to report. */
  async refreshConnectorToolCatalog(): Promise<void> {
    try {
      await Promise.all([
        this.controller.isFullyConnected()
          ? this.controller.refreshConnectorToolCatalog()
          : undefined,
        this.delegatedConnectionManager?.refreshConnectorToolCatalog(),
      ]);
    } catch (error) {
      if (!getShutdownCoordinator().exitSignal.aborted) throw error;
    }
  }

  async toggleMcpServer(
    sessionId: string,
    serverName: string,
    enabled: boolean
  ): Promise<{ success: boolean }> {
    const controller = await this.controllerForSession(sessionId);
    return controller.toggleMcpServer({
      sessionId,
      serverName,
      enabled,
      settingsLevel: SettingsLevel.User,
    });
  }

  async toggleMcpTool(
    sessionId: string,
    serverName: string,
    toolName: string,
    enabled: boolean
  ): Promise<{ success: boolean }> {
    const controller = await this.controllerForSession(sessionId);
    return controller.toggleMcpTool(sessionId, serverName, toolName, enabled);
  }

  async authenticateMcpServer(
    sessionId: string,
    serverName: string
  ): Promise<{ success: boolean }> {
    const controller = await this.controllerForSession(sessionId);
    return controller.authenticateMcpServer({ sessionId, serverName });
  }

  async cancelMcpAuth(
    sessionId: string,
    serverName: string
  ): Promise<{ success: boolean }> {
    const controller = await this.controllerForSession(sessionId);
    return controller.cancelMcpAuth({ sessionId, serverName });
  }

  async clearMcpAuth(
    sessionId: string,
    serverName: string
  ): Promise<{ success: boolean }> {
    const controller = await this.controllerForSession(sessionId);
    return controller.clearMcpAuth({ sessionId, serverName });
  }

  async submitMcpAuthCode({
    machineId,
    ...params
  }: DaemonSubmitMcpAuthCodeRequest['params'] & {
    machineId?: string;
  }): Promise<{ success: boolean }> {
    const controller = await this.controllerForSession(
      params.sessionId,
      machineId,
      true
    );
    return controller.submitMcpAuthCode(params);
  }

  async submitMcpAuthError({
    machineId,
    ...params
  }: DaemonSubmitMcpAuthErrorRequest['params'] & {
    machineId?: string;
  }): Promise<{ success: boolean }> {
    const controller = await this.controllerForSession(
      params.sessionId,
      machineId,
      true
    );
    return controller.submitMcpAuthError(params);
  }
}

let singletonInstance: TuiDaemonAdapter | null = null;
let shutdownHookRegistered = false;

const asyncTaskDaemonAdapterDescriptor = createAgentServiceDescriptor({
  name: 'AsyncTaskDaemonAdapter',
  lifecycle: 'agent',
  create: () => {
    const daemonConnection = getAgentRuntimeScope()?.daemonConnection;
    if (!daemonConnection) {
      throw new MetaError('Async-task daemon connection is unavailable');
    }
    return new TuiDaemonAdapter('droid-cli', { daemonConnection });
  },
  dispose: (adapter: TuiDaemonAdapter) => adapter.close(),
});

// Headroom over the droid-sdk ManagedProcess SIGTERM->SIGKILL grace (5s) so
// the same-process core can finish closing child droids before the
// coordinator's hook-chain safety net fires.
const ADAPTER_SHUTDOWN_HOOK_TIMEOUT_MS = 6_000;

/** The adapter `getTuiDaemonAdapter` would return, if it already exists. */
function findTuiDaemonAdapter(): TuiDaemonAdapter | null {
  const scope = getAgentRuntimeScope();
  if (scope?.daemonConnection) {
    return scope.findService(asyncTaskDaemonAdapterDescriptor) ?? null;
  }
  return singletonInstance;
}

function findLocalHookDisplayStore(sessionId: string) {
  return findTuiDaemonAdapter()
    ?.getSessionStateManager()
    .getSessionManager(sessionId)
    ?.getStore();
}

/**
 * Whether this agent reaches a daemon that hosts it, rather than a daemon
 * core this process embeds for itself. Only a hosting daemon's session
 * registry outlives this agent, so only its membership can prove that a
 * recorded child session exited. Answered from what decides the transport of
 * the adapter `getTuiDaemonAdapter` returns here, so asking makes no adapter.
 * A scope still awaiting its daemon connection is one a daemon core hosts.
 */
export function agentReachesHostingDaemon(): boolean {
  const scope = getAgentRuntimeScope();
  return (
    daemonTransportMode(
      scope?.daemonConnection !== undefined ||
        scope?.awaitsDaemonConnection === true
    ) !== 'parent'
  );
}

export function getTuiDaemonAdapter(): TuiDaemonAdapter {
  // Every adapter is created through this function, so hook dispatch can read
  // display stores from the first adapter on, and never makes one itself.
  setLocalHookDisplayStoreLookup(findLocalHookDisplayStore);
  const scope = getAgentRuntimeScope();
  // A runtime built ahead of its session has no link yet; falling through to
  // the process-wide adapter would stand up a parent-mode daemon core inside
  // the daemon and attribute the work to nobody.
  if (scope?.awaitsDaemonConnection) {
    throw new MetaError('Async-task daemon connection is not bound yet');
  }
  if (scope?.daemonConnection) {
    const scoped = getAgentScopedService(asyncTaskDaemonAdapterDescriptor);
    if (scoped) {
      return scoped;
    }
  }
  if (!singletonInstance) {
    singletonInstance = new TuiDaemonAdapter('droid-cli');
    if (!shutdownHookRegistered) {
      shutdownHookRegistered = true;
      getShutdownCoordinator().registerHook(
        'tui-daemon-adapter-disconnect',
        async () => {
          await singletonInstance?.closeOnExit();
        },
        {
          priority: SHUTDOWN_HOOK_PRIORITY.Default,
          timeoutMs: ADAPTER_SHUTDOWN_HOOK_TIMEOUT_MS,
        }
      );
    }
  }
  return singletonInstance;
}

/**
 * Drops active daemon sessions before credentials or organization state change.
 */
export async function rotateTuiDaemonAuthenticationContext(): Promise<void> {
  // Sends queued cloud writes now rather than after the flush delay, without
  // holding up the change: whatever has not gone out once it lands is
  // dropped as queued under another organization.
  void getCloudSyncService().flush();
  const adapter = singletonInstance;
  // A switch holding the screen shows its session first, so the session it
  // attaches is closed with the rest, and no render binds the next adapter's
  // screen while the old one still switches.
  await adapter?.screenSwitches.dispose();
  singletonInstance = null;
  if (adapter) {
    await adapter.closeActiveSessionsAndDisconnect();
  }
}

/** Reset the singleton. Only intended for tests. */
export function _resetTuiDaemonAdapterForTesting(): void {
  if (singletonInstance) {
    void singletonInstance.close();
  }
  singletonInstance = null;
  shutdownHookRegistered = false;
}
