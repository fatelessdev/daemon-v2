import { MetaError } from '@factory/common/errors';
import {
  DOC_COMMENT_NEIGHBOR_TEXT_MAX_CHARS,
  DOC_COMMENT_ROW_CELLS_MAX,
} from '@factory/droid-sdk-core/protocol/context';

import { parseBlocksMemo } from './markdown';
import { truncateString } from './unicode';

import type { AnchorInput, MarkdownBlock } from './types';
import type {
  DocCommentAnchor,
  DocCommentBlockPoint,
  ThreadPlacement,
} from '@factory/droid-sdk-core/protocol/context';

type SourceRange = { start: number; end: number };

/** A span of the doc's rendered text and the blocks it starts and ends in. */
type TextMatch = {
  textStart: number;
  textEnd: number;
  startBlock: number;
  endBlock: number;
};

type NormalizedText = { text: string; map: number[] };

function truncateNeighbor(text: string): string {
  return truncateString(text, DOC_COMMENT_NEIGHBOR_TEXT_MAX_CHARS);
}

/**
 * The source of `block.text[from, to)`, widened over inline syntax whose
 * whole text is inside, so a quote of all of `**10% of orgs**` carries its
 * markers and a later edit replaces them with it.
 */
export function blockSourceRange(
  block: MarkdownBlock,
  from: number,
  to: number
): SourceRange {
  if (block.text.length === 0) {
    return { start: block.sourceStart, end: block.sourceEnd };
  }

  if (from >= to) {
    const at = block.charStarts[from] ?? block.charEnds[from - 1]!;

    return { start: at, end: at };
  }

  let start = block.charStarts[from]!;
  let end = block.charEnds[to - 1]!;

  for (const wrapper of block.wrappers) {
    if (from <= wrapper.textStart && wrapper.textEnd <= to) {
      start = Math.min(start, wrapper.sourceStart);
      end = Math.max(end, wrapper.sourceEnd);
    }
  }

  return { start, end };
}

const TYPOGRAPHIC = new Map([
  ['\u2018', "'"],
  ['\u2019', "'"],
  ['\u201A', "'"],
  ['\u201B', "'"],
  ['\u2032', "'"],
  ['\u201C', '"'],
  ['\u201D', '"'],
  ['\u201E', '"'],
  ['\u201F', '"'],
  ['\u2033', '"'],
  ['\u2010', '-'],
  ['\u2011', '-'],
  ['\u2012', '-'],
  ['\u2013', '-'],
  ['\u2014', '-'],
  ['\u2015', '-'],
  ['\u2212', '-'],
  ['\u2026', '...'],
]);

function plainChar(char: string, typographic: boolean): string {
  if (!typographic) return char;

  return TYPOGRAPHIC.get(char) ?? char;
}

/**
 * `text` with each whitespace run as one space and, when `typographic`, smart
 * quotes and dashes made plain. `map[i]` is the index in `text` that
 * normalized character `i` came from.
 */
function normalize(text: string, typographic: boolean): NormalizedText {
  let out = '';
  const map: number[] = [];
  // `out.endsWith` would flatten the `+=`-built string on every call, which
  // makes this loop quadratic in the doc's length.
  let endsWithSpace = false;

  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;

    if (/\s/.test(char)) {
      if (!endsWithSpace) {
        out += ' ';
        map.push(i);
        endsWithSpace = true;
      }

      continue;
    }

    const plain = plainChar(char, typographic);
    out += plain;
    endsWithSpace = false;

    for (let k = 0; k < plain.length; k++) map.push(i);
  }

  return { text: out, map };
}

/**
 * A parsed doc. The rendered text is every block's text joined by one space,
 * so the gap between blocks reads as a space and a quote that spans blocks
 * still matches. It parses on first use: a thread found at its saved
 * position on its own version needs only `body`.
 */
class IndexedDoc {
  private parsed:
    | {
        blocks: readonly MarkdownBlock[];
        blockTextStarts: number[];
        text: string;
      }
    | undefined;

  private lineStarts: number[] | undefined;

  private rowFirstCells: Map<string, number[]> | undefined;

  private readonly normalized = new Map<boolean, NormalizedText>();

  readonly body: string;

  constructor(body: string) {
    this.body = body;
  }

  get blocks(): readonly MarkdownBlock[] {
    return this.parse().blocks;
  }

  get blockTextStarts(): number[] {
    return this.parse().blockTextStarts;
  }

  get text(): string {
    return this.parse().text;
  }

  private parse() {
    if (!this.parsed) {
      const blocks = parseBlocksMemo(this.body);
      const blockTextStarts: number[] = [];
      const parts: string[] = [];
      let length = 0;

      for (const block of blocks) {
        if (parts.length > 0) length += 1;
        blockTextStarts.push(length);
        parts.push(block.text);
        length += block.text.length;
      }

      this.parsed = { blocks, blockTextStarts, text: parts.join(' ') };
    }

    return this.parsed;
  }

  normalizedText(typographic: boolean): NormalizedText {
    let cached = this.normalized.get(typographic);

    if (!cached) {
      cached = normalize(this.text, typographic);
      this.normalized.set(typographic, cached);
    }

    return cached;
  }

  /** The block holding rendered offset `offset`, or the one before a gap. */
  blockAt(offset: number): number {
    let low = 0;
    let high = this.blockTextStarts.length - 1;

    while (low < high) {
      const middle = Math.ceil((low + high) / 2);

      if (this.blockTextStarts[middle]! <= offset) low = middle;
      else high = middle - 1;
    }

    return low;
  }

  textMatch(textStart: number, textEnd: number): TextMatch {
    let startBlock = this.blockAt(textStart);

    // A match that opens on a gap starts in the next block.
    if (
      textStart >=
        this.blockTextStarts[startBlock]! +
          this.blocks[startBlock]!.text.length &&
      startBlock + 1 < this.blocks.length
    ) {
      startBlock++;
    }

    const endBlock = Math.max(
      startBlock,
      this.blockAt(Math.max(textStart, textEnd - 1))
    );

    return { textStart, textEnd, startBlock, endBlock };
  }

  /** The Markdown a rendered span comes from. */
  sourceRange(match: TextMatch): SourceRange {
    const local = (block: number, offset: number) =>
      Math.min(
        Math.max(offset - this.blockTextStarts[block]!, 0),
        this.blocks[block]!.text.length
      );

    const startLocal = local(match.startBlock, match.textStart);
    const endLocal = local(match.endBlock, match.textEnd);

    if (match.startBlock === match.endBlock) {
      return blockSourceRange(
        this.blocks[match.startBlock]!,
        startLocal,
        endLocal
      );
    }

    const first = this.blocks[match.startBlock]!;

    return {
      start: blockSourceRange(first, startLocal, first.text.length).start,
      end: blockSourceRange(this.blocks[match.endBlock]!, 0, endLocal).end,
    };
  }

  /** The 1-based line holding source offset `offset`. */
  lineOf(offset: number): number {
    if (!this.lineStarts) {
      this.lineStarts = [0];

      for (let i = 0; i < this.body.length; i++) {
        const code = this.body.charCodeAt(i);

        // CRLF ends one line at its LF; a lone CR ends a line too.
        if (code === 10 || (code === 13 && this.body.charCodeAt(i + 1) !== 10))
          this.lineStarts.push(i + 1);
      }
    }

    let low = 0;
    let high = this.lineStarts.length - 1;

    while (low < high) {
      const middle = Math.ceil((low + high) / 2);

      if (this.lineStarts[middle]! <= offset) low = middle;
      else high = middle - 1;
    }

    return low + 1;
  }

  /** For a table cell, the text of each cell in its row, as anchors save it. */
  rowCellsOf(block: number): string[] {
    const cell = this.blocks[block]?.cell;

    if (!cell) return [];

    const inRow = (index: number) => {
      const other = this.blocks[index]?.cell;

      return other?.table === cell.table && other.row === cell.row;
    };
    let first = block;

    while (inRow(first - 1)) first--;

    const cells: string[] = [];

    for (
      let index = first;
      inRow(index) && cells.length < DOC_COMMENT_ROW_CELLS_MAX;
      index++
    ) {
      cells.push(truncateNeighbor(this.blocks[index]!.text));
    }

    return cells;
  }

  /**
   * For a table cell, how many rows in the doc read the same as its row,
   * and which of them, counted from the doc's first, its row is.
   */
  rowCopiesOf(block: number): { copies: number; copy: number } {
    if (!this.rowFirstCells) {
      this.rowFirstCells = new Map();

      for (const [index, other] of this.blocks.entries()) {
        if (other.cell?.column !== 0) continue;

        const key = JSON.stringify(this.rowCellsOf(index));
        const rows = this.rowFirstCells.get(key);

        if (rows) rows.push(index);
        else this.rowFirstCells.set(key, [index]);
      }
    }

    const column = this.blocks[block]?.cell?.column ?? 0;
    const rows =
      this.rowFirstCells.get(JSON.stringify(this.rowCellsOf(block))) ?? [];

    return { copies: rows.length, copy: rows.indexOf(block - column) };
  }

  neighborText(block: number): string | null {
    const neighbor = this.blocks[block];

    return neighbor ? truncateNeighbor(neighbor.text) : null;
  }
}

function collapseWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

function indexesOf(haystack: string, needle: string): number[] {
  const found: number[] = [];

  if (needle.length === 0) return found;

  for (
    let at = haystack.indexOf(needle);
    at !== -1;
    at = haystack.indexOf(needle, at + 1)
  ) {
    found.push(at);
  }

  return found;
}

/**
 * Every copy of `quote` in the rendered text, from the first pass that finds
 * one: exact, then with whitespace collapsed, then also with smart quotes
 * and dashes made plain.
 */
function searchQuote(doc: IndexedDoc, quote: string): TextMatch[] {
  const exact = indexesOf(doc.text, quote);

  if (exact.length > 0) {
    return exact.map((at) => doc.textMatch(at, at + quote.length));
  }

  for (const typographic of [false, true]) {
    const needle = normalize(quote, typographic).text.trim();
    const haystack = doc.normalizedText(typographic);
    const found = indexesOf(haystack.text, needle);

    if (found.length > 0) {
      return found.map((at) =>
        doc.textMatch(
          haystack.map[at]!,
          haystack.map[at + needle.length - 1]! + 1
        )
      );
    }
  }

  return [];
}

function neighborScore(
  doc: IndexedDoc,
  block: number,
  point: DocCommentBlockPoint
): number {
  const previous = point.previousBlockText;
  const next = point.nextBlockText;

  return (
    Number(doc.neighborText(block - 1) === previous) +
    Number(doc.neighborText(block + 1) === next)
  );
}

/**
 * The match whose neighbor blocks look most like the anchor's, then the
 * earliest. A match with no neighbor that agrees is no answer: once the doc
 * has changed, equal text elsewhere is more likely another copy than the
 * same text moved. With `refuseTies`, a tie for best is no answer either:
 * blocks with no text of their own (images) are told apart by nothing else.
 */
function pickByNeighbors(
  doc: IndexedDoc,
  matches: TextMatch[],
  anchor: DocCommentAnchor,
  refuseTies: boolean
): TextMatch | undefined {
  let best: TextMatch | undefined;
  let bestScore = -1;
  let tied = false;

  for (const match of matches) {
    const score =
      neighborScore(doc, match.startBlock, anchor.start) +
      neighborScore(doc, match.endBlock, anchor.end);

    if (score > bestScore) {
      best = match;
      bestScore = score;
      tied = false;
    } else if (score === bestScore) {
      tied = true;
    }
  }

  if (bestScore < 1 || (refuseTies && tied)) return undefined;

  return best;
}

/**
 * Whether `block` sits where `point` was saved. A table cell's neighbors
 * are the cells beside it, which another row or table can repeat, so a
 * point saved in a cell is found only in its column of a row whose cells
 * all read as they did. That row must be the only one reading so; a row
 * that already had copies when the point was saved is told apart only by
 * its place, so it must be the same copy, at the same table and row.
 * Anything else makes the thread outdated rather than land it on another
 * row.
 */
function isAtPoint(
  doc: IndexedDoc,
  block: number,
  point: DocCommentBlockPoint
): boolean {
  const saved = point.cell;

  if (!saved) return true;

  const cell = doc.blocks[block]!.cell;

  if (cell?.column !== saved.column) return false;

  const cells = doc.rowCellsOf(block);

  if (
    cells.length !== saved.rowCells.length ||
    cells.some((text, index) => text !== saved.rowCells[index])
  ) {
    return false;
  }

  const { copies, copy } = doc.rowCopiesOf(block);

  return saved.rowCopy === undefined
    ? copies === 1
    : cell.table === saved.table &&
        cell.row === saved.row &&
        copy === saved.rowCopy;
}

/** Blocks equal to the point's block; for images, ones with the same Markdown. */
function blocksLike(
  doc: IndexedDoc,
  point: DocCommentBlockPoint,
  sourceText: string
): number[] {
  const same: number[] = [];
  doc.blocks.forEach((block, index) => {
    if (
      block.type === point.blockType &&
      block.text === point.blockText &&
      isAtPoint(doc, index, point)
    ) {
      same.push(index);
    }
  });

  if (point.blockText !== '') return same;

  const sameSource = same.filter((index) => {
    const block = doc.blocks[index]!;

    return doc.body.slice(block.sourceStart, block.sourceEnd) === sourceText;
  });

  return sameSource.length > 0 ? sameSource : same;
}

function wholeBlock(doc: IndexedDoc, block: number): TextMatch {
  const start = doc.blockTextStarts[block]!;

  return {
    textStart: start,
    textEnd: start + doc.blocks[block]!.text.length,
    startBlock: block,
    endBlock: block,
  };
}

function findBlockThread(
  doc: IndexedDoc,
  anchor: DocCommentAnchor
): TextMatch | undefined {
  const point = anchor.start;
  const same = blocksLike(doc, point, anchor.sourceText);

  if (same.length > 0) {
    return pickByNeighbors(
      doc,
      same.map((block) => wholeBlock(doc, block)),
      anchor,
      point.blockText === ''
    );
  }

  const collapsed = collapseWhitespace(point.blockText);

  if (collapsed === '') return undefined;

  const similar = doc.blocks.flatMap((block, index) =>
    collapseWhitespace(block.text) === collapsed && isAtPoint(doc, index, point)
      ? [wholeBlock(doc, index)]
      : []
  );

  return pickByNeighbors(doc, similar, anchor, false);
}

function findTextThread(
  doc: IndexedDoc,
  anchor: DocCommentAnchor
): TextMatch | undefined {
  const quote = collapseWhitespace(anchor.selectedText);
  const starts = blocksLike(doc, anchor.start, anchor.sourceText);
  const ends = blocksLike(doc, anchor.end, anchor.sourceText);
  const rebuilt: TextMatch[] = [];

  for (const startBlock of starts) {
    const textStart =
      doc.blockTextStarts[startBlock]! +
      Math.min(anchor.start.offset, doc.blocks[startBlock]!.text.length);

    const endBlock = ends.find((end) => end >= startBlock);

    if (endBlock === undefined) continue;

    const textEnd =
      doc.blockTextStarts[endBlock]! +
      Math.min(anchor.end.offset, doc.blocks[endBlock]!.text.length);

    if (
      textEnd >= textStart &&
      collapseWhitespace(doc.text.slice(textStart, textEnd)) === quote
    ) {
      rebuilt.push({ textStart, textEnd, startBlock, endBlock });
    }
  }

  if (rebuilt.length > 0) {
    return pickByNeighbors(doc, rebuilt, anchor, anchor.start.blockText === '');
  }

  if (quote === '') return undefined;

  return pickByNeighbors(
    doc,
    searchQuote(doc, anchor.selectedText).filter(
      (match) =>
        isAtPoint(doc, match.startBlock, anchor.start) &&
        isAtPoint(doc, match.endBlock, anchor.end)
    ),
    anchor,
    false
  );
}

function findInDoc(
  doc: IndexedDoc,
  docVersion: string,
  anchor: DocCommentAnchor
): ThreadPlacement {
  const found = ({ start, end }: SourceRange): ThreadPlacement => ({
    state: 'found',
    docVersion,
    line: doc.lineOf(start),
    sourceStart: start,
    sourceEnd: end,
    text: doc.body.slice(start, end),
  });

  const savedStart = anchor.start.sourceOffset;
  const savedEnd = anchor.end.sourceOffset;

  // Only the same version proves the saved offsets still mean the same
  // block: after an edit, equal text there may be a different copy.
  if (
    anchor.docVersion === docVersion &&
    anchor.sourceText !== '' &&
    doc.body.slice(savedStart, savedEnd) === anchor.sourceText
  ) {
    return found({ start: savedStart, end: savedEnd });
  }

  if (doc.blocks.length === 0) return { state: 'outdated', docVersion };

  if (anchor.scope === 'block') {
    const match = findBlockThread(doc, anchor);

    if (!match) return { state: 'outdated', docVersion };
    const block = doc.blocks[match.startBlock]!;

    return found({ start: block.sourceStart, end: block.sourceEnd });
  }

  // A lost range stays lost: it never widens to the block it was in.
  const match = findTextThread(doc, anchor);

  return match
    ? found(doc.sourceRange(match))
    : { state: 'outdated', docVersion };
}

function anchorInDoc(
  doc: IndexedDoc,
  docVersion: string,
  input: AnchorInput
): DocCommentAnchor {
  const { blocks } = doc;

  const startBlock = blocks.findIndex(
    (block) => block.sourceEnd > input.sourceStart
  );

  if (startBlock === -1) {
    throw new MetaError('The anchor range is past the last block of the doc.');
  }

  let endBlock = startBlock;

  for (let index = startBlock + 1; index < blocks.length; index++) {
    if (blocks[index]!.sourceStart < input.sourceEnd) endBlock = index;
  }

  const first = blocks[startBlock]!;
  const last = blocks[endBlock]!;

  const startOffset = first.charEnds.findIndex(
    (end) => end > input.sourceStart
  );

  const endOffset = last.charStarts.findIndex(
    (start) => start >= input.sourceEnd
  );

  const point = (
    block: number,
    offset: number,
    sourceOffset: number
  ): DocCommentBlockPoint => {
    const { cell, text, type } = blocks[block]!;
    const rowCells = doc.rowCellsOf(block);
    const { copies, copy } = doc.rowCopiesOf(block);

    return {
      blockType: type,
      blockText: text,
      previousBlockText: doc.neighborText(block - 1),
      nextBlockText: doc.neighborText(block + 1),
      offset,
      sourceOffset,
      ...(cell && {
        cell: {
          table: cell.table,
          row: cell.row,
          column: cell.column,
          rowCells,
          ...(copies > 1 && { rowCopy: copy }),
        },
      }),
    };
  };

  // -1: the range runs past the block's last character.
  const startTextOffset = startOffset === -1 ? first.text.length : startOffset;
  const endTextOffset = endOffset === -1 ? last.text.length : endOffset;

  const anchor: DocCommentAnchor = {
    v: 1,
    scope: input.scope,
    selectedText: input.selectedText,
    sourceText: doc.body.slice(input.sourceStart, input.sourceEnd),
    docVersion,
    start: point(startBlock, startTextOffset, input.sourceStart),
    end: point(endBlock, endTextOffset, input.sourceEnd),
  };

  if (input.image) anchor.image = input.image;

  return anchor;
}

/** The anchor for `body[input.sourceStart, input.sourceEnd)`, as clients send it. */
export function buildAnchor(
  body: string,
  docVersion: string,
  input: AnchorInput
): DocCommentAnchor {
  return anchorInDoc(new IndexedDoc(body), docVersion, input);
}

/**
 * Where `anchor` sits in `body`: each step runs only when the ones before it
 * fail. On the anchor's own version, its saved Markdown position is used.
 * Otherwise a text thread is found by its blocks and offsets, then by
 * searching for its quote (exact, whitespace collapsed, then smart quotes and
 * dashes made plain). A block thread is found by its block text, then by
 * that text with whitespace collapsed. A match needs a neighbor block that
 * agrees, and copies are told apart by their neighbors. Anything else is
 * outdated.
 */
export function findThread(
  body: string,
  docVersion: string,
  anchor: DocCommentAnchor
): ThreadPlacement {
  return findInDoc(new IndexedDoc(body), docVersion, anchor);
}

/**
 * `findThread` for each thread, parsing `body` at most once, and only when
 * a thread isn't at its saved position. A thread whose anchor this reader
 * cannot read is outdated.
 */
export function placeThreads(
  body: string,
  docVersion: string,
  threads: { id: string; anchor: DocCommentAnchor | null }[]
): Map<string, ThreadPlacement> {
  const doc = new IndexedDoc(body);
  const placements = new Map<string, ThreadPlacement>();

  for (const { id, anchor } of threads) {
    if (anchor) placements.set(id, findInDoc(doc, docVersion, anchor));
    else placements.set(id, { state: 'outdated', docVersion });
  }

  return placements;
}
