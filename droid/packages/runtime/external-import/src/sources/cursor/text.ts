import { isDateMs } from '../../normalize/normalize';
import {
  CURSOR_INJECTED_TAGS,
  CURSOR_SIDE_CHAT_BOUNDARY_TAG_NAME,
} from './constants';

// Cursor's builder fixes the language to `en-US` and adds the offset by hand,
// so two fixed forms are read without any locale data.
const WEEKDAYS = [
  'Sunday',
  'Monday',
  'Tuesday',
  'Wednesday',
  'Thursday',
  'Friday',
  'Saturday',
];
const MONTHS = [
  'Jan',
  'Feb',
  'Mar',
  'Apr',
  'May',
  'Jun',
  'Jul',
  'Aug',
  'Sep',
  'Oct',
  'Nov',
  'Dec',
];
const WRITTEN_FORM =
  /^(Monday|Tuesday|Wednesday|Thursday|Friday|Saturday|Sunday), (Jan|Feb|Mar|Apr|May|Jun|Jul|Aug|Sep|Oct|Nov|Dec) (\d{1,2}), (\d{4}), (\d{1,2}):(\d{2})[ \u00A0\u202F](AM|PM) \(UTC(?:([+-])(\d{1,2})(?::(\d{2}))?)?\)$/;
const ISO_UTC_FORM =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;
const ISO_LINE_TIME =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}:?\d{2})$/;
const TIMESTAMP_OPEN = '<timestamp>';
const TIMESTAMP_CLOSE = '</timestamp>';
const INJECTED_TAGS: ReadonlySet<string> = new Set(CURSOR_INJECTED_TAGS);
const LONGEST_INJECTED_TAG = Math.max(
  ...CURSOR_INJECTED_TAGS.map((tag) => tag.length)
);
const TAG_NAME_CHAR = /^[A-Za-z0-9_-]$/;
const WHITESPACE = /^\s$/;
const USER_QUERY_TAG = /<\/?user_query>/g;
const UUID_IN_TEXT =
  /\b[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}\b/g;
const PREFIXED_ID_IN_TEXT = /\b(?:task-|bc-|bc_)[A-Za-z0-9_-]{4,}/g;

/** A UTC moment from calendar parts, or undefined when a part is out of range. */
function utcMoment(parts: {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  second?: number;
  ms?: number;
}): number | undefined {
  const { year, month, day, hour, minute, second = 0, ms = 0 } = parts;
  if (month < 0 || month > 11 || day < 1 || day > 31) return undefined;
  if (hour > 23 || minute > 59 || second > 59) return undefined;
  const moment = Date.UTC(year, month, day, hour, minute, second, ms);
  const check = new Date(moment);
  // Rejects 31 April and 29 February outside leap years.
  if (check.getUTCDate() !== day || check.getUTCMonth() !== month) {
    return undefined;
  }
  return moment;
}

/**
 * The moment a Cursor `<timestamp>` text names: `Monday, Aug 24, 2026, 3:01
 * PM (UTC-5)` or an ISO time in UTC ending in `Z`. Anything else, including a
 * weekday that does not fit its date, is undefined.
 */
export function parseCursorTimestamp(text: string): number | undefined {
  const written = WRITTEN_FORM.exec(text);
  if (written) {
    const [, weekday, monthName, day, year, hour, minute, half] = written;
    const [, , , , , , , , sign, offsetHours, offsetMinutes] = written;
    const hour12 = Number(hour);
    if (hour12 < 1 || hour12 > 12) return undefined;
    const hour24 = (hour12 % 12) + (half === 'PM' ? 12 : 0);
    const local = utcMoment({
      year: Number(year),
      month: MONTHS.indexOf(monthName ?? ''),
      day: Number(day),
      hour: hour24,
      minute: Number(minute),
    });
    if (local === undefined) return undefined;
    if (WEEKDAYS[new Date(local).getUTCDay()] !== weekday) return undefined;
    const offsetH = Number(offsetHours ?? '0');
    const offsetM = Number(offsetMinutes ?? '0');
    if (offsetH > 14 || offsetM > 59) return undefined;
    const offset = (sign === '-' ? -1 : 1) * (offsetH * 60 + offsetM);
    return local - offset * 60_000;
  }
  const iso = ISO_UTC_FORM.exec(text);
  if (!iso) return undefined;
  const [, year, month, day, hour, minute, second, fraction] = iso;
  return utcMoment({
    year: Number(year),
    month: Number(month) - 1,
    day: Number(day),
    hour: Number(hour),
    minute: Number(minute),
    second: Number(second),
    ms: Number((fraction ?? '').padEnd(3, '0')),
  });
}

/**
 * A line-level `timestamp` or `timestamp_ms`, which other producers write.
 * A number no `Date` can hold counts as no time.
 */
export function parseLineTime(
  line: Record<string, unknown>
): number | undefined {
  const ms = line.timestamp_ms;
  if (typeof ms === 'number' && isDateMs(ms) && ms > 0) return ms;
  const value = line.timestamp;
  if (typeof value === 'number' && isDateMs(value) && value > 0) {
    return value;
  }
  if (typeof value !== 'string') return undefined;
  const match = ISO_LINE_TIME.exec(value);
  if (!match) return undefined;
  const [, year, month, day, hour, minute, second, fraction, zone] = match;
  const moment = utcMoment({
    year: Number(year),
    month: Number(month) - 1,
    day: Number(day),
    hour: Number(hour),
    minute: Number(minute),
    second: Number(second ?? '0'),
    ms: Number((fraction ?? '').slice(0, 3).padEnd(3, '0')),
  });
  if (moment === undefined || zone === undefined) return undefined;
  if (zone === 'Z') return moment;
  const digits = zone.replace(':', '');
  const offset =
    (digits.startsWith('-') ? -1 : 1) *
    (Number(digits.slice(1, 3)) * 60 + Number(digits.slice(3, 5)));
  return moment - offset * 60_000;
}

/** `raw` without its `<timestamp>` tags, each tag's text passed to `onTag`. */
function removeTimestampTags(
  raw: string,
  onTag: (inner: string) => void
): string {
  const parts: string[] = [];
  let from = 0;
  for (;;) {
    const start = raw.indexOf(TIMESTAMP_OPEN, from);
    if (start < 0) break;
    const end = raw.indexOf(TIMESTAMP_CLOSE, start + TIMESTAMP_OPEN.length);
    // No close after this opener means none after any later one either.
    if (end < 0) break;
    parts.push(raw.slice(from, start));
    onTag(raw.slice(start + TIMESTAMP_OPEN.length, end));
    from = end + TIMESTAMP_CLOSE.length;
  }
  parts.push(raw.slice(from));
  return parts.join('');
}

/**
 * `text` without its injected blocks: `<tag>` or `<tag attributes>`, up to
 * the first `</tag>` after it. One left-to-right pass that never searches
 * twice for a close or a `>` it already knows is missing, so markup with
 * many unclosed openers stays linear. `boundaryFirst` is whether a complete
 * side-chat boundary block comes before any other text.
 */
function removeInjectedBlocks(text: string): {
  text: string;
  boundaryFirst: boolean;
} {
  const parts: string[] = [];
  const unclosed = new Set<string>();
  let copied = 0;
  let from = 0;
  let nextGt: number | undefined;
  let textSeen = false;
  let boundaryFirst = false;
  for (;;) {
    const start = text.indexOf('<', from);
    if (start < 0) break;
    from = start + 1;
    let nameEnd = from;
    while (
      nameEnd - from <= LONGEST_INJECTED_TAG &&
      TAG_NAME_CHAR.test(text.charAt(nameEnd))
    ) {
      nameEnd += 1;
    }
    const name = text.slice(from, nameEnd);
    if (!INJECTED_TAGS.has(name) || unclosed.has(name)) continue;
    const after = text.charAt(nameEnd);
    let bodyStart: number;
    if (after === '>') bodyStart = nameEnd + 1;
    else if (WHITESPACE.test(after)) {
      if (nextGt === undefined || (nextGt >= 0 && nextGt < nameEnd)) {
        nextGt = text.indexOf('>', nameEnd);
      }
      if (nextGt < 0) continue;
      bodyStart = nextGt + 1;
    } else continue;
    const close = `</${name}>`;
    const end = text.indexOf(close, bodyStart);
    if (end < 0) {
      unclosed.add(name);
      continue;
    }
    const before = text.slice(copied, start);
    if (!textSeen && before.trim() !== '') textSeen = true;
    if (!textSeen && name === CURSOR_SIDE_CHAT_BOUNDARY_TAG_NAME) {
      boundaryFirst = true;
    }
    parts.push(before);
    copied = end + close.length;
    from = copied;
  }
  parts.push(text.slice(copied));
  return { text: parts.join(''), boundaryFirst };
}

/**
 * User text as the conversation had it: `<timestamp>` tags and injected
 * blocks removed, the `<user_query>` wrapper unwrapped, text outside tags
 * kept. A side-chat boundary counts only as a complete block before the
 * user's text, so a user who quotes the tag does not start a side chat.
 */
export function cleanUserText(raw: string): {
  text: string;
  timestampMs?: number;
  unreadTimestamps: number;
  sideChatBoundary: boolean;
} {
  let timestampMs: number | undefined;
  let unreadTimestamps = 0;
  const withoutTimes = removeTimestampTags(raw, (inner) => {
    const moment = parseCursorTimestamp(inner.trim());
    if (moment === undefined) unreadTimestamps += 1;
    else timestampMs ??= moment;
  });
  const { text, boundaryFirst } = removeInjectedBlocks(withoutTimes);
  return {
    text: text.replace(USER_QUERY_TAG, '').trim(),
    ...(timestampMs === undefined ? {} : { timestampMs }),
    unreadTimestamps,
    sideChatBoundary: boundaryFirst,
  };
}

/** Runs of whitespace as one space, ends trimmed: the form texts are compared in. */
export function normalizeForComparison(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/** UUIDs and `task-`, `bc-` ids a text names; ids only, never the text. */
export function idsNamedIn(text: string): string[] {
  return [
    ...(text.match(UUID_IN_TEXT) ?? []),
    ...(text.match(PREFIXED_ID_IN_TEXT) ?? []),
  ];
}

/** Cursor's project folder name for a workspace path. */
export function cursorSlug(path: string): string {
  return path
    .replace(/[^a-zA-Z0-9]/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
}
