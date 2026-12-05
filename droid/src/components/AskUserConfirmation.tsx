import { Box, Text } from 'ink';
import {
  useCallback,
  useContext,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import {
  AskUserActionButton,
  AskUserCustomAnswerRow,
  AskUserLead,
  AskUserOptionsList,
  AskUserQuestionText,
  AskUserReviewAnswers,
  AskUserTopicNavBar,
  clampAskUserText,
  getAskUserCustomAnswerWidth,
  getAskUserLeadText,
  layoutAskUserQuestion,
  layoutAskUserReview,
} from '@/components/askUser/AskUserQuestionView';
import {
  canShowAskUserReview,
  collectAskUserAnswers,
  createAskUserFormState,
  getAskUserAnswerState,
  isAskUserReview,
  transitionAskUserForm,
} from '@/components/askUser/state';
import type {
  AskUserFocus,
  AskUserFormEvent,
  AskUserFormState,
  AskUserTypingGuard,
} from '@/components/askUser/types';
import { COLORS } from '@/components/chat/themedColors';
import { fitHelpSegments } from '@/components/common/StyledHelpText';
import { TextInput } from '@/components/common/TextInput';
import { PromptHostContext } from '@/components/PromptHostContext';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import type { KeypressHandlerResult } from '@/contexts/types';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { KeyEventKind, NamedKey } from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import type { KeyEvent } from '@/keyboard/types';
import type { AskUserCollectedAnswer } from '@/services/askUser/types';
import type { AskUserParsedQuestion } from '@/utils/askUser/types';
import { filterInputChars, normalizePasteText } from '@/utils/textEditing';

/**
 * Rows the form draws around a question and its options: the list's top
 * margin, the own-answer row, and the help row and its margin. Ink fits a
 * frame exactly as tall as the terminal and clips a taller one from the top,
 * hiding the topic bar and then the question.
 */
const ASK_USER_CHROME_ROWS = 4;

/** What is left of a set's first second, and since when it runs, if it does. */
type FirstSecond = { left: number; since?: number };

function firstSecondLeft({ left, since }: FirstSecond, now: number): number {
  return since === undefined ? left : Math.max(0, left - (now - since));
}

type AskUserConfirmationBaseProps = {
  questions: AskUserParsedQuestion[];
  parseError?: { message: string; line?: number };
  onComplete: (answers: AskUserCollectedAnswer[]) => void;
  onCancel: () => void;
  /**
   * Ctrl+X: skip a non-blocking (async) AskUser set. Such a set's Esc leaves
   * for the input rather than stopping Droid, so the help row says "back".
   */
  onDismiss?: () => void;
  /**
   * Where this form stands among the others open beside it, such as
   * "1 of 2", said in the help row after its keys.
   */
  roundHint?: string;
  /**
   * Rows the host draws in the same frame as the form, which the option list
   * leaves room for.
   */
  reservedRows?: number;
  isFocused?: boolean;
  width?: number;
  /**
   * ←/→ past the first or last question (any question of a single-question
   * form). Without it those keys do nothing there.
   */
  onNavigatePastEdge?: (direction: -1 | 1) => void;
  /**
   * The set's first second, none of it left for a set the person brought
   * up: typed characters, pastes, Enter and Ctrl+X do nothing while some is
   * left, and it runs only while the set is answerable (focused, and tall
   * enough to draw what it answers). Esc, Tab, and arrows always work.
   */
  typingGuard?: AskUserTypingGuard;
  /**
   * Ctrl+O while the help row names the reader. Without it, Ctrl+O is left
   * to the host, which opens the reader itself.
   */
  onReadInFull?: () => void;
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
  onDismiss,
  roundHint,
  reservedRows = 0,
  isFocused = true,
  width = 95,
  onNavigatePastEdge,
  typingGuard,
  onReadInFull,
  state: controlledState,
  onStateChange,
}: AskUserConfirmationProps) {
  const { t } = useTranslation();
  const hosted = useContext(PromptHostContext);
  const keypressProvider = useKeypressProvider();
  const { height: terminalHeight } = useTerminalDimensions();
  const [internalState, setInternalState] = useState(createAskUserFormState);

  const formState = controlledState ?? internalState;
  const { questionIndex, answers } = formState;
  const currentQuestion = questions[questionIndex];
  const currentAnswer = getAskUserAnswerState(answers, questionIndex);
  const isMultiSelect = !!currentQuestion?.multiSelect;
  const hasMultipleQuestions = questions.length > 1;
  const isReview = isAskUserReview(questions, formState);
  const canShowReview = canShowAskUserReview(questions, formState);
  const leads = useMemo(
    () => questions.map(({ context }) => getAskUserLeadText(context)),
    [questions]
  );
  // Rows a question, its lead, its options and a multi-select's action button
  // can fill before the frame outgrows the terminal.
  const questionRowsBudget =
    terminalHeight -
    ASK_USER_CHROME_ROWS -
    reservedRows -
    // The topic bar, which keeps to one row, and the margin under it.
    (hasMultipleQuestions ? 2 : 0);
  const actionLabel = hasMultipleQuestions
    ? t('common:askUser.nextButton')
    : t('common:askUser.submitButton');
  // A question, its labels and its action button can outgrow the budget on
  // their own. The frame then gives back a blank row for each row over: the
  // one under the topic bar, then the one above the help row, then the one
  // above the options. Past those, the question and labels are cut.
  const blankRows = hasMultipleQuestions ? 3 : 2;
  const { layouts, rowsGivenBack } = useMemo(() => {
    const layoutAt = (budget: number) =>
      questions.map((question, index) =>
        layoutAskUserQuestion({
          question,
          lead: leads[index] ?? '',
          width,
          budget,
          actionLabel,
        })
      );
    const within = layoutAt(questionRowsBudget);
    const over =
      Math.max(...within.map(({ essentialRows }) => essentialRows)) -
      questionRowsBudget;
    const given = Math.min(blankRows, Math.max(0, over));
    return {
      layouts: given > 0 ? layoutAt(questionRowsBudget + given) : within,
      rowsGivenBack: given,
    };
  }, [questions, leads, width, questionRowsBudget, actionLabel, blankRows]);

  // Below the rows a screen needs at the least, the form only says so and
  // offers the reader: a question needs a row for its text, each label, the
  // own-answer row, a multi-select's button and the help row; the review a
  // row for each question and answer.
  const currentLayout = layouts[questionIndex];
  const frameRows = terminalHeight - reservedRows;
  const reviewLayout = isReview
    ? layoutAskUserReview({
        questions,
        answers,
        width,
        rows: frameRows,
        submitLabel: `❯ ${t('common:askUser.review.submit')}`,
      })
    : undefined;
  const tooSmall = isReview
    ? !reviewLayout
    : currentLayout !== undefined &&
      currentLayout.smallestRows + (hasMultipleQuestions ? 3 : 2) > frameRows;

  // ←/→ move the own-answer cursor while the field is drawn and has text.
  const arrowsEditAnswer =
    !tooSmall &&
    currentAnswer.focus.kind === 'custom' &&
    Boolean(currentAnswer.customAnswer);

  // The review shows no question, so it has nothing to read. A question reads
  // in full when it has a context, or anything the form cuts.
  const readsInFull =
    !isReview &&
    (tooSmall ||
      Boolean(currentQuestion?.context?.trim()) ||
      currentLayout?.fitsAll === false ||
      currentLayout?.cut === true);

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

  // Keys and clicks meant for what was on screen before must not answer the
  // set, so its first second runs only while an answering key would act.
  const answerable = isFocused && !tooSmall;
  const [firstSecond, setFirstSecond] = useState<FirstSecond>(() => ({
    left: typingGuard?.left ?? 0,
    since: answerable ? Date.now() : undefined,
  }));
  if (answerable !== (firstSecond.since !== undefined)) {
    const now = Date.now();
    setFirstSecond({
      left: firstSecondLeft(firstSecond, now),
      since: answerable ? now : undefined,
    });
  }
  // A set brought up after the form mounted has none of its second left.
  const guardsTyping = (typingGuard?.left ?? 0) > 0;
  const firstSecondRef = useRef(firstSecond);
  firstSecondRef.current = guardsTyping ? firstSecond : { left: 0 };
  const keepTypingGuard = typingGuard?.keep;
  useLayoutEffect(
    () => () =>
      keepTypingGuard?.(firstSecondLeft(firstSecondRef.current, Date.now())),
    [keepTypingGuard]
  );
  const isIgnoringInput = useCallback(
    () => guardsTyping && firstSecondLeft(firstSecond, Date.now()) > 0,
    [firstSecond, guardsTyping]
  );
  // A click is held to the typing guard as the key it stands for is; a
  // hovering pointer only moves focus, as the arrows the guard lets through do.
  const pressWith = (event: AskUserFormEvent) => {
    if (!isIgnoringInput()) dispatch(event);
  };
  const pressAction = () => pressWith({ type: 'continue' });
  // A form whose descriptions don't all fit draws the focused option's inline,
  // so moving focus would move the rows under a resting pointer: there a
  // hover only tints.
  const hoverFocus =
    currentLayout?.fitsAll === false
      ? undefined
      : (focus: Exclude<AskUserFocus, { kind: 'custom' }>) =>
          dispatch({ type: 'hover', focus });

  const handleInput = useCallback(
    (event: KeyEvent): KeypressHandlerResult => {
      if (parseError) {
        if (isKey(event, NamedKey.Escape) || isKey(event, NamedKey.Return)) {
          onCancel();
        }
        return;
      }

      if (!currentQuestion && !isReview) {
        onCancel();
        return;
      }

      if (isKey(event, NamedKey.Escape)) {
        onCancel();
        return;
      }

      if (readsInFull && onReadInFull && matchKeyboardChord(event, 'ctrl-o')) {
        onReadInFull();
        return true;
      }

      if (
        isIgnoringInput() &&
        (isKey(event, NamedKey.Return) ||
          event.kind === KeyEventKind.Paste ||
          plainChar(event) !== undefined ||
          // Clears queued messages in the composer, so it may be mid-flight.
          matchKeyboardChord(event, 'ctrl-x'))
      ) {
        // Handled, so the own-answer field's TextInput never sees it either.
        return 'handled';
      }

      if (isKey(event, NamedKey.Tab)) {
        const direction = event.modifiers.shift ? -1 : 1;
        if (hasMultipleQuestions) {
          dispatch({
            type: 'navigate',
            // Tab cycles from the review back to the first question.
            questionIndex:
              isReview && direction === 1 ? 0 : questionIndex + direction,
          });
        }
        return;
      }

      if (
        !arrowsEditAnswer &&
        (isKey(event, NamedKey.LeftArrow) || isKey(event, NamedKey.RightArrow))
      ) {
        const direction = isKey(event, NamedKey.LeftArrow) ? -1 : 1;
        const targetIndex = questionIndex + direction;
        const lastIndex = canShowReview
          ? questions.length
          : questions.length - 1;
        const isPastEdge = targetIndex < 0 || targetIndex > lastIndex;
        if (isPastEdge && onNavigatePastEdge) {
          onNavigatePastEdge(direction);
          return;
        }
        if (hasMultipleQuestions) {
          dispatch({ type: 'navigate', questionIndex: targetIndex });
          return;
        }
      }

      // Only the keys between questions act while the form is too short to
      // draw what the rest answer; Ctrl+O is left to the host's reader.
      if (tooSmall) {
        return matchKeyboardChord(event, 'ctrl-o') ? undefined : 'handled';
      }

      if (onDismiss && matchKeyboardChord(event, 'ctrl-x')) {
        onDismiss();
        return;
      }

      if (isReview) {
        if (
          isKey(event, NamedKey.Return, { ctrl: false, altFamily: false }) ||
          plainChar(event) === ' '
        ) {
          dispatch({ type: 'continue' });
        }
        return;
      }

      // This handler sees every key before the answer's Input-layer
      // TextInput, so it leaves Up/Down alone here: the TextInput moves
      // between answer rows and leaves the field only from an edge.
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

      // A paste is text, never a key: it starts the own answer.
      if (event.kind === KeyEventKind.Paste) {
        const pasted = normalizePasteText(event.text);
        if (pasted) dispatch({ type: 'edit-custom', value: pasted });
        return;
      }
      const text = plainChar(event);
      if (
        isKey(event, NamedKey.Return, { ctrl: false, altFamily: false }) ||
        text === ' '
      ) {
        activateFocusedRow();
        return;
      }

      if (currentQuestion && text !== undefined && /^[1-9]$/.test(text)) {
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
      arrowsEditAnswer,
      canShowReview,
      currentAnswer.focus.kind,
      currentQuestion,
      dispatch,
      hasMultipleQuestions,
      isIgnoringInput,
      isReview,
      onCancel,
      onDismiss,
      onNavigatePastEdge,
      onReadInFull,
      parseError,
      questionIndex,
      questions.length,
      readsInFull,
      tooSmall,
    ]
  );

  const handleInputRef = useRef(handleInput);
  handleInputRef.current = handleInput;
  const stableHandler = useCallback(
    (event: KeyEvent) => handleInputRef.current(event),
    []
  );

  // Under a host it runs after the host's handler, which keeps its own keys.
  const layer = hosted ? KeypressLayer.Navigation : KeypressLayer.Overlay;
  useLayoutEffect(() => {
    if (!isFocused || !keypressProvider.isEnabled) {
      return;
    }

    keypressProvider.subscribe(stableHandler, { layer });
    return () => {
      keypressProvider.unsubscribe(stableHandler);
    };
  }, [
    isFocused,
    keypressProvider,
    keypressProvider.isEnabled,
    layer,
    stableHandler,
  ]);

  useKeypressHandler(handleInput, {
    isActive: isFocused && !keypressProvider.isEnabled,
  });

  const escapeHint = onDismiss
    ? t('common:askUser.hint.later')
    : t('common:askUser.hint.stop');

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
          <Text color={COLORS.text.muted}>{escapeHint}</Text>
        </Box>
      </Box>
    );
  }

  const tallestRows = Math.max(...layouts.map(({ rows }) => rows));
  const blankRowsKept = blankRows - rowsGivenBack;
  const optionsMargin = blankRowsKept >= 1 ? 1 : 0;
  const helpMargin = blankRowsKept >= 2 ? 1 : 0;
  const topicMargin = blankRowsKept >= 3 ? 1 : 0;
  const rowsBudget = questionRowsBudget + rowsGivenBack;

  // Every step of a set takes the rows of its tallest question, so moving
  // between them leaves the help row where it is, but no more rows than the
  // terminal has: padding past them would clip the top of the form. The
  // margin above the options and the own-answer row are the same on every
  // question.
  const bodyRows = Math.min(rowsBudget, tallestRows) + optionsMargin + 1;

  // The row keeps as many as fit: Enter, then the reader, the only way past
  // the opening words and the cuts the form shows, which outlasts Enter, then
  // the keys between questions, the keys that leave the form, where it
  // stands, and the extras.
  // Space and the digits do what Enter does on an option, so the row names
  // them beside Enter only while every other hint still fits.
  // A host keeps Tab and Shift+Tab, so its hints name ← and → instead.
  const fitHelpRow = (
    [first = '', ...rest]: readonly string[],
    alsoFirst?: string,
    lastToGo?: string
  ) =>
    fitHelpSegments(
      [
        { text: first, priority: rest.length + 1 },
        ...(alsoFirst ? [{ text: alsoFirst, priority: -1 }] : []),
        ...(lastToGo ? [{ text: lastToGo, priority: rest.length + 2 }] : []),
        ...rest.map((text, index) => ({ text, priority: rest.length - index })),
      ],
      width
    );
  const helpRow = (enter: string, switching: string | undefined) =>
    fitHelpRow(
      [
        enter,
        ...(switching ? [switching] : []),
        escapeHint,
        ...(onDismiss ? [t('common:askUser.hint.skip')] : []),
        ...(roundHint ? [roundHint] : []),
        ...(currentAnswer.focus.kind === 'custom' && !isReview
          ? [t('common:hints.newline')]
          : []),
      ],
      currentAnswer.focus.kind === 'option' && currentQuestion
        ? t('common:askUser.hint.optionKeys', {
            numbers:
              currentQuestion.options.length === 1
                ? '1'
                : `1–${Math.min(9, currentQuestion.options.length)}`,
          })
        : undefined,
      readsInFull ? t('common:askUser.hint.readInFull') : undefined
    );

  const switchingHint = !hasMultipleQuestions
    ? undefined
    : !hosted
      ? t('common:askUser.hint.questions')
      : arrowsEditAnswer
        ? undefined
        : t('common:askUser.hint.questionsHosted');
  const editHint = hosted
    ? t('common:askUser.hint.editHosted')
    : t('common:askUser.hint.edit');

  if (tooSmall) {
    const message = t('common:askUser.tooSmall');
    const switching = isReview ? editHint : switchingHint;
    const keys = [message, ...(switching ? [switching] : []), escapeHint];
    const withReader = fitHelpRow(
      keys,
      undefined,
      readsInFull ? t('common:askUser.hint.readInFull') : undefined
    );
    // The reader's hint is the last a help row gives up; where it leaves the
    // message no room, the message takes the row above, if there is one.
    const split = !withReader.startsWith(message);
    const row = split && frameRows < 2 ? fitHelpRow(keys) : withReader;
    return (
      <Box flexDirection="column" width={width}>
        {split && frameRows >= 2 && (
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {message}
          </Text>
        )}
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {row}
        </Text>
      </Box>
    );
  }

  if (reviewLayout) {
    const reviewMargin = reviewLayout.margins ? 1 : 0;
    return (
      <Box flexDirection="column" width={width}>
        <AskUserTopicNavBar
          questions={questions}
          state={formState}
          reviewLabel={t('common:askUser.review.tab')}
          width={width}
        />
        <Box marginTop={reviewMargin} flexDirection="column">
          <Text bold>
            {clampAskUserText(t('common:askUser.review.title'), width, 1)}
          </Text>
          <AskUserReviewAnswers
            questions={questions}
            answers={answers}
            width={width}
            marginTop={reviewMargin}
            cut={reviewLayout.cut}
          />
          <AskUserActionButton
            label={`❯ ${t('common:askUser.review.submit')}`}
            isFocused
            width={width}
            cut={!reviewLayout.margins}
            onPress={isFocused ? pressAction : undefined}
          />
        </Box>
        <Box marginTop={reviewMargin}>
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {helpRow(t('common:askUser.hint.submit'), editHint)}
          </Text>
        </Box>
      </Box>
    );
  }

  if (!currentQuestion || !currentLayout) {
    return null;
  }

  const continues = hasMultipleQuestions
    ? t('common:askUser.hint.next')
    : t('common:askUser.hint.submit');
  const enterHint =
    currentAnswer.focus.kind === 'option'
      ? isMultiSelect
        ? t('common:askUser.hint.toggle')
        : t('common:askUser.hint.choose')
      : currentAnswer.focus.kind === 'custom' && isMultiSelect
        ? t('common:askUser.hint.add')
        : continues;

  return (
    <Box flexDirection="column" width={width}>
      <AskUserTopicNavBar
        questions={questions}
        state={formState}
        reviewLabel={t('common:askUser.review.tab')}
        width={width}
      />

      <Box marginTop={topicMargin} flexDirection="column" minHeight={bodyRows}>
        <AskUserQuestionText
          question={currentQuestion.question}
          width={width}
          rows={currentLayout.questionRows}
        />
        <AskUserLead
          text={leads[questionIndex] ?? ''}
          width={width}
          rows={currentLayout.leadRows}
        />

        <AskUserOptionsList
          // Another question's rows are new targets, so the row a pointer
          // rests on is hovered anew.
          key={questionIndex}
          options={currentQuestion.options}
          descriptions={currentQuestion.optionDescriptions}
          width={width}
          marginTop={optionsMargin}
          focusedDescriptionRows={
            currentLayout.fitsAll ? undefined : currentLayout.room
          }
          labelRows={currentLayout.labelRows}
          answer={currentAnswer}
          multiSelect={isMultiSelect}
          // A click answers as the option's number key does.
          onOptionPress={
            isFocused
              ? (optionIndex) =>
                  pressWith({ type: 'activate-option', optionIndex })
              : undefined
          }
          onOptionHover={
            hoverFocus && ((index) => hoverFocus({ kind: 'option', index }))
          }
        >
          <AskUserCustomAnswerRow
            isMultiSelect={isMultiSelect}
            answer={currentAnswer}
            // Once focused, the field is no target, so clicks there select
            // its text as they do anywhere else on the screen.
            onPress={
              isFocused && currentAnswer.focus.kind !== 'custom'
                ? () => pressWith({ type: 'focus-custom' })
                : undefined
            }
          >
            <TextInput
              key={
                currentAnswer.focus.kind === 'custom'
                  ? 'custom-answer'
                  : 'options'
              }
              focus={isFocused && currentAnswer.focus.kind === 'custom'}
              showCursor
              multiline
              width={getAskUserCustomAnswerWidth(width, isMultiSelect)}
              // Typed text takes the rows the question leaves, then scrolls.
              maxVisibleRows={Math.max(
                1,
                1 + rowsBudget - currentLayout.drawnRows(currentAnswer.focus)
              )}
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
              placeholderColor={
                currentAnswer.focus.kind === 'custom'
                  ? COLORS.primary
                  : undefined
              }
            />
          </AskUserCustomAnswerRow>
        </AskUserOptionsList>

        {isMultiSelect && (
          <AskUserActionButton
            // As the options: another question's button is hovered anew.
            key={`action-${questionIndex}`}
            label={actionLabel}
            isFocused={currentAnswer.focus.kind === 'action'}
            width={width}
            cut={currentLayout.cut}
            onPress={isFocused ? pressAction : undefined}
            onHover={hoverFocus && (() => hoverFocus({ kind: 'action' }))}
          />
        )}
      </Box>

      <Box marginTop={helpMargin}>
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {helpRow(enterHint, switchingHint)}
        </Text>
      </Box>
    </Box>
  );
}
