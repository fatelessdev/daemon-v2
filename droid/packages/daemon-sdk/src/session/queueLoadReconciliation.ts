import {
  QueuePlacement,
  type AddUserMessageParams as AddUserMessageRequestParams,
  type LoadSessionResult,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
  DocumentSourceType,
  type Base64ImageSource,
  type ContentBlock,
  type DocumentSource,
  type FactoryDroidMessage,
  type ImageBlock,
  type TextBlock,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import { buildUserMessageContentBlocks, logInfo, logWarn } from '../deps';
import { QueuedUserMessageKind } from './state/enums';
import {
  getQueuedUserMessageKindForQueuePlacement,
  isDaemonQueuedMessageKind,
} from './state/queuedUserMessageHelpers';

import type { IDaemonClient } from '../types';
import type { SessionStateManager } from './state/SessionStateManager';
import type { QueuedUserMessageState } from './state/types';

function getSendableContentFromBlocks(content: ContentBlock[]): {
  text: string;
  images: Base64ImageSource[];
  files: DocumentSource[];
  orderedContent: Array<TextBlock | ImageBlock>;
} {
  const images: Base64ImageSource[] = [];
  const files: DocumentSource[] = [];
  const textBlocks: string[] = [];
  const orderedContent: Array<TextBlock | ImageBlock> = [];

  for (const block of content) {
    if (block.type === MessageContentBlockType.Image) {
      images.push(block.source);
      orderedContent.push(block);
    } else if (block.type === MessageContentBlockType.Document) {
      files.push(block.source);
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

function documentSourcesMatch(left: DocumentSource, right: DocumentSource) {
  if (left.type !== right.type || left.mediaType !== right.mediaType) {
    return false;
  }

  if (
    left.type === DocumentSourceType.Base64 &&
    right.type === DocumentSourceType.Base64
  ) {
    return (
      left.data === right.data &&
      left.name === right.name &&
      left.parsedData === right.parsedData &&
      left.path === right.path
    );
  }

  if (
    left.type === DocumentSourceType.Text &&
    right.type === DocumentSourceType.Text
  ) {
    return (
      left.data === right.data &&
      left.name === right.name &&
      left.mime === right.mime
    );
  }

  return false;
}

function imageSourcesMatch(left: Base64ImageSource, right: Base64ImageSource) {
  return (
    left.type === right.type &&
    left.data === right.data &&
    left.mediaType === right.mediaType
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
        imageSourcesMatch(leftBlock.source, rightBlock.source) &&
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
    ...content.images.map((source): ImageBlock => ({
      type: MessageContentBlockType.Image,
      source,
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
    arrayItemsMatch(left.images, right.images, imageSourcesMatch) &&
    arrayItemsMatch(left.files, right.files, documentSourcesMatch);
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
    ...(content.images.length > 0 ? { images: content.images } : {}),
    ...(content.files.length > 0 ? { files: content.files } : {}),
    queuePlacement: getQueuePlacementForQueuedMessageKind(message.kind),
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
    if (message.role !== MessageRole.User) {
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

export async function reconcileQueuedMessagesAfterLoad(params: {
  daemonClient: IDaemonClient;
  result: LoadSessionResult;
  sessionId: string;
  sessionManager: SessionStateManager | undefined;
  // Captured when `result` arrived. Marks added later come from a close newer
  // than this snapshot, so `result` cannot tell whether the daemon drained
  // those entries.
  transportInterruptedRequestIds: ReadonlySet<string>;
  transportClosedSinceResult: boolean;
}): Promise<void> {
  const {
    daemonClient,
    result,
    sessionId,
    sessionManager,
    transportInterruptedRequestIds,
    transportClosedSinceResult,
  } = params;
  if (!sessionManager) {
    return;
  }

  const previousDaemonQueuedMessages = sessionManager
    .getQueuedMessages()
    .filter((message) => isDaemonQueuedMessageKind(message.kind));
  const restoredDaemonQueuedMessages = (result.queuedMessages ?? [])
    // A peer session's message waits in the same runner queue as the user's
    // own, but it is the peer's to deliver: keeping it out of the user's
    // queue is what stops it from being shown, re-sent, or cleared as the
    // user's.
    .filter((queuedMsg) => queuedMsg.sender === undefined)
    .map((queuedMsg) => {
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
    // resubmit below turns its entry local, so the mark no longer applies.
    sessionManager.markDaemonQueuedMessagesTransportInterrupted();
  }

  if (restoredDaemonQueuedMessages.length > 0) {
    logInfo('[Daemon] Restored queued messages on load', {
      sessionId,
      count: restoredDaemonQueuedMessages.length,
    });
  }

  const failedResubmits: QueuedUserMessageState[] = [];

  for (const queuedMessage of messagesToResubmit) {
    try {
      await daemonClient.addUserMessageWithoutSessionLoadGuard(
        {
          ...buildStaleQueuedMessageResubmitParams(queuedMessage),
          sessionId,
        },
        queuedMessage.requestId
      );
      logInfo('[Daemon] Re-submitted stale queued message', {
        sessionId,
        requestId: queuedMessage.requestId,
      });
    } catch (error) {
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
