import chalk from 'chalk';

import { SGR_RESET } from '@/utils/constants';
import {
  ansiRuns,
  displayWidth as getDisplayWidth,
  expandTabStops,
  hasAnsiEscape,
  sgrWithoutControls,
  sliceByDisplayWidth,
  splitGraphemes,
} from '@/utils/displayWidth';
import { AnsiRunKind } from '@/utils/enums';
import {
  makeHyperlink,
  sanitizeHyperlinkUrl,
  supportsTerminalHyperlinks,
} from '@/utils/hyperlinks';
import { TerminalTruncationPosition } from '@/utils/terminalSegments/enums';
import type {
  TerminalSegment,
  TerminalStyle,
  TerminalTableInput,
  TwoSidedTerminalRowInput,
} from '@/utils/terminalSegments/types';

const ELLIPSIS = '…';
// C0 and C1 control characters other than the tab, which renders as columns.
const CONTROL_CHARACTER = /(?!\t)\p{Cc}/gu;

interface SanitizeTerminalTextOptions {
  preserveSgr?: boolean;
}

// The text a terminal would place in cells: every escape sequence (with
// `preserveSgr`, every one but SGR styling, minus the controls inside it) and
// every control is dropped.
export function sanitizeTerminalText(
  text: string,
  options?: SanitizeTerminalTextOptions
): string {
  let sanitized = '';
  for (const run of ansiRuns(text)) {
    if (run.kind === AnsiRunKind.Visible) {
      sanitized += run.text.replace(CONTROL_CHARACTER, '');
    } else if (run.kind === AnsiRunKind.Sgr && options?.preserveSgr) {
      sanitized += sgrWithoutControls(run.text);
    }
  }
  return sanitized;
}

export function textSegment(
  text: string,
  style?: TerminalStyle,
  options?: SanitizeTerminalTextOptions
): TerminalSegment {
  return {
    kind: 'text',
    text: sanitizeTerminalText(text, options),
    style,
  };
}

export function linkSegment(
  url: string,
  label: TerminalSegment[]
): TerminalSegment | null {
  const sanitizedUrl = sanitizeHyperlinkUrl(url);
  if (!sanitizedUrl) return null;

  return {
    kind: 'link',
    url: sanitizedUrl,
    label,
  };
}

/** The column the line reaches after tab-expanded `text` that starts at `column`. */
function columnAfter(text: string, column: number): number {
  const lineStart = text.lastIndexOf('\n') + 1;
  return (
    (lineStart === 0 ? column : 0) + getDisplayWidth(text.slice(lineStart))
  );
}

/**
 * Visits each text segment, links' labels included, with its text's tabs
 * expanded to the stops Ink draws them at on the unwrapped line, which is
 * where the segments' text starts.
 */
function forEachExpandedText(
  segments: TerminalSegment[],
  visit: (
    segment: Extract<TerminalSegment, { kind: 'text' }>,
    text: string,
    url: string | undefined
  ) => void
): void {
  let column = 0;
  const walk = (items: TerminalSegment[], url?: string) => {
    for (const segment of items) {
      if (segment.kind !== 'text') {
        walk(segment.label, segment.url);
        continue;
      }
      const text = expandTabStops(segment.text, column);
      column = columnAfter(text, column);
      visit(segment, text, url);
    }
  };
  walk(segments);
}

export function segmentsWidth(segments: TerminalSegment[]): number {
  let width = 0;
  forEachExpandedText(segments, (_segment, text) => {
    width += getDisplayWidth(text);
  });
  return width;
}

/** The visible characters of the segments, without styling or link targets. */
export function segmentsText(segments: TerminalSegment[]): string {
  return segments
    .map((segment) =>
      segment.kind === 'text' ? segment.text : segmentsText(segment.label)
    )
    .join('');
}

function slicePlainEndByDisplayWidth(text: string, maxWidth: number): string {
  if (maxWidth <= 0) return '';

  let width = 0;
  let result = '';
  const chars = splitGraphemes(text);
  for (let index = chars.length - 1; index >= 0; index--) {
    const char = chars[index]!;
    const charWidth = getDisplayWidth(char);
    if (width + charWidth > maxWidth) break;
    result = `${char}${result}`;
    width += charWidth;
  }
  return result;
}

function resetIfStyled(original: string, text: string): string {
  if (!hasAnsiEscape(original)) return text;
  return text.endsWith(SGR_RESET) ? text : `${text}${SGR_RESET}`;
}

function truncateTerminalText(
  text: string,
  maxWidth: number,
  position: TerminalTruncationPosition = TerminalTruncationPosition.End
): string {
  const width = Math.max(0, Math.floor(maxWidth));
  if (width <= 0) return '';
  if (getDisplayWidth(text) <= width) return text;

  if (width <= getDisplayWidth(ELLIPSIS)) return ELLIPSIS;

  const availableWidth = width - getDisplayWidth(ELLIPSIS);
  if (position === TerminalTruncationPosition.Start) {
    return `${ELLIPSIS}${slicePlainEndByDisplayWidth(
      sanitizeTerminalText(text),
      availableWidth
    )}`;
  }

  if (position === TerminalTruncationPosition.Middle) {
    const startWidth = Math.ceil(availableWidth / 2);
    const tail = availableWidth - startWidth;
    const { slice: start } = sliceByDisplayWidth(text, startWidth);
    const end = slicePlainEndByDisplayWidth(sanitizeTerminalText(text), tail);
    return resetIfStyled(text, `${start}${ELLIPSIS}${end}`);
  }

  const { slice } = sliceByDisplayWidth(text, availableWidth);
  return resetIfStyled(text, `${slice}${ELLIPSIS}`);
}

export function wrapTerminalText(
  text: string,
  width: number,
  maxRows: number
): string[] {
  const boundedWidth = Math.max(1, Math.floor(width));
  const boundedRows = Math.max(1, Math.floor(maxRows));
  // Tables and issue lines retain all text. Segment once instead of scanning
  // and copying the entire remaining suffix for every output row.
  if (boundedRows >= text.length && !hasAnsiEscape(text)) {
    const rows: string[] = [];
    let row = '';
    let rowWidth = 0;
    for (const grapheme of splitGraphemes(text)) {
      const graphemeWidth = getDisplayWidth(grapheme);
      if (row && rowWidth + graphemeWidth > boundedWidth) {
        rows.push(row);
        row = '';
        rowWidth = 0;
      }
      row += grapheme;
      rowWidth += graphemeWidth;
    }
    if (row) rows.push(row);
    return rows.length > 0 ? rows : [''];
  }

  let rest = text;
  const rows: string[] = [];

  for (let rowIndex = 0; rowIndex < boundedRows && rest; rowIndex++) {
    const isLastRow = rowIndex === boundedRows - 1;
    if (getDisplayWidth(rest) <= boundedWidth) {
      rows.push(rest);
      break;
    }

    if (isLastRow) {
      rows.push(
        truncateTerminalText(
          rest,
          boundedWidth,
          TerminalTruncationPosition.Middle
        )
      );
      break;
    }

    const { slice, rest: nextRest } = sliceByDisplayWidth(rest, boundedWidth);
    if (!slice) {
      rows.push(
        truncateTerminalText(rest, boundedWidth, TerminalTruncationPosition.End)
      );
      break;
    }
    rows.push(slice);
    rest = nextRest;
  }

  return rows.length > 0 ? rows : [''];
}

/** Plain, borderless tables. Wrap values rather than losing IDs or diagnostics. */
export function formatTerminalTable({
  columns,
  rows,
  width = process.stdout.isTTY ? process.stdout.columns || 100 : 100,
}: TerminalTableInput): string {
  if (columns.length === 0) return '';
  const clean = (value: string) =>
    sanitizeTerminalText(value).replace(/\s+/gu, ' ').trim();
  const titles = columns.map((column) => clean(column.title));
  const cells = rows.map((row) =>
    columns.map((_, index) => clean(row[index] ?? ''))
  );
  const available = Number.isFinite(width)
    ? Math.max(1, Math.floor(width))
    : 100;
  const minimums = titles.map((title) => Math.max(1, getDisplayWidth(title)));
  const widths = columns.map((column, index) =>
    Math.max(
      minimums[index]!,
      Math.min(
        column.maxWidth ?? 40,
        Math.max(
          minimums[index]!,
          ...cells.map((row) => getDisplayWidth(row[index]!))
        )
      )
    )
  );
  const gap = 2;
  const totalWidth = () =>
    widths.reduce((sum, value) => sum + value, 0) + gap * (columns.length - 1);
  const wrap = (value: string, cellWidth: number) =>
    wrapTerminalText(value, cellWidth, Math.max(1, value.length));

  if (
    minimums.reduce((sum, value) => sum + value, 0) +
      gap * (columns.length - 1) >
    available
  ) {
    return cells
      .map((row) =>
        row
          .map((cell, index) =>
            wrap(`${titles[index]}: ${cell}`, available).join('\n')
          )
          .join('\n')
      )
      .join('\n\n');
  }

  while (totalWidth() > available) {
    let widest = -1;
    for (let index = 0; index < widths.length; index++) {
      if (
        widths[index]! > minimums[index]! &&
        (widest === -1 || widths[index]! > widths[widest]!)
      ) {
        widest = index;
      }
    }
    if (widest === -1) break;
    widths[widest] = widths[widest]! - 1;
  }

  return [titles, ...cells]
    .flatMap((row) => {
      const wrapped = row.map((cell, index) => wrap(cell, widths[index]!));
      const height = Math.max(...wrapped.map((cell) => cell.length));
      return Array.from({ length: height }, (_, line) =>
        wrapped
          .map((cell, index) => {
            const value = cell[line] ?? '';
            const padding = ' '.repeat(widths[index]! - getDisplayWidth(value));
            return columns[index]?.align === 'right'
              ? padding + value
              : value + padding;
          })
          .join(' '.repeat(gap))
          .trimEnd()
      );
    })
    .join('\n');
}

function applyStyle(text: string, style?: TerminalStyle): string {
  if (!style) return text;

  let styled = chalk;
  if (style.color) {
    switch (style.color) {
      case 'black':
        styled = styled.black;
        break;
      case 'blue':
        styled = styled.blue;
        break;
      case 'cyan':
        styled = styled.cyan;
        break;
      case 'gray':
      case 'grey':
        styled = styled.gray;
        break;
      case 'green':
        styled = styled.green;
        break;
      case 'magenta':
        styled = styled.magenta;
        break;
      case 'red':
        styled = styled.red;
        break;
      case 'white':
        styled = styled.white;
        break;
      case 'yellow':
        styled = styled.yellow;
        break;
      default:
        styled = styled.hex(style.color);
    }
  }
  if (style.bold) styled = styled.bold;
  if (style.dim) styled = styled.dim;
  if (style.italic) styled = styled.italic;
  if (style.strikethrough) styled = styled.strikethrough;
  return styled(text);
}

interface TerminalAtom {
  text: string;
  width: number;
  style?: TerminalStyle;
  url?: string;
}

function terminalStylesEqual(
  left: TerminalStyle | undefined,
  right: TerminalStyle | undefined
): boolean {
  return (
    (left?.color ?? '') === (right?.color ?? '') &&
    Boolean(left?.bold) === Boolean(right?.bold) &&
    Boolean(left?.dim) === Boolean(right?.dim) &&
    Boolean(left?.italic) === Boolean(right?.italic) &&
    Boolean(left?.strikethrough) === Boolean(right?.strikethrough)
  );
}

function flattenSegments(
  segments: TerminalSegment[],
  splitIntoGraphemes = false
): TerminalAtom[] {
  const atoms: TerminalAtom[] = [];
  forEachExpandedText(segments, (segment, text, url) => {
    const parts = splitIntoGraphemes ? splitGraphemes(text) : [text];
    for (const char of parts) {
      atoms.push({
        text: char,
        width: getDisplayWidth(char),
        style: segment.style,
        url,
      });
    }
  });
  return atoms;
}

function atomsWidth(atoms: TerminalAtom[]): number {
  return atoms.reduce((width, atom) => width + atom.width, 0);
}

function isWhitespaceAtom(atom: TerminalAtom): boolean {
  return /\s/.test(atom.text);
}

function tokenizeAtoms(atoms: TerminalAtom[]): TerminalAtom[][] {
  const tokens: TerminalAtom[][] = [];
  let current: TerminalAtom[] = [];
  let currentIsWhitespace: boolean | undefined;

  for (const atom of atoms) {
    const atomIsWhitespace = isWhitespaceAtom(atom);
    if (
      current.length > 0 &&
      currentIsWhitespace !== undefined &&
      currentIsWhitespace !== atomIsWhitespace
    ) {
      tokens.push(current);
      current = [];
    }

    current.push(atom);
    currentIsWhitespace = atomIsWhitespace;
  }

  if (current.length > 0) tokens.push(current);
  return tokens;
}

function wrapTerminalAtoms(
  atoms: TerminalAtom[],
  width: number
): TerminalAtom[][] {
  const boundedWidth = Math.max(1, Math.floor(width));
  const rows: TerminalAtom[][] = [];
  let current: TerminalAtom[] = [];
  let currentWidth = 0;

  const pushCurrent = () => {
    rows.push(current);
    current = [];
    currentWidth = 0;
  };
  const place = (atom: TerminalAtom) => {
    current.push(atom);
    currentWidth += atom.width;
  };

  for (const token of tokenizeAtoms(atoms)) {
    const tokenWidth = atomsWidth(token);
    if (currentWidth + tokenWidth <= boundedWidth) {
      for (const atom of token) place(atom);
      continue;
    }

    if (isWhitespaceAtom(token[0]!)) {
      // Carrying the overflow to the next row would indent it by a space.
      for (const atom of token) {
        if (currentWidth + atom.width > boundedWidth) break;
        place(atom);
      }
      continue;
    }

    // A word that fits a row starts one; a longer one is cut at each row's
    // end, from where the row stands.
    if (tokenWidth <= boundedWidth) pushCurrent();
    for (const atom of token) {
      if (currentWidth + atom.width > boundedWidth) {
        if (current.length > 0) pushCurrent();
        if (atom.width > boundedWidth) {
          const text = truncateTerminalText(
            atom.text,
            boundedWidth,
            TerminalTruncationPosition.End
          );
          rows.push([{ ...atom, text, width: getDisplayWidth(text) }]);
          continue;
        }
      }
      place(atom);
    }
  }

  if (current.length > 0) rows.push(current);
  return rows.length > 0 ? rows : [[]];
}

function renderTerminalAtomRow(row: TerminalAtom[]): string {
  let rendered = '';
  let run = '';
  let runStyle: TerminalStyle | undefined;
  let runUrl: string | undefined;

  const flush = () => {
    if (!run) return;
    const styled = applyStyle(run, runStyle);
    rendered += runUrl ? makeHyperlink(styled, runUrl) : styled;
    run = '';
  };

  for (const atom of row) {
    if (
      run &&
      (runUrl !== atom.url || !terminalStylesEqual(runStyle, atom.style))
    ) {
      flush();
    }

    run += atom.text;
    runStyle = atom.style;
    runUrl = atom.url;
  }

  flush();
  return rendered;
}

export function renderWrappedTerminalRows(
  segments: TerminalSegment[],
  width: number
): string[] {
  const boundedWidth = Math.max(1, Math.floor(width));
  const wholeSegments = flattenSegments(segments);
  if (atomsWidth(wholeSegments) <= boundedWidth) {
    return [renderTerminalAtomRow(wholeSegments)];
  }
  return wrapTerminalAtoms(flattenSegments(segments, true), boundedWidth).map(
    renderTerminalAtomRow
  );
}

/**
 * Plain `text`, sanitized and wrapped to `width` columns line by line. Ink's
 * own wrap keeps the space a row broke at, so a row that fills its width
 * exactly pushes that space onto the next row's first column.
 */
export function wordWrapTerminalText(text: string, width: number): string {
  return text
    .split('\n')
    .flatMap((line) => renderWrappedTerminalRows([textSegment(line)], width))
    .join('\n');
}

function truncateSegmentsFrom(
  segments: TerminalSegment[],
  maxWidth: number,
  position: TerminalTruncationPosition,
  startColumn: number
): { segments: TerminalSegment[]; width: number; column: number } {
  const truncated: TerminalSegment[] = [];
  let remaining = Math.max(0, maxWidth);
  let column = startColumn;

  for (const segment of segments) {
    if (remaining <= 0) break;

    if (segment.kind === 'text') {
      const text = expandTabStops(segment.text, column);
      const width = getDisplayWidth(text);
      if (width <= remaining) {
        truncated.push(text === segment.text ? segment : { ...segment, text });
        remaining -= width;
        column = columnAfter(text, column);
        continue;
      }

      const slice = truncateTerminalText(text, remaining, position);
      if (slice) {
        truncated.push({ ...segment, text: slice });
        remaining -= getDisplayWidth(slice);
      }
      break;
    }

    const label = truncateSegmentsFrom(
      segment.label,
      remaining,
      position,
      column
    );
    if (label.width <= 0) break;
    truncated.push({ ...segment, label: label.segments });
    remaining -= label.width;
    column = label.column;
  }

  return {
    segments: truncated,
    width: Math.max(0, maxWidth) - remaining,
    column,
  };
}

/**
 * The segments cut to `maxWidth`. Each tab is expanded to the spaces that
 * reach its stop on the line the segments start, so the result is exactly as
 * wide as measured wherever it is drawn, after other text included.
 */
export function truncateSegments(
  segments: TerminalSegment[],
  maxWidth: number,
  position: TerminalTruncationPosition = TerminalTruncationPosition.End
): TerminalSegment[] {
  return truncateSegmentsFrom(segments, maxWidth, position, 0).segments;
}

function renderSegments(segments: TerminalSegment[]): string {
  return segments
    .map((segment) => {
      if (segment.kind === 'text') {
        return applyStyle(segment.text, segment.style);
      }

      const label = renderSegments(segment.label);
      if (!label) return '';
      return supportsTerminalHyperlinks()
        ? makeHyperlink(label, segment.url)
        : label;
    })
    .join('');
}

export function renderTerminalLine(
  segments: TerminalSegment[],
  width: number,
  position: TerminalTruncationPosition = TerminalTruncationPosition.End
): string {
  return renderSegments(
    truncateSegments(segments, Math.max(1, Math.floor(width)), position)
  );
}

export function renderTwoSidedTerminalRow({
  left = [],
  right = [],
  width,
  gap = 1,
}: TwoSidedTerminalRowInput): string {
  const boundedWidth = Math.max(1, Math.floor(width));
  const boundedGap = Math.max(0, Math.floor(gap));
  const rightSegments = truncateSegments(right, boundedWidth);
  const rightWidth = segmentsWidth(rightSegments);
  const minimumGap = rightWidth > 0 ? boundedGap : 0;
  const leftBudget = Math.max(0, boundedWidth - rightWidth - minimumGap);
  const leftSegments = truncateSegments(left, leftBudget);
  const leftWidth = segmentsWidth(leftSegments);
  const actualGap = Math.max(0, boundedWidth - leftWidth - rightWidth);

  return `${renderSegments(leftSegments)}${' '.repeat(actualGap)}${renderSegments(
    rightSegments
  )}`;
}
