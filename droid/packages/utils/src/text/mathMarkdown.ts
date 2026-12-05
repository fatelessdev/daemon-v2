/**
 * Product policy layered over library-owned math syntax: which dollar signs
 * are currency, and which formulas are complete enough to render while the
 * source is still streaming. Both the terminal and browser renderers apply it
 * before handing Markdown to their parsers.
 */

import { visit } from 'unist-util-visit';

import { MATH_FENCE_LANGUAGES } from './constants';
import { parseMarkdown } from './markdown';

import type { MathMarkdownState } from './types';

const LATEX_FENCE_LANGUAGES = new Set(MATH_FENCE_LANGUAGES);
const CURRENCY_PLACEHOLDER_RANGE_START = 0xe000;
const CURRENCY_PLACEHOLDER_RANGE_END = 0xf8ff;
const EMPTY_MATH_OFFSETS = new Set<number>();
const MATH_CANDIDATE_PATTERN = new RegExp(
  String.raw`\$|\\\(|\\\[|(?:\`{3}|~{3})[^\n]*(?:${MATH_FENCE_LANGUAGES.join('|')})\b`,
  'i'
);
const OPENING_FENCE = /^(`{3,}|~{3,})/;

/** Returns whether a Markdown fence language should render as LaTeX. */
export function isLatexFenceLanguage(language: string): boolean {
  return LATEX_FENCE_LANGUAGES.has(language.toLowerCase());
}

const ENCLOSING_MATH_DELIMITERS: ReadonlyArray<[string, string]> = [
  ['$$', '$$'],
  [String.raw`\[`, String.raw`\]`],
  [String.raw`\(`, String.raw`\)`],
  ['$', '$'],
];

/**
 * Strips one pair of math delimiters wrapping a fenced formula. Authors often
 * write `$$…$$` inside a `latex` fence, which KaTeX itself rejects.
 */
export function unwrapMathDelimiters(formula: string): string {
  const trimmed = formula.trim();
  for (const [open, close] of ENCLOSING_MATH_DELIMITERS) {
    if (
      trimmed.length > open.length + close.length &&
      trimmed.startsWith(open) &&
      trimmed.endsWith(close)
    ) {
      return trimmed.slice(open.length, -close.length).trim();
    }
  }
  return trimmed;
}

function isEscaped(content: string, index: number): boolean {
  let backslashCount = 0;
  for (let cursor = index - 1; cursor >= 0; cursor--) {
    if (content[cursor] !== '\\') break;
    backslashCount++;
  }
  return backslashCount % 2 === 1;
}

function maskRange(characters: string[], start: number, end: number): void {
  for (let index = start; index < end; index++) {
    if (characters[index] !== '\n') characters[index] = ' ';
  }
}

function countRun(content: string, start: number, character: string): number {
  let length = 0;
  while (content[start + length] === character) length++;
  return length;
}

/** The parsed code value excludes a closing fence, but retains an open one. */
function isClosedFence(source: string, value: string): boolean {
  const opening = OPENING_FENCE.exec(source);
  if (opening?.[1] === undefined) return false;
  const marker = opening[1];
  const lines = source.split('\n');
  if (lines.length < 2) return false;
  const lastLine = lines.at(-1);
  if (lastLine === undefined) return false;
  // A fence inside a blockquote closes behind the quote's markers.
  const closing = /^(?:[ \t]*>)*[ \t]*(`{3,}|~{3,})[ \t]*$/.exec(lastLine);
  return (
    closing?.[1] !== undefined &&
    closing[1][0] === marker[0] &&
    closing[1].length >= marker.length &&
    lines.length - (value ? value.split('\n').length : 0) >= 2
  );
}

/** The source of a fenced code block whose closing fence has not arrived. */
export function isUnclosedFence(source: string, value: string): boolean {
  return OPENING_FENCE.test(source) && !isClosedFence(source, value);
}

interface MaskedMarkdown {
  completedFenceOffsets: Set<number>;
  content: string;
}

/** Blanks code spans and blocks so their literal delimiters are never math. */
function maskMarkdownCode(content: string): MaskedMarkdown {
  const characters = content.split('');
  const completedFenceOffsets = new Set<number>();

  visit(parseMarkdown(content), ['code', 'inlineCode'], (node) => {
    if (node.type !== 'code' && node.type !== 'inlineCode') return;
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;
    if (start === undefined || end === undefined) return;
    maskRange(characters, start, end);
    if (
      node.type === 'code' &&
      node.lang &&
      isLatexFenceLanguage(node.lang) &&
      isClosedFence(content.slice(start, end), node.value)
    ) {
      completedFenceOffsets.add(end);
    }
  });

  return { completedFenceOffsets, content: characters.join('') };
}

function findClosingDelimiter(
  content: string,
  delimiter: string,
  start: number
): number | undefined {
  let index = content.indexOf(delimiter, start);
  while (index !== -1) {
    if (!isEscaped(content, index)) return index;
    index = content.indexOf(delimiter, index + delimiter.length);
  }
  return undefined;
}

function findClosingSingleDollar(
  content: string,
  start: number
): number | undefined {
  let index = content.indexOf('$', start);
  while (index !== -1) {
    const isSingleDollar =
      content[index - 1] !== '$' && content[index + 1] !== '$';
    const hasValidBoundary =
      !/\s/.test(content[index - 1] ?? '') &&
      !/\d/.test(content[index + 1] ?? '');
    if (isSingleDollar && !isEscaped(content, index)) {
      if (!hasValidBoundary) return undefined;
      // A numeric price followed by a prose sentence cannot be a formula
      // closed by the dollar before a later, quoted formula.
      return /^\d+\.\s+\p{L}/u.test(content.slice(start, index))
        ? undefined
        : index;
    }
    index = content.indexOf('$', index + 1);
  }
  return undefined;
}

interface MathRange {
  end: number;
  start: number;
}

interface MathMarkdownScan {
  /** End offsets of formulas and math fences that are safe to render. */
  completedOffsets: ReadonlySet<number>;
  /** Source ranges of completed delimited formulas, in document order. */
  ranges: MathRange[];
  /** Start offset of the first display opener that never closes, if any. */
  unfinishedDisplayOffset?: number;
}

/**
 * Finds completed math expressions and their source ranges in one pass.
 *
 * The ranges let callers mask currency without changing formula offsets.
 */
function scanMathMarkdown(markdownSource: string): MathMarkdownScan {
  if (!MATH_CANDIDATE_PATTERN.test(markdownSource)) {
    return { completedOffsets: EMPTY_MATH_OFFSETS, ranges: [] };
  }

  const ranges: MathRange[] = [];
  const { completedFenceOffsets, content } = maskMarkdownCode(markdownSource);
  let unfinishedDisplayOffset: number | undefined;
  const noteUnfinishedDisplay = (offset: number) => {
    unfinishedDisplayOffset ??= offset;
  };

  for (let index = 0; index < content.length; index++) {
    if (content[index] === '\\') {
      const runLength = countRun(content, index, '\\');
      const openingCharacter = content[index + runLength];
      const closingDelimiter =
        runLength % 2 === 1 && openingCharacter === '('
          ? String.raw`\)`
          : runLength % 2 === 1 && openingCharacter === '['
            ? String.raw`\]`
            : undefined;
      if (!closingDelimiter) {
        index += runLength - 1;
        continue;
      }

      const closingIndex = findClosingDelimiter(
        content,
        closingDelimiter,
        index + runLength + 1
      );
      if (closingIndex === undefined) {
        if (openingCharacter === '[') noteUnfinishedDisplay(index);
        index += runLength - 1;
        continue;
      }
      const end = closingIndex + closingDelimiter.length;
      completedFenceOffsets.add(end);
      ranges.push({ end, start: index });
      index = end - 1;
      continue;
    }

    if (content[index] !== '$' || isEscaped(content, index)) continue;

    const isDisplay = content[index + 1] === '$';
    if (!isDisplay && /\s/.test(content[index + 1] ?? '')) continue;
    const closingIndex = isDisplay
      ? findClosingDelimiter(content, '$$', index + 2)
      : findClosingSingleDollar(content, index + 1);
    if (closingIndex === undefined) {
      if (isDisplay) noteUnfinishedDisplay(index);
      continue;
    }
    const end = closingIndex + (isDisplay ? 2 : 1);
    completedFenceOffsets.add(end);
    ranges.push({ end, start: index });
    index = end - 1;
  }

  return {
    completedOffsets: completedFenceOffsets,
    ranges,
    unfinishedDisplayOffset,
  };
}

function getUnusedDollarPlaceholder(content: string): string {
  const usedCharacters = new Set(content);
  for (
    let codePoint = CURRENCY_PLACEHOLDER_RANGE_START;
    codePoint <= CURRENCY_PLACEHOLDER_RANGE_END;
    codePoint++
  ) {
    const candidate = String.fromCodePoint(codePoint);
    if (
      !usedCharacters.has(candidate) &&
      !content.includes(encodeURIComponent(candidate))
    ) {
      return candidate;
    }
  }
  return '\u{10fffd}';
}

/**
 * Replaces dollars outside completed formulas with a placeholder character
 * before parsing. Completion is judged against `completionSource`, the text
 * actually received so far, so delimiters synthesized by a renderer never
 * count as closing a formula.
 */
export function prepareMathMarkdown(
  markdownSource: string,
  completionSource = markdownSource
): MathMarkdownState {
  const { completedOffsets, ranges, unfinishedDisplayOffset } =
    scanMathMarkdown(completionSource);
  const dollarOffsets: number[] = [];
  let rangeCursor = 0;

  let dollarOffset = markdownSource.indexOf('$');
  while (dollarOffset !== -1) {
    while (rangeCursor < ranges.length) {
      const range = ranges[rangeCursor];
      if (range === undefined || dollarOffset < range.end) break;
      rangeCursor++;
    }
    const currentRange = ranges[rangeCursor];
    const isInCompletedMath =
      currentRange !== undefined &&
      dollarOffset >= currentRange.start &&
      dollarOffset < currentRange.end;
    if (!isInCompletedMath && !isEscaped(markdownSource, dollarOffset)) {
      dollarOffsets.push(dollarOffset);
    }
    dollarOffset = markdownSource.indexOf('$', dollarOffset + 1);
  }

  if (dollarOffsets.length === 0) {
    return { completedOffsets, markdownSource, unfinishedDisplayOffset };
  }

  const dollarPlaceholder = getUnusedDollarPlaceholder(markdownSource);
  const characters = markdownSource.split('');
  for (const offset of dollarOffsets) {
    characters[offset] = dollarPlaceholder;
  }

  return {
    completedOffsets,
    dollarPlaceholder,
    markdownSource: characters.join(''),
    unfinishedDisplayOffset,
  };
}
