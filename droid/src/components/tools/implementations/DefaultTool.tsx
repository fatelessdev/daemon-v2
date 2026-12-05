import { Text, Box } from 'ink';

import { toolResultDisplayText } from '@factory/utils/messages';
import { isMarkdownContent, truncateString } from '@factory/utils/text';

import { COLORS } from '@/components/chat/themedColors';
import { MarkdownText } from '@/components/MarkdownText';
import { OverflowHintText } from '@/components/OverflowHintText';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import { getI18n } from '@/i18n';
import { formatBytes } from '@/services/ResourceMonitorService';
import {
  DETAILED_VIEW_MAX_CHARS,
  DETAILED_VIEW_MAX_LINES,
} from '@/utils/constants';
import { displayWidth } from '@/utils/displayWidth';
import { getTextLineWindow } from '@/utils/executeOutputDisplay';
import {
  formatJsonResultAsList,
  terminalSafe,
} from '@/utils/tool-result-helpers';
import type { JsonListRow } from '@/utils/types';

import type { ReactElement } from 'react';

const MAX_PREVIEW_LINES = 4;
// A logical line can wrap into hundreds of terminal rows, so line count alone
// does not keep connector/MCP payload previews compact.
const MAX_PREVIEW_CHARS = 1024;

const RESULT_WINDOWS = {
  preview: {
    maxChars: MAX_PREVIEW_CHARS,
    maxLines: MAX_PREVIEW_LINES,
    lineNotice: 'remaining',
  },
  detailed: {
    maxChars: DETAILED_VIEW_MAX_CHARS,
    maxLines: DETAILED_VIEW_MAX_LINES,
    lineNotice: 'showingFirst',
  },
} as const;

const RESULT_PREFIX = '↳ ';
const LIST_BULLET = '• ';
const LIST_INDENT = 2;

interface ResultWindow {
  displayText: string;
  truncationNotice: string | undefined;
  /** Lines a preview leaves out, drawn as an overflow hint. */
  remainingLines?: number;
}

function getResultWindow(
  resultString: string,
  {
    maxChars,
    maxLines,
    lineNotice,
  }: {
    maxChars: number;
    maxLines: number;
    lineNotice: 'remaining' | 'showingFirst';
  }
): ResultWindow {
  const isCharTruncated = resultString.length > maxChars;
  const charCapped = truncateString(resultString, maxChars);
  const window = getTextLineWindow(charCapped, {
    maxLines,
    direction: 'start',
  });

  if (isCharTruncated) {
    // A character cut can land mid-line, so line totals would misreport it
    // (a single huge line reads as "1/1 lines").
    return {
      displayText: window.displayText,
      truncationNotice: getI18n().t('common:toolDisplay.showingFirstBytes', {
        shown: formatBytes(Buffer.byteLength(window.displayText), 'floor'),
        total: formatBytes(Buffer.byteLength(resultString), 'ceil'),
      }),
    };
  }

  return {
    displayText: window.displayText,
    ...(window.isTruncated &&
      lineNotice === 'remaining' && {
        remainingLines: window.hiddenLineCount,
      }),
    truncationNotice: window.isTruncated
      ? lineNotice === 'remaining'
        ? getI18n().t('common:toolDisplay.moreLines', {
            count: window.hiddenLineCount,
          })
        : getI18n().t('common:toolDisplay.showingFirst', {
            shown: window.shownLineCount,
            total: window.totalLines,
          })
      : undefined,
  };
}

/** Ctrl+O's bounded window over a text, with the notice when it is cut. */
export function getDetailedViewWindow(text: string): ResultWindow {
  return getResultWindow(text, RESULT_WINDOWS.detailed);
}

function renderTruncationNotice(window: ResultWindow): ReactElement | false {
  return (
    window.truncationNotice !== undefined && (
      <Box marginTop={1}>
        <Text color={COLORS.text.muted}>
          {window.remainingLines === undefined ? (
            window.truncationNotice
          ) : (
            <OverflowHintText
              hintKey="common:toolDisplay.moreLines"
              count={window.remainingLines}
            />
          )}
        </Text>
      </Box>
    )
  );
}

function resultMaxWidth(contentWidth: number): number {
  return Math.max(0, contentWidth - displayWidth(RESULT_PREFIX));
}

function renderResultWindow({
  isError,
  maxWidth,
  window,
}: {
  isError: boolean | undefined;
  maxWidth: number;
  window: ResultWindow;
}): ReactElement {
  // Truncation can leave markdown malformed (unclosed fences, dangling lists),
  // so capped results render as plain text.
  const renderAsMarkdown =
    !isError &&
    window.truncationNotice === undefined &&
    isMarkdownContent(window.displayText);

  return (
    <Box flexDirection="column">
      {isError ? (
        <Text color={COLORS.error}>{window.displayText}</Text>
      ) : renderAsMarkdown ? (
        <Box flexDirection="row">
          <Text>{RESULT_PREFIX}</Text>
          <MarkdownText maxWidth={maxWidth}>{window.displayText}</MarkdownText>
        </Box>
      ) : (
        <Text color={COLORS.text.muted}>
          {RESULT_PREFIX}
          {window.displayText}
        </Text>
      )}
      {renderTruncationNotice(window)}
    </Box>
  );
}

/**
 * Text as muted plain text under an arrow, never markdown, in the window
 * `renderToolResultText` cuts for `mode`: a failed call's own error on a row
 * that draws its outcome muted, JSON text another tool wrote, or output
 * shown raw.
 */
export function renderToolPlainText({
  text,
  mode,
  contentWidth,
}: {
  text: string;
  mode: keyof typeof RESULT_WINDOWS;
  contentWidth: number;
}): ReactElement {
  const window = getResultWindow(text, RESULT_WINDOWS[mode]);
  return (
    <Box flexDirection="column" width={contentWidth}>
      <Text color={COLORS.text.muted}>
        {RESULT_PREFIX}
        {window.displayText}
      </Text>
      {renderTruncationNotice(window)}
    </Box>
  );
}

/**
 * A text result in its window: the preview (4 lines, 1,024 code units) or the
 * Ctrl+O view (200 lines, 16,384), markdown when the whole result fits, plain
 * text for errors and truncated output. `text` is final display text.
 */
export function renderToolResultText({
  text,
  isError,
  contentWidth,
  mode,
}: {
  text: string;
  isError: boolean | undefined;
  contentWidth: number;
  mode: keyof typeof RESULT_WINDOWS;
}): ReactElement {
  return renderResultWindow({
    isError,
    maxWidth: resultMaxWidth(contentWidth),
    window: getResultWindow(text, RESULT_WINDOWS[mode]),
  });
}

/** Each JSON row as the line of text the result window measures. */
function jsonListLines(rows: JsonListRow[]): string[] {
  return rows.map(
    (row) =>
      `${' '.repeat(row.depth * LIST_INDENT)}${LIST_BULLET}${row.label}${row.value}`
  );
}

/** The share of `text` a window over it shows, by code units. */
function shownShare(window: ResultWindow, text: string): number {
  return window.displayText.length / text.length;
}

/**
 * JSON rows as a bullet list beside the arrow, in `window` over their
 * `lines`. A row wraps under its own bullet within the result width. Keys and
 * values show as written, never as markdown.
 */
function renderJsonList(
  rows: JsonListRow[],
  lines: string[],
  window: ResultWindow,
  contentWidth: number
): ReactElement {
  const shownLines = window.displayText.split('\n');
  const last = shownLines.length - 1;
  // A character cut can end at or inside the last row's bullet, keeping none
  // of its text; drawn, that cut row would read as an empty value.
  const cutBare =
    shownLines[last] !== lines[last] &&
    shownLines[last].length <=
      rows[last].depth * LIST_INDENT + LIST_BULLET.length;
  const shownRows = rows.slice(0, cutBare ? last : shownLines.length);

  return (
    <Box flexDirection="column">
      <Box flexDirection="row">
        <Text>{RESULT_PREFIX}</Text>
        <Box flexDirection="column" width={resultMaxWidth(contentWidth)}>
          {shownRows.map((row, index) => (
            <Box key={index} paddingLeft={row.depth * LIST_INDENT}>
              <Box flexShrink={0}>
                <Text>{LIST_BULLET}</Text>
              </Box>
              <Text>
                {shownLines[index].slice(
                  row.depth * LIST_INDENT + LIST_BULLET.length
                )}
              </Text>
            </Box>
          ))}
        </Box>
      </Box>
      {renderTruncationNotice(window)}
    </Box>
  );
}

/**
 * The default renderer's result. A JSON object or array shows as a bullet
 * list, since a payload as written reads as one dense line.
 *
 * When Ctrl+O's window would cut the list, the view shows whichever of the
 * list and the JSON text hides less of the result: compact JSON fits where
 * its many short rows do not, while indented JSON spends more lines than its
 * rows. The text stays literal, since markdown would turn link syntax in a
 * value into a link whose label hides its target.
 */
function renderDefaultResult(
  { result, isError, contentWidth }: ToolComponentProps,
  mode: keyof typeof RESULT_WINDOWS
): ReactElement {
  const text = toolResultDisplayText(result);
  const jsonRows = isError ? undefined : formatJsonResultAsList(text);
  if (!jsonRows) {
    return renderToolResultText({ text, isError, contentWidth, mode });
  }
  const lines = jsonListLines(jsonRows);
  const listText = lines.join('\n');
  const listWindow = getResultWindow(listText, RESULT_WINDOWS[mode]);
  if (mode === 'detailed' && listWindow.truncationNotice !== undefined) {
    const safeText = terminalSafe(text);
    const textWindow = getResultWindow(safeText, RESULT_WINDOWS[mode]);
    if (shownShare(textWindow, safeText) > shownShare(listWindow, listText)) {
      return renderToolPlainText({ text: safeText, mode, contentWidth });
    }
  }
  return renderJsonList(jsonRows, lines, listWindow, contentWidth);
}

export const DefaultTool: ToolComponent = {
  getHeaderLabel(input: Record<string, unknown>): string {
    if (!input || Object.keys(input).length === 0) {
      return '';
    }

    const params: string[] = [];

    const paramOrder = [
      'file_path',
      'directory_path',
      'command',
      'pattern',
      'patterns',
    ];

    const formatParam = (key: string, value: unknown): string => {
      if (typeof value === 'string') {
        const truncated =
          value.length > 50 ? `${value.slice(0, 47)}...` : value;
        return `${key}: "${truncated}"`;
      }
      let formattedValue: string;
      if (typeof value === 'object' && value !== null) {
        const json = JSON.stringify(value);
        formattedValue = json.length > 50 ? `${json.slice(0, 47)}...` : json;
      } else {
        formattedValue = String(value);
      }
      return `${key}: ${formattedValue}`;
    };

    for (const key of paramOrder) {
      if (input[key]) {
        params.push(formatParam(key, input[key]));
      }
    }

    if (params.length === 0) {
      const keys = Object.keys(input).filter(
        (key) => input[key] && key !== 'timeout'
      );
      for (const key of keys.slice(0, 2)) {
        params.push(formatParam(key, input[key]));
      }
    }

    if (params.length === 0) return '';
    const label = params.join(', ');
    return label;
  },

  renderDetailedView(props: ToolComponentProps) {
    return renderDefaultResult(props, 'detailed');
  },

  renderResult(props: ToolComponentProps) {
    return renderDefaultResult(props, 'preview');
  },

  getSummaryLine(
    input: Record<string, unknown>,
    result: string,
    isError: boolean
  ): string {
    const text = result ? toolResultDisplayText(result) : result;
    if (isError) return text;

    if (text === '') {
      return getI18n().t('common:toolDisplay.default.noResult');
    }

    if (!text) {
      return getI18n().t('common:toolDisplay.default.executed');
    }

    const firstLine = text.split('\n')[0].trim();
    return firstLine || getI18n().t('common:toolDisplay.default.executed');
  },
};
