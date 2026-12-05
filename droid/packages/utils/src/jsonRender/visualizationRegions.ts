import { VISUALIZATION_TAG_CLOSE, VISUALIZATION_TAG_OPEN } from './constants';

import type { DocVisualization, SourceRange } from './types';

interface VisualizationRegion extends SourceRange {
  /** Undefined while the closing tag has not arrived. */
  html: string | undefined;
  /** The inner HTML received so far. */
  partialHtml: string;
}

/**
 * A real visualization body is an HTML fragment, so after trimming it is
 * empty (still streaming) or starts with `<`. Prose that mentions the tag,
 * such as a backtick-quoted reference, never does.
 */
function looksLikeVisualizationBody(inner: string): boolean {
  const trimmed = inner.trimStart();
  return trimmed.length === 0 || trimmed.startsWith('<');
}

const CODE_FENCE_PATTERN = /^ {0,3}(`{3,}|~{3,})(.*)$/;

interface CodeFence {
  char: string;
  length: number;
  info: string;
}

function readCodeFence(line: string): CodeFence | undefined {
  const match = CODE_FENCE_PATTERN.exec(line);
  const run = match?.[1];
  const info = match?.[2] ?? '';
  if (run === undefined) return undefined;
  // A backtick fence's info string cannot itself contain backticks.
  if (run.startsWith('`') && info.includes('`')) return undefined;
  return { char: run.charAt(0), length: run.length, info };
}

/**
 * The code spans of one paragraph, `text`, at `offset`: a backtick run up to
 * the next run of the same length, as CommonMark reads them. A backslash
 * before a run escapes its first backtick; a run nothing closes is literal.
 */
function findCodeSpans(text: string, offset: number): SourceRange[] {
  const runs = Array.from(text.matchAll(/`+/g), (match) => ({
    start: match.index,
    length: match[0].length,
  }));
  const spans: SourceRange[] = [];
  for (let index = 0; index < runs.length; index++) {
    const opener = runs[index]!;
    let backslashes = 0;
    while (text[opener.start - backslashes - 1] === '\\') backslashes++;
    const escaped = backslashes % 2;
    const length = opener.length - escaped;
    let close = index + 1;
    while (close < runs.length && runs[close]!.length !== length) close++;
    const closer = runs[close];
    if (length === 0 || closer === undefined) continue;
    spans.push({
      start: offset + opener.start + escaped,
      end: offset + closer.start + closer.length,
    });
    index = close;
  }
  return spans;
}

/**
 * The Markdown code of `content` from `from`, read as a line start, in
 * order: fenced code blocks, an unclosed one running to the end as in
 * CommonMark, and the code spans of the paragraphs between them, which a
 * blank line or a fence ends.
 */
function findCodeRanges(content: string, from: number): SourceRange[] {
  const ranges: SourceRange[] = [];
  let paragraphStart: number | undefined;
  let fence: { open: CodeFence; start: number } | undefined;
  const endParagraph = (end: number) => {
    if (paragraphStart === undefined) return;
    ranges.push(
      ...findCodeSpans(content.slice(paragraphStart, end), paragraphStart)
    );
    paragraphStart = undefined;
  };

  let lineStart = from;
  for (;;) {
    const newline = content.indexOf('\n', lineStart);
    const lineEnd = newline === -1 ? content.length : newline;
    const line = content.slice(lineStart, lineEnd);
    const lineFence = readCodeFence(line);
    if (fence !== undefined) {
      if (
        lineFence !== undefined &&
        lineFence.char === fence.open.char &&
        lineFence.length >= fence.open.length &&
        lineFence.info.trim() === ''
      ) {
        ranges.push({ start: fence.start, end: lineEnd });
        fence = undefined;
      }
    } else if (lineFence !== undefined) {
      endParagraph(lineStart);
      fence = { open: lineFence, start: lineStart };
    } else if (line.trim() === '') {
      endParagraph(lineStart);
    } else {
      paragraphStart ??= lineStart;
    }
    if (newline === -1) break;
    lineStart = newline + 1;
  }
  if (fence !== undefined) {
    ranges.push({ start: fence.start, end: content.length });
  }
  endParagraph(content.length);
  return ranges;
}

/**
 * The regions `readRegion` reads at each of `openTags` in `content`, in
 * document order. A tag inside a region belongs to that region, and a tag in
 * a Markdown code fence or code span is example code, part of the text. Text
 * outside every region is Markdown, each run read on its own, so code is
 * read from the end of the region before it.
 */
export function findRegionsOutsideCode<T extends SourceRange>(
  content: string,
  openTags: readonly string[],
  readRegion: (start: number) => T | undefined
): T[] {
  const regions: T[] = [];
  let code: SourceRange[] | undefined;
  let searchFrom = 0;

  for (;;) {
    let openIdx = -1;
    for (const tag of openTags) {
      const tagIdx = content.indexOf(tag, searchFrom);
      if (tagIdx !== -1 && (openIdx === -1 || tagIdx < openIdx)) {
        openIdx = tagIdx;
      }
    }
    if (openIdx === -1) break;

    code ??= findCodeRanges(content, regions.at(-1)?.end ?? 0);
    const example = code.find(
      ({ start, end }) => start <= openIdx && openIdx < end
    );
    if (example !== undefined) {
      searchFrom = example.end;
      continue;
    }

    const region = readRegion(openIdx);
    if (region === undefined) {
      searchFrom = openIdx + 1;
      continue;
    }
    regions.push(region);
    searchFrom = region.end;
    code = undefined;
  }

  return regions;
}

/**
 * The <droid-visualization> region whose tag opens at `start`, or undefined
 * when the tag is prose that mentions it. One with no closing tag yet claims
 * the rest of the content, so partial HTML never shows as text.
 */
export function readVisualizationRegion(
  content: string,
  start: number
): VisualizationRegion | undefined {
  const innerStart = start + VISUALIZATION_TAG_OPEN.length;
  const closeIdx = content.indexOf(VISUALIZATION_TAG_CLOSE, innerStart);
  const partialHtml =
    closeIdx === -1
      ? content.slice(innerStart)
      : content.slice(innerStart, closeIdx);
  if (!looksLikeVisualizationBody(partialHtml)) return undefined;
  return closeIdx === -1
    ? { start, end: content.length, html: undefined, partialHtml }
    : {
        start,
        end: closeIdx + VISUALIZATION_TAG_CLOSE.length,
        html: partialHtml.trim(),
        partialHtml,
      };
}

function findVisualizationRegions(content: string): VisualizationRegion[] {
  return findRegionsOutsideCode(content, [VISUALIZATION_TAG_OPEN], (start) =>
    readVisualizationRegion(content, start)
  );
}
/** A top-level Markdown node, as both mdast parsers give it. */
interface PositionedNode {
  type: string;
  position?: {
    start: { offset?: number };
    end: { offset?: number };
  };
}

/**
 * Where `node` starts, when it is an HTML block or paragraph whose Markdown
 * begins with the tag at `tagStart`.
 */
function startOfOpeningNode(
  node: PositionedNode | undefined,
  tagStart: number,
  source: string
): number | undefined {
  const start = node?.position?.start.offset;

  if (start === undefined || start > tagStart) return undefined;

  if (node?.type !== 'html' && node?.type !== 'paragraph') return undefined;

  return source.slice(start, tagStart).trim() === '' ? start : undefined;
}

/** Where `node` ends, when nothing but whitespace follows `tagEnd` in it. */
function endOfClosingNode(
  node: PositionedNode | undefined,
  tagEnd: number,
  source: string
): number | undefined {
  const end = node?.position?.end.offset;

  if (end === undefined) return undefined;

  return source.slice(tagEnd, end).trim() === '' ? end : undefined;
}

/**
 * The visualizations a doc draws, given its top-level nodes and their
 * source. A fragment's HTML can hold blank lines, which split it into
 * several Markdown blocks, so a fragment is found in the source and claims
 * every node it covers. It must fill whole nodes, starting an HTML block or
 * paragraph: a tag inside a sentence, a list or a quote stays literal, and
 * so does one never closed, since a doc doesn't stream.
 */
export function findDocVisualizations(
  nodes: readonly PositionedNode[],
  source: string
): DocVisualization[] {
  const found: DocVisualization[] = [];
  let first = 0;

  for (const region of findVisualizationRegions(source)) {
    if (region.html === undefined) continue;

    while ((nodes[first]?.position?.end.offset ?? Infinity) <= region.start) {
      first++;
    }

    const sourceStart = startOfOpeningNode(nodes[first], region.start, source);

    if (sourceStart === undefined) continue;
    let last = first;

    while ((nodes[last]?.position?.end.offset ?? Infinity) < region.end) {
      last++;
    }

    const sourceEnd = endOfClosingNode(nodes[last], region.end, source);

    if (sourceEnd === undefined) continue;

    found.push({
      first,
      last,
      sourceStart,
      sourceEnd,
      html: region.html,
      htmlStart:
        region.start +
        VISUALIZATION_TAG_OPEN.length +
        region.partialHtml.length -
        region.partialHtml.trimStart().length,
    });
    first = last + 1;
  }

  return found;
}

/**
 * The fragment of a doc block that is one whole visualization, given the
 * block's Markdown (an anchor's `sourceText`); `undefined` for any other.
 */
export function readDocVisualizationHtml(
  blockSource: string
): string | undefined {
  const trimmed = blockSource.trim();

  if (!trimmed.startsWith(VISUALIZATION_TAG_OPEN)) return undefined;
  const [region, ...rest] = findVisualizationRegions(trimmed);

  return region?.start === 0 &&
    region.end === trimmed.length &&
    rest.length === 0
    ? region.html
    : undefined;
}
