import { EventEmitter } from 'eventemitter3';

import { SessionLoadState } from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidWorkingState,
  SessionNotificationType,
  TERMINAL_TASK_INVOCATION_STATUSES,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import {
  DEFAULT_SETTINGS_STORE_SESSION_ID,
  PENDING_SETTINGS_STORE_SESSION_ID,
} from './constants';
import { SessionStateEvent } from './enums';
import { isDaemonQueuedMessageKind } from './queuedUserMessageHelpers';
import { SessionStateManager } from './SessionStateManager';
import { canonicalizeSessionMessages, SessionStore } from './SessionStore';
import { logInfo, logWarn, MetaError } from '../../deps';
import { OptimisticSubmitStatus } from '../core/enums';
import { AskUserRequestHandler } from '../handlers/AskUserRequestHandler';
import { PendingUserActionStore } from '../handlers/PendingUserActionStore';
import { PermissionRequestHandler } from '../handlers/PermissionRequestHandler';
import { PickOptionsRequestHandler } from '../handlers/PickOptionsRequestHandler';

import type { QueuedUserMessageKind } from './enums';
import type {
  QueuedUserMessageState,
  SessionStateEvents,
  SessionStateEventEmitter,
  SessionStateEventName,
  SessionStateEventPayload,
  SessionTodoList,
} from './types';
import type { PendingOptimisticSubmit } from '../core/types';
import type {
  PendingAskUserRequest,
  PendingPermission,
  PromptEventListener,
} from '../handlers/types';
import type {
  PendingSpecHandoffStart,
  SessionLoadReplayOptions,
  ToolProgressNotifier,
} from '../types';
import type { DaemonSessionNotificationParams } from '@factory/droid-sdk-core/protocol/daemon';
import type { SubagentInvocationSummary } from '@factory/droid-sdk-core/protocol/droid';
import type {
  ContentBlock,
  FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';

type StateChangeListener = (
  sessionId: string,
  newState: SessionLoadState
) => void;

interface HandleNotificationOptions {
  /**
   * Keep controller-owned prompt state when the daemon worker becomes
   * inactive. Load state and working state are separate for this transition:
   * the worker can be unloaded while the UI still owes an AskUser or
   * permission response.
   */
  preserveWorkingStateOnInactive?: boolean;
}

interface PendingNotification {
  params: DaemonSessionNotificationParams;
  options?: HandleNotificationOptions;
}

/** Default maximum number of sessions to keep in memory before eviction. */
const DEFAULT_MAX_CAPACITY = 20;

/**
 * Public views of the shared prompt stores. Consumers (session controllers,
 * the CLI adapter) get per-entry reads, subscriptions, and mutations, but
 * whole-store teardown (clearAll/clearAllPermissions/destroy) stays private to
 * MultiSessionStateManager, which owns store lifetime through
 * removeSession/clear. The previous public `readonly` fields pinned only the
 * reference, leaving any consumer able to wipe shared prompt state or detach
 * every controller's listeners in one call; these narrowed getters remove that
 * footgun.
 */
export type SharedAskUserRequests = Pick<
  AskUserRequestHandler,
  | 'handleAskUserRequest'
  | 'resolveAskUser'
  | 'clearAskUser'
  | 'clearSessionAskUserRequests'
  | 'reconcileSessionAskUserRequests'
  | 'cancelAskUser'
  | 'getPendingAskUserRequests'
  | 'getPendingAskUserRequestsForSession'
  | 'getPendingAskUserRequest'
  | 'on'
  | 'off'
>;

export type SharedPickOptionsRequests = Pick<
  PickOptionsRequestHandler,
  | 'handlePickOptionsRequest'
  | 'resolvePickOptions'
  | 'clearPickOptions'
  | 'clearSessionPickOptionsRequests'
  | 'reconcileSessionPickOptionsRequests'
  | 'assertValidPickOptionsResult'
  | 'cancelPickOptions'
  | 'getPendingPickOptionsRequests'
  | 'getPendingPickOptionsRequestsForSession'
  | 'getPendingPickOptionsRequest'
  | 'on'
  | 'off'
>;

export type SharedPermissionRequests = Pick<
  PermissionRequestHandler,
  | 'handlePermissionRequest'
  | 'associateSessions'
  | 'resolvePermission'
  | 'clearPermission'
  | 'clearSessionPermissions'
  | 'reconcileSessionPermissions'
  | 'getPendingPermissions'
  | 'getPendingPermissionsForSession'
  | 'getPendingPermission'
  | 'hasPendingPermissions'
  | 'on'
  | 'off'
>;

export type SharedPendingUserActions = Pick<
  PendingUserActionStore,
  | 'savePermission'
  | 'saveAskUser'
  | 'getForToolUse'
  | 'getForToolCall'
  | 'takeForToolUse'
  | 'takeForToolCall'
  | 'getPermissionsForSession'
  | 'getAskUsersForSession'
  | 'clearSession'
>;

interface MultiSessionStateManagerOptions {
  onToolProgressUpdate?: ToolProgressNotifier;
  /** Maximum number of sessions to keep in memory. Defaults to 20. */
  maxCapacity?: number;
  /**
   * Bound the initially rendered tail of large transcripts on
   * initializeSession and expand via expandUiMessages(). Defaults to true
   * (the Ink CLI relies on it). Web/desktop pass false to render the full
   * transcript and rely on settled-row memoization instead.
   */
  enableProgressiveUiRendering?: boolean;
}

/**
 * Manages multiple SessionStateManager instances, one per session.
 * Routes notifications to the appropriate session based on message/session context.
 *
 * Implements LRU cache eviction to bound memory usage: when the number of sessions
 * exceeds the configured capacity, the least-recently-accessed session is evicted.
 * The currently active/viewed session and sessions in Loading state are never evicted.
 */
export class MultiSessionStateManager {
  private sessions: Map<string, SessionStateManager> = new Map();

  private sessionStateEvents = new EventEmitter<SessionStateEvents>();

  // Queue notifications that arrive before session is initialized
  // Prevents state drift when notifications arrive during loadSession request
  private pendingNotifications: Map<string, PendingNotification[]> = new Map();

  // Track sessions that were not found (persists across component remounts)
  private notFoundSessions: Set<string> = new Set();

  // Track throwaway pre-init sessions (the new-session page warms a session
  // before the user submits). These reach Loaded/Loading like real sessions but
  // must NOT pin a computer connection: an abandoned pre-init should never keep
  // the shared controller alive. `hasActiveSessionsForMachine` skips them.
  private preInitSessions: Set<string> = new Set();

  // Persisted tool-use summaries for Task-spawned subagents, keyed by child
  // session id. Survives child-session removal so the Task renderer can show a
  // real tool-use count after the child closes or the parent session reloads.
  // Hydrated from loadSession (disk-backed) and updated live on completion.
  private subagentInvocationSummaries: Map<string, SubagentInvocationSummary> =
    new Map();

  private subagentInvocationSummaryRevision = 0;

  private subagentInvocationSummaryLastModifiedRevision = new Map<
    string,
    number
  >();

  private subagentInvocationSummaryEpoch = 0;

  // The parent of each subagent, as its launch or the parent's load named it.
  // Unlike a manager's calling session, it outlives the subagent's manager, so
  // a remote parent still lists a subagent that finished and closed.
  private subagentInvocationParentIds = new Map<string, string>();

  // The calling relationship each LRU-evicted session last had, restored when
  // its manager is recreated. A subagent resumed from another session keeps
  // that owner, while the first parent's Task history still names it.
  private evictedCallingRelationships = new Map<
    string,
    { callingSessionId: string; callingToolUseId: string | null }
  >();

  // A manager's working-state clock starts when this client creates it, so
  // its first loaded reading is not a state change. Keyed by manager so a new
  // manager for the same session records a fresh reading.
  private workingStateChangedAtMsOnLoad = new WeakMap<
    SessionStateManager,
    number
  >();

  // Track sessions that have already had their initial prompt sent (persists across remounts)
  private sentInitialPromptSessions: Set<string> = new Set();

  // Session-scoped prompt state, owned here (app lifetime) rather than by the
  // per-connection DaemonSessionController: pending prompts and buffered
  // answers must survive controller teardown/recreation (machine removal,
  // act-as recreation, provider remount), which otherwise wiped them while
  // loadState stayed Loaded and suppressed the daemon-side restore. Entries
  // are keyed by globally unique request ids and carry their sessionId, so a
  // single shared instance serves every machine's controller.
  private readonly _askUserRequests = new AskUserRequestHandler();

  private readonly _pickOptionsRequests = new PickOptionsRequestHandler();

  private readonly _permissionRequests = new PermissionRequestHandler();

  private readonly _pendingUserActions = new PendingUserActionStore();

  // Narrowed public views: per-entry read/subscribe/mutate only. Whole-store
  // teardown stays internal (see removeSession / clear).
  get askUserRequests(): SharedAskUserRequests {
    return this._askUserRequests;
  }

  get pickOptionsRequests(): SharedPickOptionsRequests {
    return this._pickOptionsRequests;
  }

  get permissionRequests(): SharedPermissionRequests {
    return this._permissionRequests;
  }

  get pendingUserActions(): SharedPendingUserActions {
    return this._pendingUserActions;
  }

  // Session-scoped state that describes the *session* rather than the
  // connection, moved off the per-connection DaemonSessionController so a
  // replacement controller (preconnect round-trip, reconnect, machine
  // removal) does not lose it:
  // - inactiveSessions: whether the daemon paused the session's worker; pairs
  //   with the pendingUserActions buffering above so respondToPermission /
  //   respondToAskUser keep taking the buffer-and-self-resume path.
  // - sessionsWithConcurrentPrompts: bookkeeping over the prompt stores above;
  //   must live and die with them so a rebuilt controller does not blanket
  //   clear the surviving tail prompt of a concurrent batch.
  // - sessionLoadOptions: spawn options and MCP OAuth callback URI replayed on
  //   any later ensureSessionLoaded / self-resume so the session is not
  //   respawned with the wrong flags or OAuth redirect.
  // - pendingSpecHandoffStarts: specs approved with clientStartsHandoffSession,
  //   keyed by the executing session. Pairs with the buffered approval in
  //   pendingUserActions: whichever controller replays that approval must also
  //   start the session the agent creates for it. The handoff notification
  //   reaches every client of the session; only the one whose specHandoffId
  //   the agent accepted starts the new session, and the others follow it
  //   there.
  private inactiveSessions = new Set<string>();

  private sessionsWithConcurrentPrompts = new Set<string>();

  private sessionLoadOptions = new Map<string, SessionLoadReplayOptions>();

  private pendingSpecHandoffStarts = new Map<string, PendingSpecHandoffStart>();

  private readonly onToolProgressUpdate?: ToolProgressNotifier;

  private readonly isProgressiveUiRenderingEnabled: boolean;

  // Store for explicit setting changes made before a concrete session store
  // exists. Daemon-resolved defaults live in defaultSettingsStore.
  private readonly pendingStore: SessionStore;

  // Store for daemon-owned default settings. This is read-only from the
  // client's perspective and is refreshed exclusively from daemon settings RPCs.
  private readonly defaultSettingsStore: SessionStore;

  /**
   * In-flight optimistic submits keyed by externalKey (clientTurnId). The
   * user bubble for each entry lives in its session's optimisticMessages
   * map; this map holds only lifecycle bookkeeping (timeout, callbacks).
   * The externalKey is also passed to the daemon as `addUserMessage`'s
   * `externalRequestId`, so CREATE_MESSAGE notifications confirm by exact
   * id match via confirmOptimisticSubmit.
   */
  private pendingOptimisticSubmits: Map<string, PendingOptimisticSubmit> =
    new Map();

  /**
   * Default error timeout for pending submits. Replays the
   * OptimisticUpdateConfig defaults from before the manager was deleted.
   */
  private readonly OPTIMISTIC_SUBMIT_ERROR_TIMEOUT_MS = 20000;

  // LRU cache eviction state
  private readonly maxCapacity: number;

  private lastAccessTime: Map<string, number> = new Map();

  private accessCounter = 0;

  private activeSessionId: string | null = null;

  constructor(options?: MultiSessionStateManagerOptions) {
    this.onToolProgressUpdate = options?.onToolProgressUpdate;
    this.maxCapacity = options?.maxCapacity ?? DEFAULT_MAX_CAPACITY;
    this.isProgressiveUiRenderingEnabled =
      options?.enableProgressiveUiRendering ?? true;
    this.pendingStore = new SessionStore({
      sessionId: PENDING_SETTINGS_STORE_SESSION_ID,
      machineId: '',
      onToolProgressUpdate: this.onToolProgressUpdate,
      onStateEvent: this.emitSessionStateEvent,
    });
    this.defaultSettingsStore = new SessionStore({
      sessionId: DEFAULT_SETTINGS_STORE_SESSION_ID,
      machineId: '',
      onToolProgressUpdate: this.onToolProgressUpdate,
      onStateEvent: this.emitSessionStateEvent,
    });
  }

  private readonly emitSessionStateEvent: SessionStateEventEmitter = (
    event,
    payload
  ) => {
    for (const listener of this.sessionStateEvents.listeners(event)) {
      try {
        Reflect.apply(listener, undefined, [payload]);
      } catch (error) {
        logWarn('[Daemon] Error in state event listener', {
          error,
        });
      }
    }

    if (
      event === SessionStateEvent.WorkingStateChanged &&
      this.sessions.size > this.maxCapacity &&
      this.sessions.get(payload.sessionId)?.getDroidWorkingState() ===
        DroidWorkingState.Idle
    ) {
      this.evictIfNeeded();
    }
  };

  subscribeToSessionEvent<TEvent extends SessionStateEventName>(
    event: TEvent,
    listener: (payload: SessionStateEventPayload<TEvent>) => void
  ): () => void {
    this.sessionStateEvents.on(event, listener);
    return () => {
      this.sessionStateEvents.off(event, listener);
    };
  }

  subscribeToSessionEvents(
    events: readonly SessionStateEventName[],
    listener: (
      event: SessionStateEventName,
      payload: SessionStateEventPayload<SessionStateEventName>
    ) => void
  ): () => void {
    const unsubscribers = events.map((event) =>
      this.subscribeToSessionEvent(event, (payload) => listener(event, payload))
    );
    return () => {
      for (const unsubscribe of unsubscribers) {
        unsubscribe();
      }
    };
  }

  subscribeToPromptEvents(listener: PromptEventListener): () => void {
    const unsubscribers: Array<() => void> = [];
    if (listener.onAskUserStoreChanged) {
      this._askUserRequests.on(
        'askUserStoreChanged',
        listener.onAskUserStoreChanged
      );
      unsubscribers.push(() =>
        this._askUserRequests.off(
          'askUserStoreChanged',
          listener.onAskUserStoreChanged
        )
      );
    }
    if (listener.onAskUserRequested) {
      this._askUserRequests.on('askUserRequested', listener.onAskUserRequested);
      unsubscribers.push(() =>
        this._askUserRequests.off(
          'askUserRequested',
          listener.onAskUserRequested
        )
      );
    }
    if (listener.onAskUserResolved) {
      this._askUserRequests.on('askUserResolved', listener.onAskUserResolved);
      unsubscribers.push(() =>
        this._askUserRequests.off('askUserResolved', listener.onAskUserResolved)
      );
    }
    if (listener.onPickOptionsStoreChanged) {
      this._pickOptionsRequests.on(
        'pickOptionsStoreChanged',
        listener.onPickOptionsStoreChanged
      );
      unsubscribers.push(() =>
        this._pickOptionsRequests.off(
          'pickOptionsStoreChanged',
          listener.onPickOptionsStoreChanged
        )
      );
    }
    if (listener.onPickOptionsRequested) {
      this._pickOptionsRequests.on(
        'pickOptionsRequested',
        listener.onPickOptionsRequested
      );
      unsubscribers.push(() =>
        this._pickOptionsRequests.off(
          'pickOptionsRequested',
          listener.onPickOptionsRequested
        )
      );
    }
    if (listener.onPickOptionsResolved) {
      this._pickOptionsRequests.on(
        'pickOptionsResolved',
        listener.onPickOptionsResolved
      );
      unsubscribers.push(() =>
        this._pickOptionsRequests.off(
          'pickOptionsResolved',
          listener.onPickOptionsResolved
        )
      );
    }
    if (listener.onPermissionStoreChanged) {
      this._permissionRequests.on(
        'permissionStoreChanged',
        listener.onPermissionStoreChanged
      );
      unsubscribers.push(() =>
        this._permissionRequests.off(
          'permissionStoreChanged',
          listener.onPermissionStoreChanged
        )
      );
    }
    if (listener.onPermissionRequested) {
      this._permissionRequests.on(
        'permissionRequested',
        listener.onPermissionRequested
      );
      unsubscribers.push(() =>
        this._permissionRequests.off(
          'permissionRequested',
          listener.onPermissionRequested
        )
      );
    }
    if (listener.onPermissionResolved) {
      this._permissionRequests.on(
        'permissionResolved',
        listener.onPermissionResolved
      );
      unsubscribers.push(() =>
        this._permissionRequests.off(
          'permissionResolved',
          listener.onPermissionResolved
        )
      );
    }
    if (listener.onPermissionTimeout) {
      this._permissionRequests.on(
        'permissionTimeout',
        listener.onPermissionTimeout
      );
      unsubscribers.push(() =>
        this._permissionRequests.off(
          'permissionTimeout',
          listener.onPermissionTimeout
        )
      );
    }

    return () => {
      for (const unsubscribe of unsubscribers) {
        unsubscribe();
      }
    };
  }

  getPendingPermissionsForSession(sessionId: string): PendingPermission[] {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this._permissionRequests.getPendingPermissionsForSession(sessionId);
  }

  getPendingAskUserRequestsForSession(
    sessionId: string
  ): PendingAskUserRequest[] {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this._askUserRequests.getPendingAskUserRequestsForSession(sessionId);
  }

  /**
   * Get the pending store for sessions not yet connected to the daemon.
   * Callers should populate it with resolved defaults on startup / session change.
   */
  getPendingStore(): SessionStore {
    return this.pendingStore;
  }

  /**
   * Get the daemon-owned default settings store.
   */
  getDefaultSettingsStore(): SessionStore {
    return this.defaultSettingsStore;
  }

  /**
   * Validates that a sessionId is not empty or whitespace.
   * @throws Error if sessionId is invalid
   */
  private static validateSessionId(sessionId: string): void {
    if (!MultiSessionStateManager.isValidSessionId(sessionId)) {
      throw new Error(
        `Invalid sessionId: received empty or whitespace-only sessionId`
      );
    }
  }

  /**
   * Returns true when a sessionId is a non-empty, non-whitespace string.
   */
  private static isValidSessionId(sessionId: string): boolean {
    return Boolean(sessionId) && sessionId.trim() !== '';
  }

  /**
   * Update the last-access time for a session, marking it as recently used.
   * Call this when a session is opened or viewed to prevent it from being evicted.
   */
  touchSession(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.accessCounter += 1;
    this.lastAccessTime.set(sessionId, this.accessCounter);
  }

  /**
   * Set the currently active/viewed session ID.
   * The active session is immune to LRU eviction regardless of access time.
   * Pass null to clear the active session.
   */
  setActiveSessionId(sessionId: string | null): void {
    if (sessionId !== null) {
      MultiSessionStateManager.validateSessionId(sessionId);
      this.touchSession(sessionId);
    }
    this.activeSessionId = sessionId;
  }

  /**
   * Evict the least-recently-accessed session if the number of sessions exceeds
   * the configured maximum capacity.
   *
   * Protected sessions (never evicted):
   * - The currently active/viewed session (this.activeSessionId)
   * - Sessions in Loading state
   * - Sessions that are not idle
   * - Sessions holding client-only queued messages
   */
  private evictIfNeeded(): void {
    while (this.sessions.size > this.maxCapacity) {
      const evictionTarget = this.findEvictionTarget();
      if (!evictionTarget) {
        break;
      }

      logInfo('[Daemon] Evicting session (LRU)', {
        sessionId: evictionTarget,
        count: this.sessions.size,
        limit: this.maxCapacity,
      });

      const store = this.sessions.get(evictionTarget)?.getStore();
      const callingSessionId = store?.getCallingSessionId();
      if (store && callingSessionId) {
        this.evictedCallingRelationships.set(evictionTarget, {
          callingSessionId,
          callingToolUseId: store.getCallingToolUseId(),
        });
      }
      this.evictCachedSession(evictionTarget);
    }
  }

  /**
   * Find the least-recently-accessed session that is eligible for eviction.
   * Returns null if no session can be evicted.
   */
  private findEvictionTarget(): string | null {
    let oldestTime = Infinity;
    let oldestSessionId: string | null = null;

    for (const [sessionId, sessionManager] of this.sessions) {
      if (sessionId === this.activeSessionId) {
        continue;
      }

      if (sessionManager.getLoadState() === SessionLoadState.Loading) {
        continue;
      }

      // Never evict a session that is actively working (e.g. a running
      // background task whose completion output is later read from this
      // store). Idle cached sessions re-hydrate from the daemon on view.
      if (sessionManager.getDroidWorkingState() !== DroidWorkingState.Idle) {
        continue;
      }

      // Unlike daemon-backed entries, which a reload restores, client-only
      // queued messages (paused, deferred, or waiting for a reconnect) exist
      // only here, so evicting the session would silently drop them.
      if (
        sessionManager
          .getQueuedMessages()
          .some((message) => !isDaemonQueuedMessageKind(message.kind))
      ) {
        continue;
      }

      const accessTime = this.lastAccessTime.get(sessionId) ?? 0;
      if (accessTime < oldestTime) {
        oldestTime = accessTime;
        oldestSessionId = sessionId;
      }
    }

    return oldestSessionId;
  }

  /**
   * Subscribe to session load state changes
   */
  subscribeToStateChanges(listener: StateChangeListener): () => void {
    return this.subscribeToSessionEvent(
      SessionStateEvent.LoadStateChanged,
      ({ sessionId, newState }) => listener(sessionId, newState)
    );
  }

  /**
   * Emit state change to all subscribers
   */
  private emitStateChange(sessionId: string, newState: SessionLoadState): void {
    this.emitSessionStateEvent(SessionStateEvent.LoadStateChanged, {
      sessionId,
      newState,
    });
  }

  /**
   * Get the loading state of a session.
   */
  getSessionLoadState(sessionId: string): SessionLoadState {
    MultiSessionStateManager.validateSessionId(sessionId);
    // manager is undefined when the session hasn't been registered yet
    // (i.e., before markSessionLoading/initializeSession/loadSession is called)
    const manager = this.sessions.get(sessionId);
    return manager ? manager.getLoadState() : SessionLoadState.NotLoaded;
  }

  /**
   * Whether the session is Loading with no load owning it: an optimistic disk
   * read staged its transcript, or a load attempt was abandoned before its
   * load started, and nothing has claimed the session since. Combine with the
   * controller's `isSessionLoadInFlight`; see
   * {@link SessionStateManager.isLoadingWithoutOwner}.
   */
  isLoadingWithoutOwner(sessionId: string): boolean {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this.sessions.get(sessionId)?.isLoadingWithoutOwner() ?? false;
  }

  /**
   * Revision of the session's load state (see
   * {@link SessionStateManager.getLoadStateRevision}); undefined if no manager
   * tracks the session, including after it was removed.
   */
  getLoadStateRevision(sessionId: string): number | undefined {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this.sessions.get(sessionId)?.getLoadStateRevision();
  }

  /**
   * Hand over a Loading state whose load never started, if nothing changed the
   * load state since `expectedRevision`. A session removed since then is left
   * untracked.
   */
  markLoadingWithoutOwner(sessionId: string, expectedRevision: number): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.sessions.get(sessionId)?.markLoadingWithoutOwner(expectedRevision);
  }

  /**
   * Get the existing manager for `sessionId` or create a fresh one. Always
   * touches the session so it becomes the most-recently-used.
   */
  private getOrCreateSessionManager(
    sessionId: string,
    machineId: string
  ): { manager: SessionStateManager; isNew: boolean } {
    const isNew = !this.sessions.has(sessionId);
    if (isNew) {
      const store = new SessionStore({
        sessionId,
        machineId,
        onToolProgressUpdate: this.onToolProgressUpdate,
        onStateEvent: this.emitSessionStateEvent,
        enableProgressiveUiRendering: this.isProgressiveUiRenderingEnabled,
      });
      this.restoreEvictedCallingRelationship(store);
      this.sessions.set(
        sessionId,
        new SessionStateManager(store, {
          enableProgressiveUiRendering: this.isProgressiveUiRenderingEnabled,
        })
      );
      this.emitSessionStateEvent(SessionStateEvent.SessionRegistered, {
        sessionId,
      });
    }

    this.touchSession(sessionId);

    return { manager: this.sessions.get(sessionId)!, isNew };
  }

  /**
   * Drain any notifications that arrived for `sessionId` before its session
   * manager was registered, replaying them in arrival order.
   */
  private replayPendingNotifications(
    sessionId: string,
    phase: 'init' | 'load' | 'live'
  ): void {
    const queued = this.pendingNotifications.get(sessionId);
    if (!queued || queued.length === 0) return;
    // Delete before replaying: each replayed notification re-enters
    // handleNotification, which drains this queue again.
    this.pendingNotifications.delete(sessionId);

    logInfo(
      phase === 'init'
        ? '[Daemon] Replaying queued notifications after init'
        : phase === 'load'
          ? '[Daemon] Replaying queued notifications after load'
          : '[Daemon] Replaying queued notifications before live notification',
      {
        sessionId,
        count: queued.length,
      }
    );
    // Replay through the live path so queued notifications get the same
    // LoadStateChanged emission and optimistic-submit confirmation as
    // notifications that arrive after registration. The manager is already
    // registered at this point, so the queue branch is unreachable.
    queued.forEach(({ params, options }) => {
      this.handleNotification(params, options);
    });
  }

  /**
   * Drop working-state notifications queued for `sessionId` while it had no
   * session manager. A load response carries the session's current working
   * state, so replaying older samples on top of it only replays transitions
   * that already finished, which makes the session look freshly active.
   */
  discardQueuedWorkingStateNotifications(sessionId: string): void {
    const queued = this.pendingNotifications.get(sessionId);
    if (!queued) return;
    const remaining = queued.filter(
      ({ params }) =>
        params.notification.type !==
        SessionNotificationType.DROID_WORKING_STATE_CHANGED
    );
    if (remaining.length === 0) {
      this.pendingNotifications.delete(sessionId);
    } else {
      this.pendingNotifications.set(sessionId, remaining);
    }
  }

  /**
   * Register a session for state tracking and mark it as loading.
   * Creates a session entry if it doesn't exist yet.
   * @param sessionId The session ID
   * @param machineId Machine ID, or empty string for optimistic sessions where machine doesn't exist yet
   */
  markSessionLoading(sessionId: string, machineId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);

    const { manager, isNew } = this.getOrCreateSessionManager(
      sessionId,
      machineId
    );
    const previousState = manager.getLoadState();

    // Do NOT downgrade an already-Loaded session back to Loading. Callers
    // (e.g. the NewSession fast path and Computer pre-init path) defensively
    // invoke markSessionLoading even when a prior pre-init already loaded the
    // session; downgrading here strands the UI in a "Loading" state forever
    // because consumePreInit only sends a user message and never re-runs
    // initializeSession to re-emit Loaded.
    if (previousState !== SessionLoadState.Loaded) {
      manager.setLoadState(SessionLoadState.Loading);

      // Emit state change if it actually changed
      if (previousState !== SessionLoadState.Loading) {
        this.emitStateChange(sessionId, SessionLoadState.Loading);
      }
    }

    // Evict after adding the new session (the new session is in Loading state
    // and therefore protected from immediate eviction)
    if (isNew) {
      this.evictIfNeeded();
    }
  }

  /**
   * Roll a session back to NotLoaded and emit so subscribers re-render.
   * Used by load-failure rollback paths that need to unblock retries
   * without going through markSessionLoading (which would re-emit Loading).
   */
  markSessionNotLoaded(
    sessionId: string,
    options?: { preserveWorkingState?: boolean }
  ): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    const manager = this.sessions.get(sessionId);
    if (!manager) return;
    const previousState = manager.getLoadState();
    if (previousState === SessionLoadState.NotLoaded) return;
    manager.setLoadState(SessionLoadState.NotLoaded, options);
    this.emitStateChange(sessionId, SessionLoadState.NotLoaded);
  }

  /**
   * Register a session for state tracking without changing its load state, so
   * client-side state such as queued messages can be seeded before the session
   * loads. A session that is already registered is left as is.
   */
  registerSession(sessionId: string, machineId: string): void {
    this.ensureSessionManager(sessionId, machineId);
  }

  /**
   * Lazy-create the per-session SessionStateManager when callers need to
   * seed state (e.g. an optimistic submit) before initializeSession or
   * markSessionLoading has run. Emits a state-change event when a new
   * manager is created so hooks subscribed via subscribeToStateChanges
   * attach their per-session store subscriptions — without this they'd
   * never re-render and the optimistic bubble wouldn't appear.
   */
  private ensureSessionManager(
    sessionId: string,
    machineId: string
  ): SessionStateManager {
    MultiSessionStateManager.validateSessionId(sessionId);
    const existing = this.sessions.get(sessionId);
    if (existing) {
      return existing;
    }
    const store = new SessionStore({
      sessionId,
      machineId,
      onToolProgressUpdate: this.onToolProgressUpdate,
      onStateEvent: this.emitSessionStateEvent,
      enableProgressiveUiRendering: this.isProgressiveUiRenderingEnabled,
    });
    this.restoreEvictedCallingRelationship(store);
    const manager = new SessionStateManager(store, {
      enableProgressiveUiRendering: this.isProgressiveUiRenderingEnabled,
    });
    this.sessions.set(sessionId, manager);
    this.touchSession(sessionId);
    this.emitSessionStateEvent(SessionStateEvent.SessionRegistered, {
      sessionId,
    });
    this.emitStateChange(sessionId, manager.getLoadState());
    if (this.sessions.size > this.maxCapacity) {
      this.evictIfNeeded();
    }
    return manager;
  }

  /**
   * Seed UI state for a user submit *before* the daemon has confirmed it.
   *
   * Why this lives on MSSM (not in React state):
   * The user bubble and the streaming-placeholder assistant bubble both
   * render off SessionStateManager — same store the post-connection
   * notifications write into. Putting the optimistic stand-ins on the
   * same manager means a single render path handles both phases:
   * pre-confirm we read from optimisticMessages + assistantBubbleId,
   * and when the daemon's CREATE_MESSAGE notification lands, MSSM's
   * notification handler matches it by `externalKey === requestId` and
   * swaps the bubbles for the real messages without any React-side
   * coordination.
   *
   * What this method does:
   *   1. Records `(externalKey → pending entry)` in a cross-session map
   *      so confirmOptimisticSubmit / cancelOptimisticSubmit can find it.
   *   2. Pushes the user message into the session manager's
   *      optimisticMessages map and stamps the assistantBubbleId on it.
   *   3. Arms an error timeout so a submit that the daemon never
   *      acknowledges flips to Error (callers' onError surfaces a toast).
   *   4. Is idempotent on (externalKey, assistantBubbleId): NewSession
   *      seeds the bubble synchronously, then consumePreInit re-registers
   *      for the same turn — we just refresh the timer/callbacks instead
   *      of tearing the bubble down.
   *
   * The externalKey doubles as the addUserMessage `externalRequestId`,
   * which is what makes the requestId-based confirmation match work.
   */
  registerOptimisticSubmit(args: {
    sessionId: string;
    machineId: string;
    externalKey: string;
    userMessage: FactoryDroidMessage;
    assistantBubbleId: string;
    onConfirm?: () => void;
    onError?: (error: Error) => void;
    errorTimeoutMs?: number;
  }): void {
    const {
      sessionId,
      machineId,
      externalKey,
      userMessage,
      assistantBubbleId,
      onConfirm,
      onError,
      errorTimeoutMs,
    } = args;

    const existing = this.pendingOptimisticSubmits.get(externalKey);

    const scheduleErrorTimeout = () =>
      setTimeout(() => {
        const entry = this.pendingOptimisticSubmits.get(externalKey);
        if (!entry) return;
        entry.status = OptimisticSubmitStatus.Error;
        entry.onError?.(
          new MetaError('Optimistic submit timeout - no server confirmation')
        );
      }, errorTimeoutMs ?? this.OPTIMISTIC_SUBMIT_ERROR_TIMEOUT_MS);

    // Idempotent on same key + same assistantBubbleId: a downstream
    // caller (e.g. consumePreInit running after NewSession.submit
    // already seeded the bubble for the same turn) registering again
    // shouldn't tear down the user's already-rendered bubble. Just
    // refresh the timer and overlay callbacks.
    if (existing && existing.assistantBubbleId === assistantBubbleId) {
      if (existing.errorTimeoutId) {
        clearTimeout(existing.errorTimeoutId);
      }
      existing.onConfirm = onConfirm ?? existing.onConfirm;
      existing.onError = onError ?? existing.onError;
      existing.status = OptimisticSubmitStatus.Pending;
      existing.errorTimeoutId = scheduleErrorTimeout();
      return;
    }

    // Different bubble id (or no prior entry): clean up any prior
    // pending entry first so we don't leak a timer or leave a stale
    // bubble pointing at a different assistantBubbleId.
    if (existing) {
      this.cancelOptimisticSubmit(externalKey);
    }

    const manager = this.ensureSessionManager(sessionId, machineId);
    manager.addOptimisticMessage(externalKey, userMessage);
    manager.setOptimisticAssistantBubbleId(assistantBubbleId);

    const errorTimeoutId = scheduleErrorTimeout();

    this.pendingOptimisticSubmits.set(externalKey, {
      externalKey,
      sessionId,
      assistantBubbleId,
      onConfirm,
      onError,
      timestamp: Date.now(),
      status: OptimisticSubmitStatus.Pending,
      errorTimeoutId,
    });
  }

  /**
   * Confirm a pending submit by externalKey (typically the daemon's
   * CREATE_MESSAGE.requestId echo). Removes the user bubble + assistant
   * placeholder from session state and fires onConfirm. No-op if no
   * entry exists for the key.
   */
  confirmOptimisticSubmit(externalKey: string): boolean {
    const pending = this.pendingOptimisticSubmits.get(externalKey);
    if (!pending) return false;
    if (pending.errorTimeoutId) {
      clearTimeout(pending.errorTimeoutId);
    }
    const manager = this.sessions.get(pending.sessionId);
    if (manager) {
      manager.removeOptimisticMessage(externalKey);
      // A confirmed turn is a real, rendered message, so it must never
      // linger in (or later re-enter) the queued panel. The externalKey
      // doubles as the addUserMessage requestId, so clear any queued entry
      // for it and mark it processed. This closes a race where the
      // optimistic submit is confirmed via the text-based reconcile path
      // (which, unlike the CREATE_MESSAGE path, skips this bookkeeping)
      // while a slower addUserMessage RPC still resolves into the queue
      // branch for the same requestId.
      manager.clearQueuedMessage(externalKey);
      manager.markRequestIdProcessed(externalKey);
      if (
        manager.getOptimisticAssistantBubbleId() === pending.assistantBubbleId
      ) {
        manager.clearOptimisticAssistantBubbleId();
      }
    }
    this.pendingOptimisticSubmits.delete(externalKey);
    pending.onConfirm?.();
    return true;
  }

  /**
   * Cancel a pending submit (e.g. user interrupt, onRollback, or
   * loadSession defensive-clear on reconnect). Removes UI state
   * immediately. Does NOT fire onError.
   */
  cancelOptimisticSubmit(externalKey: string): boolean {
    const pending = this.pendingOptimisticSubmits.get(externalKey);
    if (!pending) return false;
    if (pending.errorTimeoutId) {
      clearTimeout(pending.errorTimeoutId);
    }
    const manager = this.sessions.get(pending.sessionId);
    if (manager) {
      manager.removeOptimisticMessage(externalKey);
      if (
        manager.getOptimisticAssistantBubbleId() === pending.assistantBubbleId
      ) {
        manager.clearOptimisticAssistantBubbleId();
      }
    }
    this.pendingOptimisticSubmits.delete(externalKey);
    return true;
  }

  /**
   * Cancel all in-flight submits for a given session (e.g. on session
   * disconnect or load-failure).
   */
  cancelOptimisticSubmitsForSession(sessionId: string): number {
    let count = 0;
    for (const [key, pending] of this.pendingOptimisticSubmits.entries()) {
      if (pending.sessionId === sessionId) {
        this.cancelOptimisticSubmit(key);
        count += 1;
      }
    }
    return count;
  }

  /** Inspect a single pending submit. For tests and diagnostics. */
  getPendingOptimisticSubmit(
    externalKey: string
  ): PendingOptimisticSubmit | null {
    return this.pendingOptimisticSubmits.get(externalKey) ?? null;
  }

  /**
   * True if any in-flight optimistic submit exists for this session.
   * Used by handleConnected to skip a phantom `loadSession` against
   * a session that the client itself is about to create via
   * `initializeSession` (otherwise the daemon's "session not found"
   * fires before init has had a chance to run).
   */
  hasPendingOptimisticSubmitForSession(sessionId: string): boolean {
    for (const pending of this.pendingOptimisticSubmits.values()) {
      if (pending.sessionId === sessionId) return true;
    }
    return false;
  }

  /**
   * Set the machine ID for a session.
   * Used when the machine ID becomes known after markSessionLoading was called without one
   * (e.g., workspace flow after sandbox is created).
   */
  setMachineId(sessionId: string, machineId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);

    const manager = this.sessions.get(sessionId);
    if (!manager) {
      throw new MetaError(
        `Cannot set machineId: session manager not found. Call markSessionLoading first.`,
        { sessionId }
      );
    }

    if (manager.getMachineId() !== machineId) {
      logInfo('[Daemon] Setting machineId for session', {
        sessionId,
        machineId,
        state: manager.getMachineId() ?? '',
      });
      manager.setMachineId(machineId);
      this.emitStateChange(sessionId, manager.getLoadState());
    }
  }

  /**
   * Initialize a new session or update an existing one.
   * Session manager must already exist (created by markSessionLoading).
   */
  initializeSession(sessionId: string, messages: FactoryDroidMessage[]): void {
    MultiSessionStateManager.validateSessionId(sessionId);

    const manager = this.sessions.get(sessionId);
    if (!manager) {
      throw new MetaError(
        `Cannot initialize session: session manager not found. Call markSessionLoading first.`,
        { sessionId }
      );
    }

    this.touchSession(sessionId);

    const previousState = manager.getLoadState();
    manager.initializeSession(sessionId, messages);

    // Emit state change if it actually changed
    if (previousState !== SessionLoadState.Loaded) {
      this.emitStateChange(sessionId, SessionLoadState.Loaded);
    }

    this.replayPendingNotifications(sessionId, 'init');

    // Session transitioned from Loading -> Loaded, making it eligible
    // for eviction. Re-run eviction to drain any capacity overage.
    if (this.sessions.size > this.maxCapacity) {
      this.evictIfNeeded();
    }
  }

  /**
   * Load an existing session.
   * @param machineId The machine ID where this session is running
   */
  loadSession(
    sessionId: string,
    machineId: string,
    messages: FactoryDroidMessage[],
    options?: {
      cwd?: string | null;
      hasOlderMessages?: boolean;
      /**
       * The load lists the daemon's running terminals after this, so the
       * session reports `isRestoringTerminals` from the moment it is Loaded.
       */
      restoresTerminals?: boolean;
      workingState?: DroidWorkingState;
    }
  ): void {
    MultiSessionStateManager.validateSessionId(sessionId);

    const { manager } = this.getOrCreateSessionManager(sessionId, machineId);
    const previousState = manager.getLoadState();
    if (options?.restoresTerminals) {
      manager.setRestoringTerminals(true);
    }
    const previousWorkingState = manager.getDroidWorkingState();

    // Snapshot the message ids already known to this manager *before* the
    // merge. The reconcile sweep below uses it to tell a newly persisted
    // turn apart from an already-loaded turn that happens to carry the same
    // text.
    const priorMessageIds = new Set(
      manager.getMessages().map((message) => message.id)
    );

    manager.setHasOlderMessages(options?.hasOlderMessages ?? false);
    // `messages` arrive in the daemon's durable order, so the first one is
    // the cursor for the next older page. It is taken from the page, not the
    // merged store, which also holds cached rows the daemon did not serve.
    manager.setOlderMessagesCursor(
      options?.hasOlderMessages ? messages[0]?.id : undefined
    );
    const workingState = options?.workingState;
    const didHydrateWorkingState =
      workingState !== undefined && previousWorkingState !== workingState;
    if (didHydrateWorkingState) {
      manager.hydrateDroidWorkingState(workingState);
    }
    manager.loadSession(sessionId, messages);
    if (options && 'cwd' in options) {
      manager.getStore().setCwd(options.cwd ?? null);
    }

    // Emit state change to Loaded (loadSession sets this internally)
    if (previousState !== SessionLoadState.Loaded) {
      this.emitStateChange(sessionId, SessionLoadState.Loaded);
    }

    // Reconcile pending optimistic submits against the loaded messages.
    // CREATE_MESSAGE notifications can be lost across a WS drop — without
    // this sweep, the optimistic user bubble + assistant placeholder
    // would render alongside the persisted real message until the next
    // reload. Match by user-message text (FactoryDroidMessage carries no
    // externalRequestId we can compare against), restricted to messages
    // that newly appeared in this load.
    this.reconcileOptimisticSubmitsWithLoadedMessages(
      sessionId,
      messages,
      priorMessageIds
    );

    this.replayPendingNotifications(sessionId, 'load');

    // The completed load can make an existing protected session evictable.
    if (this.sessions.size > this.maxCapacity) {
      this.evictIfNeeded();
    }
    if (
      didHydrateWorkingState &&
      manager.getDroidWorkingState() !== previousWorkingState &&
      (workingState === DroidWorkingState.Authenticating ||
        previousWorkingState === DroidWorkingState.Authenticating)
    ) {
      manager.getStore().flushNotify(SessionStateEvent.WorkingStateChanged);
    }
  }

  /**
   * Load optimistic messages for a session from local file reads.
   * Creates/updates the session manager with messages but keeps the load state
   * as Loading (not Loaded). This allows the UI to display messages immediately
   * while the daemon loads in the background. The daemon's loadSession will
   * later reconcile and transition to Loaded.
   *
   * Returns whether the messages were staged; false when a load already owns
   * the session's state.
   */
  loadOptimisticMessages(
    sessionId: string,
    machineId: string,
    messages: FactoryDroidMessage[],
    options?: { cwd?: string | null; hasOlderMessages?: boolean }
  ): boolean {
    MultiSessionStateManager.validateSessionId(sessionId);

    const { manager, isNew } = this.getOrCreateSessionManager(
      sessionId,
      machineId
    );

    // Race guard: if a daemon-driven load is already in flight or has
    // populated the store, do NOT clobber it with stale local-file content.
    // Without this, an optimistic IPC that resolves while loadSession is
    // mid-stream would clearMessages() and overwrite the partial daemon
    // state. Bail when state is Loading or Loaded; we only apply optimistic
    // content from the cold NotLoaded entry path.
    if (manager.getLoadState() !== SessionLoadState.NotLoaded) {
      return false;
    }

    // Set messages on the store without transitioning to Loaded.
    // Rebuild todo state before setSession so its notify already reflects it.
    const canonicalMessages = canonicalizeSessionMessages(messages);
    manager.getStore().clearMessages();
    manager.rebuildTodoStateFromMessages(canonicalMessages);
    manager.getStore().setSession(sessionId, {
      messages: canonicalMessages,
    });
    if (options && 'cwd' in options) {
      manager.getStore().setCwd(options.cwd ?? null);
    }
    // A windowed local read pages like a daemon load: the oldest staged row is
    // the cursor for the next older page.
    manager.setHasOlderMessages(options?.hasOlderMessages ?? false);
    manager.setOlderMessagesCursor(
      options?.hasOlderMessages ? canonicalMessages[0]?.id : undefined
    );

    // Keep state as Loading -- daemon hasn't connected yet
    manager.setLoadingFromOptimisticStage();
    this.emitStateChange(sessionId, SessionLoadState.Loading);

    // Evict after adding (the new session is in Loading state, protected from eviction)
    if (isNew) {
      this.evictIfNeeded();
    }
    return true;
  }

  /**
   * Link a child/subagent session to its parent as soon as the Task tool emits
   * the child session id. This gives UI clients a shared optimistic state path
   * before the child session has been fully loaded from the daemon registry.
   *
   * Set `isLiveInvocation` when the call reports a live launch or resume: a
   * resumed Task reuses its child session, possibly from a different parent,
   * so the latest invocation must take ownership. Hydration paths leave it
   * unset so they never displace a newer owner.
   */
  registerOptimisticChildSession(params: {
    parentSessionId: string;
    childSessionId: string;
    machineId: string;
    toolUseId?: string;
    isLiveInvocation?: boolean;
  }): void {
    const {
      parentSessionId,
      childSessionId,
      machineId,
      toolUseId,
      isLiveInvocation = false,
    } = params;
    MultiSessionStateManager.validateSessionId(parentSessionId);
    MultiSessionStateManager.validateSessionId(childSessionId);

    if (parentSessionId === childSessionId) {
      return;
    }

    const parentCwd =
      this.sessions.get(parentSessionId)?.getStore().getCwd() ?? null;
    const existingManager = this.sessions.get(childSessionId);
    const previousLoadState = existingManager?.getLoadState();
    const previousWorkingState = existingManager?.getDroidWorkingState();
    const manager = this.ensureSessionManager(childSessionId, machineId);
    const store = manager.getStore();

    if (isLiveInvocation || !store.getCallingSessionId()) {
      store.setCallingSessionId(parentSessionId);
    }
    this.recordSubagentParent(
      childSessionId,
      parentSessionId,
      isLiveInvocation
    );
    if (toolUseId && (isLiveInvocation || !store.getCallingToolUseId())) {
      store.setCallingToolUseId(toolUseId);
    }
    if (parentCwd && !store.getCwd()) {
      store.setCwd(parentCwd);
    }

    const shouldSeedStreaming =
      !existingManager ||
      (previousLoadState !== SessionLoadState.Loaded &&
        previousWorkingState === DroidWorkingState.Idle);

    if (shouldSeedStreaming) {
      manager.startStreaming();
    }
    // Drain child notifications that arrived before the optimistic manager was
    // registered so early tool progress is applied instead of dropped.
    this.replayPendingNotifications(childSessionId, 'load');
  }

  /**
   * Get the SessionStateManager for a specific session.
   */
  getSessionManager(sessionId: string): SessionStateManager | null {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this.sessions.get(sessionId) || null;
  }

  private restoreEvictedCallingRelationship(store: SessionStore): void {
    const sessionId = store.getSessionId();
    const relationship = this.evictedCallingRelationships.get(sessionId);
    if (!relationship) return;
    this.evictedCallingRelationships.delete(sessionId);
    store.setCallingSessionId(relationship.callingSessionId);
    if (relationship.callingToolUseId) {
      store.setCallingToolUseId(relationship.callingToolUseId);
    }
  }

  /**
   * The session that last called this one, such as the parent of a Task
   * subagent, kept while its manager is evicted; null when none is known.
   */
  getCallingSessionId(sessionId: string): string | null {
    MultiSessionStateManager.validateSessionId(sessionId);
    return (
      this.sessions.get(sessionId)?.getStore().getCallingSessionId() ??
      this.evictedCallingRelationships.get(sessionId)?.callingSessionId ??
      null
    );
  }

  /**
   * When the session's working state last changed after it loaded here, in
   * epoch ms; undefined until it changes and while it is not loaded. A reload
   * starts over.
   */
  getWorkingStateChangedSinceLoadAtMs(sessionId: string): number | undefined {
    MultiSessionStateManager.validateSessionId(sessionId);
    const manager = this.sessions.get(sessionId);
    if (!manager) return undefined;
    if (this.getSessionLoadState(sessionId) !== SessionLoadState.Loaded) {
      this.workingStateChangedAtMsOnLoad.delete(manager);
      return undefined;
    }
    const changedAtMs = manager.getDroidWorkingStateChangedAtMs();
    const onLoad = this.workingStateChangedAtMsOnLoad.get(manager);
    if (onLoad === undefined) {
      this.workingStateChangedAtMsOnLoad.set(manager, changedAtMs);
      return undefined;
    }
    return changedAtMs === onLoad ? undefined : changedAtMs;
  }

  /**
   * Resolve the child (subagent) session id spawned by a specific parent tool
   * call. Each child session records the parent's `callingSessionId` and the
   * `callingToolUseId` of the Task tool that spawned it, so this scans the
   * registered sessions for the matching pair. Returns undefined when the child
   * session is not (yet) registered in the manager — callers should fall back to
   * platform-specific sources (e.g. the CLI invocation store or backend session
   * listings) for sessions that have not been loaded.
   */
  findSubagentSessionId(params: {
    parentSessionId: string;
    toolUseId: string;
  }): string | undefined {
    const { parentSessionId, toolUseId } = params;
    for (const [sessionId, manager] of this.sessions) {
      const store = manager.getStore();
      if (
        store.getCallingSessionId() === parentSessionId &&
        store.getCallingToolUseId() === toolUseId
      ) {
        return sessionId;
      }
    }
    return undefined;
  }

  /**
   * Build the `callingToolUseId -> childSessionId` map for every registered
   * subagent session spawned by `parentSessionId`. Used by map-oriented
   * consumers (e.g. the desktop session list) that resolve many tool calls at
   * once.
   */
  getSubagentSessionIdsForParent(parentSessionId: string): Map<string, string> {
    const map = new Map<string, string>();
    for (const [sessionId, manager] of this.sessions) {
      const store = manager.getStore();
      const callingToolUseId = store.getCallingToolUseId();
      if (
        store.getCallingSessionId() === parentSessionId &&
        callingToolUseId &&
        !map.has(callingToolUseId)
      ) {
        map.set(callingToolUseId, sessionId);
      }
    }
    return map;
  }

  /**
   * Build parent-scoped `callingToolUseId -> childSessionId` maps for every
   * registered subagent session.
   */
  getSubagentSessionIdsByParent(): Map<string, Map<string, string>> {
    const maps = new Map<string, Map<string, string>>();
    for (const [sessionId, manager] of this.sessions) {
      const store = manager.getStore();
      const parentSessionId = store.getCallingSessionId();
      const callingToolUseId = store.getCallingToolUseId();
      if (!parentSessionId || !callingToolUseId) continue;

      const map = maps.get(parentSessionId) ?? new Map<string, string>();
      if (!map.has(callingToolUseId)) {
        map.set(callingToolUseId, sessionId);
      }
      maps.set(parentSessionId, map);
    }
    return maps;
  }

  /**
   * Record a subagent's tool-use summary, keyed by its child session id. Used
   * both for live updates on completion and for hydration from loadSession.
   */
  setSubagentInvocationSummary(
    childSessionId: string,
    summary: SubagentInvocationSummary
  ): void {
    MultiSessionStateManager.validateSessionId(childSessionId);
    this.subagentInvocationSummaries.set(childSessionId, summary);
    this.subagentInvocationSummaryRevision += 1;
    this.subagentInvocationSummaryLastModifiedRevision.set(
      childSessionId,
      this.subagentInvocationSummaryRevision
    );
    this.emitSessionStateEvent(
      SessionStateEvent.SubagentInvocationSummaryUpdated,
      { sessionId: childSessionId }
    );
  }

  /**
   * Look up a persisted subagent tool-use summary by child session id. Returns
   * undefined when none was recorded.
   */
  getSubagentInvocationSummary(
    childSessionId: string
  ): SubagentInvocationSummary | undefined {
    return this.subagentInvocationSummaries.get(childSessionId);
  }

  /**
   * Capture the epoch/revision pair immediately before loadSession. Pass the
   * same pair to hydrateSubagentInvocationSummaries so reset and per-child live
   * updates win over stale load responses without blocking unrelated children.
   */
  captureSubagentInvocationSummaryRevision(): {
    epoch: number;
    revision: number;
  } {
    return {
      epoch: this.subagentInvocationSummaryEpoch,
      revision: this.subagentInvocationSummaryRevision,
    };
  }

  /**
   * Bulk-hydrate subagent summaries (e.g. from a loadSession response). When a
   * child has several records, the last one wins. Existing entries are
   * preserved unless overwritten by a matching child session id, and a child
   * updated live after `expectedRevision` was captured keeps its live summary.
   * `parentSessionId` names the session whose load listed them.
   */
  hydrateSubagentInvocationSummaries(
    summaries: SubagentInvocationSummary[],
    expectedRevision?: { epoch: number; revision: number },
    parentSessionId?: string
  ): void {
    if (
      expectedRevision !== undefined &&
      expectedRevision.epoch !== this.subagentInvocationSummaryEpoch
    ) {
      return;
    }
    // Load data lists a resumed child's records oldest first, so the last one
    // is current.
    const latestByChildSessionId = new Map<string, SubagentInvocationSummary>();
    for (const summary of summaries) {
      // Skip corrupted/legacy payloads with empty or whitespace child ids so
      // hydration stays consistent with setSubagentInvocationSummary and never
      // creates an entry under an invalid key.
      if (!MultiSessionStateManager.isValidSessionId(summary.childSessionId)) {
        continue;
      }
      latestByChildSessionId.set(summary.childSessionId, summary);
    }
    for (const [childSessionId, summary] of latestByChildSessionId) {
      if (parentSessionId !== undefined) {
        this.recordSubagentParent(
          childSessionId,
          parentSessionId,
          !TERMINAL_TASK_INVOCATION_STATUSES.has(summary.status)
        );
      }
      if (
        expectedRevision !== undefined &&
        (this.subagentInvocationSummaryLastModifiedRevision.get(
          childSessionId
        ) ?? 0) > expectedRevision.revision
      ) {
        continue;
      }
      this.setSubagentInvocationSummary(childSessionId, summary);
    }
  }

  /**
   * A live launch or an invocation still in flight names the child's current
   * parent; a finished one only names a parent when none is known yet, since
   * another session may have resumed the child since.
   */
  private recordSubagentParent(
    childSessionId: string,
    parentSessionId: string,
    isCurrentInvocation: boolean
  ): void {
    if (
      isCurrentInvocation ||
      !this.subagentInvocationParentIds.has(childSessionId)
    ) {
      this.subagentInvocationParentIds.set(childSessionId, parentSessionId);
    }
  }

  /** The summaries of `parentSessionId`'s subagents, launched or listed by its load. */
  getSubagentInvocationSummariesForParent(
    parentSessionId: string
  ): SubagentInvocationSummary[] {
    const summaries: SubagentInvocationSummary[] = [];
    for (const [childSessionId, parentId] of this.subagentInvocationParentIds) {
      const summary =
        parentId === parentSessionId
          ? this.subagentInvocationSummaries.get(childSessionId)
          : undefined;
      if (summary) summaries.push(summary);
    }
    return summaries;
  }

  /**
   * Get all session IDs currently being managed.
   */
  getAllSessionIds(): string[] {
    return Array.from(this.sessions.keys());
  }

  /**
   * Whether any managed session actively using the given machine's controller
   * is present. A session counts as an active user once it is Loaded *or*
   * Loading: a Loading session (e.g. one mid-reconnect) is already bound to the
   * controller and would be desynced if the controller were torn down. Used to
   * keep a computer connection warm while sessions on it are still open.
   * Throwaway pre-init sessions (see `markSessionPreInit`) are skipped: they
   * also reach Loaded/Loading but an abandoned pre-init must not pin the
   * connection.
   */
  hasActiveSessionsForMachine(machineId: string): boolean {
    for (const [sessionId, manager] of this.sessions.entries()) {
      if (this.preInitSessions.has(sessionId)) {
        continue;
      }
      if (manager.getMachineId() !== machineId) {
        continue;
      }
      const loadState = manager.getLoadState();
      if (
        loadState === SessionLoadState.Loaded ||
        loadState === SessionLoadState.Loading
      ) {
        return true;
      }
    }
    return false;
  }

  /**
   * Count managed sessions that are actively running (not idle) against the
   * given machine and working directory. Used by the branch switcher to warn
   * the user before switching branches when other sessions in the same
   * cwd/worktree would be disrupted mid-turn.
   *
   * A session counts when:
   * - It is bound to `machineId` and its store's cwd matches `cwd`.
   * - Its {@link DroidWorkingState} is anything other than `Idle` (i.e. the
   *   agent is thinking, streaming, executing a tool, or awaiting
   *   confirmation).
   *
   * Throwaway pre-init sessions (see `markSessionPreInit`) are skipped so the
   * new-session page's own warm-up session never counts against the warning.
   */
  countActiveSessionsForCwd(machineId: string, cwd: string): number {
    let count = 0;
    for (const [sessionId, manager] of this.sessions.entries()) {
      if (this.preInitSessions.has(sessionId)) {
        continue;
      }
      if (manager.getMachineId() !== machineId) {
        continue;
      }
      if (manager.getDroidWorkingState() === DroidWorkingState.Idle) {
        continue;
      }
      if (manager.getStore().getCwd() !== cwd) {
        continue;
      }
      count += 1;
    }
    return count;
  }

  /**
   * Roll every session bound to the given machine back to NotLoaded, emitting a
   * state change for each so subscribers re-render. Called when a controller
   * disconnects or is forcibly torn down. Without this, sessions keep MSSM's
   * stale Loaded state and the reconnect/remount path skips the loadSession
   * that would rebind them.
   */
  markSessionsNotLoadedForMachine(machineId: string): void {
    for (const [sessionId, manager] of this.sessions.entries()) {
      if (manager.getMachineId() !== machineId) {
        continue;
      }
      if (manager.getLoadState() === SessionLoadState.NotLoaded) {
        continue;
      }
      manager.setLoadState(SessionLoadState.NotLoaded);
      this.emitStateChange(sessionId, SessionLoadState.NotLoaded);
    }
  }

  /**
   * Get messages for a specific session.
   */
  getDisplayMessages(sessionId: string): FactoryDroidMessage[] {
    MultiSessionStateManager.validateSessionId(sessionId);
    const manager = this.sessions.get(sessionId);
    return manager ? manager.getDisplayMessages() : [];
  }

  truncateSessionMessages(sessionId: string, maxMessages: number): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    const manager = this.sessions.get(sessionId);
    if (!manager) {
      return;
    }
    manager.getStore().truncateMessages(maxMessages);
  }

  getCurrentTodos(sessionId: string): SessionTodoList | null {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this.sessions.get(sessionId)?.getCurrentTodos() ?? null;
  }

  /**
   * Remove a session from management when it is definitively gone (closed,
   * not found).
   *
   * Pending prompts can never be answered, so they are cleared with
   * resolution events; the durable session-scoped collections (inactive
   * flag, concurrent-prompt marker, load options, pending spec handoff start)
   * go with them; and buffered answers in pendingUserActions are dropped too,
   * because no future load or SESSION_CLOSED can confirm or drain them once
   * the session is gone.
   *
   * Contrast {@link evictCachedSession}, which drops only the LRU cache
   * entities while the daemon still holds the session.
   */
  removeSession(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.evictCachedSession(sessionId);
    this.evictedCallingRelationships.delete(sessionId);
    this._askUserRequests.clearSessionAskUserRequests(sessionId);
    this._pickOptionsRequests.clearSessionPickOptionsRequests(sessionId);
    this._permissionRequests.clearSessionPermissions(sessionId, {
      emitResolved: true,
    });
    this._pendingUserActions.clearSession(sessionId);
    this.inactiveSessions.delete(sessionId);
    this.sessionsWithConcurrentPrompts.delete(sessionId);
    this.sessionLoadOptions.delete(sessionId);
    this.pendingSpecHandoffStarts.delete(sessionId);
  }

  /**
   * Drop only the LRU cache entities for a session (render-cache manager,
   * access time, queued notifications) under cache pressure, leaving the
   * durable session-scoped state intact: pending prompts, the inactive flag,
   * the concurrent-prompt marker, stashed load options, buffered answers, and
   * a pending spec handoff start all survive.
   *
   * The daemon still holds an evicted session and may be blocked on a pending
   * prompt, so a later re-open (or a response from another surface) still
   * resolves it and a self-resume replays the real load flags.
   */
  private evictCachedSession(sessionId: string): void {
    const session = this.sessions.get(sessionId);
    if (session) {
      session.getStore().clearAll();
    }
    this.cancelOptimisticSubmitsForSession(sessionId);
    this.sessions.delete(sessionId);
    this.lastAccessTime.delete(sessionId);
    this.pendingNotifications.delete(sessionId);
    this.preInitSessions.delete(sessionId);
  }

  /**
   * Clear all sessions.
   */
  clear(): void {
    for (const session of this.sessions.values()) {
      session.getStore().dispose();
    }
    for (const pending of this.pendingOptimisticSubmits.values()) {
      if (pending.errorTimeoutId) {
        clearTimeout(pending.errorTimeoutId);
      }
    }
    this.pendingOptimisticSubmits.clear();
    this.sessions.clear();
    this.lastAccessTime.clear();
    this.subagentInvocationSummaries.clear();
    this.subagentInvocationSummaryLastModifiedRevision.clear();
    this.subagentInvocationParentIds.clear();
    this.evictedCallingRelationships.clear();
    this.subagentInvocationSummaryRevision += 1;
    this.subagentInvocationSummaryEpoch += 1;
    this.preInitSessions.clear();
    this._askUserRequests.clearAll();
    this._pickOptionsRequests.clearAll();
    this._permissionRequests.clearAllPermissions();
    this._pendingUserActions.clearAll();
    this.inactiveSessions.clear();
    this.sessionsWithConcurrentPrompts.clear();
    this.sessionLoadOptions.clear();
    this.pendingSpecHandoffStarts.clear();
  }

  /**
   * Handle notifications and route them to the appropriate session.
   *
   * Queues notifications for sessions that haven't been initialized yet to handle
   * race conditions where notifications arrive before initializeSession/loadSession.
   * Queued notifications are replayed after session initialization.
   */
  handleNotification(
    params: DaemonSessionNotificationParams,
    options?: HandleNotificationOptions
  ): void {
    const { sessionId } = params;

    // Handle invalid sessionId gracefully
    try {
      MultiSessionStateManager.validateSessionId(sessionId);
    } catch (error) {
      logWarn('[Daemon] Invalid sessionId in notification:', { cause: error });
      return;
    }

    const manager = this.sessions.get(sessionId);
    if (!manager) {
      if (
        params.notification.type ===
        SessionNotificationType.DROID_WORKING_STATE_CHANGED
      ) {
        logInfo(
          '[Daemon] Queueing working state notification without session manager',
          {
            sessionId,
            value: params.notification.newState,
          }
        );
      }

      // Queue notifications for sessions that haven't been initialized yet
      // This prevents state drift when notifications arrive during loadSession request
      // The notifications will be replayed once the session is initialized
      if (!this.pendingNotifications.has(sessionId)) {
        this.pendingNotifications.set(sessionId, []);
      }
      this.pendingNotifications.get(sessionId)!.push({ params, options });
      return;
    }

    // A manager can be registered (markSessionLoading, optimistic submit)
    // before the init/load that replays the queue. Apply the older queued
    // notifications first, or the replay would later overwrite this fresher
    // state (e.g. leave a finished turn stuck at executing_tool).
    this.replayPendingNotifications(sessionId, 'live');

    // Track load state before delegating the notification
    const previousState = manager.getLoadState();
    // Delegate all notification handling to the SessionStateManager
    manager.handleNotification(params, options);

    // Confirm matching pending optimistic submit (if any) on
    // CREATE_MESSAGE — single point of entry for the lifecycle map.
    this.maybeConfirmOptimisticSubmit(params);

    // Check if state changed and emit if it did
    const newState = manager.getLoadState();
    if (previousState !== newState) {
      this.emitStateChange(sessionId, newState);
    }
  }

  /**
   * If the notification is a CREATE_MESSAGE carrying a requestId that
   * matches a pending submit, confirm it (clears UI, fires onConfirm).
   * Called from the main handleNotification path and from queued-
   * notification replay sites.
   */
  private maybeConfirmOptimisticSubmit(
    params: DaemonSessionNotificationParams
  ): void {
    if (
      params.notification.type === SessionNotificationType.CREATE_MESSAGE &&
      params.notification.requestId !== undefined
    ) {
      this.confirmOptimisticSubmit(params.notification.requestId);
    }
  }

  /**
   * Reconcile pending optimistic submits with messages returned by
   * loadSession. Covers the case where a CREATE_MESSAGE notification
   * was lost across a WS drop: the daemon already persisted the user
   * message, but MSSM never observed the confirmation, so the
   * optimistic bubble lingers alongside the real one. We match by user
   * message text since FactoryDroidMessage carries no externalRequestId
   * we could compare against.
   *
   * Matching is restricted to user messages that *newly appeared* in this
   * load -- i.e. whose ids were not already present in the manager before
   * the merge (`priorMessageIds`). Text alone cannot distinguish a newly
   * persisted turn from an already-loaded latest turn carrying the same
   * text: in the sequence "history latest = 'hi', user submits another
   * 'hi', loadSession runs before that addUserMessage RPC persists", a
   * text-only match against the old 'hi' would falsely confirm the new
   * submit. Because confirm now also clears the queued entry and marks the
   * requestId processed, that false confirm would suppress the real queued
   * message for the still-in-flight addUserMessage RPC, dropping the turn
   * entirely. A genuinely lost-CREATE_MESSAGE turn was persisted by the
   * daemon with a fresh id, so it shows up in `priorMessageIds`'s
   * complement; an unpersisted resubmit does not. We further restrict to
   * the most recent such message(s) and order by createdAt (daemon-assigned)
   * rather than compare against pending.timestamp (a client clock value),
   * so the match is robust to client/daemon clock skew.
   */
  private reconcileOptimisticSubmitsWithLoadedMessages(
    sessionId: string,
    messages: FactoryDroidMessage[],
    priorMessageIds: ReadonlySet<string>
  ): void {
    const pendingForSession = Array.from(
      this.pendingOptimisticSubmits.values()
    ).filter((entry) => entry.sessionId === sessionId);
    if (pendingForSession.length === 0) return;

    const newUserTexts = new Set<string>();
    const newUserMessages = messages
      .filter(
        (message) =>
          message.role === MessageRole.User && !priorMessageIds.has(message.id)
      )
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const message of newUserMessages.slice(-pendingForSession.length)) {
      const text = MultiSessionStateManager.extractUserText(message);
      if (text) newUserTexts.add(text);
    }
    if (newUserTexts.size === 0) return;

    for (const entry of pendingForSession) {
      const optimistic = this.sessions
        .get(sessionId)
        ?.getOptimisticMessage(entry.externalKey);
      if (!optimistic) continue;
      const optimisticText =
        MultiSessionStateManager.extractUserText(optimistic);
      if (!optimisticText) continue;
      if (newUserTexts.has(optimisticText)) {
        this.confirmOptimisticSubmit(entry.externalKey);
      }
    }
  }

  private static extractUserText(message: FactoryDroidMessage): string {
    return message.content
      .filter(
        (block): block is Extract<ContentBlock, { type: 'text' }> =>
          block.type === MessageContentBlockType.Text
      )
      .map((block) => block.text)
      .join('');
  }

  /**
   * Queue a user message for display while waiting for backend response
   */
  queueUserMessage(params: {
    sessionId: string;
    requestId: string;
    content: ContentBlock[];
    kind?: QueuedUserMessageKind;
    createdAt?: number;
  }): void {
    const { sessionId, requestId, content, kind, createdAt } = params;
    MultiSessionStateManager.validateSessionId(sessionId);
    const manager = this.sessions.get(sessionId);
    if (manager) {
      manager.queueUserMessage(requestId, content, kind, createdAt);
    }
  }

  queueUserMessages(params: {
    sessionId: string;
    messages: QueuedUserMessageState[];
  }): void {
    const { sessionId, messages } = params;
    MultiSessionStateManager.validateSessionId(sessionId);
    const manager = this.sessions.get(sessionId);
    if (manager) {
      manager.queueUserMessages(messages);
    }
  }

  /**
   * Clear a specific queued message by requestId
   */
  clearQueuedMessage(sessionId: string, requestId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    const manager = this.sessions.get(sessionId);
    if (manager) {
      manager.clearQueuedMessage(requestId);
    }
  }

  /**
   * Get queued messages for a specific session
   */
  getQueuedMessages(sessionId: string): QueuedUserMessageState[] {
    MultiSessionStateManager.validateSessionId(sessionId);
    const manager = this.sessions.get(sessionId);
    return manager ? manager.getQueuedMessages() : [];
  }

  getQueuedMessage(
    sessionId: string,
    requestId: string
  ): QueuedUserMessageState | null {
    MultiSessionStateManager.validateSessionId(sessionId);
    const manager = this.sessions.get(sessionId);
    return manager?.getQueuedMessage(requestId) ?? null;
  }

  /**
   * Mark daemon-backed queue entries on the given machine as interrupted by a
   * transport close. Scoped to one machine because this store is shared by
   * every controller, and one machine's disconnect says nothing about another
   * machine's queue.
   */
  markDaemonQueuesTransportInterruptedForMachine(machineId: string): void {
    for (const manager of this.sessions.values()) {
      if (manager.getMachineId() !== machineId) {
        continue;
      }
      manager.markDaemonQueuedMessagesTransportInterrupted();
    }
  }

  getSessionStateManager(sessionId: string): SessionStateManager | null {
    MultiSessionStateManager.validateSessionId(sessionId);
    const manager = this.sessions.get(sessionId);
    return manager || null;
  }

  /**
   * Mark a session as not found (persists across component remounts)
   */
  markSessionNotFound(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.notFoundSessions.add(sessionId);
    // Also remove from sessions map since it doesn't exist
    this.removeSession(sessionId);
    this.emitStateChange(sessionId, SessionLoadState.NotLoaded);
  }

  /**
   * Check if a session was marked as not found
   */
  isSessionNotFound(sessionId: string): boolean {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this.notFoundSessions.has(sessionId);
  }

  /**
   * Clear not found status for a session (e.g., after user creates a new session with same ID)
   */
  clearSessionNotFound(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.notFoundSessions.delete(sessionId);
  }

  /**
   * Flag a session as a throwaway pre-init session so it does not count as an
   * active user of its machine's connection (see `hasActiveSessionsForMachine`).
   * The new-session page warms a session before the user submits; that session
   * must never pin the shared computer connection once the page is abandoned.
   */
  markSessionPreInit(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.preInitSessions.add(sessionId);
  }

  /**
   * Clear a session's pre-init flag. Called when a pre-init session becomes a
   * real session (consumed by the user's first message) so it once again counts
   * toward keeping its machine connection warm.
   */
  clearSessionPreInit(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.preInitSessions.delete(sessionId);
  }

  /**
   * Whether a session is currently flagged as a throwaway pre-init session.
   */
  isSessionPreInit(sessionId: string): boolean {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this.preInitSessions.has(sessionId);
  }

  /**
   * Mark that initial prompt has been sent for a session
   */
  markInitialPromptSent(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.sentInitialPromptSessions.add(sessionId);
  }

  /**
   * Check if initial prompt has already been sent for a session
   */
  hasInitialPromptBeenSent(sessionId: string): boolean {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this.sentInitialPromptSessions.has(sessionId);
  }

  /**
   * Mark a session's worker as paused (inactivity timeout / process exit).
   * While inactive, prompt responses are buffered in pendingUserActions and
   * the owning controller self-resumes instead of firing RPCs at a reaped
   * worker.
   */
  markSessionInactive(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.inactiveSessions.add(sessionId);
  }

  /**
   * Clear a session's inactive marker (a successful reload has resumed it).
   */
  markSessionActive(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.inactiveSessions.delete(sessionId);
  }

  /**
   * Whether a session's worker is currently paused.
   */
  isSessionInactive(sessionId: string): boolean {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this.inactiveSessions.has(sessionId);
  }

  /**
   * Mark that a session is draining a batch of concurrent prompts, so a
   * resume-driven auto-clear does not strand the surviving tail prompt.
   */
  markConcurrentPrompts(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.sessionsWithConcurrentPrompts.add(sessionId);
  }

  /**
   * Forget a session's concurrent-prompt marker once its batch fully drains.
   */
  clearConcurrentPrompts(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.sessionsWithConcurrentPrompts.delete(sessionId);
  }

  /**
   * Whether a session is mid-way through draining a concurrent prompt batch.
   */
  hasConcurrentPrompts(sessionId: string): boolean {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this.sessionsWithConcurrentPrompts.has(sessionId);
  }

  /**
   * Stash the spawn options used to load a session so they can be replayed on
   * a later ensureSessionLoaded / self-resume by whichever controller loads
   * the session next.
   */
  setSessionLoadOptions(
    sessionId: string,
    options: SessionLoadReplayOptions
  ): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.sessionLoadOptions.set(sessionId, options);
  }

  /**
   * Read the stashed spawn options for a session, if any.
   */
  getSessionLoadOptions(
    sessionId: string
  ): SessionLoadReplayOptions | undefined {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this.sessionLoadOptions.get(sessionId);
  }

  /**
   * Drop the stashed spawn options for a session (e.g. on close).
   */
  deleteSessionLoadOptions(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.sessionLoadOptions.delete(sessionId);
  }

  setPendingSpecHandoffStart(
    sessionId: string,
    start: PendingSpecHandoffStart
  ): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.pendingSpecHandoffStarts.set(sessionId, start);
  }

  getPendingSpecHandoffStart(
    sessionId: string
  ): PendingSpecHandoffStart | undefined {
    MultiSessionStateManager.validateSessionId(sessionId);
    return this.pendingSpecHandoffStarts.get(sessionId);
  }

  deletePendingSpecHandoffStart(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.pendingSpecHandoffStarts.delete(sessionId);
  }
}
