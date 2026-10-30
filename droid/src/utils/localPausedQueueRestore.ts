import {
  QueuedUserMessageKind,
  isDaemonQueuedMessageKind,
  type QueuedUserMessageState,
} from '@factory/daemon-sdk';
import { QueuePlacement } from '@factory/droid-sdk-core/protocol/droid';

export function shouldRestoreLocalPausedQueuedHeadAfterInterrupt(
  queuedMessages: Pick<QueuedUserMessageState, 'kind'>[]
): boolean {
  return (
    queuedMessages.some(
      (message) => message.kind === QueuedUserMessageKind.LocalPausedAfterEsc
    ) &&
    !queuedMessages.some((message) => isDaemonQueuedMessageKind(message.kind))
  );
}

export function shouldQueueBehindLocalPausedMessages({
  hasLocalPausedMessages,
  isSlashCommand,
  isRestoredQueuedHeadSubmission,
  isAgentRunning,
  isCancelling,
  queuePlacement,
}: {
  hasLocalPausedMessages: boolean;
  isSlashCommand: boolean;
  isRestoredQueuedHeadSubmission: boolean;
  isAgentRunning: boolean;
  isCancelling: boolean;
  queuePlacement: QueuePlacement;
}): boolean {
  return (
    hasLocalPausedMessages &&
    queuePlacement === QueuePlacement.EndOfLoop &&
    !isSlashCommand &&
    !isRestoredQueuedHeadSubmission &&
    (isAgentRunning || isCancelling)
  );
}

export function shouldArmLocalPausedAutoDrain({
  isRestoredQueuedHeadSubmission,
  hasLocalPausedMessages,
}: {
  isRestoredQueuedHeadSubmission: boolean;
  hasLocalPausedMessages: boolean;
}): boolean {
  return isRestoredQueuedHeadSubmission && hasLocalPausedMessages;
}

// Release the auto-drain FIFO hold once the message turn a drain dispatched has
// actually COMPLETED, rather than after observing a separate busy render. A
// fast/batched turn (Idle->Working->Idle coalesced into one commit) never
// commits a distinct Working render, so a busy-observation heuristic could hold
// forever and starve the following queued entry (VAL-QUEUEUX-002 / VAL-CROSS-010).
// `drainedTurnCompleted` is the completion signal (the daemon reports Idle AND
// the SSM message count advanced past the count captured when the turn was
// dispatched); it also guards against the transient Idle *before* the turn
// starts. Strict FIFO is preserved because the hold only releases once the
// in-flight drained turn has completed (QUEUE-006/007).
export function shouldReleaseAutoDrainHold({
  isSessionIdle,
  drainedTurnCompleted,
  isCancelling,
}: {
  isSessionIdle: boolean;
  drainedTurnCompleted: boolean;
  isCancelling: boolean;
}): boolean {
  return isSessionIdle && drainedTurnCompleted && !isCancelling;
}

export function shouldAutoDrainLocalPausedMessage({
  isAutoDrainArmed,
  isSessionIdle,
  isCancelling,
  hasLocalDeferredMessages,
  hasLocalPausedMessages,
  hasDraftText,
  isQueuedReviewActive,
  isDrainInFlight,
  isAwaitingQueuedTurn,
}: {
  isAutoDrainArmed: boolean;
  isSessionIdle: boolean;
  isCancelling: boolean;
  hasLocalDeferredMessages: boolean;
  hasLocalPausedMessages: boolean;
  hasDraftText: boolean;
  isQueuedReviewActive: boolean;
  isDrainInFlight: boolean;
  isAwaitingQueuedTurn: boolean;
}): boolean {
  return (
    isAutoDrainArmed &&
    isSessionIdle &&
    !isCancelling &&
    !hasLocalDeferredMessages &&
    hasLocalPausedMessages &&
    !hasDraftText &&
    !isQueuedReviewActive &&
    !isDrainInFlight &&
    !isAwaitingQueuedTurn
  );
}
