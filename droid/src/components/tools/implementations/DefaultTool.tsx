import { Text, Box } from 'ink';

import { toolResultDisplayText } from '@factory/utils/messages';
import { isMarkdownContent } from '@factory/utils/text';

import { COLORS } from '@/components/chat/themedColors';
import { MarkdownText } from '@/components/MarkdownText';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import { getI18n } from '@/i18n';
import { formatBytes } from '@/services/ResourceMonitorService';
import { getTextLineWindow } from '@/utils/executeOutputDisplay';

import type { ReactElement } from 'react';

const MAX_PREVIEW_LINES = 4;
// A logical line can wrap into hundreds of terminal rows, so line count alone
// does not keep connector/MCP payload previews compact.
const MAX_PREVIEW_CHARS = 1024;
// Detailed transcript (Ctrl+O) renders results in one synchronous Ink frame,
// so unbounded content stalls Yoga layout for the whole TUI (CLI-1198).
// 200 lines matches ExecuteTool's detailed-view cap.
const MAX_DETAILED_VIEW_LINES = 200;
// Line caps alone don't bound layout cost: wrapped rows scale with characters,
// so a few enormous lines could still freeze the transcript.
const MAX_DETAILED_VIEW_CHARS = 16 * 1024;

const RESULT_WINDOWS = {
  preview: {
    maxChars: MAX_PREVIEW_CHARS,
    maxLines: MAX_PREVIEW_LINES,
    lineNotice: 'remaining',
  },
  detailed: {
    maxChars: MAX_DETAILED_VIEW_CHARS,
    maxLines: MAX_DETAILED_VIEW_LINES,
    lineNotice: 'showingFirst',
  },
} as const;

function getIndentedContentWidth(contentWidth?: number): number | undefined {
  return contentWidth === undefined ? undefined : Math.max(1, contentWidth - 2);
}

interface ResultWindow {
  displayText: string;
  truncationNotice: string | undefined;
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
  const charCapped = isCharTruncated
    ? resultString.slice(0, maxChars)
    : resultString;
  const window = getTextLineWindow(charCapped, {
    maxLines,
    direction: 'start',
  });

  if (isCharTruncated) {
    // A character cut can land mid-line, so line totals would misreport it
    // (a single huge line reads as "1/1 lines") and computing them costs an
    // O(n) pass over the uncapped payload; sizes are exact and O(1).
    return {
      displayText: window.displayText,
      truncationNotice: getI18n().t('common:toolDisplay.showingFirstBytes', {
        shown: formatBytes(window.displayText.length),
        total: formatBytes(resultString.length),
      }),
    };
  }

  return {
    displayText: window.displayText,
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

function renderResultWindow({
  isError,
  maxWidth,
  window,
}: {
  isError: boolean | undefined;
  maxWidth: number | undefined;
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
          <Text>{'↳ '}</Text>
          <MarkdownText maxWidth={maxWidth}>{window.displayText}</MarkdownText>
        </Box>
      ) : (
        <Text color={COLORS.text.muted}>↳ {window.displayText}</Text>
      )}
      {window.truncationNotice !== undefined && (
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>{window.truncationNotice}</Text>
        </Box>
      )}
    </Box>
  );
}

/**
 * The one text-result renderer: the preview (4 lines, 1 KiB) or the Ctrl+O
 * view (200 lines, 16 KiB), markdown when the whole result fits, plain text
 * for errors and truncated output. `text` is final display text: the tool's
 * own text, or the JSON a caller formatted from it.
 */
export function renderToolResultText({
  text,
  isError,
  contentWidth,
  mode,
}: {
  text: string;
  isError: boolean | undefined;
  contentWidth: number | undefined;
  mode: keyof typeof RESULT_WINDOWS;
}): ReactElement {
  return renderResultWindow({
    isError,
    maxWidth: getIndentedContentWidth(contentWidth),
    window: getResultWindow(text, RESULT_WINDOWS[mode]),
  });
}

// eslint-disable-next-line factory/constants-file-organization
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

  renderDetailedView({ result, isError, contentWidth }: ToolComponentProps) {
    return renderToolResultText({
      text: toolResultDisplayText(result),
      isError,
      contentWidth,
      mode: 'detailed',
    });
  },

  renderResult({ result, isError, contentWidth }: ToolComponentProps) {
    return renderToolResultText({
      text: toolResultDisplayText(result),
      isError,
      contentWidth,
      mode: 'preview',
    });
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
