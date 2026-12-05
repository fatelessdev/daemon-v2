import { normalizeSessionSearchQuery, splitSessionSearchTerms } from './query';

// The only characters whose lowercase is not one character of the same width
// (`İ`), or depends on its neighbours (`Σ`), as `toLowerCase` sees a string.
const CONTEXT_OR_WIDTH_SENSITIVE = /[\u0130\u03a3]/;

/**
 * Text as session search compares it: each character lowercased on its own,
 * one character to one, the way Postgres `ILIKE` folds under a libc
 * collation. So `ẞ` matches `ß` and `İ` matches `i`, while `ß` never matches
 * `ss`, and an index into the folded text is an index into the original.
 */
export function foldSessionSearchText(text: string): string {
  if (!CONTEXT_OR_WIDTH_SENSITIVE.test(text)) return text.toLowerCase();
  let folded = '';
  for (const char of text) {
    const lower = char.toLowerCase();
    // A lowercase that expands keeps its first character, as towlower does.
    const first = String.fromCodePoint(lower.codePointAt(0) ?? 0);
    folded += first.length === char.length ? first : char;
  }
  return folded;
}

/**
 * Where the normalized query first matches in `text` under the shared fold,
 * or -1. Both indexes match by this rule, the cloud through `ILIKE`.
 */
export function indexOfSessionSearchMatch(text: string, query: string): number {
  const needle = foldSessionSearchText(normalizeSessionSearchQuery(query));
  if (needle.length === 0) return -1;
  return foldSessionSearchText(text).indexOf(needle);
}

const MARK_OPEN = '<mark>';
const MARK_CLOSE = '</mark>';

/**
 * Literal mark tags in source text, as entities, so only real matches
 * highlight. `&` is escaped too, so a decoder can tell an escaped tag from
 * source text that already reads `&lt;mark&gt;`.
 */
function escapeSourceMarks(text: string): string {
  return text
    .replaceAll('&', '&amp;')
    .replace(/<\/?mark>/gi, (tag) =>
      tag.replace('<', '&lt;').replace('>', '&gt;')
    );
}

function ensureBalancedFences(
  snippet: string,
  openFenceLine: string,
  closeFenceLine: string
): string {
  let out = snippet;
  if (!out.includes(openFenceLine)) out = `${openFenceLine}\n${out}`;
  if (!out.includes(closeFenceLine)) out = `${out}\n${closeFenceLine}`;
  return out;
}

function getEnclosingCodeFence(
  text: string,
  matchIndex: number
): { openFenceLine: string; closeFenceLine: string } | null {
  // Best-effort line scan for triple-backtick fences.
  const lines = text.split('\n');
  let offset = 0;

  let openFenceLine: string | null = null;
  let openFenceContentStart = -1;

  for (const line of lines) {
    const lineStart = offset;
    const lineEnd = lineStart + line.length;
    const trimmed = line.trimStart();

    const isFence = trimmed.startsWith('```');
    if (isFence) {
      if (!openFenceLine) {
        openFenceLine = line;
        // Content starts after this line's newline.
        openFenceContentStart = lineEnd + 1;
      } else {
        const closeFenceLine = line;
        const closeFenceContentEnd = lineStart - 1;
        const inFence =
          matchIndex >= openFenceContentStart &&
          matchIndex <= closeFenceContentEnd;
        if (inFence) {
          return { openFenceLine, closeFenceLine };
        }

        openFenceLine = null;
        openFenceContentStart = -1;
      }
    }

    offset = lineEnd + 1;
  }

  return null;
}

function isLowSurrogateAt(text: string, index: number): boolean {
  const unit = text.charCodeAt(index);
  return unit >= 0xdc00 && unit <= 0xdfff;
}

/**
 * One hit's snippet: `contextChars` on each side of the first match in the
 * whole block, the match in `<mark>`. Both indexes build every snippet here.
 * `match` names the match when the caller found it another way (a regex).
 * `escapeSourceMarks` turns `&` and literal mark tags in the source into
 * entities. `highlight: false` returns plain text: no mark, and no fence
 * lines added around a match in a code block. A cut never splits a surrogate
 * pair.
 */
export function buildSnippet(
  text: string,
  query: string,
  contextChars: number,
  options?: {
    highlight?: boolean;
    match?: { index: number; length: number };
    escapeSourceMarks?: boolean;
  }
): string {
  const highlight = options?.highlight ?? true;
  const display = options?.escapeSourceMarks
    ? escapeSourceMarks
    : (value: string) => value;
  const q = normalizeSessionSearchQuery(query);

  let matchIndex = options?.match?.index ?? indexOfSessionSearchMatch(text, q);
  let matchLen = options?.match?.length ?? q.length;
  // A caller that matched by lowercasing the whole string (a final `Σ` folds
  // to `ς` there) still gets its match, where that keeps every index.
  const lower = text.toLowerCase();
  if (matchIndex === -1 && lower.length === text.length)
    matchIndex = lower.indexOf(q.toLowerCase());

  if (matchIndex === -1) {
    const tokens = q.split(/\s+/).filter(Boolean);
    for (const tok of tokens) {
      const idx = indexOfSessionSearchMatch(text, tok);
      if (idx !== -1) {
        matchIndex = idx;
        matchLen = tok.length;
        break;
      }
    }
  }

  if (matchIndex === -1) {
    let end = Math.min(text.length, contextChars * 2);
    if (isLowSurrogateAt(text, end)) end += 1;
    const slice = text.slice(0, end);
    return slice.length < text.length ? `${display(slice)}…` : display(slice);
  }

  let start = Math.max(0, matchIndex - contextChars);
  if (start > 0 && isLowSurrogateAt(text, start)) start -= 1;
  let end = Math.min(text.length, matchIndex + matchLen + contextChars);
  if (isLowSurrogateAt(text, end)) end += 1;
  const prefixEllipsis = start > 0 ? '…' : '';
  const suffixEllipsis = end < text.length ? '…' : '';

  const before = display(text.slice(start, matchIndex));
  const match = display(text.slice(matchIndex, matchIndex + matchLen));
  const after = display(text.slice(matchIndex + matchLen, end));

  // The mark goes on the match the window was built around, not on whichever
  // copy of its text comes first in the window.
  const marked = highlight ? `${MARK_OPEN}${match}${MARK_CLOSE}` : match;
  const rawSnippet = `${prefixEllipsis}${before}${marked}${after}${suffixEllipsis}`;

  // If the match is inside a fenced code block, ensure we keep balanced fences even if
  // our context window doesn't include the fence markers.
  const fenced = highlight && getEnclosingCodeFence(text, matchIndex);
  return fenced
    ? ensureBalancedFences(
        rawSnippet,
        display(fenced.openFenceLine),
        display(fenced.closeFenceLine)
      )
    : rawSnippet;
}

const SEMANTIC_SNIPPET_CHARS = 280;

/** The snippet a semantic hit shows: the opening of its span, whitespace collapsed. */
export function semanticSpanSnippet(spanText: string): string {
  const opening = spanText
    .slice(0, SEMANTIC_SNIPPET_CHARS)
    .replace(/\s+/g, ' ')
    .trim();
  return spanText.length > SEMANTIC_SNIPPET_CHARS
    ? `${opening}\u2026`
    : opening;
}

const SNIPPET_ENTITIES: Record<string, string> = { lt: '<', gt: '>', amp: '&' };

/** Relevance uses distinct substring terms, then an exact phrase, with no user regex evaluation. */
export function sessionSearchTermRelevance(
  texts: readonly string[],
  query: string,
  caseSensitive = false
): { terms: string[]; phrase: boolean; score: number } {
  const fold = caseSensitive ? (text: string) => text : foldSessionSearchText;
  const haystacks = texts.map(fold);
  const terms = [...new Set(splitSessionSearchTerms(query).map(fold))].filter(
    (term) => haystacks.some((text) => text.includes(term))
  );
  const phrase = haystacks.some((text) =>
    text.includes(fold(query.trim().split(/\s+/u).join(' ')))
  );
  return { terms, phrase, score: terms.length * 2 + Number(phrase) };
}

/** Every matching literal term in plain text, merged into half-open ranges. */
export function sessionSearchTermRanges(
  text: string,
  query: string,
  caseSensitive = false
): [number, number][] {
  const fold = caseSensitive ? (value: string) => value : foldSessionSearchText;
  const haystack = fold(text);
  const ranges: [number, number][] = [];
  for (const raw of splitSessionSearchTerms(query)) {
    const term = fold(raw);
    for (
      let at = haystack.indexOf(term);
      at >= 0;
      at = haystack.indexOf(term, at + 1)
    )
      ranges.push([at, at + term.length]);
  }
  ranges.sort((a, b) => a[0] - b[0] || b[1] - a[1]);
  const merged: [number, number][] = [];
  for (const [start, end] of ranges) {
    const last = merged.at(-1);
    if (last !== undefined && start <= last[1])
      last[1] = Math.max(last[1], end);
    else merged.push([start, end]);
  }
  return merged;
}

/** A snippet's source text: its highlights removed and its escaping (`&lt;`, `&gt;`, `&amp;`) decoded. */
export function sessionSearchSnippetText(snippet: string): string {
  return snippet
    .replaceAll(MARK_OPEN, '')
    .replaceAll(MARK_CLOSE, '')
    .replace(
      /&(lt|gt|amp);/g,
      (entity, name: string) => SNIPPET_ENTITIES[name] ?? entity
    );
}

/**
 * Highlight every interactive term in a bounded snippet; overlapping literals
 * share one mark. Snippets escape `&` and source mark tags, so terms match
 * the decoded text and the result keeps that escaping.
 */
export function highlightSessionSearchTerms(
  snippet: string,
  query: string,
  caseSensitive = false
): string {
  const text = sessionSearchSnippetText(snippet);
  // The brackets of a source mark tag are escaped; every other character but
  // `&` is written as is.
  const escaped = new Set<number>();
  for (const tag of text.matchAll(/<\/?mark>/gi)) {
    escaped.add(tag.index);
    escaped.add(tag.index + tag[0].length - 1);
  }
  const encode = (at: number) => {
    const char = text.charAt(at);
    return char === '&'
      ? '&amp;'
      : escaped.has(at)
        ? char === '<'
          ? '&lt;'
          : '&gt;'
        : char;
  };
  const marks = new Map<number, string>();
  for (const [start, end] of sessionSearchTermRanges(
    text,
    query,
    caseSensitive
  )) {
    marks.set(start, MARK_OPEN);
    marks.set(end, MARK_CLOSE);
  }
  let result = '';
  for (let at = 0; at <= text.length; at += 1) {
    result += marks.get(at) ?? '';
    if (at < text.length) result += encode(at);
  }
  return result;
}

/**
 * A highlighted snippet from a producer that escapes source marks, as runs
 * of text each marked whether a match covers it. A `<mark>` the source
 * itself held shows as written, even where a match overlaps its entity
 * text; it is highlighted when any of it was.
 */
export function sessionSearchSnippetSegments(
  text: string
): { text: string; highlighted: boolean }[] {
  let plain = '';
  const covered: boolean[] = [];
  let highlighted = false;
  for (const part of text.split(/(<\/?mark>)/g)) {
    if (part === MARK_OPEN) highlighted = true;
    else if (part === MARK_CLOSE) highlighted = false;
    else {
      plain += part;
      for (let at = 0; at < part.length; at += 1) covered.push(highlighted);
    }
  }
  const segments: { text: string; highlighted: boolean }[] = [];
  const push = (value: string, isHighlighted: boolean) => {
    const last = segments.at(-1);
    if (last?.highlighted === isHighlighted) last.text += value;
    else segments.push({ text: value, highlighted: isHighlighted });
  };
  // Producers escape `&` before mark tags, so one left-to-right pass undoes
  // both and keeps a transcript's own `&lt;mark&gt;` text as written.
  const escaped = /&(lt|gt|amp);/g;
  let cursor = 0;
  for (const match of plain.matchAll(escaped)) {
    for (; cursor < match.index; cursor += 1)
      push(plain.charAt(cursor), covered[cursor] === true);
    push(
      SNIPPET_ENTITIES[match[1] ?? ''] ?? match[0],
      covered
        .slice(match.index, match.index + match[0].length)
        .some((value) => value)
    );
    cursor = match.index + match[0].length;
  }
  for (; cursor < plain.length; cursor += 1)
    push(plain.charAt(cursor), covered[cursor] === true);
  return segments;
}
