import { isRecord, tryParseJson } from '@factory/utils/json';

import { REQUEST_LOG_ROW_TYPES } from './constants';

import type { ParsedFile, SourceRow } from './types';

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || (code >= 0x09 && code <= 0x0d);
}

/** Removes ASCII whitespace at both ends; `String.prototype.trim` also removes Unicode spaces. */
function trimAsciiWhitespace(text: string): string {
  let start = 0;
  let end = text.length;
  while (start < end && isAsciiWhitespace(text.charCodeAt(start))) start++;
  while (end > start && isAsciiWhitespace(text.charCodeAt(end - 1))) end--;
  return text.slice(start, end);
}

/**
 * Truthiness as the reference flattening reads optional flags, so that a
 * flag stored as `"x"` or `1` counts as set and `""`, `0`, `[]` do not.
 */
export function truthy(value: unknown): boolean {
  if (value === undefined || value === null || value === false) return false;
  if (value === 0 || value === '') return false;
  if (Array.isArray(value)) return value.length > 0;
  if (isRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function parseObject(text: string): Record<string, unknown> | undefined {
  const parsed = tryParseJson(text);
  return isRecord(parsed) ? parsed : undefined;
}

/**
 * Safe reading of one file, line by line: NUL bytes and outer whitespace are
 * removed, empty lines skipped, a line that is not a JSON object counted, a
 * line over the size limit (`undefined`) counted, and request-log rows
 * dropped before anything else sees them. Whether an unparseable last line
 * is counted depends on whether the file ends with a line feed, which only
 * `finish` knows.
 */
export class LineParser {
  private readonly rows: SourceRow[] = [];

  private nonEmptyLines = 0;

  private unparseable = 0;

  private tooLarge = 0;

  private index = 0;

  private lastLineBad = false;

  add(line: string | undefined): void {
    if (this.lastLineBad) this.unparseable++;
    this.lastLineBad = false;
    const lineIndex = this.index++;
    if (line === undefined) {
      this.tooLarge++;
      return;
    }
    const text = trimAsciiWhitespace(line.replaceAll('\u0000', ''));
    if (text === '') return;
    this.nonEmptyLines++;
    const data = parseObject(text);
    if (data === undefined) {
      this.lastLineBad = true;
      return;
    }
    if (typeof data.type === 'string' && REQUEST_LOG_ROW_TYPES.has(data.type)) {
      return;
    }
    this.rows.push({ line: lineIndex, data });
  }

  finish(endsWithLineFeed: boolean): ParsedFile {
    let lastLineIgnored = false;
    if (this.lastLineBad) {
      if (endsWithLineFeed) {
        this.unparseable++;
      } else {
        lastLineIgnored = true;
        this.nonEmptyLines--;
      }
      this.lastLineBad = false;
    }
    return {
      rows: this.rows,
      nonEmptyLines: this.nonEmptyLines,
      unparseable: this.unparseable,
      tooLarge: this.tooLarge,
      lastLineIgnored,
    };
  }
}

/**
 * Parses text that may begin or end inside a line (a head or tail slice):
 * the cut-off first or last piece is left out.
 */
export function parseText(
  text: string,
  options: { dropFirstLine?: boolean; dropLastLine?: boolean } = {}
): ParsedFile {
  const lines = text.split('\n');
  const endsWithLineFeed = lines.at(-1) === '';
  if (endsWithLineFeed) lines.pop();
  if (options.dropFirstLine) lines.shift();
  if (options.dropLastLine && !endsWithLineFeed) lines.pop();
  const parser = new LineParser();
  for (const line of lines) parser.add(line);
  return parser.finish(endsWithLineFeed || options.dropLastLine === true);
}
