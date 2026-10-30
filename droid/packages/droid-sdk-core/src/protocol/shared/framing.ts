const UNICODE_LINE_SEPARATOR = '\u2028';
const UNICODE_PARAGRAPH_SEPARATOR = '\u2029';

/**
 * Escape JSON-valid Unicode separators that some line readers treat as frame
 * boundaries. Use on serialized JSON before writing an LF-delimited wire
 * frame or persisted JSONL record. JSON.parse restores the original content.
 */
export function escapeJsonLineSeparators(serializedJson: string): string {
  return serializedJson
    .replaceAll(UNICODE_LINE_SEPARATOR, '\\u2028')
    .replaceAll(UNICODE_PARAGRAPH_SEPARATOR, '\\u2029');
}

function stripTrailingCr(line: string): string {
  return line.endsWith('\r') ? line.slice(0, -1) : line;
}

/**
 * Incrementally decode LF-delimited text without treating other Unicode line
 * separators as frame boundaries. One trailing CR is removed per line so CRLF
 * input keeps working.
 */
export class LfLineDecoder {
  private pending: string[] = [];

  push(chunk: string): string[] {
    const lines: string[] = [];
    let start = 0;
    for (;;) {
      const delimiter = chunk.indexOf('\n', start);
      if (delimiter === -1) {
        break;
      }
      this.pending.push(chunk.slice(start, delimiter));
      lines.push(stripTrailingCr(this.pending.join('')));
      this.pending = [];
      start = delimiter + 1;
    }
    if (start < chunk.length) {
      this.pending.push(chunk.slice(start));
    }
    return lines;
  }

  finish(): string[] {
    if (this.pending.length === 0) {
      return [];
    }
    const line = stripTrailingCr(this.pending.join(''));
    this.pending = [];
    return [line];
  }

  reset(): void {
    this.pending = [];
  }
}
