import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import {
  AskUserCustomAnswerRow,
  AskUserOptionsList,
  AskUserTopicNavBar,
} from '@/components/askUser/AskUserQuestionView';
import { ASK_USER_MARKDOWN_CONFIG } from '@/components/askUser/constants';
import { getAskUserAnswerState } from '@/components/askUser/state';
import type { AskUserFormState } from '@/components/askUser/types';
import { COLORS } from '@/components/chat/themedColors';
import { MarkdownText } from '@/components/MarkdownText';
import type { AskUserParsedQuestion } from '@/utils/askUser/types';

interface AskUserReadOnlyPreviewProps {
  questions: AskUserParsedQuestion[];
  state: AskUserFormState;
  width?: number;
}

export function AskUserReadOnlyPreview({
  questions,
  state,
  width = 95,
}: AskUserReadOnlyPreviewProps) {
  const { t } = useTranslation();
  const { questionIndex, answers } = state;
  const currentQuestion = questions[questionIndex];
  if (!currentQuestion) {
    return null;
  }

  const currentState = getAskUserAnswerState(answers, questionIndex);
  const { focus, customAnswer } = currentState;
  const isMultiSelect = !!currentQuestion.multiSelect;
  const hasMultipleQuestions = questions.length > 1;

  return (
    <Box flexDirection="column" width={width}>
      <Text color={COLORS.text.muted} bold>
        {t('common:askUser.askUserLabel')}
      </Text>

      {hasMultipleQuestions && (
        <Box marginTop={1}>
          <AskUserTopicNavBar questions={questions} state={state} />
        </Box>
      )}

      <Box marginTop={hasMultipleQuestions ? 1 : 0}>
        <MarkdownText config={ASK_USER_MARKDOWN_CONFIG} maxWidth={width}>
          {currentQuestion.question}
        </MarkdownText>
      </Box>

      <AskUserOptionsList
        options={currentQuestion.options}
        answer={currentState}
        multiSelect={isMultiSelect}
      >
        <AskUserCustomAnswerRow
          isMultiSelect={isMultiSelect}
          answer={currentState}
        >
          <Text
            wrap="wrap"
            color={focus.kind === 'custom' ? COLORS.primary : COLORS.text.muted}
          >
            {customAnswer || t('common:askUser.typeOwnAnswer')}
          </Text>
        </AskUserCustomAnswerRow>
      </AskUserOptionsList>
    </Box>
  );
}
