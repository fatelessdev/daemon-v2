import { physicalRowEnds } from '@/components/chat/wrapText';
import type {
  TextInputLayout,
  TextInputLayoutLineMapping,
  TextInputViewport,
  TextInputWrappedLayout,
} from '@/components/types';
import {
  getGraphemeSegmenter,
  normalizeVisibleNFC,
  stripAnsiSequences,
} from '@/utils/displayWidth';

// Buffer text as a row shows it: what a terminal places in cells, styling
// kept, in NFC, so a row's columns are NFC columns and Up/Down can carry a
// column from one row to the next.
function displayText(bufferText: string): string {
  return normalizeVisibleNFC(stripAnsiSequences(bufferText, true));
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
    // Where each row ends in the line; a row's buffer text is that raw slice,
    // and shows as it is when the line is its own visible NFC text.
    const { ends, visible } = physicalRowEnds(
      rawLine,
      safeWidth,
      rawIndex === 0 ? firstRowWidth : safeWidth
    );
    const shownAsIs = visible === rawLine;

    let lineOffset = 0;
    for (const rowEnd of ends) {
      const bufferText = rawLine.slice(lineOffset, rowEnd);
      displayLines.push(shownAsIs ? bufferText : displayText(bufferText));
      lineMapping.push({
        rawLineIndex: rawIndex,
        isWrapped: ends.length > 1,
        bufferStart: bufferPos + lineOffset,
        bufferText,
      });
      lineOffset = rowEnd;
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
    displayText(bufferText.slice(0, bufferColumn)).length
  );
}

function clusterBoundaryAtOrAfter(text: string, index: number): number {
  const cluster = getGraphemeSegmenter().segment(text).containing(index);
  if (cluster === undefined) return text.length;
  return cluster.index === index
    ? index
    : cluster.index + cluster.segment.length;
}

/**
 * Offset into a row's buffer text of a display column, never splitting a
 * grapheme cluster or a character NFC composed or expanded.
 */
export function toBufferColumn(
  row: string,
  bufferText: string,
  column: number
): number {
  const displayColumn = clusterBoundaryAtOrAfter(row, column);
  if (row === bufferText) return displayColumn;
  const displayed = row.slice(0, displayColumn);
  for (let end = 0; end < bufferText.length; end++) {
    const normalized = displayText(bufferText.slice(0, end));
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
