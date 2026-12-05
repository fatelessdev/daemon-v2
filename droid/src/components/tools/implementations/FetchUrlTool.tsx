import { Text, Box } from 'ink';

import {
  connectorDisplayName,
  parseSignInRequiredResult,
} from '@factory/utils/connectors';
import { toolResultDisplayText } from '@factory/utils/messages';

import { COLORS } from '@/components/chat/themedColors';
import { getConnectLinkNotice } from '@/components/tools/implementations/ConnectAppTool';
import { renderInputOnlyDetailedToolOutput } from '@/components/tools/InputOnlyDetailedToolOutput';
import {
  ToolComponent,
  ToolComponentProps,
} from '@/components/tools/registry/types';
import { ToolResultContent } from '@/hooks/types';
import { getI18n } from '@/i18n';
import type { TranscriptViewLevel } from '@/utils/enums';
import { generateStableKey } from '@/utils/generateStableKey';
import { getOverflowHintKey } from '@/utils/transcriptView';

const MAX_PREVIEW_LINES = 8;

/**
 * What a FetchUrl error that hit a sign-in wall shows instead of a failure:
 * the same connect line and link ConnectApp shows when a connector can read
 * the page, or a plain sign-in notice otherwise.
 */
export function getFetchUrlSignInNotice(
  result: ToolResultContent | undefined
): { label: string; connectLink?: string } | undefined {
  const signIn = parseSignInRequiredResult(toolResultDisplayText(result));
  if (!signIn) return undefined;
  const t = getI18n().t;
  if (!signIn.connectorSlug) {
    return { label: t('common:toolDisplay.fetchUrl.signInRequired') };
  }
  return getConnectLinkNotice({
    connector: connectorDisplayName(signIn.connectorSlug),
    connectLink: signIn.connectLink,
  });
}

export const FetchUrlTool: ToolComponent = {
  getHeaderLabel(input: Record<string, unknown>): string {
    const url = input.url as string;
    if (!url) return '';
    return `"${url}"`;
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
      errorPrefix: getFetchUrlSignInNotice(result)
        ? undefined
        : getI18n().t('common:toolDisplay.fetchUrl.failedToFetch'),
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

  renderResult({ result, isError }: ToolComponentProps) {
    const signInNotice = isError ? getFetchUrlSignInNotice(result) : undefined;
    if (signInNotice) {
      return (
        <Box flexDirection="column">
          <Text color={COLORS.warning}>↳ {signInNotice.label}</Text>
          {signInNotice.connectLink ? (
            <Text color={COLORS.text.secondary}>
              {'  '}
              {signInNotice.connectLink}
            </Text>
          ) : null}
        </Box>
      );
    }

    if (isError) {
      return (
        <Box flexDirection="column">
          <Text color={COLORS.error}>
            {getI18n().t('common:toolDisplay.fetchUrl.failedToFetch')}{' '}
            {toolResultDisplayText(result)}
          </Text>
        </Box>
      );
    }

    const resultText = toolResultDisplayText(result);
    if (!resultText || resultText.trim() === '') {
      return null;
    }

    // Show preview lines
    const allLines = resultText.split('\n');
    const previewLines = allLines.slice(-MAX_PREVIEW_LINES);

    return (
      <Box flexDirection="column">
        {previewLines.map((line, idx) => (
          <Text
            key={generateStableKey(line, idx, 'fetch-preview')}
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
      return getFetchUrlSignInNotice(result)?.label ?? result;
    }

    const url = input.url as string;

    // Parse title from result
    let title = null;
    try {
      const titleMatch = result?.match(/Title: ([^\n]+)/);
      if (titleMatch) {
        title = titleMatch[1];
      }
    } catch {
      // Ignore parsing errors
    }

    if (title && title !== url) {
      return getI18n().t('common:toolDisplay.fetchUrl.summaryFetchedTitle', {
        title,
        url,
      });
    }

    return getI18n().t('common:toolDisplay.fetchUrl.summaryFetched', { url });
  },
};
