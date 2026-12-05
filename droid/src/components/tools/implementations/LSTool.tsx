import { Text, Box } from 'ink';

import { TOOL_LLM_ID_LS } from '@factory/droid-sdk-core/protocol/tools';
import { toolResultDisplayText } from '@factory/utils/messages';

import { COLORS } from '@/components/chat/themedColors';
import { renderToolPlainText } from '@/components/tools/implementations/DefaultTool';
import { renderInputOnlyDetailedToolOutput } from '@/components/tools/InputOnlyDetailedToolOutput';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import { ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import type { TranscriptViewLevel } from '@/utils/enums';
import { getToolErrorMessage } from '@/utils/error-messages';
import { describeStoredSearchBody } from '@/utils/explorationResults';
import { getOverflowHintKey } from '@/utils/transcriptView';
import { truncateFilePath } from '@/utils/truncate';

const MAX_PREVIEW_LINES = 8;

export const LSTool: ToolComponent = {
  getHeaderLabel(input: Record<string, unknown>): string {
    const directoryPath = input.directory_path as string;
    const ignorePatterns = Array.isArray(input.ignorePatterns)
      ? input.ignorePatterns
      : [];

    const parts: string[] = [];

    if (directoryPath) {
      const pathDisplay = truncateFilePath(directoryPath);
      parts.push(pathDisplay || 'current directory');
    } else {
      parts.push('current directory');
    }

    if (ignorePatterns.length > 0) {
      const ignoreDisplay =
        ignorePatterns.length > 2
          ? `ignoring ${ignorePatterns.slice(0, 2).join(', ')}... (+${ignorePatterns.length - 2} more)`
          : `ignoring ${ignorePatterns.join(', ')}`;
      parts.push(ignoreDisplay);
    }

    const label = parts.join(', ');
    return label;
  },

  renderDetailedView({
    input,
    result,
    isError,
    showInputOnlyResult,
    isScriptOwned,
    listAllResults,
    contentWidth,
  }: ToolComponentProps) {
    return renderInputOnlyDetailedToolOutput({
      result,
      isError,
      showResult: showInputOnlyResult,
      describeResult: isScriptOwned
        ? (text) =>
            describeStoredSearchBody(TOOL_LLM_ID_LS, input, text, {
              all: listAllResults,
            })
        : undefined,
      contentWidth,
    });
  },

  getHeaderSuffix(
    result: ToolResultContent,
    isError: boolean,
    viewLevel?: TranscriptViewLevel
  ) {
    if (isError || !result) return undefined;
    const resultText = toolResultDisplayText(result);
    if (!resultText) return undefined;
    const lines = resultText.split('\n').filter((l: string) => l.trim());
    if (lines.length <= MAX_PREVIEW_LINES) return undefined;
    return getI18n().t(
      getOverflowHintKey('common:toolDisplay.ctrlOToViewAll', viewLevel)
    );
  },

  renderResult({
    input: _input,
    result,
    isError,
    contentWidth,
  }: ToolComponentProps) {
    if (isError) {
      return renderToolPlainText({
        text: getToolErrorMessage(toolResultDisplayText(result)),
        mode: 'preview',
        contentWidth,
      });
    }

    const resultText = toolResultDisplayText(result);
    if (!resultText || resultText.trim() === '') {
      return null;
    }

    const lines = resultText
      .split('\n')
      .filter((line: string) => line.trim()).length;

    return (
      <Box flexDirection="column">
        <Text color={COLORS.text.muted}>
          {'↳ '}
          {getI18n().t('common:toolDisplay.ls.listed', { count: lines })}
        </Text>
      </Box>
    );
  },

  getSummaryLine(
    input: Record<string, unknown>,
    result: string,
    isError: boolean
  ): string {
    if (isError) {
      if (
        result.includes('cancelled by user') ||
        result.includes('interrupted by user')
      ) {
        return 'Cancelled by user';
      }
      return result;
    }

    // Check if output was truncated - now includes line count information
    const truncatedMatch = result.match(
      /\[Truncated\. Showing first \d+k characters out of (\d+) \((\d+) lines out of (\d+)\)\]/
    );
    if (truncatedMatch) {
      const totalLines = truncatedMatch[3];
      // For LS, lines roughly equal items (each item is on a line)
      return `${totalLines} items listed (truncated to first 20k characters)`;
    }

    // For backward compatibility, check old truncation format
    const oldTruncatedMatch = result.match(
      /\[Truncated\. Showing first \d+k characters out of (\d+)\]/
    );
    if (oldTruncatedMatch) {
      return `List truncated (showing first 20k characters out of ${oldTruncatedMatch[1]})`;
    }

    const items = toolResultDisplayText(result)
      .split('\n')
      .filter((line: string) => line.trim()).length;
    return `${items} items listed`;
  },
};
