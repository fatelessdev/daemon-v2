import { SessionNotificationType } from '@factory/droid-sdk-core/protocol/droid';

import type { QueuedUserMessageState } from './state/types';
import type { DaemonSessionNotificationParams } from '@factory/droid-sdk-core/protocol/daemon';

type SessionNotification = DaemonSessionNotificationParams['notification'];

/** What an addUserMessage carried, held while its request is in flight. */
interface HeldUserMessage {
  /** The queue entry the prompt is shown as, whoever publishes it. */
  entry: Omit<QueuedUserMessageState, 'requestId' | 'createdAt' | 'loaded'>;
  // The id the worker reports the turn under; a caller may name the
  // message apart from the request.
  turnId: string;
  // Stop drains every queued prompt except persist-only context and a
  // peer session's message, which the daemon keeps queued as such.
  drainedByStop: boolean;
}

/** The sender's view of one held request. */
interface InFlightUserMessage {
  /** The daemon's notification has answered the request. */
  readonly settled: boolean;
  /** The daemon's RPC response arrived, whether or not the turn has. */
  acknowledge(): void;
  /** The RPC resolved or failed, so this request is no longer in flight. */
  release(): void;
  /**
   * The RPC resolved but session state shows nothing of the prompt, so the
   * request stays held until the daemon's notification answers it.
   */
  keepUntilSettled(): void;
}

interface HeldRequest extends HeldUserMessage {
  acknowledged: boolean;
  settled: boolean;
  keptAfterResponse: boolean;
}

/**
 * The daemon can answer an addUserMessage through a notification before its
 * RPC response resolves: CREATE_MESSAGE when the turn starts, a hand-back
 * when the prompt is refused, AGENT_TURN_COMPLETED when the turn fails
 * before its message exists, or USER_MESSAGE_SETTLED when the request ends
 * with no turn, as a queued prompt deleted from another client does. A turn
 * the daemon already admitted under an earlier request answers a resend of
 * its id with a bare response, so CREATE_MESSAGE also settles the request
 * whose turn it creates the message for, whichever request it names. A
 * settled request's continuation adds nothing to the visible queue and
 * starts no stream. Until the RPC resolves, this may be the only copy of
 * what the request carried, so a hand-back that beats the response returns
 * it.
 *
 * A request is held while its RPC is in flight. Once the RPC resolves,
 * the prompt is what session state shows of it, a queue entry or an idle
 * submit's optimistic message, which reloads, rollbacks and the user change
 * without telling this class. An idle submit with no optimistic message
 * shows nowhere until its turn starts, so its request stays held until one
 * of those notifications answers it, a load shows its turn, its session's
 * process exits or its session closes.
 *
 * Only the notification's own session can settle a request, since request
 * ids are caller-supplied and a session may reuse another's.
 *
 * Stop's notice settles the requests it lists as drained. An older daemon
 * lists none, so its notice is settled by reply order instead: the daemon
 * acknowledges a request before that request can be drained, and a request
 * accepted after the drain is acknowledged after the notice, so the
 * acknowledged, unsettled requests cover every drained in-flight one.
 */
export class InFlightUserMessageCustody {
  private readonly sessions = new Map<string, Map<string, HeldRequest>>();

  /** A resend under the same id replaces the earlier hold. */
  hold(
    sessionId: string,
    requestId: string,
    message: HeldUserMessage
  ): InFlightUserMessage {
    const held: HeldRequest = {
      ...message,
      acknowledged: false,
      settled: false,
      keptAfterResponse: false,
    };
    const requests = this.sessions.get(sessionId) ?? new Map();
    requests.set(requestId, held);
    this.sessions.set(sessionId, requests);
    return {
      get settled() {
        return held.settled;
      },
      acknowledge: () => {
        held.acknowledged = true;
      },
      release: () => {
        // A resend may hold the id by now; that hold is its own to release.
        if (requests.get(requestId) === held) {
          this.release(sessionId, requestId);
        }
      },
      keepUntilSettled: () => {
        held.keptAfterResponse = true;
      },
    };
  }

  /**
   * Releases the requests held past their response, all of them or those
   * whose turn is among `turnIds`: no notification will answer them.
   */
  releaseKept(sessionId: string, turnIds?: ReadonlySet<string>): void {
    for (const [requestId, held] of this.sessions.get(sessionId) ?? []) {
      if (held.keptAfterResponse && (!turnIds || turnIds.has(held.turnId))) {
        this.release(sessionId, requestId);
      }
    }
  }

  /** The session closed, so nothing will answer what it still holds. */
  forget(sessionId: string): void {
    this.sessions.delete(sessionId);
  }

  /** The prompts this notification handed back unsent, whole. */
  settle(
    sessionId: string,
    notification: SessionNotification
  ): Array<HeldUserMessage['entry'] & { requestId: string }> {
    const handedBack: Array<HeldUserMessage['entry'] & { requestId: string }> =
      [];
    const requests = this.sessions.get(sessionId);
    if (!requests) {
      return handedBack;
    }
    const drainsQueue =
      notification.type === SessionNotificationType.QUEUED_MESSAGES_DISCARDED;
    const isHandBack =
      drainsQueue ||
      notification.type === SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK;
    const isTurnEnd =
      notification.type === SessionNotificationType.AGENT_TURN_COMPLETED;
    if (
      !isHandBack &&
      !isTurnEnd &&
      notification.type !== SessionNotificationType.CREATE_MESSAGE &&
      notification.type !== SessionNotificationType.USER_MESSAGE_SETTLED
    ) {
      return handedBack;
    }
    const drainedRequestIds = drainsQueue
      ? notification.drainedRequestIds
      : undefined;
    const createdMessageId =
      notification.type === SessionNotificationType.CREATE_MESSAGE
        ? notification.message.id
        : undefined;
    const namedRequestId = isTurnEnd ? undefined : notification.requestId;
    for (const [requestId, held] of requests) {
      const named = requestId === namedRequestId;
      const settled = isTurnEnd
        ? held.turnId === notification.turnId
        : isHandBack
          ? named ||
            (drainedRequestIds
              ? drainedRequestIds.includes(requestId)
              : drainsQueue &&
                held.drainedByStop &&
                held.acknowledged &&
                !held.keptAfterResponse)
          : named || createdMessageId === held.turnId;
      if (!settled) {
        continue;
      }
      held.settled = true;
      this.release(sessionId, requestId);
      if (isHandBack) {
        handedBack.push({ requestId, ...held.entry });
      }
    }
    return handedBack;
  }

  private release(sessionId: string, requestId: string): void {
    const requests = this.sessions.get(sessionId);
    if (requests?.delete(requestId) && requests.size === 0) {
      this.sessions.delete(sessionId);
    }
  }
}
