import { Box, Text } from 'ink';

import { toolResultDisplayText } from '@factory/utils/messages';

import { COLORS } from '@/components/chat/themedColors';
import type { ToolResultContent } from '@/hooks/types';

interface InputOnlyDetailedToolOutputProps {
  result: ToolResultContent | undefined;
  isError?: boolean;
  errorPrefix?: string;
}

export function renderInputOnlyDetailedToolOutput({
  result,
  isError,
  errorPrefix,
}: InputOnlyDetailedToolOutputProps) {
  if (!isError) {
    return null;
  }

  const resultText = toolResultDisplayText(result);
  const errorText = errorPrefix ? `${errorPrefix} ${resultText}` : resultText;

  return (
    <Box flexDirection="column">
      <Text color={COLORS.error}>{errorText}</Text>
    </Box>
  );
}
