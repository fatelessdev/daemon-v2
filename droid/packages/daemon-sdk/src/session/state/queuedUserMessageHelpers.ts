import { QueuePlacement } from '@factory/droid-sdk-core/protocol/droid';

import { QueuedUserMessageDisplayGroup, QueuedUserMessageKind } from './enums';

interface QueuedUserMessageKindMetadata {
  daemonBacked?: boolean;
  pendingConnection?: boolean;
  reviewable?: boolean;
  displayGroup: QueuedUserMessageDisplayGroup;
  reviewPriority?: number;
}

const QUEUED_MESSAGE_KIND_METADATA: Record<
  QueuedUserMessageKind,
  QueuedUserMessageKindMetadata
> = {
  [QueuedUserMessageKind.LocalDeferredAfterEsc]: {
    displayGroup: QueuedUserMessageDisplayGroup.Steering,
  },
  [QueuedUserMessageKind.LocalPausedAfterEsc]: {
    reviewable: true,
    displayGroup: QueuedUserMessageDisplayGroup.Queued,
    reviewPriority: 1,
  },
  [QueuedUserMessageKind.DaemonQueuedDiscardable]: {
    daemonBacked: true,
    reviewable: true,
    displayGroup: QueuedUserMessageDisplayGroup.Steering,
    reviewPriority: 0,
  },
  [QueuedUserMessageKind.DaemonQueuedEndOfLoop]: {
    daemonBacked: true,
    reviewable: true,
    displayGroup: QueuedUserMessageDisplayGroup.Queued,
    reviewPriority: 1,
  },
  [QueuedUserMessageKind.LocalDeferredDuringManualCompaction]: {
    displayGroup: QueuedUserMessageDisplayGroup.Queued,
  },
  [QueuedUserMessageKind.LocalPendingConnection]: {
    pendingConnection: true,
    displayGroup: QueuedUserMessageDisplayGroup.Steering,
  },
  [QueuedUserMessageKind.LocalPendingConnectionEndOfLoop]: {
    pendingConnection: true,
    displayGroup: QueuedUserMessageDisplayGroup.Queued,
  },
};

export function isDaemonQueuedMessageKind(
  kind: QueuedUserMessageKind
): boolean {
  return QUEUED_MESSAGE_KIND_METADATA[kind].daemonBacked === true;
}

/** Whether the entry waits for the client to send it once its session is ready. */
export function isPendingConnectionMessageKind(
  kind: QueuedUserMessageKind
): boolean {
  return QUEUED_MESSAGE_KIND_METADATA[kind].pendingConnection === true;
}

export function isReviewableQueuedMessageKind(
  kind: QueuedUserMessageKind
): boolean {
  return QUEUED_MESSAGE_KIND_METADATA[kind].reviewable === true;
}

export function getQueuedUserMessageDisplayGroup(
  kind: QueuedUserMessageKind
): QueuedUserMessageDisplayGroup {
  return QUEUED_MESSAGE_KIND_METADATA[kind].displayGroup;
}

export function getQueuedUserMessageReviewPriority(
  kind: QueuedUserMessageKind
): number | null {
  return QUEUED_MESSAGE_KIND_METADATA[kind].reviewPriority ?? null;
}

export function getQueuedUserMessageKindForQueuePlacement(
  queuePlacement?: QueuePlacement
): QueuedUserMessageKind {
  return queuePlacement === QueuePlacement.EndOfLoop
    ? QueuedUserMessageKind.DaemonQueuedEndOfLoop
    : QueuedUserMessageKind.DaemonQueuedDiscardable;
}

/** The kind of an entry that waits for its session, by where it is sent. */
export function getPendingConnectionMessageKindForQueuePlacement(
  queuePlacement?: QueuePlacement
): QueuedUserMessageKind {
  return queuePlacement === QueuePlacement.EndOfLoop
    ? QueuedUserMessageKind.LocalPendingConnectionEndOfLoop
    : QueuedUserMessageKind.LocalPendingConnection;
}
