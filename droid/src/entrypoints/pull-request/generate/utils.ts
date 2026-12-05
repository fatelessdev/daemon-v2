import { isRecord } from '@factory/utils/json';

import { CoverageSide } from '@/entrypoints/pull-request/generate/enums';
import type { JsonObject } from '@/entrypoints/pull-request/generate/types';

export function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

export function asRecords(value: unknown): JsonObject[] {
  return asArray(value).filter(isRecord);
}

/**
 * Whether a JSON value carries content. Model answers mix absent, null,
 * empty, and placeholder values, and all of those mean "not given".
 */
export function hasValue(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

/** The first argument that `hasValue` accepts, else the last argument. */
export function firstValue(...values: unknown[]): unknown {
  return values.find(hasValue) ?? values[values.length - 1];
}

/** A model-written scalar as text; objects keep their JSON form. */
export function toText(value: unknown): string {
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') {
    return String(value);
  }
  if (value === undefined || value === null) return '';
  return JSON.stringify(value);
}

/** Length in code points, so budgets do not count an emoji twice. */
export function charLength(text: string): number {
  let length = text.length;
  for (let index = 1; index < text.length; index += 1) {
    const code = text.charCodeAt(index);
    if (code >= 0xdc00 && code <= 0xdfff) {
      const previous = text.charCodeAt(index - 1);
      if (previous >= 0xd800 && previous <= 0xdbff) length -= 1;
    }
  }
  return length;
}

/** The first `count` code points, never splitting a surrogate pair. */
export function sliceChars(text: string, count: number): string {
  if (text.length <= count) return text;
  const chars = Array.from(text);
  return chars.length <= count ? text : chars.slice(0, count).join('');
}

/** Rough token count of prompt text; close enough to budget sections. */
export function estimateTokens(text: string): number {
  return Math.floor(charLength(text) / 3.2) + 1;
}

export function commonPrefixLength(a: string, b: string): number {
  const limit = Math.min(a.length, b.length);
  let index = 0;
  while (index < limit && a[index] === b[index]) index += 1;
  return index;
}

/** The most frequent value; ties go to the value seen first. */
export function mostCommon<T>(values: readonly T[]): T | undefined {
  const counts = new Map<T, number>();
  for (const value of values) counts.set(value, (counts.get(value) ?? 0) + 1);
  let best: T | undefined;
  let bestCount = 0;
  for (const [value, count] of counts) {
    if (count > bestCount) {
      best = value;
      bestCount = count;
    }
  }
  return best;
}

/** A path's directory, or the path itself when it has none. */
export function parentPath(path: string): string {
  const slash = path.lastIndexOf('/');
  return slash === -1 ? path : path.slice(0, slash);
}

export function baseName(path: string): string {
  return path.slice(path.lastIndexOf('/') + 1);
}

/** One changed line, or a header-only file, as a coverage key. */
export function unitKey(
  fileId: string,
  side: CoverageSide,
  line: number
): string {
  return `${fileId}|${side}|${line}`;
}

export function parseUnitKey(key: string): {
  fileId: string;
  side: CoverageSide;
  line: number;
} {
  const [fileId = '', side = CoverageSide.Header, line = '0'] = key.split('|');
  return {
    fileId,
    side:
      side === CoverageSide.Old
        ? CoverageSide.Old
        : side === CoverageSide.New
          ? CoverageSide.New
          : CoverageSide.Header,
    line: Number(line),
  };
}

export function rightAlign(value: number | string, width: number): string {
  return String(value).padStart(width);
}

/** The first `count` UTF-16 units, never ending inside a surrogate pair. */
function sliceUnits(text: string, count: number): string {
  const cut = text.slice(0, count);
  const last = cut.charCodeAt(cut.length - 1);
  return last >= 0xd800 && last <= 0xdbff ? cut.slice(0, -1) : cut;
}

/**
 * Model text trimmed to a schema limit, cut at a word when one is near the
 * end. Limits count UTF-16 units, as the schema does.
 */
export function truncate(value: unknown, limit: number): string {
  const text = toText(value).trim();
  if (text.length <= limit) return text;
  let cut = sliceUnits(text, limit - 1);
  const space = cut.lastIndexOf(' ');
  if (space > limit * 0.6) cut = cut.slice(0, space);
  return `${cut.replace(/[,;: ]+$/, '')}…`;
}
