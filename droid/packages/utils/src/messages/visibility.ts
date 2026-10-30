import {
  SessionListingEventTimestampSchema,
  SessionListingMessageEventSchema,
  SessionListingTextBlockSchema,
} from '@factory/common/session';
import {
  filterMessagesForUI as filterMessagesForUIImpl,
  isPersistedHookMessage as isPersistedHookMessageImpl,
  stripHiddenUserTextTags,
} from '@factory/daemon-sdk';
import {
  SYSTEM_REMINDER_START,
  SYSTEM_NOTIFICATION_START,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  FactoryDroidMessage,
  MessageRole,
  MessageVisibility,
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

function readTimestampMs(
  value: string | number | undefined
): number | undefined {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value !== 'string') return undefined;
  const parsed = Date.parse(value);
  return Number.isNaN(parsed) ? undefined : parsed;
}

/** Read an optional event timestamp for session-listing recency projection. */
export function projectSessionListingEventTimestamp(
  value: unknown
): number | undefined {
  const parsed = SessionListingEventTimestampSchema.safeParse(value);
  return parsed.success ? readTimestampMs(parsed.data.timestamp) : undefined;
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
  const timestampMs = projectSessionListingEventTimestamp(parsed.data);
  const isUserVisible =
    message.hiddenFromUserViews !== true &&
    message.isUserVisible !== false &&
    message.visibility !== MessageVisibility.LLMOnly &&
    message.hookEventName === undefined;

  let visibleUserText: string | undefined;
  if (
    isUserVisible &&
    message.role === MessageRole.User &&
    (message.visibility ?? MessageVisibility.Both) === MessageVisibility.Both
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

/**
 * Check if a message should be visible to the LLM based on its visibility setting.
 */
export function shouldBeVisibleToLLM(msg: FactoryDroidMessage): boolean {
  const visibility = getVisibilityFromLegacyMessage(msg);
  return visibility !== MessageVisibility.UserOnly;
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
