import {
  getDiscardedQueuedMessages,
  type DiscardedQueuedMessage,
  type QueuedMessagesChangedNotification,
  type SessionNotification,
  type SessionNotificationType,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  type ContentBlock,
  type FactoryDroidMessage,
  type TextBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { PROCESSED_REQUEST_ID_CACHE_LIMIT } from './constants';
import { QueuedUserMessageKind, SessionStateEvent } from './enums';
import {
  isDaemonQueuedMessageKind,
  isOwnQueuedUserMessage,
  isPendingConnectionMessageKind,
} from './queuedUserMessageHelpers';

import type { SessionStore } from './SessionStore';
import type {
  PauseAfterEscOptions,
  QueuedMessagesHandBackNotice,
  QueuedMessageViewer,
  QueuedUserMessageState,
} from './types';

type QueuedMessagesDiscardedNotification = Extract<
  SessionNotification,
  { type: SessionNotificationType.QUEUED_MESSAGES_DISCARDED }
>;

/**
 * The prompts queued in one session. `SessionStateManager` holds one per
 * session and routes the daemon's queue notifications to it.
 */
export class SessionQueue {
  private readonly store: SessionStore;

  private readonly getQueueViewer: () => QueuedMessageViewer | undefined;

  // Withdraws, without reporting it, the optimistic message a request showed
  // before the queue took it; true when there was one.
  private readonly dropOptimisticMessage: (requestId: string) => boolean;

  private readonly notifyOptimisticMessageWithdrawn: () => void;

  // The source of truth for all queued prompts in this session.
  // Queue entries explicitly distinguish local post-Esc deferrals from
  // daemon-accepted discardable queue entries while preserving FIFO order.
  private queuedMessages: Map<string, QueuedUserMessageState> = new Map();

  // Daemon-backed entries that were still queued when the transport closed.
  // They stay visible, but the next load trusts the daemon's queue for them
  // instead of resubmitting, since the daemon may have drained or deleted them
  // while this client could not hear about it.
  private transportInterruptedQueuedRequestIds: Set<string> = new Set();

  private processedMessageRequestIds: Set<string> = new Set();

  // What an older daemon's multi-prompt Stop resolved to, so its replay names
  // the same requests once they have left the queue. Dropped once the session
  // runs again: the same text then describes prompts this client never held.
  private resolvedLegacyHandBack?: {
    text: string;
    messages: DiscardedQueuedMessage[];
  };

  // An older daemon's Stop lists no drain, so its notice pauses every
  // daemon-backed entry. Kept until the session runs again, so a replay of
  // the same notice does not pause work queued after that Stop.
  private appliedLegacyStopKey?: string;

  constructor(options: {
    store: SessionStore;
    /** Who views a shared session's queue; absent for every other session. */
    getQueueViewer: () => QueuedMessageViewer | undefined;
    dropOptimisticMessage: (requestId: string) => boolean;
    notifyOptimisticMessageWithdrawn: () => void;
  }) {
    this.store = options.store;
    this.getQueueViewer = options.getQueueViewer;
    this.dropOptimisticMessage = options.dropOptimisticMessage;
    this.notifyOptimisticMessageWithdrawn =
      options.notifyOptimisticMessageWithdrawn;
  }

  /** Whether the viewer queued this entry; always true outside shared sessions. */
  isOwnQueuedMessage(message: Pick<QueuedUserMessageState, 'loaded'>): boolean {
    return isOwnQueuedUserMessage(message, this.getQueueViewer());
  }

  /**
   * Queue a user prompt for shared UI rendering and lifecycle handling.
   * LocalDeferredAfterEsc entries are client-side deferred follow-ups whose
   * FIFO head is restored once Esc cancellation fully settles.
   * LocalPausedAfterEsc entries are post-Esc queue remainders that stay visible
   * until explicit user action.
   * LocalPendingConnection and LocalPendingConnectionEndOfLoop entries were
   * submitted while the session's machine was reconnecting or the session was
   * launching; the client sends them in order once the session loads, as
   * steering and end-of-loop messages respectively.
   * DaemonQueuedDiscardable entries are steering messages that may drain
   * mid-loop; DaemonQueuedEndOfLoop entries are held until the active agent loop
   * completes. Daemon-backed queue entries may be discarded on interrupt.
   */
  queueUserMessage(
    requestId: string,
    content: ContentBlock[],
    kind: QueuedUserMessageKind = QueuedUserMessageKind.DaemonQueuedDiscardable,
    createdAt: number = Date.now()
  ): void {
    this.queueUserMessages([
      {
        requestId,
        content,
        kind,
        createdAt,
      },
    ]);
  }

  queueUserMessages(messages: QueuedUserMessageState[]): void {
    if (messages.length === 0) {
      return;
    }

    let queuedAny = false;
    let removedOptimistic = false;
    for (const message of messages) {
      if (this.processedMessageRequestIds.has(message.requestId)) {
        continue;
      }
      removedOptimistic =
        this.dropOptimisticMessage(message.requestId) || removedOptimistic;
      this.queuedMessages.set(message.requestId, message);
      this.transportInterruptedQueuedRequestIds.delete(message.requestId);
      queuedAny = true;
    }

    if (!queuedAny) {
      return;
    }
    if (removedOptimistic) {
      this.notifyOptimisticMessageWithdrawn();
    }
    this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  replaceDaemonQueuedMessages(messages: QueuedUserMessageState[]): void {
    const nextQueuedMessages = new Map<string, QueuedUserMessageState>();
    let changed = false;
    let removedOptimistic = false;
    this.transportInterruptedQueuedRequestIds.clear();

    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      if (isDaemonQueuedMessageKind(queuedMessage.kind)) {
        changed = true;
        continue;
      }
      nextQueuedMessages.set(requestId, queuedMessage);
    }

    for (const message of messages) {
      if (this.processedMessageRequestIds.has(message.requestId)) {
        changed = true;
        continue;
      }
      removedOptimistic =
        this.dropOptimisticMessage(message.requestId) || removedOptimistic;
      nextQueuedMessages.set(message.requestId, message);
      if (this.queuedMessages.get(message.requestId) !== message) {
        changed = true;
      }
    }

    if (
      !changed &&
      !removedOptimistic &&
      nextQueuedMessages.size === this.queuedMessages.size
    ) {
      return;
    }

    this.queuedMessages = nextQueuedMessages;
    if (removedOptimistic) {
      this.notifyOptimisticMessageWithdrawn();
      return;
    }
    this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  private rememberProcessedMessageRequestId(requestId: string): void {
    this.processedMessageRequestIds.delete(requestId);
    this.processedMessageRequestIds.add(requestId);

    for (const oldestRequestId of this.processedMessageRequestIds) {
      if (
        this.processedMessageRequestIds.size <= PROCESSED_REQUEST_ID_CACHE_LIMIT
      ) {
        break;
      }
      this.processedMessageRequestIds.delete(oldestRequestId);
    }
  }

  /**
   * Record that a user message requestId has been confirmed/processed so a
   * late queueUserMessage for the same requestId is suppressed by
   * queueUserMessages' guard. The CREATE_MESSAGE path performs the same
   * bookkeeping for the request's own row, so callers that confirm without a
   * notification (e.g. the text-based optimistic-submit reconcile on load)
   * land in the same state. A notice naming the request is not a
   * confirmation and must not reach either path.
   */
  markRequestIdProcessed(requestId: string): void {
    this.rememberProcessedMessageRequestId(requestId);
  }

  /**
   * Claim the hand-back the daemon's discard notice names for the composer.
   * The first restore takes everything the request held, so a notice that
   * reaches the client again, or one naming a request already confirmed as a
   * message, restores nothing. A claimed request is processed like a confirmed
   * one, so a late queue write for it is dropped. Both guarantees last as long
   * as the request stays in the processed-request cache, which keeps the most
   * recent PROCESSED_REQUEST_ID_CACHE_LIMIT ids.
   */
  claimHandedBackRequest(requestId: string): boolean {
    if (this.processedMessageRequestIds.has(requestId)) {
      return false;
    }
    this.rememberProcessedMessageRequestId(requestId);
    return true;
  }

  /**
   * Clear a specific queued message by requestId
   */
  clearQueuedMessage(requestId: string): void {
    this.queuedMessages.delete(requestId);
    this.transportInterruptedQueuedRequestIds.delete(requestId);
    this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  /**
   * Keep daemon-backed entries visible after the transport closes, but mark
   * them so the next load reconciles them against the daemon's queue rather
   * than resubmitting them.
   */
  markDaemonQueuedMessagesTransportInterrupted(): void {
    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      if (isDaemonQueuedMessageKind(queuedMessage.kind)) {
        this.transportInterruptedQueuedRequestIds.add(requestId);
      }
    }
  }

  isQueuedMessageTransportInterrupted(requestId: string): boolean {
    return this.transportInterruptedQueuedRequestIds.has(requestId);
  }

  getTransportInterruptedQueuedRequestIds(): ReadonlySet<string> {
    return new Set(this.transportInterruptedQueuedRequestIds);
  }

  getQueuedMessages(): QueuedUserMessageState[] {
    return Array.from(this.queuedMessages.values());
  }

  getQueuedMessage(requestId: string): QueuedUserMessageState | null {
    return this.queuedMessages.get(requestId) ?? null;
  }

  dequeueQueuedMessage(
    kind?: QueuedUserMessageKind
  ): QueuedUserMessageState | null {
    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      if (kind && queuedMessage.kind !== kind) {
        continue;
      }

      this.queuedMessages.delete(requestId);
      this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
      return queuedMessage;
    }

    return null;
  }

  dequeueQueuedMessages(
    kind?: QueuedUserMessageKind
  ): QueuedUserMessageState[] {
    const queuedMessages: QueuedUserMessageState[] = [];

    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      if (kind && queuedMessage.kind !== kind) {
        continue;
      }

      this.queuedMessages.delete(requestId);
      queuedMessages.push(queuedMessage);
    }

    if (queuedMessages.length > 0) {
      this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
    }

    return queuedMessages;
  }

  restoreQueuedMessageToFront(message: QueuedUserMessageState): void {
    this.restoreQueuedMessagesToFront([message]);
  }

  restoreQueuedMessagesToFront(messages: QueuedUserMessageState[]): void {
    if (messages.length === 0) {
      return;
    }

    const restoredMessages = new Map<string, QueuedUserMessageState>();
    for (const message of messages) {
      restoredMessages.set(message.requestId, message);
      this.queuedMessages.delete(message.requestId);
    }

    this.queuedMessages = new Map([
      ...restoredMessages.entries(),
      ...this.queuedMessages.entries(),
    ]);
    this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  clearQueuedMessages(
    kind?: QueuedUserMessageKind | QueuedUserMessageKind[]
  ): void {
    if (!kind) {
      if (this.queuedMessages.size === 0) {
        return;
      }
      this.queuedMessages.clear();
      this.transportInterruptedQueuedRequestIds.clear();
      this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
      return;
    }

    const kinds = new Set(Array.isArray(kind) ? kind : [kind]);
    let removedAny = false;
    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      if (!kinds.has(queuedMessage.kind)) {
        continue;
      }
      this.queuedMessages.delete(requestId);
      this.transportInterruptedQueuedRequestIds.delete(requestId);
      removedAny = true;
    }

    if (removedAny) {
      this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
    }
  }

  /**
   * The prompts a Stop notice hands back. An older daemon lists none: a lone
   * prompt is described by `text` and `requestId`, several only by their
   * trimmed texts joined with '\n'. When this queue's daemon-backed steering
   * entries spell out that text, they are the prompts, so each comes back
   * once and whole instead of as a combined copy beside its paused original.
   * The resolution is kept for a replay of the same notice, which arrives
   * once those entries have left the queue, until the session runs again.
   */
  resolveDiscardedQueuedMessages(
    notification: QueuedMessagesHandBackNotice
  ): DiscardedQueuedMessage[] {
    if (notification.messages || notification.requestId !== undefined) {
      return getDiscardedQueuedMessages(notification);
    }
    const steering = this.getQueuedMessages()
      .filter(
        (message) =>
          message.kind === QueuedUserMessageKind.DaemonQueuedDiscardable
      )
      .map(({ requestId, content }) => ({
        requestId,
        text: content
          .filter(
            (block): block is TextBlock =>
              block.type === MessageContentBlockType.Text
          )
          .map((block) => block.text)
          .join('')
          .trim(),
      }));
    const combinedText = steering
      .map((message) => message.text)
      .filter(Boolean)
      .join('\n');
    if (steering.length > 1 && combinedText === notification.text) {
      this.resolvedLegacyHandBack = {
        text: notification.text,
        messages: steering,
      };
    }
    return this.resolvedLegacyHandBack?.text === notification.text
      ? this.resolvedLegacyHandBack.messages
      : getDiscardedQueuedMessages(notification);
  }

  /**
   * The queue entry left behind once the daemon hands `queuedMessage` back to
   * the user. The notice restores its text into the composer, but attachments
   * cannot be rebuilt from text, so an entry carrying one stays visible as
   * paused for the app to restore whole; any other entry is dropped. Returns
   * the same object when the entry is already paused, so callers can tell a
   * repeated notice from a change.
   */
  private handedBackQueuedMessage(
    queuedMessage: QueuedUserMessageState
  ): QueuedUserMessageState | undefined {
    const hasRestorableAttachment = queuedMessage.content.some(
      (block) =>
        block.type === MessageContentBlockType.Document ||
        block.type === MessageContentBlockType.Image
    );
    if (!hasRestorableAttachment) {
      return undefined;
    }
    return queuedMessage.kind === QueuedUserMessageKind.LocalPausedAfterEsc
      ? queuedMessage
      : { ...queuedMessage, kind: QueuedUserMessageKind.LocalPausedAfterEsc };
  }

  /**
   * An idle submit is shown as an optimistic message rather than a queue
   * entry, so once that message is withdrawn on a hand-back the same rule
   * applies to it: one with attachments becomes the paused entry the app
   * restores whole, ahead of anything queued behind it.
   */
  restoreHandedBackSubmit(
    requestId: string,
    message: FactoryDroidMessage
  ): void {
    if (this.queuedMessages.has(requestId)) {
      return;
    }
    const handedBack = this.handedBackQueuedMessage({
      requestId,
      content: message.content,
      kind: QueuedUserMessageKind.LocalPausedAfterEsc,
      createdAt: message.createdAt,
    });
    if (handedBack) {
      this.restoreQueuedMessageToFront(handedBack);
    }
  }

  /**
   * Hand back the one entry the daemon named, leaving every other entry
   * daemon-backed.
   */
  handBackDaemonQueuedMessage(requestId: string): void {
    const queuedMessage = this.queuedMessages.get(requestId);
    if (!queuedMessage) {
      return;
    }

    const handedBack = this.isOwnQueuedMessage(queuedMessage)
      ? this.handedBackQueuedMessage(queuedMessage)
      : undefined;
    if (handedBack) {
      this.queuedMessages.set(requestId, handedBack);
    } else {
      this.queuedMessages.delete(requestId);
    }
    const forgotInterruption =
      this.transportInterruptedQueuedRequestIds.delete(requestId);
    if (handedBack !== queuedMessage || forgotInterruption) {
      this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
    }
  }

  /**
   * Stop drained `drainedRequestIds` from the daemon queue, every daemon-backed
   * entry when an older daemon does not say. Of those, the handed-back ones and
   * steering entries go back to the user, and end-of-loop entries wait paused.
   * Entries the daemon still holds, and entries it never had, stay as they
   * are, so a replayed notice changes nothing.
   */
  pauseDaemonQueuedMessagesAfterEsc({
    handedBackRequestIds = new Set(),
    drainedRequestIds,
  }: PauseAfterEscOptions = {}): void {
    let changed = false;
    const pausedQueue = new Map<string, QueuedUserMessageState>();

    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      if (
        !isDaemonQueuedMessageKind(queuedMessage.kind) ||
        drainedRequestIds?.has(requestId) === false
      ) {
        pausedQueue.set(requestId, queuedMessage);
        continue;
      }

      changed = true;
      this.transportInterruptedQueuedRequestIds.delete(requestId);
      // Another member's entry is theirs to take back or resend.
      if (!this.isOwnQueuedMessage(queuedMessage)) {
        continue;
      }
      if (
        handedBackRequestIds.has(requestId) ||
        queuedMessage.kind === QueuedUserMessageKind.DaemonQueuedDiscardable
      ) {
        const handedBack = this.handedBackQueuedMessage(queuedMessage);
        if (handedBack) {
          pausedQueue.set(requestId, handedBack);
        }
        continue;
      }
      pausedQueue.set(requestId, {
        ...queuedMessage,
        kind: QueuedUserMessageKind.LocalPausedAfterEsc,
      });
    }

    if (!changed) {
      return;
    }

    this.queuedMessages = pausedQueue;
    this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  /**
   * Stop halts reconnect delivery too: the rest of a pending-connection flush
   * waits for the user like the daemon's queued remainder does.
   */
  pausePendingConnectionMessages(): void {
    let changed = false;
    for (const [requestId, queuedMessage] of this.queuedMessages.entries()) {
      if (isPendingConnectionMessageKind(queuedMessage.kind)) {
        this.queuedMessages.set(requestId, {
          ...queuedMessage,
          kind: QueuedUserMessageKind.LocalPausedAfterEsc,
        });
        changed = true;
      }
    }
    if (changed) {
      this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
    }
  }

  clearQueue(): void {
    this.queuedMessages.clear();
    this.transportInterruptedQueuedRequestIds.clear();
    this.store.notify(SessionStateEvent.QueuedMessagesUpdated);
  }

  /**
   * Stop's notice. An older daemon's Stop lists no drain, so a replay of the
   * same notice is skipped rather than pausing work queued after that Stop.
   */
  handleQueuedMessagesDiscarded(
    notification: QueuedMessagesDiscardedNotification
  ): void {
    if (!notification.drainedRequestIds) {
      const key = JSON.stringify([
        notification.requestId ?? null,
        notification.text,
      ]);
      if (this.appliedLegacyStopKey === key) return;
      this.appliedLegacyStopKey = key;
    }
    this.pauseDaemonQueuedMessagesAfterEsc({
      handedBackRequestIds: new Set(
        getDiscardedQueuedMessages(notification)
          .map((message) => message.requestId)
          .filter((requestId) => requestId !== undefined)
      ),
      drainedRequestIds:
        notification.drainedRequestIds &&
        new Set(notification.drainedRequestIds),
    });
  }

  handleQueuedMessagesChanged(
    messages: QueuedMessagesChangedNotification['messages']
  ): void {
    this.store.setQueueSnapshot(messages);
  }

  /**
   * The request has ended, so the copy this client would send again goes. A
   * copy the user holds, paused or handed back, stays theirs, and the id
   * stays free for a prompt sent again under it.
   */
  handleUserMessageSettled(requestId: string): void {
    const queued = this.queuedMessages.get(requestId);
    if (queued && isDaemonQueuedMessageKind(queued.kind)) {
      this.clearQueuedMessage(requestId);
    }
  }

  /** Drops what an older daemon's Stop resolved to; see the fields. */
  forgetLegacyStop(): void {
    this.resolvedLegacyHandBack = undefined;
    this.appliedLegacyStopKey = undefined;
  }
}
