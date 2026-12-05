import { isRecord } from '@factory/utils/json';

import { CUT_MARK } from './constants';

/** The largest index at or below `end` that does not split a surrogate pair. */
function safeEnd(text: string, end: number): number {
  if (end <= 0) return 0;
  if (end >= text.length) return text.length;
  const previous = text.charCodeAt(end - 1);
  return previous >= 0xd800 && previous <= 0xdbff ? end - 1 : end;
}

/** The smallest index at or above `start` that does not split a surrogate pair. */
function safeStart(text: string, start: number): number {
  if (start <= 0) return 0;
  if (start >= text.length) return text.length;
  const at = text.charCodeAt(start);
  return at >= 0xdc00 && at <= 0xdfff ? start + 1 : start;
}

/** At most `maxChars` characters of `text`, without a mark. */
export function truncateChars(text: string, maxChars: number): string {
  return text.length <= maxChars
    ? text
    : text.slice(0, safeEnd(text, maxChars));
}

/**
 * `text` when it has at most `keepChars` characters; otherwise its first
 * `keepChars` characters and the cut mark.
 */
export function keepChars(text: string, count: number): string {
  if (text.length <= count) return text;
  return `${text.slice(0, safeEnd(text, count))}${CUT_MARK}`;
}

/** `text` cut so that, with the cut mark, it has at most `maxChars` characters. */
export function fitChars(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, safeEnd(text, maxChars - CUT_MARK.length))}${CUT_MARK}`;
}

/**
 * `text` cut in its middle so that, with the cut mark, it has at most
 * `maxChars` characters: its beginning, the mark, and its end, which keeps
 * at most `tailChars` characters and never more than half the room.
 */
export function keepEnds(
  text: string,
  maxChars: number,
  tailChars: number
): string {
  if (text.length <= maxChars) return text;
  const room = maxChars - CUT_MARK.length;
  const tail = Math.max(0, Math.min(tailChars, Math.floor(room / 2)));
  const head = text.slice(0, safeEnd(text, room - tail));
  return `${head}${CUT_MARK}${text.slice(safeStart(text, text.length - tail))}`;
}

/**
 * The longest beginning of `text`, from `count` characters down, for which
 * `fits` holds; `fits` must hold for shorter beginnings once it holds.
 */
function longestFittingPrefix(
  text: string,
  fits: (prefix: string) => boolean
): string {
  let low = 0;
  let high = text.length;
  while (low < high) {
    const middle = Math.ceil((low + high) / 2);
    if (fits(text.slice(0, safeEnd(text, middle)))) {
      low = middle;
    } else {
      high = middle - 1;
    }
  }
  return text.slice(0, safeEnd(text, low));
}

/** `text` cut so that, with the cut mark, it has at most `maxBytes` UTF-8 bytes. */
export function fitUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return text;
  const budget = maxBytes - Buffer.byteLength(CUT_MARK, 'utf8');
  const prefix = longestFittingPrefix(
    text.slice(0, safeEnd(text, budget)),
    (candidate) => Buffer.byteLength(candidate, 'utf8') <= budget
  );
  return `${prefix}${CUT_MARK}`;
}

/**
 * Whether a JSON value holds arrays and objects nested more than `maxDepth`
 * deep. Walks without recursion, so any depth the parser accepted is safe.
 */
export function exceedsDepth(value: unknown, maxDepth: number): boolean {
  const pending: { value: unknown; depth: number }[] = [{ value, depth: 1 }];
  for (let item = pending.pop(); item !== undefined; item = pending.pop()) {
    const children = Array.isArray(item.value)
      ? item.value
      : isRecord(item.value)
        ? Object.values(item.value)
        : undefined;
    if (children === undefined) continue;
    if (item.depth > maxDepth) return true;
    for (const child of children) {
      pending.push({ value: child, depth: item.depth + 1 });
    }
  }
  return false;
}

/** A copy of a JSON value with every string at any depth replaced by `map(string)`. */
export function mapStrings(
  value: unknown,
  map: (text: string) => string
): unknown {
  if (typeof value === 'string') return map(value);
  if (Array.isArray(value)) return value.map((item) => mapStrings(item, map));
  if (isRecord(value)) {
    return Object.fromEntries(
      Object.entries(value).map(([key, item]) => [key, mapStrings(item, map)])
    );
  }
  return value;
}

/**
 * `input` when its one-line JSON measures at most `max`. Otherwise a copy
 * whose string values, at any depth, are cut to the first of `limits` that
 * brings the JSON within `max`; keys, numbers and structure stay. When no
 * limit is enough, an object whose single key `shortened` holds the longest
 * beginning of the original JSON, with the cut mark, that keeps this object's
 * JSON within `max`.
 */
export function shortenObject(
  input: Record<string, unknown>,
  max: number,
  limits: readonly number[],
  measure: (json: string) => number
): { value: Record<string, unknown>; cut: boolean } {
  const json = JSON.stringify(input);
  if (measure(json) <= max) return { value: input, cut: false };
  for (const limit of limits) {
    const candidate = mapStrings(input, (text) => keepChars(text, limit));
    if (isRecord(candidate) && measure(JSON.stringify(candidate)) <= max) {
      return { value: candidate, cut: true };
    }
  }
  const prefix = longestFittingPrefix(
    json,
    (candidate) =>
      measure(JSON.stringify({ shortened: `${candidate}${CUT_MARK}` })) <= max
  );
  return { value: { shortened: `${prefix}${CUT_MARK}` }, cut: true };
}
