import { DEFAULT_READ_LIMIT } from '@factory/droid-core/tools/definitions/cli/constants';

/**
 * Extracts the last N non-empty lines from a text string
 * Always returns exactly N lines (padding with empty lines if needed)
 */
export function getLastNLines(text: string, n: number): string {
  if (!text) return Array(n).fill('').join('\n');

  const allLines = text.split('\n');
  // Filter to get only non-empty lines
  const nonEmptyLines = allLines.filter((line) => line.trim().length > 0);

  if (nonEmptyLines.length === 0) {
    // No non-empty lines, return n empty lines
    return Array(n).fill('').join('\n');
  }

  if (nonEmptyLines.length >= n) {
    // We have enough non-empty lines, return the last n
    return nonEmptyLines.slice(-n).join('\n');
  }

  // We have fewer non-empty lines than requested
  // Pad with empty lines at the beginning to always return exactly n lines
  const padding = Array(n - nonEmptyLines.length).fill('');
  return [...padding, ...nonEmptyLines].join('\n');
}

/**
 * The lines a Read returned. A Read joins the lines it selected with
 * newlines, so a final empty piece, or an empty text, is either a selected
 * blank line or the empty piece after the file's final newline. A selection
 * shorter than its limit reached the end of the file, so that piece is not a
 * line; one that fills the limit may have stopped on a blank line. Without a
 * `limit`, a model's Read stops at `DEFAULT_READ_LIMIT` lines and a program's
 * reads to the end.
 */
export function countReadLines(
  text: string,
  limit: unknown,
  programmatic: boolean
): number {
  const segments = text.split('\n');
  const cap =
    typeof limit === 'number'
      ? Math.trunc(limit)
      : programmatic
        ? Number.POSITIVE_INFINITY
        : DEFAULT_READ_LIMIT;
  return segments.at(-1) === '' && segments.length < cap
    ? segments.length - 1
    : segments.length;
}

/**
 * Truncates a line to fit within the given width, adding ellipsis if needed
 */
export function truncateLine(line: string, width?: number): string {
  if (!width || width <= 0) return line;

  // Account for indent (2 spaces for non-first line, or "↳ " for first line)
  const effectiveWidth = width - 2;

  if (line.length <= effectiveWidth) {
    return line;
  }

  // Leave room for ellipsis
  const truncateAt = effectiveWidth - 3;
  if (truncateAt <= 0) {
    return '...';
  }

  return `${line.substring(0, truncateAt)}...`;
}

/**
 * Classifies one UTF-8 sequence without consuming bytes that belong to the
 * next terminal frame. Invalid sequences consume only their lead byte;
 * structurally valid truncated sequences remain pending for the next chunk.
 */
export function inspectUtf8Sequence(
  data: Uint8Array,
  offset: number,
  limit = data.length
):
  | { kind: 'complete'; length: number }
  | { kind: 'incomplete' }
  | { kind: 'invalid' } {
  const lead = data[offset]!;
  if (lead < 0x80) return { kind: 'complete', length: 1 };

  let length: number;
  if (lead >= 0xc2 && lead <= 0xdf) {
    length = 2;
  } else if (lead >= 0xe0 && lead <= 0xef) {
    length = 3;
  } else if (lead >= 0xf0 && lead <= 0xf4) {
    length = 4;
  } else {
    return { kind: 'invalid' };
  }

  const available = Math.min(length, limit - offset);
  for (let index = 1; index < available; index += 1) {
    const byte = data[offset + index]!;
    if (byte < 0x80 || byte > 0xbf) {
      return { kind: 'invalid' };
    }
    if (
      index === 1 &&
      ((lead === 0xe0 && byte < 0xa0) ||
        (lead === 0xed && byte > 0x9f) ||
        (lead === 0xf0 && byte < 0x90) ||
        (lead === 0xf4 && byte > 0x8f))
    ) {
      return { kind: 'invalid' };
    }
  }

  return available < length
    ? { kind: 'incomplete' }
    : { kind: 'complete', length };
}
