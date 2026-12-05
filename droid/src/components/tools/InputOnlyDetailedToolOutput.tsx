import { Box, Text } from 'ink';

import { toolResultDisplayText } from '@factory/utils/messages';

import { COLORS } from '@/components/chat/themedColors';
import { renderToolPlainText } from '@/components/tools/implementations/DefaultTool';
import { toneColor } from '@/components/ToolSummaryRow';
import type { ToolResultContent } from '@/hooks/types';
import { generateStableKey } from '@/utils/generateStableKey';
import type { ToolRowSegment } from '@/utils/types';

interface InputOnlyDetailedToolOutputProps {
  result: ToolResultContent | undefined;
  isError?: boolean;
  errorPrefix?: string;
  /** Draw a successful result too, as raw text, instead of nothing. */
  showResult?: boolean;
  /** The lines a shown result draws as, where they read it, instead of its raw text. */
  describeResult?: (text: string) => readonly ToolRowSegment[] | undefined;
  contentWidth: number;
}

export function renderInputOnlyDetailedToolOutput({
  result,
  isError,
  errorPrefix,
  showResult,
  describeResult,
  contentWidth,
}: InputOnlyDetailedToolOutputProps) {
  if (!isError && !showResult) return null;
  const resultText = toolResultDisplayText(result);
  if (!isError) {
    if (!resultText.trim()) return null;
    const lines = describeResult?.(resultText);
    if (lines) {
      return (
        <Box flexDirection="column">
          {lines.map((line, index) => (
            <Text
              key={generateStableKey(line.text, index, 'result-line')}
              color={toneColor(line.tone)}
              wrap={line.wrap ? 'wrap' : 'truncate-end'}
            >
              {line.text}
            </Text>
          ))}
        </Box>
      );
    }
    return renderToolPlainText({
      text: resultText,
      mode: 'detailed',
      contentWidth,
    });
  }

  const errorText = errorPrefix ? `${errorPrefix} ${resultText}` : resultText;

  return (
    <Box flexDirection="column">
      <Text color={COLORS.error}>{errorText}</Text>
    </Box>
  );
}
