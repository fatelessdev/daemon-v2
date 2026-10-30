import { AsyncResource } from 'node:async_hooks';

import {
  QueuePlacement,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { MetaError } from '@factory/logging/errors';

import type {
  LocalSessionTurnHost,
  SessionTurnDeliveryClient,
  SessionTurnMessage,
} from '@/services/daemon/types';
import { getSessionService } from '@/services/SessionService';

const DEFAULT_PROCESSING_TIMEOUT_MS = 30 * 60 * 1000;
const DURABLE_COMPLETION_POLL_INTERVAL_MS = 250;

const localSessionTurnHosts = new Map<string, LocalSessionTurnHost>();

type ActiveDelivery = {
  promise: Promise<void>;
  cancel(): Promise<boolean>;
};

const activeDeliveries = new Map<string, ActiveDelivery>();
const cancelledDeliveryKeys = new Set<string>();
const CANCELLED_DELIVERY_KEY_LIMIT = 256;

type SessionTurnDeliveryParams = {
  client: SessionTurnDeliveryClient;
  sessionId: string;
} & SessionTurnMessage;

type SessionTurnAdmissionParams = {
  /**
   * Runs after the durable lookup, immediately before the turn is handed to
   * its host, so a producer whose reason to deliver can lapse during that
   * lookup (a user stop, a newer turn, a turn end that is final) withdraws
   * instead of enqueueing. A refused turn is not admitted.
   */
  admit?: () => boolean;
  /**
   * Called once the receiving host has queued the turn, before it runs.
   * Lets a producer whose own turn is still open (and so blocks the queued
   * turn's outcome) consume the turn inside that open turn instead of
   * waiting for an outcome that cannot come first.
   */
  onAdmitted?: () => void;
};

function deliveryKey(sessionId: string, messageId: string): string {
  return `${sessionId}\0${messageId}`;
}

function sessionTurnMessage(params: SessionTurnMessage): SessionTurnMessage {
  return {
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

async function enqueueRemoteSessionTurn(
  params: SessionTurnDeliveryParams
): Promise<void> {
  const turn = sessionTurnMessage(params);
  await params.client.addUserMessage({
    sessionId: params.sessionId,
    ...turn,
    requestId: turn.messageId,
    queuePlacement: QueuePlacement.EndOfTurn,
  });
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

/** Register the in-process turn host for a session; returns the unregister. */
export function registerLocalSessionTurnHost(
  sessionId: string,
  host: LocalSessionTurnHost
): () => void {
  const boundHost: LocalSessionTurnHost = {
    deliverTurn: AsyncResource.bind((turn) => host.deliverTurn(turn)),
    ...(host.cancelTurn
      ? { cancelTurn: AsyncResource.bind(host.cancelTurn.bind(host)) }
      : {}),
  };
  localSessionTurnHosts.set(sessionId, boundHost);
  return () => {
    if (localSessionTurnHosts.get(sessionId) === boundHost) {
      localSessionTurnHosts.delete(sessionId);
    }
  };
}

/** Queue one session turn without waiting for the resulting agent outcome. */
export async function queueSessionTurn(
  params: SessionTurnDeliveryParams & Pick<SessionTurnAdmissionParams, 'admit'>
): Promise<{ completion?: Promise<void> }> {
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
    return {};
  }
  const localHost = localSessionTurnHosts.get(params.sessionId);
  if (localHost) {
    // Local hosts enqueue synchronously, but their queue is process-local.
    // Return the durable-outcome promise so callers can retain replay state
    // without blocking the producer that admitted this message.
    const completion = localHost.deliverTurn(turn);
    void completion.catch(() => {});
    return { completion };
  }

  await enqueueRemoteSessionTurn(params);
  return {};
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
): Promise<void> {
  const hasDurableCompletion = async (): Promise<boolean> =>
    await getSessionService().hasAgentTurnOutcome({
      sessionId: params.sessionId,
      turnId: params.messageId,
    });
  const withdrawn = (): boolean =>
    params.cancellation.cancelled || params.admit?.() === false;
  if (await hasDurableCompletion()) {
    return;
  }
  if (withdrawn()) return;

  const localHost = localSessionTurnHosts.get(params.sessionId);
  if (localHost) {
    const delivery = localHost.deliverTurn(sessionTurnMessage(params));
    params.onAdmitted?.();
    await Promise.race([delivery, params.cancellation.promise]);
    return;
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
      return;
    }
    if (withdrawn()) return;

    await enqueueRemoteSessionTurn(params);
    params.onAdmitted?.();

    const deadline = Date.now() + DEFAULT_PROCESSING_TIMEOUT_MS;
    while (!(await hasDurableCompletion())) {
      if (params.cancellation.cancelled) return;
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
 * outcome remains the restart-safe authority.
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
  if (existing) return existing.promise;

  const cancelled = Promise.withResolvers<void>();
  let isCancelled = false;
  const cancellation = {
    get cancelled() {
      return isCancelled;
    },
    promise: cancelled.promise,
  };
  const active: ActiveDelivery = {
    promise: Promise.resolve(),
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
  active.promise = deliverSessionTurnOnce({ ...params, cancellation }).finally(
    () => {
      if (activeDeliveries.get(key) === active) activeDeliveries.delete(key);
    }
  );
  activeDeliveries.set(key, active);
  return active.promise;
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
