import { colorize, type StyledChar } from 'ink';

import { GitProvider } from '@factory/droid-sdk-core/protocol/daemon';
import { assertNever } from '@factory/utils/errors';
import {
  getPullRequestIdentityKey,
  parseSupportedPullRequest,
} from '@factory/utils/git';

import { ASSISTANT_MESSAGE_MARKER } from '@/components/chat/constants';
import { FooterNoticeTone } from '@/components/enums';
import {
  MOUSE_COPY_HINT_MS,
  MOUSE_COPY_NOTICE_MS,
  MOUSE_FOCUS_CLICK_MS,
  MOUSE_HOVER_CONTRAST_MIX,
  MOUSE_HOVER_DARK_MIX,
  MOUSE_HOVER_FILLED_MIX,
  MOUSE_HOVER_LIGHT_MIX,
  MOUSE_LINK_WRAP_SLACK,
  MOUSE_WORD_WRAP_SLACK,
  MOUSE_SELECTION_DARK_MIX,
  MOUSE_SELECTION_LIGHT_MIX,
  MOUSE_SELECTION_WORD_ROWS,
  MOUSE_WHEEL_BURST_MS,
  MOUSE_WHEEL_ROWS,
  MOUSE_WHEEL_STREAM_MS,
} from '@/components/mouse/constants';
import {
  MouseCopyRegionKind,
  MouseSelectionRowRole,
} from '@/components/mouse/enums';
import type {
  ColumnSpan,
  MouseCopyLayout,
  MouseCopyNotice,
  MouseCopyRow,
  MouseCopyRows,
  MouseCopySourceLine,
  MouseCopyTableCell,
  MouseCopyTableRow,
  MouseFrame,
  MouseHover,
  MouseHoverSpan,
  MouseRowSourceBlock,
  MouseRowSourceRow,
  MouseSelectedRow,
  MouseSelectionArea,
  MouseSelectionCell,
  MouseSelectionRowCells,
  MouseSelectionShape,
  MouseTableSelection,
  MouseWheel,
  MouseWrappedRunPiece,
} from '@/components/mouse/types';
import { getI18n } from '@/i18n';
import { getThemeEngine } from '@/theme/ThemeEngine';
import {
  displayWidth,
  stripAnsiSequences,
  visibleUnits,
} from '@/utils/displayWidth';
import { SelectionCopyKind } from '@/utils/enums';
import { getBareUrlAt, getWebUrl, osc8Target } from '@/utils/hyperlinks';
import { answersOnlyAsVt100 } from '@/utils/terminalCapabilityProbe';
import { getTerminalInfo } from '@/utils/terminalInfo';
import type { SelectionCopyResult } from '@/utils/types';

/**
 * A frame row's text with one UTF-16 unit per cell, so an index into it is
 * a column: a wide character's trailing cell and a cell holding several
 * units read as U+0001.
 */
export function getFrameRowText(
  row: readonly (StyledChar | undefined)[] | undefined
): string {
  let text = '';
  // A write past the frame's edge can leave holes past it.
  for (const cell of row ?? []) {
    text += cell?.value.length === 1 ? cell.value : '\u0001';
  }
  return text;
}

/** {@link getFrameRowText} of a row's cells as a selection reads them. */
function getCellsText(cells: readonly string[]): string {
  return cells.map((value) => (value.length === 1 ? value : '\u0001')).join('');
}
// A word character or "&" before "#" makes it part of something else (an
// anchor, an entity), and "…" after it ends a reference cut short.
const PULL_REQUEST_REFERENCE = /(?<![\w&])#[1-9]\d{0,5}(?![\w…])/g;

/** The pull request reference, such as `#1234`, over `column` of a frame row's `text`. */
export function getPullRequestReferenceAt(
  text: string,
  column: number
): (ColumnSpan & { number: number }) | undefined {
  for (const match of text.matchAll(PULL_REQUEST_REFERENCE)) {
    const start = match.index;
    const end = start + match[0].length - 1;
    if (column < start) return undefined;
    if (column > end) continue;
    return { start, end, number: Number(match[0].slice(1)) };
  }
  return undefined;
}

/**
 * The URL a reference to pull request `number` opens, from `knownUrls`,
 * the pull requests the caller knows: the one numbered so, else that
 * number in the one repository they all share. None where neither tells.
 * Only GitHub numbers its pull requests `#N`; GitLab's `#N` is an issue.
 * Under four digits a `#N` is as often a step or an issue in prose, and six
 * also spell a hex color (`#111111`), so those open only a known request.
 */
export function resolvePullRequestReferenceUrl(
  number: number,
  knownUrls: Iterable<string>
): string | undefined {
  // Repositories by provider, host and case-insensitive path, with the
  // GitHub URL a guessed number would open in.
  const repositories = new Map<string, string | undefined>();
  const numbered = new Map<string, string>();
  for (const url of knownUrls) {
    const known = parseSupportedPullRequest(url);
    if (!known) continue;
    const gitHub = known.provider === GitProvider.GitHub;
    const key = `${known.provider}:${new URL(known.url).host}/${known.repositoryPath.toLowerCase()}`;
    if (!repositories.has(key)) {
      repositories.set(
        key,
        gitHub ? known.url.slice(0, known.url.lastIndexOf('/pull/')) : undefined
      );
    }
    const identity = getPullRequestIdentityKey(known.url);
    if (
      gitHub &&
      known.number === number &&
      identity &&
      !numbered.has(identity)
    ) {
      numbered.set(identity, known.url);
    }
  }
  if (numbered.size > 0) {
    return numbered.size === 1 ? [...numbered.values()][0] : undefined;
  }
  const [repository] = repositories.values();
  return repositories.size === 1 &&
    repository !== undefined &&
    number >= 1000 &&
    number < 100_000
    ? `${repository}/pull/${number}`
    : undefined;
}

/**
 * `text` as {@link getFrameRowText} reads it from the cells that draw it, so
 * it can be found in a row's text.
 */
function toFrameText(text: string): string {
  let frameText = '';
  for (const character of text) {
    const width = displayWidth(character);
    frameText +=
      (character.length === 1 ? character : '\u0001') +
      '\u0001'.repeat(Math.max(0, width - 1));
  }
  return frameText;
}

/**
 * The columns of the last `text` a frame row draws at or after column
 * `from`. Text drawn at a row's right end (the header's notice) can also
 * appear in what is drawn left of it (the title).
 */
export function findFrameText(
  row: readonly StyledChar[] | undefined,
  text: string,
  from = 0
): ColumnSpan | undefined {
  const frameText = toFrameText(text);
  if (frameText === '') return undefined;
  const start = getFrameRowText(row).lastIndexOf(frameText);
  return start < from
    ? undefined
    : { start, end: start + frameText.length - 1 };
}

/** The target under a hovering pointer, keyed by the cells it tints. */
export function createMouseHover(
  spans: readonly MouseHoverSpan[],
  {
    contrastGlyph = false,
    text,
  }: { contrastGlyph?: boolean; text?: string } = {}
): MouseHover | undefined {
  if (spans.length === 0) return undefined;
  const cells = spans
    .map((span) => `${span.row}:${span.start}-${span.end}`)
    .join(',');
  return {
    key: `${cells}|${contrastGlyph ? 1 : 0}|${text ?? ''}`,
    spans,
    contrastGlyph,
    text,
  };
}
type Rgb = readonly [number, number, number];

const SGR_BACKGROUND_END = '\u001B[49m';
const SGR_FOREGROUND_END = '\u001B[39m';
const BLACK: Rgb = [0, 0, 0];
const WHITE: Rgb = [255, 255, 255];
// xterm's defaults for the 16 indexed colors.
const ANSI_16_RGB: readonly Rgb[] = [
  [0, 0, 0],
  [205, 0, 0],
  [0, 205, 0],
  [205, 205, 0],
  [0, 0, 238],
  [205, 0, 205],
  [0, 205, 205],
  [229, 229, 229],
  [127, 127, 127],
  [255, 0, 0],
  [0, 255, 0],
  [255, 255, 0],
  [92, 92, 255],
  [255, 0, 255],
  [0, 255, 255],
  [255, 255, 255],
];

function getAnsi256Rgb(index: number): Rgb | undefined {
  if (index < 16) return ANSI_16_RGB[index];
  if (index < 232) {
    const cube = index - 16;
    const level = (step: number) => (step === 0 ? 0 : 55 + step * 40);
    return [
      level(Math.floor(cube / 36)),
      level(Math.floor(cube / 6) % 6),
      level(cube % 6),
    ];
  }
  if (index < 256) {
    const gray = 8 + (index - 232) * 10;
    return [gray, gray, gray];
  }
  return undefined;
}

function getSgrParams(code: string): number[] | undefined {
  if (!code.startsWith('\u001B[') || !code.endsWith('m')) return undefined;
  const params = code.slice(2, -1);
  return /^[\d;]+$/.test(params) ? params.split(';').map(Number) : undefined;
}

/** The color an SGR code sets, in its 24-bit, 256-color or 16-color form. */
function parseSgrColor(code: string): Rgb | undefined {
  const params = getSgrParams(code);
  const [kind = -1, mode, first = -1, second = -1, third = -1] = params ?? [];
  if (kind === 38 || kind === 48) {
    if (mode === 2 && params?.length === 5) return [first, second, third];
    return mode === 5 && params?.length === 3
      ? getAnsi256Rgb(first)
      : undefined;
  }
  if (params?.length !== 1) return undefined;
  const base = kind % 10;
  if (base > 7) return undefined;
  const tens = Math.floor(kind / 10);
  if (tens === 3 || tens === 4) return ANSI_16_RGB[base];
  return tens === 9 || tens === 10 ? ANSI_16_RGB[base + 8] : undefined;
}

function parseHexColor(hex: string | undefined): Rgb | undefined {
  if (hex === undefined || !/^#[\da-f]{6}$/i.test(hex)) return undefined;
  const channel = (start: number) =>
    Number.parseInt(hex.slice(start, start + 2), 16);
  return [channel(1), channel(3), channel(5)];
}

function getCellColor(cell: StyledChar, endCode: string): Rgb | undefined {
  const style = cell.styles.find((candidate) => candidate.endCode === endCode);
  return style && parseSgrColor(style.code);
}

function mixRgb(from: Rgb, to: Rgb, amount: number): Rgb {
  const mix = (channel: 0 | 1 | 2) =>
    Math.round(from[channel] + (to[channel] - from[channel]) * amount);
  return [mix(0), mix(1), mix(2)];
}

function getTerminalBackgroundToward(
  darkMix: number,
  lightMix: number
): string | undefined {
  const theme = getThemeEngine();
  const { background, foreground } = theme.getTerminalColors();
  const from = parseHexColor(background);
  const to = parseHexColor(foreground);
  if (!from || !to) return undefined;
  const mixed = mixRgb(
    from,
    to,
    theme.getActiveThemeAppearance() === 'light' ? lightMix : darkMix
  );
  return `#${mixed.map((channel) => channel.toString(16).padStart(2, '0')).join('')}`;
}

/**
 * The background a hovered target without its own takes: the theme's
 * terminal background moved a little toward its foreground, lighter on a
 * dark theme and darker on a light one, and apart from a selected row's.
 */
export function getMouseHoverBackground(): string | undefined {
  return getTerminalBackgroundToward(
    MOUSE_HOVER_DARK_MIX,
    MOUSE_HOVER_LIGHT_MIX
  );
}

/** The background selected text takes, the same way further from the theme's. */
export function getMouseSelectionBackground(): string | undefined {
  return getTerminalBackgroundToward(
    MOUSE_SELECTION_DARK_MIX,
    MOUSE_SELECTION_LIGHT_MIX
  );
}

/**
 * `cell` with `color` set as Ink writes colors, at the depth it detected
 * for the terminal; unchanged where it writes none.
 */
function withSgrColor(
  cell: StyledChar,
  color: Rgb,
  background: boolean,
  codes: Map<string, string>
): StyledChar {
  const rgb = `rgb(${color.join(',')})`;
  const cacheKey = `${background ? 'bg' : 'fg'}:${rgb}`;
  let code = codes.get(cacheKey);
  if (code === undefined) {
    const styled = colorize(
      '\u0000',
      rgb,
      background ? 'background' : 'foreground'
    );
    code = styled.slice(0, styled.indexOf('\u0000'));
    codes.set(cacheKey, code);
  }
  if (code === '') return cell;
  const endCode = background ? SGR_BACKGROUND_END : SGR_FOREGROUND_END;
  return {
    ...cell,
    styles: [
      ...cell.styles.filter((style) => style.endCode !== endCode),
      { type: 'ansi', code, endCode },
    ],
  };
}

/**
 * Tints the cells `hover` covers in a frame whose surface starts at
 * `origin`, replacing them: a cell without a background takes
 * `plainBackground`, one with its own (a tab) moves toward its first glyph's
 * color, and a contrast glyph toward more contrast with its background.
 * Cells that no longer read the hover's text are left alone.
 */
export function paintMouseHover(
  cells: StyledChar[][],
  origin: { x: number; y: number },
  hover: MouseHover,
  plainBackground: string | undefined
): void {
  const plain = parseHexColor(plainBackground);
  const codes = new Map<string, string>();
  for (const span of hover.spans) {
    const row = cells[origin.y + span.row];
    if (!row) continue;
    const start = origin.x + span.start;
    const end = Math.min(row.length - 1, origin.x + span.end);
    if (
      hover.text !== undefined &&
      getFrameRowText(row).slice(start, end + 1) !== toFrameText(hover.text)
    ) {
      continue;
    }
    let ink = start;
    while (ink < end && row[ink]?.value === ' ') ink++;
    const inkCell = row[ink];
    const toward = inkCell && getCellColor(inkCell, SGR_FOREGROUND_END);
    for (let column = start; column <= end; column++) {
      const cell = row[column];
      if (!cell) continue;
      const filled = getCellColor(cell, SGR_BACKGROUND_END);
      const background = filled
        ? toward && mixRgb(filled, toward, MOUSE_HOVER_FILLED_MIX)
        : plain;
      if (!background) continue;
      let painted = withSgrColor(cell, background, true, codes);
      const foreground =
        hover.contrastGlyph && cell.value.trim() !== ''
          ? getCellColor(cell, SGR_FOREGROUND_END)
          : undefined;
      if (foreground) {
        const lit = background[0] + background[1] + background[2] > 384;
        painted = withSgrColor(
          painted,
          mixRgb(foreground, lit ? BLACK : WHITE, MOUSE_HOVER_CONTRAST_MIX),
          false,
          codes
        );
      }
      row[column] = painted;
    }
  }
}

// Ink writes italic text, as a code block's language label is drawn, with this code.
const SGR_ITALIC = '\u001B[3m';
// A quote's bar, and a code block's border, which draws its language label
// right after it.
const SELECTION_QUOTE_BAR = '│';
const SGR_INVERSE: StyledChar['styles'][number] = {
  type: 'ansi',
  code: '\u001B[7m',
  endCode: '\u001B[27m',
};

/**
 * `width` columns of a frame row from column `x`, one string per column: a
 * wide character's second cell is `''`, and a cell nothing was written to
 * a space.
 */
export function getFrameRowCells(
  row: readonly (StyledChar | undefined)[] | undefined,
  x: number,
  width: number
): MouseSelectionRowCells {
  const cells: string[] = [];
  let inked = false;
  let italic = true;
  for (let column = x; column < x + width; column++) {
    const cell = row?.[column];
    const value = cell?.value ?? ' ';
    cells.push(value);
    // A code block's border is drawn upright beside its italic label.
    if (cell && value.trim() !== '' && value !== SELECTION_QUOTE_BAR) {
      inked = true;
      if (!cell.styles.some((style) => style.code === SGR_ITALIC)) {
        italic = false;
      }
    }
  }
  return { cells, italic: inked && italic };
}

// iTerm2's word characters, plus what URLs and paths carry, so a double
// click takes either whole. A wide character's second cell stays in its word.
const SELECTION_WORD_CHARACTER =
  /^(?:|[\p{L}\p{N}\p{M}_\-./\\~:@%+=?&#*!$,;])$/u;
// Punctuation that ends a sentence after a word rather than belonging to it.
const SELECTION_WORD_TRAILING = /^[.,;:!?]$/;
const SELECTION_RESULT_GUTTER = '↳';

function isSelectionWordCell(cells: readonly string[], index: number): boolean {
  const cell = cells[index];
  return cell !== undefined && SELECTION_WORD_CHARACTER.test(cell);
}

/** A box-drawing cell, such as a quote's border. */
function isBorderCell(cell: string | undefined): boolean {
  return cell !== undefined && /[\u2500-\u257f]/.test(cell);
}

/**
 * A border drawn as a gutter, such as a quote's: a box-drawing cell a space
 * follows or that starts its row's ink. One inside a URL's path is neither.
 */
function isGutterCell(cells: readonly string[], index: number): boolean {
  return (
    isBorderCell(cells[index]) &&
    (cells[index + 1] === ' ' ||
      cells.slice(0, index).every((cell) => cell === ' ' || isBorderCell(cell)))
  );
}

/**
 * Where the text of a row drawn inside a box's frame ends, exclusive: short
 * of the border and padding right of it, which mirror those left of it, as
 * a bordered panel's do. Undefined on a row no frame closes on the right.
 */
function getFramedRowEnd(cells: readonly string[]): number | undefined {
  const left = cells.findIndex((value) => value !== ' ');
  const right = cells.findLastIndex((value) => value !== ' ');
  if (
    left < 0 ||
    right <= left ||
    left !== cells.length - 1 - right ||
    !isBorderCell(cells[left]) ||
    !isBorderCell(cells[right])
  ) {
    return undefined;
  }
  let padding = 0;
  while (
    left + 1 + padding < right - 1 - padding &&
    cells[left + 1 + padding] === ' ' &&
    cells[right - 1 - padding] === ' '
  ) {
    padding++;
  }
  return right - padding;
}

/**
 * Whether a bare URL can run through the cell at `index`; a wide
 * character's second cell is ''.
 */
function isUrlCell(cells: readonly string[], index: number): boolean {
  const cell = cells[index];
  return (
    cell !== undefined &&
    cell !== ' ' &&
    !/[<>"'`]/.test(cell) &&
    !isGutterCell(cells, index)
  );
}

/** The cell of a table row a column is in; a separator's columns are in the cell before it. */
function getTableCellAt(
  cells: readonly MouseCopyTableCell[],
  column: number
): number {
  let index = 0;
  while (index + 1 < cells.length && cells[index + 1]!.start <= column) {
    index++;
  }
  return index;
}

interface MouseWrappedRunSize {
  rows: number;
  width: number;
  /** Whether rows below `line` are out of view, so a word may go on in them. */
  clippedBelow?: (line: number) => boolean;
  /** Whether `line` ends on its row, though no layout says so. */
  endsAt?: (line: number) => boolean;
}

/**
 * The run of cells `isRunCell` takes around `column` of `row` of an area's
 * rows, each `width` cells, joined across the rows it wraps onto, first to
 * last, and whether {@link MOUSE_SELECTION_WORD_ROWS} cut it short above,
 * or that limit or rows `clippedBelow` says are out of view below its last
 * row, unless `endsAt` says that row ends its line. A row
 * stopping within `slack` columns of the right edge on run cells goes on at
 * the next row's first ink past the same gutters, which may start left of
 * the row's own, as output wraps under its gutter without the line's own
 * indent, but not right of where the run starts, as a line indented
 * further does; nor where the two runs fit on one row: only a word too long
 * for a row is broken across rows, and a shorter one wraps after it whole.
 * Where `rowLayoutAt` gives a row's layout, that decides instead: the run
 * goes on only where its line goes on at the next row within a word. An
 * unanchored layout only stops the run where its line ends: its line was
 * found by text alone, and the row may draw the rest of a line out of view
 * that starts the same, so the row is otherwise read as drawn. A row a frame
 * closes on the right, such as a bordered panel's, has its edge inside that
 * frame.
 */
function getWrappedRun(
  rowCells: (line: number) => readonly string[],
  { rows, width, clippedBelow, endsAt }: MouseWrappedRunSize,
  row: number,
  column: number,
  isRunCell: (cells: readonly string[], index: number) => boolean,
  slack: number,
  rowLayoutAt?: (line: number) => MouseCopyLayout | undefined
):
  | { pieces: MouseWrappedRunPiece[]; cutAbove: boolean; cutBelow: boolean }
  | undefined {
  const layoutAt =
    rowLayoutAt &&
    ((line: number) => {
      const layout = rowLayoutAt(line);
      return layout?.unanchored ? undefined : layout;
    });
  const runAround = (cells: readonly string[], at: number): ColumnSpan => {
    let start = at;
    while (start > 0 && isRunCell(cells, start - 1)) start--;
    let end = at;
    while (end < cells.length - 1 && isRunCell(cells, end + 1)) end++;
    return { start, end };
  };
  // A row's first cell past any border, such as a quote's, which a word the
  // quote wraps continues after on its next row.
  const firstInk = (cells: readonly string[]) =>
    cells.findIndex((value) => value !== ' ' && !isBorderCell(value));
  // The borders drawn left of `end`: a word continues only on a row inside
  // the same ones.
  const bordersBefore = (cells: readonly string[], end: number) =>
    cells
      .slice(0, end)
      .filter((_, index) => isGutterCell(cells, index))
      .join('');
  // The column past a row's last, inside any frame drawn right of it.
  const edgeOf = (cells: readonly string[]) => getFramedRowEnd(cells) ?? width;
  const lastInk = (cells: readonly string[]) => {
    const end = getFramedRowEnd(cells) ?? cells.length;
    return cells.findLastIndex((value, index) => index < end && value !== ' ');
  };
  const wraps = (cells: readonly string[]) => {
    const end = lastInk(cells);
    return end >= edgeOf(cells) - slack && isRunCell(cells, end);
  };
  // Whether a row's line goes on at the next row within a word, by its
  // layout; undefined where none tells. A table's row goes on only where
  // the next row draws the same record and the cell `cellColumn` of row
  // `cellLine` is in wraps there within a word, and is otherwise told by
  // the cells as drawn.
  const continues = (
    line: number,
    cellColumn: number,
    cellLine: number
  ): boolean | undefined => {
    const layout = layoutAt?.(line);
    if (!layout) {
      // An unanchored layout still stops a run where its line ends: had it
      // guessed the wrong line, that selects too little rather than joining
      // another line's text.
      const guessed = rowLayoutAt?.(line);
      return guessed?.unanchored && !guessed.table && guessed.join !== ''
        ? false
        : undefined;
    }
    if (layout.table) {
      const next = layoutAt?.(line + 1);
      if (!next) return undefined;
      if (
        next.region !== layout.region ||
        next.table?.row !== layout.table.row
      ) {
        return false;
      }
      const at = layoutAt?.(cellLine)?.table;
      const cell =
        at && layout.table.cells[getTableCellAt(at.cells, cellColumn)];
      return cell?.join === '' ? undefined : false;
    }
    if (layout.join !== '') return false;
    return layoutAt?.(line + 1)?.region === layout.region ? true : undefined;
  };
  // Where a laid out row's text starts and ends, inside any frame it is
  // drawn in.
  const textStart = (cells: readonly string[], line: number) => {
    let start = layoutAt?.(line)?.content ?? 0;
    while (cells[start] === ' ') start++;
    return start < cells.length ? start : -1;
  };
  const textEnd = (cells: readonly string[], line: number) =>
    layoutAt?.(line)?.end ?? lastInk(cells);
  const clicked = rowCells(row);
  if (!isRunCell(clicked, column)) return undefined;
  const pieces: MouseWrappedRunPiece[] = [
    { row, cells: clicked, ...runAround(clicked, column) },
  ];
  // Longer than the row it starts on holds: past its indentation where that
  // row reaches the edge, and otherwise past none, since a row stopping
  // short wrapped narrower only as an indented literal line ending there
  // would look.
  const isBrokenWord = (run: ColumnSpan, topCells: readonly string[]) =>
    pieces.reduce((sum, piece) => sum + piece.end - piece.start + 1, 0) +
      run.end -
      run.start +
      1 >
    edgeOf(topCells) -
      slack -
      (lastInk(topCells) >= edgeOf(topCells) - MOUSE_WORD_WRAP_SLACK
        ? Math.max(0, firstInk(topCells))
        : 0);
  // A row filled to the right edge broke the word there. So did one a column
  // short of it that ends in a wide character, where the next row starts
  // with one the last column couldn't hold; one ending in a narrow character
  // there may have been followed by a space the frame can't tell from that
  // column. One stopping shorter broke the word only where what follows
  // would have fit after it, at a narrower wrap: a word that wouldn't is one
  // wrapped there whole.
  type Run = ColumnSpan & { cells: readonly string[] };
  const breaksWord = (broken: Run, next: Run) => {
    const edge = edgeOf(broken.cells);
    return (
      broken.end === edge - 1 ||
      (broken.end === edge - 2 &&
        broken.cells[broken.end] === '' &&
        next.cells[next.start + 1] === '') ||
      broken.end + 1 + next.end - next.start + 1 < edge
    );
  };
  let cutAbove = false;
  let cutBelow = false;
  for (;;) {
    const first = pieces[0];
    if (!first || first.row <= 0) break;
    const known = continues(first.row - 1, first.start, first.row);
    if (known === false) break;
    const above = rowCells(first.row - 1);
    if (known) {
      const end = textEnd(above, first.row - 1);
      if (
        first.start !== textStart(first.cells, first.row) ||
        end < 0 ||
        !isRunCell(above, end)
      ) {
        break;
      }
      if (pieces.length >= MOUSE_SELECTION_WORD_ROWS) {
        cutAbove = true;
        break;
      }
      pieces.unshift({
        row: first.row - 1,
        cells: above,
        ...runAround(above, end),
      });
      continue;
    }
    if (first.start !== firstInk(first.cells) || !wraps(above)) break;
    const run = runAround(above, lastInk(above));
    if (
      first.start > run.start ||
      bordersBefore(above, run.start) !==
        bordersBefore(first.cells, first.start) ||
      !isBrokenWord(run, above) ||
      !breaksWord({ cells: above, ...run }, first)
    ) {
      break;
    }
    if (pieces.length >= MOUSE_SELECTION_WORD_ROWS) {
      cutAbove = true;
      break;
    }
    pieces.unshift({ row: first.row - 1, cells: above, ...run });
  }
  for (;;) {
    const last = pieces.at(-1);
    if (!last) break;
    const known = continues(last.row, last.end, last.row);
    if (known === false) break;
    if (known) {
      if (last.end !== textEnd(last.cells, last.row)) break;
      if (clippedBelow?.(last.row)) {
        cutBelow = true;
        break;
      }
      if (last.row >= rows - 1) break;
      const below = rowCells(last.row + 1);
      const start = textStart(below, last.row + 1);
      if (start < 0 || !isRunCell(below, start)) break;
      if (pieces.length >= MOUSE_SELECTION_WORD_ROWS) {
        cutBelow = true;
        break;
      }
      pieces.push({
        row: last.row + 1,
        cells: below,
        start,
        end: runAround(below, start).end,
      });
      continue;
    }
    if (last.end !== lastInk(last.cells) || !wraps(last.cells)) break;
    if (clippedBelow?.(last.row)) {
      cutBelow = !endsAt?.(last.row);
      break;
    }
    if (last.row >= rows - 1) break;
    const below = rowCells(last.row + 1);
    const start = firstInk(below);
    if (
      start < 0 ||
      bordersBefore(below, start) !== bordersBefore(last.cells, last.start) ||
      start > last.start ||
      !isRunCell(below, start)
    ) {
      break;
    }
    const run = { start, end: runAround(below, start).end };
    if (
      !isBrokenWord(run, pieces[0]!.cells) ||
      !breaksWord(last, { cells: below, ...run })
    ) {
      break;
    }
    if (pieces.length >= MOUSE_SELECTION_WORD_ROWS) {
      cutBelow = true;
      break;
    }
    pieces.push({ row: last.row + 1, cells: below, ...run });
  }
  return { pieces, cutAbove, cutBelow };
}

/**
 * The bare http(s) URL drawn over `column` of `row` of an area's rows,
 * joined across the rows it wraps onto, and the cells each row draws it on.
 * None where the row limit leaves part of the run unread, rather than one
 * cut short.
 */
function getWrappedBareUrlAt(
  rowCells: (line: number) => readonly string[],
  size: MouseWrappedRunSize,
  row: number,
  column: number,
  layoutAt?: (line: number) => MouseCopyLayout | undefined
): { url: string; spans: MouseHoverSpan[] } | undefined {
  const run = getWrappedRun(
    rowCells,
    size,
    row,
    column,
    isUrlCell,
    MOUSE_LINK_WRAP_SLACK,
    // Not even where an unanchored layout's line ends: a URL stopped short
    // there opens the wrong link.
    layoutAt &&
      ((line) => {
        const layout = layoutAt(line);
        return layout?.unanchored ? undefined : layout;
      })
  );
  if (!run) return undefined;
  const textOf = (piece: MouseWrappedRunPiece, end = piece.end + 1) =>
    piece.cells.slice(piece.start, end).join('');
  let offset = 0;
  for (const piece of run.pieces) {
    if (piece.row === row) {
      offset += textOf(piece, column).length;
      break;
    }
    offset += textOf(piece).length;
  }
  const text = run.pieces.map((piece) => textOf(piece)).join('');
  const link = getBareUrlAt(text, offset);
  if (!link) return undefined;
  // A run cut short above may be a longer URL's end, parentheses and all.
  // One cut short below may hide the URL's rest: a `)` there, with whatever
  // follows it, may be the URL's own, as in a link to `a)/b`.
  if (run.cutAbove || run.cutBelow) return undefined;
  // The cells each row draws the URL's characters in; a wide character's
  // second cell goes with it.
  const spans: MouseHoverSpan[] = [];
  let index = 0;
  for (const piece of run.pieces) {
    let start: number | undefined;
    let end: number | undefined;
    for (let cell = piece.start; cell <= piece.end; cell++) {
      const value = piece.cells[cell] ?? '';
      if (value === '') {
        if (end === cell - 1) end = cell;
        continue;
      }
      if (index >= link.start && index < link.end) {
        start ??= cell;
        end = cell;
      }
      index += value.length;
    }
    if (start !== undefined && end !== undefined) {
      spans.push({ row: piece.row, start, end });
    }
  }
  return { url: link.url, spans };
}

// Each area's lines as one frame draws it, so the pointer moving over a
// frame reads them once.
const areaRowCopies = new WeakMap<
  MouseSelectionArea,
  { frame: MouseFrame; copyOf: (key: string) => MouseCopyRow | undefined }
>();

/**
 * How a copy reads each line of `area` by key, in view or not, as its
 * `rowCopy` reads the rows `frame` draws; asked for only once a line is.
 */
function getAreaRowCopies(
  area: MouseSelectionArea,
  frame: MouseFrame
): ((key: string) => MouseCopyRow | undefined) | undefined {
  const { rowCopy } = area;
  if (!rowCopy) return undefined;
  const cached = areaRowCopies.get(area);
  if (cached?.frame === frame) return cached.copyOf;
  let lookup: ReturnType<MouseCopyRows> | undefined;
  const copies = new Map<string, MouseCopyRow | undefined>();
  const copyOf = (key: string) => {
    if (copies.has(key)) return copies.get(key);
    if (!lookup) {
      const lineOf = new Map(
        area.rowKeys.map((rowKey, line) => [rowKey, line])
      );
      const cells = new Map<number, readonly string[]>();
      lookup = rowCopy((lineKey) => {
        const line = lineOf.get(lineKey);
        if (line === undefined) return undefined;
        let rowCells = cells.get(line);
        if (!rowCells) {
          rowCells = getFrameRowCells(
            frame.cells[frame.y + area.top + line],
            frame.x + area.left,
            area.width
          ).cells;
          cells.set(line, rowCells);
        }
        return rowCells;
      });
    }
    const copy = lookup(key);
    copies.set(key, copy);
    return copy;
  };
  areaRowCopies.set(area, { frame, copyOf });
  return copyOf;
}

/**
 * The http(s) link drawn at `column` and `row` of a frame, both from its
 * box, in `area`, and the cells it is drawn on: the OSC 8 target the cell
 * carries, along its row's run of cells that carry it, else a bare URL
 * there, joined across the rows it wraps onto as a double click joins it.
 */
export function getFrameLinkAt(
  frame: MouseFrame,
  area: MouseSelectionArea,
  column: number,
  row: number
): { url: string; spans: MouseHoverSpan[] } | undefined {
  const frameRow = frame.cells[frame.y + row];
  const targetAt = (at: number) => {
    for (const style of frameRow?.[frame.x + at]?.styles ?? []) {
      const target = osc8Target(style.code);
      if (target) return target;
    }
    return undefined;
  };
  const target = targetAt(column);
  if (target) {
    const url = getWebUrl(target);
    if (url === undefined) return undefined;
    let start = column;
    while (start > area.left && targetAt(start - 1) === target) start--;
    let end = column;
    while (end < area.left + area.width - 1 && targetAt(end + 1) === target) {
      end++;
    }
    return { url, spans: [{ row, start, end }] };
  }
  const rowCells = (line: number) =>
    getFrameRowCells(
      frame.cells[frame.y + area.top + line],
      frame.x + area.left,
      area.width
    ).cells;
  const copyOf = getAreaRowCopies(area, frame);
  const copyAt = (line: number) => {
    const key = area.rowKeys[line];
    return key === undefined ? undefined : copyOf?.(key);
  };
  const { clippedAt } = area;
  const link = getWrappedBareUrlAt(
    rowCells,
    {
      rows: area.rows,
      width: area.width,
      clippedBelow: (line) =>
        (clippedAt !== undefined && line + 1 >= clippedAt) ||
        copyAt(line)?.hidesBelow === true,
      // A line out of view goes on the clipped row's unless the copy says
      // the row ends its line, as a call row does above the row saying it
      // runs.
      endsAt: (line) => copyAt(line)?.ends === true,
    },
    row - area.top,
    column - area.left,
    copyOf && ((line) => copyAt(line)?.layout)
  );
  return (
    link && {
      url: link.url,
      spans: link.spans.map((span) => ({
        row: area.top + span.row,
        start: area.left + span.start,
        end: area.left + span.end,
      })),
    }
  );
}

/**
 * The pull request a `#N` reference the frame draws at `column` and `row`,
 * both from its box, names, of those `getKnownUrls` gives, and the columns
 * and text it is drawn with.
 */
export function getFramePullRequestReferenceAt(
  frame: MouseFrame,
  column: number,
  row: number,
  getKnownUrls: () => Iterable<string>
): (ColumnSpan & { url: string; text: string }) | undefined {
  const rowText = getFrameRowText(frame.cells[frame.y + row]);
  const reference = getPullRequestReferenceAt(rowText, frame.x + column);
  const url =
    reference &&
    resolvePullRequestReferenceUrl(reference.number, getKnownUrls());
  return reference && url
    ? {
        url,
        text: rowText.slice(reference.start, reference.end + 1),
        start: reference.start - frame.x,
        end: reference.end - frame.x,
      }
    : undefined;
}

/**
 * The word a double click at `row` and `column` of an area's rows selects:
 * the bare URL a click there opens, else a run of word characters, both
 * joined across the rows they wrap onto as a link is, by the layout
 * `layoutAt` gives a row where it gives one, less the punctuation after it,
 * as the cells it covers on each row, first to last, which copy without the
 * breaks, gutters or borders between them.
 */
export function getMouseWordSelection(
  rows: readonly (readonly string[])[],
  row: number,
  column: number,
  layoutAt?: (line: number) => MouseCopyLayout | undefined
): MouseHoverSpan[] | undefined {
  const rowCells = (line: number) => rows[line] ?? [];
  const size = { rows: rows.length, width: rows[row]?.length ?? 0 };
  const link = getWrappedBareUrlAt(rowCells, size, row, column, layoutAt);
  if (link && link.spans.length > 0) return link.spans;
  // The second cell of a wide character no word takes, such as an emoji,
  // selects that character.
  const clicked = rowCells(row);
  if (
    clicked[column] === '' &&
    (clicked[column - 1] ?? '').trim() !== '' &&
    !isSelectionWordCell(clicked, column - 1)
  ) {
    return [{ row, start: column - 1, end: column }];
  }
  const run = getWrappedRun(
    rowCells,
    size,
    row,
    column,
    isSelectionWordCell,
    MOUSE_WORD_WRAP_SLACK,
    layoutAt
  );
  const first = run?.pieces[0];
  const last = run?.pieces.at(-1);
  if (!first || !last) return undefined;
  const start = { row: first.row, column: first.start };
  const end = { row: last.row, column: last.end };
  while (
    (end.row > start.row || end.column > start.column) &&
    end.column > 0 &&
    SELECTION_WORD_TRAILING.test(last.cells[end.column] ?? '')
  ) {
    end.column--;
  }
  return run.pieces.map((piece) => ({
    row: piece.row,
    start: piece.start,
    end: piece === last ? end.column : piece.end,
  }));
}

/** The columns a triple click on a row selects: its text, without the space around it. */
export function getMouseLineSpan(
  cells: readonly string[]
): ColumnSpan | undefined {
  const start = cells.findIndex((cell) => cell !== ' ');
  if (start < 0) return undefined;
  let end = cells.length - 1;
  while (cells[end] === ' ') end--;
  return { start, end };
}

/** `layout` drawn `columns` further right. */
export function shiftMouseCopyLayout(
  layout: MouseCopyLayout,
  columns: number
): MouseCopyLayout {
  if (columns === 0) return layout;
  const { table, end } = layout;
  return {
    ...layout,
    content: layout.content + columns,
    ...(end === undefined ? {} : { end: end + columns }),
    ...(table
      ? {
          table: {
            ...table,
            cells: table.cells.map((cell) => ({
              ...cell,
              start: cell.start + columns,
              end: cell.end + columns,
            })),
          },
        }
      : {}),
  };
}

/** A row of only a frame's borders, as a box drawn around output. */
const COPY_BORDER_ROW = /^[\s|+\-\u2500-\u257f]+$/;

/**
 * Whether a line's text can start at `column` of `row`: at its start, past
 * a space, or right past one of `signs`, as a unified diff draws a line's
 * sign against it, where nothing but a space or a border is before that.
 */
function startsCopyText(row: string, column: number, signs: string): boolean {
  if (row[column] === ' ') return false;
  if (column === 0 || row[column - 1] === ' ') return true;
  const before = row[column - 1]!;
  return (
    signs.includes(before) && (column === 1 || /[\s|│]/.test(row[column - 2]!))
  );
}

/**
 * Whether `left`, what a row draws before where a line's text starts in
 * it, is only margin: indent, a frame's or gutter's borders, the `↳` before
 * a result, one of `signs`, or line numbers, as a diff or a created file
 * draws them.
 */
function isCopyMargin(left: string, signs: string): boolean {
  return [...left].every(
    (char) =>
      /[\s\d|]/.test(char) ||
      char === SELECTION_RESULT_GUTTER ||
      isBorderCell(char) ||
      signs.includes(char)
  );
}

const CUT_LINE_ELLIPSIS = '...';

/**
 * Where the text `row`, a frame row's text as {@link getFrameRowText} reads
 * it, draws of `line` from `offset` on: the column it starts at, its first
 * word or the first after a space, and the offset past it and the
 * whitespace after it, with that whitespace where the line goes on. A
 * border right of it, as a box's, is no part of it.
 */
function placeCopyRow(
  row: string,
  line: string,
  offset: number,
  sign?: string,
  cut = false
):
  | { column: number; end: number; from: number; to: number; join?: string }
  | undefined {
  let from = offset;
  while (line[from] === ' ') from++;
  const piece = line.slice(from);
  if (piece === '') return undefined;
  const ends = [row.trimEnd(), row.replace(/\s*[|│]\s*$/, '')];
  for (let column = 0; column < row.length; column++) {
    if (!startsCopyText(row, column, sign?.trim() ?? '')) continue;
    for (const end of ends) {
      const drawn = end.slice(column);
      if (drawn === '' || !piece.startsWith(drawn)) continue;
      const stop = from + drawn.length;
      let to = stop;
      while (line[to] === ' ') to++;
      const placed = { column, end: column + drawn.length - 1, from, to };
      return to >= line.length
        ? placed
        : { ...placed, join: line.slice(stop, to) };
    }
  }
  // A line cut short to fit, as a narrow opened Edit's, ends its last row in
  // an ellipsis in place of the rest, which copies as drawn. Only where
  // `cut`, as a line may end a row in a literal ellipsis too.
  if (!cut) return undefined;
  for (let column = 0; column < row.length; column++) {
    if (!startsCopyText(row, column, sign?.trim() ?? '')) continue;
    for (const end of ends) {
      const drawn = end.slice(column);
      const kept = drawn.slice(0, -CUT_LINE_ELLIPSIS.length);
      if (
        kept !== '' &&
        drawn.endsWith(CUT_LINE_ELLIPSIS) &&
        piece.startsWith(kept)
      ) {
        return {
          column,
          end: column + drawn.length - 1,
          from,
          to: line.length,
        };
      }
    }
  }
  return undefined;
}

// Lines by their first characters past their indent, so a row is matched
// only against those it can start.
const copyLineKey = (text: string) => text.slice(0, 4);

// Each set of lines' frame text and starts, kept while the lines are, so
// aligning a long output again reads them once.
const copyLineIndexes = new WeakMap<
  readonly MouseCopySourceLine[],
  { texts: string[]; starts: Map<string, number[]> }
>();

function indexCopyLines(lines: readonly MouseCopySourceLine[]) {
  const cached = copyLineIndexes.get(lines);
  if (cached) return cached;
  const texts = lines.map((line) => toFrameText(line.text));
  const starts = new Map<string, number[]>();
  texts.forEach((text, index) => {
    const key = copyLineKey(text.trimStart());
    if (key === '') return;
    const found = starts.get(key);
    if (found) found.push(index);
    else starts.set(key, [index]);
  });
  const index = { texts, starts };
  copyLineIndexes.set(lines, index);
  return index;
}

/**
 * The spaces `line` goes on with past the part of it a row's `cells` draw,
 * found by where that part shows in the line, for a row whose rows above
 * are out of view so no alignment places it; undefined unless it shows in
 * the line exactly once.
 */
export function getCopyRowJoinWithin(
  cells: readonly string[],
  line: string
): string | undefined {
  const drawn = getCellsText(cells)
    .replace(/\s*│\s*$/, '')
    .trim();
  if (drawn === '') return undefined;
  const text = toFrameText(line);
  const at = text.indexOf(drawn);
  if (at < 0 || text.includes(drawn, at + 1)) return undefined;
  return /^ */.exec(text.slice(at + drawn.length))![0];
}

/**
 * How a copy reads each of `rows`, the cells a renderer drew `lines` on as
 * it wrapped them (undefined for a row not read). Each row reads as:
 * - the part of a line it draws, the next part of the line before it or
 *   the start of a later line, joined to its next row where the line goes
 *   on there; a line's first row starts at its indent and takes its prefix;
 * - a blank line, where it is empty where one is expected;
 * - decoration, where it draws only borders or only the indent a line
 *   wrapped at;
 * - undefined, where it draws none of these, so it copies as drawn.
 *
 * Where `drawsSigns`, as a unified diff, a line's text may start right past
 * its prefix; otherwise a sign before it is the line's own text.
 */
export function alignMouseCopyRows(
  rows: readonly (readonly string[] | undefined)[],
  lines: readonly MouseCopySourceLine[],
  region: string,
  { drawsSigns = false }: { drawsSigns?: boolean } = {}
): (MouseCopyLayout | undefined)[] {
  const { texts, starts } = indexCopyLines(lines);
  const signs = drawsSigns
    ? [...new Set(lines.map(({ prefix }) => prefix?.trim()))].join('')
    : '';
  const signOf = (line: number) =>
    drawsSigns ? lines[line]?.prefix : undefined;
  // A row searched for among the lines draws only margin before the line it
  // starts: text there is the rest of a line whose start is out of view,
  // which matching a later line past it would leave out.
  const placeStart = (row: string, line: number, cut = false) => {
    const placed = placeCopyRow(row, texts[line]!, 0, signOf(line), cut);
    return placed && isCopyMargin(row.slice(0, placed.column), signs)
      ? placed
      : undefined;
  };
  const layouts: (MouseCopyLayout | undefined)[] = [];
  let at: { line: number; offset: number } | undefined;
  let next = 0;
  // Whether the rows read so far fix which line a row draws. A row out of
  // view leaves the next ones loose: one whose text starts lines with other
  // signs is read without a sign until a row only one line fits fixes it,
  // which then gives the loose rows right above it the signs of the lines
  // above its own.
  let anchored = true;
  let loose: { index: number; row: string }[] = [];
  // Whether the line the rows go on with was found while not anchored, and
  // whether it was the only line found: only then does the next line going on
  // in turn confirm it, as a repeated line can lead to the wrong one.
  let unanchored = false;
  let unique = true;
  // What is left of a numbered blank line of spaces too long for its row,
  // wrapped onto rows of only spaces past `wrapIndent`.
  let wrappedSpaces = 0;
  let wrapIndent = 0;
  // Where a signed line's text starts, past its numbers and sign, once a row
  // whose line rows in view above fix has shown it: a numbered blank line
  // draws nothing from there on.
  let textColumn: number | undefined;
  // Loose rows of only line numbers and a sign, read as blank lines until a
  // row below fixes them, which copy as drawn where it does not.
  let numberedLoose = new Set<number>();
  const settleNumberedLoose = () => {
    for (const index of numberedLoose) layouts[index] = undefined;
    numberedLoose = new Set();
  };
  const blank = (line: number, content: number): MouseCopyLayout => {
    const { prefix } = lines[line]!;
    at = { line: line + 1, offset: 0 };
    next = at.line;
    return {
      region,
      kind: MouseCopyRegionKind.Blank,
      content,
      ...(prefix === undefined ? {} : { prefix }),
    };
  };
  const findCandidates = (row: string) => {
    const candidates = new Set<number>();
    // A frame right of the text is no part of it, as the lines are indexed.
    const unframed = row.replace(/\s*[|│]\s*$/, '');
    for (let column = 0; column < row.length; column++) {
      if (!startsCopyText(row, column, signs)) continue;
      for (const drawn of new Set([
        row.slice(column).trimEnd(),
        unframed.slice(column).trimEnd(),
      ])) {
        for (const index of starts.get(copyLineKey(drawn)) ?? []) {
          if (index >= next) candidates.add(index);
        }
      }
    }
    return [...candidates].sort((a, b) => a - b);
  };
  for (const cells of rows) {
    if (!cells) {
      at = undefined;
      anchored = false;
      loose = [];
      settleNumberedLoose();
      wrappedSpaces = 0;
      layouts.push(undefined);
      continue;
    }
    const row = getCellsText(cells);
    if (wrappedSpaces > 0 && row.trim() === '') {
      wrappedSpaces -= Math.max(1, row.length - wrapIndent);
      layouts.push({
        region,
        kind: MouseCopyRegionKind.Decoration,
        content: 0,
      });
      continue;
    }
    wrappedSpaces = 0;
    const expected = at?.offset === 0 ? texts[at.line] : undefined;
    // A frame's blank line: only its sides.
    const side = /^\s*[|│]\s+[|│]\s*$/.test(row) ? row.search(/[|│]/) : -1;
    // Which blank line a blank row below rows out of view draws is unknown
    // until a row below fixes it, so it reads as a blank line without a sign.
    if (at === undefined && !anchored && (row.trim() === '' || side >= 0)) {
      loose = [...loose, { index: layouts.length, row }];
      layouts.push({
        region,
        kind: MouseCopyRegionKind.Blank,
        content: side + 1,
      });
      continue;
    }
    if (row.trim() === '') {
      // A line wrapped at the space after its indent draws only that indent here.
      if (expected?.trim() && /^\s/.test(expected)) {
        layouts.push({
          region,
          kind: MouseCopyRegionKind.Decoration,
          content: 0,
        });
        continue;
      }
      if (expected?.trim() !== '' || at === undefined) {
        at = undefined;
        layouts.push(undefined);
        continue;
      }
      layouts.push(blank(at.line, 0));
      continue;
    }
    // A diff's blank line, numbered: only its line numbers and sign, which
    // its own sign ends, after a space, until a row shows where text starts,
    // as digits or a run of dashes there would read as margin too. Before any
    // line is read, with no row out of view above, it is the first line. Its
    // sign copies where the selection starts on or before it.
    const blankLine =
      at !== undefined ? at.line : anchored && next === 0 ? 0 : undefined;
    const margin = row.trimEnd();
    if (
      blankLine !== undefined &&
      (at === undefined || at.offset === 0) &&
      texts[blankLine]?.trim() === '' &&
      lines[blankLine]?.prefix !== undefined &&
      isCopyMargin(row, signs) &&
      (textColumn === undefined
        ? margin.endsWith(` ${lines[blankLine]!.prefix!.trim()}`) &&
          lines[blankLine]!.prefix!.trim() !== ''
        : margin.length <= textColumn)
    ) {
      wrapIndent = margin.length;
      wrappedSpaces = texts[blankLine]!.length - (row.length - wrapIndent);
      layouts.push(blank(blankLine, wrapIndent - 1));
      continue;
    }
    // A frame's blank line, where a blank line is expected.
    if (side >= 0 && expected?.trim() === '' && at !== undefined) {
      layouts.push(blank(at.line, side + 1));
      continue;
    }
    let line = at?.line;
    const atText = at === undefined ? undefined : texts[at.line];
    let placed =
      at && atText !== undefined
        ? placeCopyRow(row, atText, at.offset, signOf(at.line))
        : undefined;
    const candidates =
      (!placed && (at === undefined || at.offset === 0)) ||
      (!anchored && at?.offset === 0)
        ? findCandidates(row)
        : [];
    // A row a line draws whole wins over one it draws cut short, which a
    // line out of view starting the same may otherwise take. Below a row out
    // of view, a row is never read as cut short: it may be the rest of a line
    // whose start is out of view.
    let cut = false;
    let fromAt = placed !== undefined;
    for (const pass of placed ? [] : anchored ? [false, true] : [false]) {
      if (pass && at && atText !== undefined) {
        placed = placeCopyRow(row, atText, at.offset, signOf(at.line), true);
        fromAt = placed !== undefined;
      }
      for (const index of placed ? [] : candidates) {
        placed = placeStart(row, index, pass);
        if (!placed) continue;
        line = index;
        unanchored = !anchored;
        unique = !candidates.some(
          (other) =>
            other !== index && placeStart(row, other, pass) !== undefined
        );
        break;
      }
      if (placed) {
        cut = pass;
        break;
      }
    }
    if (fromAt) unanchored &&= !unique || at?.offset !== 0;
    // A row of only line numbers and maybe a sign below rows out of view, as
    // a numbered blank line draws, is one until a row below fixes it.
    const numbered = row.trimEnd();
    if (
      (!placed || line === undefined) &&
      at === undefined &&
      !anchored &&
      signs !== '' &&
      isCopyMargin(row, signs) &&
      /\d/.test(numbered) &&
      (/\d$/.test(numbered) || / \S$/.test(numbered))
    ) {
      numberedLoose.add(layouts.length);
      loose = [...loose, { index: layouts.length, row }];
      layouts.push({
        region,
        kind: MouseCopyRegionKind.Blank,
        content: /\d$/.test(numbered) ? numbered.length : numbered.length - 1,
      });
      continue;
    }
    if (!placed || line === undefined) {
      at = undefined;
      layouts.push(
        COPY_BORDER_ROW.test(row)
          ? { region, kind: MouseCopyRegionKind.Decoration, content: 0 }
          : undefined
      );
      continue;
    }
    const source = lines[line]!;
    const first = !(at && at.line === line && at.offset > 0);
    const ambiguous =
      !anchored &&
      first &&
      candidates.some(
        (index) =>
          index !== line &&
          lines[index]!.prefix !== source.prefix &&
          placeStart(row, index, cut) !== undefined
      );
    if (ambiguous) {
      loose =
        placed.join === undefined
          ? [...loose, { index: layouts.length, row }]
          : [];
    } else if (first && !anchored) {
      anchored = true;
      let above = line - 1;
      for (const { index, row: drawn } of loose.toReversed()) {
        const layout = layouts[index];
        const { prefix } = lines[above] ?? {};
        const text = texts[above];
        const sign = numberedLoose.has(index) ? drawn.trimEnd().at(-1)! : '';
        if (
          !layout ||
          text === undefined ||
          (layout.kind === MouseCopyRegionKind.Blank
            ? text.trim() !== '' ||
              (numberedLoose.has(index) &&
                (prefix?.trim() ?? '') !== (/\d/.test(sign) ? '' : sign))
            : !placeCopyRow(drawn, text, 0, signOf(above)))
        ) {
          break;
        }
        numberedLoose.delete(index);
        if (prefix !== undefined) layouts[index] = { ...layout, prefix };
        above--;
      }
      loose = [];
      settleNumberedLoose();
    }
    // A line's first row draws its indent too, where the cells left of it are blank.
    const indent = first ? placed.from : 0;
    const content =
      indent > 0 &&
      placed.column >= indent &&
      row.slice(placed.column - indent, placed.column).trim() === ''
        ? placed.column - indent
        : placed.column;
    if (first && source.prefix !== undefined && !unanchored) {
      textColumn = content;
    }
    layouts.push({
      region,
      kind: source.kind,
      content,
      end: placed.end,
      ...(placed.join === undefined ? {} : { join: placed.join }),
      ...(first && !ambiguous && source.prefix !== undefined
        ? { prefix: source.prefix }
        : {}),
      ...(unanchored ? { unanchored: true } : {}),
    });
    at =
      placed.join === undefined
        ? { line: line + 1, offset: 0 }
        : { line, offset: placed.to };
    next = at.line;
  }
  settleNumberedLoose();
  return layouts;
}

/**
 * Where `text` ends: after its last visible character other than
 * whitespace, before the spaces and escape sequences (such as a style reset)
 * that follow it; 0 where it has none.
 */
function getTextEnd(text: string): number {
  const { visible, starts } = visibleUnits(text);
  const length = visible.trimEnd().length;
  return length === 0 ? 0 : starts[length - 1]! + 1;
}

/** Where each line of a recorded block ends, by the block's lines. */
const recordedLineEnds = new WeakMap<readonly string[], number[]>();

/**
 * Where line `index` of a recorded block ends, kept per block so reading
 * every row of a long wrapped line scans it once.
 */
function getRecordedLineEnd(lines: readonly string[], index: number): number {
  let ends = recordedLineEnds.get(lines);
  if (!ends) {
    ends = [];
    recordedLineEnds.set(lines, ends);
  }
  ends[index] ??= getTextEnd(lines[index] ?? '');
  return ends[index];
}

/**
 * How a copy reads `cells`, row `row` of a unit whose renderer recorded
 * drawing `blocks`: as code from the column the part of a line a block draws
 * there starts at, joined to the next row where the line goes on there,
 * where the cells still draw that part; undefined where no block draws the
 * row or its cells draw something else, as after the line changed.
 */
export function readRecordedCopyRow(
  cells: readonly string[] | undefined,
  blocks: readonly MouseRowSourceBlock[],
  row: number,
  region: string
): MouseCopyLayout | undefined {
  const block = blocks.find(
    ({ rows, top }) => row >= top && row < top + rows.length
  );
  if (!cells || !block) return undefined;
  const { column } = block;
  const at = row - block.top;
  const drawn = block.rows[at]!;
  const line = block.lines[drawn.line] ?? '';
  const text = line.slice(drawn.start, drawn.end);
  // A cell can hold a character with its combining marks, and none holds the
  // line's styling.
  if (
    cells.slice(column).join('').normalize('NFC').trimEnd() !==
    stripAnsiSequences(text, false).normalize('NFC').trimEnd()
  ) {
    return undefined;
  }
  // A later row drawing only the spaces that end its line is none of its
  // text, as a row a line's indent wraps onto is.
  const lineEnd = getRecordedLineEnd(block.lines, drawn.line);
  const ends = (part: MouseRowSourceRow) => part.start >= lineEnd;
  if (block.rows[at - 1]?.line === drawn.line && ends(drawn)) {
    return { region, kind: MouseCopyRegionKind.Decoration, content: column };
  }
  const ink = getCellsText(cells).trimEnd();
  if (line.trim() === '' && ink.length <= column) {
    return { region, kind: MouseCopyRegionKind.Blank, content: column };
  }
  const next = block.rows[at + 1];
  // Spaces Ink carries onto a line's later row ahead of its text come
  // between the rows, so a row ending a word joins the next one past them.
  const textStart = ({ start, end }: MouseRowSourceRow) =>
    start + (/^ +(?=[^ ])/.exec(line.slice(start, end))?.[0].length ?? 0);
  const from =
    block.rows[at - 1]?.line === drawn.line ? textStart(drawn) : drawn.start;
  const joinStart = Math.max(from, drawn.start + getTextEnd(text));
  return {
    region,
    kind: MouseCopyRegionKind.Code,
    content: column + from - drawn.start,
    end: Math.max(ink.length, column) - 1,
    ...(next?.line === drawn.line && !ends(next)
      ? {
          join: stripAnsiSequences(
            line.slice(joinStart, textStart(next)),
            false
          ),
          drawnJoin: stripAnsiSequences(line.slice(joinStart, drawn.end), false)
            .length,
        }
      : {}),
  };
}

/**
 * What a selection from `start` to `end` of an area `width` columns wide
 * covers, by the layout `layoutAt` gives each of its rows: rows out of view
 * included. Both ends in one cell of a table select within that cell; in
 * different cells of one table, the rectangle of cells between them. A
 * selection running into or out of a table takes the table rows it touches
 * whole.
 */
export function getMouseSelectionShape(
  start: MouseSelectionCell,
  end: MouseSelectionCell,
  width: number,
  layoutAt: (row: number) => MouseCopyLayout | undefined
): MouseSelectionShape {
  const from = layoutAt(start.row);
  const to = layoutAt(end.row);
  // A row of `region`'s table rows `first` to `last`.
  const tableRowAt = (
    row: number,
    region: string,
    first: number,
    last: number
  ) => {
    const layout = layoutAt(row);
    const table = layout?.region === region ? layout.table : undefined;
    return table && table.row >= first && table.row <= last ? table : undefined;
  };
  // The rows past `start` and `end` that draw the table rows they're on.
  const extent = (region: string, first: number, last: number) => {
    let top = start.row;
    while (tableRowAt(top - 1, region, first, last)) top--;
    let bottom = end.row;
    while (tableRowAt(bottom + 1, region, first, last)) bottom++;
    return { top, bottom };
  };
  const spans: MouseHoverSpan[] = [];
  // A row between the ends with no layout may draw part of the table that
  // snapping to its cells would leave out, so those rows copy as drawn.
  let laidOut = true;
  for (let row = start.row + 1; laidOut && row < end.row; row++) {
    laidOut = layoutAt(row) !== undefined;
  }
  if (laidOut && from?.table && to?.table && from.region === to.region) {
    const { region } = from;
    const fromCell = getTableCellAt(from.table.cells, start.column);
    const toCell = getTableCellAt(to.table.cells, end.column);
    if (from.table.row === to.table.row && fromCell === toCell) {
      for (let row = start.row; row <= end.row; row++) {
        const cell = layoutAt(row)?.table?.cells[fromCell];
        if (!cell) continue;
        const left =
          row === start.row ? Math.max(start.column, cell.start) : cell.start;
        const right =
          row === end.row ? Math.min(end.column, cell.end) : cell.end;
        if (left <= right) spans.push({ row, start: left, end: right });
      }
    } else {
      const firstCell = Math.min(fromCell, toCell);
      const lastCell = Math.max(fromCell, toCell);
      const { top, bottom } = extent(region, from.table.row, to.table.row);
      for (let row = top; row <= bottom; row++) {
        const table = tableRowAt(row, region, from.table.row, to.table.row);
        const first = table?.cells[firstCell];
        const last = table?.cells[lastCell];
        if (first && last)
          spans.push({ row, start: first.start, end: last.end });
      }
    }
    return {
      spans,
      table: {
        region,
        firstRow: from.table.row,
        lastRow: to.table.row,
        firstCell: Math.min(fromCell, toCell),
        lastCell: Math.max(fromCell, toCell),
      },
    };
  }
  let { top, bottom } = { top: start.row, bottom: end.row };
  if (from?.table) {
    top = extent(from.region, from.table.row, from.table.row).top;
  }
  if (to?.table) {
    bottom = extent(to.region, to.table.row, to.table.row).bottom;
  }
  for (let row = top; row <= bottom; row++) {
    const cells = layoutAt(row)?.table?.cells;
    const first = cells?.[0];
    const last = cells?.at(-1);
    if (first && last) {
      spans.push({ row, start: first.start, end: last.end });
      continue;
    }
    spans.push({
      row,
      start: row === start.row ? start.column : 0,
      end: row === end.row ? end.column : width - 1,
    });
  }
  return { spans };
}

// A row of a rule, or of a table's separator, which a copy leaves out.
const SELECTION_RULE_ROW = /^[─━═-]{3,}$|^[-─]+(?:[│┼|+][-─]+)+$/;

/** Whether a row with `role` is drawn as written, so a copy keeps all its text. */
function isLiteralSelectionRole(
  role: MouseSelectionRowRole | undefined
): boolean {
  return (
    role === MouseSelectionRowRole.Literal ||
    role === MouseSelectionRowRole.LiteralGutter ||
    role === MouseSelectionRowRole.LiteralBesideGutter
  );
}

/** Whether a copy leaves the row out as a rule or a table's separator. */
export function isMouseSelectionRuleRow(
  cells: readonly string[],
  role: MouseSelectionRowRole | undefined
): boolean {
  return (
    !isLiteralSelectionRole(role) &&
    SELECTION_RULE_ROW.test(cells.join('').trim())
  );
}

const SELECTION_CODE_LABEL_ROW = /^│\S+$/;
// A list's bullets and the mark before a droid's message, which hang the
// rows wrapped after them under their text.
const SELECTION_MARKERS: ReadonlySet<string> = new Set([
  '•',
  '◦',
  '▪',
  ASSISTANT_MESSAGE_MARKER,
]);
// A row cut to fit ends with this, so the next row is not its rest.
const SELECTION_TRUNCATED = '…';
// A frame's corners, which start the rows of its top and bottom borders.
const SELECTION_FRAME_CORNERS: ReadonlySet<string> = new Set(['╭', '╰']);
const SELECTION_PROMPT = '>';

/**
 * A row of a framed area, as the composer's, without its frame: a border
 * row left out, and its side borders and the prompt `inset` columns in,
 * past the frame's border and padding, blanked.
 */
function unframeSelectionRow(
  row: MouseSelectedRow,
  inset: number
): MouseSelectedRow | undefined {
  if (SELECTION_FRAME_CORNERS.has(row.cells[0] ?? '')) return undefined;
  const cells = [...row.cells];
  const last = cells.length - 1;
  if (cells[0] === SELECTION_QUOTE_BAR) cells[0] = ' ';
  if (cells[last] === SELECTION_QUOTE_BAR) cells[last] = ' ';
  if (
    cells[inset] === SELECTION_PROMPT &&
    cells[inset + 1] === ' ' &&
    cells.slice(0, inset).every((cell) => cell === ' ')
  ) {
    cells[inset] = ' ';
  }
  return { ...row, cells };
}

/**
 * A row of output without the `↳ ` it starts with, if it does, its text
 * moved onto the gutter so it lines up with the output rows below it, or
 * left where it is when those rows are drawn `beside` the gutter.
 */
function withoutResultGutter(
  row: MouseSelectedRow,
  beside: boolean
): MouseSelectedRow {
  const ink = row.cells.findIndex((cell) => cell !== ' ');
  if (
    row.cells[ink] !== SELECTION_RESULT_GUTTER ||
    row.cells[ink + 1] !== ' '
  ) {
    return row;
  }
  if (beside) {
    return { ...row, cells: row.cells.with(ink, ' ') };
  }
  const shift = (column: number) =>
    column > ink ? Math.max(ink, column - 2) : column;
  return {
    ...row,
    cells: [...row.cells.slice(0, ink), ...row.cells.slice(ink + 2), ' ', ' '],
    start: shift(row.start),
    end: shift(row.end),
  };
}

/**
 * A selected row as a copy reads it: without the frame `frame` gives the
 * columns of, if any, and an output row without its `↳`. A frame's border
 * row has none.
 */
export function readCopiedSelectionRow(
  row: MouseSelectedRow,
  frame: number | undefined
): MouseSelectedRow | undefined {
  const shown = frame === undefined ? row : unframeSelectionRow(row, frame);
  return shown?.role === MouseSelectionRowRole.Gutter ||
    shown?.role === MouseSelectionRowRole.LiteralGutter ||
    shown?.role === MouseSelectionRowRole.LiteralBesideGutter
    ? withoutResultGutter(
        shown,
        shown.role === MouseSelectionRowRole.LiteralBesideGutter
      )
    : shown;
}

/**
 * Where a selected row's text starts, past its indent, quote bars and
 * marker, none of which a literal row has.
 */
function readSelectionRow(row: MouseSelectedRow, literal: boolean) {
  const { cells } = row;
  let content = 0;
  while (cells[content] === ' ') content++;
  const lead = content;
  let quoted = false;
  while (!literal && cells[content] === SELECTION_QUOTE_BAR) {
    quoted = true;
    content++;
    if (cells[content] === ' ') content++;
  }
  const marker = !literal && SELECTION_MARKERS.has(cells[content] ?? '');
  if (marker) {
    content++;
    while (cells[content] === ' ') content++;
  }
  let text = content;
  while (cells[text] === ' ') text++;
  let ink = cells.length - 1;
  while (ink >= 0 && cells[ink] === ' ') ink--;
  let wordEnd = content;
  while (wordEnd < cells.length && cells[wordEnd] !== ' ') wordEnd++;
  let lastWordStart = ink;
  while (lastWordStart > 0 && cells[lastWordStart - 1] !== ' ') {
    lastWordStart--;
  }
  return {
    lead,
    content,
    /** Spaces between a quoted row's bar and its text, as code is indented. */
    inset: text - content,
    quoted,
    marker,
    ink,
    blank: ink < content,
    firstWordWidth: wordEnd - content,
    lastWord: cells.slice(lastWordStart, ink + 1).join(''),
    lastWordWidth: ink + 1 - lastWordStart,
  };
}

/** The cell a report on `column` selects from: a wide character's first, where it lands on its second. */
function getCellStart(cells: readonly string[], column: number): number {
  let from = column;
  while (from > 0 && cells[from] === '') from--;
  return from;
}

/** Copied lines as one text, without blank lines before or after it. */
function joinCopiedLines(lines: readonly string[]): string {
  return lines.join('\n').replace(/^\n+|\n+$/g, '');
}

/**
 * The text a selection copies from the rows it covers, as the user means
 * it rather than as the pane draws it: without the area's padding, quote
 * bars, markers, rules or a code block's border and language label,
 * indented as its least indented row (a code block's rows as its least
 * indented one). Where `rejoin`, a prose row the renderer wrapped is joined
 * back onto the one before (without a space inside a word too long for a
 * row, which it broke); a quote's or code block's rows, and a row cut
 * short, never are. Where `frame` gives the columns a frame takes on each
 * side, as the composer's, its border and prompt are left out too. Rows
 * whose role is decoration are left out unless they are all the text it
 * covers, a gutter row loses its `↳`, and a literal row keeps all its text.
 */
function getMouseSelectionText(
  rows: readonly MouseSelectedRow[],
  { rejoin, frame }: { rejoin: boolean; frame?: number }
): string {
  const unframed = rows.flatMap(
    (row) => readCopiedSelectionRow(row, frame) ?? []
  );
  const holdsContent = unframed.some(
    (row) =>
      row.role !== MouseSelectionRowRole.Decoration &&
      row.cells.slice(row.start, row.end + 1).some((cell) => cell !== ' ')
  );
  const read = unframed.map((row) => {
    const trimmed = row.cells.join('').trim();
    const literal = isLiteralSelectionRole(row.role);
    const dropped =
      (holdsContent && row.role === MouseSelectionRowRole.Decoration) ||
      isMouseSelectionRuleRow(row.cells, row.role) ||
      (!literal &&
        row.italic &&
        unframed.length > 1 &&
        SELECTION_CODE_LABEL_ROW.test(trimmed));
    return { row, dropped, literal, ...readSelectionRow(row, literal) };
  });
  const kept = read.filter((line) => !line.dropped && !line.blank);
  const indent = Math.min(
    ...kept.flatMap((line) => (line.quoted || line.marker ? [] : [line.lead]))
  );
  // A quote's or code block's rows keep their indent past the least
  // indented of the run of quoted rows they are in.
  const quotedInsets: number[] = [];
  for (let start = 0; start < read.length;) {
    let end = start;
    while (read[end]?.quoted && !read[end]?.dropped) end++;
    const inset = Math.min(
      ...read
        .slice(start, end)
        .flatMap((line) => (line.blank ? [] : [line.inset]))
    );
    for (let index = start; index < end; index++) quotedInsets[index] = inset;
    start = Math.max(end, start + 1);
  }
  const lines: string[] = [];
  let previous: (typeof read)[number] | undefined;
  for (const [index, line] of read.entries()) {
    if (line.dropped) {
      previous = undefined;
      continue;
    }
    const { row } = line;
    const from = getCellStart(
      row.cells,
      Math.max(
        row.start,
        line.quoted
          ? line.content + (quotedInsets[index] ?? 0)
          : line.marker
            ? line.content
            : Math.min(indent, line.lead)
      )
    );
    const text = row.cells
      .slice(from, row.end + 1)
      .join('')
      .trimEnd();
    const width = row.cells.length - (frame ?? 0);
    // The renderer moves a word that fits a row onto the next whole, and
    // breaks only one that does not.
    const broken =
      previous !== undefined &&
      previous.ink === width - 1 &&
      previous.lastWordWidth + line.firstWordWidth > width - line.content;
    const wrapped =
      rejoin &&
      previous !== undefined &&
      !previous.blank &&
      !line.blank &&
      !line.marker &&
      !line.quoted &&
      !previous.quoted &&
      !previous.lastWord.endsWith(SELECTION_TRUNCATED) &&
      previous.row.end >= previous.ink &&
      row.start <= line.content &&
      (line.content === previous.content ||
      line.content === previous.content + 1
        ? previous.ink === width - 1 ||
          previous.ink + 2 + line.firstWordWidth > width
        : // Output wraps under its gutter without the line's own indent.
          line.content < previous.content && broken);
    const last = lines.length - 1;
    if (wrapped && last >= 0) {
      const joined = text.trimStart();
      if (lines[last]) {
        lines[last] += (broken || !joined ? '' : ' ') + joined;
      } else {
        // Output drawn as written keeps its indent, which may be text, as a
        // diff context row's leading space is.
        lines[last] = line.literal ? text : joined;
      }
    } else {
      lines.push(text);
    }
    previous = line;
  }
  return joinCopiedLines(lines);
}

/** A table row's cells `first` to `last` as a tab-separated line. */
function getTableRowText(
  table: MouseCopyTableRow,
  first: number,
  last: number
): string {
  return table.cells
    .slice(first, last + 1)
    .map((cell) => cell.text.replaceAll('\t', ' ').trim())
    .join('\t');
}

/** The text of a selection a table's cells snapped, as `table` gives them. */
function getTableSelectionText(
  rows: readonly MouseSelectedRow[],
  table: MouseTableSelection
): string {
  const own = rows.flatMap((row) =>
    row.layout?.region === table.region && row.layout.table
      ? [{ row, tableRow: row.layout.table }]
      : []
  );
  if (table.firstRow === table.lastRow && table.firstCell === table.lastCell) {
    // Within one cell: its selected text, joined back across its wraps.
    let text = '';
    let join: string | undefined;
    for (const { row, tableRow } of own) {
      const piece = row.cells
        .slice(getCellStart(row.cells, row.start), row.end + 1)
        .join('')
        .trim();
      if (piece !== '')
        text = text === '' ? piece : text + (join ?? ' ') + piece;
      join = tableRow.cells[table.firstCell]?.join;
    }
    return text;
  }
  const lines: string[] = [];
  let last: number | undefined;
  for (const { tableRow } of own) {
    if (tableRow.row === last) continue;
    last = tableRow.row;
    lines.push(getTableRowText(tableRow, table.firstCell, table.lastCell));
  }
  return lines.join('\n');
}

/**
 * The text a selection copies from the rows it covers, by the layout of
 * each where its renderer gave one: a table's cells as tab-separated lines
 * (one cell's text alone where the selection is within it), and other text
 * past its marker, quote bar or inset, joined back where the renderer
 * wrapped it, without rules or a code block's language. Runs of rows with no
 * layout copy as {@link getMouseSelectionText} reads them.
 */
export function getMouseSelectionCopyText(
  rows: readonly MouseSelectedRow[],
  options: { rejoin: boolean; frame?: number },
  table?: MouseTableSelection
): string {
  if (table) return getTableSelectionText(rows, table);
  const lines: string[] = [];
  // The region of each line copied from code, which keeps only its indent
  // past the least indented line selected with it.
  const code: (string | undefined)[] = [];
  let unlaid: MouseSelectedRow[] = [];
  const flush = () => {
    if (unlaid.length === 0) return;
    const text = getMouseSelectionText(unlaid, options);
    const blank = (row: MouseSelectedRow | undefined) =>
      row?.cells.every((cell) => cell === ' ') === true;
    // The blank rows between messages, one line however many rows. Those a
    // run starts or ends with separate it from the rows laid out around it,
    // as reading the run alone trims them.
    if (text !== '') {
      if (blank(unlaid[0]) && lines.length > 0 && lines.at(-1) !== '') {
        lines.push('');
      }
      lines.push(text);
      if (blank(unlaid.at(-1))) lines.push('');
    } else if (unlaid.every(blank)) {
      if (lines.at(-1) !== '') lines.push('');
    }
    unlaid = [];
  };
  // Decoration is left out unless it is all the selection holds.
  const holdsContent = rows.some(
    ({ layout, role, cells }) =>
      (layout
        ? layout.kind !== MouseCopyRegionKind.Decoration &&
          layout.kind !== MouseCopyRegionKind.Blank
        : role !== MouseSelectionRowRole.Decoration) &&
      cells.some((cell) => cell !== ' ')
  );
  let previous: MouseCopyLayout | undefined;
  // The part of the previous row's join the selection covers: from where it
  // starts among the join's first spaces the row draws past its text. A row
  // with no record of them, as one matched by its text, takes the whole join.
  let joined = '';
  let lastTableRow: string | undefined;
  for (const row of rows) {
    const { layout } = row;
    if (!layout) {
      if (holdsContent && row.role === MouseSelectionRowRole.Decoration) {
        flush();
      } else {
        unlaid.push(row);
      }
      previous = undefined;
      continue;
    }
    flush();
    const { table: tableRow } = layout;
    if (layout.kind === MouseCopyRegionKind.Table && tableRow) {
      const key = `${layout.region}\u0000${tableRow.row}`;
      if (key !== lastTableRow) {
        lines.push(getTableRowText(tableRow, 0, tableRow.cells.length - 1));
      }
      lastTableRow = key;
      previous = undefined;
      continue;
    }
    lastTableRow = undefined;
    if (layout.kind === MouseCopyRegionKind.Decoration) {
      previous = undefined;
      continue;
    }
    if (layout.kind === MouseCopyRegionKind.Blank) {
      // A blank line inside output keeps the lines around it one code run.
      code[lines.length] = layout.region;
      lines.push(row.start <= layout.content ? (layout.prefix ?? '') : '');
      previous = undefined;
      continue;
    }
    const from = getCellStart(row.cells, Math.max(row.start, layout.content));
    const text = row.cells
      .slice(from, Math.min(row.end, layout.end ?? row.end) + 1)
      .join('')
      .trimEnd();
    if (
      previous?.join !== undefined &&
      previous.region === layout.region &&
      lines.length > 0
    ) {
      lines[lines.length - 1] += joined + text;
    } else {
      // A selection from inside the line copies no sign before it.
      const prefix = row.start <= layout.content ? (layout.prefix ?? '') : '';
      code[lines.length] =
        layout.kind === MouseCopyRegionKind.Code ? layout.region : undefined;
      lines.push(prefix + text);
    }
    previous = layout;
    joined =
      layout.join?.slice(
        Math.min(
          layout.drawnJoin ?? 0,
          Math.max(0, row.start - (layout.end ?? row.start) - 1)
        )
      ) ?? '';
  }
  flush();
  for (let start = 0; start < lines.length;) {
    const region = code[start];
    let end = start + 1;
    while (region !== undefined && end < lines.length && code[end] === region) {
      end++;
    }
    if (region !== undefined) {
      const run = lines.slice(start, end);
      const indent = Math.min(
        ...run.flatMap((line) =>
          line.trim() === '' ? [] : [line.length - line.trimStart().length]
        )
      );
      if (Number.isFinite(indent) && indent > 0) {
        for (let index = start; index < end; index++) {
          lines[index] = lines[index]!.slice(indent);
        }
      }
    }
    start = end;
  }
  const text = joinCopiedLines(lines);
  // A selection of only what a copy leaves out, as a code block's language.
  return text === '' ? getMouseSelectionText(rows, options) : text;
}

/**
 * Highlights the cells `spans` cover in a frame whose area starts at
 * `origin`, replacing them: their background becomes `background`, or
 * without one (or colors) they are drawn inverse.
 */
export function paintMouseSelection(
  cells: StyledChar[][],
  origin: { x: number; y: number },
  spans: readonly MouseHoverSpan[],
  background: string | undefined
): void {
  const color = parseHexColor(background);
  const codes = new Map<string, string>();
  for (const span of spans) {
    const row = cells[origin.y + span.row];
    if (!row) continue;
    const end = Math.min(row.length - 1, origin.x + span.end);
    for (let column = origin.x + span.start; column <= end; column++) {
      const cell = row[column];
      if (!cell) continue;
      const painted = color && withSgrColor(cell, color, true, codes);
      row[column] =
        painted && painted !== cell
          ? painted
          : { ...cell, styles: [...cell.styles, SGR_INVERSE] };
    }
  }
}

/**
 * The key that bypasses mouse reporting so a drag selects text natively:
 * Option in iTerm2, Fn in Terminal.app, Shift elsewhere.
 */
export function getMouseSelectionModifier(): string {
  switch (getTerminalInfo().name) {
    case 'iTerm.app':
      return 'Option';
    case 'Apple_Terminal':
      return 'Fn';
    default:
      // Over SSH, Terminal.app is known only by its probe replies.
      return answersOnlyAsVt100() ? 'Fn' : 'Shift';
  }
}

/**
 * The notice that says where a copied selection went, and what to do when it
 * may not land; one that asks something of the user reads as a warning and
 * stays longer.
 */
export function getSelectionCopyNotice(
  result: SelectionCopyResult,
  { terminal, remote }: { terminal: string; remote: boolean }
): MouseCopyNotice {
  const t = getI18n().t;
  const brief = (text: string) => ({
    text,
    tone: FooterNoticeTone.Muted,
    hideAfter: MOUSE_COPY_NOTICE_MS,
  });
  const hint = (text: string) => ({
    text,
    tone: FooterNoticeTone.Warning,
    hideAfter: MOUSE_COPY_HINT_MS,
  });
  switch (result.kind) {
    case SelectionCopyKind.Copied:
      return brief(
        t('common:workstreamControl.selectionCopied', {
          count: result.characters,
        })
      );
    case SelectionCopyKind.SentToTerminal: {
      const count = result.characters;
      if (terminal === 'iTerm.app') {
        return hint(
          t('common:workstreamControl.selectionSentITerm', { count })
        );
      }
      if (terminal === 'WarpTerminal' && remote) {
        return hint(t('common:workstreamControl.selectionSentWarp', { count }));
      }
      return brief(t('common:workstreamControl.selectionSent', { count }));
    }
    case SelectionCopyKind.TerminalDrops:
      return hint(
        t('common:workstreamControl.selectionTerminalDrops', {
          modifier: getMouseSelectionModifier(),
        })
      );
    case SelectionCopyKind.BrowserVscode:
      return hint(t('common:workstreamControl.selectionBrowserVscode'));
    case SelectionCopyKind.Failed:
      return hint(t('common:workstreamControl.selectionCopyFailed'));
    default:
      return assertNever(result);
  }
}

/**
 * The rows a wheel report `at` scrolls, and the wheel state after it: a
 * notch, a report with none in the {@link MOUSE_WHEEL_STREAM_MS}
 * before it, scrolls {@link MOUSE_WHEEL_ROWS}; the reports a
 * terminal sends with it in the same read scroll none; and each report of
 * a stream (a trackpad, or a wheel spun fast) scrolls one.
 */
export function getWheelRows(
  wheel: MouseWheel | undefined,
  at: number
): { rows: number; wheel: MouseWheel } {
  if (!wheel || at - wheel.lastAt >= MOUSE_WHEEL_STREAM_MS) {
    return {
      rows: MOUSE_WHEEL_ROWS,
      wheel: { lastAt: at, notchAt: at },
    };
  }
  if (at - wheel.notchAt < MOUSE_WHEEL_BURST_MS) {
    return { rows: 0, wheel: { ...wheel, lastAt: at } };
  }
  return { rows: 1, wheel: { lastAt: at, notchAt: Number.NEGATIVE_INFINITY } };
}

/**
 * Whether a press at `pressedAt` is the click that focused the terminal at
 * `focusedAt`; never for a terminal that hasn't reported focus.
 */
export function isFocusClick(
  pressedAt: number,
  focusedAt: number | undefined
): boolean {
  return (
    focusedAt !== undefined &&
    pressedAt >= focusedAt &&
    pressedAt - focusedAt < MOUSE_FOCUS_CLICK_MS
  );
}
