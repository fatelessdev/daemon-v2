import {
  DAEMON_SESSION_LIMIT_MESSAGE,
  DAEMON_SESSION_LIMIT_REASON,
  DaemonSessionLimitRefusalSchema,
} from '@factory/common/session';
import {
  DroidClient,
  DroidClientEvent,
  isDroidConnectionEnded,
  PeerProtocolTooOldError,
} from '@factory/droid-sdk';
import {
  DaemonBroadcastMessage,
  DaemonCronEvent,
  DaemonDroidEvent,
  DaemonSessionEvent,
  DaemonSessionNotification,
  DaemonSessionNotificationSchema,
  DaemonSessionPresenceEvent,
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
  type DaemonSessionPresenceNotification,
  type DaemonSessionPresenceNotificationParams,
  type DaemonWorktreeBranchChangedNotification,
  type DaemonWorktreeBranchChangedNotificationParams,
  type DaemonWorktreeRemovedNotification,
  type DaemonWorktreeRemovedNotificationParams,
  type SessionInactivityNotification,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DROID_IN_PROGRESS_STATES,
  DROID_RUNNING_STATES,
  FACTORY_PROTOCOL_VERSION,
  InterruptReason,
  LEGACY_FACTORY_API_VERSION,
  JSONRPC_VERSION,
  SessionNotificationType,
  DroidIdleActivity,
  DroidWorkingState,
  type ClientCapabilities,
  type DecompSessionType,
  type WorkingStateActivity,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  getRequestStore,
  logException,
  logInfo,
  logWarn,
  Metrics,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { OtelTracing, type Link } from '@factory/logging/tracing';
import {
  normalizeWorktreePath,
  resolveCheckoutRoot,
  resolveCheckoutRootAsync,
} from '@factory/runtime/git';
import { withTimeout } from '@factory/utils/function';
import { hasTaskSubagentSessionTag } from '@factory/utils/session';
import { DEFAULT_E2B_KILL_TIMEOUT_MS } from '@factory/utils/workspaces';

import {
  canConnectionAnswerPrompts,
  getSharedSessionScope,
  isSessionVisibleToConnection,
  isSharedSessionViewer,
} from '../server/auth/shared-session';
import { SESSION_ADMISSION_WAIT_MS } from '../server/constants/constants';
import { SessionClosingError } from '../server/handlers/errors';
import { deleteSessionIfEmptyDraft } from '../server/handlers/session-index-cache';
import { MonotonicClock } from '../utils/monotonic-clock';
import { ActiveListenerLifecycleEventType, SessionStartKind } from './enums';
import {
  forSharedSessionMember,
  shouldForwardToFilteredListener,
} from './notification-forwarding';
import { SessionHostLock } from './SessionHostLock';
import {
  DaemonSessionState,
  DroidRegistryOptions,
  OriginPullOutcome,
  QueuedLaunchOperation,
  RegisterClientParams,
  SessionCleanup,
  SessionCleanupRetentionQuery,
  SessionLifetime,
  SessionReclaimQuery,
  SessionRestrictions,
} from './types';

import type {
  BroadcastRecipientFilter,
  IAuthedDaemonConnection,
} from '../server/types';
import type { SessionHostAdmission } from './session-host-admission/SessionHostAdmission';
import type { SessionWorktreeMetadata } from '@factory/common/session/settings';
import type { WorktreeSessionInfo } from '@factory/runtime/git';
import type { z } from 'zod';

type SessionWithState = {
  sessionId: string;
  workingState: DroidWorkingState;
  activity?: WorkingStateActivity;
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
      /** The worker whose registration connected the listener. */
      registering?: DroidClient;
      /**
       * The listener was connected by its page of the session, which lists
       * the prompts the session itself waits on.
       */
      paged?: true;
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

const DROID_IN_PROGRESS_STATE_SET: ReadonlySet<DroidWorkingState> = new Set(
  DROID_IN_PROGRESS_STATES
);

/** Default timeout for local + computer droid sessions. */
const DEFAULT_DROID_SESSION_TIMEOUT_MS = 30 * 60 * 1000;

/**
 * How long an archived session's worker is left silent before it is asked to
 * unload: time to finish what follows its last frame. Also how soon the daemon
 * looks again while it has work with the worker, the shortest wait before a
 * worker that declined is asked again, and a watch-only worker's settle time.
 */
const ARCHIVED_UNLOAD_SETTLE_MS = 1_000;

/**
 * An `askInMs` that never comes due: only the end of the session's window
 * is armed, and that timer does not ask the worker to unload.
 */
const WINDOW_END_ONLY = Infinity;

/**
 * Slots of the daemon session limit that Task subagents leave free, so a
 * Task fan-out cannot stop a session from being opened or resumed.
 */
const SESSIONS_RESERVED_FROM_TASK_SUBAGENTS = 2;

/**
 * Slots the reserve never claims: room for one session and one subagent. A
 * limit too small to hold both and the reserve gives up reserve, not Task.
 */
const SESSIONS_OPEN_TO_TASK_SUBAGENTS = 2;

/** Live sessions below which a Task subagent is admitted under `maxSessions`. */
function taskSubagentSessionLimit(maxSessions: number): number {
  return Math.max(
    maxSessions - SESSIONS_RESERVED_FROM_TASK_SUBAGENTS,
    Math.min(maxSessions, SESSIONS_OPEN_TO_TASK_SUBAGENTS)
  );
}

/**
 * The refusal `DroidRegistry.admitSessionStart` throws when this daemon is at
 * its session limit, or undefined for any other error.
 */
export function readSessionLimitRefusal(
  error: unknown
): z.infer<typeof DaemonSessionLimitRefusalSchema> | undefined {
  if (!(error instanceof MetaError)) return undefined;
  const refusal = DaemonSessionLimitRefusalSchema.safeParse(error.metadata);
  return refusal.success ? refusal.data : undefined;
}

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
  /**
   * Delete the session's files once its worker has closed, if they are still
   * an empty draft. The check runs inside the tracked close, so a load or a
   * registration of the session waits for it.
   */
  deleteEmptyDraft?: boolean;
};

type SessionArm = NonNullable<DaemonSessionState['timeout']>;

/** A worker that left the registry, until its close has settled. */
interface ClosingDroidClient {
  client: DroidClient;
  /** Settles once the session has left the registry. Never rejects. */
  closed: Promise<void>;
}

interface TurnSubmission {
  sessionId: string;
  outcome: Promise<DaemonAddUserMessageResult>;
  pending: boolean;
  client?: DroidClient;
  link?: Link;
}

/** One close of a session, from `beginSessionClose` until `end`. */
interface SessionClose {
  end(): void;
}

interface HeldSessionLifetime extends SessionLifetime {
  /** Operations running in this lifetime. */
  holders: number;
}

function holdsFact(lifetime: SessionLifetime): boolean {
  return (
    lifetime.autoRejectPermissionRequests ||
    lifetime.disableBuiltinSkills ||
    lifetime.runtimeSettings !== undefined
  );
}

/**
 * DroidRegistry maintains a mapping from session IDs to DroidClient instances.
 * This allows the daemon to track active droid sessions and route requests
 * to the appropriate client while supporting multiple attached listeners.
 */
export class DroidRegistry {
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

  /** Admission to the sessions this core hosts, where its process holds them. */
  readonly hostAdmission: SessionHostAdmission | undefined;

  /**
   * What a worker is told with the request that gives it a session, as
   * `heldBySender`: this core holds the session, and names the process it
   * started as the worker in that hold, so the worker takes none of its
   * own. Undefined where this core holds no sessions.
   */
  get heldBySender(): true | undefined {
    return this.hostAdmission && true;
  }

  /**
   * This core's door to a session: runs `run` as one entry of its
   * process's admission, which holds the session before `run` starts and
   * until it settles. Where this core holds no sessions it only runs `run`.
   */
  hostingSession<Result>(
    sessionId: string,
    run: () => Promise<Result>
  ): Promise<Result> {
    return this.hostAdmission
      ? this.hostAdmission.entering(sessionId, run)
      : run();
  }

  private readonly sessionHostLock: SessionHostLock | undefined;

  /**
   * The session each registered client keeps held for this process, from
   * its registration until its close settles.
   */
  private readonly hostReferences = new Map<DroidClient, string>();

  private readonly sessionTimeoutMsOverride: number | undefined;

  private readonly readMaxSessions: () => Promise<number>;

  private readonly broadcastToAuthenticatedConnections?: (
    message: DaemonBroadcastMessage,
    isRecipient?: BroadcastRecipientFilter
  ) => void;

  private readonly shouldRetainSessionForCleanup?: SessionCleanupRetentionQuery;

  private readonly canReclaimSession?: SessionReclaimQuery;

  /**
   * Whether a stored loop the scheduler would run names `sessionId`. The
   * droid capability sets it once it has built the cron registry, which is
   * built from this registry and so cannot be a constructor option; until
   * then no session holds one.
   */
  hasRunnableLoop: (sessionId: string) => boolean = () => false;

  constructor(
    machineId: string,
    machineType: MachineType | undefined,
    options: DroidRegistryOptions
  ) {
    this.machineId = machineId;
    this.machineType = machineType ?? MachineType.Local;
    this.readMaxSessions = options.readMaxSessions;
    this.hostAdmission = options.hostAdmission;
    this.sessionHostLock = options.sessionHostLockDir
      ? new SessionHostLock(options.sessionHostLockDir)
      : undefined;
    this.sessionTimeoutMsOverride = options.sessionTimeoutMsOverride;
    this.broadcastToAuthenticatedConnections =
      options.broadcastToAuthenticatedConnections;
    this.shouldRetainSessionForCleanup = options.shouldRetainSessionForCleanup;
    this.canReclaimSession = options.canReclaimSession;
  }

  /** Whether this core runs on a Computer, as its daemon or inside an SSH TUI. */
  isComputerHosted(): boolean {
    return this.sessionHostLock !== undefined;
  }

  isSessionHostedElsewhere(sessionId: string): boolean {
    if (this.hostAdmission) {
      try {
        return this.hostAdmission.holderElsewhere(sessionId) !== null;
      } catch (error) {
        // As on a Computer: a hold that cannot be read is another host's
        // until it can, and the caller goes on to its other sessions.
        logWarn(
          '[Daemon] Could not tell whether a session is hosted elsewhere',
          {
            sessionId,
            cause: error,
          }
        );
        return true;
      }
    }
    if (
      this.sessionHostLock &&
      this.droidClients.has(sessionId) &&
      !this.sessionHostLock.hasOwnership(sessionId)
    ) {
      return true;
    }
    return this.sessionHostLock?.isHostedElsewhere(sessionId) ?? false;
  }

  async acquireSessionHostLock(sessionId: string): Promise<void> {
    await this.sessionHostLock?.acquire(sessionId);
  }

  async releaseUnusedSessionHostLock(sessionId: string): Promise<void> {
    if (
      !this.droidClients.has(sessionId) &&
      !this.closingDroidClients.has(sessionId)
    ) {
      await this.sessionHostLock?.release(sessionId);
    }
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

  /**
   * The connections observing each worker's session (`OBSERVE_SESSION`), read
   * only through `droidClients`: a worker that no longer hosts its session
   * reaches none of its observers, even if ending them was missed.
   */
  private readonly observers = new WeakMap<
    DroidClient,
    Set<IAuthedDaemonConnection>
  >();

  // SessionStart can spawn resources before initialize/load returns a session
  // to register. Each start's end, from admitSessionStart, is the one owner
  // of a client that never registers, for its starter and for shutdown alike.
  // A client stays listed until its start ends and, if it never registered,
  // until its close settles, so a shutdown that begins while a starter's end
  // is closing it still waits for that close.
  private readonly startingClients = new Map<
    DroidClient,
    {
      end: () => Promise<void>;
      registered: boolean;
      /** The session the start named, and whether a start created its state. */
      sessionId: string | undefined;
      createdState: boolean;
      /**
       * What the start's own worker emitted before it registered, while the
       * start still holds it. A start that named no session holds nothing.
       */
      held: Array<() => void> | undefined;
    }
  >();

  /**
   * The session pool: every admitted client. It is only counted. It never
   * decides which close runs or when a caller of close resumes, and nothing
   * keyed by a session id reads it.
   */
  private readonly sessionSlots = new Set<DroidClient>();

  private shuttingDown = false;

  private shutdownPromise: Promise<void> | undefined;

  /**
   * Effects that name a session and no worker, one list per session a load
   * is starting. No start owns them, which is why they are not kept with a
   * start: the first worker to register for the session runs the list, and
   * the load's end drops it.
   */
  private readonly heldBySession = new Map<string, Array<() => void>>();

  /**
   * The one way a session start enters the daemon's session pool: admit it
   * against the limit read for this start. An admitted client holds a slot
   * while it starts, runs, and closes: the slot is given back when the first
   * close the registry makes on the client settles, whether that close
   * succeeded or failed. The shutdown drain's transport close of a worker
   * that is already closing is the one close not watched: the close
   * that worker's unregister makes frees its slot before the drain resolves.
   * Nothing awaits between the count and the claim, so concurrent starts
   * cannot overshoot the limit. A Task subagent is admitted only below the
   * reserve the limit keeps for every other start. A start one slot short
   * first waits, at most SESSION_ADMISSION_WAIT_MS, for a watch-only worker's
   * slot; after each wait `revalidate` rejects if its starter's checks fail.
   *
   * A load or a create names the session it starts, because its worker runs
   * before registerClient: what it emits waits in {@link afterRegistration}.
   * A load also names the session's saved tags and calling session, seeded
   * here, because the prompts its worker raises are queued under them, and
   * what names the session by id waits in {@link afterSessionRegistration}.
   * A create says it is `created`: nothing was saved for its session, and
   * nothing that names the session waits for it. A scheduled automation run
   * and a layer-manifest generation name none: notifications before the
   * worker's answer are not subscribed, and notifications after the
   * forwarder attaches are not held.
   *
   * Returns the start's end: its starter calls it however the start
   * finishes, and shutdown calls it for every start still running. It drops
   * what the start held, the list a load made for its session, and the state
   * a start created unless a client hosts the session or another start still
   * names it, before it closes a client that never registered, so nothing
   * held outlives a failed start while its worker exits. That close gives
   * the slot back. Every later call returns that same close.
   */
  async admitSessionStart(
    client: DroidClient,
    kind: SessionStartKind,
    session?: { sessionId: string; created?: true } & Pick<
      DaemonSessionState,
      'tags' | 'callingSessionId' | 'callingToolUseId'
    >,
    revalidate?: () => Promise<void>
  ): Promise<() => Promise<void>> {
    const isTaskSubagent = kind === SessionStartKind.TaskSubagent;
    let asked: Map<DroidClient, number | undefined> | undefined;
    let deadline: number | undefined;
    for (;;) {
      const maxSessions = await this.readMaxSessions();
      this.assertNotShuttingDown();
      const admissibleSessions = isTaskSubagent
        ? taskSubagentSessionLimit(maxSessions)
        : maxSessions;
      const liveSessions = this.sessionSlots.size;
      const admitted = liveSessions < admissibleSessions;
      // One slot short, the start may wait for a watch-only worker's slot. It
      // returns to the limit after each wait: every step decides on a fresh one.
      if (liveSessions === admissibleSessions) {
        asked ??= new Map();
        deadline ??= Date.now() + SESSION_ADMISSION_WAIT_MS;
        const wait = this.reclaimSlot(asked, deadline);
        if (wait) {
          await wait;
          if (revalidate) await revalidate();
          continue;
        }
      }
      Metrics.recordHistogram(
        Metric.DAEMON_SESSION_ADMISSION_LIVE_COUNT,
        liveSessions,
        { outcome: admitted ? 'admitted' : 'rejected', kind }
      );
      if (!admitted) {
        throw new MetaError(
          isTaskSubagent
            ? `${DAEMON_SESSION_LIMIT_MESSAGE} for Task subagents (maximum: ${admissibleSessions} of ${maxSessions} sessions). Wait for a running task or session to finish, or close an idle session.`
            : `${DAEMON_SESSION_LIMIT_MESSAGE} (maximum: ${maxSessions}). Wait for a running session or task to finish, or close an idle session.`,
          { reason: DAEMON_SESSION_LIMIT_REASON, limit: maxSessions }
        );
      }
      break;
    }
    this.sessionSlots.add(client);
    const createdState =
      session !== undefined &&
      (!this.sessionStates.has(session.sessionId) ||
        this.startsNaming(session.sessionId).some(
          (start) => start.createdState
        ));
    if (session) {
      const { sessionId, created, ...saved } = session;
      if (createdState) {
        // Only what this start names: a create leaves what a load seeded.
        Object.assign(this.getOrCreateSessionState(sessionId), saved);
      }
      if (!created) {
        this.heldBySession.set(sessionId, []);
        if (isTaskSubagent) {
          this.getOrCreateSessionState(sessionId).watchOnly = new WeakRef(
            client
          );
        }
      }
    }
    const held: Array<() => void> | undefined = session ? [] : undefined;
    const start = {
      registered: false,
      sessionId: session?.sessionId,
      createdState,
      held,
    };
    let ended: Promise<void> | undefined;
    const end = (): Promise<void> => {
      if (ended) {
        return ended;
      }
      const neverRegistered = !start.registered;
      if (start.registered) {
        this.startingClients.delete(client);
      }
      if (session) {
        start.held = undefined;
        if (!session.created) {
          this.heldBySession.delete(session.sessionId);
        }
        if (
          createdState &&
          !this.droidClients.has(session.sessionId) &&
          !this.closingDroidClients.has(session.sessionId) &&
          this.startsNaming(session.sessionId).length === 0
        ) {
          this.sessionStates.delete(session.sessionId);
        }
      }
      ended = neverRegistered
        ? this.closeStartingClient(client)
        : Promise.resolve();
      return ended;
    };
    this.startingClients.set(client, Object.assign(start, { end }));
    return end;
  }

  /**
   * What a start one slot short waits for next, until `deadline`: the host's
   * word on a watch-only worker not yet in `asked`, then, if the host confirms
   * its Task finished and nothing has touched its session since, that
   * worker's own answer to an unload and its close. `asked` holds the
   * session's `inactivitySince` between the two. Nothing once nobody is left
   * to ask.
   */
  private reclaimSlot(
    asked: Map<DroidClient, number | undefined>,
    deadline: number
  ): Promise<unknown> | undefined {
    if (!this.canReclaimSession) return undefined;
    for (const [sessionId, client] of this.droidClients) {
      const since = this.sessionStates.get(sessionId)?.inactivitySince;
      const cleared = asked.get(client) === since;
      if (!cleared && asked.has(client)) continue;
      if (!this.isIdleWatchOnly(sessionId, client)) continue;
      if (deadline <= Date.now()) return undefined;
      asked.set(client, undefined);
      const wait: Promise<unknown> = cleared
        ? this.handleSessionInactivityExpiry({
            sessionId,
            armedClient: client,
            windowEnded: false,
          }).then(() => this.waitForDroidClientClose(sessionId))
        : this.canReclaimSession({
            sessionId,
            activeSessionIds: this.getAllSessionIds(),
          }).then(
            (confirmed) => confirmed === true && asked.set(client, since)
          );
      return withTimeout(wait, deadline - Date.now()).catch((cause: unknown) =>
        logWarn('[Daemon] Start stopped waiting for a slot', {
          sessionId,
          cause,
        })
      );
    }
    return undefined;
  }

  private readonly loadsBeingAnswered = new Set<{ sessionId: string }>();

  /**
   * Counts a load as use of its session's worker, from the start of its
   * handler, which a load request reaches once its access check has passed,
   * until the returned function is called once its reply is built. Each load
   * holds its own entry, and only {@link isIdleWatchOnly} reads them.
   */
  beginLoadAnswer(sessionId: string): () => void {
    const load = { sessionId };
    this.loadsBeingAnswered.add(load);
    return () => {
      this.loadsBeingAnswered.delete(load);
    };
  }

  /**
   * Positive evidence that nothing uses a watch-only worker: it reported no
   * background work, has been silent for the settle time, the daemon has
   * nothing in flight with it, no load of its session is being answered, and
   * no runnable loop waits to prompt its session. A session kept past
   * inactivity keeps it.
   */
  private isIdleWatchOnly(sessionId: string, client: DroidClient): boolean {
    const state = this.sessionStates.get(sessionId);
    return (
      state?.watchOnly?.deref() === client &&
      client.supportsUnload &&
      state.disableInactivityTimeout !== true &&
      state.workingState === DroidWorkingState.Idle &&
      state.backgroundWorkCount === 0 &&
      (state.inactivitySince ?? Infinity) + ARCHIVED_UNLOAD_SETTLE_MS <=
        Date.now() &&
      !this.hasDaemonWorkFor(sessionId, client) &&
      ![...this.loadsBeingAnswered].some(
        (load) => load.sessionId === sessionId
      ) &&
      !this.hasRunnableLoop(sessionId)
    );
  }

  private async closeStartingClient(client: DroidClient): Promise<void> {
    try {
      // Initialization can still be blocked on SessionStart. Closing the
      // transport cancels it; an interrupt RPC would wait behind it.
      await client.close();
    } catch (error) {
      logException(error, '[Daemon] Failed to close starting droid client');
    } finally {
      this.startingClients.delete(client);
      this.sessionSlots.delete(client);
    }
  }

  /**
   * The starts naming `sessionId` that have yet to register; none of them
   * while another worker hosts the session.
   */
  private startsNaming(sessionId: string) {
    const host = this.droidClients.get(sessionId);
    return Array.from(this.startingClients)
      .filter(
        ([client, start]) =>
          start.held !== undefined &&
          start.sessionId === sessionId &&
          (!host || host === client)
      )
      .map(([, start]) => start);
  }

  /**
   * Runs `effect` now, or, while `worker` is starting a session it named,
   * once it registers, after every effect it held before. A start that fails
   * leaves no worker whose exit clients could hear, so anything they saw of
   * its worker would never end; it drops what it held instead.
   */
  afterRegistration(worker: DroidClient | undefined, effect: () => void): void {
    const held = worker && this.startingClients.get(worker)?.held;
    if (held) {
      held.push(effect);
    } else {
      effect();
    }
  }

  /**
   * Runs `effect`, which names a session and no worker, now, or, while a
   * load of the session is starting, once a worker registers for the
   * session, after what that worker held itself. The load's end drops it.
   */
  afterSessionRegistration(sessionId: string, effect: () => void): void {
    const held = this.heldBySession.get(sessionId);
    if (held) {
      held.push(effect);
    } else {
      effect();
    }
  }

  private assertNotShuttingDown(): void {
    if (this.shuttingDown) {
      throw new MetaError('Droid registry is shutting down');
    }
  }

  /** Only a client that holds a slot in the session pool may register. */
  private assertAdmitted(client: DroidClient, sessionId: string): void {
    if (!this.sessionSlots.has(client)) {
      throw new MetaError('Droid client was not admitted to the session pool', {
        sessionId,
      });
    }
  }

  /**
   * Gives the client's slot back when this close settles, whether it
   * succeeded or failed, and with it the hold a registered client kept on
   * its session. Returns the promise it was given, so the caller awaits the
   * close itself and resumes exactly when it would without the pool.
   */
  private freeSlotWhenClosed(
    client: DroidClient,
    closed: Promise<void>
  ): Promise<void> {
    const free = () => {
      this.sessionSlots.delete(client);
      const heldSessionId = this.hostReferences.get(client);
      if (heldSessionId !== undefined) {
        this.hostReferences.delete(client);
        this.hostAdmission?.release(heldSessionId);
      }
    };
    void closed.then(free, free);
    return closed;
  }

  /**
   * Maps session ID to consolidated session state (working state, listeners, timeouts, cleanup, etc.)
   */
  private sessionStates: Map<string, DaemonSessionState> = new Map();

  /**
   * Each session's current lifetime. Kept apart from `sessionStates`, which
   * ends with each worker: a lifetime's facts hold for the worker the daemon
   * starts after one exits or unloads. Being here is what makes a lifetime
   * current. At rest only a lifetime that holds a fact is here; one in use
   * by an operation stays until the last of them leaves.
   */
  private readonly sessionLifetimes = new Map<string, HeldSessionLifetime>();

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

  /** Every session close in flight. */
  private readonly sessionCloses = new Set<{ sessionId: string }>();

  /**
   * Every connection that has passed a session's listener checks, until it
   * disconnects, with what it last declared for the session: undefined for
   * one that was attached without a declaration of its own. Unlike
   * `sessionListeners`, it outlives the session's worker, so presence, the
   * session updates agent connections hear, and what a session's clients
   * declared all last while a session sits idle long enough for its worker to
   * be reaped.
   */
  private readonly presenceListeners = new Map<
    string,
    Map<IAuthedDaemonConnection, ClientCapabilities | undefined>
  >();

  private readonly closingDroidClients = new Map<string, ClosingDroidClient>();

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
      clientCapabilities,
    } = params;

    await this.waitForDroidClientClose(sessionId);
    this.assertNotShuttingDown();
    this.assertAdmitted(droidClient, sessionId);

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
      await this.acquireSessionHostLock(sessionId);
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
            await this.freeSlotWhenClosed(
              existingDroidClient,
              existingDroidClient.close()
            );
          } catch (error) {
            logException(
              error,
              '[Daemon] Failed to close existing droid client'
            );
          }
        })();
      }

      // Set this authenticated connection as the active listener for this session
      if (connection) {
        this.verifyUserAndSetActiveListener(sessionId, connection, {
          registering: droidClient,
          clientCapabilities,
        });
      }
      this.assertNotShuttingDown();

      // The entry that started this client holds the session; the client
      // keeps it held until its own close settles.
      if (this.hostAdmission && !this.hostReferences.has(droidClient)) {
        this.hostAdmission.retain(sessionId);
        this.hostReferences.set(droidClient, sessionId);
      }
      this.droidClients.set(sessionId, droidClient);
      if (existingDroidClient) {
        this.endObservations(sessionId, existingDroidClient);
      }
      const start = this.startingClients.get(droidClient);
      if (start) {
        start.registered = true;
      }
      if (existingDroidClient) {
        this.forgetTurnSubmissionsOwnedBy(existingDroidClient);
      }
      // The report belongs to the worker that holds the session, so it
      // changes hands before the next await: a listing there would read the
      // replaced worker's wait as this one's, and this worker's own report
      // would be ended as the replaced worker's.
      this.endWorkerReport(sessionId);

      // Set up activity monitoring: extend timeout on any session notification.
      // Install this, the cleanup closure, and the session state alongside
      // publishing `droidClient` before `finally` yields on
      // `releaseUnusedSessionHostLock`, so a teardown during that yield runs
      // this worker's cleanup instead of its predecessor's (or none).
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
      // Every registration is a worker started under exactly this overlay, or
      // none, so no earlier worker's file or authority outlives it here.
      state.runtimeSettingsPath = runtimeSettingsPath;
      state.runtimeSettingsSource = runtimeSettingsSource;
      state.runtimeSettingsSha256 = runtimeSettingsSha256;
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
    } finally {
      if (exclusiveRegistration) {
        this.exclusiveClientRegistrations.delete(sessionId);
      }
      await this.releaseUnusedSessionHostLock(sessionId);
    }

    // Held effects route by the listener and tags registered above: the
    // worker's own first, then those that name the session.
    const releasing = this.startingClients.get(droidClient);
    const held = [
      ...(releasing?.held ?? []),
      ...(this.heldBySession.get(sessionId) ?? []),
    ];
    if (releasing) {
      releasing.held = undefined;
    }
    this.heldBySession.delete(sessionId);
    for (const effect of held) {
      effect();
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
   * that can answer its prompts also become the preferred interactive
   * listener. `clientCapabilities` is what the request being served declared
   * for the session, if it declared.
   * @returns true when the session has a worker, whether or not the connection was added as a listener
   */
  async addConnectionToSession(
    sessionId: string,
    connection: IAuthedDaemonConnection,
    clientCapabilities?: ClientCapabilities
  ): Promise<boolean> {
    if (!this.droidClients.has(sessionId)) {
      return false;
    }

    // Cancel any pending timeout for this session (activity detected)
    this.cancelSessionTimeout(sessionId);

    // Set this authenticated connection as the active listener
    this.verifyUserAndSetActiveListener(sessionId, connection, {
      clientCapabilities,
    });

    // Restart the inactivity timeout with regular timeout (activity detected)
    await this.safeExtendSessionTimeout(sessionId);

    return true;
  }

  /**
   * Adds an authenticated connection to a session's listener set. Accepts
   * interactive connections and non-interactive child-IPC forwarders
   * (sourceSessionId set); only interactive connections become the preferred
   * activeListener for backwards-compatible request replay. A shared-session
   * viewer's connection listens without becoming it, and without the
   * `Connected` event that sends a listener the session's pending prompts.
   * `registering` is the worker whose registration connects the listener,
   * when one does, and `paged` says the listener's page of the session
   * connects it. `clientCapabilities` is what the connection declares for the
   * session; a connection attached without one keeps what it declared before.
   * A connection that closed or logged out is left out: its cleanup may
   * already have run, and nothing would remove it after that.
   *
   * Synchronous, so a connection can be admitted in the step that hands it
   * the session's state: it then hears every notification after that state
   * and none before it.
   */
  verifyUserAndSetActiveListener(
    sessionId: string,
    connection: IAuthedDaemonConnection,
    {
      registering,
      paged,
      clientCapabilities,
    }: {
      registering?: DroidClient;
      paged?: true;
      clientCapabilities?: ClientCapabilities;
    } = {}
  ): void {
    if (
      (!connection.interactive && connection.sourceSessionId === undefined) ||
      !connection.isOpen()
    ) {
      return;
    }

    // Get or create session state
    const state = this.getOrCreateSessionState(sessionId);
    const sessionListeners = state.sessionListeners ?? new Set();
    state.sessionListeners = sessionListeners;
    const hadConnection = sessionListeners.has(connection);
    sessionListeners.add(connection);
    const presenceListeners =
      this.presenceListeners.get(sessionId) ?? new Map();
    presenceListeners.set(
      connection,
      clientCapabilities ?? presenceListeners.get(connection)
    );
    this.presenceListeners.set(sessionId, presenceListeners);

    const answersPrompts = canConnectionAnswerPrompts(connection);
    if (answersPrompts) {
      state.activeListener = connection;
    }
    if (!hadConnection && answersPrompts) {
      this.emitActiveListenerLifecycleEvent({
        type: ActiveListenerLifecycleEventType.Connected,
        sessionId,
        listener: connection,
        registering,
        paged,
      });
    }
  }

  /**
   * Adds `connection` to the observers of the worker hosting `sessionId` now.
   * It then gets a marked copy of the session's ordinary notifications until
   * that worker stops hosting the session, which ends with one marked
   * `session_unsubscribed`. Returns false, adding nothing, when the
   * connection has closed or no connected worker hosts the session: one
   * whose process exited and that the daemon has not removed yet is no host.
   */
  observeSession(
    sessionId: string,
    connection: IAuthedDaemonConnection
  ): boolean {
    const client = this.droidClients.get(sessionId);
    if (!client?.isConnected || !connection.isOpen()) {
      return false;
    }
    const observers = this.observers.get(client) ?? new Set();
    observers.add(connection);
    this.observers.set(client, observers);
    return true;
  }

  /**
   * The observers of the worker hosting `sessionId` that are not among
   * `listeners`: those get a session's frames unmarked, as listeners.
   */
  private getObserversNotListening(
    sessionId: string,
    listeners: readonly IAuthedDaemonConnection[]
  ): IAuthedDaemonConnection[] {
    const client = this.droidClients.get(sessionId);
    const observers = client && this.observers.get(client);
    return observers
      ? [...observers].filter((connection) => !listeners.includes(connection))
      : [];
  }

  private static markObserved(
    message: DaemonSessionNotification
  ): DaemonSessionNotification {
    return { ...message, params: { ...message.params, observed: true } };
  }

  /** Removes `connection` from the observers of the worker hosting `sessionId`. */
  unobserveSession(
    sessionId: string,
    connection: IAuthedDaemonConnection
  ): void {
    const client = this.droidClients.get(sessionId);
    if (client) {
      this.observers.get(client)?.delete(connection);
    }
  }

  /** Every way a worker stops hosting its session outside shutdown runs this once. */
  private endObservations(sessionId: string, client: DroidClient): void {
    const observers = this.observers.get(client);
    if (!observers) return;
    this.observers.delete(client);
    const notice: DaemonSessionNotification = {
      type: 'notification',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DaemonDroidEvent.SESSION_NOTIFICATION,
      params: {
        sessionId,
        observed: true,
        notification: {
          type: DaemonSpecificNotificationType.SESSION_UNSUBSCRIBED,
          message: 'The worker hosting the session ended',
        },
      },
    };
    for (const connection of observers) {
      try {
        connection.sendMessage(notice);
      } catch (error) {
        logException(error, '[Daemon] Failed to end an observation', {
          sessionId,
        });
      }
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
   * The pid of the process hosting the session's worker, routable or still
   * closing: the process that holds the session's working directory.
   */
  getSessionHostPid(sessionId: string): number | undefined {
    return (
      this.droidClients.get(sessionId) ??
      this.closingDroidClients.get(sessionId)?.client
    )?.hostPid;
  }

  /**
   * Retrieves the session state for a given session ID.
   * @returns DaemonSessionState if found, undefined otherwise
   */
  getSessionState(sessionId: string): DaemonSessionState | undefined {
    return this.sessionStates.get(sessionId);
  }

  /** The session's current lifetime, if one is open. Opens none. */
  sessionLifetime(sessionId: string): SessionLifetime | undefined {
    return this.sessionLifetimes.get(sessionId);
  }

  /**
   * Runs `work` in the session's current lifetime, opening one if none is
   * open. The lifetime is taken in the caller's tick, before `work` is
   * called, and held until `work` settles: the last holder to leave drops
   * one that holds no fact and is still current, before the returned
   * promise settles.
   */
  async withSessionLifetime<T>(
    sessionId: string,
    work: (lifetime: SessionLifetime) => Promise<T>
  ): Promise<T> {
    let lifetime = this.sessionLifetimes.get(sessionId);
    if (!lifetime) {
      lifetime = {
        autoRejectPermissionRequests: false,
        disableBuiltinSkills: false,
        holders: 0,
      };
      this.sessionLifetimes.set(sessionId, lifetime);
    }
    lifetime.holders += 1;
    try {
      return await work(lifetime);
    } finally {
      lifetime.holders -= 1;
      if (
        lifetime.holders === 0 &&
        !holdsFact(lifetime) &&
        this.sessionLifetimes.get(sessionId) === lifetime
      ) {
        this.sessionLifetimes.delete(sessionId);
      }
    }
  }

  /**
   * Ends the session's lifetime: a close, an archive or a deletion. What
   * still holds it records where nothing reads, and the next operation
   * opens the next lifetime.
   */
  endSessionLifetime(sessionId: string): void {
    this.sessionLifetimes.delete(sessionId);
  }

  /**
   * The lifetime's restrictions with those a request asks for: what the
   * worker that request starts or loads is sent. No request turns one off,
   * so each stays on once set. Records nothing.
   */
  restrictionsWith(
    lifetime: SessionLifetime | undefined,
    requested: Partial<SessionRestrictions>
  ): SessionRestrictions {
    return {
      autoRejectPermissionRequests:
        lifetime?.autoRejectPermissionRequests === true ||
        requested.autoRejectPermissionRequests === true,
      disableBuiltinSkills:
        lifetime?.disableBuiltinSkills === true ||
        requested.disableBuiltinSkills === true,
    };
  }

  /**
   * Records the restrictions of a request the session's worker accepted,
   * and the runtime settings overlay it named or started that worker under,
   * into the lifetime the request began in, whether or not that lifetime is
   * still current. Called only then: a request the worker refused sets
   * nothing, and its failure erases nothing an earlier request set.
   */
  recordInSessionLifetime(
    lifetime: SessionLifetime,
    accepted: Partial<SessionRestrictions>,
    runtimeSettings?: Partial<NonNullable<SessionLifetime['runtimeSettings']>>
  ): void {
    Object.assign(lifetime, this.restrictionsWith(lifetime, accepted));
    if (runtimeSettings?.path !== undefined) {
      lifetime.runtimeSettings = {
        ...runtimeSettings,
        path: runtimeSettings.path,
      };
    }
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
   * Newest-first cap on settled turn submissions across all sessions.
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
   *
   * A submission learns which worker serves it only as it runs, so a joiner
   * is checked against that worker once the submission settles, and one
   * handed the first caller's refusal, which says nothing of it, submits the
   * turn itself.
   */
  claimTurnSubmission(
    sessionId: string,
    requestId: string | number,
    start: () => Promise<DaemonAddUserMessageResult>
  ): {
    firstClaim: boolean;
    outcome: Promise<DaemonAddUserMessageResult>;
    link?: Link;
  } {
    if (this.isSessionClosing(sessionId)) {
      throw new SessionClosingError(sessionId);
    }
    const key = `${sessionId}:${requestId}`;
    const existing = this.turnSubmissions.get(key);
    if (
      existing &&
      (existing.pending ||
        (existing.client !== undefined &&
          existing.client === this.droidClients.get(sessionId) &&
          existing.client.isConnected !== false))
    ) {
      const joiner = getRequestStore()?.requestAttribution;
      return {
        firstClaim: false,
        outcome: existing.outcome.then(
          (result) => {
            existing.client?.assertServesIfKnown(joiner);
            return result;
          },
          (error: unknown) => {
            if (!(error instanceof PeerProtocolTooOldError)) throw error;
            return this.claimTurnSubmission(sessionId, requestId, start)
              .outcome;
          }
        ),
        link: existing.link,
      };
    }

    const outcome = start();
    const submission: TurnSubmission = {
      sessionId,
      outcome,
      pending: true,
      link: OtelTracing.getActiveSpanLink(),
    };
    this.turnSubmissions.set(key, submission);
    outcome.then(
      () => {
        // Submission may respawn the worker. Only that worker's acknowledgement
        // can dedupe a later retry; a replacement has lost its executable queue.
        submission.client = this.droidClients.get(sessionId);
        submission.pending = false;
        const state = this.sessionStates.get(sessionId);
        if (state && state.watchOnly?.deref() === submission.client) {
          state.watchOnly = undefined;
        }
        // Trimmed here and not at the claim: a pending submission is never
        // dropped, because its retry would then be submitted a second time.
        const settled = [...this.turnSubmissions].filter(
          ([, remembered]) => !remembered.pending
        );
        for (const [oldest] of settled.slice(
          0,
          -DroidRegistry.MAX_RETAINED_TURN_SUBMISSIONS
        )) {
          this.turnSubmissions.delete(oldest);
        }
      },
      () => {
        if (this.turnSubmissions.get(key) === submission) {
          this.turnSubmissions.delete(key);
        }
      }
    );
    return { firstClaim: true, outcome };
  }

  /**
   * Begins a session's close as far as turns are concerned: from this call
   * until `end`, `claimTurnSubmission` refuses the session, so a close
   * cannot find a turn started behind it, whether the turn arrives at the
   * client it is closing or at one that registers while it runs. The close
   * owns the mark: it ends with the close, success or failure, and overlapping
   * closes of one session each hold their own.
   */
  beginSessionClose(sessionId: string): SessionClose {
    const close = { sessionId };
    this.sessionCloses.add(close);
    return {
      end: () => {
        this.sessionCloses.delete(close);
      },
    };
  }

  /**
   * Whether a close of the session is in flight. A worker retiring alone is
   * not one: the load that replaces it waits for that close, so a turn
   * submitted meanwhile joins the replacement.
   */
  isSessionClosing(sessionId: string): boolean {
    for (const close of this.sessionCloses) {
      if (close.sessionId === sessionId) return true;
    }
    return false;
  }

  /**
   * Whether the daemon is in the middle of something for the session that
   * its worker cannot see yet: a request written and not answered, a close,
   * the start that created the worker, or a turn not yet handed over.
   */
  private hasDaemonWorkFor(sessionId: string, client: DroidClient): boolean {
    return (
      client.hasPendingRequests ||
      this.isSessionClosing(sessionId) ||
      this.startingClients.has(client) ||
      [...this.turnSubmissions.values()].some(
        (turn) => turn.pending && turn.sessionId === sessionId
      )
    );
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
    const client = this.droidClients.get(sessionId);
    if (!client) {
      const closing = this.closingDroidClients.get(sessionId);
      await closing?.closed;
      return closing !== undefined;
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
    if (this.droidClients.get(sessionId) === client) {
      this.droidClients.delete(sessionId);
      this.endObservations(sessionId, client);
    }
    this.forgetTurnSubmissionsOwnedBy(client);
    // The close ends with the draft check, which deletes the session's
    // files: it keeps the session held past the client's own reference,
    // which goes as the client's close settles.
    const retirementHold = this.hostReferences.has(client)
      ? this.hostAdmission
      : undefined;
    retirementHold?.retain(sessionId);
    const entry: ClosingDroidClient = {
      client,
      closed: this.closeDroidClient(client, options).then(async () => {
        // The closed worker reports nothing more, so its report ends here and
        // not behind the draft check, which reads a file. A replacement that
        // registered during the close reports for itself.
        if (
          this.closingDroidClients.get(sessionId) === entry &&
          !this.droidClients.has(sessionId)
        ) {
          this.endWorkerReport(sessionId);
        }
        // A replacement that registered during the close owns the files.
        if (
          options?.deleteEmptyDraft === true &&
          !this.droidClients.has(sessionId)
        ) {
          await deleteSessionIfEmptyDraft(sessionId, () =>
            this.endSessionLifetime(sessionId)
          );
        }
        // A shutdown that began while this close ran has dropped the entry,
        // and may have let the session register again.
        if (this.closingDroidClients.get(sessionId) !== entry) {
          return;
        }
        this.closingDroidClients.delete(sessionId);
        // A replacement that registered during the close has made the
        // session's state its own.
        if (!this.droidClients.has(sessionId)) {
          this.sessionStates.delete(sessionId);
        }
        await this.releaseUnusedSessionHostLock(sessionId);
      }),
    };
    if (retirementHold) {
      const release = () => retirementHold.release(sessionId);
      void entry.closed.then(release, release);
    }
    this.closingDroidClients.set(sessionId, entry);

    this.emitActiveListenerLifecycleEvent({
      type: ActiveListenerLifecycleEventType.SessionClosed,
      sessionId,
    });

    await entry.closed;
    return true;
  }

  /**
   * Waits for an already-started close of this session before a same-id
   * reload registers its replacement. This preserves the one-process-per-
   * session invariant without making inactivity recovery race process exit.
   */
  async waitForDroidClientClose(sessionId: string): Promise<void> {
    await this.closingDroidClients.get(sessionId)?.closed;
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
        clearTimeout(state.timeout.timer);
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

    const hostedSessionIds = new Set([
      ...this.droidClients.keys(),
      ...this.closingDroidClients.keys(),
    ]);
    const trackedEntries = Array.from(this.closingDroidClients);
    const trackedClients = new Set(
      trackedEntries.map(([, { client }]) => client)
    );
    // IPC shutdown has already cut a child-process worker off from its owner,
    // so it reads no interrupt and the transport's bounded close ends it; an
    // in-process worker still answers.
    const skipsInterrupt = (sessionId: string, client: DroidClient) =>
      client.runsInChildProcess ||
      (sessionsWithPendingElicitations?.has(sessionId) ?? false);
    const closePromises = [
      ...Array.from(this.startingClients.values(), (start) => start.end()),
      ...Array.from(this.droidClients.entries())
        .filter(([, client]) => !trackedClients.has(client))
        .map(async ([sessionId, client]) => {
          try {
            await this.interruptAndCloseDroidClient(
              client,
              { skipGracefulInterrupt: skipsInterrupt(sessionId, client) },
              InterruptReason.Shutdown
            );
          } catch (error) {
            logException(
              error,
              '[Daemon] Failed to close droid client during shutdown'
            );
          }
        }),
      ...trackedEntries.map(async ([sessionId, entry]) => {
        if (skipsInterrupt(sessionId, entry.client)) {
          // The transport close also rejects an interrupt the close already
          // in flight waits on.
          await entry.client
            .close({ closeTransportFirst: true })
            .catch((error: unknown) =>
              logException(
                error,
                '[Daemon] Failed to close tracked droid client during shutdown'
              )
            );
        }
        await entry.closed;
      }),
    ];
    await Promise.all(closePromises);
    this.droidClients.clear();
    this.closingDroidClients.clear();
    await Promise.all(
      Array.from(hostedSessionIds, (sessionId) =>
        this.releaseUnusedSessionHostLock(sessionId)
      )
    );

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

  /**
   * @param reason the exit drain's alone to name; every other close is a
   *   user's stop, which the worker reads from an absent reason
   */
  private async interruptAndCloseDroidClient(
    client: DroidClient,
    options?: UnregisterDroidClientOptions,
    reason?: InterruptReason
  ): Promise<void> {
    if (!options?.skipGracefulInterrupt) {
      try {
        await client.interruptSession({ reason });
      } catch (error) {
        if (!isDroidConnectionEnded(error)) {
          logException(
            error,
            '[Daemon] Failed to interrupt droid client before close'
          );
        }
      }
    }
    await this.freeSlotWhenClosed(
      client,
      client.close({
        closeTransportFirst: options?.skipGracefulInterrupt,
      })
    );
  }

  /**
   * A new worker's background work is unknown until it reports it, and a
   * retired one reports nothing more. A wait left open is announced over,
   * because a client that only hears broadcasts keeps the last one.
   */
  private endWorkerReport(sessionId: string): void {
    const state = this.sessionStates.get(sessionId);
    if (!state) return;
    const waiting = state.activity === DroidIdleActivity.AwaitingBackgroundWork;
    state.activity = undefined;
    state.backgroundWorkCount = undefined;
    if (!waiting) return;
    const notification: DaemonSessionNotification = {
      type: 'notification',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DaemonDroidEvent.SESSION_NOTIFICATION,
      params: {
        sessionId,
        notification: {
          type: SessionNotificationType.DROID_WORKING_STATE_CHANGED,
          newState: DroidWorkingState.Idle,
        },
      },
    };
    this.broadcastForSession(sessionId, notification);
  }

  /**
   * Closes a worker that left the registry. A close that fails ends the
   * worker's process instead, so every close ends with the worker gone: no
   * session stays closing, and what the process held, its checkout among
   * it, is let go.
   */
  private async closeDroidClient(
    client: DroidClient,
    options?: UnregisterDroidClientOptions
  ): Promise<void> {
    try {
      await this.interruptAndCloseDroidClient(client, options);
    } catch (error) {
      logException(
        error,
        '[Daemon] Failed to close droid client, ending its process'
      );
      client.killHostProcess();
    }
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

  setSessionTags(sessionId: string, tags: DaemonSessionState['tags']): void {
    const state = this.sessionStates.get(sessionId);
    if (state) {
      state.tags = tags;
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
    const wasArchived = state.archivedAt !== undefined;
    if (archivedAt === null) {
      delete state.archivedAt;
    } else {
      state.archivedAt = archivedAt;
    }
    // A session just archived has its worker asked to unload at once; one
    // just restored is left to its window.
    if (wasArchived !== (archivedAt !== null)) {
      this.extendSessionTimeout(sessionId, 0);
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

  /** Sessions this daemon holds in memory, sessions still closing included. */
  getLiveSessionIds(): string[] {
    return Array.from(
      new Set([...this.droidClients.keys(), ...this.closingDroidClients.keys()])
    );
  }

  /**
   * Working directories of {@link getLiveSessionIds} as held in memory. Unlike
   * {@link getAllSessionsWithStates}, it never touches the filesystem, so an
   * unavailable mount cannot block the caller.
   */
  getLiveSessionCwds(): string[] {
    return this.getLiveSessionIds().flatMap((sessionId) => {
      const cwd = this.sessionStates.get(sessionId)?.cwd;
      return cwd ? [cwd] : [];
    });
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
      activity: state?.activity,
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
   * Gets the active listener connection for a specific session: the
   * preferred one while it still sees the session and can answer its
   * prompts, else the latest listener that does. A member demoted to viewer
   * while it was preferred stops being returned, and one promoted from
   * viewer is found among the listeners.
   * @returns The active listener connection, or undefined if no listener is set
   */
  getActiveListenerForSession(
    sessionId: string
  ): IAuthedDaemonConnection | undefined {
    const state = this.sessionStates.get(sessionId);
    const activeListener = state?.activeListener;
    if (
      activeListener &&
      canConnectionAnswerPrompts(activeListener) &&
      isSessionVisibleToConnection(activeListener.user, sessionId, state?.tags)
    ) {
      return activeListener;
    }
    return this.getListenersForSession(sessionId)
      .filter(canConnectionAnswerPrompts)
      .at(-1);
  }

  /**
   * A session's goal is its own: an agent's connection reaches only the
   * goal of the session it runs, and any other connection only that of a
   * session it is attached to.
   */
  reachesSessionGoal(
    connection: IAuthedDaemonConnection,
    sessionId: string
  ): boolean {
    return connection.sourceSessionId === undefined
      ? connection.isTrustedSameProcessConnection === true ||
          this.getListenersForSession(sessionId).includes(connection)
      : connection.sourceSessionId === sessionId;
  }

  /**
   * The connections that may exchange presence for a session: every one that
   * has listened to it and is still connected, whether or not its worker is
   * still running.
   */
  getPresenceListenersForSession(sessionId: string): IAuthedDaemonConnection[] {
    const tags = this.sessionStates.get(sessionId)?.tags;
    return Array.from(
      this.presenceListeners.get(sessionId)?.keys() ?? []
    ).filter((listener) =>
      isSessionVisibleToConnection(listener.user, sessionId, tags)
    );
  }

  /**
   * What the session's connected clients declared, all of them: a capability
   * holds when every connection that declared for the session declared it.
   * `declaring` is counted with what its request declares, whether or not
   * it is attached yet. Undefined when no connected connection has declared,
   * which is when the daemon has only its file to go by.
   *
   * Every attached connection counts except a shared-session viewer, which
   * cannot answer prompts (read on every call because a re-verify can demote
   * a member in place). Side-chat tag scope is not checked here: the registry
   * holds tags only while a worker is registered, so a scope check would
   * forget a member the moment its side chat's worker is reaped.
   */
  getSessionClientCapabilities(
    sessionId: string,
    declaring?: {
      connection: IAuthedDaemonConnection;
      clientCapabilities: ClientCapabilities;
    }
  ): ClientCapabilities | undefined {
    const declared = [...(this.presenceListeners.get(sessionId) ?? [])].flatMap(
      ([listener, clientCapabilities]) => {
        if (
          listener === declaring?.connection ||
          clientCapabilities === undefined
        ) {
          return [];
        }
        const scope = getSharedSessionScope(listener.user);
        if (scope && isSharedSessionViewer(scope)) {
          return [];
        }
        return [clientCapabilities];
      }
    );
    if (declaring) declared.push(declaring.clientCapabilities);
    if (declared.length === 0) return undefined;
    return declared.every(
      ({ nonBlockingAskUser }) => nonBlockingAskUser === true
    )
      ? { nonBlockingAskUser: true }
      : {};
  }

  /**
   * The connections that hear about a session. Scope is checked on every
   * read rather than when a listener joins: a shared-session member stays
   * attached to a side chat it opened, and once that side chat is promoted
   * to a regular session the member must stop hearing about it.
   */
  getListenersForSession(sessionId: string): IAuthedDaemonConnection[] {
    const state = this.sessionStates.get(sessionId);
    if (!state) {
      return [];
    }

    return Array.from(state.sessionListeners ?? []).filter((listener) =>
      isSessionVisibleToConnection(listener.user, sessionId, state.tags)
    );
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
   * - Working-state and title notifications fan out daemon-wide, to every
   *   connection getDaemonWideSessionUpdateRecipients admits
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
      const { newState, activity, backgroundWork } =
        parseResult.data.params.notification;

      const state = this.getOrCreateSessionState(sessionId);
      state.workingState = newState;
      state.activity = activity;
      if (state.watchOnly && newState !== DroidWorkingState.Idle) {
        state.watchOnly = undefined;
      }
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
      message.method === DaemonDroidEvent.SESSION_NOTIFICATION &&
      DroidRegistry.shouldBroadcastDaemonWide(
        parseResult.data.params.notification.type
      );

    // Check if this is a critical request (permission requests, etc.)
    const isCriticalRequest = message.type === 'request';

    if (!listenerOverride && shouldBroadcastDaemonWide) {
      const isRecipient = this.getDaemonWideSessionUpdateRecipients(sessionId);
      const observers = this.getObserversNotListening(
        sessionId,
        this.getListenersForSession(sessionId)
      );
      if (observers.length === 0) {
        this.broadcastToAllDaemonConnections(message, isRecipient);
        return;
      }
      this.broadcastToAllDaemonConnections(
        message,
        (connection) =>
          !observers.includes(connection) && isRecipient(connection)
      );
      this.broadcastToAllDaemonConnections(
        DroidRegistry.markObserved(message),
        (connection) =>
          observers.includes(connection) && isRecipient(connection)
      );
      return;
    }

    const tags = this.sessionStates.get(sessionId)?.tags;
    const listeners = listenerOverride
      ? [listenerOverride].filter((listener) =>
          isSessionVisibleToConnection(listener.user, sessionId, tags)
        )
      : this.getListenersForSession(sessionId);

    if (isCriticalRequest) {
      // A request waits for an answer, so it goes only to connections that
      // may give one.
      const interactiveListeners = listeners.filter(canConnectionAnswerPrompts);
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
    // A viewer's message differs from a writing member's, so each is shaped
    // once. A member's role is read per send: a re-verify changes it in place.
    const memberMessages = new Map<
      boolean,
      DaemonBroadcastMessage | undefined
    >();
    const messageFor = (
      listener: IAuthedDaemonConnection
    ): DaemonBroadcastMessage | undefined => {
      const scope = getSharedSessionScope(listener.user);
      if (!scope) return message;
      const isViewer = isSharedSessionViewer(scope);
      if (!memberMessages.has(isViewer)) {
        memberMessages.set(
          isViewer,
          forSharedSessionMember(message, { isViewer })
        );
      }
      return memberMessages.get(isViewer);
    };

    for (const listener of listeners) {
      if (!listener.interactive && !forwardToFilteredListener) {
        continue;
      }
      const listenerMessage = messageFor(listener);
      if (!listenerMessage) continue;
      try {
        listener.sendMessage(listenerMessage);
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

    if (
      listenerOverride ||
      message.method !== DaemonDroidEvent.SESSION_NOTIFICATION
    ) {
      return;
    }
    let observed: DaemonSessionNotification | undefined;
    for (const connection of this.getObserversNotListening(
      sessionId,
      listeners
    )) {
      try {
        connection.sendMessage(
          (observed ??= DroidRegistry.markObserved(message))
        );
      } catch (error) {
        logException(
          error,
          '[Daemon] Failed to send notification to observer',
          {
            sessionId,
          }
        );
      }
    }
  }

  /**
   * Who hears a session's working-state and title updates. Every user-facing
   * connection does, since session lists show all sessions. A connection the
   * daemon opened for an agent (sourceSessionId set) shows no session list,
   * so it hears only the sessions it runs, listens to, or spawned, plus the
   * Task children of sessions it listens to: a parent announces those to its
   * listeners (CHILD_SESSION_AVAILABLE), which track them from then on.
   * Listening is read from presenceListeners rather than sessionListeners, so
   * it lasts until the connection disconnects: a reap drops the session's
   * sessionListeners, and a resume by another connection does not add the
   * agent back.
   * Other children, such as Missions agents, stay out: agents that message
   * their lead listen to it, so admitting the lead's listeners would send
   * every agent's updates to every other agent.
   */
  private getDaemonWideSessionUpdateRecipients(
    sessionId: string
  ): BroadcastRecipientFilter {
    const state = this.sessionStates.get(sessionId);
    const listeners = this.presenceListeners.get(sessionId);
    const announcedTo =
      state?.callingSessionId !== undefined &&
      hasTaskSubagentSessionTag(state.tags)
        ? this.presenceListeners.get(state.callingSessionId)
        : undefined;
    return (connection) =>
      connection.sourceSessionId === undefined ||
      connection.sourceSessionId === sessionId ||
      state?.callingSessionId === connection.sourceSessionId ||
      listeners?.has(connection) === true ||
      announcedTo?.has(connection) === true;
  }

  /**
   * Delegates a message to the connection layer for delivery to every
   * authenticated daemon connection `isRecipient` admits (all when omitted).
   */
  private broadcastToAllDaemonConnections(
    message: DaemonBroadcastMessage,
    isRecipient?: BroadcastRecipientFilter
  ): void {
    if (!this.broadcastToAuthenticatedConnections) {
      logInfo(
        '[Daemon] Authenticated connection broadcaster not set - skipping broadcast to all connections'
      );
      return;
    }

    this.broadcastToAuthenticatedConnections(message, isRecipient);
  }

  /**
   * Fans out a cron or session-goal state-change to every authenticated daemon
   * connection `isRecipient` admits (all when omitted).
   * Target of the `CronRegistry.onChange` and session-goal change callbacks.
   */
  broadcastCronStateChanged(
    params: DaemonCronStateChangedNotificationParams,
    isRecipient?: BroadcastRecipientFilter
  ): void {
    const message: DaemonCronStateChangedNotification = {
      type: 'notification',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DaemonCronEvent.STATE_CHANGED,
      params,
    };

    this.broadcastToAllDaemonConnections(message, isRecipient);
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
   * Tells a session's other interactive listeners that someone is typing in or
   * viewing it. Never echoed to `sender`, and never sent daemon-wide: only
   * clients showing the session have anyone to show it to.
   */
  broadcastSessionPresence(
    params: Required<DaemonSessionPresenceNotificationParams>,
    sender: IAuthedDaemonConnection
  ): void {
    const message: DaemonSessionPresenceNotification = {
      type: 'notification',
      jsonrpc: JSONRPC_VERSION,
      factoryApiVersion: LEGACY_FACTORY_API_VERSION,
      factoryProtocolVersion: FACTORY_PROTOCOL_VERSION,
      method: DaemonSessionPresenceEvent.PRESENCE,
      params,
    };
    for (const listener of this.getPresenceListenersForSession(
      params.sessionId
    )) {
      if (listener === sender || !listener.interactive) continue;
      try {
        listener.sendMessage(message);
      } catch (error) {
        logException(error, '[Daemon] Failed to send session presence', {
          sessionId: params.sessionId,
        });
      }
    }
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

    for (const [sessionId, listeners] of this.presenceListeners) {
      listeners.delete(connection);
      if (listeners.size === 0) this.presenceListeners.delete(sessionId);
    }
    for (const client of this.droidClients.values()) {
      this.observers.get(client)?.delete(connection);
    }

    for (const [sessionId, state] of this.sessionStates.entries()) {
      const sessionListeners = state.sessionListeners;
      if (!sessionListeners?.has(connection)) {
        continue;
      }

      sessionListeners.delete(connection);
      if (state.activeListener === connection) {
        const remainingInteractive = Array.from(sessionListeners).filter(
          canConnectionAnswerPrompts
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

  /**
   * Arms the session's inactivity timer in the caller's step. It is due at
   * the end of the session's window, which runs from its last activity or
   * retention, or, for an archived session whose window ends later than
   * that, in `askInMs`, when its worker is asked to unload. A worker that
   * predates the request is never asked: its session is left to its window.
   */
  private extendSessionTimeout(
    sessionId: string,
    askInMs = ARCHIVED_UNLOAD_SETTLE_MS
  ): SessionArm | undefined {
    this.cancelSessionTimeout(sessionId);

    // Session might have been removed. Nothing is armed during a shutdown
    // either: it has cancelled every timer and clears none armed later.
    const armedClient = this.droidClients.get(sessionId);
    if (this.shuttingDown || !armedClient) {
      return undefined;
    }

    const state = this.getOrCreateSessionState(sessionId);
    const now = Date.now();
    const windowMs = state.disableInactivityTimeout
      ? Infinity
      : (state.inactivityTimeoutMs ?? this.getDroidSessionTimeoutMs());
    const reapInMs = Math.max(
      0,
      (state.inactivitySince ?? now) + windowMs - now
    );
    const windowEnded =
      state.archivedAt === undefined ||
      !armedClient.supportsUnload ||
      reapInMs <= askInMs;
    const dueInMs = windowEnded ? reapInMs : askInMs;

    const armed: SessionArm = {};
    state.timeout = armed;
    if (dueInMs !== Infinity) {
      armed.timer = setTimeout(() => {
        void this.handleSessionInactivityExpiry({
          sessionId,
          armedClient,
          armed,
          windowEnded,
        });
      }, dueInMs);
    }
    return armed;
  }

  /**
   * Whether the session's worker agrees to unload. Only its successful
   * result is an agreement: a worker that declines, answers any error or
   * cannot be reached stays as it was.
   */
  private async unloadDroidClient(
    sessionId: string,
    client: DroidClient
  ): Promise<boolean> {
    try {
      return (await client.unloadSession()).error === undefined;
    } catch (error) {
      logWarn('[Daemon] Worker gave no answer to unload', {
        sessionId,
        cause: error,
      });
      return false;
    }
  }

  /**
   * Resolve one armed inactivity timer. The host may still own work on a
   * session that looks idle from the daemon's side (a silent descendant Task,
   * or a completion it has not yet handed to the parent), so it is asked
   * before the session is either told about the cleanup or torn down.
   *
   * The answer is re-asked at every expiry and only ever buys another bounded
   * window, so retention can never latch the timeout off.
   *
   * For an archived session whose worker knows the request, the timer can be
   * due before its window ends (`windowEnded` false), to ask the worker to
   * unload. The worker is not asked while the daemon or the host still has
   * something for the session, and the window's end stays armed while it is
   * asked. A start one slot short, having asked the host, asks the same way.
   */
  private async handleSessionInactivityExpiry(params: {
    sessionId: string;
    armedClient: DroidClient;
    armed?: SessionArm;
    windowEnded: boolean;
  }): Promise<void> {
    const { sessionId, armedClient, windowEnded } = params;
    let { armed } = params;
    const state = this.getOrCreateSessionState(sessionId);
    // The session's window even when its inactivity timer is off: the host is
    // asked about a retained session again after one, and a worker that
    // declined is asked again within one.
    const windowMs =
      state.inactivityTimeoutMs ?? this.getDroidSessionTimeoutMs();
    const silentMs = () => Date.now() - (state.inactivitySince ?? Date.now());
    const isRegistered = () =>
      !this.shuttingDown && this.droidClients.get(sessionId) === armedClient;

    if (!windowEnded) {
      if (this.hasDaemonWorkFor(sessionId, armedClient)) {
        this.extendSessionTimeout(sessionId);
        return;
      }
      armed = this.extendSessionTimeout(sessionId, WINDOW_END_ONLY) ?? armed;
    }

    if (params.armed && this.shouldRetainSessionForCleanup) {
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
      if (!isRegistered() || state.timeout !== armed) {
        return;
      }

      if (retain) {
        logInfo(
          '[Daemon] Retaining inactive droid session for host-owned work',
          {
            sessionId,
          }
        );
        state.inactivitySince = Date.now();
        this.extendSessionTimeout(sessionId, windowMs);
        return;
      }
    }

    if (!windowEnded) {
      if (this.hasDaemonWorkFor(sessionId, armedClient)) {
        this.extendSessionTimeout(sessionId);
        return;
      }
      const asked = this.unloadDroidClient(sessionId, armedClient);
      state.unloadAsk = asked;
      const agreed = await asked;
      state.unloadAsk = undefined;
      if (!agreed) {
        // Asked again once it has been silent as long again, within a window.
        if (isRegistered() && state.timeout === armed) {
          this.extendSessionTimeout(
            sessionId,
            Math.max(ARCHIVED_UNLOAD_SETTLE_MS, Math.min(silentMs(), windowMs))
          );
        }
        return;
      }
      // A worker that agreed has closed its session, whatever was armed since;
      // one that left the registry meanwhile is closed by whoever took it out.
      if (!isRegistered()) {
        return;
      }
    }

    logInfo('[Daemon] Cleaning up inactive droid session', { sessionId });

    // Send inactivity notification to all connected clients
    const timeoutSeconds = (windowEnded ? windowMs : silentMs()) / 1000;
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
        deleteEmptyDraft: true,
      });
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
    if (this.hasSessionIn(DROID_RUNNING_STATES)) {
      this.activityClock.update();
    }

    return this.activityClock.now();
  }

  /**
   * Whether any session has work in progress, a turn waiting on a prompt
   * included: what a daemon restart would end.
   */
  hasSessionInProgress(): boolean {
    return this.hasSessionIn(DROID_IN_PROGRESS_STATE_SET);
  }

  /**
   * Returns true if any registered session is in one of `workingStates`, or
   * is Idle awaiting background work.
   *
   * Scanning every session (not just one) makes this mission-aware: a busy
   * worker session keeps the sandbox alive even when the orchestrator parent
   * has gone Idle after a background delegation. For foreground delegation the
   * parent itself stays in ExecutingTool while it awaits the worker.
   *
   * An Idle session that awaits background work counts: the process it awaits
   * runs on this machine, and the worker stops reporting the wait once its
   * keep-alive budget passes. A plain Idle means nothing is in flight. The
   * activity clock leaves out WaitingForToolConfirmation, which is gated on a
   * human decision and must not pin a sandbox open indefinitely.
   */
  private hasSessionIn(workingStates: ReadonlySet<DroidWorkingState>): boolean {
    for (const state of this.sessionStates.values()) {
      if (
        workingStates.has(state.workingState) ||
        state.activity === DroidIdleActivity.AwaitingBackgroundWork
      ) {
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
    this.getOrCreateSessionState(sessionId).inactivitySince = Date.now();

    this.extendSessionTimeout(sessionId);
  }

  /**
   * Cancels scheduled cleanup for a session (e.g., when client reconnects)
   */
  cancelSessionTimeout(sessionId: string): void {
    const state = this.sessionStates.get(sessionId);
    if (state?.timeout) {
      clearTimeout(state.timeout.timer);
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
