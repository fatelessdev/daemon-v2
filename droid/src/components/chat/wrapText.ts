import { BEL, C1_OSC8, ESC, OSC8, SGR_RESET } from '@/utils/constants';
import {
  ansiRuns,
  displayWidth as getDisplayWidth,
  displayWidthWithin,
  expandTabStops,
  getGraphemeSegmenter,
  hasAnsiEscape,
  normalizeVisibleNFC,
  RowCutter,
  sgrWithoutControls,
  sliceByDisplayWidth,
  stripAnsiSequences,
  visibleClusters,
  visibleUnits,
} from '@/utils/displayWidth';
import { AnsiRunKind } from '@/utils/enums';
import type { AnsiRun } from '@/utils/types';

/**
 * Fast path for common single-width ASCII text used heavily in the chat input.
 * Excludes tabs because their width depends on their column, and excludes
 * non-ASCII text because width/normalization rules are more complex there.
 */
function isSimpleSingleWidthText(text: string): boolean {
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    if (code < 0x20 || code > 0x7e) {
      return false;
    }
  }
  return true;
}

// --- Kinsoku Shori (禁則処理) character sets per JIS X 4051 ---

/**
 * Characters that cannot appear at the START of a line (行頭禁則).
 * Includes: closing punctuation, small kana, long vowel mark, iteration marks.
 */
const KINSOKU_NOT_AT_LINE_START = new Set([
  // Closing punctuation
  '。',
  '、',
  '）',
  '」',
  '】',
  '』',
  '，',
  '．',
  '！',
  '？',
  // Halfwidth equivalents that may appear
  ')',
  // Small kana (hiragana)
  'ゃ',
  'ゅ',
  'ょ',
  'っ',
  'ぁ',
  'ぃ',
  'ぅ',
  'ぇ',
  'ぉ',
  // Small kana (katakana)
  'ァ',
  'ィ',
  'ゥ',
  'ェ',
  'ォ',
  'ャ',
  'ュ',
  'ョ',
  'ッ',
  // Long vowel mark
  'ー',
  // Iteration marks
  '々',
  'ゝ',
  'ゞ',
  'ヽ',
  'ヾ',
]);

/**
 * Characters that cannot appear at the END of a line (行末禁則).
 * Includes: opening brackets.
 */
const KINSOKU_NOT_AT_LINE_END = new Set(['「', '（', '【', '『', '（']);

/**
 * The kinsoku sets hold bare punctuation. A grapheme is classified by its
 * first code point, so a variation selector or mark after the punctuation
 * does not hide it; the whole grapheme still moves as one.
 */
function kinsokuBase(grapheme: string): string {
  return String.fromCodePoint(grapheme.codePointAt(0)!);
}

/**
 * Check if a character is a CJK ideograph or fullwidth character
 * that allows natural breaks between adjacent characters.
 */
function isCJKChar(char: string): boolean {
  const code = char.codePointAt(0);
  if (code === undefined) return false;
  return (
    // CJK Unified Ideographs
    (code >= 0x4e00 && code <= 0x9fff) ||
    // CJK Unified Ideographs Extension A
    (code >= 0x3400 && code <= 0x4dbf) ||
    // CJK Unified Ideographs Extension B
    (code >= 0x20000 && code <= 0x2a6df) ||
    // CJK Compatibility Ideographs
    (code >= 0xf900 && code <= 0xfaff) ||
    // Hiragana
    (code >= 0x3040 && code <= 0x309f) ||
    // Katakana
    (code >= 0x30a0 && code <= 0x30ff) ||
    // Fullwidth Forms
    (code >= 0xff01 && code <= 0xff60) ||
    // Halfwidth Katakana
    (code >= 0xff65 && code <= 0xff9f) ||
    // CJK Symbols and Punctuation
    (code >= 0x3000 && code <= 0x303f) ||
    // Hangul Syllables
    (code >= 0xac00 && code <= 0xd7af) ||
    // Hangul Jamo
    (code >= 0x1100 && code <= 0x11ff) ||
    // Hangul Compatibility Jamo
    (code >= 0x3130 && code <= 0x318f) ||
    // Katakana Phonetic Extensions
    (code >= 0x31f0 && code <= 0x31ff) ||
    // CJK iteration mark
    code === 0x3005
  );
}

/**
 * Check if a token contains CJK characters and thus needs character-by-character
 * line breaking (as opposed to English word-level breaking).
 */
function containsCJK(text: string): boolean {
  for (const char of text) {
    if (isCJKChar(char)) return true;
  }
  return false;
}

/**
 * Fast wrapping path for simple single-width ASCII text, where a line's width
 * is its length. Preserves the existing English/space behavior while avoiding
 * repeated string-width scans over large substrings.
 */
function* wrapSimpleLines(text: string, maxWidth: number): Generator<string> {
  if (maxWidth <= 0 || text.length <= maxWidth) {
    yield text;
    return;
  }

  let current = '';
  for (const token of text.match(/\S+|\s+/g)!) {
    let rest = token;

    while (rest.length > 0) {
      const remaining = maxWidth - current.length;
      if (rest.length <= remaining) {
        current += rest;
        break;
      }

      // A word that fits a line moves to the next one whole; an overlong
      // word, or spaces, fills this line and goes on at the next.
      if (token.length <= maxWidth && current.length > 0 && /\S/.test(token)) {
        yield current;
        current = '';
        continue;
      }

      yield current + rest.slice(0, remaining);
      current = '';
      rest = rest.slice(remaining);
    }
  }

  if (current.length > 0) yield current;
}

const WORD_OR_SPACES = /\S+|\s+/y;

/**
 * Word and whitespace runs of text as `/\S+|\s+/` splits its visible text,
 * except that no grapheme cluster straddles two tokens: a cluster takes the
 * class of its first code point, so a space keeps the mark or emoji modifier
 * after it, and a prepend character keeps the space after it (the segmenter
 * finds the cluster at a class boundary in place, however long it is). An
 * escape sequence goes with the word after it, or with the text before it
 * when whitespace follows (one at the start with whitespace after it is a
 * token of its own).
 */
function wordTokens(text: string): { text: string; visible: string }[] {
  const { visible, starts } = visibleUnits(text);
  const clusters = getGraphemeSegmenter().segment(visible);

  const tokens: { text: string; visible: string }[] = [];
  let tokenStart = 0;
  let visibleStart = 0;
  let tokenIsSpace = /\s/.test(visible.charAt(0));
  if (tokenIsSpace && starts[0]! > 0) {
    tokens.push({ text: text.slice(0, starts[0]), visible: '' });
    tokenStart = starts[0]!;
  }
  let index = 0;
  while (index < visible.length) {
    WORD_OR_SPACES.lastIndex = index;
    const stretchEnd = index + WORD_OR_SPACES.exec(visible)![0].length;
    const isSpace = /\s/.test(visible[index]!);
    if (isSpace !== tokenIsSpace) {
      // A cluster straddling the stretch start stays with the token, which
      // ends where that cluster does; a stretch the cluster covers joins the
      // token whole.
      const cluster = clusters.containing(index)!;
      const boundary =
        cluster.index === index
          ? index
          : cluster.index + cluster.segment.length;
      if (boundary < stretchEnd) {
        // Before the escape sequences at the boundary, or after them.
        const raw = isSpace ? starts[boundary]! : starts[boundary - 1]! + 1;
        tokens.push({
          text: text.slice(tokenStart, raw),
          visible: visible.slice(visibleStart, boundary),
        });
        tokenStart = raw;
        visibleStart = boundary;
        tokenIsSpace = isSpace;
      }
    }
    index = stretchEnd;
  }
  if (tokenStart < text.length) {
    tokens.push({
      text: text.slice(tokenStart),
      visible: visible.slice(visibleStart),
    });
  }
  return tokens;
}
/**
 * Wrap text with support for kinsoku shori (禁則処理) line-breaking rules.
 *
 * Rules applied:
 * 1. Characters in KINSOKU_NOT_AT_LINE_START cannot appear at the start of a line.
 *    When a break would place such a character at line start, it is pulled back
 *    to the previous line (even if this makes the line slightly wider than maxWidth).
 * 2. Characters in KINSOKU_NOT_AT_LINE_END cannot appear at the end of a line.
 *    When a break would place such a character at line end, it is pushed to the next line.
 * 3. CJK text allows natural breaks between any two non-forbidden characters.
 * 4. English word-level breaking is preserved (unchanged from before).
 * 5. Input is NFC-normalized before processing.
 *
 * A line is yielded once the line after it is complete: only the newest line
 * takes a cluster back (one that cannot start a line), so a consumer that
 * stops reading builds at most one line past the last it took.
 */
function* wrapLines(text: string, maxWidth: number): Generator<string> {
  // Printable ASCII holds no escape and is NFC-invariant, so typed text skips
  // normalization.
  if (isSimpleSingleWidthText(text)) {
    yield* wrapSimpleLines(text, maxWidth);
    return;
  }

  // NFC normalize input: macOS hands out NFD filesystem paths (か+゙ as two
  // code points instead of が).
  const normalized = normalizeVisibleNFC(text);

  // Text that fits is one line; measuring it stops at the first row's end.
  if (maxWidth <= 0 || displayWidthWithin(normalized, maxWidth) !== undefined) {
    yield normalized;
    return;
  }

  const tokens = wordTokens(normalized);
  const lines: string[] = [];
  let current = '';
  let currentWidth = 0;

  const pushCurrent = () => {
    lines.push(current);
    current = '';
    currentWidth = 0;
  };

  // Line-end kinsoku: an opening bracket that would end the line moves to the
  // start of the next one. A bracket alone on its line stays, because the
  // break is unavoidable and moving it would only re-create the same line.
  const pullOpeningBracket = (): boolean => {
    const clusters = [...visibleClusters(current)];
    const last = clusters[clusters.length - 1];
    if (
      clusters.length < 2 ||
      !KINSOKU_NOT_AT_LINE_END.has(kinsokuBase(last!.cluster))
    ) {
      return false;
    }
    const lastStart = clusters[clusters.length - 2]!.end;
    const pulled = current.slice(lastStart);
    current = current.slice(0, lastStart);
    currentWidth -= getDisplayWidth(last!.cluster);
    pushCurrent();
    current = pulled;
    currentWidth = getDisplayWidth(last!.cluster);
    return true;
  };

  for (const { text: token, visible } of tokens) {
    const isWord = visible.length > 0 && /\S/.test(visible[0]!);
    const tokenHasCJK = isWord && containsCJK(visible);
    // Spaces holding a tab are measured from the column the row has reached
    // whenever that changes, as the tab reaches the next stop from there.
    const hasTab = !isWord && token.includes('\t');
    // The width of a token that fits one line. A wider token is cut row by
    // row, so measuring it whole would segment it twice.
    let tokenWidth = hasTab ? undefined : displayWidthWithin(token, maxWidth);
    let rest = token;
    let restStart = 0;
    let cutter: RowCutter | undefined;

    while (restStart < rest.length) {
      // Every line before the newest is final.
      while (lines.length > 1) yield lines.shift()!;
      const remaining = maxWidth - currentWidth;
      if (remaining <= 0) {
        pushCurrent();
        continue;
      }
      if (hasTab && restStart === 0) {
        tokenWidth = displayWidthWithin(
          expandTabStops(token, currentWidth),
          maxWidth
        );
      }

      if (
        restStart === 0 &&
        tokenWidth !== undefined &&
        tokenWidth <= remaining
      ) {
        current += rest;
        currentWidth += tokenWidth;
        restStart = rest.length;
      } else if (tokenHasCJK) {
        // CJK word: break cluster by cluster with kinsoku rules. Each cluster
        // moves with the escape sequences after it (and the first with those
        // before it), so a break leaves a sequence with the text before it.
        // Clusters are found as they are placed, one ahead for the rules, so
        // a consumer that stops reading segments little more than it read.
        const clusters = visibleClusters(token);
        let cluster = clusters.next();
        let next = clusters.next();
        let spanStart = 0;
        // The span of `cluster`, which `next` then replaces.
        const take = (): string => {
          const spanEnd = next.done ? token.length : cluster.value.end;
          const span = token.slice(spanStart, spanEnd);
          spanStart = spanEnd;
          cluster = next;
          next = clusters.next();
          return span;
        };

        while (!cluster.done) {
          while (lines.length > 1) yield lines.shift()!;
          const char = cluster.value.cluster;
          const charWidth = getDisplayWidth(char);
          const lineRemaining = maxWidth - currentWidth;

          if (charWidth > lineRemaining) {
            // This char doesn't fit on current line — need to break
            if (current.length > 0) {
              if (pullOpeningBracket()) {
                continue; // retry current char on new line
              }
              pushCurrent();
            }
            // Now check if this char can start a new line (line-start kinsoku)
            if (
              KINSOKU_NOT_AT_LINE_START.has(kinsokuBase(char)) &&
              lines.length > 0
            ) {
              // This character cannot start a line — pull it back to previous line
              lines[lines.length - 1] += take();
              continue;
            }
            // Place char on new line
            current += take();
            currentWidth += charWidth;
          } else {
            // Char fits on current line
            current += take();
            currentWidth += charWidth;

            // Check if we've filled the line
            if (currentWidth >= maxWidth && !cluster.done) {
              // About to break — check kinsoku rules

              // Check if next char cannot start a line
              const nextChar = cluster.value.cluster;
              if (KINSOKU_NOT_AT_LINE_START.has(kinsokuBase(nextChar))) {
                // Pull next char onto this line (allow slight overflow)
                current += take();
                currentWidth += getDisplayWidth(nextChar);
              }

              if (!cluster.done) {
                if (pullOpeningBracket()) {
                  continue;
                }
                pushCurrent();
              }
            }
          }
        }
        restStart = rest.length;
      } else {
        if (isWord && tokenWidth !== undefined && currentWidth > 0) {
          // Move the entire word to the next line
          pushCurrent();
          continue;
        }
        // Hard break: an overlong word, a word at line start, or spaces
        // filling the line. Sanitize the token once and cut it with one
        // cutter, so no cluster is segmented or measured twice; once cut, the
        // rest of the token is consumed here, down to a remainder that fits.
        if (cutter === undefined) {
          rest = stripAnsiSequences(rest, true);
          cutter = new RowCutter(rest);
        }
        currentWidth += cutter.cut(remaining, currentWidth > 0, currentWidth);
        current += rest.slice(restStart, cutter.end);
        restStart = cutter.end;
        if (restStart < rest.length) pushCurrent();
      }
    }
  }

  if (current.length > 0) lines.push(current);
  yield* lines;
}

/** Tabs expand to the stops Ink draws them at before the text wraps. */
export function wrapText(text: string, maxWidth: number): string[] {
  return [...wrapLines(expandTabStops(text), maxWidth)];
}

function cutPhysicalRows(
  text: string,
  maxWidth: number,
  maxRows: number
): string[] {
  if (maxWidth <= 0) return [text];

  const physicalRows: string[] = [];

  for (const wrappedLine of wrapLines(text, maxWidth)) {
    let rest = wrappedLine;
    let restWidth = getDisplayWidth(rest);

    while (restWidth > maxWidth) {
      const { slice, rest: nextRest } = sliceByDisplayWidth(rest, maxWidth);

      if (slice.length === 0) {
        break;
      }

      physicalRows.push(slice);
      rest = nextRest;
      restWidth = getDisplayWidth(rest);
    }

    // A remainder with nothing to show (exhausted, or trailing SGR) joins the
    // row before it instead of rendering a blank row. Only a line with no row
    // before it, such as an empty input line, becomes a row of its own.
    if (restWidth === 0 && physicalRows.length > 0) {
      physicalRows[physicalRows.length - 1] += rest;
    } else {
      physicalRows.push(rest);
    }

    // The first `maxRows` rows are final once a row after them has begun: a
    // line with nothing to show only ever joins the newest row.
    if (physicalRows.length > maxRows) return physicalRows.slice(0, maxRows);
  }

  return physicalRows.length > 0 ? physicalRows : [''];
}

/**
 * Wrap text into rows that are safe to render as one physical terminal row.
 *
 * `wrapText` preserves kinsoku line-breaking rules and may intentionally let a
 * line overflow by one or more cells. That is useful for prose, but chat input
 * viewporting needs a stricter invariant: every rendered row must fit inside
 * the input's inner width so Ink never sees an accidental wrapped row.
 *
 * Tabs expand to the stops Ink draws them at, so the rows hold spaces. With
 * `maxRows`, wrapping stops once that many rows are final.
 */
export function wrapTextToPhysicalRows(
  text: string,
  maxWidth: number,
  maxRows = Infinity
): string[] {
  return cutPhysicalRows(expandTabStops(text), maxWidth, maxRows);
}

/**
 * The SGR parameter that clears the attribute parameter `n` (> 0) concerns,
 * as xterm keeps attributes: 22 clears bold and faint, 24 every underline (4,
 * its `4:x` styles, double underline 21), 39 every foreground, and so on. For
 * a parameter xterm does not know it is 0: only a reset clears it elsewhere.
 */
function sgrClear(n: number): number {
  if (n <= 2 || n === 22) return 22;
  if (n === 3 || n === 23) return 23;
  if (n === 4 || n === 21 || n === 24) return 24;
  if (n === 5 || n === 6 || n === 25) return 25;
  if (n >= 7 && n <= 9) return n + 20;
  if (n >= 27 && n <= 29) return n;
  if ((n >= 30 && n <= 39) || (n >= 90 && n <= 97)) return 39;
  if ((n >= 40 && n <= 49) || (n >= 100 && n <= 107)) return 49;
  if (n === 53 || n === 55) return 55;
  if (n === 58 || n === 59) return 59;
  return 0;
}

/**
 * The style state at a point of styled text. A terminal keeps SGR attributes
 * and the OSC 8 hyperlink apart: an SGR reset leaves the link open, and the
 * link close leaves the attributes alone, so the state holds them apart too.
 * `apply` takes a run in and returns what of it a row keeps: an SGR sequence
 * without the controls inside it, a hyperlink whose fields hold none, and
 * nothing of any other run.
 */
class StyleState {
  // Active attributes by identity, in the order they were set: parameters
  // with one clear set one attribute (`31` then `32` is one foreground), but
  // bold and faint are two under their shared clear (`1;2` is both), and
  // every parameter only a reset clears is one of its own.
  private readonly styles = new Map<number, { open: string; clear: number }>();

  private link: string | undefined;

  apply(run: AnsiRun): string {
    if (run.kind === AnsiRunKind.Sgr) {
      // Parameters as xterm reads them: leading zeros go (`02` is `2`), and a
      // 0 comes where a parameter or its primary field is empty (`ESC [ m`
      // and `ESC [ : m` reset). The introducer is ESC `[` or its one-byte C1
      // form.
      const sgr = sgrWithoutControls(run.text);
      const params = sgr
        .slice(sgr.charCodeAt(0) === 0x1b ? 2 : 1, -1)
        .replace(/(?<!\d)0+(?=\d)/g, '')
        .replace(/(^|;)(?=[;:]|$)/g, '$10')
        .split(';');
      for (let index = 0; index < params.length; index++) {
        let param = params[index]!;
        const n = parseInt(param, 10);
        if (n === 38 || n === 48 || n === 58) {
          // A color is one parameter with its mode and arguments, read as
          // xterm reads it: through the first parameter that carries colon
          // sub-parameters (`38:2::r:g:b`, `38;2;255:0:0`), else as many
          // parameters as the mode takes (`38;5;n`, `38;2;r;g;b`; six in a
          // mode it does not know, seven in mode 0). The parameter after the
          // group is an attribute of its own. A group in a mode other than 2
          // or 5 changes nothing.
          const mode = `${param};${params[index + 1] ?? ''}`.split(/[;:]/)[1];
          const limit =
            mode === '5' ? 3 : mode === '2' ? 5 : mode === '0' ? 7 : 6;
          const group = params.slice(index, index + limit);
          const colon = group.findIndex((p) => p.includes(':'));
          if (colon !== -1) group.splice(colon + 1);
          param = group.join(';');
          index += group.length - 1;
          if (mode !== '2' && mode !== '5') continue;
        }
        this.applySgr(n, param);
      }
      return sgr;
    }
    const link = run.text.startsWith(OSC8) || run.text.startsWith(C1_OSC8);
    if (!link) return '';
    // `OSC 8 ; params ; URI`, ended by BEL, ST or ESC `\`: an empty URI
    // closes the link. A link holding any other control is no style: the
    // terminal executes it, and ESC, CAN or SUB end the string there.
    const fields = run.text
      .slice(run.text.indexOf('8;') + 2)
      .replace(/\p{Cc}\\?$/u, '');
    if (/\p{Cc}/u.test(fields)) return '';
    const uri = fields.slice(fields.indexOf(';') + 1);
    this.link = uri === '' ? undefined : run.text;
    return run.text;
  }

  private applySgr(n: number, param: string): void {
    if (n === 0) {
      this.styles.clear();
      return;
    }
    const clear = sgrClear(n);
    if (n === clear) {
      for (const [slot, style] of this.styles) {
        if (style.clear === n) this.styles.delete(slot);
      }
      return;
    }
    this.styles.set(clear === 22 || clear === 0 ? n : clear, {
      open: `${ESC}[${param}m`,
      clear,
    });
  }

  open(): string {
    const styles = [...this.styles.values()];
    return (this.link ?? '') + styles.map((style) => style.open).join('');
  }

  close(): string {
    const clears = [...this.styles.values()].map((style) => style.clear);
    const close = clears.includes(0)
      ? SGR_RESET
      : [...new Set(clears.reverse())]
          .map((clear) => `${ESC}[${clear}m`)
          .join('');
    return close + (this.link === undefined ? '' : `${OSC8};${BEL}`);
  }
}

/**
 * The end offsets in `text` of the physical rows `wrapTextToPhysicalRows`
 * produces for its visible text, the first row `firstRowWidth` wide (a
 * prompt before the text narrows it) and the rest `maxWidth`, with the
 * visible text in NFC the rows were cut from. Where that is the text itself,
 * a row ends at its own offset; elsewhere each cluster's raw end maps a row's
 * end back, so every escape sequence keeps its place among the characters
 * around it (the last row takes the sequences after the last cluster too).
 * Tabs stay as the text holds them, each as wide as it is drawn from the
 * start of its row.
 */
export function physicalRowEnds(
  text: string,
  maxWidth: number,
  firstRowWidth = maxWidth
): { ends: number[]; visible: string } {
  const identity = !hasAnsiEscape(text) && text.normalize('NFC') === text;
  let visible = text;
  const rawEnds: number[] = [];
  if (!identity) {
    visible = '';
    for (const { end, cluster } of visibleClusters(text)) {
      visible += cluster.normalize('NFC');
      while (rawEnds.length < visible.length) rawEnds.push(end);
    }
  }
  // A narrower first row is cut alone, and the rest wrapped at full width.
  const maxRows = firstRowWidth === maxWidth ? Infinity : 1;
  let rows = cutPhysicalRows(visible, firstRowWidth, maxRows);
  const rest = rows.length === 1 ? visible.slice(rows[0]!.length) : '';
  if (rest) rows = rows.concat(cutPhysicalRows(rest, maxWidth, Infinity));
  let consumed = 0;
  const ends = rows.map((row, rowIndex) => {
    consumed += row.length;
    if (rowIndex === rows.length - 1) return text.length;
    return identity ? consumed : rawEnds[consumed - 1]!;
  });
  return { ends, visible };
}

/**
 * Wrap ANSI-styled text into the physical rows `wrapTextToPhysicalRows`
 * produces for its visible text. Each row holds a slice of the input, cut at
 * grapheme cluster boundaries of the visible text, with only the styles and
 * hyperlinks among its escape sequences. The row re-opens the styles
 * active at its start and closes those active at its end, so colors, styles
 * and hyperlinks survive the break and never leak past it. Tabs expand to
 * the stops Ink draws them at, as in `wrapTextToPhysicalRows`.
 */
export function wrapStyledTextToPhysicalRows(
  styledText: string,
  maxWidth: number
): string[] {
  if (!hasAnsiEscape(styledText)) {
    return wrapTextToPhysicalRows(styledText, maxWidth);
  }

  const text = expandTabStops(styledText);
  const state = new StyleState();
  let rawStart = 0;
  return physicalRowEnds(text, maxWidth).ends.map((rawEnd) => {
    const open = state.open();
    let slice = '';
    for (const run of ansiRuns(text.slice(rawStart, rawEnd))) {
      slice +=
        run.kind === AnsiRunKind.Visible
          ? run.text.normalize('NFC')
          : state.apply(run);
    }
    rawStart = rawEnd;
    return open + slice + state.close();
  });
}
