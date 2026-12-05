import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { Text, Box } from 'ink';
import React from 'react';

import { MetaError } from '@factory/logging/errors';
import { isVideoFile } from '@factory/utils/files';
import { parseDocumentUri } from '@factory/utils/text';

import { COLORS } from '@/components/chat/themedColors';
import { wrapTextToPhysicalRows } from '@/components/chat/wrapText';
import {
  InlineImageRows,
  LocalMentionedImages,
  planSvgPlacement,
  RemoteMentionedImages,
} from '@/components/InlineImages';
import {
  MermaidCodeBlock,
  measureMermaidCodeBlockRows,
} from '@/components/MermaidCodeBlock';
import { MouseCopyRegionKind } from '@/components/mouse/enums';
import type {
  MouseCopyLayout,
  MouseCopyLine,
  MouseCopyTableRow,
} from '@/components/mouse/types';
import { shiftMouseCopyLayout } from '@/components/mouse/utils';
import { highlightCode } from '@/components/SyntaxHighlighter';
import { getI18n } from '@/i18n';
import {
  displayWidth as getDisplayWidth,
  expandTabStops,
  splitGraphemes,
} from '@/utils/displayWidth';
import {
  sanitizeHyperlinkUrl,
  supportsTerminalHyperlinks,
} from '@/utils/hyperlinks';
import { collectDefinitions } from '@/utils/markdown/parser';
import { renderTexToPlainText, renderTexToSvg } from '@/utils/markdown/tex';
import { getThemedMarkdownConfig } from '@/utils/markdown/themedConfig';
import type { MarkdownConfig, ParsedMarkdown } from '@/utils/markdown/types';
import { mentionedImagePaths } from '@/utils/mentionedImages';
import {
  linkSegment,
  renderWrappedTerminalRows,
  sanitizeTerminalText,
  segmentsText,
  segmentsWidth,
  textSegment,
} from '@/utils/terminalSegments';
import type {
  TerminalSegment,
  TerminalStyle,
} from '@/utils/terminalSegments/types';
import type { GraphicsCapability, InlineImagePlacement } from '@/utils/types';

import type {
  AlignType,
  Code,
  Definition,
  Heading,
  List,
  ListItem,
  Paragraph,
  PhrasingContent,
  RootContent,
  Table,
  TableRow,
} from 'mdast';

type Positioned = Pick<RootContent, 'position'>;

/** Rows never wrap when the caller sets no width; Ink wraps at the terminal. */
const UNBOUNDED_WIDTH = Number.MAX_SAFE_INTEGER;
const LIST_MARKER_WIDTH = 3;
const LIST_TAIL_INDENT = 2;
/** Left inset for an outermost list; nested lists already sit in item tails. */
const LIST_INDENT = 2;
/** Below this width the inset costs more readability than it adds. */
const MIN_INDENTED_LIST_WIDTH = 20;
/** Left padding between a code or math block's edge and its text. */
const CODE_TEXT_INSET = 2;
const LIST_BULLET = '• ';
/** A quote's left border and the padding after it. */
const BLOCKQUOTE_LEAD = '│ ';
/** A thematic break's width when the caller sets none. */
const DEFAULT_RULE_WIDTH = 42;

interface RenderContext {
  config: MarkdownConfig;
  definitions: ReadonlyMap<string, Definition>;
  insideListItem: boolean;
  /** Image files this document owns and has not drawn yet; absent when it owns none. */
  undrawnImages: Set<string> | undefined;
  parentColor: string | undefined;
  terminalLinksSupported: boolean;
  unfinishedFenceLine: number | undefined;
}

function withConfig(
  context: RenderContext,
  config: Partial<MarkdownConfig>
): RenderContext {
  return { ...context, config: { ...context.config, ...config } };
}

function narrowed(
  context: RenderContext,
  columns: number,
  parentColor = context.parentColor
): RenderContext {
  const { maxWidth } = context.config;
  return {
    ...withConfig(context, {
      maxWidth:
        maxWidth === undefined ? undefined : Math.max(1, maxWidth - columns),
    }),
    parentColor,
  };
}

/** Where a quote's blocks draw, past its bar. */
function quoteContext(context: RenderContext): RenderContext {
  return narrowed(
    context,
    BLOCKQUOTE_LEAD.length,
    context.config.colors.blockquote
  );
}

function thematicBreakText(context: RenderContext): string {
  return '─'.repeat(Math.max(1, context.config.maxWidth ?? DEFAULT_RULE_WIDTH));
}

/** A list's inset: none inside an item, whose tail indents it, nor where too narrow for it. */
function listIndent(context: RenderContext): number {
  const { maxWidth } = context.config;
  return context.insideListItem ||
    (maxWidth !== undefined && maxWidth < MIN_INDENTED_LIST_WIDTH)
    ? 0
    : LIST_INDENT;
}

/**
 * An item's first paragraph, drawn beside its marker in the columns the
 * marker leaves, and the blocks drawn under it.
 */
function splitListItem(
  marker: string,
  item: { children: RootContent[] },
  context: RenderContext
) {
  const [first, ...rest] = item.children;
  const head = first?.type === 'paragraph' ? first.children : undefined;
  const markerWidth = Math.max(LIST_MARKER_WIDTH, getDisplayWidth(marker));
  const { maxWidth } = context.config;
  return {
    first,
    head,
    tail: head ? rest : item.children,
    markerWidth,
    headWidth: maxWidth === undefined ? undefined : maxWidth - markerWidth,
    tailContext: {
      ...narrowed(context, LIST_TAIL_INDENT),
      insideListItem: true,
    },
  };
}

function terminalStyle(
  color: string | undefined,
  options?: Pick<TerminalStyle, 'bold' | 'italic' | 'strikethrough'>
): TerminalStyle | undefined {
  const style: TerminalStyle = {};
  if (color) style.color = color;
  if (options?.bold) style.bold = true;
  if (options?.italic) style.italic = true;
  if (options?.strikethrough) style.strikethrough = true;
  return Object.keys(style).length > 0 ? style : undefined;
}

/** Accumulates inline segments, starting a new row at each line break. */
class RowBuilder {
  readonly rows: TerminalSegment[][] = [[]];

  private readonly breakRows: boolean;

  constructor(breakRows: boolean) {
    this.breakRows = breakRows;
  }

  get current(): TerminalSegment[] {
    return this.rows[this.rows.length - 1]!;
  }

  text(value: string, style: TerminalStyle | undefined) {
    const lines = this.breakRows
      ? value.split('\n')
      : [value.replaceAll('\n', ' ')];
    lines.forEach((line, index) => {
      if (index > 0) this.rows.push([]);
      if (line) this.current.push(textSegment(line, style));
    });
  }

  segment(segment: TerminalSegment) {
    this.current.push(segment);
  }

  break() {
    if (this.breakRows) this.rows.push([]);
    else this.current.push(textSegment(' '));
  }
}

interface InlineStyle {
  bold?: boolean;
  color?: string;
  italic?: boolean;
  strikethrough?: boolean;
}

function inlineColor(
  context: RenderContext,
  style: InlineStyle,
  own: keyof MarkdownConfig['colors']
): string | undefined {
  return context.parentColor || style.color || context.config.colors[own];
}

/** Autolink literals show their own text as the label; nothing to repeat. */
function isLiteralLink(url: string, labelText: string): boolean {
  return (
    url === labelText ||
    url === `http://${labelText}` ||
    url === `mailto:${labelText}`
  );
}

/**
 * A terminal can't open `document://`, so a shared-folder doc links to its
 * file in the docs folder. A file URL can't jump to a heading, so the heading
 * is dropped.
 */
function terminalLinkUrl(url: string, docsRoot: string | undefined): string {
  const doc = docsRoot === undefined ? undefined : parseDocumentUri(url);
  return doc && docsRoot !== undefined
    ? pathToFileURL(path.join(docsRoot, doc.path)).href
    : url;
}

function appendLink(
  builder: RowBuilder,
  markdownUrl: string,
  label: TerminalSegment[],
  style: InlineStyle,
  context: RenderContext
) {
  const url = terminalLinkUrl(markdownUrl, context.config.docsRoot);
  const sanitizedUrl = sanitizeHyperlinkUrl(url);
  const link =
    context.terminalLinksSupported && sanitizedUrl
      ? linkSegment(sanitizedUrl, label)
      : null;
  if (link) {
    builder.segment(link);
    return;
  }
  for (const segment of label) builder.segment(segment);
  if (url && !isLiteralLink(url, segmentsText(label))) {
    builder.text(` (${url})`, terminalStyle(style.color, style));
  }
}

/** An image's label; a video, which the terminal cannot play, says so. */
function mediaLabel(url: string, alt: string | null | undefined): string {
  const label = alt || url;
  return isVideoFile(url)
    ? getI18n().t('common:toolDisplay.markdownVideoLabel', { label })
    : label;
}

function appendPhrasing(
  builder: RowBuilder,
  nodes: readonly PhrasingContent[],
  context: RenderContext,
  style: InlineStyle
): void {
  const textStyle = terminalStyle(context.parentColor || style.color, style);
  const linkStyle: InlineStyle = {
    ...style,
    color: inlineColor(context, style, 'link'),
  };
  const linkLabel = (
    content: readonly PhrasingContent[] | string
  ): TerminalSegment[] => {
    const labelBuilder = new RowBuilder(false);
    if (typeof content === 'string') {
      labelBuilder.text(content, terminalStyle(linkStyle.color, linkStyle));
    } else {
      appendPhrasing(labelBuilder, content, context, linkStyle);
    }
    return labelBuilder.current;
  };
  for (const node of nodes) {
    switch (node.type) {
      case 'text':
      case 'html':
        builder.text(node.value, textStyle);
        break;
      case 'break':
        builder.break();
        break;
      case 'strong':
        appendPhrasing(builder, node.children, context, {
          ...style,
          bold: true,
          color: inlineColor(context, style, 'bold'),
        });
        break;
      case 'emphasis':
        appendPhrasing(builder, node.children, context, {
          ...style,
          italic: true,
          color: inlineColor(context, style, 'italic'),
        });
        break;
      case 'delete':
        appendPhrasing(builder, node.children, context, {
          ...style,
          strikethrough: true,
          color: inlineColor(context, style, 'strikethrough'),
        });
        break;
      case 'inlineCode':
        builder.segment(
          textSegment(
            // CommonMark shows a code span's line endings as spaces; the
            // parser keeps them in the value, and sanitizing drops them.
            node.value.replace(/\r\n?|\n/g, ' '),
            terminalStyle(inlineColor(context, style, 'code'), {
              ...style,
              bold: true,
            })
          )
        );
        break;
      case 'inlineMath':
        builder.segment(
          textSegment(
            renderTexToPlainText(node.value) ?? node.value,
            terminalStyle(inlineColor(context, style, 'code'), {
              ...style,
              italic: true,
            })
          )
        );
        break;
      case 'link':
        appendLink(
          builder,
          node.url,
          linkLabel(node.children),
          linkStyle,
          context
        );
        break;
      case 'image':
        appendLink(
          builder,
          node.url,
          linkLabel(mediaLabel(node.url, node.alt)),
          linkStyle,
          context
        );
        break;
      // The parser only emits references whose definition exists in the
      // same document, so the lookup is total.
      case 'linkReference':
        appendLink(
          builder,
          context.definitions.get(node.identifier)?.url ?? '',
          linkLabel(node.children),
          linkStyle,
          context
        );
        break;
      case 'imageReference': {
        const url = context.definitions.get(node.identifier)?.url ?? '';
        appendLink(
          builder,
          url,
          linkLabel(mediaLabel(url, node.alt)),
          linkStyle,
          context
        );
        break;
      }
      case 'footnoteReference':
        builder.text(`[^${node.label ?? node.identifier}]`, textStyle);
        break;
      default: {
        const exhaustive: never = node;
        return exhaustive;
      }
    }
  }
}

function wrapRows(
  rows: readonly TerminalSegment[][],
  context: RenderContext
): string[] {
  const width = context.config.maxWidth ?? UNBOUNDED_WIDTH;
  return rows.flatMap((row) => renderWrappedTerminalRows(row, width));
}

/** A row a terminal draws, without its styling and links. */
function plainRow(row: string): string {
  return sanitizeTerminalText(row).normalize('NFC');
}

/**
 * What joins each of `rows`, wrapped from `source`, to the next: the
 * whitespace the row ends with and any the wrap left out. None for the last
 * row, nor from a row on that isn't the source's next text, as where a
 * character too wide for the row was cut to an ellipsis. The rows hold the
 * source's tabs expanded, so they are matched against it expanded.
 */
function getWrapJoins(
  source: string,
  rows: readonly string[]
): (string | undefined)[] {
  const text = expandTabStops(source).normalize('NFC');
  const joins: (string | undefined)[] = rows.map(() => undefined);
  let at = 0;
  for (let index = 0; index < rows.length - 1; index++) {
    const row = rows[index]!;
    const next = rows[index + 1]!;
    if (!text.startsWith(row, at)) break;
    at += row.length;
    let resume = at;
    if (!text.startsWith(next, at)) {
      while (/\s/.test(text[resume] ?? '')) resume++;
      if (!text.startsWith(next, resume)) break;
    }
    joins[index] = row.slice(row.trimEnd().length) + text.slice(at, resume);
    at = resume;
  }
  return joins;
}

function renderRows(
  rows: readonly TerminalSegment[][],
  context: RenderContext,
  key: string
): React.ReactNode {
  const lines = wrapRows(rows, context);
  return (
    <Text key={key} bold={context.config.bold} italic={context.config.italic}>
      {lines.join('\n') || ' '}
    </Text>
  );
}

function renderInline(
  nodes: readonly PhrasingContent[],
  context: RenderContext,
  key: string,
  style: InlineStyle = {}
): React.ReactNode {
  const builder = new RowBuilder(true);
  appendPhrasing(builder, nodes, context, style);
  return renderRows(builder.rows, context, key);
}

function renderCodeLines(
  content: string,
  config: MarkdownConfig,
  language: string | undefined
): React.ReactNode {
  if (!config.syntaxHighlighting) {
    return (
      <Text color={COLORS.text.info} italic={config.italic}>
        {content || ' '}
      </Text>
    );
  }

  return highlightCode(content, language, config.syntaxConfig, config.italic);
}

/** The cells a Mermaid block draws its image in: none while its fence is open. */
function mermaidImageCells(
  node: Code,
  context: RenderContext
): MarkdownConfig['imageCells'] {
  const unfinished =
    context.unfinishedFenceLine !== undefined &&
    node.position?.start.line === context.unfinishedFenceLine;
  return unfinished ? undefined : context.config.imageCells;
}

function renderCodeBlock(
  node: Code,
  context: RenderContext,
  key: string
): React.ReactNode {
  const { config } = context;
  const language = node.lang ? sanitizeTerminalText(node.lang) : undefined;
  const content = node.value
    .split('\n')
    .map((line) => sanitizeTerminalText(line))
    .join('\n');
  if (language?.toLowerCase() === 'mermaid' && config.allowMermaid) {
    return (
      <MermaidCodeBlock
        key={key}
        source={content}
        maxWidth={config.maxWidth}
        showCodeLanguage={config.showCodeLanguage}
        italic={config.italic}
        imageCells={mermaidImageCells(node, context)}
      />
    );
  }
  return (
    <Box
      key={key}
      flexDirection="column"
      borderLeft
      borderColor={COLORS.text.muted}
      width={config.maxWidth}
    >
      {config.showCodeLanguage && language ? (
        <Box>
          <Text color={COLORS.text.muted} italic>
            {language}
          </Text>
        </Box>
      ) : null}
      <Box paddingLeft={CODE_TEXT_INSET} width="100%">
        {renderCodeLines(content, config, language)}
      </Box>
    </Box>
  );
}

/** Formulas draw in the color around them, else the code color. */
function mathColor(context: RenderContext): string {
  return context.parentColor || context.config.colors.code;
}

type MathBlock =
  | { kind: 'text'; rows: string[] }
  | {
      kind: 'image';
      placement: InlineImagePlacement;
      cellPixels: GraphicsCapability['cellPixels'];
    };

/**
 * How a display formula draws, for measuring and drawing alike: its text
 * form, else an image where this text draws images, else its source.
 */
function planMathBlock(value: string, context: RenderContext): MathBlock {
  const { imageCells, maxWidth } = context.config;
  const text = renderTexToPlainText(value, true);
  if (text === undefined && imageCells && maxWidth !== undefined) {
    const svg = renderTexToSvg(value, mathColor(context));
    const placement =
      svg === undefined
        ? undefined
        : planSvgPlacement(svg, imageCells, maxWidth - CODE_TEXT_INSET);
    if (placement) return { kind: 'image', placement, cellPixels: imageCells };
  }
  return {
    kind: 'text',
    rows: (text ?? value).split('\n').filter((row) => row.length > 0),
  };
}

function renderMathBlock(
  value: string,
  context: RenderContext,
  key: string
): React.ReactNode {
  const block = planMathBlock(value, context);
  return (
    <Box
      key={key}
      flexDirection="column"
      paddingLeft={CODE_TEXT_INSET}
      width={context.config.maxWidth}
    >
      {block.kind === 'image' ? (
        <InlineImageRows
          placement={block.placement}
          cellPixels={block.cellPixels}
        />
      ) : (
        <Text color={mathColor(context)} italic>
          {block.rows.join('\n') || ' '}
        </Text>
      )}
    </Box>
  );
}

function hasBlankLineBetween(previous: Positioned, next: Positioned): boolean {
  const previousEnd = previous.position?.end.line;
  const nextStart = next.position?.start.line;
  return (
    previousEnd !== undefined &&
    nextStart !== undefined &&
    nextStart > previousEnd + 1
  );
}

/** Blocks that always stand apart from their neighbours. */
function isSpacedBlock(node: RootContent): boolean {
  return (
    node.type === 'heading' ||
    node.type === 'code' ||
    node.type === 'math' ||
    node.type === 'table'
  );
}

function needsSpacer(previous: RootContent, next: RootContent): boolean {
  return (
    hasBlankLineBetween(previous, next) ||
    isSpacedBlock(previous) ||
    isSpacedBlock(next)
  );
}

/**
 * Sibling blocks occupy disjoint source ranges, so the start offset the
 * parser records on every node identifies a block across re-renders of
 * append-only streamed text.
 */
function sourceKey(prefix: string, node: Positioned): string {
  return `${prefix}-${node.position?.start.offset}`;
}

/** The images a block names that the document owns and has not drawn yet. */
function renderMentionedImages(
  block: Paragraph | Heading | Table,
  context: RenderContext,
  key: string
): React.ReactNode {
  const claims = context.config.mentionClaims;
  const undrawn = context.undrawnImages;
  if (!claims || !undrawn?.size) return null;
  const keys = mentionedImagePaths(
    block,
    context.definitions,
    claims.scope
  ).filter((filePath) => undrawn.delete(filePath));
  if (keys.length === 0) return null;
  return claims.scope.kind === 'remote' ? (
    <RemoteMentionedImages
      key={`${key}-images`}
      scope={claims.scope}
      keys={keys}
      maxCols={context.config.maxWidth}
    />
  ) : (
    <LocalMentionedImages
      key={`${key}-images`}
      paths={keys}
      maxCols={context.config.maxWidth}
    />
  );
}

function renderBlocks(
  nodes: readonly RootContent[],
  context: RenderContext,
  keyPrefix: string
): React.ReactNode[] {
  const elements: React.ReactNode[] = [];
  let previous: RootContent | undefined;
  for (const node of nodes) {
    // Metadata and definitions occupy no rows or separators.
    if (node.type === 'definition' || node.type === 'yaml') continue;
    const key = sourceKey(keyPrefix, node);
    if (previous && needsSpacer(previous, node)) {
      elements.push(<Text key={`${key}-spacer`}> </Text>);
    }
    // eslint-disable-next-line no-use-before-define -- containers recurse into the block dispatcher that renders them
    const element = renderBlock(node, context, key);
    if (element !== null) elements.push(element);
    if (
      node.type === 'paragraph' ||
      node.type === 'heading' ||
      node.type === 'table'
    ) {
      const images = renderMentionedImages(node, context, key);
      if (images !== null) elements.push(images);
    }
    previous = node;
  }
  return elements;
}

function listMarker(list: List, item: ListItem, index: number): string {
  if (item.checked !== null && item.checked !== undefined) {
    return item.checked ? '[x] ' : '[ ] ';
  }
  if (list.ordered) return `${(list.start ?? 1) + index}. `;
  return LIST_BULLET;
}

function renderListItem(
  marker: string,
  item: { children: RootContent[] },
  context: RenderContext,
  key: string
): React.ReactNode {
  const { first, head, tail, headWidth, tailContext } = splitListItem(
    marker,
    item,
    context
  );
  // A head beside its marker wraps to the columns the marker leaves.
  const headContext =
    headWidth !== undefined && headWidth > 0
      ? withConfig(context, { maxWidth: headWidth })
      : context;
  // Claim head mentions before the tail can claim the same files.
  const headImages =
    first?.type === 'paragraph'
      ? renderMentionedImages(first, headContext, `${key}-head`)
      : null;
  const tailBlocks =
    tail.length > 0 ? (
      <Box paddingLeft={LIST_TAIL_INDENT} flexDirection="column">
        {first && head && needsSpacer(first, tail[0]!) ? <Text> </Text> : null}
        {renderBlocks(tail, tailContext, `${key}-tail`)}
      </Box>
    ) : null;
  const markerText = (
    <Text color={context.parentColor} italic={context.config.italic}>
      {marker}
    </Text>
  );

  // The marker alone fills the row: stack it above the content instead of
  // squeezing the content into zero columns.
  if (headWidth !== undefined && headWidth <= 0) {
    return (
      <Box key={key} flexDirection="column">
        {renderRows(
          [[textSegment(marker.trimEnd(), terminalStyle(context.parentColor))]],
          context,
          `${key}-marker`
        )}
        {head ? renderInline(head, context, `${key}-head`) : null}
        {headImages}
        {tailBlocks}
      </Box>
    );
  }

  return (
    <Box key={key} flexDirection="column">
      <Box flexDirection="row">
        <Box minWidth={LIST_MARKER_WIDTH} flexShrink={0}>
          {markerText}
        </Box>
        <Box flexGrow={1} flexShrink={1} flexDirection="column">
          {head ? renderInline(head, headContext, `${key}-head`) : null}
          {headImages}
        </Box>
      </Box>
      {tailBlocks}
    </Box>
  );
}

function renderList(list: List, context: RenderContext, key: string) {
  const indent = listIndent(context);
  const itemContext = narrowed(context, indent);
  const items: React.ReactNode[] = [];
  list.children.forEach((item, index) => {
    const itemKey = sourceKey(key, item);
    if (index > 0 && hasBlankLineBetween(list.children[index - 1]!, item)) {
      items.push(<Text key={`${itemKey}-gap`}> </Text>);
    }
    items.push(
      renderListItem(listMarker(list, item, index), item, itemContext, itemKey)
    );
  });
  return (
    <Box key={key} flexDirection="column" paddingLeft={indent}>
      {items}
    </Box>
  );
}

/** Widest whitespace-free run; the cell wrapper breaks only inside wider runs. */
function getLongestWordWidth(segments: TerminalSegment[]): number {
  let longestWord = 1;
  for (const word of segmentsText(segments).split(/\s+/)) {
    longestWord = Math.max(longestWord, getDisplayWidth(word));
  }
  return longestWord;
}

/**
 * Max-min fair split of `availableWidth`: a column that fits an equal share of
 * what is left keeps its full width, and the wider columns split the rest
 * evenly.
 */
function fairColumnWidths(
  idealWidths: number[],
  availableWidth: number
): number[] {
  const widths = [...idealWidths];
  const narrowestFirst = idealWidths
    .map((_width, column) => column)
    .sort((left, right) => idealWidths[left]! - idealWidths[right]!);
  let remainingWidth = availableWidth;
  for (const [position, column] of narrowestFirst.entries()) {
    const openColumns = narrowestFirst.length - position;
    const share = Math.floor(remainingWidth / openColumns);
    if (idealWidths[column]! <= share) {
      remainingWidth -= idealWidths[column]!;
      continue;
    }
    // Every open column is wider than the share; the widest take the remainder.
    const spareCells = remainingWidth - share * openColumns;
    narrowestFirst.slice(position).forEach((openColumn, offset) => {
      widths[openColumn] = share + (offset >= openColumns - spareCells ? 1 : 0);
    });
    break;
  }
  return widths;
}

const sumWidths = (widths: readonly number[]): number =>
  widths.reduce((sum, width) => sum + width, 0);

const TABLE_COLUMN_SEPARATOR = ' │ ';
/**
 * Narrowest grid column that still reads as words. A table whose columns
 * cannot all get min(longest word, this) is drawn as records instead.
 */
const MIN_READABLE_COLUMN_WIDTH = 8;
const RECORD_VALUE_INDENT = 2;

interface TableLine {
  text: string;
  role: 'header' | 'rule' | 'cell';
  /** A grid's table row the line draws part of, with each of its cells. */
  table?: MouseCopyTableRow;
  /** Where a record's value wraps on: what joins the line to the next. */
  join?: string;
  /** Columns before a record's text, as its wrapped value is indented. */
  indent?: number;
}

/**
 * Each column starts at its readable floor, then grows toward its longest word
 * by a fair share so unspaced text (URLs, CJK) cannot starve the rest.
 * Leftover width then follows the remaining text so row heights balance.
 */
function gridColumnWidths(
  idealWidths: number[],
  wordWidths: number[],
  floorWidths: number[],
  availableWidth: number
): number[] {
  if (sumWidths(idealWidths) <= availableWidth) return idealWidths;
  const wholeWordWidths = fairColumnWidths(
    wordWidths.map((width, column) => width - floorWidths[column]!),
    availableWidth - sumWidths(floorWidths)
  ).map((width, column) => width + floorWidths[column]!);
  const remainingWidth = availableWidth - sumWidths(wholeWordWidths);
  const extraIdealWidths = idealWidths.map(
    (width, column) => width - wholeWordWidths[column]!
  );
  const totalExtraIdealWidth = sumWidths(extraIdealWidths);
  const widths = wholeWordWidths.map(
    (width, column) =>
      width +
      Math.floor(
        (extraIdealWidths[column]! / totalExtraIdealWidth) * remainingWidth
      )
  );
  for (
    let assignedWidth = sumWidths(widths);
    assignedWidth < availableWidth;
    assignedWidth++
  ) {
    let targetColumn = 0;
    for (let column = 1; column < widths.length; column++) {
      if (
        idealWidths[column]! - widths[column]! >
        idealWidths[targetColumn]! - widths[targetColumn]!
      ) {
        targetColumn = column;
      }
    }
    widths[targetColumn]!++;
  }
  return widths;
}

function padCell(text: string, width: number, alignment: AlignType): string {
  const padding = width - getDisplayWidth(text);
  if (padding <= 0) return text;
  if (alignment === 'right') return ' '.repeat(padding) + text;
  if (alignment === 'center') {
    const leftPad = Math.floor(padding / 2);
    return ' '.repeat(leftPad) + text + ' '.repeat(padding - leftPad);
  }
  return text + ' '.repeat(padding);
}

function layoutGrid(
  headerCells: TerminalSegment[][],
  bodyCells: TerminalSegment[][][],
  colWidths: number[],
  alignments: AlignType[],
  copy: boolean
): TableLine[] {
  const separatorWidth = getDisplayWidth(TABLE_COLUMN_SEPARATOR);
  const cellStarts = colWidths.map(
    (_, column) =>
      sumWidths(colWidths.slice(0, column)) + column * separatorWidth
  );
  const rowLines = (
    cells: TerminalSegment[][],
    role: TableLine['role'],
    row: number
  ): TableLine[] => {
    const wrapped = cells.map((cell, column) =>
      renderWrappedTerminalRows(cell, colWidths[column]!)
    );
    const texts = copy ? cells.map(segmentsText) : [];
    const joins = texts.map((text, column) =>
      getWrapJoins(text, wrapped[column]!.map(plainRow))
    );
    const rowHeight = Math.max(...wrapped.map((lines) => lines.length));
    return Array.from({ length: rowHeight }, (_, lineIndex) => ({
      role,
      text: wrapped
        .map((lines, column) =>
          padCell(
            lines[lineIndex] ?? '',
            colWidths[column]!,
            alignments[column] ?? null
          )
        )
        .join(TABLE_COLUMN_SEPARATOR),
      ...(copy
        ? {
            table: {
              row,
              cells: texts.map((text, column) => {
                const join = joins[column]![lineIndex];
                return {
                  start: cellStarts[column]!,
                  end: cellStarts[column]! + colWidths[column]! - 1,
                  text,
                  ...(join === undefined ? {} : { join }),
                };
              }),
            },
          }
        : {}),
    }));
  };
  const separator = colWidths
    .map((width, column) => {
      const align = alignments[column];
      if (align === 'center' && width > 2) return `:${'-'.repeat(width - 2)}:`;
      if (align === 'right' && width > 1) return `${'-'.repeat(width - 1)}:`;
      if (align === 'left' && width > 1) return `:${'-'.repeat(width - 1)}`;
      return '-'.repeat(width);
    })
    .join(TABLE_COLUMN_SEPARATOR.replaceAll(' ', '-'));
  return [
    ...rowLines(headerCells, 'header', 0),
    { text: separator, role: 'rule' },
    ...bodyCells.flatMap((cells, row) => rowLines(cells, 'cell', row + 1)),
  ];
}

/** Cell segments keep their own styling; `style` fills what they leave unset. */
function withBaseStyle(
  segments: TerminalSegment[],
  style: TerminalStyle | undefined
): TerminalSegment[] {
  return segments.map((segment) =>
    segment.kind === 'text'
      ? { ...segment, style: { ...style, ...segment.style } }
      : { ...segment, label: withBaseStyle(segment.label, style) }
  );
}

/**
 * One `Header: value` line per column for each body row, with wrapped value
 * lines indented under it and a blank line between rows.
 */
function layoutRecords(
  headerCells: TerminalSegment[][],
  bodyCells: TerminalSegment[][][],
  width: number,
  copy: boolean
): TableLine[] {
  // The inset gives way before any grapheme would have to become an ellipsis.
  const widestGrapheme = Math.max(
    1,
    ...[...headerCells, ...bodyCells.flat()].flatMap((cell) =>
      splitGraphemes(segmentsText(cell)).map(getDisplayWidth)
    )
  );
  const indent = Math.max(
    0,
    Math.min(RECORD_VALUE_INDENT, width - widestGrapheme)
  );
  const labelStyle = terminalStyle(COLORS.text.info, { bold: true });
  const labels = headerCells.map((cell) => [
    ...withBaseStyle(cell, labelStyle),
    textSegment(':', labelStyle),
  ]);
  const records =
    bodyCells.length > 0 ? bodyCells : [headerCells.map(() => [])];
  return records.flatMap((cells, record) => [
    ...(record > 0 ? [{ text: ' ', role: 'cell' as const }] : []),
    ...cells.flatMap((cell, column) => {
      const segments =
        cell.length > 0
          ? [...labels[column]!, textSegment(' '), ...cell]
          : labels[column]!;
      const lines = renderWrappedTerminalRows(segments, width - indent);
      const joins = copy
        ? getWrapJoins(segmentsText(segments), lines.map(plainRow))
        : [];
      return lines.map((text, lineIndex) => {
        const join = joins[lineIndex];
        return {
          text: lineIndex > 0 ? ' '.repeat(indent) + text : text,
          role: 'cell' as const,
          ...(lineIndex > 0 ? { indent } : {}),
          ...(join === undefined ? {} : { join }),
        };
      });
    }),
  ]);
}

/**
 * The terminal lines a table draws. Rendering and row measurement both read
 * this, so a table always measures exactly the rows it draws. Only a copy
 * asks for how its cells and wrapped values lay out.
 */
function layoutTable(
  table: Table,
  context: RenderContext,
  copy = false
): TableLine[] {
  const [headerRow, ...bodyRows] = table.children;
  const columnCount = headerRow?.children.length ?? 0;
  if (!headerRow || columnCount === 0) return [];
  const terminalWidth = Math.max(1, Math.floor(context.config.maxWidth ?? 100));

  // Each cell becomes terminal segments exactly once; column widths and the
  // rendered rows read the same segments, so links and math measure as drawn.
  const cellSegments = (row: TableRow): TerminalSegment[][] =>
    Array.from({ length: columnCount }, (_, column) => {
      const builder = new RowBuilder(false);
      appendPhrasing(
        builder,
        row.children[column]?.children ?? [],
        context,
        {}
      );
      return builder.current;
    });
  const headerCells = cellSegments(headerRow);
  const bodyCells = bodyRows.map(cellSegments);
  const columnMax = (measure: (cell: TerminalSegment[]) => number) =>
    Array.from({ length: columnCount }, (_, column) =>
      Math.max(
        1,
        measure(headerCells[column]!),
        ...bodyCells.map((cells) => measure(cells[column]!))
      )
    );

  const wordWidths = columnMax(getLongestWordWidth);
  const floorWidths = wordWidths.map((width) =>
    Math.min(width, MIN_READABLE_COLUMN_WIDTH)
  );
  const gridWidth =
    terminalWidth - (columnCount - 1) * getDisplayWidth(TABLE_COLUMN_SEPARATOR);
  if (sumWidths(floorWidths) > gridWidth) {
    return layoutRecords(headerCells, bodyCells, terminalWidth, copy);
  }
  return layoutGrid(
    headerCells,
    bodyCells,
    gridColumnWidths(
      columnMax(segmentsWidth),
      wordWidths,
      floorWidths,
      gridWidth
    ),
    table.align ?? [],
    copy
  );
}

function renderTable(table: Table, context: RenderContext, key: string) {
  const lines = layoutTable(table, context);
  if (lines.length === 0) return null;
  const roleColor = {
    header: COLORS.text.info,
    rule: COLORS.text.muted,
    cell: undefined,
  };
  return (
    <Box key={key} flexDirection="column">
      {lines.map((line, lineIndex) => (
        <Text
          key={`${key}-${lineIndex}`}
          bold={line.role === 'header'}
          italic={context.config.italic}
          color={roleColor[line.role]}
        >
          {line.text}
        </Text>
      ))}
    </Box>
  );
}

function renderBlock(
  node: RootContent,
  context: RenderContext,
  key: string
): React.ReactNode {
  switch (node.type) {
    case 'paragraph':
      return renderInline(node.children, context, key);
    case 'heading':
      return renderInline(node.children, context, key, {
        bold: true,
        color: context.parentColor || context.config.colors.heading,
      });
    case 'code':
      return renderCodeBlock(node, context, key);
    case 'math':
      return renderMathBlock(node.value, context, key);
    case 'blockquote':
      return (
        <Box
          key={key}
          flexDirection="column"
          width={context.config.maxWidth}
          paddingLeft={1}
          borderStyle="single"
          borderLeft
          borderRight={false}
          borderTop={false}
          borderBottom={false}
          borderColor={context.config.colors.blockquote}
        >
          {renderBlocks(node.children, quoteContext(context), key)}
        </Box>
      );
    case 'list':
      return renderList(node, context, key);
    case 'table':
      return renderTable(node, context, key);
    case 'thematicBreak':
      return (
        <Text
          key={key}
          color={COLORS.text.muted}
          italic={context.config.italic}
        >
          {thematicBreakText(context)}
        </Text>
      );
    case 'html': {
      const builder = new RowBuilder(true);
      builder.text(node.value, terminalStyle(context.parentColor));
      return renderRows(builder.rows, context, key);
    }
    case 'footnoteDefinition':
      return renderListItem(
        `[^${node.label ?? node.identifier}] `,
        node,
        context,
        key
      );
    case 'definition':
    case 'yaml':
      return null;
    case 'break':
    case 'delete':
    case 'emphasis':
    case 'footnoteReference':
    case 'image':
    case 'imageReference':
    case 'inlineCode':
    case 'inlineMath':
    case 'link':
    case 'linkReference':
    case 'listItem':
    case 'strong':
    case 'tableCell':
    case 'tableRow':
    case 'text':
      throw new MetaError('Unexpected Markdown block', {
        reason: `unexpected_markdown_block_${node.type}`,
      });
    default: {
      const exhaustive: never = node;
      return exhaustive;
    }
  }
}

function createRenderContext(
  { root, unfinishedFenceLine }: ParsedMarkdown,
  config: MarkdownConfig,
  parentColor: string | undefined
): RenderContext {
  return {
    config,
    definitions: collectDefinitions(root.children),
    insideListItem: false,
    undrawnImages: config.mentionClaims
      ? new Set(config.mentionClaims.keys)
      : undefined,
    parentColor,
    terminalLinksSupported:
      config.allowTerminalLinks && supportsTerminalHyperlinks(),
    unfinishedFenceLine,
  };
}

/**
 * Renders mdast block nodes to Ink elements. Inline content becomes styled
 * terminal rows wrapped to `config.maxWidth`; nested emphasis, links, code,
 * and math compose through the standard tree instead of a flat token list.
 */
export function renderMarkdown(
  parsed: ParsedMarkdown,
  config?: MarkdownConfig,
  parentColor?: string
): React.ReactNode[] {
  return renderBlocks(
    parsed.root.children,
    createRenderContext(
      parsed,
      config || getThemedMarkdownConfig(),
      parentColor
    ),
    'md'
  );
}

/** Rows `lines` take once Ink wraps each at `width`; unbounded lines never wrap. */
function wrappedLineRowCount(
  lines: readonly string[],
  width: number | undefined
): number {
  if (width === undefined) return lines.length;
  return lines.reduce(
    (sum, line) =>
      sum + wrapTextToPhysicalRows(line, Math.max(1, width)).length,
    0
  );
}

function measureCodeBlockRows(node: Code, context: RenderContext): number {
  const { config } = context;
  const language = node.lang ? sanitizeTerminalText(node.lang) : undefined;
  const lines = node.value
    .split('\n')
    .map((line) => sanitizeTerminalText(line));
  if (language?.toLowerCase() === 'mermaid' && config.allowMermaid) {
    return measureMermaidCodeBlockRows({
      source: lines.join('\n'),
      maxWidth: config.maxWidth,
      showCodeLanguage: config.showCodeLanguage,
      imageCells: mermaidImageCells(node, context),
    });
  }
  const labelRows =
    config.showCodeLanguage && language
      ? wrappedLineRowCount([language], config.maxWidth)
      : 0;
  if (config.syntaxHighlighting && !lines.join('\n').trim())
    return labelRows + 1;
  // Gutter lines truncate instead of wrapping.
  if (config.syntaxHighlighting && config.syntaxConfig.showLineNumbers) {
    return labelRows + lines.length;
  }
  const textWidth =
    config.maxWidth === undefined
      ? undefined
      : config.maxWidth - CODE_TEXT_INSET;
  return labelRows + wrappedLineRowCount(lines, textWidth);
}

function measureInlineRows(
  nodes: readonly PhrasingContent[],
  context: RenderContext
): number {
  const builder = new RowBuilder(true);
  appendPhrasing(builder, nodes, context, {});
  return Math.max(1, wrapRows(builder.rows, context).length);
}

/**
 * Measures nested blocks. Containers take it as a parameter because they and
 * the block measurer recurse into each other.
 */
type MeasureBlocks = (
  nodes: readonly RootContent[],
  context: RenderContext
) => number;

function measureListItemRows(
  marker: string,
  item: { children: RootContent[] },
  context: RenderContext,
  measureBlocks: MeasureBlocks
): number {
  const { first, head, tail, headWidth, tailContext } = splitListItem(
    marker,
    item,
    context
  );
  const tailRows =
    tail.length > 0
      ? (first && head && needsSpacer(first, tail[0]!) ? 1 : 0) +
        measureBlocks(tail, tailContext)
      : 0;
  if (headWidth !== undefined && headWidth <= 0) {
    const markerRows = Math.max(
      1,
      wrapRows([[textSegment(marker.trimEnd())]], context).length
    );
    return (
      markerRows + (head ? measureInlineRows(head, context) : 0) + tailRows
    );
  }
  const headRows = head
    ? measureInlineRows(
        head,
        withConfig(context, {
          maxWidth:
            headWidth === undefined ? undefined : Math.max(1, headWidth),
        })
      )
    : 1;
  return headRows + tailRows;
}

function measureListRows(
  list: List,
  context: RenderContext,
  measureBlocks: MeasureBlocks
): number {
  const itemContext = narrowed(context, listIndent(context));
  return list.children.reduce(
    (sum, item, index) =>
      sum +
      (index > 0 && hasBlankLineBetween(list.children[index - 1]!, item)
        ? 1
        : 0) +
      measureListItemRows(
        listMarker(list, item, index),
        item,
        itemContext,
        measureBlocks
      ),
    0
  );
}

function measureBlockRows(
  node: RootContent,
  context: RenderContext,
  measureBlocks: MeasureBlocks
): number {
  switch (node.type) {
    case 'paragraph':
    case 'heading':
      return measureInlineRows(node.children, context);
    case 'code':
      return measureCodeBlockRows(node, context);
    case 'math': {
      const block = planMathBlock(node.value, context);
      if (block.kind === 'image') return block.placement.rows;
      const { maxWidth } = context.config;
      return wrappedLineRowCount(
        block.rows.length > 0 ? block.rows : [' '],
        maxWidth === undefined ? undefined : maxWidth - CODE_TEXT_INSET
      );
    }
    case 'blockquote':
      return measureBlocks(node.children, quoteContext(context));
    case 'list':
      return measureListRows(node, context, measureBlocks);
    case 'table':
      return layoutTable(node, context).length;
    case 'thematicBreak':
      return 1;
    case 'html': {
      const builder = new RowBuilder(true);
      builder.text(node.value, undefined);
      return Math.max(1, wrapRows(builder.rows, context).length);
    }
    case 'footnoteDefinition':
      return measureListItemRows(
        `[^${node.label ?? node.identifier}] `,
        node,
        context,
        measureBlocks
      );
    case 'definition':
    case 'yaml':
      return 0;
    case 'break':
    case 'delete':
    case 'emphasis':
    case 'footnoteReference':
    case 'image':
    case 'imageReference':
    case 'inlineCode':
    case 'inlineMath':
    case 'link':
    case 'linkReference':
    case 'listItem':
    case 'strong':
    case 'tableCell':
    case 'tableRow':
    case 'text':
      throw new MetaError('Unexpected Markdown block', {
        reason: `unexpected_markdown_block_${node.type}`,
      });
    default: {
      const exhaustive: never = node;
      return exhaustive;
    }
  }
}

function measureBlocksRows(
  nodes: readonly RootContent[],
  context: RenderContext
): number {
  let rows = 0;
  let previous: RootContent | undefined;
  for (const node of nodes) {
    if (node.type === 'definition' || node.type === 'yaml') continue;
    if (previous && needsSpacer(previous, node)) rows += 1;
    rows += measureBlockRows(node, context, measureBlocksRows);
    previous = node;
  }
  return rows;
}

/**
 * The terminal rows `renderMarkdown` output fills, without laying it out:
 * callers that show a fixed number of rows need the total during render.
 * Exact for every block whose rows the renderer wraps itself; Ink wraps code
 * and math lines, which this counts with the chat wrapper, a Mermaid block
 * counts as MermaidCodeBlock draws it, and a formula drawn as an image counts
 * its image rows.
 */
export function measureMarkdownRows(
  parsed: ParsedMarkdown,
  config: MarkdownConfig = getThemedMarkdownConfig()
): number {
  return measureBlocksRows(
    parsed.root.children,
    createRenderContext(parsed, config, undefined)
  );
}

/** Rows only their renderer knows the text of, such as an image's. */
function unknownCopyLines(count: number): MouseCopyLine[] {
  return Array.from({ length: count }, () => ({ text: undefined }));
}

function copyLine(
  text: string,
  region: string,
  kind: MouseCopyRegionKind,
  extra: Partial<MouseCopyLayout> = {}
): MouseCopyLine {
  return { text, layout: { region, kind, content: 0, ...extra } };
}

/** `lines` drawn after `lead`, the first after `firstLead`. */
function indentCopyLines(
  lines: readonly MouseCopyLine[],
  lead: string,
  firstLead = lead
): MouseCopyLine[] {
  return lines.map((line, index) => {
    const before = index === 0 ? firstLead : lead;
    return {
      text: line.text === undefined ? undefined : before + line.text,
      ...(line.layout
        ? {
            layout: shiftMouseCopyLayout(line.layout, getDisplayWidth(before)),
          }
        : {}),
    };
  });
}

function wrapCopyLines(
  rows: readonly TerminalSegment[][],
  context: RenderContext,
  region: string
): MouseCopyLine[] {
  const width = context.config.maxWidth ?? UNBOUNDED_WIDTH;
  return rows.flatMap((row) => {
    const lines = renderWrappedTerminalRows(row, width).map(plainRow);
    const joins = getWrapJoins(segmentsText(row), lines);
    return lines.map((text, index) => {
      const join = joins[index];
      return copyLine(
        text,
        region,
        MouseCopyRegionKind.Prose,
        join === undefined ? {} : { join }
      );
    });
  });
}

function layoutInlineCopyLines(
  nodes: readonly PhrasingContent[],
  context: RenderContext,
  region: string,
  style: InlineStyle = {}
): MouseCopyLine[] {
  const builder = new RowBuilder(true);
  appendPhrasing(builder, nodes, context, style);
  return wrapCopyLines(builder.rows, context, region);
}

/** Lines Ink wraps at `width`, as a code block's are, drawn its inset in. */
function wrapCodeCopyLines(
  lines: readonly string[],
  width: number | undefined,
  region: string
): MouseCopyLine[] {
  const lead = ' '.repeat(CODE_TEXT_INSET);
  return lines.flatMap((line) => {
    const rows =
      width === undefined
        ? [line]
        : wrapTextToPhysicalRows(line, Math.max(1, width));
    const joins = getWrapJoins(line, rows);
    return rows.map((row, index) => {
      const join = joins[index];
      return copyLine(lead + row, region, MouseCopyRegionKind.Code, {
        content: CODE_TEXT_INSET,
        ...(join === undefined ? {} : { join }),
      });
    });
  });
}

function layoutCodeBlockCopyLines(
  node: Code,
  context: RenderContext,
  region: string
): MouseCopyLine[] {
  const { config } = context;
  const language = node.lang ? sanitizeTerminalText(node.lang) : undefined;
  if (language?.toLowerCase() === 'mermaid' && config.allowMermaid) {
    return unknownCopyLines(measureCodeBlockRows(node, context));
  }
  const lines = node.value
    .split('\n')
    .map((line) => sanitizeTerminalText(line));
  const label =
    config.showCodeLanguage && language
      ? (config.maxWidth === undefined
          ? [language]
          : wrapTextToPhysicalRows(language, Math.max(1, config.maxWidth))
        ).map((row) => copyLine(row, region, MouseCopyRegionKind.Decoration))
      : [];
  if (config.syntaxHighlighting && !lines.join('\n').trim()) {
    return [...label, copyLine('', region, MouseCopyRegionKind.Blank)];
  }
  if (config.syntaxHighlighting && config.syntaxConfig.showLineNumbers) {
    return [...label, ...unknownCopyLines(lines.length)];
  }
  return [
    ...label,
    ...wrapCodeCopyLines(
      lines,
      config.maxWidth === undefined
        ? undefined
        : config.maxWidth - CODE_TEXT_INSET,
      region
    ),
  ];
}

/**
 * Lays out nested blocks. Containers take it as a parameter because they and
 * the block layout recurse into each other.
 */
type LayoutBlocks = (
  nodes: readonly RootContent[],
  context: RenderContext,
  keyPrefix: string
) => MouseCopyLine[];

function layoutListItemCopyLines(
  marker: string,
  item: { children: RootContent[] },
  context: RenderContext,
  key: string,
  layoutBlocks: LayoutBlocks
): MouseCopyLine[] {
  const { first, head, tail, markerWidth, headWidth, tailContext } =
    splitListItem(marker, item, context);
  if (headWidth !== undefined && headWidth <= 0) {
    return unknownCopyLines(
      measureListItemRows(marker, item, context, measureBlocksRows)
    );
  }
  const headRegion = `${key}-head`;
  const headLines = head
    ? layoutInlineCopyLines(
        head,
        headWidth === undefined
          ? context
          : withConfig(context, { maxWidth: headWidth }),
        headRegion
      )
    : [copyLine('', headRegion, MouseCopyRegionKind.Prose)];
  const markerCell = marker + ' '.repeat(markerWidth - getDisplayWidth(marker));
  const lines = indentCopyLines(headLines, ' '.repeat(markerWidth), markerCell);
  // A bullet is left out of a copy; a number or a task's box is kept.
  const firstLine = lines[0];
  if (marker !== LIST_BULLET && firstLine?.layout) {
    lines[0] = { ...firstLine, layout: { ...firstLine.layout, content: 0 } };
  }
  if (tail.length > 0) {
    if (first && head && needsSpacer(first, tail[0]!)) {
      lines.push(copyLine('', `${key}-spacer`, MouseCopyRegionKind.Blank));
    }
    lines.push(
      ...indentCopyLines(
        layoutBlocks(tail, tailContext, `${key}-tail`),
        ' '.repeat(LIST_TAIL_INDENT)
      )
    );
  }
  return lines;
}

function layoutListCopyLines(
  list: List,
  context: RenderContext,
  key: string,
  layoutBlocks: LayoutBlocks
): MouseCopyLine[] {
  const indent = listIndent(context);
  const itemContext = narrowed(context, indent);
  const lines: MouseCopyLine[] = [];
  list.children.forEach((item, index) => {
    const itemKey = sourceKey(key, item);
    if (index > 0 && hasBlankLineBetween(list.children[index - 1]!, item)) {
      lines.push(copyLine('', `${itemKey}-gap`, MouseCopyRegionKind.Blank));
    }
    lines.push(
      ...layoutListItemCopyLines(
        listMarker(list, item, index),
        item,
        itemContext,
        itemKey,
        layoutBlocks
      )
    );
  });
  return indentCopyLines(lines, ' '.repeat(indent));
}

function layoutTableCopyLines(
  table: Table,
  context: RenderContext,
  region: string
): MouseCopyLine[] {
  return layoutTable(table, context, true).map((line) => {
    const text = plainRow(line.text);
    if (line.role === 'rule') {
      return copyLine(text, region, MouseCopyRegionKind.Decoration);
    }
    if (line.table) {
      return copyLine(text, region, MouseCopyRegionKind.Table, {
        table: line.table,
      });
    }
    // A table too narrow for its grid draws a record per row.
    if (text.trim() === '') {
      return copyLine('', region, MouseCopyRegionKind.Blank);
    }
    return copyLine(text, region, MouseCopyRegionKind.Prose, {
      content: line.indent ?? 0,
      ...(line.join === undefined ? {} : { join: line.join }),
    });
  });
}

function layoutBlockCopyLines(
  node: RootContent,
  context: RenderContext,
  key: string,
  layoutBlocks: LayoutBlocks
): MouseCopyLine[] {
  switch (node.type) {
    case 'paragraph':
      return layoutInlineCopyLines(node.children, context, key);
    case 'heading':
      return layoutInlineCopyLines(node.children, context, key, {
        bold: true,
        color: context.parentColor || context.config.colors.heading,
      });
    case 'code':
      return layoutCodeBlockCopyLines(node, context, key);
    case 'math': {
      const block = planMathBlock(node.value, context);
      if (block.kind === 'image') {
        return unknownCopyLines(block.placement.rows);
      }
      const { maxWidth } = context.config;
      return wrapCodeCopyLines(
        block.rows.length > 0 ? block.rows : [' '],
        maxWidth === undefined ? undefined : maxWidth - CODE_TEXT_INSET,
        key
      );
    }
    case 'blockquote':
      return indentCopyLines(
        layoutBlocks(node.children, quoteContext(context), key),
        BLOCKQUOTE_LEAD
      );
    case 'list':
      return layoutListCopyLines(node, context, key, layoutBlocks);
    case 'table':
      return layoutTableCopyLines(node, context, key);
    case 'thematicBreak':
      return [
        copyLine(
          thematicBreakText(context),
          key,
          MouseCopyRegionKind.Decoration
        ),
      ];
    case 'html': {
      const builder = new RowBuilder(true);
      builder.text(node.value, terminalStyle(context.parentColor));
      return wrapCopyLines(builder.rows, context, key);
    }
    case 'footnoteDefinition':
      return layoutListItemCopyLines(
        `[^${node.label ?? node.identifier}] `,
        node,
        context,
        key,
        layoutBlocks
      );
    case 'definition':
    case 'yaml':
      return [];
    case 'break':
    case 'delete':
    case 'emphasis':
    case 'footnoteReference':
    case 'image':
    case 'imageReference':
    case 'inlineCode':
    case 'inlineMath':
    case 'link':
    case 'linkReference':
    case 'listItem':
    case 'strong':
    case 'tableCell':
    case 'tableRow':
    case 'text':
      throw new MetaError('Unexpected Markdown block', {
        reason: `unexpected_markdown_block_${node.type}`,
      });
    default: {
      const exhaustive: never = node;
      return exhaustive;
    }
  }
}

function layoutBlocksCopyLines(
  nodes: readonly RootContent[],
  context: RenderContext,
  keyPrefix: string
): MouseCopyLine[] {
  const lines: MouseCopyLine[] = [];
  let previous: RootContent | undefined;
  for (const node of nodes) {
    if (node.type === 'definition' || node.type === 'yaml') continue;
    const key = sourceKey(keyPrefix, node);
    if (previous && needsSpacer(previous, node)) {
      lines.push(copyLine('', `${key}-spacer`, MouseCopyRegionKind.Blank));
    }
    lines.push(
      ...layoutBlockCopyLines(node, context, key, layoutBlocksCopyLines)
    );
    previous = node;
  }
  return lines;
}

/**
 * The rows `renderMarkdown` draws, one per row `measureMarkdownRows`
 * counts, with the text each draws and how a copy reads it: where its text
 * starts past a list's marker, a quote's bar or a code block's inset, what
 * joins it to the next where it wraps, and a table row's cells. A row only
 * its renderer knows, as an image's or a Mermaid diagram's, has no text.
 */
export function layoutMarkdownCopyLines(
  parsed: ParsedMarkdown,
  config: MarkdownConfig = getThemedMarkdownConfig()
): MouseCopyLine[] {
  return layoutBlocksCopyLines(
    parsed.root.children,
    createRenderContext(parsed, config, undefined),
    'md'
  );
}
