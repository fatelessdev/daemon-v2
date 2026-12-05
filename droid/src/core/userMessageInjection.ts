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
  type MessageAuthor,
  MessageContentBlockType,
  type MessageMention,
  MessageVisibility,
  sanitizeMessageMentions,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { logWarn } from '@factory/logging';
import { buildUserMessageContentBlocks } from '@factory/utils/messages';
import { hasSubagentSessionTag } from '@factory/utils/session';

import { SubmittedMessageNotSavedError } from '@/core/errors';
import type {
  AttachedImagePath,
  QueuedUserMessageInjection,
  QueuedUserMessageInjectionParams,
} from '@/core/types';
import { AgentEvent, agentEventBus } from '@/events/AgentEventBus';
import { convertAttachmentsToBase64Images } from '@/exec/imageAttachments';
import { STEERING_CONTINUITY_REMINDER } from '@/hooks/constants';
import { HookEventName, MessageRole } from '@/hooks/enums';
import type { StateAction } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { isAskUserAnswerRecord } from '@/services/askUser/queuedAskUser';
import { consumeCancelledSessionTurnDelivery } from '@/services/daemon/sessionTurnDelivery';
import { getMessageReminders } from '@/services/mission-v2/messages';
import { getSessionService } from '@/services/SessionService';
import type { ImageAttachment, UserMessageContentBlock } from '@/types/types';
import { HarnessReminder } from '@/utils/messages/enums';
import {
  buildLlmOnlyReminder,
  persistLlmOnlyReminder,
} from '@/utils/messages/persistSystem';
import { planHookContextRowId } from '@/utils/messageUtils';
import { wrapInSystemReminder } from '@/utils/systemReminderUtils';
import { generateUUID } from '@/utils/uuid';

/**
 * How strongly a source claims the turn it joins. The turn's source decides
 * which surface its replies are delivered to, so a machine-started prompt (a
 * loop tick, scheduled run, readiness or wiki job) never takes a turn from
 * the person it answers, and Slack, the delegation default, yields to any
 * other surface. Between equal ranks the later message wins.
 */
const TURN_SOURCE_RANK: Record<SessionOrigin, number> = {
  [SessionOrigin.Automation]: 0,
  [SessionOrigin.ReadinessRemediation]: 0,
  [SessionOrigin.ReadinessEvaluation]: 0,
  [SessionOrigin.WikiGeneration]: 0,
  [SessionOrigin.WikiCiSetup]: 0,
  [SessionOrigin.Slack]: 1,
  [SessionOrigin.Web]: 2,
  [SessionOrigin.Desktop]: 2,
  [SessionOrigin.Ios]: 2,
  [SessionOrigin.CliTui]: 2,
  [SessionOrigin.CliExec]: 2,
  [SessionOrigin.CliAcp]: 2,
  [SessionOrigin.Jira]: 2,
  [SessionOrigin.Linear]: 2,
  [SessionOrigin.MicrosoftTeams]: 2,
  [SessionOrigin.GoogleChat]: 2,
  [SessionOrigin.IMessage]: 2,
  [SessionOrigin.SessionsApi]: 2,
  [SessionOrigin.Api]: 2,
  [SessionOrigin.Sdk]: 2,
};

function mergeUserMessageSourceForTurn(
  current: SessionOrigin | undefined,
  next: SessionOrigin | undefined
): SessionOrigin | undefined {
  if (!next) return current;
  if (!current) return next;
  return TURN_SOURCE_RANK[next] >= TURN_SOURCE_RANK[current] ? next : current;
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
 * The text of a message that carries `content`: its text blocks, a blank
 * line between them. The model is given `content` in place of `text`, so a
 * sender builds `text` with this and the worker reads a received message's
 * text through it.
 */
export function userMessageContentText(
  content: readonly UserMessageContentBlock[]
): string {
  return content
    .flatMap((block) =>
      block.type === MessageContentBlockType.Text ? [block.text] : []
    )
    .join('\n\n');
}

interface UserMessageText {
  text: string;
  content?: UserMessageContentBlock[];
  mentions?: MessageMention[];
}

function withUserMessageContentText(
  message: UserMessageText,
  text: string
): Omit<UserMessageText, 'mentions'> {
  const { content } = message;
  if (!content) return { text };
  if (text === message.text) return { text, content };
  const firstText = content.findIndex(
    (block) => block.type === MessageContentBlockType.Text
  );
  const others = content.filter(
    (block) => block.type !== MessageContentBlockType.Text
  );
  const at = firstText === -1 ? others.length : firstText;
  return {
    text,
    content: [
      ...others.slice(0, at),
      ...(text ? [{ type: MessageContentBlockType.Text, text } as const] : []),
      ...others.slice(at),
    ],
  };
}

/**
 * A message's `text`, `content` and `mentions` once its text has changed (a
 * resolved slash command). The model and the transcript read `content` in
 * place of `text` when a message carries both, so the new text takes the
 * place of its text blocks there: where the first one stood, or after the
 * other blocks when there was none. The other blocks keep their order. A
 * message that carries `mentions` keeps only those the
 * new text still has, and the result then always holds the key, so spreading
 * it over the message drops a list the text no longer supports.
 */
export function withUserMessageText(
  message: UserMessageText,
  text: string
): UserMessageText {
  return {
    ...withUserMessageContentText(message, text),
    ...(message.mentions !== undefined && {
      mentions: sanitizeMessageMentions(message.mentions, text),
    }),
  };
}

/**
 * Whether a message is the user's own request rather than context for the
 * loop: a user-role message meant to run that is visible, or hidden but
 * submitted from a client surface (a Git-action prompt behind its card). A
 * persist-only notice, a user-only card, or literal text nobody typed
 * (`literalText: true`) is context, whatever its source.
 */
export function isUserRequest({
  role,
  visibility,
  userMessageSource,
  skipAgentLoop,
  literalText,
}: {
  role?: string;
  visibility?: string;
  userMessageSource?: SessionOrigin;
  skipAgentLoop?: boolean;
  literalText?: boolean;
}): boolean {
  return (
    (role ?? MessageRole.User) === MessageRole.User &&
    skipAgentLoop !== true &&
    literalText !== true &&
    (visibility === undefined ||
      visibility === MessageVisibility.Both ||
      (visibility === MessageVisibility.LLMOnly &&
        userMessageSource !== undefined))
  );
}

/**
 * Folds already-drained queued messages into the active turn: persists each
 * one, adds it to conversation history as a separate message that keeps its
 * own id, role, and visibility, publishes it, and appends the steering
 * continuity reminder when any visible user steering was delivered to a turn
 * that was not stopped. A message marked `literalText` is neither steering
 * nor a request of the user's. A message `admitUserMessage` refuses never
 * reaches the transcript or the turn, and the save of one it admits includes
 * its hook context. A message whose append fails goes to
 * `onMessageNotSaved` at once; the rest are still attempted. One failure
 * leaves the drain for the turn to record: the first save failure once the
 * drain ends, or an error that ended the drain in its place. Every other
 * save failure is the drain's to log.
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
  onUserRequestInjected,
  onLedgerReminderPersisted,
  getOpenFileReminder,
  admitUserMessage,
  getHistoryInView,
  onMessageNotSaved,
  isTurnStopped,
}: QueuedUserMessageInjectionParams): Promise<QueuedUserMessageInjection> {
  const sessionService = getSessionService();
  let injected = false;
  let visibleSteeringDrained = false;
  let mergedUserMessageSource = userMessageSource;
  const notSaved: SubmittedMessageNotSavedError[] = [];
  let ended = false;
  const authors: MessageAuthor[] = [];

  try {
    for (const queued of drained) {
      const {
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
        mentions: drainedMentions,
        docCommentThread: drainedDocCommentThread,
        literalText,
        boundSessionId,
        replyTo: drainedReplyTo,
        skipAgentLoop,
        activeFile: drainedActiveFile,
      } = queued;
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
        // The trim is for what a person typed. A resend of text nobody typed
        // is matched against the stored row byte for byte.
        trimText: !literalText,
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
        ...(drainedMentions ? { mentions: drainedMentions } : {}),
        ...(drainedDocCommentThread
          ? { docCommentThread: drainedDocCommentThread }
          : {}),
        ...(literalText ? { literalText } : {}),
        ...(drainedReplyTo ? { replyTo: drainedReplyTo } : {}),
      };
      if (contentBlocks.length === 0) continue;
      const admission = await admitUserMessage(drainedMessage, queued);
      if (!admission) continue;
      mergedUserMessageSource = mergeUserMessageSourceForTurn(
        mergedUserMessageSource,
        drainedUserMessageSource
      );
      // A message bound to a session goes only into that session, which the
      // drain checked was current: one switched in since takes neither the
      // message nor its history. Checked before each write and again before
      // history and listeners take it, since every write yields.
      const leftBoundSession = () =>
        boundSessionId !== undefined &&
        sessionService.getCurrentSessionId() !== boundSessionId;
      if (leftBoundSession()) {
        continue;
      }
      // As on a submitted turn, the user's message follows its hook context
      // and its own open-file reminder rows. The hook context is model input
      // the message is never sent without, so it is saved as the message is
      // and a refused write leaves the message unsaved. Once saved, it and
      // the reminder after it join history with the message, or alone when
      // the message's save fails. A reminder that fails to persist is left
      // out.
      let hookContextRow: ReturnType<typeof buildLlmOnlyReminder> | undefined;
      if (admission.hookContext !== undefined) {
        const inView = getHistoryInView();
        const id = planHookContextRowId({
          userMessageId: queuedMessageId,
          event: HookEventName.UserPromptSubmit,
          text: admission.hookContext,
          retained: inView,
          isTaken: (rowId) =>
            inView.some((row) => row.id === rowId) ||
            sessionService.hasPersistedMessage(rowId),
        });
        if (id !== undefined) {
          hookContextRow = buildLlmOnlyReminder(admission.hookContext, { id });
        }
      }
      const openFileReminder =
        queuedMessageRole === MessageRole.User
          ? getOpenFileReminder(drainedActiveFile)
          : null;

      // A queued message must be durable before it is published or added to
      // the in-memory context. Otherwise a failed append can still look
      // accepted and be lost on process restart. Each message is attempted on
      // its own; only the ones whose append failed are reported unsent.
      let drainedParentId: string | undefined;
      const keptActions: StateAction[] = [];
      const publishReminder = hookContextRow
        ? (action: StateAction) => {
            keptActions.push(action);
          }
        : updateAction;
      try {
        if (hookContextRow) {
          await sessionService.appendMessage(hookContextRow.message, {
            compactionSummaryId,
          });
          keptActions.push(hookContextRow.action);
        }
        if (openFileReminder) {
          await persistLlmOnlyReminder(publishReminder, openFileReminder, {
            compactionSummaryId,
          });
        }
        drainedParentId = sessionService.getParentMessageId() ?? undefined;
        if (leftBoundSession()) {
          continue;
        }
        await sessionService.appendMessage(drainedMessage, {
          compactionSummaryId,
          requestId: drainedRequestId,
          isUserSubmission: drainedUserMessageSource !== undefined,
        });
      } catch (error) {
        if (keptActions.length > 0) updateAction(keptActions);
        const unsaved = new SubmittedMessageNotSavedError(
          getI18n().t('errors:agent.submittedMessageNotSaved'),
          {
            refusal: error,
            messageId: queuedMessageId,
            requestId: drainedRequestId,
          }
        );
        onMessageNotSaved(unsaved);
        notSaved.push(unsaved);
        continue;
      }
      if (leftBoundSession()) {
        continue;
      }
      if (keptActions.length > 0) updateAction(keptActions);
      updateAction({
        type: 'ADD_USER_MESSAGE',
        content: contentBlocks,
        id: queuedMessageId,
        role: queuedMessageRole,
        ...(drainedVisibility && { visibility: drainedVisibility }),
        ...(drainedSender ? { sender: drainedSender } : {}),
        ...(drainedAuthor ? { author: drainedAuthor } : {}),
        ...(drainedMentions ? { mentions: drainedMentions } : {}),
        ...(drainedDocCommentThread
          ? { docCommentThread: drainedDocCommentThread }
          : {}),
        ...(literalText ? { literalText } : {}),
        ...(drainedReplyTo ? { replyTo: drainedReplyTo } : {}),
        ...(drainedUserMessageSource
          ? { userMessageSource: drainedUserMessageSource }
          : {}),
      });
      injected = true;
      if (drainedAuthor) {
        authors.push(drainedAuthor);
      }
      // Text nobody typed steers nothing and asks for nothing: the session
      // carries on with it as it would without it.
      if (
        !literalText &&
        queuedMessageRole === MessageRole.User &&
        (drainedVisibility === undefined ||
          drainedVisibility === MessageVisibility.Both) &&
        !isAskUserAnswerRecord({ messageId: queuedMessageId })
      ) {
        visibleSteeringDrained = true;
      }
      if (
        isUserRequest({
          role: queuedMessageRole,
          visibility: drainedVisibility,
          userMessageSource: drainedUserMessageSource,
          skipAgentLoop,
          literalText,
        })
      ) {
        onUserRequestInjected();
      }
      agentEventBus.emit(AgentEvent.UserMessage, {
        message: { ...drainedMessage, parentId: drainedParentId },
        sessionId,
        requestId: drainedRequestId,
      });
      onCoalescedUserMessagePersisted?.(queuedMessageId);
      for (const reminder of getMessageReminders(
        sessionService.getCurrentSessionTags(),
        drainedMessage,
        { workstreamTasks: () => sessionService.getWorkstreamTasks() }
      )) {
        if (
          !(await persistLlmOnlyReminder(updateAction, reminder.text, {
            compactionSummaryId,
            sessionId,
            harnessReminder: reminder.harnessReminder,
          }))
        ) {
          break;
        }
        if (reminder.harnessReminder === HarnessReminder.LedgerProgress) {
          onLedgerReminderPersisted();
        }
      }
    }

    // Saved steering keeps its reminder even when a failed save beside it ends
    // this turn: the steering stays in history, and the next request sends it.
    if (visibleSteeringDrained && !isTurnStopped()) {
      await persistLlmOnlyReminder(
        updateAction,
        wrapInSystemReminder(STEERING_CONTINUITY_REMINDER),
        {
          compactionSummaryId,
          harnessReminder: HarnessReminder.SteeringContinuity,
        }
      );
    }
    ended = true;
  } finally {
    // One failure leaves the drain for the turn to record: the first save
    // failure, or the error that ended the drain in its place. The rest
    // would otherwise be known only to the user who saw their notices.
    for (const unsaved of notSaved.slice(ended ? 1 : 0)) {
      logWarn('[Agent] A queued message could not be saved', {
        cause: unsaved.refusal,
      });
    }
  }

  if (notSaved.length > 0) {
    throw notSaved[0];
  }

  return {
    injected,
    userMessageSource: mergedUserMessageSource,
    authors,
  };
}
