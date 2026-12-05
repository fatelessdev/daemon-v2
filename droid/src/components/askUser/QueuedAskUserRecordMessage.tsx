import { Box, Text } from 'ink';

import {
  QueuedAskUserResolution,
  type QueuedAskUserRecord,
} from '@factory/droid-sdk-core/protocol/tools';

import { AskUserQuestionText } from '@/components/askUser/AskUserQuestionView';
import { COLORS } from '@/components/chat/themedColors';
import { getI18n } from '@/i18n';
import { wordWrapTerminalText } from '@/utils/terminalSegments';

const ANSWER_MARKER = '↳ ';

/**
 * The transcript record of a non-blocking (async) AskUser set the user
 * answered or skipped, styled like a blocking (sync) AskUser result: how it
 * ended, then each question with its answer, or a skipped set's questions.
 * Text can carry control sequences, which the question component and the
 * answer's wrap strip.
 */
export function QueuedAskUserRecordMessage({
  record,
  contentWidth,
}: {
  record: Exclude<
    QueuedAskUserRecord,
    { resolution: QueuedAskUserResolution.Superseded }
  >;
  contentWidth: number;
}) {
  const t = getI18n().t;
  const answered = record.resolution === QueuedAskUserResolution.Answered;
  const question = (text: string, key: number) => (
    <AskUserQuestionText key={key} question={text} width={contentWidth} muted />
  );
  return (
    <Box flexDirection="row" width="100%">
      <Box marginRight={1.5}>
        <Text color={COLORS.text.userSymbol} bold>
          {'>'}
        </Text>
      </Box>
      <Box flexDirection="column" width={contentWidth}>
        <Text bold>
          {t(
            answered
              ? 'common:toolDisplay.askUser.answeredTitle'
              : 'common:toolDisplay.askUser.dismissedTitle'
          )}
        </Text>
        {answered
          ? record.answers.map(({ question: asked, answer }, index) => (
              <Box key={index} flexDirection="column">
                {question(asked, index)}
                <Box flexDirection="row">
                  <Box flexShrink={0}>
                    <Text color={COLORS.success}>{ANSWER_MARKER}</Text>
                  </Box>
                  <Text color={COLORS.success}>
                    {wordWrapTerminalText(
                      answer,
                      contentWidth - ANSWER_MARKER.length
                    )}
                  </Text>
                </Box>
              </Box>
            ))
          : record.questions.map(question)}
      </Box>
    </Box>
  );
}
