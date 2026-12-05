import { parseMarkdown } from '../text/markdown';
import { ASK_USER_LEAD_MAX_CHARS } from './constants';

type Root = ReturnType<typeof parseMarkdown>;
type MarkdownNode = Root | Root['children'][number];

/** A stretch of the lead; `code` marks one no cut may fall inside. */
type LeadRun = { text: string; code?: true };

/**
 * What the walk reads, in document order. An `opaque` node is one the lead
 * cannot draw inline: a code block, a table, an image, HTML.
 */
type LeadToken =
  | { kind: 'block'; heading?: true; bullet?: string }
  | ({ kind: 'text' } & LeadRun)
  | { kind: 'opaque'; node: MarkdownNode };

const LEAD_MARKER = ' …';
// Joins a list marker to its item's first word, so neither the cut here nor
// a line wrap in the web card leaves the marker on its own. The terminal's
// wrapper breaks at it like any space.
const NO_BREAK_SPACE = '\u00A0';
const LEAD_ROOM = ASK_USER_LEAD_MAX_CHARS - LEAD_MARKER.length;
const SENTENCE_ENDS = new Set(['.', ':', '!', '?']);

function* readTokens(node: MarkdownNode): Generator<LeadToken> {
  switch (node.type) {
    case 'root':
    case 'blockquote':
    case 'listItem':
    case 'link':
    case 'linkReference':
    case 'strong':
    case 'emphasis':
    case 'delete':
      break;
    case 'paragraph':
      yield { kind: 'block' };
      break;
    case 'heading':
      yield { kind: 'block', heading: true };
      break;
    case 'list':
      for (const [index, item] of node.children.entries()) {
        const marker = node.ordered ? `${(node.start ?? 1) + index}.` : '•';
        yield { kind: 'block', bullet: marker + NO_BREAK_SPACE };
        yield* readTokens(item);
      }
      return;
    case 'text':
      yield { kind: 'text', text: node.value };
      return;
    case 'inlineCode':
      yield { kind: 'text', text: node.value, code: true };
      return;
    case 'break':
      yield { kind: 'text', text: ' ' };
      return;
    // A footnote call parses only when its definition exists, and the
    // definition ends the walk wherever it sits, so the call needs no mark.
    case 'definition':
    case 'footnoteReference':
      return;
    default:
      yield { kind: 'opaque', node };
      return;
  }
  for (const child of node.children) yield* readTokens(child);
}

/**
 * The text of a node the lead cannot draw inline, as the walk reads it when
 * the context opens with that node: code and HTML as code, an image as its
 * alt text or else its address, anything else as the text it holds.
 */
function* readOpaque(node: MarkdownNode): Generator<LeadToken> {
  yield { kind: 'block' };
  if (node.type === 'image' || node.type === 'imageReference') {
    const named = node.type === 'image' ? node.url : node.label;
    yield { kind: 'text', text: node.alt?.trim() || named || '' };
    return;
  }
  if ('value' in node) {
    yield { kind: 'text', text: node.value, code: true };
    return;
  }
  if ('children' in node) {
    for (const child of node.children) yield* readTokens(child);
  }
}

/**
 * `runs` cut back to the room at the last space between words. A code span
 * cut short reads as a different command or name, so a space inside one is
 * no place to cut; only when no space leaves anything is the first word or
 * code span cut at the room, since a context must not read as none.
 */
function fitRoom(runs: readonly LeadRun[]): string {
  const lead = runs.map((run) => run.text).join('');
  let cut = 0;
  let start = 0;
  for (const run of runs) {
    if (start > LEAD_ROOM) break;
    const space = run.code ? -1 : run.text.lastIndexOf(' ', LEAD_ROOM - start);
    if (space !== -1) cut = start + space;
    start += run.text.length;
  }
  if (cut === 0) {
    // Back off a surrogate pair rather than split it.
    const next = lead.charCodeAt(LEAD_ROOM);
    cut = next >= 0xdc00 && next <= 0xdfff ? LEAD_ROOM - 1 : LEAD_ROOM;
  }
  return lead.slice(0, cut);
}

/**
 * The text the walk reads, with joins placed, whitespace collapsed and the
 * bound applied, and whether anything was left out. A node the lead cannot
 * draw inline ends it, unless nothing is read yet: a context that opens with
 * one leads with its text.
 */
function readLead(root: Root): { lead: string; more: boolean } {
  const runs: LeadRun[] = [];
  let lead = '';
  let inHeading = false;
  // What goes between the text already read and the next text: at most one
  // separator and one bullet, however many blocks open in between.
  let separator = '';
  let bullet = '';
  /** Reads `tokens` into the runs; whether the lead ended there. */
  const read = (tokens: Iterable<LeadToken>): boolean => {
    for (const token of tokens) {
      if (token.kind === 'opaque') {
        if (lead !== '' || read(readOpaque(token.node))) return true;
        continue;
      }
      if (token.kind === 'block') {
        if (lead !== '' && separator === '') {
          const closesSentence = SENTENCE_ENDS.has(lead.trimEnd().slice(-1));
          separator = inHeading && !closesSentence ? ': ' : ' ';
        }
        bullet = token.bullet ?? bullet;
        inHeading = token.heading === true;
        continue;
      }
      const text = token.text.replace(/\s+/g, ' ');
      const join = separator + bullet;
      if (join !== '' && text.trim() === '') continue;
      const parts: LeadRun[] = [
        { text: join },
        token.code ? { text, code: true } : { text },
      ];
      for (const run of parts) {
        const doublesSpace = /(?:^|\s)$/.test(lead) && run.text.startsWith(' ');
        const placed = doublesSpace ? run.text.slice(1) : run.text;
        if (placed === '') continue;
        runs.push({ ...run, text: placed });
        lead += placed;
      }
      separator = '';
      bullet = '';
      if (lead.length > LEAD_ROOM) return true;
    }
    return false;
  };
  if (!read(readTokens(root))) return { lead, more: false };
  return { lead: lead.length > LEAD_ROOM ? fitRoom(runs) : lead, more: true };
}

/**
 * The opening words of a question's context, empty only for a context with
 * no text: one that opens with a code block, a table or an image leads with
 * the text it opens with, and a first word or code span longer than the room
 * is cut at it.
 */
export function getAskUserContextLead(context: string): string {
  // Input over a parser budget comes back as one code block, so it leads
  // with its text.
  const { lead, more } = readLead(parseMarkdown(context));
  const text = lead.trimEnd();
  return more && text !== '' ? text + LEAD_MARKER : text;
}
