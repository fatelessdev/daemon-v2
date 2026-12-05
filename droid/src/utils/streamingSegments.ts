/**
 * Cut points for a still-streaming text or thinking block. Everything before
 * a cut is final (streamed text is append-only), so the prefix up to the last
 * cut can be committed to Ink's `<Static>` while only the remainder keeps
 * repainting in the live tail.
 *
 * Cuts are chosen so each committed prefix renders identically on its own:
 * `getMarkdownBlockCuts`, the rule the desktop transcript settles blocks by,
 * puts them at the start of top-level CommonMark blocks that follow a blank
 * line, so loose lists, fenced code, display math, and multi-line HTML stay
 * whole. Constructs whose meaning can still change with later text (link
 * definitions and references, an unclosed display formula, an unclosed
 * `<json-render>` tag) hold every cut after them until the row completes.
 * Thinking renders through the same markdown pipeline, so it uses the same
 * rule.
 */

import { getMarkdownBlockCuts } from '@factory/utils/text';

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

/** Start of the line on which an unclosed `<json-render` tag opens, if any. */
function unclosedJsonRenderOffset(text: string): number | undefined {
  let depth = 0;
  let openedAt: number | undefined;
  let lineStart = 0;
  for (const line of text.split('\n')) {
    const wasClosed = depth <= 0;
    depth += countOccurrences(line, JSON_RENDER_OPEN);
    depth -= countOccurrences(line, JSON_RENDER_CLOSE);
    if (depth <= 0) openedAt = undefined;
    else if (wasClosed) openedAt = lineStart;
    lineStart += line.length + 1;
  }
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
  const { root, unfinishedDisplayOffset } = parseMarkdown(tail);
  let heldFrom = Math.min(
    unclosedJsonRenderOffset(tail) ?? Number.POSITIVE_INFINITY,
    unfinishedDisplayOffset ?? Number.POSITIVE_INFINITY
  );
  walkMarkdown(root, (node) => {
    const offset = node.position?.start.offset;
    if (offset === undefined || offset >= heldFrom) return;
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
    if (holds) heldFrom = offset;
  });

  return [
    ...previousCuts,
    ...getMarkdownBlockCuts(tail, root, heldFrom).map((cut) => lastCut + cut),
  ];
}

/** Every cut sits at a line start, so each must follow a line ending. */
function cutsFitText(cuts: readonly number[], text: string): boolean {
  return cuts.every(
    (cut) =>
      cut <= text.length && (text[cut - 1] === '\n' || text[cut - 1] === '\r')
  );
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
