import {
  QueuePlacement,
  type AddUserMessageParams as AddUserMessageRequestParams,
  type LoadSessionResult,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  DocumentSourceType,
  type ContentBlock,
  type DocumentBlock,
  type FactoryDroidMessage,
  type ImageBlock,
  type TextBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { buildUserMessageContentBlocks, logInfo, logWarn } from '../deps';
import { QueuedUserMessageKind } from './state/enums';
import {
  getQueuedUserMessageKindForQueuePlacement,
  isDaemonQueuedMessageKind,
  pickQueuedRequestFields,
} from './state/queuedUserMessageHelpers';
import { isSubmittedUserMessage } from './state/SessionStore';

import type { IDaemonClient } from '../types';
import type { SessionStateManager } from './state/SessionStateManager';
import type { QueuedUserMessageState } from './state/types';

const utf8Encoder = new TextEncoder();

function getSendableContentFromBlocks(content: ContentBlock[]): {
  text: string;
  images: ImageBlock[];
  files: DocumentBlock[];
  orderedContent: Array<TextBlock | ImageBlock>;
} {
  const images: ImageBlock[] = [];
  const files: DocumentBlock[] = [];
  const textBlocks: string[] = [];
  const orderedContent: Array<TextBlock | ImageBlock> = [];

  for (const block of content) {
    if (block.type === MessageContentBlockType.Image) {
      images.push(block);
      orderedContent.push(block);
    } else if (block.type === MessageContentBlockType.Document) {
      files.push(block);
    } else if (block.type === MessageContentBlockType.Text) {
      textBlocks.push(block.text);
      orderedContent.push(block);
    }
  }

  return {
    text: textBlocks.join('\n').trim(),
    images,
    files,
    orderedContent,
  };
}

function getQueuePlacementForQueuedMessageKind(
  kind: QueuedUserMessageKind
): QueuePlacement {
  return kind === QueuedUserMessageKind.DaemonQueuedEndOfLoop
    ? QueuePlacement.EndOfLoop
    : QueuePlacement.EndOfTurn;
}

function attachmentPayloadBytes(block: ImageBlock | DocumentBlock): number {
  return (
    block.elided?.bytes ?? utf8Encoder.encode(block.source.data).byteLength
  );
}

/**
 * A display-projected transcript empties large attachments and keeps only
 * their payload size, so an elided side matches on size alone. The text,
 * media type, and createdAt checks around it still have to agree.
 */
function attachmentDataMatches(
  left: ImageBlock | DocumentBlock,
  right: ImageBlock | DocumentBlock
): boolean {
  return left.elided || right.elided
    ? attachmentPayloadBytes(left) === attachmentPayloadBytes(right)
    : left.source.data === right.source.data;
}

function documentBlocksMatch(left: DocumentBlock, right: DocumentBlock) {
  const leftSource = left.source;
  const rightSource = right.source;
  if (
    leftSource.type !== rightSource.type ||
    leftSource.mediaType !== rightSource.mediaType ||
    !attachmentDataMatches(left, right)
  ) {
    return false;
  }

  if (
    leftSource.type === DocumentSourceType.Base64 &&
    rightSource.type === DocumentSourceType.Base64
  ) {
    return (
      leftSource.name === rightSource.name &&
      leftSource.parsedData === rightSource.parsedData &&
      leftSource.path === rightSource.path
    );
  }

  if (
    leftSource.type === DocumentSourceType.Text &&
    rightSource.type === DocumentSourceType.Text
  ) {
    return (
      leftSource.name === rightSource.name &&
      leftSource.mime === rightSource.mime
    );
  }

  return false;
}

function imageBlocksMatch(left: ImageBlock, right: ImageBlock) {
  return (
    left.source.type === right.source.type &&
    left.source.mediaType === right.source.mediaType &&
    attachmentDataMatches(left, right)
  );
}

function arrayItemsMatch<T>(
  left: T[],
  right: T[],
  matches: (leftItem: T, rightItem: T) => boolean
) {
  return (
    left.length === right.length &&
    left.every((leftItem, index) => {
      const rightItem = right[index];
      return rightItem !== undefined && matches(leftItem, rightItem);
    })
  );
}

function orderedContentBlocksMatch(
  left: Array<TextBlock | ImageBlock>,
  right: Array<TextBlock | ImageBlock>
): boolean {
  return arrayItemsMatch(left, right, (leftBlock, rightBlock) => {
    if (leftBlock.type !== rightBlock.type) return false;
    if (
      leftBlock.type === MessageContentBlockType.Text &&
      rightBlock.type === MessageContentBlockType.Text
    ) {
      return leftBlock.text === rightBlock.text;
    }
    if (
      leftBlock.type === MessageContentBlockType.Image &&
      rightBlock.type === MessageContentBlockType.Image
    ) {
      return (
        imageBlocksMatch(leftBlock, rightBlock) &&
        leftBlock.generated === rightBlock.generated
      );
    }
    return false;
  });
}

function hasCanonicalFallbackOrder(
  content: ReturnType<typeof getSendableContentFromBlocks>
): boolean {
  const fallbackContent: Array<TextBlock | ImageBlock> = [
    ...content.images.map(({ source, elided }): ImageBlock => ({
      type: MessageContentBlockType.Image,
      source,
      ...(elided && { elided }),
    })),
  ];
  if (content.text) {
    fallbackContent.push({
      type: MessageContentBlockType.Text,
      text: content.text,
    });
  }
  return orderedContentBlocksMatch(content.orderedContent, fallbackContent);
}

function sendableContentMatches(
  left: ReturnType<typeof getSendableContentFromBlocks>,
  right: ReturnType<typeof getSendableContentFromBlocks>
) {
  const fallbackFieldsMatch =
    left.text === right.text &&
    arrayItemsMatch(left.images, right.images, imageBlocksMatch) &&
    arrayItemsMatch(left.files, right.files, documentBlocksMatch);
  if (!fallbackFieldsMatch) return false;
  if (left.files.length > 0 || right.files.length > 0) return true;
  return (
    (hasCanonicalFallbackOrder(left) && hasCanonicalFallbackOrder(right)) ||
    orderedContentBlocksMatch(left.orderedContent, right.orderedContent)
  );
}

function buildStaleQueuedMessageResubmitParams(
  message: QueuedUserMessageState
): AddUserMessageRequestParams {
  const content = getSendableContentFromBlocks(message.content);

  return {
    text: content.text,
    ...(content.files.length === 0 && !hasCanonicalFallbackOrder(content)
      ? { content: content.orderedContent }
      : {}),
    ...(content.images.length > 0
      ? { images: content.images.map((block) => block.source) }
      : {}),
    ...(content.files.length > 0
      ? { files: content.files.map((block) => block.source) }
      : {}),
    queuePlacement: getQueuePlacementForQueuedMessageKind(message.kind),
    ...pickQueuedRequestFields(message),
  };
}

function loadedTranscriptHasDeliveredQueuedMessage(params: {
  loadedMessages: FactoryDroidMessage[];
  queuedMessage: QueuedUserMessageState;
}): boolean {
  const queuedContent = getSendableContentFromBlocks(
    params.queuedMessage.content
  );
  if (
    !queuedContent.text &&
    queuedContent.images.length === 0 &&
    queuedContent.files.length === 0
  ) {
    return false;
  }

  return params.loadedMessages.some((message) => {
    if (!isSubmittedUserMessage(message)) {
      return false;
    }

    if (message.id === params.queuedMessage.requestId) {
      return true;
    }

    if (message.createdAt < params.queuedMessage.createdAt) {
      return false;
    }

    return sendableContentMatches(
      getSendableContentFromBlocks(message.content),
      queuedContent
    );
  });
}

/**
 * Replaces the session's daemon-held queue with what the load reports, and
 * returns the entries the daemon no longer holds, for
 * {@link resubmitQueuedMessages} to send again.
 */
export function reconcileQueuedMessagesAfterLoad(params: {
  result: LoadSessionResult;
  sessionId: string;
  sessionManager: SessionStateManager;
  // Captured when `result` arrived. Marks added later come from a close newer
  // than this snapshot, so `result` cannot tell whether the daemon drained
  // those entries.
  transportInterruptedRequestIds: ReadonlySet<string>;
  transportClosedSinceResult: boolean;
}): QueuedUserMessageState[] {
  const {
    result,
    sessionId,
    sessionManager,
    transportInterruptedRequestIds,
    transportClosedSinceResult,
  } = params;

  const previousDaemonQueuedMessages = sessionManager
    .getQueuedMessages()
    .filter((message) => isDaemonQueuedMessageKind(message.kind));
  const restoredDaemonQueuedMessages = (result.queuedMessages ?? [])
    // A peer session's message waits in the same runner queue as the user's
    // own, but it is the peer's to deliver: keeping it out of the user's
    // queue is what stops it from being shown, re-sent, or cleared as the
    // user's.
    .filter((queuedMsg) => queuedMsg.sender === undefined)
    .map((queuedMsg): QueuedUserMessageState => {
      const content = buildUserMessageContentBlocks({
        text: queuedMsg.text,
        content: queuedMsg.content,
        images: queuedMsg.images,
        files: queuedMsg.files,
      });

      return {
        requestId: queuedMsg.requestId,
        content,
        kind: getQueuedUserMessageKindForQueuePlacement(
          queuedMsg.queuePlacement
        ),
        createdAt: Date.now(),
        ...pickQueuedRequestFields(queuedMsg),
        loaded: queuedMsg.author ? { author: queuedMsg.author } : {},
      };
    });
  const restoredRequestIds = new Set(
    restoredDaemonQueuedMessages.map((message) => message.requestId)
  );
  const admittedRequestIds =
    result.pendingMessageRequestIds === undefined
      ? undefined
      : new Set(result.pendingMessageRequestIds);
  const retainedDrainedMessages: QueuedUserMessageState[] = [];
  const messagesToResubmit: QueuedUserMessageState[] = [];

  for (const queuedMessage of previousDaemonQueuedMessages) {
    if (restoredRequestIds.has(queuedMessage.requestId)) {
      continue;
    }

    // Another member's entry the daemon no longer holds is theirs to resend.
    if (!sessionManager.isOwnQueuedMessage(queuedMessage)) {
      continue;
    }

    if (
      loadedTranscriptHasDeliveredQueuedMessage({
        loadedMessages: result.session.messages,
        queuedMessage,
      })
    ) {
      continue;
    }

    if (transportInterruptedRequestIds.has(queuedMessage.requestId)) {
      // The daemon may have drained or deleted this entry while the transport
      // was down, so its queue is authoritative: keep the entry only if the
      // daemon explicitly reports it as admitted, and never resubmit it.
      if (admittedRequestIds?.has(queuedMessage.requestId)) {
        retainedDrainedMessages.push(queuedMessage);
      }
      continue;
    }

    // Older remote runners report only loop activity. New runners identify
    // ownership directly, even when pending-tool replay is already running.
    if (
      admittedRequestIds?.has(queuedMessage.requestId) ??
      result.isAgentLoopInProgress
    ) {
      retainedDrainedMessages.push(queuedMessage);
      continue;
    }

    messagesToResubmit.push(queuedMessage);
  }

  sessionManager.replaceDaemonQueuedMessages([
    ...restoredDaemonQueuedMessages,
    ...retainedDrainedMessages,
    // An enqueue acknowledgement is not delivery; CREATE_MESSAGE clears these.
    ...messagesToResubmit,
  ]);
  if (transportClosedSinceResult) {
    // The daemon may drain these during the newer outage, which `result`
    // predates, so leave them for the next load to reconcile. A failed
    // resubmit turns its entry local, so the mark no longer applies.
    sessionManager.markDaemonQueuedMessagesTransportInterrupted();
  }
  if (restoredDaemonQueuedMessages.length > 0) {
    logInfo('[Daemon] Restored queued messages on load', {
      sessionId,
      count: restoredDaemonQueuedMessages.length,
    });
  }

  return messagesToResubmit;
}

/** Sends again the queued messages a load found the daemon no longer holds. */
export async function resubmitQueuedMessages(params: {
  daemonClient: IDaemonClient;
  sessionId: string;
  sessionManager: SessionStateManager;
  queuedMessages: QueuedUserMessageState[];
  // The load's liveness check: no resubmit result or failure outlives its end.
  live: <T>(value: T) => T;
}): Promise<void> {
  const { daemonClient, sessionId, sessionManager, queuedMessages, live } =
    params;
  const failedResubmits: QueuedUserMessageState[] = [];

  for (const { requestId } of queuedMessages) {
    // A send awaits, and meanwhile a delete, a Stop or the stored prompt can
    // end or pause a later entry, so each send takes what the queue holds now.
    const queuedMessage = sessionManager.getQueuedMessage(requestId);
    if (!queuedMessage || !isDaemonQueuedMessageKind(queuedMessage.kind)) {
      continue;
    }
    try {
      const resubmit = daemonClient.addUserMessageWithoutSessionLoadGuard(
        {
          ...buildStaleQueuedMessageResubmitParams(queuedMessage),
          sessionId,
        },
        queuedMessage.requestId
      );
      live(await resubmit);
      logInfo('[Daemon] Re-submitted stale queued message', {
        sessionId,
        requestId: queuedMessage.requestId,
      });
    } catch (error) {
      live(undefined);
      failedResubmits.push({
        ...queuedMessage,
        kind: QueuedUserMessageKind.LocalPausedAfterEsc,
      });
      logWarn('[Daemon] Failed to re-submit stale queued message', {
        sessionId,
        requestId: queuedMessage.requestId,
        cause: error,
      });
    }
  }

  if (failedResubmits.length > 0) {
    // Delivery can arrive while later resubmissions are still pending.
    sessionManager.restoreQueuedMessagesToFront(
      failedResubmits.filter(
        (message) => sessionManager.getQueuedMessage(message.requestId) !== null
      )
    );
  }
}
