import { wrapTextToPhysicalRows } from '@/components/chat/wrapText';
import type {
  TextInputLayout,
  TextInputLayoutLineMapping,
  TextInputViewport,
  TextInputWrappedLayout,
} from '@/components/types';
import { displayWidth } from '@/utils/displayWidth';

// Rows that fit are normalized like wrapped ones, so every row's columns are
// NFC columns and Up/Down can carry a column from one row to the next.
function wrapInputLine(line: string, width: number): string[] {
  return displayWidth(line) > width
    ? wrapTextToPhysicalRows(line, width)
    : [line.normalize('NFC')];
}

/**
 * How much of `line` from `start` a wrapped `row` covers. Wrapping
 * normalizes to NFC, so a row of decomposed input is shorter than its source,
 * and a row of characters NFC expands (U+0958, for one) is longer.
 */
function rawRowLength(line: string, start: number, row: string): number {
  if (line.startsWith(row, start)) return row.length;
  const guess = Math.min(line.length, start + row.length);
  for (let end = guess; end <= line.length; end++) {
    const normalized = line.slice(start, end).normalize('NFC');
    if (normalized === row) return end - start;
    if (normalized.length > row.length) break;
  }
  for (let end = guess - 1; end > start; end--) {
    const normalized = line.slice(start, end).normalize('NFC');
    if (normalized === row) return end - start;
    if (normalized.length < row.length) break;
  }
  return row.length;
}

/**
 * Wraps an input buffer into terminal-safe rows. `firstLineInset` narrows the
 * buffer's first row, for a prompt wider than the continuation indent.
 */
export function buildTextInputWrappedLayout({
  value,
  maxLineWidth,
  firstLineInset = 0,
}: {
  value: string;
  maxLineWidth: number;
  firstLineInset?: number;
}): TextInputWrappedLayout {
  const safeWidth = Math.max(1, Math.floor(maxLineWidth));
  const firstRowWidth = Math.max(1, safeWidth - Math.floor(firstLineInset));
  const rawLines = value ? value.split('\n') : [''];
  const displayLines: string[] = [];
  const lineMapping: TextInputLayoutLineMapping[] = [];

  let bufferPos = 0;
  for (let rawIndex = 0; rawIndex < rawLines.length; rawIndex++) {
    const rawLine = rawLines[rawIndex] ?? '';
    let wrappedLines: string[];
    if (
      rawIndex === 0 &&
      firstRowWidth < safeWidth &&
      displayWidth(rawLine) > firstRowWidth
    ) {
      const wrappedFirstRow = wrapInputLine(rawLine, firstRowWidth)[0] ?? '';
      let firstRowLength = rawRowLength(rawLine, 0, wrappedFirstRow);
      // Wrapping can split a character NFC expands (U+0958 into U+0915
      // U+093C); end the row before it so the rest keeps the whole character.
      while (
        firstRowLength > 0 &&
        !wrappedFirstRow.startsWith(
          rawLine.slice(0, firstRowLength).normalize('NFC')
        )
      ) {
        firstRowLength--;
      }
      const firstRow = rawLine.slice(0, firstRowLength).normalize('NFC');
      const rest = rawLine.slice(firstRowLength);
      wrappedLines = rest
        ? [firstRow, ...wrapInputLine(rest, safeWidth)]
        : [firstRow];
    } else {
      wrappedLines = wrapInputLine(rawLine, safeWidth);
    }

    let lineOffset = 0;
    for (const wrappedLine of wrappedLines) {
      const rowLength = rawRowLength(rawLine, lineOffset, wrappedLine);
      displayLines.push(wrappedLine);
      lineMapping.push({
        rawLineIndex: rawIndex,
        isWrapped: wrappedLines.length > 1,
        bufferStart: bufferPos + lineOffset,
        bufferText: rawLine.slice(lineOffset, lineOffset + rowLength),
      });
      lineOffset += rowLength;
    }

    bufferPos += rawLine.length + 1;
  }

  return { displayLines, lineMapping };
}

/**
 * Column in a display row of an offset into the buffer text it shows. An
 * offset inside a character NFC composes lands after that character.
 */
export function toDisplayColumn(
  row: string,
  bufferText: string,
  bufferColumn: number
): number {
  if (row === bufferText) return bufferColumn;
  return Math.min(
    row.length,
    bufferText.slice(0, bufferColumn).normalize('NFC').length
  );
}

function isInsideSurrogatePair(text: string, index: number): boolean {
  const high = text.charCodeAt(index - 1);
  const low = text.charCodeAt(index);
  return high >= 0xd800 && high <= 0xdbff && low >= 0xdc00 && low <= 0xdfff;
}

/**
 * Offset into a row's buffer text of a display column, never splitting a
 * surrogate pair or a character NFC composed or expanded.
 */
export function toBufferColumn(
  row: string,
  bufferText: string,
  column: number
): number {
  const displayColumn = isInsideSurrogatePair(row, column)
    ? column + 1
    : column;
  if (row === bufferText) return displayColumn;
  const displayed = row.slice(0, displayColumn);
  for (let end = 0; end < bufferText.length; end++) {
    const normalized = bufferText.slice(0, end).normalize('NFC');
    if (normalized === displayed || normalized.length > displayColumn) {
      return end;
    }
  }
  return bufferText.length;
}

/**
 * Locates a cursor in an already-wrapped input buffer.
 */
export function locateTextInputCursor({
  wrappedLayout,
  cursorOffset,
}: {
  wrappedLayout: TextInputWrappedLayout;
  cursorOffset: number;
}): TextInputLayout {
  for (let index = 0; index < wrappedLayout.displayLines.length; index++) {
    const line = wrappedLayout.displayLines[index] ?? '';
    const lineMeta = wrappedLayout.lineMapping[index];
    if (!lineMeta) continue;

    const lineEnd = lineMeta.bufferStart + lineMeta.bufferText.length;
    if (cursorOffset <= lineEnd) {
      return {
        ...wrappedLayout,
        cursorLine: index,
        cursorCol: toDisplayColumn(
          line,
          lineMeta.bufferText,
          Math.max(0, cursorOffset - lineMeta.bufferStart)
        ),
      };
    }
  }

  const lastLineIndex = Math.max(wrappedLayout.displayLines.length - 1, 0);
  const lastLine = wrappedLayout.displayLines[lastLineIndex] ?? '';
  const lastLineMeta = wrappedLayout.lineMapping[lastLineIndex];

  return {
    ...wrappedLayout,
    cursorLine: lastLineIndex,
    cursorCol: lastLineMeta
      ? toDisplayColumn(
          lastLine,
          lastLineMeta.bufferText,
          Math.max(
            0,
            Math.min(
              cursorOffset - lastLineMeta.bufferStart,
              lastLineMeta.bufferText.length
            )
          )
        )
      : cursorOffset,
  };
}

/**
 * Buffer offset one visual row above (`-1`) or below (`1`) the cursor at the
 * same display column, clamped to the target row; `undefined` when the cursor
 * is already on the first or last row.
 */
export function moveTextInputCursorRow(
  layout: TextInputLayout,
  direction: -1 | 1
): number | undefined {
  const targetIndex = layout.cursorLine + direction;
  const targetRow = layout.displayLines[targetIndex];
  const targetMeta = layout.lineMapping[targetIndex];
  if (targetRow === undefined || targetMeta === undefined) return undefined;
  return (
    targetMeta.bufferStart +
    toBufferColumn(
      targetRow,
      targetMeta.bufferText,
      Math.min(layout.cursorCol, targetRow.length)
    )
  );
}

/**
 * Windows a wrapped input layout around its cursor.
 */
export function getTextInputViewport({
  layout,
  maxVisibleRows,
}: {
  layout: TextInputLayout;
  maxVisibleRows?: number;
}): TextInputViewport {
  const safeMaxVisibleRows =
    maxVisibleRows !== undefined && maxVisibleRows > 0
      ? Math.max(1, Math.floor(maxVisibleRows))
      : layout.displayLines.length;
  const isViewported = layout.displayLines.length > safeMaxVisibleRows;

  if (!isViewported) {
    return {
      ...layout,
      hiddenAbove: 0,
      hiddenBelow: 0,
      isViewported: false,
      rowCount: layout.displayLines.length,
    };
  }

  const maxStart = Math.max(0, layout.displayLines.length - safeMaxVisibleRows);
  const startLine = Math.max(
    0,
    Math.min(maxStart, layout.cursorLine - safeMaxVisibleRows + 1)
  );
  const endLine = startLine + safeMaxVisibleRows;

  return {
    displayLines: layout.displayLines.slice(startLine, endLine),
    lineMapping: layout.lineMapping.slice(startLine, endLine),
    cursorLine: Math.max(0, layout.cursorLine - startLine),
    cursorCol: layout.cursorCol,
    hiddenAbove: startLine,
    hiddenBelow: Math.max(0, layout.displayLines.length - endLine),
    isViewported: true,
    rowCount: safeMaxVisibleRows,
  };
}
