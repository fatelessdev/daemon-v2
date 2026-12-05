import {
  AddUserMessageRequestParamsSchema,
  QueuePlacement,
  type LoadSessionResult,
} from '@factory/droid-sdk-core/protocol/droid';

import { QUEUED_REQUEST_FIELD_NAMES } from './constants';
import { QueuedUserMessageDisplayGroup, QueuedUserMessageKind } from './enums';

import type {
  QueuedMessageViewer,
  QueuedRequestFields,
  QueuedUserMessageState,
  SessionQueueSnapshotState,
  SharedQueueEntry,
} from './types';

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

/**
 * The request fields a queue entry keeps, each read from a request, an
 * entry or a load's record through the request's own schema. The entry gets
 * values of its own, so nothing the source's owner does to it later reaches
 * the entry, and a field that is not the request's shape is left out: a
 * load can report a thread on a doc kind this client cannot send.
 */
export function pickQueuedRequestFields(
  source: Pick<
    NonNullable<LoadSessionResult['queuedMessages']>[number],
    keyof QueuedRequestFields
  >
): QueuedRequestFields {
  const kept: QueuedRequestFields = {};
  for (const name of QUEUED_REQUEST_FIELD_NAMES) {
    const { data } = AddUserMessageRequestParamsSchema.shape[name].safeParse(
      source[name]
    );
    if (data !== undefined) Object.assign(kept, { [name]: data });
  }
  return kept;
}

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

/**
 * The user id of the member who queued `message`: the viewer for an entry
 * this client queued, the loaded author otherwise, or the session's creator
 * for a loaded entry nobody signed.
 */
export function getQueuedUserMessageAuthorId(
  message: Pick<QueuedUserMessageState, 'loaded'>,
  viewer: QueuedMessageViewer
): string {
  if (!message.loaded) return viewer.userId;
  return message.loaded.author?.userId ?? viewer.creatorUserId;
}

/**
 * Whether `viewer` queued `message`, so it is theirs to send, edit, remove,
 * or get back. Without a viewer (any session that is not shared) every entry
 * is the client's own.
 */
export function isOwnQueuedUserMessage(
  message: Pick<QueuedUserMessageState, 'loaded'>,
  viewer: QueuedMessageViewer | undefined
): boolean {
  return (
    viewer === undefined ||
    getQueuedUserMessageAuthorId(message, viewer) === viewer.userId
  );
}

/**
 * The queue as every member sees it: the session's order from its snapshot,
 * with this client's entry beside the snapshot item when it holds one, since
 * only the entry has the attachments. Entries the session does not list
 * follow when they are this client's alone: waiting for a connection,
 * paused, or queued after the snapshot arrived. A daemon-backed entry the
 * snapshot no longer lists was sent or removed elsewhere. Without a
 * snapshot, only this client's entries.
 */
export function mergeQueueSnapshot(
  localEntries: readonly QueuedUserMessageState[],
  snapshot: SessionQueueSnapshotState | null
): SharedQueueEntry[] {
  if (!snapshot) return localEntries.map((local) => ({ local }));
  const localById = new Map(
    localEntries.map((local) => [local.requestId, local])
  );
  const listed = new Set<string>();
  const entries: SharedQueueEntry[] = [];
  for (const item of snapshot.messages) {
    listed.add(item.requestId);
    const local = localById.get(item.requestId);
    entries.push(local ? { local, snapshot: item } : { snapshot: item });
  }
  for (const local of localEntries) {
    if (
      !listed.has(local.requestId) &&
      (!isDaemonQueuedMessageKind(local.kind) ||
        local.createdAt >= snapshot.receivedAtMs)
    ) {
      entries.push({ local });
    }
  }
  return entries;
}
/** The kind of an entry that waits for its session, by where it is sent. */
export function getPendingConnectionMessageKindForQueuePlacement(
  queuePlacement?: QueuePlacement
): QueuedUserMessageKind {
  return queuePlacement === QueuePlacement.EndOfLoop
    ? QueuedUserMessageKind.LocalPendingConnectionEndOfLoop
    : QueuedUserMessageKind.LocalPendingConnection;
}
