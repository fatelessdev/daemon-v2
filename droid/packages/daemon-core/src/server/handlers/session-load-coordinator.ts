import { getRequestStore, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  DaemonRpcPhase,
  OtelTracing,
  type Link,
} from '@factory/logging/tracing';

import { SessionLoadNotDispatchedError } from './errors';

import type { DroidRegistry } from '../../droid/droid-registry';
import type { SessionLifetime } from '../../droid/types';
import type { IAuthedDaemonConnection } from '../types';
import type { ConnectionPrincipal, PendingInitializeOperation } from './types';
import type { DroidClient } from '@factory/droid-sdk';
import type {
  DaemonInitializeSessionResult,
  DaemonLoadSessionResult,
} from '@factory/droid-sdk-core/protocol/daemon';
import type { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';

interface SessionLoadCoordinatorDeps {
  /** Refuses a load or message for an archived session. */
  assertSessionNotArchived: (sessionId: string) => void;
  getDroidClient: DroidRegistry['getDroidClient'];
  addConnectionToSession: DroidRegistry['addConnectionToSession'];
  /** The origin hint last forwarded to the session's worker. */
  forwardedOrigin: (sessionId: string) => SessionOrigin | undefined;
  sessionLifetime: DroidRegistry['sessionLifetime'];
  withSessionLifetime: DroidRegistry['withSessionLifetime'];
}

interface SessionLoad<T> {
  /**
   * Loads the session in the lifetime that was current when the load was
   * claimed. Starts once the load is claimed.
   */
  run: (lifetime: SessionLifetime) => Promise<DaemonLoadSessionResult>;
  /**
   * Called with the claimed load in the tick it is claimed, so the caller's
   * wait on it is registered ahead of every other request's.
   */
  claimed: (operation: Promise<DaemonLoadSessionResult>) => Promise<T>;
  /**
   * The pending initialize this load runs on behalf of, which the load must
   * not wait for.
   */
  joiningInitialize?: PendingInitializeOperation;
  /** Called after each wait, before the load looks again. */
  afterWait?: () => void | Promise<void>;
  /**
   * The lifetime the initialize a retry joined was claimed in. The retry's
   * own load goes to the session's worker only while that lifetime is
   * current and the worker is connected; it never starts one.
   */
  within?: SessionLifetime;
}

interface SessionDelivery {
  /** Called after each wait, before the delivery looks again. */
  afterWait?: () => void | Promise<void>;
  /** The caller's origin hint, read once no load is pending. */
  originHint: () => SessionOrigin | undefined;
  /** The worker that just failed the caller, which is never handed back. */
  failedClient?: DroidClient;
  /** Loads the session for the caller, forwarding its origin hint. */
  load: (sessionOriginHint: SessionOrigin | undefined) => Promise<unknown>;
}

/**
 * Decides which request starts a session's worker when several want it at
 * once. Loads and initializes of one session run one at a time, and a request
 * that finds one in flight waits for it. What it does next depends on what it
 * asked for: a load loads the session again, a delivery reuses the worker
 * when it can, and an initialize joins the session a load opened.
 *
 * Every wait is a loop that looks again once it resumes, and acts in the tick
 * of its last look. An await between the two would let two requests each find
 * nothing pending and start a worker each.
 */
interface PendingLoadEntry {
  operation: Promise<DaemonLoadSessionResult>;
  link?: Link;
}

export class SessionLoadCoordinator {
  private readonly loads = new Map<string, PendingLoadEntry>();

  /**
   * The initiator's principal is stored alongside the promise because joining
   * attaches the caller as a session listener without the access checks a
   * fresh initialize performs, so only the principal that started the attempt
   * may join it.
   */
  private readonly initializes = new Map<string, PendingInitializeOperation>();

  private readonly deps: SessionLoadCoordinatorDeps;

  constructor(deps: SessionLoadCoordinatorDeps) {
    this.deps = deps;
  }

  /** The load of this session that has started and not yet settled. */
  pendingLoad(sessionId: string): Promise<DaemonLoadSessionResult> | undefined {
    return this.loads.get(sessionId)?.operation;
  }

  /**
   * The initialize of this session in flight, so a client that gives up on a
   * slow init and retries it with the same session id joins the attempt
   * already running instead of starting a second one.
   */
  pendingInitialize(sessionId: string): PendingInitializeOperation | undefined {
    return this.initializes.get(sessionId);
  }

  /**
   * Throws {@link SessionLoadNotDispatchedError} for a load `within` a
   * lifetime that is no longer the session's current one, or when no
   * connected worker serves the session. Every look of such a load tests
   * this before the archive: the daemon ends a lifetime in the tick it
   * archives the session, so this order alone decides which answer it gets.
   */
  assertDispatchable(
    sessionId: string,
    within: SessionLifetime | undefined
  ): void {
    if (
      within !== undefined &&
      (this.deps.sessionLifetime(sessionId) !== within ||
        this.deps.getDroidClient(sessionId)?.isConnected !== true)
    ) {
      throw new SessionLoadNotDispatchedError(sessionId);
    }
  }

  /**
   * Lists the caller on the session's connected worker without a load of
   * its own, once that worker is known to serve it. A session with no
   * connected worker lists nothing.
   */
  async attach(
    context: IAuthedDaemonConnection,
    sessionId: string
  ): Promise<void> {
    const running = this.deps.getDroidClient(sessionId);
    if (!running?.isConnected) return;
    running.assertServesIfKnown(getRequestStore()?.requestAttribution);
    await this.deps.addConnectionToSession(sessionId, context);
  }

  /**
   * Runs a load of the session once no other is in flight. A request that
   * arrives while another's is in flight waits for it, then loads the session
   * it left running, so the worker hears this request's own options as well.
   * An initialize registers its worker only once it has started, so a load
   * waits for one in flight too, unless it runs on that initialize's behalf.
   */
  async load<T>(
    sessionId: string,
    { run, claimed, joiningInitialize, afterWait, within }: SessionLoad<T>
  ): Promise<T> {
    for (;;) {
      this.assertDispatchable(sessionId, within);
      // A session archived while this load waited is refused like one
      // archived before it.
      this.deps.assertSessionNotArchived(sessionId);
      if (this.loads.has(sessionId)) {
        await this.settlePendingLoad(sessionId);
      } else {
        const pendingInitialize = this.initializes.get(sessionId);
        if (!pendingInitialize || pendingInitialize === joiningInitialize) {
          break;
        }
        logInfo('[Daemon] Load waiting for pending session initialization', {
          sessionId,
        });
        await OtelTracing.traceDaemonRpcPhase(
          DaemonRpcPhase.InitializeWait,
          () => pendingInitialize.operation,
          pendingInitialize.link
        ).catch(() => undefined);
      }
      await afterWait?.();
    }

    // Refused in the tick of that last look, before the claim: a caller the
    // running worker cannot serve has no load another request could wait
    // for, or count as one the session had.
    const running = this.deps.getDroidClient(sessionId);
    const caller = getRequestStore()?.requestAttribution;
    if (running?.isConnected) running.assertServesIfKnown(caller);

    // Claimed before teardown or startup can yield to another request, and
    // in the lifetime current now: the load's facts belong to it.
    const operation = this.deps.withSessionLifetime(sessionId, (lifetime) =>
      Promise.resolve().then(() => run(lifetime))
    );
    this.loads.set(sessionId, {
      operation,
      link: OtelTracing.getActiveSpanLink(),
    });
    const forget = (): void => {
      this.loads.delete(sessionId);
    };
    // Registered first, so the load is no longer pending by the time anything
    // that waited for it resumes.
    void operation.then(forget, forget);
    return await claimed(operation);
  }

  /**
   * A connected worker for a caller that has a message for the session rather
   * than a load of its own. Without a load in flight the connected worker
   * serves it as it is. A caller that waited for one is listed on the worker
   * that load left, provided the load forwarded the caller's origin, and
   * loads the session itself otherwise.
   */
  async clientForDelivery(
    context: IAuthedDaemonConnection,
    sessionId: string,
    { originHint, failedClient, load, afterWait }: SessionDelivery
  ): Promise<DroidClient> {
    let waitedForLoad = false;
    while (this.loads.has(sessionId)) {
      await this.settlePendingLoad(sessionId);
      waitedForLoad = true;
      await afterWait?.();
      // Refuse sessions archived while waiting, like a load of an archived
      // session.
      this.deps.assertSessionNotArchived(sessionId);
    }
    const sessionOriginHint = originHint();
    const current = this.deps.getDroidClient(sessionId);
    if (
      current?.isConnected &&
      current !== failedClient &&
      (!waitedForLoad ||
        sessionOriginHint === this.deps.forwardedOrigin(sessionId))
    ) {
      // Before the caller is listed on a worker it did not load itself.
      current.assertServesIfKnown(getRequestStore()?.requestAttribution);
      // The load this call waited for listed only its own connection.
      if (waitedForLoad) {
        await this.deps.addConnectionToSession(sessionId, context);
      }
      return current;
    }
    // A different-origin waiter must reach the worker's queued AskUser gate.
    await load(sessionOriginHint);
    const loaded = this.deps.getDroidClient(sessionId);
    if (!loaded) {
      throw new MetaError('Loaded session has no registered client', {
        sessionId,
      });
    }
    return loaded;
  }

  /**
   * Runs an initialize of a session the caller found none pending for in this
   * tick. It is claimed before anything yields, so a load arriving from here
   * on waits for this attempt instead of starting a second worker for the id.
   * `run` is told whether a load in flight opened the session meanwhile,
   * gets the claim to hand to a load it runs on its own behalf, and runs in
   * the lifetime current when it starts, after any load it waited out.
   */
  async initialize(
    sessionId: string,
    initiator: ConnectionPrincipal,
    preloadToolIds: ReadonlySet<string>,
    run: (
      claim: PendingInitializeOperation,
      opened: boolean,
      lifetime: SessionLifetime
    ) => Promise<DaemonInitializeSessionResult>
  ): Promise<DaemonInitializeSessionResult> {
    // Held for as long as the attempt is pending, so a retry that joins it
    // can tell whether the lifetime it was claimed in is still current.
    return this.deps.withSessionLifetime(sessionId, async (lifetime) => {
      const claim: PendingInitializeOperation = {
        initiator,
        preloadToolIds,
        lifetime,
        operation: this.afterPendingLoad(sessionId).then((opened) =>
          this.deps.withSessionLifetime(sessionId, (current) =>
            run(claim, opened, current)
          )
        ),
        link: OtelTracing.getActiveSpanLink(),
      };
      this.initializes.set(sessionId, claim);
      try {
        return await claim.operation;
      } finally {
        this.initializes.delete(sessionId);
      }
    });
  }

  private async settlePendingLoad(sessionId: string): Promise<void> {
    const pending = this.loads.get(sessionId);
    if (!pending) return;
    logInfo('[Daemon] Waiting for pending load operation', { sessionId });
    try {
      await OtelTracing.traceDaemonRpcPhase(
        DaemonRpcPhase.LoadWait,
        () => pending.operation,
        pending.link
      );
    } catch (error) {
      logWarn(
        '[Daemon] Pending load operation failed, proceeding with new attempt',
        {
          sessionId,
          cause: error,
        }
      );
    }
  }

  /**
   * Waits out a load of `sessionId` that started before an initialize, so the
   * two never run a worker each, and tells whether the session is open
   * afterwards. A load that opened it leaves nothing to initialize: starting
   * another worker would replace the one the load just returned. A failed
   * load is that load's to report; a worker still connected after it, such
   * as one the load tried to reuse, is live all the same.
   */
  private async afterPendingLoad(sessionId: string): Promise<boolean> {
    let pending = this.loads.get(sessionId)?.operation;
    if (!pending) return false;
    logInfo('[Daemon] Initialize waiting for pending load operation', {
      sessionId,
    });
    while (pending) {
      await pending.catch(() => undefined);
      pending = this.loads.get(sessionId)?.operation;
    }
    return this.deps.getDroidClient(sessionId)?.isConnected === true;
  }
}
