import { EventEmitter } from 'eventemitter3';

import {
  DaemonSpecificNotificationType,
  SessionLoadState,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DroidIdleActivity,
  DroidWorkingState,
  getHandedBackRequestIds,
  SessionNotificationType,
  TERMINAL_TASK_INVOCATION_STATUSES,
} from '@factory/droid-sdk-core/protocol/droid';
import { MessageContentBlockType } from '@factory/droid-sdk-core/protocol/sessionV2';

import { logInfo, logWarn } from '../../deps';
import { MetaError } from '../../errors';
import { ActivityStore } from '../activity/ActivityStore';
import { OptimisticSubmitStatus } from '../core/enums';
import { AskUserRequestHandler } from '../handlers/AskUserRequestHandler';
import { PendingUserActionStore } from '../handlers/PendingUserActionStore';
import { PermissionRequestHandler } from '../handlers/PermissionRequestHandler';
import { PickOptionsRequestHandler } from '../handlers/PickOptionsRequestHandler';
import {
  DEFAULT_SETTINGS_STORE_SESSION_ID,
  PENDING_SETTINGS_STORE_SESSION_ID,
} from './constants';
import { QueuedUserMessageKind, SessionStateEvent } from './enums';
import { isDaemonQueuedMessageKind } from './queuedUserMessageHelpers';
import { SessionStateManager } from './SessionStateManager';
import {
  canonicalizeSessionMessages,
  isSubmittedUserMessage,
  SessionStore,
} from './SessionStore';

import type { PendingOptimisticSubmit } from '../core/types';
import type {
  PendingAskUserRequest,
  PendingPermission,
  PromptEventListener,
  PromptResolutionContext,
} from '../handlers/types';
import type {
  DaemonLoadSessionControllerParams,
  PendingSpecHandoffStart,
  SessionLoadReplayOptions,
  ToolProgressNotifier,
} from '../types';
import type {
  QueuedMessageViewer,
  QueuedUserMessageState,
  SessionStateEvents,
  SessionStateEventEmitter,
  SessionStateEventName,
  SessionStateEventPayload,
  SessionTodoList,
  SharedAskUserRequests,
  SharedPickOptionsRequests,
  SharedPendingUserActions,
  SharedPermissionRequests,
} from './types';
import type {
  DaemonGetMessageBlocksResult,
  DaemonSessionNotificationParams,
} from '@factory/droid-sdk-core/protocol/daemon';
import type {
  AttentionRequest,
  LoadSessionResult,
  SessionPage,
  SubagentInvocationSummary,
  WorkingStateActivity,
} from '@factory/droid-sdk-core/protocol/droid';
import type {
  ContentBlock,
  FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';

type SessionLoadRequest = Pick<
  DaemonLoadSessionControllerParams,
  'sessionId' | 'mcpOAuthCallbackUri'
>;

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

type SessionNotificationKind =
  DaemonSessionNotificationParams['notification']['type'];

/**
 * Notifications that carry a session's whole current value, so the newest
 * one of a type supersedes the older ones.
 */
const LAST_VALUE_NOTIFICATION_TYPES: ReadonlySet<SessionNotificationKind> =
  new Set<SessionNotificationKind>([
    SessionNotificationType.DROID_WORKING_STATE_CHANGED,
    SessionNotificationType.SESSION_TITLE_UPDATED,
  ]);

/** Notifications whose whole state a load response carries. */
const NOTIFICATIONS_COVERED_BY_LOAD: ReadonlySet<SessionNotificationKind> =
  new Set<SessionNotificationKind>([
    SessionNotificationType.DROID_WORKING_STATE_CHANGED,
    SessionNotificationType.MESSAGE_REACTIONS_CHANGED,
  ]);

/** What one machine last reported of a session's archive state. */
interface ArchiveReport {
  /** From `archiveReportSeq`: one sequence for every session and machine. */
  readonly seq: number;
  readonly archived: boolean;
  /** The newest report that said archived: this one or an earlier one. */
  readonly archivedSeq: number | undefined;
}

/** Default maximum number of sessions to keep in memory before eviction. */
const DEFAULT_MAX_CAPACITY = 20;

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

  /**
   * Each machine's newest report of each session's archive state, by session
   * id then machine id: an announcement, or a refusal of the session as
   * archived. Never forgotten: a restore and the archive reconcile order what
   * they read against reports made before a reconnect too. Unlike a missing
   * session, an archived one keeps its state: its transcript, queued prompts
   * and a parent's tracking of it all outlive the report.
   */
  private archiveReports = new Map<string, Map<string, ArchiveReport>>();

  /** The newest sequence number given to an archive report or a reconnect. */
  private archiveReportSeq = 0;

  /**
   * The sequence number of each machine's last reconnect. Its earlier
   * reports no longer say what it holds: it may have unarchived a session
   * while the connection was down, and that announcement is lost. The next
   * load asks again.
   */
  private archiveReportFloors = new Map<string, number>();

  // Track throwaway pre-init sessions (the new-session page warms a session
  // before the user submits). These reach Loaded/Loading like real sessions but
  // must NOT pin a computer connection: an abandoned pre-init should never keep
  // the shared controller alive. `hasActiveSessionsForMachine` skips them.
  private preInitSessions: Set<string> = new Set();

  // Loads of remote sessions the UI opened before their machine finished
  // connecting, keyed by session. The machine's controller starts them during
  // connection setup so they ride the authenticate flight; a load clears them.
  private readonly sessionLoadRequests = new Map<
    string,
    { machineId: string; params: SessionLoadRequest }
  >();

  // Transcripts a view shows while their session holds none, keyed by
  // session; a newest page merges into the offered one (see
  // offerFallbackTranscript).
  private readonly fallbackTranscriptOffers = new Map<
    string,
    { getMessages: () => readonly FactoryDroidMessage[] }
  >();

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
    {
      callingSessionId: string;
      callingToolUseId: string | null;
    }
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

  // Fed by every controller sharing this manager and by its Loaded managers;
  // see ActivityStore for how it selects between them.
  private readonly activity = new ActivityStore();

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

  private sessionLoadOptions = new Map<string, SessionLoadReplayOptions>();

  /** Who views each shared session's queue; see setQueueViewer. */
  private queueViewers = new Map<string, QueuedMessageViewer>();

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

  /** Callbacks waiting for the daemon to store a request's user message. */
  private storedUserMessageWatchers = new Map<
    string,
    {
      sessionId: string;
      onStored?: (message: FactoryDroidMessage) => void;
      onUnsent?: () => void;
    }
  >();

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

  // Set while initializeSession or loadSession replays queued notifications
  // or emits its own working-state notification, so the idle-transition
  // eviction those notifications trigger cannot drop the session being loaded.
  private sessionIdBeingLoaded: string | undefined;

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
    const recordPromptAnswered = (
      _id: string,
      _outcome: unknown,
      context?: PromptResolutionContext
    ): void => this.recordPromptAnswered(context);
    this.subscribeToPromptEvents({
      onPermissionResolved: recordPromptAnswered,
      onAskUserResolved: recordPromptAnswered,
      onPickOptionsResolved: recordPromptAnswered,
    });
  }

  /** Tells every session that surfaced a prompt that a person decided it. */
  recordPromptAnswered(context: PromptResolutionContext | undefined): void {
    const toolUseIds = context?.decidedToolUseIds;
    if (!context || !toolUseIds) return;
    for (const sessionId of new Set([
      context.sessionId,
      ...context.associatedSessionIds,
    ])) {
      this.sessions
        .get(sessionId)
        ?.recordPromptAnswered(toolUseIds, context.decidedAtMs);
    }
  }

  private readonly emitSessionStateEvent: SessionStateEventEmitter = (
    event,
    payload
  ) => {
    if (
      event === SessionStateEvent.WorkingStateChanged ||
      event === SessionStateEvent.LoadStateChanged
    ) {
      this.syncLoadedActivity(payload.sessionId);
    }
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
      this.sessions.get(payload.sessionId)?.getDisplayState() ===
        DroidWorkingState.Idle
    ) {
      this.evictIfNeeded(this.sessionIdBeingLoaded);
    }
  };

  /**
   * A manager's display state owns the activity row only while it is Loaded;
   * a listed or notified state keeps it before that, and a rollback to
   * NotLoaded leaves the last loaded reading in place as no longer current.
   */
  private syncLoadedActivity(sessionId: string): void {
    const manager = this.sessions.get(sessionId);
    if (manager?.getLoadState() === SessionLoadState.Loaded) {
      this.activity.setLoaded({
        machineId: manager.getMachineId(),
        sessionId,
        state: manager.getDisplayState(),
      });
    } else {
      this.activity.unload(sessionId);
    }
  }

  getActivityStore(): ActivityStore {
    return this.activity;
  }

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

  /** The doc requests the session's store holds: dropped when its worker exits, re-read on load. */
  getPendingAttentionRequestsForSession(
    sessionId: string
  ): readonly AttentionRequest[] {
    MultiSessionStateManager.validateSessionId(sessionId);
    return (
      this.getSessionManager(sessionId)?.getStore().getAttentionRequests() ?? []
    );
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
   * - `protectedSessionId`: the session whose load or registration triggered
   *   this pass. The caller is about to show it, often before it becomes the
   *   active session, so evicting it here would leave its view empty.
   * - Sessions in Loading state
   * - Sessions that are not idle
   * - Sessions holding client-only queued messages
   */
  private evictIfNeeded(protectedSessionId?: string): void {
    while (this.sessions.size > this.maxCapacity) {
      const evictionTarget = this.findEvictionTarget(protectedSessionId);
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
      this.activity.unload(evictionTarget, { forget: true });
    }
  }

  /**
   * Find the least-recently-accessed session that is eligible for eviction.
   * Returns null if no session can be evicted.
   */
  private findEvictionTarget(protectedSessionId?: string): string | null {
    let oldestTime = Infinity;
    let oldestSessionId: string | null = null;

    for (const [sessionId, sessionManager] of this.sessions) {
      if (
        sessionId === this.activeSessionId ||
        sessionId === protectedSessionId
      ) {
        continue;
      }

      if (sessionManager.getLoadState() === SessionLoadState.Loading) {
        continue;
      }

      // A reload of a Loaded session stays Loaded, but its response hydrates
      // this manager; a replacement would never get what streamed meanwhile.
      if (sessionManager.hasPendingLoad()) {
        continue;
      }

      // Never evict a session that is actively working (e.g. a running
      // background task whose completion output is later read from this
      // store). Idle cached sessions re-hydrate from the daemon on view.
      if (sessionManager.getDisplayState() !== DroidWorkingState.Idle) {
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
          getQueueViewer: () => this.queueViewers.get(sessionId),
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
   * Queue a notification for a session that has no manager yet.
   *
   * A user-facing client receives working-state and title updates for every
   * session on the daemon, so the queue of a session it never opens would
   * otherwise keep all of them for the client's lifetime. Replay needs only
   * the newest value of each, so a new update replaces the queued one of its
   * type, unless another kind of notification was queued after that one.
   */
  private enqueuePendingNotification(
    params: DaemonSessionNotificationParams,
    options: HandleNotificationOptions | undefined
  ): void {
    const { sessionId, notification } = params;
    let queued = this.pendingNotifications.get(sessionId);
    if (!queued) {
      queued = [];
      this.pendingNotifications.set(sessionId, queued);
    }

    const supersededIndex = MultiSessionStateManager.findSupersededUpdateIndex(
      queued,
      notification.type
    );
    if (supersededIndex !== -1) {
      queued.splice(supersededIndex, 1);
    } else if (
      notification.type === SessionNotificationType.DROID_WORKING_STATE_CHANGED
    ) {
      logInfo(
        '[Daemon] Queueing working state notification without session manager',
        { sessionId, value: notification.newState }
      );
    }
    queued.push({ params, options });
  }

  /**
   * The queued update a new `type` update supersedes, or -1. Only the trailing
   * run of last-value updates is searched, so an update never moves past
   * another kind of notification and replay applies the same transitions
   * around it.
   */
  private static findSupersededUpdateIndex(
    queued: readonly PendingNotification[],
    type: SessionNotificationKind
  ): number {
    if (!LAST_VALUE_NOTIFICATION_TYPES.has(type)) return -1;
    for (let index = queued.length - 1; index >= 0; index -= 1) {
      const queuedType = queued[index]!.params.notification.type;
      if (queuedType === type) return index;
      if (!LAST_VALUE_NOTIFICATION_TYPES.has(queuedType)) return -1;
    }
    return -1;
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

  private whileLoading(sessionId: string, run: () => void): void {
    const previous = this.sessionIdBeingLoaded;
    this.sessionIdBeingLoaded = sessionId;
    try {
      run();
    } finally {
      this.sessionIdBeingLoaded = previous;
    }
  }

  /**
   * Drop notifications queued for `sessionId` while it had no session manager
   * when the load response fully covers their state. Replaying older working
   * state samples only replays transitions that already finished, which makes
   * the session look freshly active. Replaying an older reaction change would
   * count as newer than the load and override its snapshot, bringing back a
   * reaction someone has since taken back.
   */
  discardQueuedNotificationsCoveredByLoad(sessionId: string): void {
    const queued = this.pendingNotifications.get(sessionId);
    if (!queued) return;
    const remaining = queued.filter(
      ({ params }) =>
        !NOTIFICATIONS_COVERED_BY_LOAD.has(params.notification.type)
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
      getQueueViewer: () => this.queueViewers.get(sessionId),
    });
    this.sessions.set(sessionId, manager);
    this.touchSession(sessionId);
    this.emitSessionStateEvent(SessionStateEvent.SessionRegistered, {
      sessionId,
    });
    this.emitStateChange(sessionId, manager.getLoadState());
    if (this.sessions.size > this.maxCapacity) {
      this.evictIfNeeded(sessionId);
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
        // Backstop for a submit that received no terminal frame at all (a
        // lost acknowledgement, a dropped connection). Drop the placeholder
        // so the transcript stops drawing an empty streaming reply with a
        // Stop control nothing will ever end, but keep the entry: a launch
        // whose first addUserMessage is merely slow still has to answer
        // `hasPendingOptimisticSubmitForSession`.
        this.settleUnconfirmedSubmit(entry);
        entry.onError?.(
          new MetaError('Optimistic submit timeout - no server confirmation')
        );
      }, errorTimeoutMs ?? this.OPTIMISTIC_SUBMIT_ERROR_TIMEOUT_MS);

    // Idempotent on same key + same assistantBubbleId: a downstream
    // caller (e.g. consumePreInit running after NewSession.submit
    // already seeded the bubble for the same turn) registering again
    // shouldn't tear down the user's already-rendered bubble. Just
    // refresh the timer and overlay callbacks. A settled entry is not
    // idempotent: its bubbles are gone, so it re-registers from scratch
    // below like a new submit.
    if (
      existing &&
      !existing.settled &&
      existing.assistantBubbleId === assistantBubbleId
    ) {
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
   * Stop rendering a pending submit that can no longer be confirmed.
   *
   * An optimistic submit draws a user bubble and an empty assistant bubble
   * until a `CREATE_MESSAGE` carrying its requestId confirms it. A prompt
   * the daemon accepts and then fails before that notification — an
   * undecodable attachment, an oversized message, any preparation throw —
   * never confirms, so the placeholder would render as an empty streaming
   * reply with a Stop control forever. The frame that ends its turn is the
   * last one that can still belong to it, so settling there is what ends the
   * streaming state; the timeout caller covers a submit that gets no such
   * frame at all.
   *
   * Only the assistant placeholder is dropped. It is the phantom: an empty
   * streaming reply whose Stop control nothing will ever end. The optimistic
   * user message stays, because the user did send it and it is the record of
   * what failed; removing it would erase their text whenever the daemon never
   * persisted the turn. A confirming `CREATE_MESSAGE` still removes it, and
   * an explicit cancel (interrupt, rollback) still restores the draft.
   *
   * The entry itself survives, marked `settled`, for three reasons: a late
   * `CREATE_MESSAGE` still confirms it and clears the queued-message
   * bookkeeping, a load that reconciles by text still finds the kept message,
   * and a submit folded in behind a later one is still accounted for. It stops
   * answering `hasPendingOptimisticSubmitForSession`, so a settled submit
   * cannot hold `isLaunchPending` true forever or claim a session that no
   * longer needs creating.
   */
  private settleUnconfirmedSubmit(pending: PendingOptimisticSubmit): void {
    if (pending.settled) return;
    pending.settled = true;
    if (pending.errorTimeoutId) {
      clearTimeout(pending.errorTimeoutId);
    }
    const manager = this.sessions.get(pending.sessionId);
    if (
      manager?.getOptimisticAssistantBubbleId() === pending.assistantBubbleId
    ) {
      manager.clearOptimisticAssistantBubbleId();
    }
  }

  /**
   * Settle the turn a terminal notification ended: the client's guess about
   * its submit, and the working-state revision a load compares against.
   *
   * Only `AGENT_TURN_COMPLETED` names the turn it ended. A worker that dies
   * mid-turn ends it with an `ERROR` the daemon synthesizes or a session
   * exit instead, and neither names a turn. A terminal signal therefore
   * settles the session's unconfirmed submits, which is unambiguous in the
   * case they exist to fix: the placeholder is only registered while the
   * session was Idle with nothing queued, so at most one turn could have
   * produced it. A submit that already confirmed left the map and is
   * unaffected.
   *
   * Three frames can end a turn: `ERROR` (which forces Idle itself),
   * `AGENT_TURN_COMPLETED`, and the `Idle` working-state commit. The last two
   * arrive in that order for a turn that fails without an error — the daemon
   * publishes the completion first and commits Idle once, at the end — so
   * the Idle commit is the frame that actually proves the turn is over. A
   * session that closes, exits, or goes inactive ends its turn the same way
   * (each drops to `NotLoaded`, which stops streaming), so those count too.
   */
  private settleEndedTurn(params: DaemonSessionNotificationParams): void {
    const { notification } = params;
    const ended =
      notification.type === SessionNotificationType.ERROR ||
      notification.type === SessionNotificationType.AGENT_TURN_COMPLETED ||
      notification.type === DaemonSpecificNotificationType.SESSION_CLOSED ||
      notification.type ===
        DaemonSpecificNotificationType.SESSION_PROCESS_EXITED ||
      notification.type === DaemonSpecificNotificationType.SESSION_INACTIVITY ||
      (notification.type ===
        SessionNotificationType.DROID_WORKING_STATE_CHANGED &&
        notification.newState === DroidWorkingState.Idle);
    if (!ended) return;
    // Only an idle session proves the turn that just ended is the one this
    // submit belongs to. A replayed or out-of-order signal can arrive while a
    // newer turn is already streaming; settling then would drop a placeholder
    // that is still about to be confirmed, so it is left for the commit that
    // really ends that turn. This covers only the streaming case: before the
    // daemon's first non-Idle frame there is no evidence either way, and
    // settling a submit whose turn is about to run only hides it until its
    // own `CREATE_MESSAGE` re-renders it.
    const manager = this.sessions.get(params.sessionId);
    if (manager?.getDroidWorkingState() !== DroidWorkingState.Idle) return;
    // The turn is over, so a load snapshot taken before this frame cannot
    // restore it. A launch loads its session again while the failure is still
    // landing; that load reports the loop as in progress, and without this
    // revision bump it hydrates `Streaming` over the settled turn, which
    // draws the same phantom reply and Stop control as an unsettled submit
    // but with no placeholder entry and so no timeout to end it.
    manager.settleIdle();
    for (const pending of this.pendingOptimisticSubmits.values()) {
      if (pending.sessionId === params.sessionId) {
        this.settleUnconfirmedSubmit(pending);
      }
    }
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
      manager.confirmOptimisticMessage(externalKey);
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

  /**
   * Call `onStored` with the user message the daemon stored for `requestId`,
   * whether it ran at once or waited in the daemon's queue. Accepting the
   * request is not enough: a queued prompt, or one a UserPromptSubmit hook
   * blocks, can still come back unsent, and the stored message carries what
   * the daemon kept of it. A hand-back or discard naming the request, such as
   * Stop draining it, calls `onUnsent` instead, as `withdrawUserMessage`
   * does, whether or not a chat shows the session. A caller given
   * `onUnsent` takes the prompt back itself, so the session keeps no copy of
   * it for the user to send again, and the composer restores none. Returns a
   * function that drops both callbacks.
   */
  onUserMessageStored({
    sessionId,
    requestId,
    onStored,
    onUnsent,
  }: {
    sessionId: string;
    requestId: string;
    onStored?: (message: FactoryDroidMessage) => void;
    onUnsent?: () => void;
  }): () => void {
    const watcher = { sessionId, onStored, onUnsent };
    this.storedUserMessageWatchers.set(requestId, watcher);
    return () => {
      if (this.storedUserMessageWatchers.get(requestId) === watcher) {
        this.storedUserMessageWatchers.delete(requestId);
      }
    };
  }

  /**
   * The client deleted `requestId` from the session's queue, so the daemon
   * will never store its message: the request's `onUnsent` is called.
   */
  withdrawUserMessage(sessionId: string, requestId: string): void {
    this.settleUnsentUserMessage(sessionId, requestId);
  }

  private notifyUserMessageStored(
    sessionId: string,
    requestId: string,
    message: FactoryDroidMessage
  ): void {
    const watcher = this.storedUserMessageWatchers.get(requestId);
    if (watcher?.sessionId !== sessionId) return;
    this.storedUserMessageWatchers.delete(requestId);
    watcher.onStored?.(message);
  }

  private settleUnsentUserMessage(sessionId: string, requestId: string): void {
    const watcher = this.storedUserMessageWatchers.get(requestId);
    if (watcher?.sessionId !== sessionId) return;
    this.storedUserMessageWatchers.delete(requestId);
    if (!watcher.onUnsent) return;
    const manager = this.sessions.get(sessionId);
    // The client hears a notice only after this manager applied it, so the
    // claim keeps the composer from restoring the prompt as well.
    manager?.claimHandedBackRequest(requestId);
    if (manager?.getQueuedMessage(requestId)) {
      manager.clearQueuedMessage(requestId);
    }
    watcher.onUnsent();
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
   * fires before init has had a chance to run). A settled submit no
   * longer claims a launch: its turn already ended, so no session is
   * about to be created on its behalf.
   */
  hasPendingOptimisticSubmitForSession(sessionId: string): boolean {
    for (const pending of this.pendingOptimisticSubmits.values()) {
      if (pending.sessionId === sessionId && !pending.settled) return true;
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
  initializeSession(
    sessionId: string,
    messages: FactoryDroidMessage[],
    options?: { hasOlderMessages?: boolean }
  ): void {
    MultiSessionStateManager.validateSessionId(sessionId);

    const manager = this.sessions.get(sessionId);
    if (!manager) {
      throw new MetaError(
        `Cannot initialize session: session manager not found. Call markSessionLoading first.`,
        { sessionId }
      );
    }

    this.sessionLoadRequests.delete(sessionId);
    this.touchSession(sessionId);

    const previousState = manager.getLoadState();
    manager.initializeSession(sessionId, messages);
    // A session started with imported history pages like a load.
    manager.setOlderMessagesWindow(
      messages,
      options?.hasOlderMessages ?? false
    );

    // Emit state change if it actually changed
    if (previousState !== SessionLoadState.Loaded) {
      this.emitStateChange(sessionId, SessionLoadState.Loaded);
    }

    this.whileLoading(sessionId, () => {
      this.replayPendingNotifications(sessionId, 'init');
    });

    // An earlier session that finished loading may now be evictable, so
    // re-run eviction to drain any capacity overage.
    if (this.sessions.size > this.maxCapacity) {
      this.evictIfNeeded(sessionId);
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
       * The messages are the session's newest rows, as a session load serves
       * them, rather than an older page fetched from a cursor. Carries the
       * ids of the messages the session held when the load was requested;
       * without them, the messages are newer than every row held now.
       */
      newestPage?: { cachedMessageIdsAtRequest?: ReadonlySet<string> };
      /**
       * The load lists the daemon's running terminals after this, so the
       * session reports `isRestoringTerminals` from the moment it is Loaded.
       */
      restoresTerminals?: boolean;
      workingState?: DroidWorkingState;
      activity?: WorkingStateActivity;
      latestAgentTurnOutcome?: {
        outcome: Exclude<
          LoadSessionResult['latestAgentTurnOutcome'],
          undefined
        >;
        liveRevision: number;
      };
      /**
       * The result was read from the session's notification stream, as a
       * page: it is newer than every notification received before it, so the
       * ones queued for the session are dropped rather than replayed onto it.
       * `streaming` is the message in progress at the load's cut, and
       * `hiddenThroughMessageId` the display boundary the session had there.
       */
      fromStream?: Pick<SessionPage, 'streaming' | 'hiddenThroughMessageId'>;
    }
  ): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.sessionLoadRequests.delete(sessionId);

    const { manager } = this.getOrCreateSessionManager(sessionId, machineId);
    const previousState = manager.getLoadState();
    if (options?.restoresTerminals) {
      manager.setRestoringTerminals(true);
    }
    const previousDisplayState = manager.getDisplayState();

    // Snapshot the message ids already known to this manager *before* the
    // merge. The reconcile sweep below uses it to tell a newly persisted
    // turn apart from an already-loaded turn that happens to carry the same
    // text.
    const priorMessageIds = new Set(
      manager.getMessages().map((message) => message.id)
    );

    // What older history the store held before a newest page, and from where
    // the next older page reads.
    const heldWindow = options?.newestPage && {
      firstMessageId: manager.getMessages()[0]?.id,
      hasOlderMessages: manager.getHasOlderMessages(),
      cursor: manager.getOlderMessagesCursor(),
    };
    // The cursor is taken from the page, not the merged store, which also
    // holds cached rows the daemon did not serve.
    manager.setOlderMessagesWindow(
      messages,
      options?.hasOlderMessages ?? false
    );
    if (options?.workingState !== undefined) {
      manager.applyLoadedWorkingState(options.workingState, options.activity, {
        hydrate: true,
      });
    }
    const latest = options?.latestAgentTurnOutcome;
    if (latest && manager.getDroidWorkingState() === DroidWorkingState.Idle) {
      manager
        .getStore()
        .hydrateAgentTurnOutcome(latest.outcome, latest.liveRevision);
    }
    const newestPage = options?.newestPage && {
      cachedMessageIdsAtRequest:
        options.newestPage.cachedMessageIdsAtRequest ?? priorMessageIds,
      fallbackTranscript: this.fallbackTranscriptOffers
        .get(sessionId)
        ?.getMessages(),
    };
    manager.loadSession(sessionId, messages, {
      newestPage,
      streaming: options?.fromStream?.streaming,
      hiddenThroughMessageId: options?.fromStream?.hiddenThroughMessageId,
    });
    // A newest page that kept the older history held before it, as a reload
    // that shares rows with it does, pages on from where that history ends.
    // From the page's own first row, the next pages would read back over
    // rows the store already holds.
    const mergedMessages = manager.getMessages();
    if (
      heldWindow?.firstMessageId !== undefined &&
      heldWindow.firstMessageId !== messages[0]?.id &&
      mergedMessages[0]?.id === heldWindow.firstMessageId &&
      (heldWindow.cursor === undefined ||
        mergedMessages.some(({ id }) => id === heldWindow.cursor))
    ) {
      manager.setOlderMessagesWindow(
        heldWindow.cursor === undefined ? [] : [{ id: heldWindow.cursor }],
        heldWindow.hasOlderMessages
      );
    }
    if (options && 'cwd' in options) {
      manager.getStore().setCwd(options.cwd ?? null);
    }

    const nextDisplayState = manager.getDisplayState();
    const didHydrateDisplayState = nextDisplayState !== previousDisplayState;
    // Emit state change to Loaded (loadSession sets this internally)
    if (previousState !== SessionLoadState.Loaded) {
      this.emitStateChange(sessionId, SessionLoadState.Loaded);
    } else if (didHydrateDisplayState) {
      // The hydration was silent and no load-state event follows it.
      this.syncLoadedActivity(sessionId);
    }

    // Reconcile pending optimistic submits against the loaded messages.
    // CREATE_MESSAGE notifications can be lost across a WS drop — without
    // this sweep, the optimistic user bubble + assistant placeholder
    // would render alongside the persisted real message until the next
    // reload. Match by message id, which is the submit's request id, or
    // else by user-message text among messages that newly appeared in this
    // load.
    this.reconcileOptimisticSubmitsWithLoadedMessages(
      sessionId,
      messages,
      priorMessageIds
    );
    const newlyLoadedMessages = new Map(
      messages
        .filter((message) => !priorMessageIds.has(message.id))
        .map((message) => [message.id, message])
    );
    for (const [requestId, watcher] of [...this.storedUserMessageWatchers]) {
      if (watcher.sessionId !== sessionId) continue;
      const stored = newlyLoadedMessages.get(requestId);
      if (stored) this.notifyUserMessageStored(sessionId, requestId, stored);
    }

    if (options?.fromStream) {
      this.pendingNotifications.delete(sessionId);
    } else {
      this.whileLoading(sessionId, () => {
        this.replayPendingNotifications(sessionId, 'load');
      });
    }

    // An earlier session that finished loading may now be evictable, so
    // re-run eviction to drain any capacity overage.
    if (this.sessions.size > this.maxCapacity) {
      this.evictIfNeeded(sessionId);
    }
    // The hydrate above is silent so transcript and state publish together.
    // A refinement still has to reach subscribers of an already-loaded
    // session, which get no LoadStateChanged.
    if (
      didHydrateDisplayState &&
      manager.getDisplayState() !== previousDisplayState &&
      [nextDisplayState, previousDisplayState].some(
        (state) =>
          state === DroidWorkingState.Authenticating ||
          state === DroidIdleActivity.AwaitingBackgroundWork
      )
    ) {
      this.whileLoading(sessionId, () => {
        manager.getStore().flushNotify(SessionStateEvent.WorkingStateChanged);
      });
    }
  }

  /**
   * Load optimistic messages for a session from local file reads.
   * Creates/updates the session manager with messages but keeps the load state
   * as Loading (not Loaded). This allows the UI to display messages immediately
   * while the daemon loads in the background. The daemon's loadSession will
   * later reconcile and transition to Loaded.
   *
   * Also stages while a load has claimed the session but nothing has reached
   * its conversation yet: the daemon load usually starts before the local
   * read returns, and it can take seconds while the daemon starts the
   * session. That load keeps its claim on the Loading state.
   *
   * Returns whether the messages were staged; false when the session is
   * Loaded, or when a load has claimed it and either its conversation already
   * shows messages (delivered or being sent) or the read found none.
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

    // Never overwrite content a load or notification delivered, or the bubble
    // of a message the user is sending, with the older local-file copy. An
    // empty read has nothing to show, so it leaves a claimed load alone.
    const loadState = manager.getLoadState();
    const canStageIntoClaimedLoad =
      loadState === SessionLoadState.Loading &&
      manager.isConversationEmpty() &&
      messages.length > 0;
    if (loadState !== SessionLoadState.NotLoaded && !canStageIntoClaimedLoad) {
      return false;
    }

    // Set messages on the store without transitioning to Loaded.
    // Rebuild todo state before setSession so its notify already reflects it.
    const canonicalMessages = canonicalizeSessionMessages(messages);
    // A claimed load's store holds no messages, only settings its launcher
    // may have seeded, which clearMessages would also reset.
    if (loadState === SessionLoadState.NotLoaded) {
      manager.getStore().clearMessages();
    }
    manager.rebuildTodoStateFromMessages(canonicalMessages);
    manager.getStore().setSession(sessionId, {
      messages: canonicalMessages,
    });
    if (options && 'cwd' in options) {
      const cwd = options.cwd ?? null;
      // A read without a cwd must not clear one a claimed load already holds.
      if (cwd !== null || loadState === SessionLoadState.NotLoaded) {
        manager.getStore().setCwd(cwd);
      }
    }
    // A windowed local read pages like a daemon load.
    manager.setOlderMessagesWindow(
      canonicalMessages,
      options?.hasOlderMessages ?? false
    );

    // Keep state as Loading until the daemon load reconciles. A claimed load
    // already set Loading and stays its owner.
    if (loadState === SessionLoadState.NotLoaded) {
      manager.setLoadingFromOptimisticStage();
      this.emitStateChange(sessionId, SessionLoadState.Loading);
    }

    // Evict after adding (the new session is in Loading state, protected from eviction)
    if (isNew) {
      this.evictIfNeeded();
    }
    return true;
  }

  /**
   * Ask `machineId`'s controller to load a session as it connects. The
   * returned callback withdraws this request if the controller has not taken it.
   */
  requestSessionLoad(
    machineId: string,
    params: SessionLoadRequest
  ): () => void {
    MultiSessionStateManager.validateSessionId(params.sessionId);
    const request = { machineId, params };
    this.sessionLoadRequests.set(params.sessionId, request);
    return () => {
      if (this.sessionLoadRequests.get(params.sessionId) === request) {
        this.sessionLoadRequests.delete(params.sessionId);
      }
    };
  }

  /**
   * Offer the transcript a view shows while `sessionId` holds none (its cloud
   * copy or a device cache), so the session's newest page keeps that
   * transcript's older rows instead of replacing them. `getMessages` is read
   * when a newest page loads. The returned callback withdraws the offer.
   */
  offerFallbackTranscript(
    sessionId: string,
    getMessages: () => readonly FactoryDroidMessage[]
  ): () => void {
    MultiSessionStateManager.validateSessionId(sessionId);
    const offer = { getMessages };
    this.fallbackTranscriptOffers.set(sessionId, offer);
    return () => {
      if (this.fallbackTranscriptOffers.get(sessionId) === offer) {
        this.fallbackTranscriptOffers.delete(sessionId);
      }
    };
  }

  /** The loads requested of `machineId`, left in place for its controller to take. */
  peekSessionLoadRequests(machineId: string): SessionLoadRequest[] {
    const requests: SessionLoadRequest[] = [];
    for (const request of this.sessionLoadRequests.values()) {
      if (request.machineId === machineId) requests.push(request.params);
    }
    return requests;
  }

  /**
   * Whether the session shows a transcript: messages of its own (delivered
   * or being sent), or one a view offered while it holds none (see
   * {@link offerFallbackTranscript}).
   */
  hasTranscript(sessionId: string): boolean {
    MultiSessionStateManager.validateSessionId(sessionId);
    if (this.fallbackTranscriptOffers.has(sessionId)) return true;
    const manager = this.sessions.get(sessionId);
    return manager !== undefined && !manager.isConversationEmpty();
  }

  /** Remove and return the loads requested of `machineId`. */
  takeSessionLoadRequests(machineId: string): SessionLoadRequest[] {
    const requests = this.peekSessionLoadRequests(machineId);
    for (const { sessionId } of requests) {
      this.sessionLoadRequests.delete(sessionId);
    }
    return requests;
  }

  /**
   * Apply blocks hydrated through daemon.get_message_blocks; see
   * {@link SessionStateManager.replaceBlocks}.
   */
  replaceBlocks(
    sessionId: string,
    blocks: DaemonGetMessageBlocksResult['blocks']
  ): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.sessions.get(sessionId)?.replaceBlocks(blocks);
  }

  /**
   * Link a child/subagent session to its parent as soon as the Task tool emits
   * the child session id. This gives UI clients a shared optimistic state path
   * before the child session has been fully loaded from the daemon registry.
   *
   * Only a live announcement naming a tool use can replace the calling
   * relationship; unnamed availability is discovery, not an invocation claim.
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
      isLiveInvocation: claimedLive = false,
    } = params;
    const isLiveInvocation = claimedLive && toolUseId !== undefined;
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

    this.recordCallingInvocation(childSessionId, {
      machineId,
      callingSessionId: parentSessionId,
      callingToolUseId: toolUseId,
      isLiveInvocation,
    });
    this.recordSubagentParent(
      childSessionId,
      parentSessionId,
      isLiveInvocation
    );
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

  /**
   * Record the session, and its tool call, that invoked `sessionId`. A resumed
   * Task reuses its child session, possibly from another parent, so a live
   * launch or resume names the current invocation. Every other source (a load,
   * a listing) reports the invocation the daemon persisted when it created the
   * child, which a resume never rewrites, so it only fills what is unset and
   * is never taken as the current invocation.
   */
  recordCallingInvocation(
    sessionId: string,
    {
      machineId,
      callingSessionId,
      callingToolUseId,
      isLiveInvocation = false,
    }: {
      machineId: string;
      callingSessionId?: string;
      callingToolUseId?: string;
      isLiveInvocation?: boolean;
    }
  ): void {
    const store = this.getSessionManager(sessionId)?.getStore();
    if (!store) return;
    if (isLiveInvocation) {
      this.activity.recordLiveInvocation({
        machineId,
        sessionId,
        toolUseId: callingToolUseId,
      });
    }
    if (
      callingSessionId &&
      (isLiveInvocation || !store.getCallingSessionId())
    ) {
      store.setCallingSessionId(callingSessionId);
    }
    if (
      callingToolUseId &&
      (isLiveInvocation || !store.getCallingToolUseId())
    ) {
      store.setCallingToolUseId(callingToolUseId);
    }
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

  /** The latest caller pair, retained across LRU eviction. */
  getCallingRelationship(sessionId: string):
    | {
        readonly callingSessionId: string | null;
        readonly callingToolUseId: string | null;
      }
    | undefined {
    const store = this.getSessionManager(sessionId)?.getStore();
    return store
      ? {
          callingSessionId: store.getCallingSessionId(),
          callingToolUseId: store.getCallingToolUseId(),
        }
      : this.evictedCallingRelationships.get(sessionId);
  }

  getCallingSessionId(sessionId: string): string | null {
    return this.getCallingRelationship(sessionId)?.callingSessionId ?? null;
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
      // A live update newer than this load also owns the child's parent.
      if (
        expectedRevision !== undefined &&
        (this.subagentInvocationSummaryLastModifiedRevision.get(
          childSessionId
        ) ?? 0) > expectedRevision.revision
      ) {
        continue;
      }
      if (parentSessionId !== undefined) {
        this.recordSubagentParent(
          childSessionId,
          parentSessionId,
          !TERMINAL_TASK_INVOCATION_STATUSES.has(summary.status)
        );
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

  /** The parent a subagent's launch or its parent's load named, if any. */
  getSubagentInvocationParentId(childSessionId: string): string | undefined {
    return this.subagentInvocationParentIds.get(childSessionId);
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
   * - What it shows is anything other than `Idle`: the agent is thinking,
   *   streaming, executing a tool or awaiting confirmation, or it is at rest
   *   waiting on its own background work.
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
      if (manager.getDisplayState() === DroidWorkingState.Idle) {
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
      // Unlike questions, a doc request has no offline buffer, so a stale one
      // would hold the composer card and refuse Dismiss. The next load reads
      // it back from the worker's transcript.
      manager.getStore().setAttentionRequests([]);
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
   * flag, load options, pending spec handoff start) go with them; and
   * buffered answers in pendingUserActions are dropped too, because no future
   * load or SESSION_CLOSED can confirm or drain them once the session is gone.
   *
   * Contrast {@link evictCachedSession}, which drops only the LRU cache
   * entities while the daemon still holds the session.
   */
  removeSession(sessionId: string): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    this.evictCachedSession(sessionId);
    this.activity.unload(sessionId, { forget: true });
    this.evictedCallingRelationships.delete(sessionId);
    this._askUserRequests.clearSessionAskUserRequests(sessionId);
    this._pickOptionsRequests.clearSessionPickOptionsRequests(sessionId);
    this._permissionRequests.clearSessionPermissions(sessionId, {
      emitResolved: true,
    });
    this._pendingUserActions.clearSession(sessionId);
    this.inactiveSessions.delete(sessionId);
    this.sessionLoadOptions.delete(sessionId);
    this.queueViewers.delete(sessionId);
    this.sessionLoadRequests.delete(sessionId);
    this.fallbackTranscriptOffers.delete(sessionId);
    this.pendingSpecHandoffStarts.delete(sessionId);
    for (const [requestId, watcher] of [...this.storedUserMessageWatchers]) {
      if (watcher.sessionId === sessionId) {
        this.storedUserMessageWatchers.delete(requestId);
      }
    }
  }

  /**
   * Drop only the LRU cache entities for a session (render-cache manager,
   * access time, queued notifications) under cache pressure, leaving the
   * durable session-scoped state intact: pending prompts, the inactive flag,
   * stashed load options, buffered answers, and a pending spec handoff start
   * all survive.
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
    for (const [sessionId, session] of this.sessions) {
      session.getStore().dispose();
      this.activity.unload(sessionId, { forget: true });
    }
    for (const pending of this.pendingOptimisticSubmits.values()) {
      if (pending.errorTimeoutId) {
        clearTimeout(pending.errorTimeoutId);
      }
    }
    this.pendingOptimisticSubmits.clear();
    this.storedUserMessageWatchers.clear();
    this.sessions.clear();
    this.lastAccessTime.clear();
    this.subagentInvocationSummaries.clear();
    this.subagentInvocationSummaryLastModifiedRevision.clear();
    this.subagentInvocationParentIds.clear();
    this.evictedCallingRelationships.clear();
    this.subagentInvocationSummaryRevision += 1;
    this.subagentInvocationSummaryEpoch += 1;
    this.preInitSessions.clear();
    this.sessionLoadRequests.clear();
    this.fallbackTranscriptOffers.clear();
    this._askUserRequests.clearAll();
    this._pickOptionsRequests.clearAll();
    this._permissionRequests.clearAllPermissions();
    this._pendingUserActions.clearAll();
    this.inactiveSessions.clear();
    this.sessionLoadOptions.clear();
    this.queueViewers.clear();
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
      // Queue notifications for sessions that haven't been initialized yet
      // This prevents state drift when notifications arrive during loadSession request
      // The notifications will be replayed once the session is initialized
      this.enqueuePendingNotification(params, options);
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

    // Single point of entry for the lifecycle map: the daemon's answer to a
    // pending submit arrives as a notification naming its requestId.
    this.settleOptimisticSubmit(params);

    // A turn that ended without ever confirming its submit never produces
    // that CREATE_MESSAGE, so its placeholder would render as an empty
    // streaming reply. The frame that ends the turn is the last moment it can
    // still be the current turn, so settle it here.
    this.settleEndedTurn(params);

    // Check if state changed and emit if it did
    const newState = manager.getLoadState();
    if (previousState !== newState) {
      this.emitStateChange(sessionId, newState);
    }
  }

  /**
   * A CREATE_MESSAGE echoing a pending submit's requestId confirms it (clears
   * UI, fires onConfirm). A hand-back naming it means the daemon handed the
   * prompt back unsent, so the streaming placeholder and error timer go with
   * the user bubble the session manager already handed back; no
   * CREATE_MESSAGE will ever settle them.
   */
  private settleOptimisticSubmit(
    params: DaemonSessionNotificationParams
  ): void {
    const { sessionId, notification } = params;
    // Request ids are caller-supplied, so another session may reuse one.
    const owned = (requestId: string): boolean =>
      this.pendingOptimisticSubmits.get(requestId)?.sessionId === sessionId;
    switch (notification.type) {
      case SessionNotificationType.CREATE_MESSAGE:
        // The request id marks the request's own prompt; a notice about a
        // request never carries one, so this cannot fire for a refusal and
        // retire the id the hand-back claims.
        if (
          notification.requestId !== undefined &&
          owned(notification.requestId)
        ) {
          this.confirmOptimisticSubmit(notification.requestId);
        }
        if (notification.requestId !== undefined) {
          this.notifyUserMessageStored(
            sessionId,
            notification.requestId,
            notification.message
          );
        }
        break;
      case SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK:
      case SessionNotificationType.QUEUED_MESSAGES_DISCARDED:
        for (const requestId of getHandedBackRequestIds(notification)) {
          if (owned(requestId)) {
            this.cancelOptimisticSubmit(requestId);
          }
          this.settleUnsentUserMessage(sessionId, requestId);
        }
        break;
      default:
        break;
    }
  }

  /**
   * Reconcile pending optimistic submits with messages returned by
   * loadSession. Covers the case where a CREATE_MESSAGE notification
   * was lost across a WS drop: the daemon already persisted the user
   * message, but MSSM never observed the confirmation, so the
   * optimistic bubble lingers alongside the real one.
   *
   * The CLI stores a submitted message under the request id it was sent
   * with, which is the submit's externalKey, so a loaded user message with
   * that id is the submit's own and confirms it, bubble or not: a submit the
   * daemon queued has none. Two submits with the same text then each match
   * their own message, and one that has not persisted yet matches nothing.
   *
   * A submit no id matches falls back to its user message text, for a
   * message stored under an id of the CLI's own. That match is restricted
   * to user messages that *newly appeared* in this load -- i.e. whose ids
   * were not already present in the manager before the merge
   * (`priorMessageIds`) -- and never takes a message that carries a pending
   * submit's key. Text alone cannot distinguish a newly
   * persisted turn from an already-loaded latest turn carrying the same
   * text: in the sequence "history latest = 'hi', user submits another
   * 'hi', loadSession runs before that addUserMessage RPC persists", a
   * text-only match against the old 'hi' would falsely confirm the new
   * submit. Because confirm now also clears the queued entry and marks the
   * requestId processed, that false confirm would suppress the real queued
   * message for the still-in-flight addUserMessage RPC, dropping the turn
   * entirely. A genuinely lost-CREATE_MESSAGE turn shows up in
   * `priorMessageIds`'s complement; an unpersisted resubmit does not. We
   * further restrict to the most recent such message(s) and order by
   * createdAt (daemon-assigned) rather than compare against
   * pending.timestamp (a client clock value), so the match is robust to
   * client/daemon clock skew.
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

    const manager = this.sessions.get(sessionId);
    const userMessagesById = new Map(
      messages
        .filter(isSubmittedUserMessage)
        .map((message) => [message.id, message])
    );
    const unmatched: PendingOptimisticSubmit[] = [];
    for (const entry of pendingForSession) {
      // Queueing a submit takes its bubble, but its id still names its
      // message, so only the text pass below needs the bubble.
      const stored = userMessagesById.get(entry.externalKey);
      if (stored) {
        this.confirmOptimisticSubmit(entry.externalKey);
        this.notifyUserMessageStored(sessionId, entry.externalKey, stored);
      } else {
        unmatched.push(entry);
      }
    }
    if (unmatched.length === 0) return;

    const pendingKeys = new Set(
      pendingForSession.map((entry) => entry.externalKey)
    );
    const newUserMessagesByText = new Map<string, FactoryDroidMessage>();
    // A harness row persisted after the turn would take its slot below.
    const newUserMessages = messages
      .filter(
        (message) =>
          isSubmittedUserMessage(message) && !priorMessageIds.has(message.id)
      )
      .sort((a, b) => a.createdAt - b.createdAt);
    for (const message of newUserMessages.slice(-pendingForSession.length)) {
      if (pendingKeys.has(message.id)) continue;
      const text = MultiSessionStateManager.extractUserText(message);
      if (text) newUserMessagesByText.set(text, message);
    }
    if (newUserMessagesByText.size === 0) return;

    for (const entry of unmatched) {
      const optimistic = manager?.getOptimisticMessage(entry.externalKey);
      if (!optimistic) continue;
      const optimisticText =
        MultiSessionStateManager.extractUserText(optimistic);
      if (!optimisticText) continue;
      const stored = newUserMessagesByText.get(optimisticText);
      if (stored) {
        this.confirmOptimisticSubmit(entry.externalKey);
        this.notifyUserMessageStored(sessionId, entry.externalKey, stored);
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
    activeFile?: QueuedUserMessageState['activeFile'];
    mentions?: QueuedUserMessageState['mentions'];
    replyTo?: QueuedUserMessageState['replyTo'];
  }): void {
    const {
      sessionId,
      requestId,
      content,
      kind,
      createdAt,
      activeFile,
      mentions,
      replyTo,
    } = params;
    MultiSessionStateManager.validateSessionId(sessionId);
    const manager = this.sessions.get(sessionId);
    if (manager) {
      manager.queueUserMessages([
        {
          requestId,
          content,
          kind: kind ?? QueuedUserMessageKind.DaemonQueuedDiscardable,
          createdAt: createdAt ?? Date.now(),
          ...(activeFile ? { activeFile } : {}),
          ...(mentions?.length ? { mentions } : {}),
          ...(replyTo?.length ? { replyTo } : {}),
        },
      ]);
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
   * Records what `machineId` said of the session's archive state: an
   * announcement, or a refusal of it as archived. Where the machine that
   * runs the session now holds it archived, it no longer runs there, so a
   * loading or loaded session goes NotLoaded until that machine unarchives
   * it or reconnects.
   */
  reportSessionArchiveState(
    sessionId: string,
    machineId: string,
    archived: boolean
  ): void {
    const held = this.machinesHoldingArchived(sessionId).has(machineId);
    this.archiveReportSeq += 1;
    const reports = this.archiveReports.get(sessionId) ?? new Map();
    reports.set(machineId, {
      seq: this.archiveReportSeq,
      archived,
      archivedSeq: archived
        ? this.archiveReportSeq
        : reports.get(machineId)?.archivedSeq,
    });
    this.archiveReports.set(sessionId, reports);
    if (archived && this.isSessionArchived(sessionId)) {
      if (this.getSessionLoadState(sessionId) === SessionLoadState.NotLoaded) {
        this.emitStateChange(sessionId, SessionLoadState.NotLoaded);
        return;
      }
      this.markSessionNotLoaded(sessionId);
      return;
    }
    if (held !== archived) {
      this.emitStateChange(sessionId, this.getSessionLoadState(sessionId));
    }
  }

  /**
   * The sequence number of the newest archive report or reconnect, 0 before
   * the first. Read it before an action to ask later, with
   * `getArchiveReportsSince`, what machines reported after.
   */
  getArchiveReportSeq(): number {
    return this.archiveReportSeq;
  }

  /**
   * What each machine last reported of the session after `since`: true
   * archived, false not. A machine that reported nothing since is left out.
   * A reconnect hides none of them.
   */
  getArchiveReportsSince(
    sessionId: string,
    since: number
  ): ReadonlyMap<string, boolean> {
    MultiSessionStateManager.validateSessionId(sessionId);
    const reports = new Map<string, boolean>();
    for (const [machineId, { seq, archived }] of this.archiveReports.get(
      sessionId
    ) ?? []) {
      if (seq > since) {
        reports.set(machineId, archived);
      }
    }
    return reports;
  }

  /**
   * Whether `machineId` may have archived the session after `since` (from
   * `getArchiveReportSeq`): it reported the session archived since then, or
   * reconnected, so what it did meanwhile went unheard.
   */
  mayHaveArchivedSince(
    sessionId: string,
    machineId: string,
    since: number
  ): boolean {
    MultiSessionStateManager.validateSessionId(sessionId);
    const archivedSeq =
      this.archiveReports.get(sessionId)?.get(machineId)?.archivedSeq ?? 0;
    const reconnectedSeq = this.archiveReportFloors.get(machineId) ?? 0;
    return Math.max(archivedSeq, reconnectedSeq) > since;
  }

  /**
   * The machines that hold the session archived: each one's newest report
   * says so, and it has not reconnected since.
   */
  machinesHoldingArchived(sessionId: string): ReadonlySet<string> {
    MultiSessionStateManager.validateSessionId(sessionId);
    const holders = new Set<string>();
    for (const [machineId, { seq, archived }] of this.archiveReports.get(
      sessionId
    ) ?? []) {
      if (archived && seq > (this.archiveReportFloors.get(machineId) ?? 0)) {
        holders.add(machineId);
      }
    }
    return holders;
  }

  /**
   * Whether the machine that runs the session holds it archived: the one its
   * manager is bound to, else `viewedMachineId`, the one the caller places it
   * on. A copy another machine still holds archived says nothing about that
   * one. With neither, any machine holding it archived counts. A tracked
   * child refused as not found is bound to `''`, which places it nowhere.
   */
  isSessionArchived(sessionId: string, viewedMachineId?: string): boolean {
    const holders = this.machinesHoldingArchived(sessionId);
    if (holders.size === 0) {
      return false;
    }
    const holder =
      this.sessions.get(sessionId)?.getMachineId() || viewedMachineId;
    return holder ? holders.has(holder) : true;
  }

  /**
   * `machineId`'s connection came back, so what it reported before no longer
   * says which sessions it holds archived.
   */
  noteMachineReconnected(machineId: string): void {
    const held = [...this.archiveReports.keys()].filter((sessionId) =>
      this.machinesHoldingArchived(sessionId).has(machineId)
    );
    this.archiveReportSeq += 1;
    this.archiveReportFloors.set(machineId, this.archiveReportSeq);
    for (const sessionId of held) {
      this.emitStateChange(sessionId, this.getSessionLoadState(sessionId));
    }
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

  /**
   * Record who views a shared session's queue, so entries other members
   * queued are never restored to this viewer's composer, paused, or resent.
   * `undefined` treats every entry as the viewer's own, as in a session that
   * is not shared.
   */
  setQueueViewer(
    sessionId: string,
    viewer: QueuedMessageViewer | undefined
  ): void {
    MultiSessionStateManager.validateSessionId(sessionId);
    if (viewer) {
      this.queueViewers.set(sessionId, viewer);
    } else {
      this.queueViewers.delete(sessionId);
    }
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
