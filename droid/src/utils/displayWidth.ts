import { eastAsianWidth } from 'get-east-asian-width';

import { BEL, C1_ST, ESC } from '@/utils/constants';
import { AnsiRunKind } from '@/utils/enums';
import type {
  AnsiRun,
  DisplayWidthCacheStats,
  VisibleCluster,
} from '@/utils/types';

// Ink expands a tab to the next multiple of this column, counted from the
// start of the line its <Text> draws.
const TAB_STOP = 8;
const MAX_CACHE_ENTRIES = 10_000;
const MAX_CACHE_KEY_LENGTH = 512;

type DisplayWidthMode = 'plain' | 'ansi';

// Cluster width rules as terminals render them: a cluster made only of
// non-printing scalars takes no cell, an emoji cluster takes two, and
// anything else takes the East Asian Width of its first visible scalar plus
// any Halfwidth/Fullwidth Forms (dakuten, prolonged sound mark) trailing it.
const ZERO_WIDTH_CLUSTER =
  /^(?:\p{Default_Ignorable_Code_Point}|\p{Control}|\p{Format}|\p{Mark}|\p{Surrogate})+$/u;
const LEADING_NON_PRINTING =
  /^[\p{Default_Ignorable_Code_Point}\p{Control}\p{Format}\p{Mark}\p{Surrogate}]+/u;
// RGI emoji membership of one grapheme cluster, in the binary properties the
// `u` flag can express (`\p{RGI_Emoji}` needs `v`, which the es2022 target
// rejects): a flag (two regional indicators), any other base that defaults
// to emoji presentation, a text-default emoji forced into emoji presentation
// by U+FE0F, a keycap sequence, or a skin-tone modifier on a base that admits
// one. Every default-emoji base outside the regional indicators is East
// Asian Wide, so a non-RGI sequence built on one still measures two cells.
const EMOJI_CLUSTER =
  /^(?:\p{Regional_Indicator}{2}|(?!\p{Regional_Indicator})\p{Emoji_Presentation}|(?![#*0-9])\p{Emoji}\uFE0F|[#*0-9]\uFE0F\u20E3|\p{Emoji_Modifier_Base}\p{Emoji_Modifier})/u;

// Built on first use: constructing a segmenter loads ICU break data, which
// no process needs before it measures its first non-ASCII string.
let graphemeSegmenter: Intl.Segmenter | undefined;

const widthCache = new Map<string, number>();
let cacheHits = 0;
let cacheMisses = 0;
let cacheEvictions = 0;

export function singleCellTextWidth(text: string): number | undefined {
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    const isSingleCell =
      (code >= 0x20 && code <= 0x7e) ||
      (code >= 0x2500 && code <= 0x257f) ||
      (code >= 0x2580 && code <= 0x259f) ||
      code === 0x00b7 ||
      code === 0x2026 ||
      code === 0x2713 ||
      code === 0x2717;
    if (!isSingleCell) return undefined;
  }
  return text.length;
}

export function getGraphemeSegmenter(): Intl.Segmenter {
  graphemeSegmenter ??= new Intl.Segmenter(undefined, {
    granularity: 'grapheme',
  });
  return graphemeSegmenter;
}

export function splitGraphemes(text: string): string[] {
  return Array.from(
    getGraphemeSegmenter().segment(text),
    (segment) => segment.segment
  );
}

function isAnsiParamByte(code: number): boolean {
  return code >= 0x30 && code <= 0x3f;
}

function isAnsiIntermediateByte(code: number): boolean {
  return code >= 0x20 && code <= 0x2f;
}

function isAnsiFinalByte(code: number): boolean {
  return code >= 0x40 && code <= 0x7e;
}

function getAnsiStringEnd(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    const char = text[index];
    if (char === BEL || char === C1_ST) {
      return index + 1;
    }
    if (char === ESC && text[index + 1] === '\\') {
      return index + 2;
    }
    index++;
  }
  return text.length;
}

type AnsiEscape = {
  end: number;
  kind: Exclude<AnsiRunKind, AnsiRunKind.Visible>;
};

/**
 * The CSI sequence whose parameters start at `paramsStart`, as xterm reads
 * it: parameter bytes (`0` to `?`, a private marker `<=>?` only first), then
 * intermediate bytes (space to `/`), then one final byte (`@` to `~`). SGR is
 * the sequence with final byte `m` and neither an intermediate byte nor a
 * marker; a byte out of order (`CSI 1 > m`, `CSI 1 SP 3 1 m`) makes one the
 * terminal ignores through its final byte. Inside it a C0 control is executed
 * and DEL dropped, as is the byte order mark the decoder drops; CAN and SUB
 * cancel it, ESC or a C1 control ends it before itself (an introducer among
 * them starts the next sequence), and any other character aborts it, consumed
 * with it, unless the sequence is ignored and goes on. One no final byte
 * completes is unterminated.
 */
function csiEscape(text: string, paramsStart: number): AnsiEscape {
  let isPrivate: boolean | undefined;
  let intermediate = false;
  let ignored = false;
  let index = paramsStart;
  for (; index < text.length; index++) {
    const code = text.charCodeAt(index);
    if (code === 0xfeff) continue;
    if (isAnsiFinalByte(code)) {
      const isSgr = code === 0x6d && !intermediate && !isPrivate && !ignored;
      const kind = isSgr ? AnsiRunKind.Sgr : AnsiRunKind.Escape;
      return { end: index + 1, kind };
    }
    if (isAnsiParamByte(code)) {
      ignored ||= intermediate || (isPrivate !== undefined && code >= 0x3c);
      isPrivate ??= code >= 0x3c;
    } else if (isAnsiIntermediateByte(code)) intermediate = true;
    else if (
      code >= 0xa0
        ? !ignored
        : code === 0x18 || code === 0x1a || code === 0x1b || code >= 0x80
    ) {
      // CAN, SUB, ESC and a C1 control end it before them; a consumed
      // character ends it after its code units, both of a surrogate pair.
      if (code >= 0xa0) index += text.codePointAt(index)! > 0xffff ? 2 : 1;
      break;
    }
  }
  return { end: index, kind: AnsiRunKind.Unterminated };
}

// ESC, and the C1 controls DCS, SOS, CSI, OSC, PM and APC.
function isAnsiIntroducer(code: number): boolean {
  return (
    code === 0x1b ||
    code === 0x90 ||
    code === 0x98 ||
    code === 0x9b ||
    (code >= 0x9d && code <= 0x9f)
  );
}

/**
 * The escape sequence the introducer at `index` begins: a CSI sequence, a
 * string sequence (OSC, DCS, SOS, PM, APC) through its terminator, an nF
 * sequence (`ESC ( B`: intermediates, then one final byte), or a two-byte ESC
 * sequence. A string or ESC sequence the text cuts short ends with the text.
 */
function ansiEscapeAt(text: string, index: number): AnsiEscape {
  let code = text.charCodeAt(index);
  let start = index + 1;
  if (code === 0x1b && isAnsiIntermediateByte(text.charCodeAt(start))) {
    while (isAnsiIntermediateByte(text.charCodeAt(start))) start++;
    const final = text.charCodeAt(start);
    if (final >= 0x30 && final <= 0x7e) start++;
    return { end: Math.min(start, text.length), kind: AnsiRunKind.Escape };
  }
  // ESC Fe is the 7-bit form of the C1 control Fe + 0x40. Any other character
  // after ESC ends the sequence whole, astral ones included.
  if (code === 0x1b) {
    const next = text.codePointAt(start) ?? Number.NaN;
    start += next > 0xffff ? 2 : 1;
    code = next + 0x40;
  }
  if (code === 0x9b) return csiEscape(text, start);
  const isString =
    code === 0x90 || code === 0x98 || (code >= 0x9d && code <= 0x9f);
  return {
    end: isString
      ? getAnsiStringEnd(text, start)
      : Math.min(start, text.length),
    kind: AnsiRunKind.Escape,
  };
}

/** The first escape sequence of `text` at or after `from`, with its start. */
function nextAnsiEscape(
  text: string,
  from: number
): (AnsiEscape & { start: number }) | undefined {
  for (let index = from; index < text.length; index++) {
    if (isAnsiIntroducer(text.charCodeAt(index))) {
      return { start: index, ...ansiEscapeAt(text, index) };
    }
  }
  return undefined;
}

export function hasAnsiEscape(text: string): boolean {
  return nextAnsiEscape(text, 0) !== undefined;
}

/**
 * `text` as its visible runs and single escape sequences, in order, so a
 * consumer can process the two streams separately with one grammar.
 */
export function ansiRuns(text: string): AnsiRun[] {
  const runs: AnsiRun[] = [];
  let index = 0;
  for (;;) {
    const escape = nextAnsiEscape(text, index);
    if (escape === undefined) break;
    if (escape.start > index) {
      runs.push({
        text: text.slice(index, escape.start),
        kind: AnsiRunKind.Visible,
      });
    }
    runs.push({
      text: text.slice(escape.start, escape.end),
      kind: escape.kind,
    });
    index = escape.end;
  }
  if (index < text.length) {
    runs.push({ text: text.slice(index), kind: AnsiRunKind.Visible });
  }
  return runs;
}

/**
 * An SGR sequence without the controls and byte order marks inside it: a
 * terminal executes or ignores them there rather than reading parameters,
 * and Ink stops parsing the line at one. The introducer stays, ESC or its
 * one-byte C1 form.
 */
export function sgrWithoutControls(sgr: string): string {
  return sgr.replace(/[\p{Cc}\uFEFF]/gu, (c, index: number) =>
    index ? '' : c
  );
}

/**
 * Drop every ANSI escape sequence, or with `keepSgr` every one except SGR
 * styling without its controls, so what remains is the text a terminal
 * would place in cells.
 */
export function stripAnsiSequences(text: string, keepSgr: boolean): string {
  return ansiRuns(text)
    .map((run) => {
      if (run.kind === AnsiRunKind.Visible) return run.text;
      return keepSgr && run.kind === AnsiRunKind.Sgr
        ? sgrWithoutControls(run.text)
        : '';
    })
    .join('');
}

/**
 * NFC-normalize the visible text, leaving every escape sequence byte-identical.
 * Normalizing the raw string would compose an SGR final byte `m` with a
 * combining mark after it into `ḿ`, corrupting both the style and the width.
 */
export function normalizeVisibleNFC(text: string): string {
  return ansiRuns(text)
    .map((run) =>
      run.kind === AnsiRunKind.Visible ? run.text.normalize('NFC') : run.text
    )
    .join('');
}

/**
 * The visible code units of `text`, each with its raw offset and its raw end
 * extended over the complete escape sequences after it (not an unterminated
 * one: it stays with the text after it, from which a terminal reads on).
 */
export function visibleUnits(text: string): {
  visible: string;
  starts: number[];
  ends: number[];
} {
  let visible = '';
  const starts: number[] = [];
  const ends: number[] = [];
  let runStart = 0;
  let growing = false;
  for (let index = 0; index < text.length;) {
    if (!isAnsiIntroducer(text.charCodeAt(index))) {
      starts.push(index);
      ends.push(++index);
      growing = true;
      continue;
    }
    const escape = ansiEscapeAt(text, index);
    visible += text.slice(runStart, index);
    index = escape.end;
    runStart = index;
    if (escape.kind === AnsiRunKind.Unterminated) growing = false;
    else if (growing) ends[ends.length - 1] = index;
  }
  return { visible: visible + text.slice(runStart), starts, ends };
}

/**
 * The visible grapheme clusters of `text` in order, each with the raw end of
 * its span: from the end of the cluster before it (the start of the text for
 * the first) through the complete escape sequences after it, so a span holds
 * the sequences inside its cluster and the spans tile the text up to an
 * unterminated sequence. The segmenter finds each cluster in place, so a
 * consumer that stops early segments only what it read.
 */
export function* visibleClusters(text: string): Generator<VisibleCluster> {
  const { visible, ends } = visibleUnits(text);
  const segments = getGraphemeSegmenter().segment(visible);
  for (let index = 0; index < visible.length;) {
    // A single-cell code unit followed by one (or by the end) is a whole
    // cluster: no single-cell code unit extends or is extended by another.
    let end = index + 1;
    if (singleCellTextWidth(visible.slice(index, end + 1)) === undefined) {
      const cluster = segments.containing(index)!;
      end = cluster.index + cluster.segment.length;
    }
    yield { end: ends[end - 1]!, cluster: visible.slice(index, end) };
    index = end;
  }
}

function clusterWidth(cluster: string): number {
  if (ZERO_WIDTH_CLUSTER.test(cluster)) return 0;
  if (EMOJI_CLUSTER.test(cluster)) return 2;
  const visible = cluster.replace(LEADING_NON_PRINTING, '');
  let width = eastAsianWidth(visible.codePointAt(0)!);
  for (const char of cluster.slice(1)) {
    if (char >= '\uFF00' && char <= '\uFFEF') {
      width += eastAsianWidth(char.codePointAt(0)!);
    }
  }
  return width;
}

// Composition never crosses a cluster, and a cluster's width is that of its
// composed form, so the visible text is normalized whole once stripped. A tab
// is as wide as Ink draws it on a line starting with `text`: to the next stop.
function measureStringWidth(text: string): number {
  let width = 0;
  let column = 0;
  for (const cluster of splitGraphemes(
    stripAnsiSequences(text, false).normalize('NFC')
  )) {
    const clusterCells =
      cluster === '\t' ? TAB_STOP - (column % TAB_STOP) : clusterWidth(cluster);
    column = cluster.includes('\n') ? 0 : column + clusterCells;
    width += clusterCells;
  }
  return width;
}

function cachedDisplayWidth(mode: DisplayWidthMode, text: string): number {
  if (text.length > MAX_CACHE_KEY_LENGTH) {
    return measureStringWidth(text);
  }

  const key = `${mode}\u0000${text}`;
  const cached = widthCache.get(key);
  if (cached !== undefined) {
    cacheHits++;
    return cached;
  }

  cacheMisses++;
  const width = measureStringWidth(text);
  if (widthCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = widthCache.keys().next().value;
    if (firstKey !== undefined) {
      widthCache.delete(firstKey);
      cacheEvictions++;
    }
  }
  widthCache.set(key, width);
  return width;
}

export function displayWidth(text: string): number {
  const singleCellWidth = singleCellTextWidth(text);
  if (singleCellWidth !== undefined) return singleCellWidth;
  return cachedDisplayWidth('plain', text);
}

export function ansiDisplayWidth(text: string): number {
  const singleCellWidth = singleCellTextWidth(text);
  if (singleCellWidth !== undefined) return singleCellWidth;
  return cachedDisplayWidth('ansi', text);
}

/**
 * `text` with each tab replaced by the spaces that reach the next tab stop,
 * as Ink draws it: a line's columns count the display width since its start
 * (`startColumn` for the first line), and escape sequences take none and stay
 * in place. Columns come from whole grapheme clusters, so a cluster an escape
 * sequence splits counts once. Text measured or wrapped once expanded places
 * its rows where Ink draws them.
 */
export function expandTabStops(text: string, startColumn = 0): string {
  if (!text.includes('\t')) return text;
  let column = startColumn;
  let expanded = '';
  let spanStart = 0;
  for (const { end, cluster } of visibleClusters(text)) {
    const span = text.slice(spanStart, end);
    spanStart = end;
    if (cluster !== '\t') {
      expanded += span;
      column = cluster.includes('\n') ? 0 : column + displayWidth(cluster);
      continue;
    }
    const spaces = TAB_STOP - (column % TAB_STOP);
    column += spaces;
    for (const run of ansiRuns(span)) {
      expanded +=
        run.kind === AnsiRunKind.Visible
          ? run.text.replace('\t', ' '.repeat(spaces))
          : run.text;
    }
  }
  return expanded + text.slice(spanStart);
}

export function clearDisplayWidthCache(): void {
  widthCache.clear();
  cacheHits = 0;
  cacheMisses = 0;
  cacheEvictions = 0;
}

export function getDisplayWidthCacheStats(): DisplayWidthCacheStats {
  return {
    entries: widthCache.size,
    hits: cacheHits,
    misses: cacheMisses,
    evictions: cacheEvictions,
  };
}

/**
 * Cuts `text` into rows in order, each the longest prefix of what is left
 * whose display width is at most the target, at the span ends of
 * `visibleClusters`. A row of its own takes clusters until it has width,
 * even past the target, so callers always make progress; a row that goes on
 * from text already placed takes none past it. Every row continues from the
 * cluster that did not fit the one before, so each unit is segmented and
 * measured once however many rows the text yields.
 */
export class RowCutter {
  private readonly clusters: Iterator<VisibleCluster>;

  private next: IteratorResult<VisibleCluster>;

  private nextWidth = 0;

  private readonly text: string;

  end = 0;

  constructor(text: string) {
    this.text = text;
    this.clusters = visibleClusters(text);
    this.next = this.advance();
  }

  private advance(): IteratorResult<VisibleCluster> {
    const next = this.clusters.next();
    if (!next.done) this.nextWidth = displayWidth(next.value.cluster);
    return next;
  }

  /**
   * Cuts the next row, returning its width; `end` moves to its end. A row
   * that `goesOn` from text already placed takes nothing past the target,
   * and starts at `startColumn`, the width that text takes on the row.
   */
  cut(targetWidth: number, goesOn = false, startColumn = 0): number {
    let width = 0;
    while (!this.next.done) {
      // Ink draws a row from its own start, so a tab reaches the next stop
      // from there.
      const nextWidth =
        this.next.value.cluster === '\t'
          ? TAB_STOP - ((startColumn + width) % TAB_STOP)
          : this.nextWidth;
      if (width + nextWidth > targetWidth && (width > 0 || goesOn)) break;
      width += nextWidth;
      this.end = this.next.value.end;
      this.next = this.advance();
    }
    if (this.next.done) this.end = this.text.length;
    return width;
  }
}

/**
 * The display width of `text` when it is at most `limit`, else undefined.
 * Text too long for the width cache is scanned once for its visible units
 * and measured only up to the limit.
 */
export function displayWidthWithin(
  text: string,
  limit: number
): number | undefined {
  let width = singleCellTextWidth(text);
  if (width === undefined && text.length <= MAX_CACHE_KEY_LENGTH) {
    width = cachedDisplayWidth('plain', text);
  }
  if (width === undefined) {
    const cutter = new RowCutter(text);
    width = cutter.cut(limit);
    if (cutter.end < text.length) return undefined;
  }
  return width <= limit ? width : undefined;
}

export function sliceByDisplayWidth(
  text: string,
  targetWidth: number
): { slice: string; rest: string } {
  const safeText = stripAnsiSequences(text, true);

  if (targetWidth <= 0) return { slice: '', rest: safeText };

  const cutter = new RowCutter(safeText);
  cutter.cut(targetWidth);
  return {
    slice: safeText.slice(0, cutter.end),
    rest: safeText.slice(cutter.end),
  };
}
/**
 * Truncate text to the target display width, keeping the head and appending
 * a trailing ellipsis when content is dropped.
 *
 * The result never exceeds `targetWidth` cells. `sliceByDisplayWidth` cuts on
 * whole clusters and takes a cluster even when that cluster alone exceeds the
 * target, so the slice can be wider than the room the ellipsis needs, by up to
 * one cell less than the width of the cluster that carries it past. The guard
 * fires only when the slice carries no other visible cluster, so there is no
 * head left to keep and the ellipsis stands alone. Without it the result would
 * overrun the budget, and the renderer would clip the caller's last cell.
 */
export function truncateEndByDisplayWidth(
  text: string,
  targetWidth: number
): string {
  if (targetWidth <= 0) return '';
  if (displayWidth(text) <= targetWidth) return text;

  const { slice } = sliceByDisplayWidth(text, targetWidth - 1);
  return displayWidth(slice) + 1 > targetWidth ? '…' : `${slice}…`;
}

/**
 * The dashes a rule `width` columns wide draws on either side of `label`
 * centered on it, a space apart from it.
 */
export function getCenteredRuleDashes(
  width: number,
  label: string
): { before: number; after: number } {
  const dashes = Math.max(0, width - displayWidth(label) - 2);
  const before = Math.floor(dashes / 2);
  return { before, after: dashes - before };
}

export function padEndByDisplayWidth(
  text: string,
  targetWidth: number,
  fillChar: string = ' '
): string {
  const currentWidth = displayWidth(text);
  if (currentWidth >= targetWidth) return text;
  const padding = targetWidth - currentWidth;
  return text + fillChar.repeat(padding);
}

/**
 * How many terminal rows `text` occupies when word-wrapped at `width` columns
 * (the way Ink renders a wrapping <Text>). Used to budget pane chrome rows for
 * prose lines whose height varies with terminal width, so a menu's row
 * accounting stays exact instead of assuming one line.
 *
 * Greedy word fill, as Ink's `wrap-ansi` call (`trim: false`, `hard: true`)
 * does it: every separating space takes a column, even at the start of a row,
 * so leading and repeated spaces count; a word that does not fit on the
 * current row moves to the next; and a word longer than a whole row is
 * hard-broken, starting on the current row unless that adds a break. A
 * hard-broken word is placed a cluster at a time, so a wide character that
 * does not fit the rest of a row starts the next one, and a character wider
 * than the whole row still takes a single row. Tabs expand to their stops
 * before wrapping, as Ink expands them.
 */
export function getWrappedRowCount(text: string, width: number): number {
  if (width < 1 || text.length === 0) {
    return 1;
  }

  let rows = 1;
  let col = 0;
  for (const [index, word] of expandTabStops(text).split(' ').entries()) {
    const wordWidth = displayWidth(word);
    if (index > 0) {
      if (col >= width) {
        rows += 1;
        col = 0;
      }
      col += 1;
    }
    if (wordWidth > width) {
      const breaksStartingThisRow =
        1 + Math.floor((wordWidth - (width - col) - 1) / width);
      const breaksStartingNextRow = Math.floor((wordWidth - 1) / width);
      if (breaksStartingNextRow < breaksStartingThisRow) {
        rows += 1;
        col = 0;
      }
      for (const { cluster } of visibleClusters(word)) {
        const cells = displayWidth(cluster);
        if (cells > 0 && col > 0 && col + cells > width) {
          rows += 1;
          col = 0;
        }
        col += cells;
      }
      continue;
    }
    if (col + wordWidth > width && col > 0 && wordWidth > 0) {
      rows += 1;
      col = 0;
    }
    col += wordWidth;
  }
  return rows;
}

/** {@link getWrappedRowCount} over each of the lines in `text`. */
export function getWrappedTextRowCount(text: string, width: number): number {
  return text
    .split('\n')
    .reduce((rows, line) => rows + getWrappedRowCount(line, width), 0);
}
