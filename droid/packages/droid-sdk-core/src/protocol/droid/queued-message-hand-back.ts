import { SessionNotificationType } from './enums';

import type { DiscardedQueuedMessage, SessionNotification } from './types';

type HandBackNotification = Extract<
  SessionNotification,
  {
    type:
      | SessionNotificationType.QUEUED_MESSAGES_DISCARDED
      | SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK;
  }
>;

/**
 * The prompts a QUEUED_MESSAGES_DISCARDED notice hands back, in queue order.
 * Older daemons list none and describe a lone prompt as `text` and
 * `requestId`.
 */
export function getDiscardedQueuedMessages(notification: {
  messages?: DiscardedQueuedMessage[];
  text: string;
  requestId?: string;
}): DiscardedQueuedMessage[] {
  return (
    notification.messages ?? [
      { requestId: notification.requestId, text: notification.text },
    ]
  );
}

/**
 * The copy of a single hand-back that a daemon sends for clients that predate
 * QUEUED_MESSAGE_HANDED_BACK. Stop never sends a notice that drained nothing,
 * so readers of the hand-back skip this one.
 */
export function isHandBackCopyForOlderClients(notification: {
  type: string;
  drainedRequestIds?: string[];
}): boolean {
  return (
    notification.type === SessionNotificationType.QUEUED_MESSAGES_DISCARDED &&
    notification.drainedRequestIds?.length === 0
  );
}

/**
 * Every request a hand-back notice covers: the one it names, Stop's exact
 * drain, or, from an older daemon, the prompts it hands back.
 */
export function getHandedBackRequestIds(
  notification: HandBackNotification
): string[] {
  if (
    notification.type === SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK
  ) {
    return [notification.requestId];
  }
  return (
    notification.drainedRequestIds ??
    getDiscardedQueuedMessages(notification)
      .map((message) => message.requestId)
      .filter((requestId) => requestId !== undefined)
  );
}

/**
 * The notices that return one prompt the daemon will not run to the client
 * that sent it.
 *
 * The first names that request alone, so a client restores its text — and the
 * attachments its queue entry still holds — and leaves the rest of the queue
 * running. It is the prompt's one outcome, and it carries why: `message` is
 * the reason the daemon will not run the prompt, when it has one. A refusal
 * persists its explanation without a request id, so nothing else reports on
 * the prompt.
 *
 * The second is the copy a client that predates the hand-back restores from,
 * in the shape Stop sends; those clients drop a notice they do not know, and
 * would not read a reason on this one. It lists no drained request, which is
 * how a current client recognizes the copy and skips it.
 */
export function buildQueuedMessageHandBackNotices(
  requestId: string,
  text: string,
  message?: string
): HandBackNotification[] {
  return [
    {
      type: SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK,
      requestId,
      text,
      ...(message !== undefined ? { message } : {}),
    },
    {
      type: SessionNotificationType.QUEUED_MESSAGES_DISCARDED,
      requestId,
      text,
      drainedRequestIds: [],
      messages: [],
    },
  ];
}
