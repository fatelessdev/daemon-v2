import {
  SYSTEM_REMINDER_END,
  SYSTEM_REMINDER_START,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  SessionOrigin,
  type SessionTag,
} from '@factory/droid-sdk-core/protocol/session';
import {
  ContentBlock,
  DocumentSource,
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageVisibility,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { buildUserMessageContentBlocks } from '@factory/utils/messages';
import { hasSubagentSessionTag } from '@factory/utils/session';

import type {
  AttachedImagePath,
  QueuedUserMessageInjection,
  QueuedUserMessageInjectionParams,
} from '@/core/types';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { convertAttachmentsToBase64Images } from '@/exec/imageAttachments';
import { STEERING_CONTINUITY_REMINDER } from '@/hooks/constants';
import { MessageRole } from '@/hooks/enums';
import { consumeCancelledSessionTurnDelivery } from '@/services/daemon/sessionTurnDelivery';
import { getSessionService } from '@/services/SessionService';
import type { ImageAttachment, UserMessageContentBlock } from '@/types/types';
import { persistLlmOnlyReminder } from '@/utils/messages/persistSystem';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';
import { generateUUID } from '@/utils/uuid';

function mergeUserMessageSourceForTurn(
  current: SessionOrigin | undefined,
  next: SessionOrigin | undefined
): SessionOrigin | undefined {
  if (!next) return current;
  if (!current || current === next) return next;
  if (current === SessionOrigin.Slack) return next;
  if (next === SessionOrigin.Slack) return current;
  return next;
}

const ATTACHED_IMAGE_PATHS_HEADER = 'Attached image local file paths:';
const ATTACHED_IMAGE_PATHS_START = new RegExp(
  `${SYSTEM_REMINDER_START}\\s*${ATTACHED_IMAGE_PATHS_HEADER}`
);
const ATTACHED_IMAGE_PATH_LINE = /^- Image (\d+): (.+)$/gm;

function buildAttachedImagePathReminder(
  images: ImageAttachment[] | undefined,
  sessionTags: SessionTag[] | undefined
): string | null {
  // Subagents cannot spawn further Task subagents, so the path hint is noise.
  if (hasSubagentSessionTag(sessionTags)) {
    return null;
  }

  const imagePathLines =
    images
      ?.map((image, index) => ({
        label: image.displayIndex ?? index + 1,
        imagePath: image.path.trim(),
      }))
      .filter((image) => image.imagePath.length > 0)
      .map((image) => `- Image ${image.label}: ${image.imagePath}`) ?? [];

  if (imagePathLines.length === 0) {
    return null;
  }

  return wrapInSystemReminder(
    [
      ATTACHED_IMAGE_PATHS_HEADER,
      ...imagePathLines,
      '',
      'These are temporary copies: droid may delete them when it exits or after about two days, so they may be gone after a restart or resume. If the user wants to keep an image, or the task needs the file beyond this session (for example, adding it to the repo), copy it to a lasting location.',
      'If you launch a Task subagent for which an attached image is relevant, pass the path(s) via the Task tool `image_paths` field, not base64 data or image contents.',
    ].join('\n')
  );
}

/**
 * The images listed in a text block's attached image paths reminder, as
 * {@link buildAttachedImagePathReminder} writes it, or undefined when the
 * block has none. Only a system reminder that opens with the header counts,
 * so text quoting the header is not mistaken for one.
 */
export function parseAttachedImagePathReminder(
  text: string
): AttachedImagePath[] | undefined {
  const start = ATTACHED_IMAGE_PATHS_START.exec(text);
  if (!start) return undefined;
  const rest = text.slice(start.index + start[0].length);
  const end = rest.indexOf(SYSTEM_REMINDER_END);
  return [
    ...(end === -1 ? rest : rest.slice(0, end)).matchAll(
      ATTACHED_IMAGE_PATH_LINE
    ),
  ].map((match) => ({ label: Number(match[1]), path: match[2].trim() }));
}

/**
 * Assembles a user message's content blocks from text, structured content, and
 * attachments, appending the local image-path reminder when images are
 * attached. Used for both the submitted message and every queued message so
 * the two paths cannot drift in how attachments reach the model.
 */
export function buildUserMessageContentWithAttachedImageReminder({
  text,
  content,
  images,
  files,
  sessionTags,
  trimText = false,
  includeEmptyText = false,
}: {
  text?: string;
  content?: UserMessageContentBlock[];
  images?: ImageAttachment[];
  files?: DocumentSource[];
  sessionTags?: SessionTag[];
  trimText?: boolean;
  includeEmptyText?: boolean;
}): ContentBlock[] {
  if (content?.length) {
    return buildUserMessageContentBlocks({
      content,
      files,
      includeEmptyText: false,
    });
  }
  const contentBlocks = buildUserMessageContentBlocks({
    images: convertAttachmentsToBase64Images(images),
    files,
    includeEmptyText: false,
  });
  const attachedImagePathReminder = buildAttachedImagePathReminder(
    images,
    sessionTags
  );
  if (attachedImagePathReminder) {
    contentBlocks.push({
      type: MessageContentBlockType.Text,
      text: attachedImagePathReminder,
    });
  }

  contentBlocks.push(
    ...buildUserMessageContentBlocks({
      text,
      trimText,
      includeEmptyText,
    })
  );

  return contentBlocks;
}

/**
 * Folds already-drained queued messages into the active turn: persists each
 * one, adds it to conversation history as a separate message that keeps its
 * own id, role, and visibility, publishes it, and appends the steering
 * continuity reminder when any visible user steering was delivered. A message
 * `admitUserMessage` refuses never reaches the transcript or the turn.
 *
 * Each message reaches history as soon as it is persisted, not after the whole
 * drain: a later append that fails would otherwise leave it in the transcript
 * but not in history, and the retry, finding it persisted, would settle its
 * delivery without the model ever receiving it.
 *
 * The caller owns draining and decides when this boundary is safe; this
 * function never reads the queue.
 */
export async function injectQueuedUserMessages({
  drained,
  sessionId,
  userMessageSource,
  compactionSummaryId,
  updateAction,
  onCoalescedUserMessagePersisted,
  admitUserMessage,
}: QueuedUserMessageInjectionParams): Promise<QueuedUserMessageInjection> {
  const sessionService = getSessionService();
  let injected = false;
  let visibleSteeringDrained = false;
  let mergedUserMessageSource = userMessageSource;

  for (const {
    text,
    content: pendingContent,
    images: pendingImages,
    files: pendingFiles,
    messageId: drainedMessageId,
    role: drainedRole,
    visibility: drainedVisibility,
    requestId: drainedRequestId,
    userMessageSource: drainedUserMessageSource,
    sender: drainedSender,
    author: drainedAuthor,
  } of drained) {
    if (
      drainedMessageId &&
      consumeCancelledSessionTurnDelivery({
        sessionId,
        messageId: drainedMessageId,
      })
    ) {
      continue;
    }
    // A stable delivery id already in the transcript was admitted by an
    // earlier turn whose outcome never became durable, so its publisher sent
    // it again. It counts as coalesced into this turn, so the outcome this
    // turn writes settles the publisher, but it is not persisted again.
    if (
      drainedMessageId &&
      sessionService.hasPersistedMessage(drainedMessageId)
    ) {
      onCoalescedUserMessagePersisted?.(drainedMessageId);
      continue;
    }
    const contentBlocks = buildUserMessageContentWithAttachedImageReminder({
      text,
      content: pendingContent,
      images: pendingImages,
      files: pendingFiles,
      sessionTags: sessionService.getCurrentSessionTags(),
      trimText: true,
      includeEmptyText: false,
    });
    const queuedMessageId = drainedMessageId ?? generateUUID();
    const queuedMessageRole = drainedRole ?? MessageRole.User;
    const drainedMessage: FactoryDroidMessage = {
      id: queuedMessageId,
      role: queuedMessageRole,
      content: contentBlocks,
      createdAt: Date.now(),
      updatedAt: Date.now(),
      interactionMode: sessionService.getInteractionMode(),
      ...(drainedVisibility && { visibility: drainedVisibility }),
      ...(drainedUserMessageSource
        ? { userMessageSource: drainedUserMessageSource }
        : {}),
      ...(drainedSender ? { sender: drainedSender } : {}),
      ...(drainedAuthor ? { author: drainedAuthor } : {}),
    };
    if (!(await admitUserMessage(drainedMessage, drainedRequestId))) {
      continue;
    }
    mergedUserMessageSource = mergeUserMessageSourceForTurn(
      mergedUserMessageSource,
      drainedUserMessageSource
    );
    if (contentBlocks.length === 0) {
      continue;
    }
    const drainedParentId = sessionService.getParentMessageId() ?? undefined;

    // A queued message must be durable before it is published or added to
    // the in-memory context. Otherwise a failed append can still look
    // accepted and be lost on process restart.
    await sessionService.appendMessage(drainedMessage, {
      compactionSummaryId,
      requestId: drainedRequestId,
      isUserSubmission: drainedUserMessageSource !== undefined,
    });
    updateAction({
      type: 'ADD_USER_MESSAGE',
      content: contentBlocks,
      id: queuedMessageId,
      role: queuedMessageRole,
      ...(drainedVisibility && { visibility: drainedVisibility }),
      ...(drainedSender ? { sender: drainedSender } : {}),
      ...(drainedAuthor ? { author: drainedAuthor } : {}),
    });
    injected = true;
    if (
      queuedMessageRole === MessageRole.User &&
      (drainedVisibility === undefined ||
        drainedVisibility === MessageVisibility.Both)
    ) {
      visibleSteeringDrained = true;
    }
    agentEventBus.emit(AgentEvent.UserMessage, {
      message: { ...drainedMessage, parentId: drainedParentId },
      sessionId,
      requestId: drainedRequestId,
    });
    onCoalescedUserMessagePersisted?.(queuedMessageId);
  }

  if (visibleSteeringDrained) {
    await persistLlmOnlyReminder(
      updateAction,
      wrapInSystemReminder(STEERING_CONTINUITY_REMINDER),
      { compactionSummaryId }
    );
  }

  return {
    injected,
    userMessageSource: mergedUserMessageSource,
  };
}
