import { Box, Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import { MarkdownText } from '@/components/MarkdownText';
import type { ThinkingContent } from '@/hooks/types';
import { getI18n } from '@/i18n';

const THINKING_MARKDOWN_CONFIG = { italic: true };
const THINKING_INSET = 3;

interface ThinkingDisplayProps {
  thinking: ThinkingContent;
  contentWidth: number;
  /** Continuation slice of a block whose label already rendered above. */
  hideLabel?: boolean;
}

export function ThinkingDisplay({
  thinking,
  contentWidth,
  hideLabel = false,
}: ThinkingDisplayProps) {
  const textWidth = Math.max(1, contentWidth - THINKING_INSET);

  // Handle multiple thinking blocks (interleaved thinking support)
  if (thinking.thinkingBlocks && thinking.thinkingBlocks.length > 0) {
    // Filter out empty thinking blocks (placeholders during streaming)
    const nonEmptyBlocks = thinking.thinkingBlocks.filter(
      (block) =>
        block.type === 'redacted_thinking' ||
        (block.thinking && block.thinking.trim().length > 0)
    );
    if (nonEmptyBlocks.length === 0) {
      return null; // Don't render anything if all blocks are empty
    }
    const total = nonEmptyBlocks.length;
    return (
      <Box
        flexDirection="column"
        marginLeft={THINKING_INSET}
        width={textWidth}
        gap={1}
      >
        {nonEmptyBlocks.map((block, idx) => {
          // Detect OpenAI reasoning summaries by JSON signature (starts with '{')
          // Anthropic signatures are base64-like strings
          const isReasoningSummary =
            block.type !== 'redacted_thinking' &&
            block.signature?.startsWith('{');
          const t = getI18n().t;
          const label =
            block.type === 'redacted_thinking'
              ? t('common:thinking.redactedThinkingLabel')
              : isReasoningSummary
                ? total > 1
                  ? t('common:thinking.reasoningSummaryLabelIndexed', {
                      index: idx + 1,
                      total,
                    })
                  : t('common:thinking.reasoningSummaryLabel')
                : total > 1
                  ? t('common:thinking.thinkingLabelIndexed', {
                      index: idx + 1,
                      total,
                    })
                  : t('common:thinking.thinkingLabel');

          return (
            <Box key={block.index} flexDirection="column">
              {!hideLabel && (
                <Box
                  marginBottom={0}
                  justifyContent="space-between"
                  width={textWidth}
                >
                  <Text color={COLORS.text.muted} italic>
                    {label}
                  </Text>
                </Box>
              )}
              <Box>
                {block.type === 'redacted_thinking' ? (
                  <Text color={COLORS.text.muted} italic>
                    {getI18n().t('common:thinking.contentEncrypted')}
                  </Text>
                ) : (
                  <MarkdownText
                    color={COLORS.text.muted}
                    config={THINKING_MARKDOWN_CONFIG}
                    maxWidth={textWidth}
                  >
                    {(block.thinking || '').replaceAll('**', '').trim()}
                  </MarkdownText>
                )}
              </Box>
            </Box>
          );
        })}
      </Box>
    );
  }

  // Fallback to legacy single-block display
  // Don't render if no thinking data
  if (
    !thinking.thinking &&
    !thinking.hasEncryptedReasoning &&
    !thinking.thoughtSignature &&
    !thinking.reasoningSummary &&
    !thinking.chatCompletionReasoning
  ) {
    return null;
  }

  // Determine label and content based on content type
  const label = thinking.reasoningSummary
    ? getI18n().t('common:thinking.reasoningSummaryLabel')
    : getI18n().t('common:thinking.thinkingLabel');
  const content =
    thinking.reasoningSummary ||
    thinking.thinking ||
    thinking.chatCompletionReasoning;

  return (
    <Box flexDirection="column" marginLeft={THINKING_INSET} width={textWidth}>
      {content && (
        <>
          {!hideLabel && (
            <Box
              marginBottom={0}
              justifyContent="space-between"
              width={textWidth}
            >
              <Text color={COLORS.text.muted} italic>
                {label}
              </Text>
            </Box>
          )}
          <Box>
            <MarkdownText
              color={COLORS.text.muted}
              config={THINKING_MARKDOWN_CONFIG}
              maxWidth={textWidth}
            >
              {content.trim()}
            </MarkdownText>
          </Box>
        </>
      )}
    </Box>
  );
}
