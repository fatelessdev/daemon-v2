import { Text, Box } from 'ink';
import React from 'react';

import { MetaError } from '@factory/logging/errors';

import { COLORS } from '@/components/chat/themedColors';
import { wrapTextToPhysicalRows } from '@/components/chat/wrapText';
import {
  MermaidCodeBlock,
  measureMermaidCodeBlockRows,
} from '@/components/MermaidCodeBlock';
import { highlightCode } from '@/components/SyntaxHighlighter';
import { displayWidth as getDisplayWidth } from '@/utils/displayWidth';
import {
  sanitizeHyperlinkUrl,
  supportsTerminalHyperlinks,
} from '@/utils/hyperlinks';
import { walkMarkdown } from '@/utils/markdown/parser';
import { renderTexToPlainText } from '@/utils/markdown/tex';
import { getThemedMarkdownConfig } from '@/utils/markdown/themedConfig';
import type { MarkdownConfig } from '@/utils/markdown/types';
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

import type {
  AlignType,
  Code,
  Definition,
  List,
  ListItem,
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

interface RenderContext {
  config: MarkdownConfig;
  definitions: ReadonlyMap<string, Definition>;
  insideListItem: boolean;
  parentColor: string | undefined;
  terminalLinksSupported: boolean;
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

function appendLink(
  builder: RowBuilder,
  url: string,
  label: TerminalSegment[],
  style: InlineStyle,
  context: RenderContext
) {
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
            node.value,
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
            renderTexToPlainText(node.value),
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
          linkLabel(node.alt || node.url),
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
          linkLabel(node.alt || url),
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

function renderRows(
  rows: readonly TerminalSegment[][],
  context: RenderContext,
  key: string
): React.ReactNode {
  const lines = wrapRows(rows, context);
  return (
    <Text key={key} italic={context.config.italic}>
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

function mathBlockRows(value: string): string[] {
  return renderTexToPlainText(value, true)
    .split('\n')
    .filter((row) => row.length > 0);
}

function renderMathBlock(
  value: string,
  context: RenderContext,
  key: string
): React.ReactNode {
  const rows = mathBlockRows(value);
  return (
    <Box
      key={key}
      flexDirection="column"
      paddingLeft={CODE_TEXT_INSET}
      width={context.config.maxWidth}
    >
      <Text color={context.parentColor || context.config.colors.code} italic>
        {rows.join('\n') || ' '}
      </Text>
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
    previous = node;
  }
  return elements;
}

function listMarker(list: List, item: ListItem, index: number): string {
  if (item.checked !== null && item.checked !== undefined) {
    return item.checked ? '[x] ' : '[ ] ';
  }
  if (list.ordered) return `${(list.start ?? 1) + index}. `;
  return '• ';
}

function renderListItem(
  marker: string,
  item: { children: RootContent[] },
  context: RenderContext,
  key: string
): React.ReactNode {
  const [first, ...rest] = item.children;
  const head = first?.type === 'paragraph' ? first.children : undefined;
  const tail = head ? rest : item.children;
  const markerWidth = Math.max(LIST_MARKER_WIDTH, getDisplayWidth(marker));
  const { maxWidth } = context.config;
  const headWidth = maxWidth === undefined ? undefined : maxWidth - markerWidth;
  const tailContext = {
    ...narrowed(context, LIST_TAIL_INDENT),
    insideListItem: true,
  };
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
        <Box flexGrow={1} flexShrink={1}>
          {head
            ? renderInline(
                head,
                withConfig(context, {
                  maxWidth:
                    headWidth === undefined
                      ? undefined
                      : Math.max(1, headWidth),
                }),
                `${key}-head`
              )
            : null}
        </Box>
      </Box>
      {tailBlocks}
    </Box>
  );
}

function renderList(list: List, context: RenderContext, key: string) {
  const { maxWidth } = context.config;
  const indent =
    context.insideListItem ||
    (maxWidth !== undefined && maxWidth < MIN_INDENTED_LIST_WIDTH)
      ? 0
      : LIST_INDENT;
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

/** Narrowest column that still fits every character of the cell. */
function getMinimumRenderableWidth(segments: TerminalSegment[]): number {
  let minimumWidth = 1;
  for (const char of segmentsText(segments)) {
    minimumWidth = Math.max(minimumWidth, getDisplayWidth(char));
  }
  return minimumWidth;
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

interface TableLayout {
  header: string[];
  separator: string;
  body: string[][];
}

function layoutTable(table: Table, context: RenderContext): TableLayout | null {
  const { config } = context;
  const [headerRow, ...bodyRows] = table.children;
  if (!headerRow) return null;
  const columnCount = headerRow.children.length;
  if (columnCount === 0) return null;
  const alignments: AlignType[] = table.align ?? [];

  const terminalWidth = Math.max(1, Math.floor(config.maxWidth ?? 100));
  const separatorText =
    terminalWidth >= columnCount + (columnCount - 1) * 3 ? ' │ ' : ' ';
  const separatorWidth =
    Math.max(0, columnCount - 1) * getDisplayWidth(separatorText);
  const availableWidth = Math.max(1, terminalWidth - separatorWidth);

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
        measure(headerCells[column]!),
        ...bodyCells.map((cells) => measure(cells[column]!))
      )
    );

  const idealWidths = columnMax(segmentsWidth);
  const minimumRenderableWidths = columnMax(getMinimumRenderableWidth);

  const totalIdealWidth = idealWidths.reduce((sum, width) => sum + width, 0);
  let colWidths: number[];
  if (totalIdealWidth <= availableWidth) {
    colWidths = idealWidths;
  } else if (availableWidth < columnCount) {
    colWidths = idealWidths.map((_ideal, index) =>
      index === 0 ? availableWidth : 0
    );
  } else {
    // Each column starts at its longest word, capped at its fair share so the
    // floors always fit and unspaced text (URLs, CJK) cannot starve the rest.
    // Leftover width then follows the remaining text so row heights balance.
    // The fair share reserves each column's widest character first; otherwise
    // the renderable-width clamp below can push the table over and hide a
    // column that would have fit.
    const minimumTotalWidth = minimumRenderableWidths.reduce(
      (sum, width) => sum + width,
      0
    );
    const fairWidths =
      minimumTotalWidth <= availableWidth
        ? fairColumnWidths(
            idealWidths.map(
              (width, column) => width - minimumRenderableWidths[column]!
            ),
            availableWidth - minimumTotalWidth
          ).map((width, column) => width + minimumRenderableWidths[column]!)
        : fairColumnWidths(idealWidths, availableWidth);
    const floorWidths = columnMax(getLongestWordWidth).map((width, column) =>
      Math.min(width, fairWidths[column]!)
    );
    const remainingWidth =
      availableWidth - floorWidths.reduce((sum, width) => sum + width, 0);
    const extraIdealWidths = idealWidths.map(
      (width, index) => width - floorWidths[index]!
    );
    const totalExtraIdealWidth = extraIdealWidths.reduce(
      (sum, width) => sum + width,
      0
    );

    colWidths = floorWidths.map(
      (floorWidth, index) =>
        floorWidth +
        Math.floor(
          (extraIdealWidths[index]! / totalExtraIdealWidth) * remainingWidth
        )
    );

    let assignedWidth = colWidths.reduce((sum, width) => sum + width, 0);
    while (assignedWidth < availableWidth) {
      let targetIndex = -1;
      let largestDeficit = Number.NEGATIVE_INFINITY;
      for (let column = 0; column < idealWidths.length; column++) {
        const deficit = idealWidths[column]! - colWidths[column]!;
        if (deficit > largestDeficit) {
          targetIndex = column;
          largestDeficit = deficit;
        }
      }
      if (targetIndex < 0) break;
      colWidths[targetIndex]!++;
      assignedWidth++;
    }
  }

  const getVisibleTableWidth = (widths: number[]): number => {
    const visibleCount = widths.filter((width) => width > 0).length;
    const visibleWidth = widths.reduce((sum, width) => sum + width, 0);
    return (
      visibleWidth +
      Math.max(0, visibleCount - 1) * getDisplayWidth(separatorText)
    );
  };

  colWidths = colWidths.map((width, index) =>
    width > 0 ? Math.max(width, minimumRenderableWidths[index]!) : 0
  );

  while (getVisibleTableWidth(colWidths) > terminalWidth) {
    let columnToHide = -1;
    for (let column = colWidths.length - 1; column >= 0; column--) {
      if (colWidths[column]! > 0) {
        columnToHide = column;
        break;
      }
    }
    if (columnToHide === -1) break;
    colWidths[columnToHide] = 0;
  }

  const joinVisibleParts = (parts: string[]): string =>
    parts.filter((_part, index) => colWidths[index]! > 0).join(separatorText);

  const padText = (
    text: string,
    width: number,
    alignment: AlignType
  ): string => {
    const padding = width - getDisplayWidth(text);
    if (padding <= 0) return text;
    if (alignment === 'right') return ' '.repeat(padding) + text;
    if (alignment === 'center') {
      const leftPad = Math.floor(padding / 2);
      return ' '.repeat(leftPad) + text + ' '.repeat(padding - leftPad);
    }
    return text + ' '.repeat(padding);
  };

  const renderWrappedCell = (
    cell: TerminalSegment[],
    column: number
  ): string[] => {
    const width = colWidths[column]!;
    if (width <= 0) return [];
    return renderWrappedTerminalRows(cell, width).map((line) =>
      padText(line, width, alignments[column] ?? null)
    );
  };

  const rowLines = (cells: TerminalSegment[][]): string[] => {
    const cellLines = cells.map(renderWrappedCell);
    const rowHeight = Math.max(1, ...cellLines.map((lines) => lines.length));
    const lines: string[] = [];
    for (let lineIndex = 0; lineIndex < rowHeight; lineIndex++) {
      const lineParts = cellLines.map((cell, column) =>
        colWidths[column]! > 0
          ? cell[lineIndex] || ' '.repeat(colWidths[column]!)
          : ''
      );
      lines.push(joinVisibleParts(lineParts));
    }
    return lines;
  };

  const separatorParts = colWidths.map((width, index) => {
    if (width <= 0) return '';
    const align = alignments[index];
    if (align === 'center' && width > 2) return `:${'-'.repeat(width - 2)}:`;
    if (align === 'right' && width > 1) return `${'-'.repeat(width - 1)}:`;
    if (align === 'left' && width > 1) return `:${'-'.repeat(width - 1)}`;
    return '-'.repeat(width);
  });

  return {
    header: rowLines(headerCells),
    separator: separatorParts
      .filter((_part, index) => colWidths[index]! > 0)
      .join(separatorText.replaceAll(' ', '-')),
    body: bodyCells.map(rowLines),
  };
}

function renderTable(table: Table, context: RenderContext, key: string) {
  const layout = layoutTable(table, context);
  if (!layout) return null;
  const { config } = context;
  return (
    <Box key={key} flexDirection="column">
      {layout.header.map((line, lineIndex) => (
        <Text
          key={`${key}-header-${lineIndex}`}
          bold
          italic={config.italic}
          color={COLORS.text.info}
        >
          {line}
        </Text>
      ))}
      <Text color={COLORS.text.muted} italic={config.italic}>
        {layout.separator}
      </Text>
      {layout.body.flatMap((lines, rowIndex) =>
        lines.map((line, lineIndex) => (
          <Text
            key={`${key}-row-${rowIndex}-${lineIndex}`}
            italic={config.italic}
          >
            {line}
          </Text>
        ))
      )}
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
          {renderBlocks(
            node.children,
            narrowed(context, 2, context.config.colors.blockquote),
            key
          )}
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
          {'─'.repeat(Math.max(1, context.config.maxWidth ?? 42))}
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

function collectDefinitions(
  nodes: readonly RootContent[]
): ReadonlyMap<string, Definition> {
  const definitions = new Map<string, Definition>();
  for (const node of nodes) {
    walkMarkdown(node, (child) => {
      if (child.type === 'definition' && !definitions.has(child.identifier)) {
        definitions.set(child.identifier, child);
      }
    });
  }
  return definitions;
}

function createRenderContext(
  nodes: readonly RootContent[],
  config: MarkdownConfig,
  parentColor: string | undefined
): RenderContext {
  return {
    config,
    definitions: collectDefinitions(nodes),
    insideListItem: false,
    parentColor,
    terminalLinksSupported:
      config.allowTerminalLinks && supportsTerminalHyperlinks(),
  };
}

/**
 * Renders mdast block nodes to Ink elements. Inline content becomes styled
 * terminal rows wrapped to `config.maxWidth`; nested emphasis, links, code,
 * and math compose through the standard tree instead of a flat token list.
 */
export function renderMarkdown(
  nodes: readonly RootContent[],
  config?: MarkdownConfig,
  parentColor?: string
): React.ReactNode[] {
  return renderBlocks(
    nodes,
    createRenderContext(
      nodes,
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
  const [first, ...rest] = item.children;
  const head = first?.type === 'paragraph' ? first.children : undefined;
  const tail = head ? rest : item.children;
  const markerWidth = Math.max(LIST_MARKER_WIDTH, getDisplayWidth(marker));
  const { maxWidth } = context.config;
  const headWidth = maxWidth === undefined ? undefined : maxWidth - markerWidth;
  const tailRows =
    tail.length > 0
      ? (first && head && needsSpacer(first, tail[0]!) ? 1 : 0) +
        measureBlocks(tail, {
          ...narrowed(context, LIST_TAIL_INDENT),
          insideListItem: true,
        })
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
  const { maxWidth } = context.config;
  const indent =
    context.insideListItem ||
    (maxWidth !== undefined && maxWidth < MIN_INDENTED_LIST_WIDTH)
      ? 0
      : LIST_INDENT;
  const itemContext = narrowed(context, indent);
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
      const rows = mathBlockRows(node.value);
      const { maxWidth } = context.config;
      return wrappedLineRowCount(
        rows.length > 0 ? rows : [' '],
        maxWidth === undefined ? undefined : maxWidth - CODE_TEXT_INSET
      );
    }
    case 'blockquote':
      return measureBlocks(
        node.children,
        narrowed(context, 2, context.config.colors.blockquote)
      );
    case 'list':
      return measureListRows(node, context, measureBlocks);
    case 'table': {
      const layout = layoutTable(node, context);
      return layout ? layout.header.length + 1 + layout.body.flat().length : 0;
    }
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
 * and math lines, which this counts with the chat wrapper, and a Mermaid
 * block counts as MermaidCodeBlock draws it.
 */
export function measureMarkdownRows(
  nodes: readonly RootContent[],
  config: MarkdownConfig = getThemedMarkdownConfig()
): number {
  return measureBlocksRows(
    nodes,
    createRenderContext(nodes, config, undefined)
  );
}
