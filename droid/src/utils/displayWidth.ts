import { eastAsianWidth } from 'get-east-asian-width';

import type { DisplayWidthCacheStats } from '@/utils/types';

const DISPLAY_TAB_WIDTH = 4;
const ESC = '\u001b';
const BEL = '\u0007';
const ST = '\u009c';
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

export function splitGraphemes(text: string): string[] {
  graphemeSegmenter ??= new Intl.Segmenter(undefined, {
    granularity: 'grapheme',
  });
  return Array.from(
    graphemeSegmenter.segment(text),
    (segment) => segment.segment
  );
}

function countTabs(text: string): number {
  let tabCount = 0;
  for (const char of text) {
    if (char === '\t') tabCount++;
  }
  return tabCount;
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

function getAnsiCsiEnd(text: string, start: number): number | undefined {
  let index = start;
  while (index < text.length && isAnsiParamByte(text.charCodeAt(index))) {
    index++;
  }
  while (
    index < text.length &&
    isAnsiIntermediateByte(text.charCodeAt(index))
  ) {
    index++;
  }
  if (index >= text.length || !isAnsiFinalByte(text.charCodeAt(index))) {
    return undefined;
  }
  return index + 1;
}

function getAnsiStringEnd(text: string, start: number): number {
  let index = start;
  while (index < text.length) {
    const char = text[index];
    if (char === BEL || char === ST) {
      return index + 1;
    }
    if (char === ESC && text[index + 1] === '\\') {
      return index + 2;
    }
    index++;
  }
  return text.length;
}

function getAnsiSgrSequenceEnd(
  text: string,
  start: number
): number | undefined {
  const char = text[start];
  const code = text.charCodeAt(start);

  if (char === ESC) {
    const next = text[start + 1];
    if (!next) {
      return undefined;
    }
    if (next === '[') {
      const csiEnd = getAnsiCsiEnd(text, start + 2);
      return csiEnd !== undefined && text[csiEnd - 1] === 'm'
        ? csiEnd
        : undefined;
    }
    return undefined;
  }

  if (code === 0x9b) {
    const csiEnd = getAnsiCsiEnd(text, start + 1);
    return csiEnd !== undefined && text[csiEnd - 1] === 'm'
      ? csiEnd
      : undefined;
  }

  return undefined;
}

/**
 * Drop every ANSI escape sequence, or with `keepSgr` every one except SGR
 * styling, so what remains is the text a terminal would place in cells.
 */
function stripAnsiSequences(text: string, keepSgr: boolean): string {
  let stripped = '';
  let index = 0;

  while (index < text.length) {
    const char = text[index];
    const code = text.charCodeAt(index);

    if (char === ESC) {
      const next = text[index + 1];
      if (!next) {
        break;
      }
      if (next === '[') {
        const csiEnd = getAnsiCsiEnd(text, index + 2);
        if (csiEnd !== undefined) {
          if (keepSgr && text[csiEnd - 1] === 'm') {
            stripped += text.slice(index, csiEnd);
          }
          index = csiEnd;
          continue;
        }
        index += 2;
        continue;
      }
      if (next === ']') {
        index = getAnsiStringEnd(text, index + 2);
        continue;
      }
      if (next === 'P' || next === 'X' || next === '^' || next === '_') {
        index = getAnsiStringEnd(text, index + 2);
        continue;
      }
      index += 2;
      continue;
    }

    if (code === 0x9b) {
      const csiEnd = getAnsiCsiEnd(text, index + 1);
      if (csiEnd !== undefined) {
        if (keepSgr && text[csiEnd - 1] === 'm') {
          stripped += text.slice(index, csiEnd);
        }
        index = csiEnd;
        continue;
      }
      index++;
      continue;
    }
    if (code === 0x9d) {
      index = getAnsiStringEnd(text, index + 1);
      continue;
    }
    if (code === 0x90 || code === 0x98 || code === 0x9e || code === 0x9f) {
      index = getAnsiStringEnd(text, index + 1);
      continue;
    }

    stripped += char;
    index++;
  }

  return stripped;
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

function measureStringWidth(text: string): number {
  let width = countTabs(text) * DISPLAY_TAB_WIDTH;
  for (const cluster of splitGraphemes(stripAnsiSequences(text, false))) {
    width += clusterWidth(cluster);
  }
  return width;
}

function cachedDisplayWidth(
  mode: DisplayWidthMode,
  text: string,
  measure: (value: string) => number
): number {
  if (text.length > MAX_CACHE_KEY_LENGTH) {
    return measure(text);
  }

  const key = `${mode}\u0000${text}`;
  const cached = widthCache.get(key);
  if (cached !== undefined || widthCache.has(key)) {
    cacheHits++;
    return cached ?? 0;
  }

  cacheMisses++;
  const width = measure(text);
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

  const normalized = text.normalize('NFC');
  return cachedDisplayWidth('plain', normalized, measureStringWidth);
}

export function ansiDisplayWidth(text: string): number {
  const singleCellWidth = singleCellTextWidth(text);
  if (singleCellWidth !== undefined) return singleCellWidth;

  const normalized = text.normalize('NFC');
  return cachedDisplayWidth('ansi', normalized, measureStringWidth);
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

export function sliceByDisplayWidth(
  text: string,
  targetWidth: number
): { slice: string; rest: string } {
  const safeText = stripAnsiSequences(text, true);

  if (targetWidth <= 0) return { slice: '', rest: safeText };

  if (singleCellTextWidth(safeText) !== undefined) {
    return {
      slice: safeText.slice(0, targetWidth),
      rest: safeText.slice(targetWidth),
    };
  }

  let currentWidth = 0;
  let sliceIndex = 0;
  let index = 0;

  while (index < safeText.length) {
    const ansiEnd = getAnsiSgrSequenceEnd(safeText, index);
    if (ansiEnd !== undefined) {
      sliceIndex = ansiEnd;
      index = ansiEnd;
      continue;
    }

    const char = String.fromCodePoint(safeText.codePointAt(index)!);
    const charWidth = displayWidth(char);
    if (currentWidth + charWidth > targetWidth) {
      if (currentWidth === 0) {
        sliceIndex = index + char.length;
      }
      break;
    }
    currentWidth += charWidth;
    index += char.length;
    sliceIndex = index;
  }

  return {
    slice: safeText.slice(0, sliceIndex),
    rest: safeText.slice(sliceIndex),
  };
}

/**
 * Truncate text to the target display width, keeping the head and appending
 * a trailing ellipsis when content is dropped.
 */
export function truncateEndByDisplayWidth(
  text: string,
  targetWidth: number
): string {
  if (targetWidth <= 0) return '';
  if (displayWidth(text) <= targetWidth) return text;

  const { slice } = sliceByDisplayWidth(text, targetWidth - 1);
  return `${slice}…`;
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
 * Greedy word fill, matching the renderer: a word that does not fit on the
 * current line moves to the next, and a word longer than a whole line is
 * hard-broken across rows. Estimation errs on the side of overcounting (a
 * spare row shrinks the list slightly; a missing row overflows the pane).
 */
export function getWrappedRowCount(text: string, width: number): number {
  if (width < 1 || text.length === 0) {
    return 1;
  }

  let rows = 1;
  let col = 0;
  for (const word of text.split(' ')) {
    const wordWidth = displayWidth(word);
    if (col > 0) {
      if (col + 1 + wordWidth <= width) {
        col += 1 + wordWidth;
        continue;
      }
      rows += 1;
      col = 0;
    }
    if (wordWidth > width) {
      // Hard-break the overlong word across rows; an exactly-full final row
      // leaves no room for the next word's separating space.
      rows += Math.ceil(wordWidth / width) - 1;
      const remainder = wordWidth % width;
      col = remainder === 0 ? width : remainder;
    } else {
      col = wordWidth;
    }
  }
  return rows;
}
