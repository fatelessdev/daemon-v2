import {
  COMPACTION_NOTICE_MESSAGE_ID_PREFIX,
  type CompactionStateEvent,
  CompactionSummaryKind,
  type DroidMessageEvent,
  SessionListingMessageEventSchema,
  SessionListingTextBlockSchema,
} from '@factory/common/session';
import {
  filterMessagesForUI as filterMessagesForUIImpl,
  isBashResultMessage,
  isPersistedHookMessage as isPersistedHookMessageImpl,
  stripHiddenUserTextTags,
} from '@factory/daemon-sdk';
import {
  SYSTEM_REMINDER_START,
  SYSTEM_NOTIFICATION_START,
} from '@factory/droid-sdk-core/protocol/droid';
import { readSessionEventTimestampMs } from '@factory/droid-sdk-core/protocol/session';
import {
  FactoryDroidMessage,
  MessageContentBlockType,
  MessageRole,
  MessageVisibility,
  type SerializeOptions,
  isSystemNotice,
  serializeConversation,
} from '@factory/droid-sdk-core/protocol/sessionV2';

import {
  isSessionPlaceholderTitle,
  sanitizeSessionTitle,
} from '../session/title';
import { sanitizeTerminalText } from '../text/terminal';

import type { PersistedHookMessage } from './types';

/**
 * Remove model-only blocks and collapse whitespace in persisted user text.
 * Views that render the message itself keep its line breaks.
 */
export function cleanMessage(
  input: string,
  { collapseWhitespace = true }: { collapseWhitespace?: boolean } = {}
): string {
  if (!input) return '';
  const visible = stripHiddenUserTextTags(input).replace(
    /<\[SYSTEM\][^>]*>/g,
    ''
  );
  return (collapseWhitespace ? visible.replace(/\s+/g, ' ') : visible).trim();
}

const FORK_TITLE_PREFIX_PATTERN = /^(?:\[Fork\]\s*)+/i;
const MAX_SESSION_LISTING_FALLBACK_TITLE_LENGTH = 150;

/**
 * Whether a persisted listing title still needs repair from the first user text.
 *
 * Extends the canonical placeholder set with legacy fork prefixes, `untitled`,
 * and absent values used by older local session metadata.
 */
export function isSessionListingPlaceholderTitle(value: unknown): boolean {
  if (typeof value !== 'string' || value.trim().length === 0) return true;
  const title = value.trim().replace(FORK_TITLE_PREFIX_PATTERN, '').trim();
  return isSessionPlaceholderTitle(title) || title.toLowerCase() === 'untitled';
}

/**
 * Remove Slack user mention tokens (`<@U123>`) and trim.
 * Delegated Slack prompts keep them for the agent, but they read as noise
 * anywhere a person sees the text without Slack's renderer.
 */
export function stripSlackMentions(text: string | null | undefined): string {
  return text?.replace(/<@[A-Z0-9]+>/g, '').trim() ?? '';
}

/**
 * Derive the session title from first visible user text. Every automatic
 * first-message title goes through here, so delegation context blocks and
 * Slack mention tokens never reach a session list.
 */
export function deriveSessionListingFallbackTitle(
  firstUserText: string
): string | undefined {
  const cleaned = sanitizeTerminalText(
    cleanMessage(stripSlackMentions(firstUserText)),
    {
      stripSgr: true,
    }
  ).trim();
  if (!cleaned) return undefined;

  const truncated = cleaned.slice(0, MAX_SESSION_LISTING_FALLBACK_TITLE_LENGTH);
  const title =
    truncated.length < cleaned.length ? `${truncated}...` : truncated;
  const sanitized = sanitizeSessionTitle(title);
  return isSessionListingPlaceholderTitle(sanitized) ? undefined : sanitized;
}

/**
 * Validate and reduce one persisted message event to listing-specific facts.
 *
 * `null` means the event cannot be proven to be a valid message. Callers that
 * decide whether to hide a session must treat that conservatively as content.
 */
export function projectSessionListingMessage(value: unknown): {
  isUserVisible: boolean;
  timestampMs?: number;
  visibleUserText?: string;
} | null {
  const parsed = SessionListingMessageEventSchema.safeParse(value);
  if (!parsed.success) return null;

  const { message } = parsed.data;
  const timestampMs = readSessionEventTimestampMs(parsed.data);
  const isUserVisible =
    message.hiddenFromUserViews !== true &&
    message.isUserVisible !== false &&
    message.visibility !== MessageVisibility.LLMOnly &&
    message.hookEventName === undefined;

  let visibleUserText: string | undefined;
  if (
    isUserVisible &&
    message.role === MessageRole.User &&
    !isSystemNotice(message) &&
    (message.visibility ?? MessageVisibility.Both) === MessageVisibility.Both &&
    !isBashResultMessage(message)
  ) {
    if (typeof message.content === 'string') {
      visibleUserText = cleanMessage(message.content) || undefined;
    } else {
      const text = message.content
        .flatMap((block) => {
          const parsedBlock = SessionListingTextBlockSchema.safeParse(block);
          return parsedBlock.success
            ? [cleanMessage(parsedBlock.data.text)]
            : [];
        })
        .filter(Boolean)
        .join('\n')
        .trim();
      visibleUserText = text || undefined;
    }
  }

  return {
    isUserVisible,
    ...(timestampMs !== undefined ? { timestampMs } : {}),
    ...(visibleUserText !== undefined ? { visibleUserText } : {}),
  };
}

export function filterMessagesForUI(
  messages: FactoryDroidMessage[]
): FactoryDroidMessage[] {
  return filterMessagesForUIImpl(messages);
}

// Both tag families frame content the model reads as trusted, so text it did
// not write has to be stopped from opening or closing either one.
const SYSTEM_TAG_PATTERN = /<(\/?)system-(reminder|notification)>/gi;

/**
 * Escapes system-reminder and system-notification tags in text that did not
 * come from the harness, so untrusted content cannot open a trusted-looking
 * block of its own or break out of one it is quoted inside.
 */
export function escapeSystemTags(value: string): string {
  return value.replace(
    SYSTEM_TAG_PATTERN,
    (_tag, closing: string, family: string) =>
      `[${closing}system-${family.toLowerCase()}]`
  );
}

/**
 * Checks if a text block contains system reminders or notifications.
 */
export function shouldFilterTextBlock(text: string): boolean {
  return (
    text.includes(SYSTEM_REMINDER_START) ||
    text.includes(SYSTEM_NOTIFICATION_START)
  );
}

/**
 * Get visibility from a message, handling legacy messages without visibility field.
 * Defaults to Both for backward compatibility.
 */
function getVisibilityFromLegacyMessage(
  msg: FactoryDroidMessage
): MessageVisibility {
  // If visibility is already set, use it
  if (msg.visibility) {
    return msg.visibility;
  }
  // Default to Both for legacy messages
  return MessageVisibility.Both;
}

type UserViewHiddenMessage = FactoryDroidMessage & {
  hiddenFromUserViews?: boolean;
};

function hasHiddenFromUserViewsFlag(
  msg: FactoryDroidMessage
): msg is UserViewHiddenMessage {
  return 'hiddenFromUserViews' in msg;
}

function shouldBeHiddenFromUserViews(msg: FactoryDroidMessage): boolean {
  return hasHiddenFromUserViewsFlag(msg) && msg.hiddenFromUserViews === true;
}

type PersistedHookFields = 'hookEventName' | 'hookCommands' | 'hookStatus';

export function isPersistedHookMessage<
  T extends Pick<FactoryDroidMessage, PersistedHookFields>,
>(msg: T): msg is T & Pick<PersistedHookMessage, PersistedHookFields> {
  return isPersistedHookMessageImpl(msg);
}

const COMPACTED_TOKENS_MARKER = 'compacted-';
const COMPACTED_TOKENS_SEGMENT = new RegExp(
  `^${COMPACTED_TOKENS_MARKER}([1-9]\\d*)$`
);

/**
 * Id of the notice persisted at a compaction boundary. `compactedTokens` is
 * the provider-measured input of the summarization request that produced the
 * summary; a count that is missing or not positive is left out rather than
 * recorded as zero.
 */
export function getCompactionNoticeMessageId(
  compactionId: string,
  compactedTokens: number | undefined
): string {
  const tokens =
    compactedTokens !== undefined && compactedTokens > 0
      ? `${COMPACTED_TOKENS_MARKER}${Math.round(compactedTokens)}`
      : '';
  return `${COMPACTION_NOTICE_MESSAGE_ID_PREFIX}${tokens}:${compactionId}`;
}

/** The compaction a notice id marks, if it is one. */
export function parseCompactionNoticeMessageId(
  messageId: string
): { compactionId: string; compactedTokens: number | undefined } | undefined {
  if (!messageId.startsWith(COMPACTION_NOTICE_MESSAGE_ID_PREFIX)) {
    return undefined;
  }
  const rest = messageId.slice(COMPACTION_NOTICE_MESSAGE_ID_PREFIX.length);
  const separator = rest.indexOf(':');
  const tokens = COMPACTED_TOKENS_SEGMENT.exec(
    rest.slice(0, Math.max(separator, 0))
  )?.[1];
  return {
    compactionId: rest.slice(separator + 1),
    compactedTokens: tokens === undefined ? undefined : Number(tokens),
  };
}

/**
 * Prefix of the user-only notice the CLI records when someone changes a
 * session's model or autonomy level. Renderers recognize the notice by it and
 * show its text, which the CLI writes in its own language, as a plain
 * caption: the text names a person, and a name is never markup. The value
 * predates the autonomy notice and stays, since saved sessions carry it.
 */
const SETTING_CHANGE_NOTICE_MESSAGE_ID_PREFIX =
  '__internal__system-notice__model-change:';

/** The id of a setting change notice, unique per change. */
export function getSettingChangeNoticeMessageId(uniqueId: string): string {
  return `${SETTING_CHANGE_NOTICE_MESSAGE_ID_PREFIX}${uniqueId}`;
}

export function isSettingChangeNoticeMessageId(messageId: string): boolean {
  return messageId.startsWith(SETTING_CHANGE_NOTICE_MESSAGE_ID_PREFIX);
}

/**
 * One key for every notice of a compaction: the record's projected notice and
 * a persisted copy differ in id once the persisted one carries a count.
 */
export function getCompactionNoticeKey(messageId: string): string | undefined {
  const notice = parseCompactionNoticeMessageId(messageId);
  return notice && getCompactionNoticeMessageId(notice.compactionId, undefined);
}

/**
 * The compaction notice for an LLM compaction record, to place where the
 * record sits in the transcript. Older transcripts have only the record; newer
 * ones also persist the notice, and readers keep one copy per
 * `getCompactionNoticeKey`.
 * Clients render the notice from its id; the text is for older clients.
 * A record that opens the transcript (a `/handoff` session, or a shared copy
 * made from a summary) gets none, since it marks no earlier messages.
 */
export function getCompactionNoticeEvent(
  record: Pick<CompactionStateEvent, 'id' | 'timestamp' | 'summaryKind'>,
  { followsMessage }: { followsMessage: boolean }
): DroidMessageEvent | undefined {
  if (
    !followsMessage ||
    (record.summaryKind ?? CompactionSummaryKind.LlmSummary) !==
      CompactionSummaryKind.LlmSummary
  ) {
    return undefined;
  }
  return {
    type: 'message',
    // A record holds no compacted count, so its notice shows none.
    id: getCompactionNoticeMessageId(record.id, undefined),
    timestamp: record.timestamp,
    message: {
      // Matches how a persisted user-only notice reads back from disk.
      role: MessageRole.User,
      visibility: MessageVisibility.UserOnly,
      content: [
        {
          type: 'text',
          text: 'Conversation history has been compacted - previous messages may be summarized.',
        },
      ],
    },
  };
}

/**
 * Check if a message should be visible to the LLM based on its visibility setting.
 */
export function shouldBeVisibleToLLM(msg: FactoryDroidMessage): boolean {
  const visibility = getVisibilityFromLegacyMessage(msg);
  return visibility !== MessageVisibility.UserOnly;
}

/**
 * A System row only the model reads, such as a background Task or Script
 * result, as opposed to a notice the user also sees.
 */
export function isHiddenSystemMessage(
  msg: Pick<FactoryDroidMessage, 'role' | 'visibility'>
): boolean {
  return (
    msg.role === MessageRole.System &&
    msg.visibility === MessageVisibility.LLMOnly
  );
}

/**
 * A transcript of `messages` for a model to read in place of them. Text only
 * the user sees is never sent to a model, so it is not written for one. A
 * user-only row that holds a tool call or a result stays: a Script run's
 * nested rows are stored that way, and so is the record of a call settled
 * without running, which a request sends as that call's result.
 *
 * `neutralLabels` has no default. A stored transcript is read by whichever
 * model the session later runs on and is not written again for it, so pass
 * `true` unless the reader is known and accepts machine markers (see
 * `SerializeOptions.neutralLabels`).
 */
export function serializeTranscriptForModel(
  messages: readonly FactoryDroidMessage[],
  { neutralLabels }: Required<Pick<SerializeOptions, 'neutralLabels'>>
): string {
  return serializeConversation(
    messages.filter(
      (message) =>
        shouldBeVisibleToLLM(message) ||
        message.content.some(
          (block) =>
            block.type === MessageContentBlockType.ToolUse ||
            block.type === MessageContentBlockType.ToolResult
        )
    ),
    { neutralLabels }
  );
}

/**
 * Check if a message should be visible in the UI based on its visibility setting.
 */
export function shouldBeVisibleToUI(msg: FactoryDroidMessage): boolean {
  if (shouldBeHiddenFromUserViews(msg)) {
    return false;
  }

  const visibility = getVisibilityFromLegacyMessage(msg);
  return visibility !== MessageVisibility.LLMOnly;
}
