import { AMBIENT_HELD_NOTICE_ID_PREFIX } from '@factory/droid-sdk-core/protocol/tools';

import { AMBIENT_MESSAGE_CHAR_LIMIT, AMBIENT_SEND_LEAD_IN } from './constants';

/**
 * Id prefix of the message Send posts to make Droid answer a held message.
 * The rest of the id is the held message's id, so sending twice files one
 * message.
 */
const AMBIENT_SEND_MESSAGE_ID_PREFIX = 'ambient-send:';

// `@droid` as its own word: not part of an email address or a longer handle.
const DROID_MENTION_PATTERN = /(?<![\p{L}\p{N}_.@-])@droid(?![\p{L}\p{N}_-])/iu;

/** Whether app message text tags Droid; the app has no mention token. */
export function mentionsDroid(text: string): boolean {
  return DROID_MENTION_PATTERN.test(text);
}

export function getAmbientHeldNoticeId(messageId: string): string {
  return `${AMBIENT_HELD_NOTICE_ID_PREFIX}${messageId}`;
}

/** The held message's id, or undefined when `id` is not a held notice's. */
export function parseAmbientHeldNoticeId(id: string): string | undefined {
  return id.startsWith(AMBIENT_HELD_NOTICE_ID_PREFIX)
    ? id.slice(AMBIENT_HELD_NOTICE_ID_PREFIX.length) || undefined
    : undefined;
}

export function getAmbientSendMessageId(heldMessageId: string): string {
  return `${AMBIENT_SEND_MESSAGE_ID_PREFIX}${heldMessageId}`;
}

/** The held message's id, or undefined when `id` is not a Send request's. */
export function parseAmbientSendMessageId(id: string): string | undefined {
  return id.startsWith(AMBIENT_SEND_MESSAGE_ID_PREFIX)
    ? id.slice(AMBIENT_SEND_MESSAGE_ID_PREFIX.length) || undefined
    : undefined;
}

/** How a Send message quotes one held message's text. */
export function quoteAmbientHeldText(heldText: string): string {
  return heldText
    .trim()
    .slice(0, AMBIENT_MESSAGE_CHAR_LIMIT)
    .split('\n')
    .map((line) => `> ${line}`)
    .join('\n');
}

/**
 * The message Send posts as the person who pressed it: everyone sees who
 * asked, and the @Droid tag gets a reply. It quotes each held message it asks
 * about, oldest first and as separate quotes, so the model knows which ones
 * to answer. `leadIn` is the translated request; the tag stays literal so
 * every reader matches it.
 */
export function buildAmbientSendPrompt(
  heldTexts: readonly string[],
  leadIn: string = AMBIENT_SEND_LEAD_IN
): string {
  return `@Droid ${leadIn.trim()}\n\n${heldTexts.map(quoteAmbientHeldText).join('\n\n')}`;
}

/**
 * A Send message's text split into the request it leads with, without the
 * colon that introduces its quotes, and the blocks after it, or undefined
 * when the text is not shaped like `buildAmbientSendPrompt`'s. A quote never
 * holds a blank line, so each block is one quote unless someone else wrote
 * the text.
 */
export function parseAmbientSendPrompt(
  text: string
): { request: string; quotes: string[] } | undefined {
  const quotesStart = text.indexOf('\n\n> ');
  if (!text.startsWith('@Droid ') || quotesStart === -1) return undefined;
  return {
    request: text
      .slice(0, quotesStart)
      .trim()
      .replace(/[:：]$/u, '')
      .trimEnd(),
    quotes: text.slice(quotesStart + 2).split('\n\n'),
  };
}
