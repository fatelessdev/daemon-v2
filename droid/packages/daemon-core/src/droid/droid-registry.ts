import {
  DroidClient,
  DroidClientEvent,
  ProcessExitError,
} from '@factory/droid-sdk';
import {
  DaemonBroadcastMessage,
  DaemonCronEvent,
  DaemonDroidEvent,
  DaemonSessionEvent,
  DaemonSessionNotification,
  DaemonSessionNotificationSchema,
  DaemonSpecificNotificationType,
  DaemonWorktreeEvent,
  MachineType,
  type DaemonAddUserMessageResult,
  type DaemonCronStateChangedNotification,
  type DaemonCronStateChangedNotificationParams,
  type DaemonSessionArchiveStateChangedNotification,
  type DaemonSessionArchiveStateChangedNotificationParams,
  type DaemonOptimisticMessageNotification,
  type DaemonOptimisticMessageNotificationParams,
  type DaemonWorktreeBranchChangedNotification,
  type DaemonWorktreeBranchChangedNotificationParams,
  type DaemonWorktreeRemovedNotification,
  type DaemonWorktreeRemovedNotificationParams,
  type SessionInactivityNotification,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DROID_RUNNING_STATES,
  FACTORY_PROTOCOL_VERSION,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
  SessionNotificationType,
  DroidWorkingState,
  type DecompSessionType,
} from '@factory/droid-sdk-core/protocol/droid';
import { logException, logInfo, Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  normalizeWorktreePath,
  resolveCheckoutRoot,
  resolveCheckoutRootAsync,
} from '@factory/runtime/git';
import { hasTaskSubagentSessionTag } from '@factory/utils/session';
import { DEFAULT_E2B_KILL_TIMEOUT_MS } from '@factory/utils/workspaces';

import { ActiveListenerLifecycleEventType } from './enums';
import { shouldForwardToFilteredListener } from './notification-forwarding';
import {
  DaemonSessionState,
  DroidRegistryOptions,
  OriginPullOutcome,
  QueuedLaunchOperation,
  RegisterClientParams,
  SessionCleanup,
  SessionCleanupRetentionQuery,
} from './types';
import { deleteSessionIfEmptyDraft } from '../server/handlers/session-index-cache';
import { MonotonicClock } from '../utils/monotonic-clock';

import type { IAuthedDaemonConnection } from '../server/types';
import type { SessionWorktreeMetadata } from '@factory/common/session/settings';
import type { WorktreeSessionInfo } from '@factory/runtime/git';

type SessionWithState = {
  sessionId: string;
  workingState: DroidWorkingState;
  backgroundWorkCount?: number;
  updatedAt: number;
  cwd?: string;
  repoRoot?: string;
  hostId?: string;
  decompSessionType?: DecompSessionType;
  tags?: DaemonSessionState['tags'];
  archivedAt?: string;
  messagesCount?: number;
  callingSessionId?: string;
  callingToolUseId?: string;
  worktree?: SessionWorktreeMetadata;
};

type ActiveListenerLifecycleEvent =
  | {
      type: ActiveListenerLifecycleEventType.Connected;
      sessionId: string;
      listener: IAuthedDaemonConnection;
    }
  | {
      type: ActiveListenerLifecycleEventType.Disconnected;
      sessionId: string;
      listener: IAuthedDaemonConnection;
    }
  | {
      type: ActiveListenerLifecycleEventType.SessionClosed;
      sessionId: string;
    };

type ActiveListenerLifecycleSubscriber = (
  event: ActiveListenerLifecycleEvent
) => void;

type ClientRegistrationSubscriber = (sessionId: string) => void;

/** Default timeout for local + computer droid sessions. */
const DEFAULT_DROID_SESSION_TIMEOUT_MS = 30 * 60 * 1000;
const TASK_SUBAGENT_CLOSE_RETRY_LIMIT = 3;
const TASK_SUBAGENT_CLOSE_RETRY_BASE_MS = 250;

type UnregisterDroidClientOptions = {
  /**
   * Skip the graceful interrupt before close. Set when the caller already
   * knows the child is unresponsive (an interrupt just timed out): a second
   * interrupt would only stall the close behind another full request timeout.
   * Also the unload that keeps a tool call waiting on a daemon prompt alive:
   * an interrupt cancels it, a bare close leaves it in the saved session to
   * rerun on the next load, so the session cleanup may park its prompt.
   */
  skipGracefulInterrupt?: boolean;
};

interface ClosingTaskSubagentClient {
  client: DroidClient;
  closeOptions?: UnregisterDroidClientOptions;
  closePromise?: Promise<void>;
}

interface TurnSubmission {
  outcome: Promise<DaemonAddUserMessageResult>;
  pending: boolean;
  client?: DroidClient;
}

/**
 * DroidRegistry maintains a mapping from session IDs to DroidClient instances.
 * This allows the daemon to track active droid sessions and route requests
 * to the appropriate client while supporting multiple attached listeners.
 */
export class DroidRegistry {
  // Track sessions that are currently extending their timeout to prevent race conditions
  // Maps sessionId to the promise performing the extension
  private readonly extendingTimeouts: Map<string, Promise<void>> = new Map();

  /**
   * Monotonic clock tracking the last observed droid activity. Advanced on
   * every droid signal (safeExtendSessionTimeout, i.e. session notifications
   * and registration) so short bursts that complete between heartbeat polls
   * are still recorded, and advanced lazily by getLastDroidActivityAt while a
   * session is actively working so long-running silent work stays fresh. Read
   * by HeartbeatService to skip heartbeats when all sessions are stale.
   */
  private readonly activityClock: MonotonicClock = new MonotonicClock();

  /**
   * Machine ID for this daemon instance.
   * Used to determine session timeout duration (local vs remote).
   */
  private readonly machineId: string;

  private readonly machineType: MachineType;

  private readonly sessionTimeoutMsOverride: number | undefined;

  private readonly broadcastToAuthenticatedConnections?: (
    message: DaemonBroadcastMessage
  ) => void;

  private readonly shouldRetainSessionForCleanup?: SessionCleanupRetentionQuery;

  constructor(
    machineId: string,
    machineType?: MachineType,
    options?: DroidRegistryOptions
  ) {
    this.machineId = machineId;
    this.machineType = machineType ?? MachineType.Local;
    this.sessionTimeoutMsOverride = options?.sessionTimeoutMsOverride;
    this.broadcastToAuthenticatedConnections =
      options?.broadcastToAuthenticatedConnections;
    this.shouldRetainSessionForCleanup = options?.shouldRetainSessionForCleanup;
  }

  /** Returns the session timeout for this registry's machine type. */
  getDroidSessionTimeoutMs(): number {
    switch (this.machineType) {
      case MachineType.Local:
      case MachineType.Computer:
        return (
          this.sessionTimeoutMsOverride ?? DEFAULT_DROID_SESSION_TIMEOUT_MS
        );
      case MachineType.Ephemeral:
        return DEFAULT_E2B_KILL_TIMEOUT_MS;
      default: {
        const exhaustiveCheck: never = this.machineType;
        throw new MetaError('Unknown machine type', {
          machineConnectionType: exhaustiveCheck,
        });
      }
    }
  }

  /** Returns the default session timeout for a machine type. */
  static getDroidSessionTimeoutMs(
    _machineId: string,
    machineType?: MachineType
  ): number {
    const resolvedType = machineType ?? MachineType.Local;
    switch (resolvedType) {
      case MachineType.Local:
      case MachineType.Computer:
        return DEFAULT_DROID_SESSION_TIMEOUT_MS;
      case MachineType.Ephemeral:
        return DEFAULT_E2B_KILL_TIMEOUT_MS;
      default: {
        const exhaustiveCheck: never = resolvedType;
        throw new MetaError('Unknown machine type', {
          machineConnectionType: exhaustiveCheck,
        });
      }
    }
  }

  /**
   * Maps session ID to the DroidClient instance managing that session
   */
  private droidClients: Map<string, DroidClient> = new Map();

  // SessionStart can spawn resources before initialize/load returns a session
  // to register. The same shutdown owner must retain those clients too.
  private readonly startingClients = new Set<DroidClient>();

  private shuttingDown = false;

  private shutdownPromise: Promise<void> | undefined;

  trackStartingClient(client: DroidClient): () => void {
    this.assertNotShuttingDown();
    this.startingClients.add(client);
    return () => {
      this.startingClients.delete(client);
    };
  }

  private assertNotShuttingDown(): void {
    if (this.shuttingDown) {
      throw new MetaError('Droid registry is shutting down');
    }
  }

  /**
   * Maps session ID to consolidated session state (working state, listeners, timeouts, cleanup, etc.)
   */
  private sessionStates: Map<string, DaemonSessionState> = new Map();

  /** Session IDs being registered through a non-replacing registration. */
  private exclusiveClientRegistrations = new Set<string>();

  /**
   * The session-start pull from origin for each session, started at most
   * once. Deliberately not part of sessionStates: the client-respawn path and
   * a re-run initializeSession both recreate that state, and neither may hand
   * out a second pull while (or after) the first one runs. Entries are kept
   * for the life of the daemon so a late retry still finds the claim.
   */
  private originPulls: Map<string, Promise<OriginPullOutcome | undefined>> =
    new Map();

  /**
   * User-turn submissions keyed by `sessionId:requestId`, so a client that
   * times out on a slow first message (a session-start pull can outlive the
   * RPC timeout) and retries it with the same request id awaits the original
   * submission instead of starting the agent on the same turn twice. Settled
   * acknowledgements belong to their accepting client, not its replacement.
   */
  private turnSubmissions = new Map<string, TurnSubmission>();

  private readonly taskSubagentSessionIds = new Set<string>();

  private readonly closingTaskSubagentClients = new Map<
    string,
    ClosingTaskSubagentClient
  >();

  private readonly taskSubagentCloseRetryAttempts = new Map<string, number>();

  private readonly taskSubagentCloseRetryTimers = new Map<
    string,
    ReturnType<typeof setTimeout>
  >();

  private pendingTaskSubagentSpawns = 0;

  private activeListenerLifecycleSubscribers: Set<ActiveListenerLifecycleSubscriber> =
    new Set();

  subscribeToActiveListenerLifecycle(
    subscriber: ActiveListenerLifecycleSubscriber
  ): () => void {
    this.activeListenerLifecycleSubscribers.add(subscriber);
    return () => {
      this.activeListenerLifecycleSubscribers.delete(subscriber);
    };
  }

  private readonly clientRegistrationSubscribers: Set<ClientRegistrationSubscriber> =
    new Set();

  /**
   * Hears every `registerClient` once the session's worker, tags, and
   * calling chain are all in the registry, whatever kind of connection
   * registered it. The active-listener lifecycle above speaks only for
   * interactive listeners, so a headless registration never reaches it.
   */
  subscribeToClientRegistration(
    subscriber: ClientRegistrationSubscriber
  ): () => void {
    this.clientRegistrationSubscribers.add(subscriber);
    return () => {
      this.clientRegistrationSubscribers.delete(subscriber);
    };
  }

  /**
   * Gets or creates session state for a given session ID.
   * If state doesn't exist, creates a new one with default values.
   */
  private getOrCreateSessionState(sessionId: string): DaemonSessionState {
    let state = this.sessionStates.get(sessionId);
    if (!state) {
      state = {
        workingState: DroidWorkingState.Idle,
        updatedAt: Math.floor(Date.now() / 1000), // Unix timestamp in seconds
        sessionListeners: new Set(),
        activeListener: undefined,
        cleanupFunction: undefined,
        timeout: undefined,
      };
      this.sessionStates.set(sessionId, state);
    }
    return state;
  }

  /**
   * Reserve one per-machine Task subagent process slot, throwing a
   * `task_daemon_concurrency_limit` `MetaError` when the daemon already holds
   * `maxActive` (registered plus pending) Task sessions. Returns an idempotent
   * release callback the caller must invoke once the spawn settles.
   */
  reserveTaskSubagentSlot(maxActive: number): () => void {
    if (
      this.taskSubagentSessionIds.size + this.pendingTaskSubagentSpawns >=
      maxActive
    ) {
      throw new MetaError(
        `Task subagent limit reached (${maxActive} active on this machine). Wait for a running task to finish.`,
        { reason: 'task_daemon_concurrency_limit' }
      );
    }
    this.pendingTaskSubagentSpawns += 1;
    this.recordTaskSubagentProcessCount();
    let isReleased = false;
    return () => {
      if (isReleased) {
        return;
      }
      isReleased = true;
      this.pendingTaskSubagentSpawns = Math.max(
        0,
        this.pendingTaskSubagentSpawns - 1
      );
      this.recordTaskSubagentProcessCount();
    };
  }

  /**
   * Emit the current Task-subagent process count (registered sessions plus
   * in-flight spawns) so the per-daemon concurrency ceiling can be observed.
   */
  private recordTaskSubagentProcessCount(): void {
    Metrics.setGauge(
      Metric.TASK_SUBAGENT_ACTIVE_PROCESS_COUNT,
      this.taskSubagentSessionIds.size + this.pendingTaskSubagentSpawns
    );
  }

  private syncTaskSubagentSessionMembership(
    sessionId: string,
    tags: DaemonSessionState['tags'],
    taskSubagentSlotRelease?: () => void
  ): void {
    taskSubagentSlotRelease?.();
    const wasTracked = this.taskSubagentSessionIds.has(sessionId);
    const shouldTrack = hasTaskSubagentSessionTag(tags);
    if (shouldTrack === wasTracked) {
      return;
    }
    if (shouldTrack) {
      this.taskSubagentSessionIds.add(sessionId);
    } else {
      this.taskSubagentSessionIds.delete(sessionId);
    }
    this.recordTaskSubagentProcessCount();
  }

  /**
   * Registers a new DroidClient for a given session ID and associates it with a connection.
   * If a client already exists for this session, it will be replaced.
   * Sets up activity monitoring to reset timeout on droid process events.
   * The connection becomes the preferred interactive listener for this droid client.
   */
  async registerClient(params: RegisterClientParams): Promise<void> {
    const {
      sessionId,
      droidClient,
      connection,
      cleanupFn,
      cwd,
      repoRoot,
      hostId,
      decompSessionType,
      tags,
      taskSubagentSlotRelease,
      callingSessionId,
      callingToolUseId,
      updatedAt,
      inactivityTimeoutMs,
      skipPermissionsUnsafe,
      runtimeSettingsPath,
      runtimeSettingsSource,
      runtimeSettingsSha256,
      structuredOutputFormat,
      disableInactivityTimeout,
      replaceExisting = true,
      worktreeInfo,
      worktreeLifecycle,
    } = params;

    await this.waitForTaskSubagentClose(sessionId);
    this.assertNotShuttingDown();

    const exclusiveRegistration = !replaceExisting;
    if (exclusiveRegistration) {
      if (
        this.droidClients.has(sessionId) ||
        this.exclusiveClientRegistrations.has(sessionId)
      ) {
        throw new MetaError('Droid client already registered', { sessionId });
      }
      this.exclusiveClientRegistrations.add(sessionId);
    }

    try {
      // Cancel any pending timeout for this session (reconnection case)
      this.cancelSessionTimeout(sessionId);

      const existingDroidClient = this.droidClients.get(sessionId);
      if (existingDroidClient) {
        // Clean up existing event handlers
        const existingState = this.sessionStates.get(sessionId);
        if (existingState?.cleanupFunction) {
          // The replacement worker has already loaded the session, so a
          // prompt its predecessor still held has no rerun left to rebind to.
          existingState.cleanupFunction({ resumesPendingTools: false });
        }
        // Fire and forget - close in background
        void (async () => {
          try {
            await existingDroidClient.close();
          } catch (error) {
            logException(
              error,
              '[Daemon] Failed to close existing droid client'
            );
          }
        })();
      }

      // Set this authenticated connection as the active listener for this session
      await this.verifyUserAndSetActiveListener(sessionId, connection);
      this.assertNotShuttingDown();

      // After authentication, set the droid client
      this.droidClients.set(sessionId, droidClient);
      this.startingClients.delete(droidClient);
      // Swept only now: a submission settling during authentication above is
      // still credited to the replaced client.
      if (existingDroidClient) {
        this.forgetTurnSubmissionsOwnedBy(existingDroidClient);
      }
    } finally {
      if (exclusiveRegistration) {
        this.exclusiveClientRegistrations.delete(sessionId);
      }
    }

    // Set up activity monitoring: extend timeout on any session notification
    const activityHandler = async () => {
      await this.safeExtendSessionTimeout(sessionId);
    };
    droidClient.on(DroidClientEvent.SESSION_NOTIFICATION, activityHandler);

    // Combine user cleanup with activity listener cleanup
    const combinedCleanup: SessionCleanup = (options) => {
      droidClient.off(DroidClientEvent.SESSION_NOTIFICATION, activityHandler);
      if (cleanupFn) {
        cleanupFn(options);
      }
    };

    // Get or create session state and update cleanup function.
    // Use `!== undefined` (not falsy) so legitimate empty strings aren't dropped.
    const state = this.getOrCreateSessionState(sessionId);
    state.cleanupFunction = combinedCleanup;
    // A new worker's background work is unknown until it reports it, with
    // its load result or when it goes idle.
    state.backgroundWorkCount = undefined;
    if (updatedAt !== undefined) {
      state.updatedAt = updatedAt;
    }
    if (cwd !== undefined) {
      state.cwd = cwd;
    }
    if (repoRoot !== undefined) {
      state.repoRoot = repoRoot;
    }
    if (hostId !== undefined) {
      state.hostId = hostId;
    }
    if (decompSessionType !== undefined) {
      state.decompSessionType = decompSessionType;
    }
    if (tags !== undefined) {
      state.tags = tags;
    }
    this.syncTaskSubagentSessionMembership(
      sessionId,
      state.tags,
      taskSubagentSlotRelease
    );
    if (callingSessionId !== undefined) {
      state.callingSessionId = callingSessionId;
    }
    if (callingToolUseId !== undefined) {
      state.callingToolUseId = callingToolUseId;
    }
    if (inactivityTimeoutMs !== undefined) {
      state.inactivityTimeoutMs = inactivityTimeoutMs;
    }
    if (skipPermissionsUnsafe !== undefined) {
      state.skipPermissionsUnsafe = skipPermissionsUnsafe;
    }
    if (runtimeSettingsPath !== undefined) {
      // Authority is bound to the exact path it was minted for. A registration
      // that supplies a path without authority is a downgrade, so the previous
      // source and digest must not survive attached to the new path.
      state.runtimeSettingsPath = runtimeSettingsPath;
      state.runtimeSettingsSource = runtimeSettingsSource;
      state.runtimeSettingsSha256 = runtimeSettingsSha256;
    }
    if (structuredOutputFormat !== undefined) {
      state.structuredOutputFormat = structuredOutputFormat;
    }
    if (disableInactivityTimeout !== undefined) {
      state.disableInactivityTimeout = disableInactivityTimeout;
    }
    if (worktreeInfo !== undefined) {
      state.worktreeInfo = worktreeInfo;
    }
    if (worktreeLifecycle !== undefined) {
      state.worktreeLifecycle = worktreeLifecycle;
    }

    for (const subscriber of this.clientRegistrationSubscribers) {
      try {
        subscriber(sessionId);
      } catch (error) {
        logException(error, '[Daemon] Client registration subscriber failed', {
          sessionId,
        });
      }
    }

    // Start the inactivity timeout immediately with initial timeout
    await this.safeExtendSessionTimeout(sessionId);
  }

  getWorktreeInfo(sessionId: string): WorktreeSessionInfo | undefined {
    return this.sessionStates.get(sessionId)?.worktreeInfo;
  }

  /**
   * Record the branch a session's worktree is on now. The registry is what the
   * session lists answer from and what reconciles the session's settings on
   * disk, so a branch renamed after the session started has to land here.
   */
  setWorktreeBranch(sessionId: string, branch: string): void {
    const worktreeInfo = this.sessionStates.get(sessionId)?.worktreeInfo;
    if (!worktreeInfo) {
      return;
    }
    worktreeInfo.branch = branch;
  }

  /**
   * Stop grouping an open child checkout under a parent checkout that was
   * removed. Persisted settings are updated by the lifecycle manager; this
   * keeps the registry's live session view in sync without a reload.
   */
  clearParentWorktreePath(sessionId: string, parentWorktreePath: string): void {
    const worktreeInfo = this.sessionStates.get(sessionId)?.worktreeInfo;
    if (
      !worktreeInfo?.parentWorktreePath ||
      normalizeWorktreePath(worktreeInfo.parentWorktreePath) !==
        normalizeWorktreePath(parentWorktreePath)
    ) {
      return;
    }
    delete worktreeInfo.parentWorktreePath;
  }

  /**
   * Associates a connection with an existing session. Interactive connections
   * also become the preferred interactive listener.
   * @returns true if session exists and the connection was set as listener, false if session doesn't exist
   */
  async addConnectionToSession(
    sessionId: string,
    connection: IAuthedDaemonConnection
  ): Promise<boolean> {
    if (!this.droidClients.has(sessionId)) {
      return false;
    }

    // Cancel any pending timeout for this session (activity detected)
    this.cancelSessionTimeout(sessionId);

    // Set this authenticated connection as the active listener
    await this.verifyUserAndSetActiveListener(sessionId, connection);

    // Restart the inactivity timeout with regular timeout (activity detected)
    await this.safeExtendSessionTimeout(sessionId);

    return true;
  }

  /**
   * Adds an authenticated connection to a session's listener set. Accepts
   * interactive connections and non-interactive child-IPC forwarders
   * (sourceSessionId set); only interactive connections become the preferred
   * activeListener for backwards-compatible request replay.
   */
  async verifyUserAndSetActiveListener(
    sessionId: string,
    connection: IAuthedDaemonConnection
  ): Promise<void> {
    if (!connection.interactive && connection.sourceSessionId === undefined) {
      return;
    }

    // Get or create session state
    const state = this.getOrCreateSessionState(sessionId);
    const sessionListeners = state.sessionListeners ?? new Set();
    state.sessionListeners = sessionListeners;
    const hadConnection = sessionListeners.has(connection);
    sessionListeners.add(connection);

    if (connection.interactive) {
      state.activeListener = connection;
    }
    if (!hadConnection && connection.interactive) {
      this.emitActiveListenerLifecycleEvent({
        type: ActiveListenerLifecycleEventType.Connected,
        sessionId,
        listener: connection,
      });
    }
  }

  /**
   * Retrieves the DroidClient for a given session ID.
   * @returns DroidClient if found, undefined otherwise
   */
  getDroidClient(sessionId: string): DroidClient | undefined {
    return this.droidClients.get(sessionId);
  }

  /**
   * Retrieves the session state for a given session ID.
   * @returns DaemonSessionState if found, undefined otherwise
   */
  getSessionState(sessionId: string): DaemonSessionState | undefined {
    return this.sessionStates.get(sessionId);
  }

  /**
   * Claims the single session-start pull from origin for this session.
   *
   * The first caller's `start` runs and its outcome is remembered; every
   * later caller gets that same outcome, so a client that gives up on a slow
   * first message and retries it waits for the in-flight pull instead of
   * racing it — or starting a second one on top. `firstClaim` tells the
   * caller whether reporting the outcome is its job.
   */
  claimOriginPull(
    sessionId: string,
    start: () => Promise<OriginPullOutcome | undefined>
  ): { firstClaim: boolean; outcome: Promise<OriginPullOutcome | undefined> } {
    const existing = this.originPulls.get(sessionId);
    if (existing) {
      return { firstClaim: false, outcome: existing };
    }
    if (!this.sessionStates.has(sessionId)) {
      return { firstClaim: false, outcome: Promise.resolve(undefined) };
    }

    const outcome = start();
    this.originPulls.set(sessionId, outcome);
    return { firstClaim: true, outcome };
  }

  /**
   * Queues a launch operation for recording at the head of the session's
   * first user turn. Operations are recorded in the order queued.
   * Silently dropped for a session the registry does not know: the paper
   * trail is best-effort and must never fail a launch.
   */
  queueLaunchOperation(
    sessionId: string,
    operation: QueuedLaunchOperation
  ): void {
    const state = this.sessionStates.get(sessionId);
    if (!state) {
      return;
    }
    (state.pendingLaunchOperations ??= []).push(operation);
  }

  /**
   * Claims the queued launch operations for recording. One-shot like
   * `claimOriginPull`: of two racing first-message submissions only one
   * receives them, so they enter the transcript exactly once.
   */
  claimPendingLaunchOperations(sessionId: string): QueuedLaunchOperation[] {
    const state = this.sessionStates.get(sessionId);
    const operations = state?.pendingLaunchOperations;
    if (!state || !operations) {
      return [];
    }
    state.pendingLaunchOperations = undefined;
    return operations;
  }

  /**
   * Newest-first cap on remembered turn submissions across all sessions.
   * Retries follow their original within seconds, so a shallow window is
   * plenty; the cap only exists to keep a long-lived daemon from growing a
   * map entry per turn forever.
   */
  private static readonly MAX_RETAINED_TURN_SUBMISSIONS = 64;

  /**
   * Claims the submission of one user turn, keyed by the client's request id.
   *
   * The first caller's `start` runs; a later caller with the same key gets
   * the same outcome, which is what turns a timed-out-and-retried first
   * message into one agent turn instead of two. A rejected submission is
   * forgotten immediately so the retry that follows a genuine failure runs
   * afresh rather than being handed the stale rejection.
   */
  claimTurnSubmission(
    sessionId: string,
    requestId: string | number,
    start: () => Promise<DaemonAddUserMessageResult>
  ): { firstClaim: boolean; outcome: Promise<DaemonAddUserMessageResult> } {
    const key = `${sessionId}:${requestId}`;
    const existing = this.turnSubmissions.get(key);
    if (
      existing &&
      (existing.pending ||
        (existing.client !== undefined &&
          existing.client === this.droidClients.get(sessionId) &&
          existing.client.isConnected !== false))
    ) {
      return { firstClaim: false, outcome: existing.outcome };
    }

    const outcome = start();
    const submission: TurnSubmission = { outcome, pending: true };
    this.turnSubmissions.set(key, submission);
    outcome.then(
      () => {
        // Submission may respawn the worker. Only that worker's acknowledgement
        // can dedupe a later retry; a replacement has lost its executable queue.
        submission.client = this.droidClients.get(sessionId);
        submission.pending = false;
      },
      () => {
        if (this.turnSubmissions.get(key) === submission) {
          this.turnSubmissions.delete(key);
        }
      }
    );
    while (
      this.turnSubmissions.size > DroidRegistry.MAX_RETAINED_TURN_SUBMISSIONS
    ) {
      const oldest = this.turnSubmissions.keys().next().value;
      if (oldest === undefined) {
        break;
      }
      this.turnSubmissions.delete(oldest);
    }
    return { firstClaim: true, outcome };
  }

  /**
   * A settled submission is only reused while its owning client is still the
   * registered one, so once that client leaves the registry its entries can
   * never be reused. Dropping them keeps the retention cap from pinning a
   * closed client (and, in shared-process mode, its whole agent runtime).
   * Pending submissions carry no owner yet and stay joinable by retries.
   */
  private forgetTurnSubmissionsOwnedBy(client: DroidClient): void {
    for (const [key, submission] of this.turnSubmissions) {
      if (!submission.pending && submission.client === client) {
        this.turnSubmissions.delete(key);
      }
    }
  }

  /**
   * Checks if a session ID has an active DroidClient.
   */
  hasDroidClient(sessionId: string): boolean {
    return this.droidClients.has(sessionId);
  }

  /**
   * Unregisters and cleans up a DroidClient for a given session ID.
   * Also cleans up listener tracking for this session.
   * @returns true if a client was removed, false if no client existed
   */
  async unregisterDroidClient(
    sessionId: string,
    options?: UnregisterDroidClientOptions
  ): Promise<boolean> {
    const registeredClient = this.droidClients.get(sessionId);
    const closingEntry = this.closingTaskSubagentClients.get(sessionId);
    const client = registeredClient ?? closingEntry?.client;
    if (!client) {
      return false;
    }

    if (!registeredClient && closingEntry) {
      try {
        await this.closeTrackedTaskSubagent(closingEntry, options);
      } catch (error) {
        this.scheduleTaskSubagentCloseRetry(sessionId, closingEntry, options);
        throw error;
      }
      this.finishTaskSubagentClose(sessionId, closingEntry);
      return true;
    }

    // Cancel any pending session timeout
    this.cancelSessionTimeout(sessionId);

    // Clean up event handlers first
    const state = this.sessionStates.get(sessionId);
    if (state?.cleanupFunction) {
      state.cleanupFunction({
        resumesPendingTools: options?.skipGracefulInterrupt ?? false,
      });
    }

    // Remove synchronously before awaiting close so registry membership
    // continues to mean the client is routable.
    if (this.droidClients.get(sessionId) === registeredClient) {
      this.droidClients.delete(sessionId);
    }
    this.forgetTurnSubmissionsOwnedBy(client);
    const holdsTaskCapacity = this.taskSubagentSessionIds.has(sessionId);
    if (holdsTaskCapacity) {
      this.closingTaskSubagentClients.set(sessionId, {
        client,
        closeOptions: options,
      });
    }

    this.emitActiveListenerLifecycleEvent({
      type: ActiveListenerLifecycleEventType.SessionClosed,
      sessionId,
    });

    // The connection remains authenticated and can still receive
    // droidWorkingState broadcasts. It will be removed from
    // authenticatedWebSockets when it disconnects.
    if (!holdsTaskCapacity) {
      this.sessionStates.delete(sessionId);
    }

    if (holdsTaskCapacity) {
      const trackedClose = this.closingTaskSubagentClients.get(sessionId);
      if (trackedClose) {
        try {
          await this.closeTrackedTaskSubagent(trackedClose, options);
        } catch (error) {
          this.scheduleTaskSubagentCloseRetry(sessionId, trackedClose, options);
          throw error;
        }
        this.finishTaskSubagentClose(sessionId, trackedClose);
      }
      return true;
    }

    try {
      await this.interruptAndCloseDroidClient(client, options);
    } catch (error) {
      logException(
        error,
        '[Daemon] Failed to close droid client during unregister'
      );
      return true;
    }
    return true;
  }

  /**
   * Waits for an already-started close of this Task session before a same-id
   * reload registers its replacement. This preserves the one-process-per-
   * session invariant without making inactivity recovery race process exit.
   */
  async waitForTaskSubagentClose(sessionId: string): Promise<void> {
    const entry = this.closingTaskSubagentClients.get(sessionId);
    if (!entry) {
      return;
    }
    try {
      await this.closeTrackedTaskSubagent(entry);
    } catch (error) {
      this.scheduleTaskSubagentCloseRetry(sessionId, entry);
      throw error;
    }
    this.finishTaskSubagentClose(sessionId, entry);
  }

  /**
   * Permanently close admission before joining registered and starting clients.
   * Unlike unregisterAllDroidClients(), this registry cannot be reused afterward.
   */
  shutdown(
    sessionsWithPendingElicitations?: ReadonlySet<string>
  ): Promise<void> {
    if (!this.shutdownPromise) {
      this.shuttingDown = true;
      this.shutdownPromise = this.unregisterAllDroidClients(
        sessionsWithPendingElicitations
      );
    }
    return this.shutdownPromise;
  }

  /**
   * Unregisters and cleans up all DroidClients.
   * Also clears listener tracking and cancels all pending timeouts.
   * Useful for shutdown scenarios.
   */
  async unregisterAllDroidClients(
    sessionsWithPendingElicitations?: ReadonlySet<string>
  ): Promise<void> {
    // Cancel all pending timeouts first. Dropping the handle also invalidates
    // an expiry still awaiting its retention query, which would otherwise
    // pass its identity check while clients close and reap or re-arm.
    for (const state of this.sessionStates.values()) {
      if (state.timeout) {
        clearTimeout(state.timeout);
        state.timeout = undefined;
      }
    }

    // Clean up all event handlers
    for (const [sessionId, state] of this.sessionStates.entries()) {
      if (state.cleanupFunction) {
        state.cleanupFunction({
          resumesPendingTools:
            sessionsWithPendingElicitations?.has(sessionId) ?? false,
        });
      }
    }

    const trackedEntries = Array.from(this.closingTaskSubagentClients.values());
    const trackedClients = new Set(trackedEntries.map(({ client }) => client));
    const closePromises = [
      ...Array.from(this.startingClients).map(async (client) => {
        try {
          // Initialization can still be blocked on SessionStart. Closing the
          // transport cancels it; an interrupt RPC would wait behind it.
          await client.close();
        } catch (error) {
          logException(error, '[Daemon] Failed to close starting droid client');
        } finally {
          this.startingClients.delete(client);
        }
      }),
      ...Array.from(this.droidClients.entries())
        .filter(([, client]) => !trackedClients.has(client))
        .map(async ([sessionId, client]) => {
          try {
            await this.interruptAndCloseDroidClient(client, {
              skipGracefulInterrupt:
                sessionsWithPendingElicitations?.has(sessionId) ?? false,
            });
          } catch (error) {
            logException(
              error,
              '[Daemon] Failed to close droid client during shutdown'
            );
          }
        }),
      ...trackedEntries.map(async (entry) => {
        try {
          await this.closeTrackedTaskSubagent(entry);
        } catch (error) {
          logException(
            error,
            '[Daemon] Failed to close tracked Task subagent during shutdown'
          );
        }
      }),
    ];
    await Promise.all(closePromises);
    this.droidClients.clear();
    const hadTaskSubagentCapacity =
      this.taskSubagentSessionIds.size > 0 ||
      this.pendingTaskSubagentSpawns > 0;
    this.taskSubagentSessionIds.clear();
    this.closingTaskSubagentClients.clear();
    for (const timer of this.taskSubagentCloseRetryTimers.values()) {
      clearTimeout(timer);
    }
    this.taskSubagentCloseRetryTimers.clear();
    this.taskSubagentCloseRetryAttempts.clear();
    this.pendingTaskSubagentSpawns = 0;
    if (hadTaskSubagentCapacity) {
      this.recordTaskSubagentProcessCount();
    }

    for (const sessionId of this.sessionStates.keys()) {
      this.emitActiveListenerLifecycleEvent({
        type: ActiveListenerLifecycleEventType.SessionClosed,
        sessionId,
      });
    }

    this.sessionStates.clear();
    this.originPulls.clear();
    this.turnSubmissions.clear();
  }

  private async interruptAndCloseDroidClient(
    client: DroidClient,
    options?: UnregisterDroidClientOptions
  ): Promise<void> {
    if (!options?.skipGracefulInterrupt) {
      try {
        await client.interruptSession();
      } catch (error) {
        // An ended process has nothing left to interrupt, and its client
        // already reported the exit.
        if (!(error instanceof ProcessExitError)) {
          logException(
            error,
            '[Daemon] Failed to interrupt droid client before close'
          );
        }
      }
    }
    await client.close({
      closeTransportFirst: options?.skipGracefulInterrupt,
    });
  }

  private async closeTrackedTaskSubagent(
    entry: ClosingTaskSubagentClient,
    options = entry.closeOptions
  ): Promise<void> {
    if (!entry.closePromise) {
      const closePromise = this.interruptAndCloseDroidClient(
        entry.client,
        options
      );
      entry.closePromise = closePromise;
      const clearClosePromise = () => {
        if (entry.closePromise === closePromise) {
          entry.closePromise = undefined;
        }
      };
      void closePromise.then(clearClosePromise, clearClosePromise);
    }
    await entry.closePromise;
  }

  private finishTaskSubagentClose(
    sessionId: string,
    entry: ClosingTaskSubagentClient
  ): void {
    if (this.closingTaskSubagentClients.get(sessionId) !== entry) {
      return;
    }
    this.closingTaskSubagentClients.delete(sessionId);
    const retryTimer = this.taskSubagentCloseRetryTimers.get(sessionId);
    if (retryTimer) {
      clearTimeout(retryTimer);
      this.taskSubagentCloseRetryTimers.delete(sessionId);
    }
    this.taskSubagentCloseRetryAttempts.delete(sessionId);
    if (this.taskSubagentSessionIds.delete(sessionId)) {
      this.recordTaskSubagentProcessCount();
    }
    this.sessionStates.delete(sessionId);
  }

  private scheduleTaskSubagentCloseRetry(
    sessionId: string,
    entry: ClosingTaskSubagentClient,
    options?: UnregisterDroidClientOptions
  ): void {
    if (
      this.taskSubagentCloseRetryTimers.has(sessionId) ||
      this.closingTaskSubagentClients.get(sessionId) !== entry
    ) {
      return;
    }
    const attempt = this.taskSubagentCloseRetryAttempts.get(sessionId) ?? 0;
    if (attempt >= TASK_SUBAGENT_CLOSE_RETRY_LIMIT) {
      if (attempt === TASK_SUBAGENT_CLOSE_RETRY_LIMIT) {
        this.taskSubagentCloseRetryAttempts.set(sessionId, attempt + 1);
        logException(
          new MetaError('Task subagent close retries exhausted', {
            sessionId,
            attempt,
          }),
          '[Daemon] Task subagent close retries exhausted'
        );
      }
      return;
    }
    this.taskSubagentCloseRetryAttempts.set(sessionId, attempt + 1);
    const timer = setTimeout(
      () => {
        this.taskSubagentCloseRetryTimers.delete(sessionId);
        void this.closeTrackedTaskSubagent(entry, options).then(
          () => this.finishTaskSubagentClose(sessionId, entry),
          () => this.scheduleTaskSubagentCloseRetry(sessionId, entry, options)
        );
      },
      TASK_SUBAGENT_CLOSE_RETRY_BASE_MS * 2 ** attempt
    );
    timer.unref?.();
    this.taskSubagentCloseRetryTimers.set(sessionId, timer);
  }

  /**
   * Returns the number of active DroidClients.
   */
  getDroidClientCount(): number {
    return this.droidClients.size;
  }

  /**
   * Gets all active session IDs.
   */
  getAllSessionIds(): string[] {
    return Array.from(this.droidClients.keys());
  }

  /**
   * Sets the message count for a session.
   * Called when initializing or loading a session.
   * @param sessionId The session ID
   * @param count The message count
   */
  setMessagesCount(sessionId: string, count: number): void {
    const state = this.sessionStates.get(sessionId);
    if (state) {
      state.messagesCount = count;
    }
  }

  setSessionTags(
    sessionId: string,
    tags: DaemonSessionState['tags'],
    taskSubagentSlotRelease?: () => void
  ): void {
    const state = this.sessionStates.get(sessionId);
    if (state) {
      state.tags = tags;
      this.syncTaskSubagentSessionMembership(
        sessionId,
        tags,
        taskSubagentSlotRelease
      );
    } else {
      taskSubagentSlotRelease?.();
    }
  }

  setSessionCwd(sessionId: string, cwd: string): void {
    const state = this.sessionStates.get(sessionId);
    if (state) {
      state.cwd = cwd;
    }
  }

  /**
   * Move an open session back to the repository its removed worktree came
   * from. Clearing the live worktree identity prevents the opened-session
   * reconciliation pass from restoring metadata that unarchive removed from
   * disk.
   */
  moveSessionToRepoRoot(sessionId: string, repoRoot: string): void {
    const state = this.sessionStates.get(sessionId);
    if (!state) {
      return;
    }
    state.cwd = repoRoot;
    state.repoRoot = repoRoot;
    delete state.worktreeInfo;
    delete state.worktreeLifecycle;
  }

  markUserAttentionRequested(sessionId: string): void {
    const state = this.getOrCreateSessionState(sessionId);
    state.updatedAt = Math.floor(Date.now() / 1000);
  }

  setSessionArchivedAt(sessionId: string, archivedAt: string | null): void {
    const state = this.sessionStates.get(sessionId);
    if (!state) {
      return;
    }
    if (archivedAt === null) {
      delete state.archivedAt;
    } else {
      state.archivedAt = archivedAt;
    }
  }

  /**
   * Gets all active sessions with their working states.
   * `worktreesRoot` is the resolved configured fallback used when grouping a
   * session whose checkout has been removed. Per-session worktree metadata
   * takes precedence when available.
   * Returns an array of objects with sessionId, workingState, timestamp, cwd, messagesCount, and callingSessionId.
   */
  getAllSessionsWithStates(worktreesRoot?: string): SessionWithState[] {
    return this.getLiveSessionIds().map((sessionId) => {
      const state = this.sessionStates.get(sessionId);
      const lookup = DroidRegistry.getUnpinnedRootLookup(state, worktreesRoot);
      return DroidRegistry.toSessionWithState(
        sessionId,
        state,
        lookup
          ? resolveCheckoutRoot(lookup.cwd, lookup.worktreesRoot)
          : state?.repoRoot
      );
    });
  }

  /**
   * {@link getAllSessionsWithStates} for the daemon's session list: a session
   * without a pinned root has it resolved without blocking the event loop, so
   * a resumed session in an unreachable folder cannot stall other requests.
   */
  async getAllSessionsWithStatesAsync(
    worktreesRoot?: string
  ): Promise<SessionWithState[]> {
    return Promise.all(
      this.getLiveSessionIds().map(async (sessionId) => {
        // A copy, so a directory change while the root is being resolved
        // cannot pair the new directory with the old directory's root.
        const currentState = this.sessionStates.get(sessionId);
        const state = currentState ? { ...currentState } : undefined;
        const lookup = DroidRegistry.getUnpinnedRootLookup(
          state,
          worktreesRoot
        );
        return DroidRegistry.toSessionWithState(
          sessionId,
          state,
          lookup
            ? await resolveCheckoutRootAsync(lookup.cwd, lookup.worktreesRoot)
            : state?.repoRoot
        );
      })
    );
  }

  private getLiveSessionIds(): string[] {
    return Array.from(
      new Set([
        ...this.droidClients.keys(),
        ...this.closingTaskSubagentClients.keys(),
      ])
    );
  }

  /**
   * Only the create-session path pins `repoRoot`; `handleLoadSession`
   * re-registers a session without it, so a resumed session (or any session
   * after a daemon restart) is resolved from its `cwd`. Resolving to the
   * checkout `cwd` sits in keeps both paths in agreement — collapsing a linked
   * worktree into its main repository would both bury sessions from a worktree
   * the user created themselves and move a session between groups depending on
   * whether it was resumed.
   */
  private static getUnpinnedRootLookup(
    state: DaemonSessionState | undefined,
    worktreesRoot: string | undefined
  ): { cwd: string; worktreesRoot?: string } | undefined {
    if (state?.repoRoot !== undefined || !state?.cwd) return undefined;
    return {
      cwd: state.cwd,
      worktreesRoot: state.worktreeInfo?.worktreesRoot ?? worktreesRoot,
    };
  }

  private static toSessionWithState(
    sessionId: string,
    state: DaemonSessionState | undefined,
    repoRoot: string | undefined
  ): SessionWithState {
    const worktree = state?.worktreeInfo
      ? {
          branch: state.worktreeInfo.branch,
          // Unset for a checkout nobody recorded a lifecycle for; the
          // auto-delete budget reads this, so an assumed "ephemeral"
          // would put a pre-existing worktree up for deletion.
          lifecycle: state.worktreeLifecycle,
          path: state.worktreeInfo.path,
          ...(state.worktreeInfo.parentWorktreePath
            ? {
                parentWorktreePath: state.worktreeInfo.parentWorktreePath,
              }
            : {}),
          // Provenance, not the grouping key above: the repository the
          // checkout was cut from. `handleListOpenedSessions` writes this
          // back into the session's settings, and the lifecycle passes run
          // git against it (pruning, branch deletion, setup profiles), so it
          // has to stay the main repository.
          repoRoot: state.worktreeInfo.repoRoot,
        }
      : undefined;
    return {
      sessionId,
      workingState: state?.workingState || DroidWorkingState.Idle,
      backgroundWorkCount: state?.backgroundWorkCount,
      updatedAt: state?.updatedAt || Math.floor(Date.now() / 1000),
      cwd: state?.cwd,
      repoRoot,
      hostId: state?.hostId,
      decompSessionType: state?.decompSessionType,
      tags: state?.tags,
      archivedAt: state?.archivedAt,
      messagesCount: state?.messagesCount,
      callingSessionId: state?.callingSessionId,
      callingToolUseId: state?.callingToolUseId,
      worktree,
    };
  }

  /**
   * Gets the active listener connection for a specific session.
   * @returns The active listener connection, or undefined if no listener is set
   */
  getActiveListenerForSession(
    sessionId: string
  ): IAuthedDaemonConnection | undefined {
    return this.sessionStates.get(sessionId)?.activeListener;
  }

  getListenersForSession(sessionId: string): IAuthedDaemonConnection[] {
    const state = this.sessionStates.get(sessionId);
    if (!state) {
      return [];
    }

    return Array.from(state.sessionListeners ?? []);
  }

  /**
   * Whether listener/client presence is a bounded proxy for recent use.
   * Connected or working sessions always count. An idle disconnected client
   * counts only when the daemon's inactivity cleanup will eventually unload
   * it; CLI sessions can disable that timeout and must not pin cleanup forever.
   */
  isSessionRecentlyUsedForCleanup(sessionId: string): boolean {
    if (!this.droidClients.has(sessionId)) {
      return false;
    }
    const state = this.sessionStates.get(sessionId);
    if (!state) {
      return false;
    }
    return (
      state.workingState !== DroidWorkingState.Idle ||
      (state.sessionListeners?.size ?? 0) > 0 ||
      state.disableInactivityTimeout !== true
    );
  }

  /** Records the background work a worker reported; one that reports none leaves it as it was. */
  noteSessionBackgroundWork(
    sessionId: string,
    backgroundWork: number | undefined
  ): void {
    if (backgroundWork === undefined) return;
    this.getOrCreateSessionState(sessionId).backgroundWorkCount =
      backgroundWork;
  }

  private static shouldBroadcastDaemonWide(notificationType: string): boolean {
    return (
      notificationType ===
        SessionNotificationType.DROID_WORKING_STATE_CHANGED ||
      notificationType === SessionNotificationType.SESSION_TITLE_UPDATED
    );
  }

  /**
   * Broadcasts a message for a session. The broadcast strategy depends on the notification type:
   * - Working-state and title notifications fan out to all interactive daemon connections
   * - Critical requests (e.g. permission requests) go only to interactive listeners
   * - Other notifications fan out to interactive listeners plus filtered
   *   child-IPC forwarders per shouldForwardToFilteredListener
   *
   * @throws {MetaError} If message is a critical request (e.g., permission request) and sending fails
   */
  broadcastForSession(
    sessionId: string,
    message: DaemonBroadcastMessage,
    listenerOverride?: IAuthedDaemonConnection
  ): void {
    // Parse and check if this is a droidWorkingState notification
    const parseResult = DaemonSessionNotificationSchema.safeParse(message);

    if (
      parseResult.success &&
      parseResult.data.params.notification.type ===
        SessionNotificationType.DROID_WORKING_STATE_CHANGED
    ) {
      // TypeScript now knows notification is DroidWorkingStateChangedNotification.
      // Update registry state, then continue to fan out only to this session's listeners.
      const { newState, backgroundWork } = parseResult.data.params.notification;

      const state = this.getOrCreateSessionState(sessionId);
      state.workingState = newState;
      this.noteSessionBackgroundWork(sessionId, backgroundWork);
    }

    // Recency policy: refresh `updatedAt` only for visible conversation
    // activity (message creation and completed agent turns). User-attention
    // requests are timestamped when they are created, not when replayed.
    const isConversationActivityNotification =
      parseResult.success &&
      (parseResult.data.params.notification.type ===
        SessionNotificationType.CREATE_MESSAGE ||
        parseResult.data.params.notification.type ===
          SessionNotificationType.AGENT_TURN_COMPLETED);
    if (isConversationActivityNotification) {
      const state = this.getOrCreateSessionState(sessionId);
      state.updatedAt = Math.floor(Date.now() / 1000);
    }

    const shouldBroadcastDaemonWide =
      parseResult.success &&
      message.type === 'notification' &&
      DroidRegistry.shouldBroadcastDaemonWide(
        parseResult.data.params.notification.type
      );

    // Check if this is a critical request (permission requests, etc.)
    const isCriticalRequest = message.type === 'request';

    if (!listenerOverride && shouldBroadcastDaemonWide) {
      this.broadcastToAllDaemonConnections(message);
      return;
    }

    let listeners: IAuthedDaemonConnection[];
    if (listenerOverride) {
      listeners = [listenerOverride];
    } else {
      listeners = this.getListenersForSession(sessionId);
    }

    if (isCriticalRequest) {
      const interactiveListeners = listeners.filter(
        (listener) => listener.interactive
      );
      if (interactiveListeners.length === 0) {
        throw new MetaError('No interactive listener for critical request', {
          sessionId,
          method: 'method' in message ? message.method : 'unknown',
        });
      }

      let delivered = false;
      let lastError: unknown;
      for (const listener of interactiveListeners) {
        try {
          listener.sendMessage(message);
          delivered = true;
        } catch (error) {
          lastError = error;
          logException(error, '[Daemon] Failed to send request to connection', {
            sessionId,
          });
        }
      }

      if (!delivered) {
        throw new MetaError('Failed to send critical request to connection', {
          cause: lastError,
          sessionId,
          method: 'method' in message ? message.method : 'unknown',
        });
      }
      return;
    }

    const forwardToFilteredListener = shouldForwardToFilteredListener(message);

    for (const listener of listeners) {
      if (!listener.interactive && !forwardToFilteredListener) {
        continue;
      }
      try {
        listener.sendMessage(message);
      } catch (error) {
        logException(
          error,
          '[Daemon] Failed to send notification to connection',
          {
            sessionId,
          }
        );
      }
    }
  }

  /**
   * Delegates a message to the connection layer for delivery to every
   * authenticated daemon connection. Used specifically for droidWorkingState
   * notifications that all clients should receive.
   */
  private broadcastToAllDaemonConnections(
    message: DaemonBroadcastMessage
  ): void {
    if (!this.broadcastToAuthenticatedConnections) {
      logInfo(
        '[Daemon] Authenticated connection broadcaster not set - skipping broadcast to all connections'
      );
      return;
    }

    this.broadcastToAuthenticatedConnections(message);
  }

  /**
   * Fans out a cron state-change to every authenticated daemon connection.
   * Target of the `CronRegistry.onChange` callback.
   */
  broadcastCronStateChanged(
    params: DaemonCronStateChangedNotificationParams
  ): void {
    const message: DaemonCronStateChangedNotification = {
      type: 'notification',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DaemonCronEvent.STATE_CHANGED,
      params,
    };

    this.broadcastToAllDaemonConnections(message);
  }

  /**
   * Fans out a session's new archive state to every authenticated daemon
   * connection, so a client session list drops (or restores) the session even
   * when the archive started in the daemon rather than in that client.
   */
  broadcastSessionArchiveStateChanged(
    params: DaemonSessionArchiveStateChangedNotificationParams
  ): void {
    const message: DaemonSessionArchiveStateChangedNotification = {
      type: 'notification',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DaemonSessionEvent.ARCHIVE_STATE_CHANGED,
      params,
    };

    this.broadcastToAllDaemonConnections(message);
  }

  /**
   * Fans out a worktree checkout's new branch to every authenticated daemon
   * connection. Daemon-wide and keyed by checkout rather than by session: every
   * session in the checkout shares the branch, and the checkout outlives them.
   */
  broadcastWorktreeBranchChanged(
    params: DaemonWorktreeBranchChangedNotificationParams
  ): void {
    const message: DaemonWorktreeBranchChangedNotification = {
      type: 'notification',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DaemonWorktreeEvent.BRANCH_CHANGED,
      params,
    };

    this.broadcastToAllDaemonConnections(message);
  }

  /** Fans a removed checkout out so every client can clear child grouping. */
  broadcastWorktreeRemoved(
    params: DaemonWorktreeRemovedNotificationParams
  ): void {
    const message: DaemonWorktreeRemovedNotification = {
      type: 'notification',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DaemonWorktreeEvent.REMOVED,
      params,
    };

    this.broadcastToAllDaemonConnections(message);
  }

  /**
   * Fans out transient messages to every authenticated daemon connection.
   * Daemon-wide rather than per-session on purpose: launch operations can run
   * before the session is registered, so it has no listeners yet.
   */
  broadcastOptimisticMessage(
    params: DaemonOptimisticMessageNotificationParams
  ): void {
    const message: DaemonOptimisticMessageNotification = {
      type: 'notification',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DaemonSessionEvent.OPTIMISTIC_MESSAGE,
      params,
    };

    this.broadcastToAllDaemonConnections(message);
  }

  /**
   * Handles connection disconnection by removing the connection-to-session mapping.
   * Sessions remain alive and their existing inactivity timeouts continue to run.
   * Timeouts are automatically reset when the droid process emits events, so sessions
   * will only be cleaned up after the configured timeout period of inactivity.
   * @returns Session IDs that were actively listening on this connection.
   */
  scheduleCleanupForConnection(connection: IAuthedDaemonConnection): string[] {
    const affectedSessionIds: string[] = [];

    for (const [sessionId, state] of this.sessionStates.entries()) {
      const sessionListeners = state.sessionListeners;
      if (!sessionListeners?.has(connection)) {
        continue;
      }

      sessionListeners.delete(connection);
      if (state.activeListener === connection) {
        const remainingInteractive = Array.from(sessionListeners).filter(
          (listener) => listener.interactive
        );
        state.activeListener = remainingInteractive.at(-1);
      }
      affectedSessionIds.push(sessionId);
      if (connection.interactive) {
        this.emitActiveListenerLifecycleEvent({
          type: ActiveListenerLifecycleEventType.Disconnected,
          sessionId,
          listener: connection,
        });
      }
    }

    if (affectedSessionIds.length > 0) {
      logInfo(
        '[Daemon] Connection disconnected, keeping sessions alive with inactivity monitoring',
        {
          sessionIds: affectedSessionIds,
        }
      );
    }

    return affectedSessionIds;
  }

  private async extendSessionTimeout(sessionId: string): Promise<void> {
    // Cancel before yielding: an expiry awaiting its retention query compares
    // against this handle, and must see the activity even if its verdict
    // resumes before this extension does.
    this.cancelSessionTimeout(sessionId);

    // Ensure this method is truly async to allow Vitest fake timers to work correctly
    await Promise.resolve();

    // Session might have been removed
    const armedClient = this.droidClients.get(sessionId);
    if (!armedClient) {
      return;
    }

    const sessionState = this.sessionStates.get(sessionId);
    if (sessionState?.disableInactivityTimeout) {
      return;
    }
    const timeoutMs =
      sessionState?.inactivityTimeoutMs ?? this.getDroidSessionTimeoutMs();

    const armedTimeout: ReturnType<typeof setTimeout> = setTimeout(() => {
      void this.handleSessionInactivityExpiry({
        sessionId,
        timeoutMs,
        armedTimeout,
        armedClient,
      });
    }, timeoutMs);

    // Store timeout in session state
    const state = this.getOrCreateSessionState(sessionId);
    state.timeout = armedTimeout;
  }

  /**
   * Resolve one armed inactivity timer. The host may still own work on a
   * session that looks idle from the daemon's side (a silent descendant Task,
   * or a completion it has not yet handed to the parent), so it is asked
   * before the session is either told about the cleanup or torn down.
   *
   * The answer is re-asked at every expiry and only ever buys another bounded
   * window, so retention can never latch the timeout off.
   */
  private async handleSessionInactivityExpiry(params: {
    sessionId: string;
    timeoutMs: number;
    armedTimeout: ReturnType<typeof setTimeout>;
    armedClient: DroidClient;
  }): Promise<void> {
    const { sessionId, timeoutMs, armedTimeout, armedClient } = params;

    if (this.shouldRetainSessionForCleanup) {
      let retain = false;
      try {
        retain = await this.shouldRetainSessionForCleanup({
          sessionId,
          activeSessionIds: this.getAllSessionIds(),
        });
      } catch (error) {
        logException(error, '[Daemon] Session cleanup retention query failed');
      }

      // The answer describes the session as it was when this timer fired.
      // A newer timer or a different client means another decision already
      // superseded this one, and acting on it would either reap a session
      // that has since become active or re-arm on top of a fresh timer.
      if (
        this.sessionStates.get(sessionId)?.timeout !== armedTimeout ||
        this.droidClients.get(sessionId) !== armedClient
      ) {
        return;
      }

      if (retain) {
        logInfo(
          '[Daemon] Retaining inactive droid session for host-owned work',
          {
            sessionId,
          }
        );
        await this.scheduleSessionTimeout(sessionId);
        return;
      }
    }

    logInfo('[Daemon] Cleaning up inactive droid session', { sessionId });

    // Send inactivity notification to all connected clients
    const timeoutSeconds = timeoutMs / 1000;
    const sessionInactivityNotification: SessionInactivityNotification = {
      type: DaemonSpecificNotificationType.SESSION_INACTIVITY,
      message: 'Session cleaned up after inactivity',
      timestamp: Date.now(),
      timeoutSeconds,
    };
    const daemonNotification: DaemonSessionNotification = {
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      jsonrpc: JSONRPC_VERSION,
      type: 'notification',
      method: DaemonDroidEvent.SESSION_NOTIFICATION as const,
      params: {
        sessionId,
        notification: sessionInactivityNotification,
      },
    };

    this.broadcastForSession(sessionId, daemonNotification);

    logInfo('[Daemon] Sent inactivity notification to clients', {
      sessionId,
    });

    try {
      await this.unregisterDroidClient(sessionId, {
        skipGracefulInterrupt: true,
      });
      await deleteSessionIfEmptyDraft(sessionId);
    } catch (error) {
      logException(error, '[Daemon] Failed to reap inactive droid client');
    }
  }

  /**
   * Safely schedules cleanup for a specific session after timeout
   * @param sessionId The session ID to schedule cleanup for
   */
  /**
   * Returns the timestamp (ms) of the last droid activity across all sessions.
   */
  getLastDroidActivityAt(): number {
    if (this.hasActiveDroidWorkingState()) {
      this.activityClock.update();
    }

    return this.activityClock.now();
  }

  /**
   * Returns true if any registered session is in a working state that
   * represents in-flight droid work (thinking, streaming, executing a tool,
   * or compacting).
   *
   * Scanning every session (not just one) makes this mission-aware: a busy
   * worker session keeps the sandbox alive even when the orchestrator parent
   * has gone Idle after a background delegation. For foreground delegation the
   * parent itself stays in ExecutingTool while it awaits the worker.
   *
   * Idle and WaitingForToolConfirmation are intentionally treated as inactive:
   * the former means nothing is in flight, and the latter is gated on a human
   * decision and must not pin a sandbox open indefinitely.
   */
  private hasActiveDroidWorkingState(): boolean {
    for (const state of this.sessionStates.values()) {
      if (DROID_RUNNING_STATES.has(state.workingState)) {
        return true;
      }
    }
    return false;
  }

  public async safeExtendSessionTimeout(sessionId: string): Promise<void> {
    // Only extend if the session still exists
    if (!this.droidClients.has(sessionId)) {
      return;
    }

    this.activityClock.update();

    return await this.scheduleSessionTimeout(sessionId);
  }

  /**
   * Arms the inactivity timer, coalescing concurrent callers. Unlike
   * `safeExtendSessionTimeout` this does not record droid activity: a
   * retention re-arm keeps the session loaded without claiming the droid
   * itself did anything.
   */
  private scheduleSessionTimeout(sessionId: string): Promise<void> {
    // Check if another call is already extending this session's timeout
    const existingPromise = this.extendingTimeouts.get(sessionId);
    if (existingPromise) {
      return existingPromise;
    }

    // Create and track the extension promise. The map entry is only cleared
    // by the extension that owns it, so a successor armed while this one was
    // in flight is never dropped from the map behind its own callers.
    let extensionPromise: Promise<void> | undefined;
    const runExtension = async (): Promise<void> => {
      try {
        await this.extendSessionTimeout(sessionId);
      } finally {
        if (this.extendingTimeouts.get(sessionId) === extensionPromise) {
          this.extendingTimeouts.delete(sessionId);
        }
      }
    };
    extensionPromise = runExtension();

    this.extendingTimeouts.set(sessionId, extensionPromise);
    return extensionPromise;
  }

  /**
   * Cancels scheduled cleanup for a session (e.g., when client reconnects)
   */
  private cancelSessionTimeout(sessionId: string): void {
    const state = this.sessionStates.get(sessionId);
    if (state?.timeout) {
      clearTimeout(state.timeout);
      state.timeout = undefined;
    }
  }

  private emitActiveListenerLifecycleEvent(
    event: ActiveListenerLifecycleEvent
  ): void {
    for (const subscriber of this.activeListenerLifecycleSubscribers) {
      try {
        subscriber(event);
      } catch (error) {
        logException(
          error,
          '[Daemon] Active listener lifecycle subscriber failed',
          {
            type: event.type,
            sessionId: event.sessionId,
          }
        );
      }
    }
  }
}
