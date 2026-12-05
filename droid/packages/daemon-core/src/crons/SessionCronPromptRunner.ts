import { randomUUID } from 'crypto';

import {
  type DroidClient,
  DroidClientEvent,
  isDroidRefusingMessages,
  ProtocolError,
  type SessionNotificationEvent,
  SessionNotFoundError,
  TimeoutError,
} from '@factory/droid-sdk';
import {
  AgentTurnCompletionReason,
  getHandedBackRequestIds,
  SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import { logInfo, logWarn } from '@factory/logging';

import { HAND_OFF_ACK_TIMEOUT_MS, UNACKNOWLEDGED } from './handOff/constants';

import type { CronHandOff } from './handOff/types';
import type { CronRecord } from '@factory/droid-sdk-core/protocol/daemon';

interface SessionCronPromptRunnerOptions {
  getDroidClient: (sessionId: string) => DroidClient | undefined;
  openSession?: (sessionId: string) => Promise<DroidClient | null>;
}

/** `permanent` means exactly "the session is gone"; every other failure is retryable. */
function handOffFailure(
  error: unknown
): Extract<CronHandOff, { error: string }> {
  // Deleted, archived and out-of-organization sessions all load as not found.
  if (error instanceof SessionNotFoundError) {
    return {
      status: 'permanent',
      error: 'The session this loop prompts no longer exists on this machine.',
    };
  }
  return {
    status: 'retryable',
    error: error instanceof Error ? error.message : String(error),
  };
}

/**
 * The worker holds at most one copy of a fire, under the request id of
 * whichever attempt it admitted first; a later attempt it finds admitted is
 * acknowledged without a second copy.
 */
interface PendingPrompt {
  sessionId: string;
  fireId: string;
  /** Request ids of the attempts that may still hold a queued copy. */
  requestIds: Set<string>;
  /**
   * Request ids whose worker admission has not been ended by the worker.
   * A queue delete returns the same empty ACK when the worker already drained
   * the item for steering, so that attempt can still settle via
   * `CREATE_MESSAGE` or hand-back even after `forgetRequest` removed it from
   * `requestIds`.
   */
  admittedRequestIds: Set<string>;
  /**
   * The attempt still awaiting its answer. A drain that lands before the
   * worker reads it leaves it to queue a fresh copy.
   */
  inFlightRequestId: string | null;
  delivered: boolean;
  client: DroidClient;
  listener: (event: SessionNotificationEvent) => void;
}

/**
 * Hands a session cron's prompt to its live DroidClient. The prompt takes
 * the same path as a message the user types: an idle session runs it as a
 * turn, a busy one folds it into the running turn at the next response
 * boundary. Resolves once the session has accepted the message; the
 * resulting turn is not awaited.
 *
 * A session parked on a permission prompt cannot drain steering, so a
 * second copy would only queue behind the first and both would land together
 * when the turn resumes. While a cron's previous prompt is still queued, its
 * next tick is reported undelivered instead; the queue holds at most one
 * copy per cron.
 */
export class SessionCronPromptRunner {
  private readonly options: SessionCronPromptRunnerOptions;

  private readonly pending = new Map<string, PendingPrompt>();

  /**
   * Per cron, the fire whose copy the user removed before any attempt was
   * accepted: Stop, or a delete from the queue. Its retries send nothing, on
   * whatever client serves them, until the fire ends.
   */
  private readonly suppressedFires = new Map<string, string>();

  constructor(options: SessionCronPromptRunnerOptions) {
    this.options = options;
  }

  /**
   * One attempt to hand the fire's prompt over. `fireId` is the message id
   * of every attempt, so a worker that already took an earlier attempt's
   * copy acknowledges a retry without queueing it again; each attempt has
   * its own request id, so no attempt's answer settles another's request.
   * `canSend` is asked once the session is open, right before the send.
   * Never rejects.
   */
  async runSessionPrompt(
    cron: CronRecord,
    fireId: string,
    canSend: () => boolean,
    { canOpen = true }: { canOpen?: boolean } = {}
  ): Promise<CronHandOff> {
    return await this.runPrompt({
      key: cron.id,
      sessionId: cron.scope.sessionId,
      prompt: cron.payload.prompt,
      fireId,
      canSend,
      canOpen,
    });
  }

  /**
   * Hands over one scheduled prompt. Loops supply a fire id reused across
   * retries; a check-in without one gets one attempt and the default timeout.
   * The admission check runs after any session open, just before the send.
   */
  async runPrompt({
    key,
    sessionId,
    prompt,
    fireId: retryFireId,
    canOpen = true,
    canSend,
  }: {
    key: string;
    sessionId: string;
    prompt: string;
    fireId?: string;
    canOpen?: boolean;
    canSend: () => boolean;
  }): Promise<CronHandOff> {
    const fireId = retryFireId ?? randomUUID();
    const requestId = randomUUID();
    let sent = false;
    let answered = false;
    try {
      let client = this.options.getDroidClient(sessionId);
      if (!client?.isConnected) {
        const opened = canOpen && (await this.options.openSession?.(sessionId));
        // Re-read the registry synchronously before sending: worker retirement
        // removes the client from the registry before closing its transport.
        client = opened ? this.options.getDroidClient(sessionId) : undefined;
        if (!client?.isConnected) {
          logWarn('[Automation] Skipping tick: no live client', {
            externalId: key,
            sessionId,
          });
          return { status: 'skipped' };
        }
      }
      // Opening a session takes long enough for the loop to be paused,
      // edited or stopped, or for its session to close.
      if (!canSend() || this.suppressedFires.get(key) === fireId) {
        return { status: 'skipped' };
      }

      const previous = this.pending.get(key);
      if (previous?.client === client) {
        // Only another fire's copy blocks the tick; this fire's own is what a
        // retry resends, and its listener is still attached.
        if (previous.fireId !== fireId) {
          logInfo('[Automation] Skipping tick: prompt still queued', {
            externalId: key,
            sessionId,
          });
          return { status: 'skipped' };
        }
        previous.requestIds.add(requestId);
        previous.admittedRequestIds.add(requestId);
        previous.inFlightRequestId = requestId;
      } else {
        // A prompt accepted by a worker that has since been replaced can
        // never be consumed.
        this.settle(key);
        const entry: PendingPrompt = {
          sessionId,
          fireId,
          requestIds: new Set([requestId]),
          admittedRequestIds: new Set([requestId]),
          inFlightRequestId: requestId,
          delivered: false,
          client,
          listener: (event) => this.observe(key, entry, event),
        };
        // Subscribed before the hand-off: an idle session creates the
        // message before the acceptance response arrives.
        client.on(DroidClientEvent.SESSION_NOTIFICATION, entry.listener);
        this.pending.set(key, entry);
      }

      sent = true;
      await client.addUserMessage(
        {
          messageId: fireId,
          text: prompt,
          userMessageSource: SessionOrigin.Automation,
        },
        requestId,
        {
          timeout:
            retryFireId === undefined ? undefined : HAND_OFF_ACK_TIMEOUT_MS,
          // The worker can name this fire's copy in the line right behind
          // its answer, which is handled before this await resumes.
          onSettled: (accepted) => {
            answered = true;
            this.recordAnswer(key, fireId, requestId, accepted);
          },
        }
      );
      if (!answered) this.recordAnswer(key, fireId, requestId, true);
      return { status: 'delivered' };
    } catch (error) {
      // A worker that has not given a valid answer may still hold the prompt;
      // its copy blocks the next tick until the worker settles it or the fire ends.
      const unacknowledged = sent && error instanceof TimeoutError;
      const malformed =
        sent &&
        !answered &&
        error instanceof ProtocolError &&
        error.metadata?.code === JsonRpcErrorCode.PARSE_ERROR;
      if (unacknowledged || malformed) {
        this.ownEntry(key, fireId, requestId);
      } else if (!answered) {
        this.recordAnswer(key, fireId, requestId, false);
      }
      // The worker refused the prompt because it is closing or unloading:
      // the session is gone, not broken.
      if (isDroidRefusingMessages(error)) {
        logWarn('[Automation] Skipping tick: worker gone', {
          externalId: key,
          sessionId,
          cause: error,
        });
        return { status: 'skipped' };
      }
      logWarn('[Automation] Cron hand-off failed', {
        externalId: key,
        sessionId,
        cause: error,
      });
      return unacknowledged ? UNACKNOWLEDGED : handOffFailure(error);
    } finally {
      if (retryFireId === undefined) this.forgetFire(key, fireId);
    }
  }

  /**
   * The fire ended. A copy no attempt saw accepted stops blocking the next
   * tick; the worker admits a late one at most once.
   */
  forgetFire(cronId: string, fireId: string): void {
    if (this.suppressedFires.get(cronId) === fireId) {
      this.suppressedFires.delete(cronId);
    }
    const entry = this.pending.get(cronId);
    if (entry?.fireId === fireId && !entry.delivered) this.settle(cronId);
  }

  /**
   * A queued message deleted through the queue surface leaves the worker
   * without a notification, so the daemon reports the deletion here.
   */
  forgetRequest(requestId: string): void {
    for (const [cronId, entry] of this.pending) {
      if (entry.requestIds.has(requestId)) {
        this.release(cronId, entry, [requestId], true, false);
      }
    }
  }

  /** The session's worker is gone; nothing it queued can be consumed. */
  forgetSession(sessionId: string): void {
    for (const [cronId, entry] of this.pending) {
      if (entry.sessionId === sessionId) this.settle(cronId);
    }
  }

  /**
   * The fire's entry with the attempt's answer recorded, once it arrives;
   * none when a notice or a newer fire already replaced it.
   */
  private ownEntry(
    cronId: string,
    fireId: string,
    requestId: string
  ): PendingPrompt | undefined {
    const entry = this.pending.get(cronId);
    if (entry?.fireId !== fireId) return undefined;
    if (entry.inFlightRequestId === requestId) entry.inFlightRequestId = null;
    return entry;
  }

  /**
   * Whether the worker took the attempt, recorded as its answer is read and
   * again when the attempt resumes; the second record changes nothing. Gone
   * already when the session created the message before answering.
   */
  private recordAnswer(
    cronId: string,
    fireId: string,
    requestId: string,
    accepted: boolean
  ): void {
    const entry = this.ownEntry(cronId, fireId, requestId);
    if (!entry) return;
    if (accepted) {
      entry.delivered = true;
      return;
    }
    // An attempt that failed outright queued nothing, though an earlier one
    // may still hold the copy.
    entry.requestIds.delete(requestId);
    entry.admittedRequestIds.delete(requestId);
    if (entry.requestIds.size === 0) this.settle(cronId);
  }

  /**
   * The worker names the turn or request in whatever settles it: the message
   * it became, its turn's completion (when a pre-turn Stop or failure ends
   * the turn before any message exists), its request settlement, or its
   * hand-back.
   */
  private observe(
    cronId: string,
    entry: PendingPrompt,
    { params: { notification } }: SessionNotificationEvent
  ): void {
    if (notification.type === SessionNotificationType.CREATE_MESSAGE) {
      if (
        notification.message?.id === entry.fireId ||
        (notification.requestId !== undefined &&
          entry.admittedRequestIds.has(notification.requestId))
      ) {
        this.settle(cronId);
      }
      return;
    }
    if (notification.type === SessionNotificationType.AGENT_TURN_COMPLETED) {
      if (notification.turnId === entry.fireId) {
        if (
          !entry.delivered &&
          notification.reason === AgentTurnCompletionReason.Cancelled
        ) {
          this.suppressedFires.set(cronId, entry.fireId);
        }
        this.settle(cronId);
      }
      return;
    }
    if (notification.type === SessionNotificationType.USER_MESSAGE_SETTLED) {
      if (entry.admittedRequestIds.has(notification.requestId)) {
        this.release(cronId, entry, [notification.requestId], true, true);
      }
      return;
    }
    if (
      notification.type !==
        SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK &&
      notification.type !== SessionNotificationType.QUEUED_MESSAGES_DISCARDED
    ) {
      return;
    }
    const named = getHandedBackRequestIds(notification).filter((id) =>
      entry.admittedRequestIds.has(id)
    );
    if (named.length > 0) {
      this.release(
        cronId,
        entry,
        named,
        notification.type === SessionNotificationType.QUEUED_MESSAGES_DISCARDED,
        true
      );
    }
  }

  /**
   * The worker no longer holds the fire's copy under `requestIds`. Only an
   * attempt it has yet to read can still queue one; `removedByUser` keeps
   * that attempt's successors from bringing back a copy nobody accepted.
   * When `admissionEnded` is false (a queue delete, which also succeeds as a
   * no-op after the worker drained the item for steering), the request id
   * stays in `admittedRequestIds` so a later `CREATE_MESSAGE` or hand-back for
   * that copy still settles the entry.
   */
  private release(
    cronId: string,
    entry: PendingPrompt,
    requestIds: string[],
    removedByUser: boolean,
    admissionEnded: boolean
  ): void {
    for (const id of requestIds) {
      entry.requestIds.delete(id);
      if (admissionEnded) entry.admittedRequestIds.delete(id);
    }
    if (removedByUser && !entry.delivered) {
      this.suppressedFires.set(cronId, entry.fireId);
    }
    const inFlight = entry.inFlightRequestId;
    if (inFlight === null || !entry.requestIds.has(inFlight)) {
      this.settle(cronId);
    }
  }

  private settle(cronId: string): void {
    const entry = this.pending.get(cronId);
    if (!entry) return;
    entry.client.off(DroidClientEvent.SESSION_NOTIFICATION, entry.listener);
    this.pending.delete(cronId);
  }
}
