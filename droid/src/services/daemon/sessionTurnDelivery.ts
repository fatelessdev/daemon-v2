import { AsyncResource } from 'node:async_hooks';

import { OperationCanceledError } from '@factory/daemon-sdk';
import {
  QueuePlacement,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { logInfo, runWithAttribution } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { assertNever } from '@factory/utils/errors';

import type {
  LocalSessionTurnHost,
  SessionTurnDeliveryClient,
  SessionTurnMessage,
} from '@/services/daemon/types';
import { getSessionService } from '@/services/SessionService';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';

const DEFAULT_PROCESSING_TIMEOUT_MS = 30 * 60 * 1000;
const DURABLE_COMPLETION_POLL_INTERVAL_MS = 250;

const localSessionTurnHosts = new Map<string, LocalSessionTurnHost>();

/** How one producer's delivery attempt ended. */
enum SessionTurnAttempt {
  /** The turn is durable, cancelled, or delivered: nothing is left to do. */
  Handled = 'handled',
  /**
   * The producer's `admit` said no. Before dispatch the turn was not sent;
   * after it the turn stays with its host and this producer stopped waiting.
   */
  Withdrawn = 'withdrawn',
  /**
   * Not handed over: the exit is committed and the host it would go to ends
   * with this process. The producer's record keeps it for the session's next
   * host.
   */
  LeftAtExit = 'left-at-exit',
}

type ActiveDelivery = {
  promise: Promise<SessionTurnAttempt>;
  cancel(): Promise<boolean>;
  /** The receiving host queued the turn. */
  admitted: boolean;
};

const activeDeliveries = new Map<string, ActiveDelivery>();
const cancelledDeliveryKeys = new Set<string>();
const CANCELLED_DELIVERY_KEY_LIMIT = 256;

type SessionTurnDeliveryParams = {
  client: SessionTurnDeliveryClient;
  sessionId: string;
  /**
   * Set by a producer that keeps the turn on durable record until it has an
   * outcome, so the session's next host delivers a turn this process did not.
   * Any other ends with its producer and is never left at exit.
   */
  survivesProcess?: boolean;
} & SessionTurnMessage;

type SessionTurnAdmissionParams = {
  /**
   * Runs after the durable lookup and again at the transport's last seam
   * before dispatch, so a producer whose reason to deliver can lapse while
   * the turn is on its way (a user stop, a newer turn, a turn end that is
   * final, a lost ownership, a changed ending) withdraws by returning false
   * instead of enqueueing. A refused turn is not admitted. While a daemon
   * turn is awaited, a refusal also ends the wait before the next lookup.
   */
  admit?: () => boolean;
  /**
   * Called once the receiving host has queued the turn, before it runs.
   * Lets a producer whose own turn is still open (and so blocks the queued
   * turn's outcome) consume the turn inside that open turn instead of
   * waiting for an outcome that cannot come first.
   */
  onAdmitted?: () => void;
  /**
   * Called as the turn is sent to a daemon, before the daemon answers. A
   * host in this process never calls it.
   */
  onDispatched?: () => void;
};

function deliveryKey(sessionId: string, messageId: string): string {
  return `${sessionId}\0${messageId}`;
}

function sessionTurnMessage(params: SessionTurnMessage): SessionTurnMessage {
  return {
    requestAttribution: params.requestAttribution,
    messageId: params.messageId,
    text: params.text,
    ...(params.content?.length ? { content: params.content } : {}),
    ...(params.images?.length ? { images: params.images } : {}),
    role: params.role,
    visibility: params.visibility,
    ...(params.lateToolCatalogWake
      ? { lateToolCatalogWake: params.lateToolCatalogWake }
      : {}),
  };
}

/**
 * Whether the exit leaves a turn to the session's next host. `endsWithProcess`
 * says the turn survives this process and the host it would be handed to does
 * not: a host this process registered, or a daemon in it. Once the exit is
 * committed, a turn handed to either would start here only for the exit to
 * cut it off, so every hand-over asks this. It asks after the producer's
 * `admit`: a turn the producer no longer owes is withdrawn, whatever the exit
 * decides.
 */
function leftAtExit(endsWithProcess: boolean): boolean {
  return endsWithProcess && getShutdownCoordinator().exitSignal.aborted;
}

function logLeftAtExit(
  turn: Pick<SessionTurnDeliveryParams, 'sessionId' | 'messageId'>
): void {
  logInfo('[Daemon] Session turn left to its next host at exit', {
    sessionId: turn.sessionId,
    messageId: turn.messageId,
  });
}

/**
 * Resolves `Withdrawn` when the producer withdrew admission. The transport asks
 * the admission again immediately before it puts the frame on the wire (it may
 * connect, load the session, and prepare images first) and reports a refusal
 * there as a cancellation, so the answer it last got decides.
 *
 * The same admission answers for the exit ({@link leftAtExit}): the transport
 * asks it for the message and for the session load it starts ahead of the
 * message, so neither is sent. A load another caller started, or one the SDK
 * starts on its own for a request, is not this turn's to refuse: the turn
 * waits on it and only its own message is refused.
 */
async function enqueueRemoteSessionTurn(
  params: SessionTurnDeliveryParams &
    Pick<SessionTurnAdmissionParams, 'admit' | 'onDispatched'>
): Promise<SessionTurnAttempt> {
  const { admit } = params;
  // Asked once: which daemon a client reaches does not change on the way.
  const endsWithProcess =
    params.survivesProcess === true &&
    params.client.hostsInThisProcess(params.sessionId);
  let attempt: SessionTurnAttempt = SessionTurnAttempt.Handled;
  const beforeDispatch = (): boolean => {
    if (admit && !admit()) attempt = SessionTurnAttempt.Withdrawn;
    else {
      attempt = leftAtExit(endsWithProcess)
        ? SessionTurnAttempt.LeftAtExit
        : SessionTurnAttempt.Handled;
    }
    return attempt === SessionTurnAttempt.Handled;
  };
  const settled = (): SessionTurnAttempt => {
    if (attempt === SessionTurnAttempt.LeftAtExit) logLeftAtExit(params);
    return attempt;
  };
  if (!beforeDispatch()) return settled();
  const { requestAttribution, ...turn } = sessionTurnMessage(params);
  try {
    await runWithAttribution(requestAttribution, () =>
      params.client.addUserMessage({
        sessionId: params.sessionId,
        ...turn,
        requestId: turn.messageId,
        queuePlacement: QueuePlacement.EndOfTurn,
        ...((admit || endsWithProcess) && { beforeDispatch }),
        ...(params.onDispatched && { onDispatch: params.onDispatched }),
      })
    );
  } catch (error) {
    if (!(error instanceof OperationCanceledError)) throw error;
    // Cancelled without this admission refusing: the client's own going-away
    // admission is asked before it, and a load the turn waited on can end
    // without it. Once the exit committed, the same answer decides.
    if (attempt === SessionTurnAttempt.Handled && leftAtExit(endsWithProcess)) {
      beforeDispatch();
    }
    if (attempt === SessionTurnAttempt.Handled) throw error;
  }
  return settled();
}

function rememberCancelledDelivery(key: string): void {
  cancelledDeliveryKeys.delete(key);
  cancelledDeliveryKeys.add(key);
  while (cancelledDeliveryKeys.size > CANCELLED_DELIVERY_KEY_LIMIT) {
    const oldest = cancelledDeliveryKeys.values().next().value as
      | string
      | undefined;
    if (!oldest) break;
    cancelledDeliveryKeys.delete(oldest);
  }
}

/** Whether an in-process host currently receives this session's turns. */
export function hasLocalSessionTurnHost(sessionId: string): boolean {
  return localSessionTurnHosts.has(sessionId);
}

/** Whether a foreground Script wait in this session should hand back its snapshot for queued steering. */
export function hasQueuedSteering(sessionId: string): boolean {
  return localSessionTurnHosts.get(sessionId)?.hasQueuedSteering?.() ?? false;
}

/** Register the in-process turn host for a session; returns the unregister. */
export function registerLocalSessionTurnHost(
  sessionId: string,
  host: LocalSessionTurnHost
): () => void {
  const boundHost: LocalSessionTurnHost = {
    deliverTurn: AsyncResource.bind((turn) =>
      runWithAttribution(turn.requestAttribution, () => host.deliverTurn(turn))
    ),
    ...(host.cancelTurn
      ? { cancelTurn: AsyncResource.bind(host.cancelTurn.bind(host)) }
      : {}),
    ...(host.hasQueuedSteering
      ? { hasQueuedSteering: host.hasQueuedSteering.bind(host) }
      : {}),
  };
  localSessionTurnHosts.set(sessionId, boundHost);
  return () => {
    if (localSessionTurnHosts.get(sessionId) === boundHost) {
      localSessionTurnHosts.delete(sessionId);
    }
  };
}

/**
 * Queue one session turn without waiting for the resulting agent outcome.
 * Resolves `null` when `admit` withdrew the turn or the exit left it to the
 * session's next host, so a producer that keeps it owed can tell a refusal
 * from a turn that was queued or had already landed.
 */
export async function queueSessionTurn(
  params: SessionTurnDeliveryParams & Pick<SessionTurnAdmissionParams, 'admit'>
): Promise<{ completion?: Promise<void> } | null> {
  const turn = sessionTurnMessage(params);
  if (
    await getSessionService().hasAgentTurnOutcome({
      sessionId: params.sessionId,
      turnId: params.messageId,
    })
  ) {
    return {};
  }
  if (params.admit && !params.admit()) {
    return null;
  }
  const localHost = localSessionTurnHosts.get(params.sessionId);
  if (localHost) {
    if (leftAtExit(params.survivesProcess === true)) {
      logLeftAtExit(params);
      return null;
    }
    // Local hosts enqueue synchronously, but their queue is process-local.
    // Return the durable-outcome promise so callers can retain replay state
    // without blocking the producer that admitted this message.
    const completion = localHost.deliverTurn(turn);
    void completion.catch(() => {});
    return { completion };
  }

  const attempt = await enqueueRemoteSessionTurn({ ...params, ...turn });
  switch (attempt) {
    case SessionTurnAttempt.Handled:
      return {};
    case SessionTurnAttempt.Withdrawn:
    case SessionTurnAttempt.LeftAtExit:
      return null;
    default:
      return assertNever(attempt);
  }
}

/**
 * Deliver one stable session message and wait until its agent turn is durable
 * and complete. Only the exact completion marker is authoritative: assistant
 * text cannot be correlated safely when end-of-turn messages are queued.
 */
async function deliverSessionTurnOnce(
  params: SessionTurnDeliveryParams &
    SessionTurnAdmissionParams & {
      cancellation: {
        readonly cancelled: boolean;
        readonly promise: Promise<void>;
      };
    }
): Promise<SessionTurnAttempt> {
  const hasDurableCompletion = async (): Promise<boolean> =>
    await getSessionService().hasAgentTurnOutcome({
      sessionId: params.sessionId,
      turnId: params.messageId,
    });
  // A producer that withdrew stops reading too: the lookup resolves the
  // session service of an agent scope that may be ending with the producer.
  const stopped = (): SessionTurnAttempt | undefined => {
    if (params.cancellation.cancelled) return SessionTurnAttempt.Handled;
    if (params.admit?.() === false) return SessionTurnAttempt.Withdrawn;
    return undefined;
  };
  if (await hasDurableCompletion()) {
    return SessionTurnAttempt.Handled;
  }
  const lapsed = stopped();
  if (lapsed) return lapsed;

  const localHost = localSessionTurnHosts.get(params.sessionId);
  if (localHost) {
    if (leftAtExit(params.survivesProcess === true)) {
      logLeftAtExit(params);
      // There is no outcome to wait for: reject, so the producer keeps it owed.
      throw new OperationCanceledError('addUserMessage');
    }
    const delivery = localHost.deliverTurn(sessionTurnMessage(params));
    params.onAdmitted?.();
    await Promise.race([delivery, params.cancellation.promise]);
    return SessionTurnAttempt.Handled;
  }

  let wakeWaiter: (() => void) | undefined;
  const unsubscribe = params.client.subscribeToSessionNotifications(
    params.sessionId,
    (notification) => {
      if (
        (notification.type === SessionNotificationType.CREATE_MESSAGE &&
          (notification.message.id === params.messageId ||
            notification.requestId === params.messageId)) ||
        (notification.type === SessionNotificationType.AGENT_TURN_COMPLETED &&
          notification.turnId === params.messageId)
      ) {
        const wake = wakeWaiter;
        wakeWaiter = undefined;
        wake?.();
      }
    }
  );
  const waitForWake = (waitMs: number): Promise<void> =>
    new Promise<void>((resolve) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (): void => {
        if (wakeWaiter === finish) {
          wakeWaiter = undefined;
        }
        if (timer) {
          clearTimeout(timer);
        }
        resolve();
      };
      wakeWaiter = finish;
      timer = setTimeout(finish, waitMs);
      timer.unref?.();
    });

  try {
    // Recheck after subscribing so completion cannot land between the initial
    // durable read and notification registration.
    if (await hasDurableCompletion()) {
      return SessionTurnAttempt.Handled;
    }
    if (params.cancellation.cancelled) return SessionTurnAttempt.Handled;
    const attempt = await enqueueRemoteSessionTurn(params);
    switch (attempt) {
      case SessionTurnAttempt.Handled:
        break;
      case SessionTurnAttempt.Withdrawn:
        return attempt;
      case SessionTurnAttempt.LeftAtExit:
        throw new OperationCanceledError('addUserMessage');
      default:
        return assertNever(attempt);
    }
    params.onAdmitted?.();

    const deadline = Date.now() + DEFAULT_PROCESSING_TIMEOUT_MS;
    // A withdrawn turn stays queued in the daemon; only the wait ends.
    for (;;) {
      const before = stopped();
      if (before) return before;
      if (await hasDurableCompletion()) return SessionTurnAttempt.Handled;
      const after = stopped();
      if (after) return after;
      const remainingMs = deadline - Date.now();
      if (remainingMs <= 0) {
        throw new MetaError('Session turn delivery timed out', {
          sessionId: params.sessionId,
        });
      }
      await Promise.race([
        waitForWake(Math.min(DURABLE_COMPLETION_POLL_INTERVAL_MS, remainingMs)),
        params.cancellation.promise,
      ]);
    }
  } finally {
    wakeWaiter = undefined;
    unsubscribe();
  }
}

/**
 * Deliver one stable turn at most once concurrently in this process. The
 * receiving queue also keys admission by `messageId`, while the durable turn
 * outcome remains the restart-safe authority. A withdrawn admission binds
 * only the producer that withdrew: a concurrent producer of the same turn
 * delivers for itself once that attempt ends.
 */
export function deliverSessionTurn(
  params: SessionTurnDeliveryParams &
    SessionTurnAdmissionParams & {
      /** Remove a daemon-queued turn when another durable publication wins. */
      cancelQueuedTurn?(): Promise<void>;
    }
): Promise<void> {
  const key = deliveryKey(params.sessionId, params.messageId);
  const existing = activeDeliveries.get(key);
  if (existing) {
    return existing.promise.then((attempt) =>
      attempt === SessionTurnAttempt.Withdrawn
        ? deliverSessionTurn(params)
        : undefined
    );
  }

  const cancelled = Promise.withResolvers<void>();
  let isCancelled = false;
  const cancellation = {
    get cancelled() {
      return isCancelled;
    },
    promise: cancelled.promise,
  };
  const active: ActiveDelivery = {
    promise: Promise.resolve(SessionTurnAttempt.Handled),
    admitted: false,
    cancel: async () => {
      if (isCancelled) return true;
      const localHost = localSessionTurnHosts.get(params.sessionId);
      if (localHost?.cancelTurn) {
        if (!localHost.cancelTurn(params.messageId)) return false;
      } else if (params.cancelQueuedTurn) {
        await params.cancelQueuedTurn();
      } else {
        return false;
      }
      isCancelled = true;
      rememberCancelledDelivery(key);
      cancelled.resolve();
      return true;
    },
  };
  active.promise = deliverSessionTurnOnce({
    ...params,
    cancellation,
    onAdmitted: () => {
      active.admitted = true;
      params.onAdmitted?.();
    },
  }).finally(() => {
    if (activeDeliveries.get(key) === active) activeDeliveries.delete(key);
  });
  activeDeliveries.set(key, active);
  return active.promise.then(() => undefined);
}

/**
 * Whether the receiving host has queued a turn this process is delivering,
 * whichever producer started the delivery: false until the host queues it,
 * and from the moment the delivery settles.
 */
export function isSessionTurnQueued(params: {
  sessionId: string;
  messageId: string;
}): boolean {
  return (
    activeDeliveries.get(deliveryKey(params.sessionId, params.messageId))
      ?.admitted === true
  );
}

/**
 * The delivery of a turn this process has in flight, whichever producer
 * started it. A caller that keeps it still reads whether the receiving host
 * queued the turn after the delivery has settled and left this index.
 */
export function getSessionTurnDelivery(params: {
  sessionId: string;
  messageId: string;
}): Readonly<Pick<ActiveDelivery, 'admitted'>> | undefined {
  return activeDeliveries.get(deliveryKey(params.sessionId, params.messageId));
}

/** Withdraw one stable turn only while its host still has it queued. */
export async function cancelSessionTurnDelivery(params: {
  sessionId: string;
  messageId: string;
}): Promise<boolean> {
  return (
    (await activeDeliveries
      .get(deliveryKey(params.sessionId, params.messageId))
      ?.cancel()) ?? false
  );
}

/** Drop a withdrawn turn after a host handed it to AgentLoop but before use. */
export function consumeCancelledSessionTurnDelivery(params: {
  sessionId: string;
  messageId: string;
}): boolean {
  return cancelledDeliveryKeys.delete(
    deliveryKey(params.sessionId, params.messageId)
  );
}
