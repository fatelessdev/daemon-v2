import { LEADING_SESSION_EVENT_TIMESTAMP_BYTES } from './constants';

/**
 * A transcript record's `timestamp` in epoch milliseconds, written as an ISO
 * string or a number. `undefined` when the record has none, as the summary
 * line does not, or when it is not a time a `Date` can hold. The moved
 * session authors program in `@factory/utils/session` carries this function
 * as its source text, so it must not refer to anything outside itself.
 */
export function readSessionEventTimestampMs(
  record: unknown
): number | undefined {
  if (
    typeof record !== 'object' ||
    record === null ||
    !('timestamp' in record)
  ) {
    return undefined;
  }
  const { timestamp } = record;
  if (typeof timestamp !== 'string' && typeof timestamp !== 'number') {
    return undefined;
  }
  // A finite number can still lie outside the range of dates, where `new Date`
  // makes an invalid date, as it does of a string `Date.parse` cannot read.
  const ms = new Date(timestamp).getTime();
  return Number.isNaN(ms) ? undefined : ms;
}

// One member of a record's top-level object: its key, then its value when
// that is a string, number or literal, then the `,` or `}` after it. A
// number must reach that `,` or `}`, so one the byte limit cuts short is not
// read as a smaller one; a string is whole at its closing quote.
const LEADING_MEMBER_PATTERN =
  /[\t\n\r ]*("(?:[^"\\]|\\.)*")[\t\n\r ]*:[\t\n\r ]*(?:("(?:[^"\\]|\\.)*"|[^"{}[\],\t\n\r ]+(?=[\t\n\r ]*[,}]))[\t\n\r ]*([,}]?))?/y;

const UTF8 = new TextDecoder();

/**
 * {@link readSessionEventTimestampMs} of a raw JSONL record, read from its
 * first {@link LEADING_SESSION_EVENT_TIMESTAMP_BYTES} bytes rather than by
 * parsing it: a session's first record holds its first prompt, which can run
 * to megabytes. Only top-level members ahead of every nested object and array
 * count, and of those, as `JSON.parse` reads them, the last `timestamp`,
 * however its key is spelled.
 */
export function readLeadingSessionEventTimestampMs(
  record: Uint8Array
): number | undefined {
  const head = UTF8.decode(
    record.subarray(0, LEADING_SESSION_EVENT_TIMESTAMP_BYTES)
  );
  // Only a key written as "timestamp" or with an escape can name the time,
  // and looking for those is far cheaper than walking every member.
  if (!head.includes('"timestamp"') && !head.includes('\\')) return undefined;
  const opening = /^[\t\n\r ]*\{/.exec(head);
  if (opening === null) return undefined;
  LEADING_MEMBER_PATTERN.lastIndex = opening[0].length;
  let timestamp: string | undefined;
  try {
    for (
      let member = LEADING_MEMBER_PATTERN.exec(head);
      member !== null;
      member = LEADING_MEMBER_PATTERN.exec(head)
    ) {
      const [, key, value, end] = member;
      const name: unknown = key === undefined ? undefined : JSON.parse(key);
      // A nested value, or one the byte limit cuts short, holds no time.
      if (name === 'timestamp') timestamp = value;
      // The object's end, a value this walk cannot step over, or the end of
      // the bytes read.
      if (end !== ',') break;
    }
    if (timestamp === undefined) return undefined;
    const value: unknown = JSON.parse(timestamp);
    return readSessionEventTimestampMs({ timestamp: value });
  } catch {
    // A key or string with an escape JSON does not allow.
    return undefined;
  }
}

/**
 * When a session started: the earlier of its transcript file's birth time and
 * `firstEventAtMs`, the time of the first record after the summary line.
 *
 * Birth time alone is wrong for a transcript that was replaced by a rename or
 * copied onto this machine: the new file is born then, while its records keep
 * their times. A session opened before its first record keeps its birth time,
 * as the TUI creates its transcript at launch. A birth time of 0 means the
 * filesystem records none; ctime stands in for it only when the first record
 * has no time.
 */
export function resolveSessionStartedAt(
  firstEventAtMs: number | undefined,
  file: { birthtime: Date; ctime: Date }
): Date {
  // The file's own dates, not ones built from `birthtimeMs`: Node rounds
  // those to the millisecond, where `new Date` truncates.
  const birthtime = file.birthtime.getTime() > 0 ? file.birthtime : undefined;
  if (firstEventAtMs === undefined) return birthtime ?? file.ctime;
  return birthtime !== undefined && birthtime.getTime() <= firstEventAtMs
    ? birthtime
    : new Date(firstEventAtMs);
}
