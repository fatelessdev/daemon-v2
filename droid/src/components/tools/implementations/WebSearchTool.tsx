import { Text, Box } from 'ink';

import { TOOL_LLM_ID_WEB_SEARCH } from '@factory/droid-sdk-core/protocol/tools';
import { toolResultDisplayText } from '@factory/utils/messages';

import { COLORS } from '@/components/chat/themedColors';
import { renderInputOnlyDetailedToolOutput } from '@/components/tools/InputOnlyDetailedToolOutput';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import { ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import type { TranscriptViewLevel } from '@/utils/enums';
import { generateStableKey } from '@/utils/generateStableKey';
import { getBuiltInNetworkToolInputPreview } from '@/utils/tool-display';
import { getOverflowHintKey } from '@/utils/transcriptView';

const MAX_PREVIEW_LINES = 8;

export const WebSearchTool: ToolComponent = {
  getHeaderLabel(input: Record<string, unknown>): string {
    const query = getBuiltInNetworkToolInputPreview(
      TOOL_LLM_ID_WEB_SEARCH,
      input
    );
    if (!query) return '';
    return `"${query}"`;
  },

  renderDetailedView({
    result,
    isError,
    showInputOnlyResult,
    contentWidth,
  }: ToolComponentProps) {
    return renderInputOnlyDetailedToolOutput({
      result,
      isError,
      showResult: showInputOnlyResult,
      contentWidth,
      errorPrefix: getI18n().t('common:toolDisplay.webSearch.searchFailed'),
    });
  },

  getHeaderSuffix(
    result: ToolResultContent,
    isError: boolean,
    viewLevel?: TranscriptViewLevel
  ) {
    if (isError || !result) return undefined;
    const resultText = toolResultDisplayText(result);
    if (!resultText || resultText.includes('No results found'))
      return undefined;
    const lines = resultText.split('\n').filter((l: string) => l.trim());
    if (lines.length <= MAX_PREVIEW_LINES) return undefined;
    return getI18n().t(
      getOverflowHintKey('common:toolDisplay.ctrlOToViewAll', viewLevel)
    );
  },

  renderResult({ input: _input, result, isError }: ToolComponentProps) {
    if (isError) {
      return (
        <Box flexDirection="column">
          <Text color={COLORS.error}>
            {getI18n().t('common:toolDisplay.webSearch.searchFailed')}{' '}
            {toolResultDisplayText(result)}
          </Text>
        </Box>
      );
    }

    const resultText = toolResultDisplayText(result);
    if (!resultText || resultText.trim() === '') {
      return null;
    }

    if (resultText.includes('No results found')) {
      return (
        <Box flexDirection="column">
          <Text color={COLORS.text.muted}>
            {'↳ '}
            {getI18n().t('common:toolDisplay.webSearch.foundResults', {
              count: 0,
            })}
          </Text>
        </Box>
      );
    }

    // Show preview lines
    const allLines = resultText.split('\n');
    const previewLines = allLines.slice(-MAX_PREVIEW_LINES);

    return (
      <Box flexDirection="column">
        {previewLines.map((line, idx) => (
          <Text
            key={generateStableKey(line, idx, 'websearch-preview')}
            color={COLORS.text.secondary}
          >
            {line}
          </Text>
        ))}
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
        return getI18n().t('common:toolDisplay.cancelledByUser');
      }
      return result;
    }

    const query =
      getBuiltInNetworkToolInputPreview(TOOL_LLM_ID_WEB_SEARCH, input) ?? '';

    const countMatch =
      toolResultDisplayText(result).match(/Found (\d+) results?/);
    if (countMatch) {
      const count = parseInt(countMatch[1], 10);
      return getI18n().t('common:toolDisplay.webSearch.summaryFound', {
        count,
        suffix: count !== 1 ? 's' : '',
        query,
      });
    }

    if (result.includes('No results found')) {
      return getI18n().t('common:toolDisplay.webSearch.summaryNoResults', {
        query,
      });
    }

    return getI18n().t('common:toolDisplay.webSearch.summaryCompleted');
  },
};
