import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { visit } from 'unist-util-visit';

import {
  MAX_MARKDOWN_DELIMITER_RUNS,
  MAX_MARKDOWN_DEPTH,
  MAX_MARKDOWN_NESTING,
} from './constants';

import type { Options } from 'mdast-util-from-markdown';

type Root = ReturnType<typeof fromMarkdown>;
type MicromarkExtension = NonNullable<Options['extensions']>[number];
type Construct = Extract<
  NonNullable<NonNullable<MicromarkExtension['text']>[string]>,
  { tokenize: unknown }
>;

interface TreeNode {
  type: string;
  children?: readonly TreeNode[];
}

const MAX_LIST_MARKER_INDENT = MAX_MARKDOWN_NESTING * 4;
const CONTAINER_MARKER =
  /^ {0,3}(?:>|[-+*](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$))[ \t]?/;
const INDENTED_LIST_MARKER = /^([ \t]*)(?:[-+*]|\d{1,9}[.)])(?:[ \t]|$)/;
// Strikethrough, tables, footnotes, tasks, and literal links are GFM's
// additions to CommonMark. Without a candidate, its parser extensions have
// nothing to recognize.
const GFM_SYNTAX = /[~|@]|\[\^|\[[ xX]\]|\b(?:https?:\/\/|www\.)/i;

class DelimiterBudgetExceeded extends Error {}

const delimiterRuns = new WeakMap<object, number>();

/**
 * Counts emphasis, strikethrough, and bracket delimiters where micromark
 * itself reaches them. Extension constructs are tried ahead of the built-in
 * ones, so this sees every delimiter the pairing constructs will, and none
 * inside fenced or inline code, whose constructs consume their content
 * whole. Each inline run (paragraph, heading, table cell) gets its own
 * tokenizer, and pairing is quadratic within that tokenizer, so the count
 * is per tokenizer and the parse is abandoned before pairing starts.
 */
const DELIMITER_BUDGET: Construct = {
  tokenize(_effects, _ok, nok) {
    const runs = (delimiterRuns.get(this) ?? 0) + 1;
    if (runs > MAX_MARKDOWN_DELIMITER_RUNS) throw new DelimiterBudgetExceeded();
    delimiterRuns.set(this, runs);
    return nok;
  },
};

const delimiterBudget: MicromarkExtension = {
  text: Object.fromEntries(
    Array.from('*_~[]', (delimiter) => [
      delimiter.charCodeAt(0),
      DELIMITER_BUDGET,
    ])
  ),
};

function countLineContainers(line: string): number {
  let count = 0;
  let rest = line;
  while (count <= MAX_MARKDOWN_NESTING) {
    const marker = CONTAINER_MARKER.exec(rest);
    if (!marker) break;
    count++;
    rest = rest.slice(marker[0].length);
  }
  return count;
}

function indentColumns(whitespace: string): number {
  let columns = 0;
  for (const char of whitespace) {
    columns = char === '\t' ? columns + 4 - (columns % 4) : columns + 1;
  }
  return columns;
}

/** Linear scan for container nesting, whose per-line parse cost grows with it. */
function exceedsContainerBudget(markdown: string): boolean {
  return markdown.split('\n').some((line) => {
    if (countLineContainers(line) > MAX_MARKDOWN_NESTING) return true;
    const marker = INDENTED_LIST_MARKER.exec(line);
    return (
      marker?.[1] !== undefined &&
      indentColumns(marker[1]) > MAX_LIST_MARKER_INDENT
    );
  });
}

function exceedsDepthBudget(root: TreeNode): boolean {
  const pending: Array<{ node: TreeNode; depth: number }> = [
    { node: root, depth: 1 },
  ];
  while (pending.length > 0) {
    const { node, depth } = pending.pop()!;
    if (depth > MAX_MARKDOWN_DEPTH) return true;
    for (const child of node.children ?? []) {
      pending.push({ node: child, depth: depth + 1 });
    }
  }
  return false;
}

/** The whole source as one verbatim block, positioned over the full input. */
function rawSourceRoot(markdown: string): Root {
  const lines = markdown.split('\n');
  const position = {
    start: { line: 1, column: 1, offset: 0 },
    end: {
      line: lines.length,
      column: markdown.length - markdown.lastIndexOf('\n'),
      offset: markdown.length,
    },
  };
  return {
    type: 'root',
    children: [
      { type: 'code', lang: null, meta: null, value: markdown, position },
    ],
    position,
  };
}

const MARKDOWN_PATTERNS = [
  /```[\s\S]*?```/, // Code blocks
  /`[^`]*`/, // Inline code
  /^#{1,6}\s/m, // Headers
  /^\* /m, // Bullet lists
  /^\d+\. /m, // Numbered lists
  /\*\*[^*]+\*\*/, // Bold text
  /\*[^*]+\*/, // Italic text
];

export function decodeBasicHtmlEntities(value: string): string {
  return value
    .replaceAll('&amp;', '&')
    .replaceAll('&quot;', '"')
    .replaceAll('&#39;', "'");
}

// Summary text is matched against caller-supplied plain strings, so the
// angle brackets GitHub escapes in visible text have to come back too.
export function decodeHtmlTextEntities(value: string): string {
  return decodeBasicHtmlEntities(value)
    .replaceAll('&gt;', '>')
    .replaceAll('&lt;', '<');
}

const NAMED_HTML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
};

/** Decodes the common named entities and every numeric character reference. */
export function decodeHtmlEntities(value: string): string {
  return value.replace(
    /&(#x[0-9a-f]+|#[0-9]+|[a-z]+);/gi,
    (entity, name: string) => {
      if (name.startsWith('#')) {
        const codePoint =
          name[1]?.toLowerCase() === 'x'
            ? Number.parseInt(name.slice(2), 16)
            : Number.parseInt(name.slice(1), 10);
        return codePoint > 0 && codePoint <= 0x10ffff
          ? String.fromCodePoint(codePoint)
          : entity;
      }
      return NAMED_HTML_ENTITIES[name.toLowerCase()] ?? entity;
    }
  );
}

/**
 * Drops every complete HTML comment. Run before a tag pattern: a `>` inside
 * a comment would otherwise end the "tag" early and leak the rest of the
 * comment as text.
 */
export function stripHtmlComments(value: string): string {
  return value.replace(/<!--[\s\S]*?-->/g, ' ');
}

export function isMarkdownContent(content: string): boolean {
  return MARKDOWN_PATTERNS.some((pattern) => pattern.test(content));
}

/**
 * The one parse boundary for chat Markdown: GFM into standard mdast, with the
 * caller's math extensions. Input over the container nesting or delimiter-run
 * budgets is not Markdown anyone wrote to be read and would be costly to
 * parse: nesting is caught by a scan up front, delimiter runs by the parser
 * itself before it pairs them; a parsed tree deeper than
 * `MAX_MARKDOWN_DEPTH` is dropped after the fact. Either way the source comes
 * back as one verbatim code block, so the parser and every recursive consumer
 * see bounded input.
 */
export function parseMarkdown(
  markdown: string,
  extensions: Pick<Options, 'extensions' | 'mdastExtensions'> = {}
): Root {
  if (exceedsContainerBudget(markdown)) return rawSourceRoot(markdown);
  try {
    const hasGfmSyntax = GFM_SYNTAX.test(markdown);
    const root = fromMarkdown(markdown, {
      extensions: [
        ...(hasGfmSyntax ? [gfm()] : []),
        ...(extensions.extensions ?? []),
        delimiterBudget,
      ],
      mdastExtensions: [
        ...(hasGfmSyntax ? [gfmFromMarkdown()] : []),
        ...(extensions.mdastExtensions ?? []),
      ],
    });
    return exceedsDepthBudget(root) ? rawSourceRoot(markdown) : root;
  } catch (error) {
    if (error instanceof DelimiterBudgetExceeded)
      return rawSourceRoot(markdown);
    throw error;
  }
}

/** Retains document-wide references when Markdown is rendered in separate pieces. */
export function getMarkdownLinkDefinitions(markdown: string): string[] {
  return parseMarkdown(markdown)
    .children.filter((node) => node.type === 'definition')
    .map((node) =>
      markdown.slice(node.position?.start.offset, node.position?.end.offset)
    );
}

/** The text and inline code a Markdown node contains, without its syntax. */
export function getMarkdownNodeText(
  node: ReturnType<typeof parseMarkdown>['children'][number]
): string {
  const fragments: string[] = [];
  visit(node, (child) => {
    if (child.type === 'text' || child.type === 'inlineCode')
      fragments.push(child.value);
  });
  return fragments.join('');
}

/**
 * The words a reader sees in Markdown, on one line: formatting dropped,
 * code kept, raw HTML reduced to its text, and blocks separated by a space.
 */
export function getMarkdownPlainText(markdown: string): string {
  const fragments: string[] = [];
  visit(parseMarkdown(markdown), (node) => {
    switch (node.type) {
      case 'text':
      case 'inlineCode':
        fragments.push(node.value);
        break;
      case 'code':
        fragments.push(` ${node.value} `);
        break;
      case 'html':
        fragments.push(
          decodeHtmlTextEntities(
            stripHtmlComments(node.value).replace(/<[^>]*>/g, ' ')
          )
        );
        break;
      case 'break':
      case 'heading':
      case 'paragraph':
      case 'tableCell':
        fragments.push(' ');
        break;
      default:
        break;
    }
  });
  return fragments.join('').replace(/\s+/g, ' ').trim();
}

/** Splits a real Markdown section without mistaking code examples for headings. */
export function splitMarkdownSection(markdown: string, title: string) {
  const nodes = parseMarkdown(markdown).children;
  const index = nodes.findIndex((node) => {
    if (node.type !== 'heading') return false;
    return (
      getMarkdownNodeText(node).trim().toLowerCase() === title.toLowerCase()
    );
  });
  const heading = nodes[index];
  if (heading?.type !== 'heading') return undefined;
  const start = heading.position?.start.offset;
  const bodyStart = heading.position?.end.offset;
  if (start === undefined || bodyStart === undefined) return undefined;
  const next = nodes
    .slice(index + 1)
    .find((node) => node.type === 'heading' && node.depth <= heading.depth);
  const end = next?.position?.start.offset ?? markdown.length;
  // Each piece is rendered separately, so retain document-wide link definitions.
  const definitions = nodes
    .filter((node) => node.type === 'definition')
    .map((node) =>
      markdown.slice(node.position?.start.offset, node.position?.end.offset)
    )
    .join('\n\n');
  return {
    before: markdown.slice(0, start),
    body: markdown.slice(bodyStart, end),
    after: markdown.slice(end),
    definitions,
  };
}

/** Uses the first top-level H1 as a plain-text title, preserving the remaining Markdown. */
export function splitMarkdownTitle(markdown: string): {
  title?: string;
  body: string;
} {
  const heading = parseMarkdown(markdown).children.find(
    (node) => node.type === 'heading' && node.depth === 1
  );
  if (!heading) return { body: markdown };
  const start = heading.position?.start.offset;
  const end = heading.position?.end.offset;
  if (start === undefined || end === undefined) return { body: markdown };
  return {
    title: getMarkdownNodeText(heading) || undefined,
    body: `${markdown.slice(0, start)}${markdown.slice(end)}`.trim(),
  };
}

function getMarkdownDetailsRanges(markdown: string) {
  const ranges: Array<{
    start: number;
    end: number;
    bodyStart: number;
    bodyEnd: number;
    summary: string;
  }> = [];
  let depth = 0;
  let start = 0;
  let bodyStart = 0;
  let summaryStart: number | undefined;
  let summary = '';
  visit(parseMarkdown(markdown), 'html', (node) => {
    const nodeStart = node.position?.start.offset;
    if (nodeStart === undefined) return;
    // Scan whole HTML tags so an attribute containing "</details>" is literal.
    const tags =
      /<!--[\s\S]*?-->|<\/?([a-z][\w:-]*)(?:[^>"']|"[^"]*"|'[^']*')*>/gi;
    for (const tag of node.value.matchAll(tags)) {
      const name = tag[1]?.toLowerCase();
      const offset = nodeStart + tag.index;
      const end = offset + tag[0].length;
      const closing = tag[0].startsWith('</');
      if (name === 'details') {
        if (closing) {
          if (depth > 0 && --depth === 0) {
            ranges.push({ start, end, bodyStart, bodyEnd: offset, summary });
          }
        } else if (depth++ === 0) {
          start = offset;
          bodyStart = end;
          summaryStart = undefined;
          summary = '';
        }
      } else if (name === 'summary' && depth === 1) {
        if (!closing) {
          summaryStart = end;
        } else if (summaryStart !== undefined) {
          summary = decodeHtmlTextEntities(
            markdown.slice(summaryStart, offset).replace(/<[^>]*>/g, '')
          ).trim();
          bodyStart = end;
          summaryStart = undefined;
        }
      }
    }
  });
  if (depth > 0) {
    ranges.push({
      start,
      end: markdown.length,
      bodyStart,
      bodyEnd: markdown.length,
      summary,
    });
  }
  return ranges;
}

/** Zero-based lines contained in HTML disclosures, excluding code examples. */
export function getMarkdownDetailsLineIndexes(markdown: string): Set<number> {
  const indexes = new Set<number>();
  for (const { start, end } of getMarkdownDetailsRanges(markdown)) {
    const startLine = markdown.slice(0, start).split('\n').length - 1;
    const endLine = markdown.slice(0, end).split('\n').length - 1;
    for (let line = startLine; line <= endLine; line++) indexes.add(line);
  }
  return indexes;
}

/** Moves named outer disclosures into a separate body, retaining nested Markdown. */
export function splitMarkdownDetails(markdown: string, titles: string[]) {
  const labels = new Set(titles.map((title) => title.toLowerCase()));
  const ranges = getMarkdownDetailsRanges(markdown).filter((range) =>
    labels.has(range.summary.toLowerCase())
  );
  if (ranges.length === 0) return { body: markdown, details: undefined };
  const details = ranges
    .map((range) => markdown.slice(range.bodyStart, range.bodyEnd).trim())
    .join('\n\n');
  const body: string[] = [];
  let cursor = 0;
  for (const range of ranges) {
    body.push(markdown.slice(cursor, range.start));
    cursor = range.end;
  }
  body.push(markdown.slice(cursor));
  // Both views still need document-wide image and link references.
  const definitions = getMarkdownLinkDefinitions(markdown);
  const withDefinitions = (content: string) =>
    [
      content,
      ...definitions.filter((definition) => !content.includes(definition)),
    ].join('\n\n');
  return {
    body: withDefinitions(body.join('')),
    details: details ? withDefinitions(details) : details,
  };
}

function getHtmlCommentRanges(
  markdown: string
): Array<{ end: number; start: number }> {
  const commentRanges: Array<{ end: number; start: number }> = [];
  visit(parseMarkdown(markdown), 'html', (node) => {
    const nodeStart = node.position?.start.offset;
    if (nodeStart === undefined) return;
    for (const match of node.value.matchAll(/<!--[\s\S]*?-->/g)) {
      if (match.index === undefined) continue;
      commentRanges.push({
        end: nodeStart + match.index + match[0].length,
        start: nodeStart + match.index,
      });
    }
  });
  return commentRanges.sort((left, right) => right.start - left.start);
}

/**
 * Removes HTML comment nodes from Markdown source while preserving identical
 * text inside code blocks. GitHub workflows use these comments as invisible
 * stable markers for updating a single bot report.
 */
export function stripMarkdownHtmlComments(markdown: string): string {
  if (!markdown.includes('<!--')) return markdown;
  return getHtmlCommentRanges(markdown).reduce(
    (content, range) =>
      `${content.slice(0, range.start)}${content.slice(range.end)}`,
    markdown
  );
}

function getLongestBacktickRun(text: string): number {
  // A loop, because spreading every run into Math.max overflows the call
  // stack on large content.
  let longest = 0;
  for (const [run] of text.matchAll(/`+/g)) {
    longest = Math.max(longest, run.length);
  }
  return longest;
}

/** A code fence no backtick run inside `content` can close early. */
export function getMarkdownFence(content: string): string {
  return '`'.repeat(Math.max(3, getLongestBacktickRun(content) + 1));
}

/**
 * Wraps a value in a code span that survives backticks inside it, so a branch
 * name or path cannot break out of the span and read as instructions.
 */
export function formatInlineCode(value: string): string {
  // A newline would close the span and split the line it sits on.
  const singleLine = value.replace(/\s+/g, ' ');
  const longestBacktickRun = getLongestBacktickRun(singleLine);
  const fence = '`'.repeat(longestBacktickRun + 1);
  const padding = longestBacktickRun > 0 ? ' ' : '';
  return `${fence}${padding}${singleLine}${padding}${fence}`;
}
