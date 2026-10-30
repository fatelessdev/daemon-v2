import { Box, Text } from 'ink';
import { useCallback, useLayoutEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import {
  AskUserActionButton,
  AskUserCustomAnswerRow,
  AskUserOptionsList,
  AskUserTopicNavBar,
  getAskUserCustomAnswerWidth,
} from '@/components/askUser/AskUserQuestionView';
import { ASK_USER_MARKDOWN_CONFIG } from '@/components/askUser/constants';
import {
  collectAskUserAnswers,
  createAskUserFormState,
  getAskUserAnswerState,
  transitionAskUserForm,
} from '@/components/askUser/state';
import type {
  AskUserFormEvent,
  AskUserFormState,
} from '@/components/askUser/types';
import { COLORS } from '@/components/chat/themedColors';
import { TextInput } from '@/components/common/TextInput';
import { MarkdownText } from '@/components/MarkdownText';
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { KeyEventKind, NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import type { KeyEvent } from '@/keyboard/types';
import type { AskUserCollectedAnswer } from '@/services/askUser/types';
import type { AskUserParsedQuestion } from '@/utils/askUser/types';
import { filterInputChars } from '@/utils/textEditing';

type AskUserConfirmationBaseProps = {
  questions: AskUserParsedQuestion[];
  parseError?: { message: string; line?: number };
  onComplete: (answers: AskUserCollectedAnswer[]) => void;
  onCancel: () => void;
  isFocused?: boolean;
  width?: number;
};

type AskUserConfirmationControlledProps = {
  state: AskUserFormState;
  onStateChange: (state: AskUserFormState) => void;
};

type AskUserConfirmationUncontrolledProps = {
  state?: never;
  onStateChange?: never;
};

type AskUserConfirmationProps = AskUserConfirmationBaseProps &
  (AskUserConfirmationControlledProps | AskUserConfirmationUncontrolledProps);

export function AskUserConfirmation({
  questions,
  parseError,
  onComplete,
  onCancel,
  isFocused = true,
  width = 95,
  state: controlledState,
  onStateChange,
}: AskUserConfirmationProps) {
  const { t, i18n } = useTranslation();
  const keypressProvider = useKeypressProvider();
  const [internalState, setInternalState] = useState(createAskUserFormState);

  const formState = controlledState ?? internalState;
  const { questionIndex, answers } = formState;
  const currentQuestion = questions[questionIndex];
  const currentAnswer = getAskUserAnswerState(answers, questionIndex);
  const isMultiSelect = !!currentQuestion?.multiSelect;
  const hasMultipleQuestions = questions.length > 1;

  const publishState = useCallback(
    (state: AskUserFormState) => {
      if (!onStateChange) {
        setInternalState(state);
        return;
      }
      onStateChange(state);
    },
    [onStateChange]
  );

  const dispatch = useCallback(
    (event: AskUserFormEvent) => {
      const transition = transitionAskUserForm(formState, questions, event);
      if (transition.state !== formState) {
        publishState(transition.state);
      }
      if (transition.shouldComplete) {
        onComplete(collectAskUserAnswers(questions, transition.state));
      }
    },
    [formState, onComplete, publishState, questions]
  );

  const activateFocusedRow = useCallback(() => {
    if (currentAnswer.focus.kind === 'option') {
      dispatch({
        type: 'activate-option',
        optionIndex: currentAnswer.focus.index,
      });
    } else if (currentAnswer.focus.kind === 'action') {
      dispatch({ type: 'continue' });
    }
  }, [currentAnswer.focus, dispatch]);

  const handleInput = useCallback(
    (event: KeyEvent) => {
      if (parseError) {
        if (isKey(event, NamedKey.Escape) || isKey(event, NamedKey.Return)) {
          onCancel();
        }
        return;
      }

      if (!currentQuestion) {
        onCancel();
        return;
      }

      if (isKey(event, NamedKey.Escape)) {
        onCancel();
        return;
      }

      if (isKey(event, NamedKey.Tab)) {
        if (hasMultipleQuestions) {
          dispatch({
            type: 'navigate',
            questionIndex: questionIndex + (event.modifiers.shift ? -1 : 1),
          });
        }
        return;
      }

      if (
        hasMultipleQuestions &&
        currentAnswer.focus.kind !== 'custom' &&
        (isKey(event, NamedKey.LeftArrow) || isKey(event, NamedKey.RightArrow))
      ) {
        dispatch({
          type: 'navigate',
          questionIndex:
            questionIndex + (isKey(event, NamedKey.LeftArrow) ? -1 : 1),
        });
        return;
      }

      // This Overlay-layer handler sees every key before the answer's
      // Input-layer TextInput, so it leaves Up/Down alone here: the TextInput
      // moves between answer rows and leaves the field only from an edge.
      if (currentAnswer.focus.kind === 'custom') {
        return;
      }

      if (isKey(event, NamedKey.UpArrow) || isKey(event, NamedKey.DownArrow)) {
        dispatch({
          type: 'move-focus',
          direction: isKey(event, NamedKey.UpArrow) ? -1 : 1,
        });
        return;
      }

      // A paste reaches the answer rows as typed text.
      const text =
        event.kind === KeyEventKind.Paste ? event.text : plainChar(event);
      if (
        isKey(event, NamedKey.Return, { ctrl: false, altFamily: false }) ||
        text === ' '
      ) {
        activateFocusedRow();
        return;
      }

      if (text !== undefined && /^[1-9]$/.test(text)) {
        const optionIndex = Number(text) - 1;
        if (optionIndex < currentQuestion.options.length) {
          dispatch({ type: 'activate-option', optionIndex });
          return;
        }
      }

      if (text && !text.includes('\x1b')) {
        const printable = filterInputChars(text);
        if (printable) {
          dispatch({ type: 'edit-custom', value: printable });
        }
      }
    },
    [
      activateFocusedRow,
      currentAnswer.focus.kind,
      currentQuestion,
      dispatch,
      hasMultipleQuestions,
      onCancel,
      parseError,
      questionIndex,
    ]
  );

  const handleInputRef = useRef(handleInput);
  handleInputRef.current = handleInput;
  const stableHandler = useCallback((event: KeyEvent) => {
    handleInputRef.current(event);
  }, []);

  useLayoutEffect(() => {
    if (!isFocused || !keypressProvider.isEnabled) {
      return;
    }

    keypressProvider.subscribe(stableHandler);
    return () => {
      keypressProvider.unsubscribe(stableHandler);
    };
  }, [isFocused, keypressProvider, keypressProvider.isEnabled, stableHandler]);

  useKeypressHandler(handleInput, {
    isActive: isFocused && !keypressProvider.isEnabled,
  });

  if (parseError) {
    return (
      <Box flexDirection="column" width={width}>
        <Text color={COLORS.error}>
          {t('common:askUser.invalidQuestionnaire')}
        </Text>
        <Text color={COLORS.text.muted}>
          {parseError.line
            ? t('common:askUser.linePrefix', { line: parseError.line })
            : ''}
          {parseError.message}
        </Text>
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('common:askUser.escToCancel')}
          </Text>
        </Box>
      </Box>
    );
  }

  if (!currentQuestion) {
    return null;
  }

  const helpOptionsResourceKey = hasMultipleQuestions
    ? 'askUser.helpOptionsMultiple'
    : 'askUser.helpOptionsSingle';
  const localizedHelpOptions = i18n.getResource(
    i18n.resolvedLanguage ?? i18n.language,
    'common',
    helpOptionsResourceKey
  );
  const optionsHelpText =
    typeof localizedHelpOptions === 'string'
      ? localizedHelpOptions
      : t('common:askUser.helpOptions');

  let helpText: string;
  if (isMultiSelect) {
    if (currentAnswer.focus.kind === 'custom') {
      helpText = hasMultipleQuestions
        ? t('common:askUser.helpTextInputMultiMultiple')
        : t('common:askUser.helpTextInputMultiSingle');
    } else {
      helpText = hasMultipleQuestions
        ? t('common:askUser.helpOptionsMultiMultiple')
        : t('common:askUser.helpOptionsMultiSingle');
    }
  } else if (currentAnswer.focus.kind === 'custom') {
    helpText = hasMultipleQuestions
      ? t('common:askUser.helpTextInputMultiple')
      : t('common:askUser.helpTextInputSingle');
  } else {
    helpText = optionsHelpText;
  }

  return (
    <Box flexDirection="column" width={width}>
      <AskUserTopicNavBar questions={questions} state={formState} />

      <Box marginTop={hasMultipleQuestions ? 1 : 0}>
        <MarkdownText config={ASK_USER_MARKDOWN_CONFIG} maxWidth={width}>
          {currentQuestion.question}
        </MarkdownText>
      </Box>

      <AskUserOptionsList
        options={currentQuestion.options}
        answer={currentAnswer}
        multiSelect={isMultiSelect}
      >
        <AskUserCustomAnswerRow
          isMultiSelect={isMultiSelect}
          answer={currentAnswer}
        >
          <TextInput
            key={
              currentAnswer.focus.kind === 'custom'
                ? 'custom-answer'
                : 'options'
            }
            focus={currentAnswer.focus.kind === 'custom'}
            showCursor
            multiline
            width={getAskUserCustomAnswerWidth(width, isMultiSelect)}
            value={currentAnswer.customAnswer}
            onChange={(value) => dispatch({ type: 'edit-custom', value })}
            onSubmit={() => dispatch({ type: 'submit-custom' })}
            onUpArrowAtTop={() =>
              dispatch({ type: 'move-focus', direction: -1 })
            }
            onDownArrowAtBottom={() =>
              dispatch({ type: 'move-focus', direction: 1 })
            }
            placeholder={t('common:askUser.typeOwnAnswer')}
          />
        </AskUserCustomAnswerRow>
      </AskUserOptionsList>

      {isMultiSelect && (
        <AskUserActionButton
          label={
            questionIndex === questions.length - 1
              ? t('common:askUser.submitButton')
              : t('common:askUser.nextButton')
          }
          isFocused={currentAnswer.focus.kind === 'action'}
        />
      )}

      <Box marginTop={1}>
        <Text color={COLORS.text.muted}>{helpText}</Text>
      </Box>
    </Box>
  );
}
