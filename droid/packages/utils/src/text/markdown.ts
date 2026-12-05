import { fromMarkdown } from 'mdast-util-from-markdown';
import { gfmFromMarkdown } from 'mdast-util-gfm';
import { gfm } from 'micromark-extension-gfm';
import { visit } from 'unist-util-visit';

import { findDocVisualizations } from '../jsonRender/visualizationRegions';
import {
  MAX_MARKDOWN_DELIMITER_RUNS,
  MAX_MARKDOWN_DEPTH,
  MAX_MARKDOWN_NESTING,
} from './constants';

import type {
  MarkdownBlock,
  MarkdownBlockWrapper,
  MarkdownMediaSource,
  MarkdownTableCellPosition,
} from './types';
import type {
  BlockContent,
  Definition,
  DefinitionContent,
  Html,
  Image,
  Nodes,
  Paragraph,
  PhrasingContent,
  RootContent,
} from 'mdast';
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
const LF = 10;
const CR = 13;
const SPACE = 32;
const TAB = 9;
const isLineEnd = (code: number) => code === LF || code === CR;
// Each test resumes where the previous marker ended; `(?![^\n])` is the end
// of the line, as `$` was on a split line.
const CONTAINER_MARKER_AT =
  / {0,3}(?:>|[-+*](?=[ \t]|(?![^\n]))|\d{1,9}[.)](?=[ \t]|(?![^\n])))[ \t]?/y;
const LIST_MARKER_AT = /(?:[-+*]|\d{1,9}[.)])(?:[ \t]|(?![^\n]))/y;
// Strikethrough, tables, footnotes, tasks, and literal links are GFM's
// additions to CommonMark. Without a candidate, its parser extensions have
// nothing to recognize. A literal link may follow `_`, which opens
// emphasis, so its prefix is not matched at a word boundary.
const GFM_SYNTAX = /[~|@]|\[\^|\[[ xX]\]|https?:\/\/|www\./i;
// A line ending, then a line holding only spaces and tabs. CRLF is one line
// ending, never a line that a lone CR ends followed by an empty one.
const BLANK_LINE = /(?:\r\n|\r(?!\n)|\n)[ \t]*(?:\r\n|\r(?!\n)|\n)/;
const LINE_ENDING = /[\r\n]/;
const LIST_MARKER_START = /^[ \t]*(?:[-+*]|\d)/;
const CODE_FENCE_LINE = /^ {0,3}(?:`{3}|~{3})/;

class DelimiterBudgetExceeded extends Error {}

const delimiterRuns = new WeakMap<object, number>();
const verbatimRoots = new WeakSet<Root>();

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

// The delimiters `delimiterBudget` registers: emphasis, strikethrough,
// brackets. One owner, so a new delimiter moves `tailBudgetFloor` with it.
const BUDGET_DELIMITERS = '*_~[]';
const BUDGET_DELIMITER_CODES = Array.from(BUDGET_DELIMITERS, (delimiter) =>
  delimiter.charCodeAt(0)
);

const delimiterBudget: MicromarkExtension = {
  text: Object.fromEntries(
    Array.from(BUDGET_DELIMITERS, (delimiter) => [
      delimiter.charCodeAt(0),
      DELIMITER_BUDGET,
    ])
  ),
};

function exceedsLineBudget(markdown: string, start: number): boolean {
  let count = 0;
  let at = start;
  while (count <= MAX_MARKDOWN_NESTING) {
    CONTAINER_MARKER_AT.lastIndex = at;
    if (!CONTAINER_MARKER_AT.test(markdown)) break;
    count++;
    at = CONTAINER_MARKER_AT.lastIndex;
  }
  if (count > MAX_MARKDOWN_NESTING) return true;
  let columns = 0;
  let i = start;
  for (; i < markdown.length; i++) {
    const code = markdown.charCodeAt(i);
    if (code === TAB) columns += 4 - (columns % 4);
    else if (code === SPACE) columns++;
    else break;
  }
  if (columns <= MAX_LIST_MARKER_INDENT) return false;
  LIST_MARKER_AT.lastIndex = i;
  return LIST_MARKER_AT.test(markdown);
}

/** Linear scan for container nesting, whose per-line parse cost grows with it. */
function exceedsContainerBudget(markdown: string): boolean {
  for (let start = 0; ;) {
    if (exceedsLineBudget(markdown, start)) return true;
    const next = markdown.indexOf('\n', start);
    if (next === -1) return false;
    start = next + 1;
  }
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
  const root: Root = {
    type: 'root',
    children: [
      { type: 'code', lang: null, meta: null, value: markdown, position },
    ],
    position,
  };
  verbatimRoots.add(root);
  return root;
}

/** The start of the line holding `offset`; offset 0 is the source start. */
function lineStartOffset(markdown: string, offset: number): number {
  // A negative position is clamped to 0 by lastIndexOf, so offset 0 needs its
  // own answer: a line ending there does not start a line before it.
  if (offset === 0) return 0;
  return (
    Math.max(
      markdown.lastIndexOf('\n', offset - 1),
      markdown.lastIndexOf('\r', offset - 1)
    ) + 1
  );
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

// Walks a start tag's attributes in order, so a name inside another
// attribute's quoted value (`src="?alt=media"`) is never read as one.
const HTML_TAG_ATTRIBUTE_PATTERN =
  /([^\s"'<>/=]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'=<>`]+)))?/g;

/**
 * The value of an HTML start tag's attribute as written, entities still
 * encoded: empty for a bare attribute, undefined when the tag has none.
 * Names compare case-insensitively and the first occurrence wins, as in HTML.
 */
export function getHtmlTagAttribute(
  tag: string,
  name: string
): string | undefined {
  const attributes = tag.replace(/^<[^\s/>]*/, '');
  for (const match of attributes.matchAll(HTML_TAG_ATTRIBUTE_PATTERN)) {
    if (match[1]?.toLowerCase() === name) {
      return match[2] ?? match[3] ?? match[4] ?? '';
    }
  }
  return undefined;
}

const VIDEO_OPEN_TAG_PATTERN =
  /^<(video|img)((?:\s+[a-z]+="[^"<>]*")*)\s*(\/)?>/i;
const VIDEO_CLOSE_TAG_PATTERN = /^<\/video\s*>$/i;
const VIDEO_ATTRIBUTE_PATTERN = /\s+([a-z]+)="([^"<>]*)"/gi;
const MEDIA_TAG_ATTRIBUTES: Record<string, ReadonlySet<string>> = {
  video: new Set(['src', 'label', 'title', 'session']),
  img: new Set(['src', 'alt', 'session']),
};

interface VideoTag {
  closed: boolean;
  /** What follows the open tag in the same node. */
  rest: string;
  src: string;
  /** `alt` or `label`, or `title` on tags written before `label` existed. */
  name: string | undefined;
  session: string | undefined;
}

function readVideoOpenTag(value: string): VideoTag | undefined {
  const match = VIDEO_OPEN_TAG_PATTERN.exec(value);
  if (!match) return undefined;
  const tagName = (match[1] ?? '').toLowerCase();
  const allowed = MEDIA_TAG_ATTRIBUTES[tagName];
  if (!allowed) return undefined;
  const attributes = new Map<string, string>();
  for (const [, name = '', attributeValue = ''] of (match[2] ?? '').matchAll(
    VIDEO_ATTRIBUTE_PATTERN
  )) {
    const key = name.toLowerCase();
    if (!allowed.has(key) || attributes.has(key)) return undefined;
    attributes.set(key, attributeValue);
  }
  const src = attributes.get('src')?.trim();
  const session = attributes.get('session')?.trim();
  if (!src || session === '') return undefined;
  return {
    // `<img>` is a void element: it never has a close tag.
    closed: tagName === 'img' || match[3] !== undefined,
    rest: value.slice(match[0].length),
    src,
    name:
      tagName === 'img'
        ? attributes.get('alt')?.trim()
        : attributes.get('label')?.trim() || attributes.get('title'),
    session,
  };
}

function toVideoImage({ src, name, session }: VideoTag): Image {
  return {
    type: 'image',
    url: src,
    alt: name ?? '',
    title: name ?? null,
    ...(session === undefined ? {} : { data: { hProperties: { session } } }),
  };
}

/** The `session` attribute of an embed read from an `<img>` or `<video>` tag. */
function getMarkdownImageSession(image: Image): string | undefined {
  const properties =
    image.data && 'hProperties' in image.data
      ? image.data.hProperties
      : undefined;
  const session =
    typeof properties === 'object' &&
    properties !== null &&
    'session' in properties
      ? properties.session
      : undefined;
  return typeof session === 'string' ? session : undefined;
}

/** A whole `<video src></video>` or `<video src />` in one HTML node. */
function readVideoHtml(value: string): Image | undefined {
  const tag = readVideoOpenTag(value.trim());
  if (!tag) return undefined;
  const rest = tag.rest.trim();
  const isWhole = tag.closed ? rest === '' : VIDEO_CLOSE_TAG_PATTERN.test(rest);
  return isWhole ? toVideoImage(tag) : undefined;
}

function isBlankText(node: PhrasingContent): boolean {
  return node.type === 'text' && node.value.trim() === '';
}

/** One line of a paragraph made of only the tag, which Markdown splits into an open and a close node. */
function readVideoLine(line: PhrasingContent[]): Image | undefined {
  const [first, second, ...extra] = line.filter((child) => !isBlankText(child));
  if (first?.type !== 'html' || extra.length > 0) return undefined;
  if (second === undefined) return readVideoHtml(first.value);
  if (second.type !== 'html' || !VIDEO_CLOSE_TAG_PATTERN.test(second.value)) {
    return undefined;
  }
  const tag = readVideoOpenTag(first.value);
  return tag && !tag.closed && tag.rest.trim() === ''
    ? toVideoImage(tag)
    : undefined;
}

interface ParagraphLine {
  nodes: PhrasingContent[];
  /** What ended the line: a hard break node, or a plain newline when absent. */
  end: PhrasingContent | undefined;
}

function splitParagraphLines(paragraph: Paragraph): ParagraphLine[] {
  const lines: ParagraphLine[] = [];
  let nodes: PhrasingContent[] = [];
  for (const child of paragraph.children) {
    if (child.type === 'break') {
      lines.push({ nodes, end: child });
      nodes = [];
    } else if (child.type === 'text' && child.value.includes('\n')) {
      const [head = '', ...tail] = child.value.split('\n');
      if (head !== '') nodes.push({ type: 'text', value: head });
      for (const part of tail) {
        lines.push({ nodes, end: undefined });
        nodes = part === '' ? [] : [{ type: 'text', value: part }];
      }
    } else {
      nodes.push(child);
    }
  }
  lines.push({ nodes, end: undefined });
  return lines;
}

function joinParagraphLines(lines: readonly ParagraphLine[]): Paragraph {
  const children = lines.flatMap(({ nodes, end }, index) =>
    index === lines.length - 1
      ? nodes
      : [...nodes, end ?? { type: 'text' as const, value: '\n' }]
  );
  const merged: PhrasingContent[] = [];
  for (const child of children) {
    const previous = merged.at(-1);
    if (child.type === 'text' && previous?.type === 'text') {
      merged[merged.length - 1] = {
        type: 'text',
        value: previous.value + child.value,
      };
    } else {
      merged.push(child);
    }
  }
  return { type: 'paragraph', children: merged };
}

/**
 * A paragraph with each line that is only a video tag split out into a
 * paragraph of its own, since Markdown runs a tag on the line after a
 * caption, or right before an image, into the same paragraph.
 */
function splitVideoParagraph(paragraph: Paragraph): Paragraph[] {
  const lines = splitParagraphLines(paragraph);
  const videos = lines.map((line) => readVideoLine(line.nodes));
  if (!videos.some(Boolean)) return [paragraph];
  const paragraphs: Paragraph[] = [];
  let pending: ParagraphLine[] = [];
  const flush = () => {
    if (pending.some((line) => line.nodes.some((node) => !isBlankText(node)))) {
      paragraphs.push(joinParagraphLines(pending));
    }
    pending = [];
  };
  lines.forEach((line, index) => {
    const image = videos[index];
    if (image) {
      flush();
      paragraphs.push({ type: 'paragraph', children: [image] });
    } else {
      pending.push(line);
    }
  });
  flush();
  return paragraphs;
}

/**
 * An HTML block with each line that is only a video tag read as a media
 * paragraph. A self-closing tag alone on a line opens an HTML block that
 * runs to the next blank line, so the lines after it land in the same node;
 * those keep their HTML.
 */
function splitVideoHtml(html: Html): (Html | Paragraph)[] {
  const lines = html.value.split('\n');
  const videos = lines.map(readVideoHtml);
  if (!videos.some(Boolean)) return [html];
  const nodes: (Html | Paragraph)[] = [];
  let pending: string[] = [];
  const flush = () => {
    if (pending.some((line) => line.trim() !== '')) {
      nodes.push({ type: 'html', value: pending.join('\n') });
    }
    pending = [];
  };
  lines.forEach((line, index) => {
    const image = videos[index];
    if (image) {
      flush();
      nodes.push({ type: 'paragraph', children: [image] });
    } else {
      pending.push(line);
    }
  });
  flush();
  return nodes;
}

function replaceVideoBlocks<Child extends RootContent>(
  children: Child[]
): (Child | Html | Paragraph)[] {
  return children.flatMap<Child | Html | Paragraph>((child) =>
    child.type === 'paragraph'
      ? splitVideoParagraph(child)
      : child.type === 'html'
        ? splitVideoHtml(child)
        : [child]
  );
}

function transformVideoTags(node: Nodes): void {
  if (!('children' in node)) return;
  if (node.type === 'root') {
    node.children = replaceVideoBlocks(node.children);
  } else if (
    node.type === 'blockquote' ||
    node.type === 'listItem' ||
    node.type === 'footnoteDefinition'
  ) {
    node.children = replaceVideoBlocks<BlockContent | DefinitionContent>(
      node.children
    );
  }
  for (const child of node.children) transformVideoTags(child);
}

/**
 * Reads each `<video src="..."></video>` (or `<video src="..." />`) and
 * `<img src="...">` that makes up a whole line of a paragraph or HTML block
 * as an image of its source in a paragraph of its own, so renderers treat it
 * like `![label](src)`. A video tag may add `label` or `title` and an image
 * tag `alt`; a non-blank `label` wins over `title`. Either may add a
 * non-blank `session`, the id of the session whose machine holds the file,
 * kept on the image's `data.hProperties`. Any other attribute or HTML,
 * including a tag sharing its line with other text, stays as written.
 * Changes `root` in place.
 */
export function replaceMarkdownVideoTags(root: Root): void {
  transformVideoTags(root);
}

/** Sources a browser loads itself; no file on a machine stands behind them. */
const DIRECT_MEDIA_SRC_PATTERN = /^(?:https?:|data:|blob:|\/\/|document:\/\/)/i;
const WINDOWS_FILE_URL_PATH_PATTERN = /^\/[a-zA-Z]:[\\/]/;
const WINDOWS_PATH_PATTERN = /^[a-zA-Z]:[\\/]/;

/**
 * The file path an embedded media source names on the machine that wrote
 * it: the source itself, or a `file://` URL's path, percent-decoded.
 * Undefined for a source the browser loads directly or a Shared File Space
 * `document://` URI.
 */
export function getMarkdownMediaFilePath(src: string): string | undefined {
  if (DIRECT_MEDIA_SRC_PATTERN.test(src)) return undefined;
  const isFileUrl = /^file:\/\//i.test(src);
  let filePath = isFileUrl ? src.replace(/^file:\/\//i, '') : src;
  if (WINDOWS_FILE_URL_PATH_PATTERN.test(filePath)) {
    filePath = filePath.slice(1);
  } else if (
    isFileUrl &&
    !filePath.startsWith('/') &&
    !WINDOWS_PATH_PATTERN.test(filePath)
  ) {
    filePath = `//${filePath}`;
  }
  try {
    return decodeURIComponent(filePath);
  } catch (error) {
    if (error instanceof URIError) return filePath;
    throw error;
  }
}

export function isMarkdownContent(content: string): boolean {
  return MARKDOWN_PATTERNS.some((pattern) => pattern.test(content));
}

/** The parse behind `parseMarkdown`; undefined when a parser budget trips. */
function parseWithinBudgets(
  markdown: string,
  hasGfmSyntax: boolean,
  extensions: Pick<Options, 'extensions' | 'mdastExtensions'> = {}
): Root | undefined {
  try {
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
    return exceedsDepthBudget(root) ? undefined : root;
  } catch (error) {
    if (error instanceof DelimiterBudgetExceeded) return undefined;
    throw error;
  }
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
  return exceedsContainerBudget(markdown)
    ? rawSourceRoot(markdown)
    : (parseWithinBudgets(markdown, GFM_SYNTAX.test(markdown), extensions) ??
        rawSourceRoot(markdown));
}

/**
 * The sources of the images and whole-line media tags a chat message
 * embeds, read the way the transcript renders them. `parse` is the
 * renderer's parse when it adds syntax extensions.
 */
export function getMarkdownMediaSources(
  markdown: string,
  parse: (source: string) => Root = parseMarkdown
): MarkdownMediaSource[] {
  const tree = parse(markdown);
  replaceMarkdownVideoTags(tree);
  // The first definition of a label wins, as when the transcript renders it;
  // a reference without one renders as text, not an image.
  const definitionUrls = new Map<string, string>();
  visit(tree, 'definition', (node: Definition) => {
    if (!definitionUrls.has(node.identifier)) {
      definitionUrls.set(node.identifier, node.url);
    }
  });
  const sources: MarkdownMediaSource[] = [];
  visit(tree, (node: Nodes) => {
    if (node.type === 'image') {
      const session = getMarkdownImageSession(node);
      sources.push(
        session === undefined ? { src: node.url } : { src: node.url, session }
      );
    } else if (node.type === 'imageReference') {
      const url = definitionUrls.get(node.identifier);
      if (url !== undefined) sources.push({ src: url });
    }
  });
  return sources;
}

const PREFIX_MIN_LENGTH = 128;

// A blank line and its ending, matched from a line start: the source start
// or just past a line ending, where the middle of a CRLF is no line start.
const BLANK_LINE_FROM_LINE_START =
  /(?:^|(?<=\n)|(?<=\r)(?!\n))[ \t]*(?:\r\n|\r|\n)/g;

/**
 * The end of the first blank line that starts at or after
 * `lineStartOffset(markdown, from)`, the length when none does. Past `from`
 * whenever `from` is inside the source.
 */
function blankLineEndAfter(markdown: string, from: number): number {
  if (from >= markdown.length) return markdown.length;
  BLANK_LINE_FROM_LINE_START.lastIndex = lineStartOffset(markdown, from);
  return BLANK_LINE_FROM_LINE_START.test(markdown)
    ? BLANK_LINE_FROM_LINE_START.lastIndex
    : markdown.length;
}

function lineEndAfter(markdown: string, start: number): number {
  let i = start;
  while (i < markdown.length && !isLineEnd(markdown.charCodeAt(i))) i++;
  if (i >= markdown.length) return markdown.length;
  return markdown.charCodeAt(i) === CR && markdown.charCodeAt(i + 1) === LF
    ? i + 2
    : i + 1;
}

function isBlank(markdown: string, start: number, end: number): boolean {
  for (let i = start; i < end; i++) {
    const code = markdown.charCodeAt(i);
    if (code !== SPACE && code !== TAB && !isLineEnd(code)) return false;
  }
  return true;
}

// Inline nesting needs two delimiter characters per level and containers one
// prefix column per tree level; a table adds three levels, a link without
// delimiters and its text two more, the root one.
const TAIL_DEPTH_ALLOWANCE = MAX_MARKDOWN_DEPTH - 6;
// space tab > - + * 0-9 . )
const isContainerPrefix = (code: number) =>
  code === SPACE ||
  code === TAB ||
  code === 62 ||
  code === 45 ||
  code === 43 ||
  code === 42 ||
  (code >= 48 && code <= 57) ||
  code === 46 ||
  code === 41;
// Whether `delimiterBudget` counts this character.
const isBudgetDelimiter = (code: number) =>
  BUDGET_DELIMITER_CODES.includes(code);

/**
 * Past this offset no blank-line-separated chunk could trip the depth or
 * delimiter budget. A footnote definition is the exception: containers opened
 * on its label's line go uncounted, so the `]:` floor must reach past it.
 */
function tailBudgetFloor(markdown: string): number {
  let floor = 0;
  let columns = 0;
  let delimiters = 0;
  let inChunk = false;
  const closeChunk = (at: number) => {
    if (inChunk && columns + delimiters / 2 > TAIL_DEPTH_ALLOWANCE) floor = at;
    inChunk = false;
    columns = 0;
    delimiters = 0;
  };
  for (let start = 0; start < markdown.length;) {
    const end = lineEndAfter(markdown, start);
    if (isBlank(markdown, start, end)) {
      closeChunk(start);
    } else {
      inChunk = true;
      let lineColumns = 0;
      for (
        let i = start;
        i < end && isContainerPrefix(markdown.charCodeAt(i));
        i++
      ) {
        lineColumns += markdown.charCodeAt(i) === TAB ? 4 : 1;
      }
      columns = Math.max(columns, lineColumns);
      for (let i = start; i < end; i++) {
        if (isBudgetDelimiter(markdown.charCodeAt(i))) delimiters++;
      }
    }
    start = end;
  }
  closeChunk(markdown.length);
  return floor;
}

interface MarkdownPrefix {
  root: Root;
  /**
   * A block that ends before this offset and cannot span a blank line reads
   * the same here as in the whole source; a list, footnote definition, or
   * indented code can still continue past one. Infinity once the source is
   * parsed whole.
   */
  settledBefore: number;
}

/**
 * parseMarkdown for a reader that needs only the opening blocks. Parses ever
 * longer prefixes that end just after a blank line. The first prefix reaches
 * past PREFIX_MIN_LENGTH, past the last `]:` (link and footnote definitions
 * resolve document-wide), and past every chunk that could trip the delimiter
 * or depth budget. Each later prefix is at least twice as long, or the whole
 * source. Every prefix uses the whole source's container scan and GFM
 * decision. Every block that ends before `settledBefore` and cannot span a
 * blank line is the same in parseMarkdown(markdown). The last prefix is the
 * whole source, or parseMarkdown's verbatim root when a budget trips.
 */
export function* parseMarkdownPrefixes(
  markdown: string
): Generator<MarkdownPrefix, void> {
  // rawSourceRoot splits the source into lines, so it is built only on a trip.
  const verbatim = () => ({
    root: rawSourceRoot(markdown),
    settledBefore: Infinity,
  });
  if (exceedsContainerBudget(markdown)) {
    yield verbatim();
    return;
  }
  const hasGfmSyntax = GFM_SYNTAX.test(markdown);
  let end = blankLineEndAfter(markdown, PREFIX_MIN_LENGTH);
  // Without a blank line past the minimum the source is parsed whole and
  // needs no floor.
  if (end < markdown.length) {
    const floor = Math.max(
      markdown.lastIndexOf(']:') + 1,
      tailBudgetFloor(markdown)
    );
    if (floor > PREFIX_MIN_LENGTH) end = blankLineEndAfter(markdown, floor);
  }
  for (;;) {
    const complete = end >= markdown.length;
    const prefix = complete ? markdown : markdown.slice(0, end);
    const root = parseWithinBudgets(prefix, hasGfmSyntax);
    if (root === undefined) {
      yield verbatim();
      return;
    }
    yield {
      root,
      settledBefore: complete ? Infinity : prefix.length,
    };
    if (complete) return;
    end = blankLineEndAfter(markdown, end * 2);
  }
}

/**
 * Whether `root` is the source `parseMarkdown` returned as one verbatim
 * block because it exceeded a parser budget.
 */
export function isVerbatimMarkdownRoot(root: Root): boolean {
  return verbatimRoots.has(root);
}

/** Whether `markdown` holds a blank line, which every block cut follows. */
export function hasMarkdownBlankLine(markdown: string): boolean {
  return BLANK_LINE.test(markdown);
}

/**
 * Where streamed Markdown can be cut so that each piece renders on its own as
 * it does in the whole: the start of the line on which a top-level node of
 * `root`, the parse of `markdown`, begins after a blank line. Fenced code,
 * display math, and HTML blocks that run past blank lines are single nodes.
 * A cut is held:
 * - after a list, while the next node's first line is incomplete and starts
 *   like a list marker: `2` can still become `2.` and continue an ordered
 *   list, and `* * *` can become `* * *x`, an item of a `*` list;
 * - after indented code, after which micromark reads a list starting at a
 *   number other than 1, or an empty item, as a paragraph, as it does not
 *   when the list is parsed on its own;
 * - past `heldFrom`, where text that later text can still change begins,
 *   such as a display opener the math scan leaves unclosed.
 * Holds that depend on how the pieces render, such as for references a later
 * definition resolves, are the caller's.
 */
export function getMarkdownBlockCuts(
  markdown: string,
  root: Root,
  heldFrom = Number.POSITIVE_INFINITY
): number[] {
  const cuts: number[] = [];
  for (const [index, node] of root.children.entries()) {
    const previous = index > 0 ? root.children[index - 1] : undefined;
    const previousStart = previous?.position?.start.offset;
    const previousEnd = previous?.position?.end.offset;
    const start = node.position?.start.offset;
    if (
      previous === undefined ||
      previousStart === undefined ||
      previousEnd === undefined ||
      start === undefined
    ) {
      continue;
    }
    const cut = lineStartOffset(markdown, start);
    if (cut > heldFrom) break;
    if (!BLANK_LINE.test(markdown.slice(previousEnd, cut))) continue;
    if (
      previous.type === 'list' &&
      !LINE_ENDING.test(markdown.slice(start)) &&
      LIST_MARKER_START.test(markdown.slice(cut))
    ) {
      continue;
    }
    if (
      previous.type === 'code' &&
      !CODE_FENCE_LINE.test(
        markdown.slice(lineStartOffset(markdown, previousStart))
      )
    ) {
      continue;
    }
    cuts.push(cut);
  }
  return cuts;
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

type MarkdownNode = Root | Root['children'][number];

interface SourceToken {
  start: number;
  end: number;
}

const HTML_TOKEN =
  /<!--[\s\S]*?-->|<\/?[a-z][\w:-]*(?:[^>"']|"[^"]*"|'[^']*')*>|&(?:#x[0-9a-f]+|#[0-9]+|[a-z][a-z0-9]*);/gi;

const CHARACTER_REFERENCE =
  /^&(?:#[xX][0-9a-fA-F]{1,6}|#[0-9]{1,7}|[A-Za-z][A-Za-z0-9]{0,31});/;

// An escape or character reference sits at most a few container prefixes
// past the previous character, never further away.
const SOURCE_TOKEN_WINDOW = 256;

const decodedReferences = new Map<string, string | undefined>();

/** What a Markdown character reference such as `&copy;` decodes to, if it is one. */
function decodeCharacterReference(reference: string): string | undefined {
  if (decodedReferences.has(reference)) return decodedReferences.get(reference);
  const paragraph = fromMarkdown(reference).children[0];

  const child =
    paragraph?.type === 'paragraph' ? paragraph.children[0] : undefined;

  const decoded =
    child?.type === 'text' && child.value !== reference
      ? child.value
      : undefined;

  if (decodedReferences.size < 4096) decodedReferences.set(reference, decoded);

  return decoded;
}

/**
 * Where the parser read `char` in `body[from, end)`: a backslash escape or
 * character reference that comes before the next literal copy, or else that
 * copy. `literals` caches the next literal position of each character for
 * one ascending scan.
 */
function findSourceToken(
  body: string,
  char: string,
  from: number,
  end: number,
  literals: Map<string, number>
): SourceToken | undefined {
  let literal = literals.get(char);

  if (literal === undefined || (literal !== -1 && literal < from)) {
    literal = body.indexOf(char, from);
    literals.set(char, literal);
  }

  const found = literal !== -1 && literal < end;
  // The literal copy itself may open a token, as `&` does in `&amp;`.
  const limit = Math.min(found ? literal + 1 : end, from + SOURCE_TOKEN_WINDOW);

  for (let at = from; at < limit; at++) {
    const code = body.charCodeAt(at);

    if (code === 92 && body.startsWith(char, at + 1)) {
      return { start: at, end: at + 1 + char.length };
    }

    if (code === 38) {
      const reference = CHARACTER_REFERENCE.exec(body.slice(at, at + 40))?.[0];

      if (reference && decodeCharacterReference(reference) === char) {
        return { start: at, end: at + reference.length };
      }
    }
  }

  return found ? { start: literal, end: literal + char.length } : undefined;
}

const FENCE_OPENER = /^[ \t]*(?:`{3,}|~{3,})/;

/** Accumulates one block's rendered text and where each character came from. */
function blockTextBuilder(body: string) {
  let text = '';
  const charStarts: number[] = [];
  const charEnds: number[] = [];
  const wrappers: MarkdownBlockWrapper[] = [];

  const push = (char: string, token: SourceToken) => {
    const literal = token.end - token.start === char.length;

    // A non-BMP character is one string of two code units in for...of.
    for (let unit = 0; unit < char.length; unit++) {
      charStarts.push(literal ? token.start + unit : token.start);
      charEnds.push(literal ? token.start + unit + 1 : token.end);
    }
  };

  /**
   * Appends `value`, which the parser read from `body[start, end)`. Escapes,
   * entities, and container prefixes on continuation lines make the two
   * differ, so each character is matched to the source token it came from,
   * searching from `from`; a character with no source token is given an
   * empty range there.
   */
  const append = (value: string, start: number, end: number, from = start) => {
    if (body.slice(start, end) === value) {
      for (let i = 0; i < value.length; i++) {
        charStarts.push(start + i);
        charEnds.push(start + i + 1);
      }
    } else {
      const literals = new Map<string, number>();
      let at = from;

      for (const char of value) {
        const token = findSourceToken(body, char, at, end, literals);
        push(char, token ?? { start: at, end: at });

        if (token) at = token.end;
      }
    }

    text += value;
  };

  /**
   * Appends the text a reader sees in raw HTML read from `body[start, end)`:
   * each tag or comment becomes one space, as in `getMarkdownPlainText`, and
   * every character keeps the source range it came from.
   */
  const appendHtml = (value: string, start: number, end: number) => {
    let at = start;
    let last = 0;
    // A tag between two words reads as a space; leading, trailing and
    // repeated tags add none.
    let gap: SourceToken | undefined;

    const closeGap = (next: string) => {
      if (gap && /^\S/.test(next)) {
        push(' ', gap);
        text += ' ';
      }

      gap = undefined;
    };

    const plain = (run: string) => {
      if (!run) return;
      closeGap(run);
      append(run, at, end, at);
      at = Math.max(at, charEnds.at(-1) ?? at);
    };

    for (const match of value.matchAll(HTML_TOKEN)) {
      plain(value.slice(last, match.index));
      last = match.index + match[0].length;
      const tokenStart = body.indexOf(match[0], at);

      const token =
        tokenStart === -1 || tokenStart >= end
          ? { start: at, end: at }
          : { start: tokenStart, end: tokenStart + match[0].length };

      at = token.end;

      if (!match[0].startsWith('&')) {
        if (/\S$/.test(text)) gap ??= token;
        continue;
      }

      const decoded = decodeHtmlTextEntities(match[0]);
      closeGap(decoded);

      for (const char of decoded) push(char, token);
      text += decoded;
    }

    plain(value.slice(last));
  };

  const wrap = (textStart: number, sourceStart: number, sourceEnd: number) => {
    if (text.length > textStart) {
      wrappers.push({
        textStart,
        textEnd: text.length,
        sourceStart,
        sourceEnd,
      });
    }
  };

  const inline = (node: MarkdownNode) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;

    if (start === undefined || end === undefined) return;
    const textStart = text.length;

    switch (node.type) {
      case 'text':
        append(node.value, start, end);
        break;
      case 'inlineCode':
        append(node.value, start, end);
        wrap(textStart, start, end);
        break;
      case 'break':
        text += '\n';
        charStarts.push(start);
        charEnds.push(end);
        break;
      case 'strong':
      case 'emphasis':
      case 'delete':
      case 'link':
      case 'linkReference':
        for (const child of node.children) inline(child);
        wrap(textStart, start, end);
        break;
      default:
        break;
    }
  };

  const block = (
    type: string,
    sourceStart: number,
    sourceEnd: number
  ): MarkdownBlock => ({
    type,
    text,
    sourceStart,
    sourceEnd,
    charStarts,
    charEnds,
    wrappers,
  });

  return { append, appendHtml, inline, block, text: () => text };
}

function containsImage(node: MarkdownNode): boolean {
  let found = false;
  visit(node, (child) => {
    if (child.type === 'image' || child.type === 'imageReference') found = true;
  });

  return found;
}

/**
 * The leaf blocks of `body` in document order, each with its rendered text
 * and where every character of it sits in the Markdown. Containers (lists,
 * blockquotes, tables) contribute their leaves; thematic breaks and link
 * definitions render no text and are left out.
 */
export function parseBlocks(body: string): MarkdownBlock[] {
  const blocks: MarkdownBlock[] = [];
  let tables = 0;

  const leaf = (
    node: MarkdownNode,
    container: string | undefined,
    cell?: MarkdownTableCellPosition
  ) => {
    const start = node.position?.start.offset;
    const end = node.position?.end.offset;

    if (start === undefined || end === undefined) return;
    const builder = blockTextBuilder(body);

    switch (node.type) {
      case 'heading':
        for (const child of node.children) builder.inline(child);
        blocks.push(builder.block(node.type, start, end));
        break;
      case 'tableCell':
        for (const child of node.children) builder.inline(child);
        blocks.push({ ...builder.block(node.type, start, end), cell });
        break;
      case 'paragraph':
        for (const child of node.children) builder.inline(child);
        blocks.push(
          builder.text().trim() === '' && containsImage(node)
            ? blockTextBuilder(body).block('image', start, end)
            : builder.block(container ?? 'paragraph', start, end)
        );
        break;
      case 'html':
        builder.appendHtml(node.value, start, end);
        blocks.push(builder.block(node.type, start, end));
        break;
      case 'code':
        builder.append(
          node.value,
          start,
          end,
          // The info string of a fence must not take the first characters.
          FENCE_OPENER.test(body.slice(start, end))
            ? lineEndAfter(body, start)
            : start
        );
        blocks.push(builder.block(node.type, start, end));
        break;
      default:
        break;
    }
  };

  const walk = (node: MarkdownNode, container: string | undefined) => {
    switch (node.type) {
      case 'root': {
        // A visualization draws as one block, however many it parses as.
        const visualizations = new Map(
          findDocVisualizations(node.children, body).map((found) => [
            found.first,
            found,
          ])
        );

        let next = 0;

        for (const [index, child] of node.children.entries()) {
          if (index < next) continue;
          const visualization = visualizations.get(index);

          if (visualization === undefined) {
            walk(child, container);
            continue;
          }

          const { html, htmlStart, last, sourceEnd, sourceStart } =
            visualization;

          const builder = blockTextBuilder(body);

          builder.append(html, htmlStart, htmlStart + html.length);
          blocks.push(builder.block('visualization', sourceStart, sourceEnd));
          next = last + 1;
        }

        break;
      }
      case 'table': {
        const table = tables++;

        for (const [row, tableRow] of node.children.entries()) {
          for (const [column, cell] of tableRow.children.entries()) {
            leaf(cell, container, { table, row, column });
          }
        }
        break;
      }
      case 'list':
      case 'footnoteDefinition':
        for (const child of node.children) walk(child, container);
        break;
      case 'blockquote':
      case 'listItem':
        for (const child of node.children) walk(child, node.type);
        break;
      default:
        leaf(node, container);
        break;
    }
  };

  walk(parseMarkdown(body), undefined);

  return blocks;
}

let lastParsedBlocks:
  | { body: string; blocks: readonly MarkdownBlock[] }
  | undefined;

/**
 * `parseBlocks(body)`, kept for the last body parsed. Placing a doc's
 * threads, measuring their highlights and anchoring a new comment all read
 * the doc on screen, many times between edits; one entry holds it without
 * growing as versions arrive. Every caller shares the result, so never
 * mutate it, and a call with a different body evicts it.
 */
export function parseBlocksMemo(body: string): readonly MarkdownBlock[] {
  if (lastParsedBlocks?.body !== body) {
    lastParsedBlocks = { body, blocks: parseBlocks(body) };
  }

  return lastParsedBlocks.blocks;
}

/**
 * The words a reader sees in Markdown, on one line: formatting dropped,
 * code kept, raw HTML reduced to its text, and blocks separated by a space.
 * Images drop unless `keepImageAlt` reads each as its alt text, as with a
 * badge that stands for a word.
 */
export function getMarkdownPlainText(
  markdown: string,
  { keepImageAlt = false }: { keepImageAlt?: boolean } = {}
): string {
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
      case 'image':
      case 'imageReference':
        if (keepImageAlt) fragments.push(` ${node.alt ?? ''} `);
        break;
      case 'html': {
        const html = stripHtmlComments(node.value);
        fragments.push(
          decodeHtmlTextEntities(
            (keepImageAlt
              ? html.replace(
                  /<img\b[^>]*>/gi,
                  (tag) => ` ${getHtmlTagAttribute(tag, 'alt') ?? ''} `
                )
              : html
            ).replace(/<[^>]*>/g, ' ')
          )
        );
        break;
      }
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

/**
 * Splits a top-level Markdown section into raw source slices. A string title
 * matches the first heading by case-insensitive rendered text. `exactHeading`
 * instead requires one heading matching the entire raw heading (including the
 * ATX marker and its depth); a duplicate makes the section ambiguous.
 */
export function splitMarkdownSection(
  markdown: string,
  title: string | { exactHeading: string }
) {
  // The Markdown parser consumes an initial BOM without counting it in
  // source offsets. Parse the suffix and translate slices back explicitly.
  const bom = markdown.startsWith('\ufeff') ? 1 : 0;
  const source = markdown.slice(bom);
  const nodes = parseMarkdown(source).children;
  const matches = (node: (typeof nodes)[number]) => {
    if (node.type !== 'heading') return false;
    if (typeof title !== 'string') {
      const start = node.position?.start.offset;
      const end = node.position?.end.offset;
      return (
        node.position?.start.column === 1 &&
        start !== undefined &&
        end !== undefined &&
        source.slice(start, end) === title.exactHeading
      );
    }
    return (
      getMarkdownNodeText(node).trim().toLowerCase() === title.toLowerCase()
    );
  };
  const index = nodes.findIndex(matches);
  const heading = nodes[index];
  if (heading?.type !== 'heading') return undefined;
  if (typeof title !== 'string' && nodes.slice(index + 1).some(matches)) {
    return undefined;
  }
  const start = heading.position?.start.offset;
  const bodyStart = heading.position?.end.offset;
  if (start === undefined || bodyStart === undefined) return undefined;
  const next = nodes
    .slice(index + 1)
    .find((node) => node.type === 'heading' && node.depth <= heading.depth);
  const end = next?.position?.start.offset ?? source.length;
  // Each piece is rendered separately, so retain document-wide link definitions.
  const definitions = nodes
    .filter((node) => node.type === 'definition')
    .map((node) =>
      source.slice(node.position?.start.offset, node.position?.end.offset)
    )
    .join('\n\n');
  return {
    before: markdown.slice(0, start + bom),
    body: source.slice(bodyStart, end),
    after: source.slice(end),
    definitions,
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
 * The HTML comments in Markdown source, in source order, leaving out
 * identical text inside code. Bots write hidden markers as these comments.
 */
export function getMarkdownHtmlComments(markdown: string): string[] {
  if (!markdown.includes('<!--')) return [];
  return getHtmlCommentRanges(markdown)
    .map(({ end, start }) => markdown.slice(start, end))
    .reverse();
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

// A newline would close a code span and split the line it sits on.
function toInlineCodeLine(value: string): string {
  return value.replace(/\s+/g, ' ');
}

/**
 * Whether `formatInlineCode` keeps the whitespace in `value` as it is, rather
 * than folding a line break, a tab, other Unicode whitespace or a run of
 * spaces to one space.
 */
export function inlineCodeKeepsWhitespace(value: string): boolean {
  return toInlineCodeLine(value) === value;
}

/**
 * Wraps a value in a code span that survives backticks inside it, so a branch
 * name or path cannot break out of the span and read as instructions.
 */
export function formatInlineCode(value: string): string {
  const singleLine = toInlineCodeLine(value);
  const longestBacktickRun = getLongestBacktickRun(singleLine);
  const fence = '`'.repeat(longestBacktickRun + 1);
  const padding = longestBacktickRun > 0 ? ' ' : '';
  return `${fence}${padding}${singleLine}${padding}${fence}`;
}
