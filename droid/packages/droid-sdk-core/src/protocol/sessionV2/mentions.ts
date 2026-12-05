import { isPostgresText } from '../shared/schemas';
import {
  MAX_MENTION_USER_ID_LENGTH,
  MAX_MESSAGE_MENTIONS,
  MENTION_URL_SCHEME,
} from './constants';

import type { MessageAuthor, MessageMention } from './messages/types';
import type {
  AgentMentionRoster,
  MentionableMember,
  MentionToken,
} from './types';

const MAX_AUTHOR_NAME_CHARS = 120;

/**
 * How clients name the shared-session member who wrote a message. The name is
 * a snapshot from the member's profile, so it is reduced to one bounded line
 * before it is shown or interpolated into a header. The cut never leaves half
 * of a surrogate pair, which UTF-8 cannot carry.
 */
export function formatMessageAuthorName(
  author: MessageAuthor
): string | undefined {
  const name = author.name
    ?.replace(/\p{Cc}+/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!name) return undefined;
  const lastKept = name.charCodeAt(MAX_AUTHOR_NAME_CHARS - 1);
  const end =
    lastKept >= 0xd800 && lastKept <= 0xdbff
      ? MAX_AUTHOR_NAME_CHARS - 1
      : MAX_AUTHOR_NAME_CHARS;
  return name.slice(0, end).trim() || undefined;
}

/** Characters `encodeURIComponent` keeps that a link destination would not. */
const UNENCODED_URL_CHARACTERS = /[!'()*]/g;

/**
 * How a label spells each character that would change how chat Markdown
 * reads it: the link's own brackets and escapes, emphasis, strikethrough,
 * math, a table cell's divider, a character reference, a code span, and a
 * tag, autolink or rich-render opener. The backtick is a character
 * reference because a backslash cannot keep an earlier stray backtick from
 * closing a code span on it; `<` is `&lt;`, which Slack mrkdwn also reads
 * as `<`. Every other character is written as the name has it, so a
 * surface that shows the source reads an ordinary name (`O'Brien`,
 * `Mary-Jane Smith Jr.`) as typed, and the label is still one text node
 * reading exactly the name in any CommonMark parser.
 */
const LABEL_SPELLING: Readonly<Record<string, string>> = {
  '\\': '\\\\',
  '[': '\\[',
  ']': '\\]',
  '*': '\\*',
  _: '\\_',
  '~': '\\~',
  $: '\\$',
  '|': '\\|',
  '&': '\\&',
  '`': '&#96;',
  '<': '&lt;',
};

/**
 * A mention link spelled as `formatMention` spells one, whatever name its
 * label gives: `@`, a label on one line with at least one character other
 * than a space, and an encoded id after {@link MENTION_URL_SCHEME}. A label
 * character is an escape (a backslash and the character after it) or
 * anything but a backslash, a bracket or a line break, as CommonMark
 * delimits a label. An escaped opener and an image's are not links.
 *
 * A literal, not a string built from parts: the backend's Turbopack build
 * folded the joined template strings into a pattern missing its closing
 * group, which threw when the module loaded.
 */
const MENTION_LINK_PATTERN =
  /(?<![\\!])\[(@[^\S\r\n]*(?:\\[^\r\n]|[^\\[\]\s])(?:\\[^\r\n]|[^\\[\]\r\n])*)\]\(mention:[\w.~%-]+\)/g;

/**
 * `userId` as a mention link's destination spells it: percent-encoded, with
 * the parentheses and the rest `encodeURIComponent` keeps encoded too, so
 * the destination never needs brackets or escapes. Ids are compared in this
 * form, so nothing ever decodes model-written text.
 */
export function encodeMentionId(userId: string): string {
  return encodeURIComponent(userId).replace(
    UNENCODED_URL_CHARACTERS,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`
  );
}

/** The mention link an assistant reply writes for `member` (`LABEL_SPELLING`). */
export function formatMention({ userId, name }: MentionableMember): string {
  const label = Array.from(
    name,
    (character) => LABEL_SPELLING[character] ?? character
  ).join('');
  return `[@${label}](${MENTION_URL_SCHEME}${encodeMentionId(userId)})`;
}

/** The encoded id a mention link's URL names, or undefined for any other URL. */
export function mentionUrlId(url: string): string | undefined {
  if (!url.startsWith(MENTION_URL_SCHEME)) return undefined;
  return url.slice(MENTION_URL_SCHEME.length) || undefined;
}

/**
 * `text` with each mention link spelled as {@link formatMention} spells one
 * reduced to its label as written, `@` and Markdown escapes included. It
 * reads the spelling, not Markdown, so a link inside code is reduced too.
 */
export function stripMentionLinks(text: string): string {
  return text.replace(MENTION_LINK_PATTERN, '$1');
}

/**
 * Whether a mention can name `userId`: a link can spell it, unlike an id
 * with a lone surrogate that `encodeMentionId` throws on, and a
 * notification can carry it.
 */
function isMentionableId(userId: string): boolean {
  return (
    userId !== '' &&
    userId.length <= MAX_MENTION_USER_ID_LENGTH &&
    isPostgresText(userId)
  );
}

/** The entry of `mentions` a link to `url` names, if the URL is a mention. */
export function findLinkedMention<Mention extends MentionableMember>(
  url: string,
  mentions: readonly Mention[] | undefined
): Mention | undefined {
  const id = mentionUrlId(url);
  return id === undefined
    ? undefined
    : mentions?.find(
        ({ userId }) =>
          isMentionableId(userId) && encodeMentionId(userId) === id
      );
}

/**
 * The members an assistant message may mention, one per user, each name
 * reduced like an author's: only those with a name and an id a mention can
 * name.
 */
export function buildAgentMentionRoster(
  members: readonly Pick<MessageAuthor, 'userId' | 'name'>[]
): AgentMentionRoster {
  const byUser = new Map<string, MentionableMember>();
  for (const { userId, name: rawName } of members) {
    const name = formatMessageAuthorName({ userId, name: rawName });
    if (isMentionableId(userId) && name) {
      byUser.set(userId, { userId, name });
    }
  }
  const roster: Pick<AgentMentionRoster, 'members'> = {
    members: [...byUser.values()],
  };
  return roster as AgentMentionRoster;
}

/**
 * A character that continues a name, so `@Ada` followed by one is not a
 * mention of Ada (as in `@Adam`).
 */
const NAME_CHARACTER_PATTERN = /[\p{L}\p{M}\p{N}_]/u;

/**
 * Most mentions a sent message's list is read for. The text is checked
 * against a bounded set of names however many entries a client sends, so a
 * long list of names the text lacks cannot stall the worker.
 */
const MAX_MESSAGE_MENTION_CANDIDATES = 100;

/**
 * Every `@name` in `text`, scanning it once: an `@` at the start of the text
 * or after whitespace, then one of `names` in any case, then the end of the
 * text or a character that cannot continue a name. Where several names fit
 * one `@`, the longest wins and the text it covers is consumed, so `@Ada
 * Lovelace` mentions Ada Lovelace and not Ada. Names equal ignoring case
 * match as the first of them; empty names never match. The one rule the
 * composer's person chips, the stored mentions, and their notifications use.
 */
export function findMentionTokens(
  text: string,
  names: Iterable<string>
): MentionToken[] {
  const namesByLength = new Map<number, Map<string, string>>();
  for (const name of names) {
    if (!name) continue;
    const sameLength = namesByLength.get(name.length) ?? new Map();
    const nameLowercase = name.toLowerCase();
    if (!sameLength.has(nameLowercase)) sameLength.set(nameLowercase, name);
    namesByLength.set(name.length, sameLength);
  }
  const lengths = [...namesByLength.keys()].sort((a, b) => b - a);
  if (lengths.length === 0) return [];

  const tokens: MentionToken[] = [];
  let index = text.indexOf('@');
  while (index !== -1) {
    let next = index + 1;
    if (index === 0 || /\s/.test(text.charAt(index - 1))) {
      const nameStart = index + 1;
      for (const length of lengths) {
        const end = nameStart + length;
        if (end > text.length) continue;
        const name = namesByLength
          .get(length)
          ?.get(text.slice(nameStart, end).toLowerCase());
        if (
          name !== undefined &&
          (end === text.length ||
            !NAME_CHARACTER_PATTERN.test(
              String.fromCodePoint(text.codePointAt(end) ?? 0)
            ))
        ) {
          tokens.push({ start: index, end, name });
          next = end;
          break;
        }
      }
    }
    index = text.indexOf('@', next);
  }
  return tokens;
}

/**
 * The mentions stored with a user message: one per user, in the order sent,
 * each name reduced like an author's, only those {@link findMentionTokens}
 * finds in `text`, and at most {@link MAX_MESSAGE_MENTIONS}. Only the first
 * {@link MAX_MESSAGE_MENTION_CANDIDATES} entries are read. Checking the stored
 * text also drops mentions a client sent with `text` when `content` replaced
 * it, or that a rewrite of the text removed. The ids are kept as sent (see
 * {@link MessageMentionSchema}). Undefined when none remain, so the message
 * carries no empty list.
 */
export function sanitizeMessageMentions(
  mentions: readonly MessageMention[] | undefined,
  text: string
): MessageMention[] | undefined {
  const candidates = (mentions ?? [])
    .slice(0, MAX_MESSAGE_MENTION_CANDIDATES)
    .flatMap(({ userId, name: rawName }) => {
      const name = formatMessageAuthorName({ userId, name: rawName });
      return userId && name ? [{ userId, name }] : [];
    });
  if (candidates.length === 0) return undefined;
  const mentioned = new Set(
    findMentionTokens(
      text,
      candidates.map(({ name }) => name)
    ).map(({ name }) => name.toLowerCase())
  );
  const kept: MessageMention[] = [];
  const seen = new Set<string>();
  for (const mention of candidates) {
    if (kept.length === MAX_MESSAGE_MENTIONS) break;
    if (
      seen.has(mention.userId) ||
      !mentioned.has(mention.name.toLowerCase())
    ) {
      continue;
    }
    seen.add(mention.userId);
    kept.push(mention);
  }
  return kept.length > 0 ? kept : undefined;
}
