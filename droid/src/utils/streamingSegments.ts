/**
 * Cut points for a still-streaming text or thinking block. Everything before
 * a cut is final (streamed text is append-only), so the prefix up to the last
 * cut can be committed to Ink's `<Static>` while only the remainder keeps
 * repainting in the live tail.
 *
 * Cuts are chosen so each committed prefix renders identically on its own: a
 * cut sits at the start of a top-level CommonMark block that follows a blank
 * line, so loose lists, fenced code, display math, and multi-line HTML stay
 * whole. Constructs whose meaning can still change with later text (link
 * definitions and references, an unclosed display formula, an unclosed
 * `<json-render>` tag) hold every cut after them until the row completes.
 * Thinking renders through the same markdown pipeline, so it uses the same
 * rule.
 */

import { MessageRole } from '@/hooks/enums';
import { parseMarkdown, walkMarkdown } from '@/utils/markdown/parser';

const JSON_RENDER_OPEN = '<json-render';
const JSON_RENDER_CLOSE = '</json-render>';

function countOccurrences(value: string, needle: string): number {
  let count = 0;
  let index = value.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = value.indexOf(needle, index + needle.length);
  }
  return count;
}

/** 1-based line on which an unclosed `<json-render` tag opens, if any. */
function unclosedJsonRenderLine(lines: readonly string[]): number | undefined {
  let depth = 0;
  let openedAt: number | undefined;
  lines.forEach((line, index) => {
    const wasClosed = depth <= 0;
    depth += countOccurrences(line, JSON_RENDER_OPEN);
    depth -= countOccurrences(line, JSON_RENDER_CLOSE);
    if (depth <= 0) openedAt = undefined;
    else if (wasClosed) openedAt = index + 1;
  });
  return depth > 0 ? openedAt : undefined;
}

/**
 * Returns `previousCuts` extended with every new safe cut offset past the last
 * one. Offsets index into `text` and point just after the newline(s) that end
 * a committed segment, so `text.slice(cuts[n - 1], cuts[n])` is segment `n`.
 * Existing cuts are never moved or removed.
 */
export function advanceStreamingCuts(
  text: string,
  previousCuts: readonly number[]
): number[] {
  const lastCut =
    previousCuts.length > 0 ? previousCuts[previousCuts.length - 1]! : 0;
  if (lastCut >= text.length) {
    return [...previousCuts];
  }

  // Every committed cut starts a fresh top-level block after a blank line, so
  // the uncommitted tail parses the same on its own as inside the full text.
  const tail = text.slice(lastCut);
  const lines = tail.split('\n');
  const lineStarts: number[] = [];
  let offset = lastCut;
  for (const line of lines) {
    lineStarts.push(offset);
    offset += line.length + 1;
  }

  const { root, unfinishedDisplayLine } = parseMarkdown(tail);
  let holdFromLine = Math.min(
    unclosedJsonRenderLine(lines) ?? Number.POSITIVE_INFINITY,
    unfinishedDisplayLine ?? Number.POSITIVE_INFINITY
  );
  const lastBlock = root.children.at(-1);
  const precedingBlock = root.children.at(-2);
  if (
    precedingBlock?.type === 'list' &&
    precedingBlock.ordered &&
    lastBlock?.position?.start.line === lines.length &&
    /^\d{1,9}(?:[.)][ \t]*)?$/.test(lines[lines.length - 1]!)
  ) {
    // The next chunk can complete this line into another item of the list.
    // A cut written at its start cannot be retracted from Ink's Static.
    holdFromLine = Math.min(holdFromLine, lines.length - 1);
  }
  walkMarkdown(root, (node) => {
    const line = node.position?.start.line;
    if (line === undefined || line >= holdFromLine) return;
    // A literal `[` may open a reference label that a later `[label]: url`
    // definition rewires into a link; the label can span nodes and lines
    // (`[**docs**]`), so any text holding an opening bracket holds the cut.
    const holds =
      node.type === 'definition' ||
      node.type === 'footnoteDefinition' ||
      node.type === 'linkReference' ||
      node.type === 'imageReference' ||
      node.type === 'footnoteReference' ||
      (node.type === 'text' && node.value.includes('['));
    if (holds) holdFromLine = line;
  });

  const cuts = [...previousCuts];
  root.children.forEach((block, index) => {
    const previous = root.children[index - 1];
    const startLine = block.position?.start.line;
    const previousEndLine = previous?.position?.end.line;
    if (
      startLine === undefined ||
      previousEndLine === undefined ||
      startLine <= previousEndLine + 1 ||
      startLine > holdFromLine
    ) {
      return;
    }
    const cutOffset = lineStarts[startLine - 1]!;
    if (cutOffset > lastCut) cuts.push(cutOffset);
  });
  return cuts;
}

/** Every cut sits at a line start, so each must follow a newline in `text`. */
function cutsFitText(cuts: readonly number[], text: string): boolean {
  return cuts.every((cut) => cut <= text.length && text[cut - 1] === '\n');
}

interface StreamingCutSource {
  id: string;
  content: string;
  isStreaming?: boolean;
  role?: MessageRole;
}

/**
 * Advances the per-row cut map for one transcript derivation. Rows that are
 * streaming gain new cuts; rows that already have cuts keep them after they
 * complete (a segment already printed to Static must keep its shape); rows
 * that left the transcript are dropped. Returns `previous` when nothing
 * changed so memoized consumers can skip work.
 */
export function advanceStreamingCutMap(
  previous: ReadonlyMap<string, readonly number[]>,
  items: readonly StreamingCutSource[]
): ReadonlyMap<string, readonly number[]> {
  const next = new Map<string, readonly number[]>();
  let changed = false;
  for (const item of items) {
    const stored = previous.get(item.id);
    // Cuts were computed against an earlier prefix of this row's text. If the
    // text is no longer an extension of it (a retracted message whose id was
    // reused, or any other rewrite) the offsets are meaningless; start over.
    const existing =
      stored && !cutsFitText(stored, item.content) ? undefined : stored;
    if (existing !== stored) {
      changed = true;
    }
    if (item.isStreaming === true && item.role === MessageRole.Assistant) {
      const cuts = advanceStreamingCuts(item.content, existing ?? []);
      if (cuts.length > 0) {
        next.set(item.id, cuts);
        if (!existing || existing.length !== cuts.length) {
          changed = true;
        }
      }
    } else if (existing) {
      next.set(item.id, existing);
    }
  }
  if (next.size !== previous.size) {
    changed = true;
  }
  return changed ? next : previous;
}

/** Splits `text` by `cuts` into committed segments plus the live remainder. */
export function splitStreamingText(
  text: string,
  cuts: readonly number[]
): { segments: string[]; remainder: string } {
  const segments: string[] = [];
  let start = 0;
  for (const cut of cuts) {
    if (cut <= start || cut > text.length) {
      continue;
    }
    segments.push(text.slice(start, cut));
    start = cut;
  }
  return { segments, remainder: text.slice(start) };
}
