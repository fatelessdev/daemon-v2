import { ASK_USER_MULTI_ANSWER_SEPARATOR } from '@factory/common/askUser';
import { MetaError } from '@factory/logging/errors';

import type {
  AskUserAnswerState,
  AskUserChoice,
  AskUserFocus,
  AskUserFormEvent,
  AskUserFormState,
  AskUserTransition,
} from '@/components/askUser/types';
import type { AskUserCollectedAnswer } from '@/services/askUser/types';
import type { AskUserParsedQuestion } from '@/utils/askUser/types';

const DEFAULT_ANSWER_STATE: AskUserAnswerState = {
  focus: { kind: 'option', index: 0 },
  choices: [],
  customAnswer: '',
};

export function createAskUserFormState(): AskUserFormState {
  return {
    questionIndex: 0,
    answers: {},
  };
}

/** The form nobody has touched, for a reader that only replaces it. */
export const NEW_ASK_USER_FORM = createAskUserFormState();

export function getAskUserAnswerState(
  answers: Record<number, AskUserAnswerState>,
  questionIndex: number
): AskUserAnswerState {
  return answers[questionIndex] ?? DEFAULT_ANSWER_STATE;
}

export function getAskUserSelectedOptionIndices(
  state: AskUserAnswerState
): number[] {
  return state.choices.flatMap((choice) =>
    choice.kind === 'option' ? [choice.index] : []
  );
}

export function isAskUserCustomAnswerSelected(
  state: AskUserAnswerState
): boolean {
  return state.choices.some((choice) => choice.kind === 'custom');
}

export function hasAskUserAnswer(
  question: AskUserParsedQuestion,
  state?: AskUserAnswerState
): boolean {
  if (!state) {
    return false;
  }
  return state.choices.some((choice) =>
    choice.kind === 'option'
      ? !!question.options[choice.index]
      : !!state.customAnswer.trim()
  );
}

function isEveryAskUserQuestionAnswered(
  questions: AskUserParsedQuestion[],
  state: AskUserFormState
): boolean {
  return questions.every((question, index) =>
    hasAskUserAnswer(question, state.answers[index])
  );
}

/**
 * Whether the form shows the review of a multi-question set: every answer,
 * then submitting the set. A single question has none.
 */
export function isAskUserReview(
  questions: AskUserParsedQuestion[],
  state: AskUserFormState
): boolean {
  return questions.length > 1 && state.questionIndex === questions.length;
}

/** Whether the review can be shown: a multi-question set, all answered. */
export function canShowAskUserReview(
  questions: AskUserParsedQuestion[],
  state: AskUserFormState
): boolean {
  return (
    questions.length > 1 && isEveryAskUserQuestionAnswered(questions, state)
  );
}

export function getAskUserAnswer(
  question: AskUserParsedQuestion,
  state?: AskUserAnswerState
): string | undefined {
  if (!state) {
    return undefined;
  }

  const answers = state.choices
    .flatMap((choice) => (choice.kind === 'option' ? [choice.index] : []))
    .sort((a, b) => a - b)
    .map((index) => question.options[index])
    .filter((option): option is string => !!option);
  if (isAskUserCustomAnswerSelected(state)) {
    const customAnswer = state.customAnswer.trim();
    if (customAnswer) {
      answers.push(customAnswer);
    }
  }

  return answers.length > 0
    ? answers.join(ASK_USER_MULTI_ANSWER_SEPARATOR)
    : undefined;
}

export function collectAskUserAnswers(
  questions: AskUserParsedQuestion[],
  state: AskUserFormState
): AskUserCollectedAnswer[] {
  return questions.map((question, index) => ({
    index: question.index,
    question: question.question,
    answer: getAskUserAnswer(question, state.answers[index]) ?? '',
  }));
}

export function getAskUserRestingFocus(
  state: AskUserAnswerState
): AskUserFocus {
  if (state.customAnswer.trim()) {
    return { kind: 'custom' };
  }
  const optionChoice = state.choices.find(
    (choice): choice is Extract<AskUserChoice, { kind: 'option' }> =>
      choice.kind === 'option'
  );
  return {
    kind: 'option',
    index: optionChoice?.index ?? 0,
  };
}

export function moveAskUserFocus(
  focus: AskUserFocus,
  optionCount: number,
  hasAction: boolean,
  direction: -1 | 1
): AskUserFocus {
  const customPosition = optionCount;
  const actionPosition = optionCount + 1;
  const position =
    focus.kind === 'option'
      ? focus.index
      : focus.kind === 'custom'
        ? customPosition
        : actionPosition;
  const rowCount = optionCount + 1 + Number(hasAction);
  const nextPosition = (position + direction + rowCount) % rowCount;

  if (nextPosition < optionCount) {
    return { kind: 'option', index: nextPosition };
  }
  if (nextPosition === customPosition) {
    return { kind: 'custom' };
  }
  return { kind: 'action' };
}

function isSameChoice(first: AskUserChoice, second: AskUserChoice): boolean {
  return (
    first.kind === second.kind &&
    (first.kind === 'custom' ||
      (second.kind === 'option' && first.index === second.index))
  );
}

function assertNever(value: never): never {
  throw new MetaError('Unhandled AskUser form case', { value });
}

/** Whether a question draws the row a focus is on: the button only in a multi-select. */
function askUserFocusExists(
  question: AskUserParsedQuestion,
  focus: Exclude<AskUserFocus, { kind: 'custom' }>
): boolean {
  switch (focus.kind) {
    case 'option':
      return focus.index >= 0 && focus.index < question.options.length;
    case 'action':
      return !!question.multiSelect;
    default:
      return assertNever(focus);
  }
}

function isSameFocus(first: AskUserFocus, second: AskUserFocus): boolean {
  return (
    first.kind === second.kind &&
    (first.kind !== 'option' ||
      (second.kind === 'option' && first.index === second.index))
  );
}

function toggleChoice(
  choices: AskUserChoice[],
  choice: AskUserChoice
): AskUserChoice[] {
  return choices.some((candidate) => isSameChoice(candidate, choice))
    ? choices.filter((candidate) => !isSameChoice(candidate, choice))
    : [...choices, choice];
}

function setCustomChoice(
  choices: AskUserChoice[],
  selected: boolean
): AskUserChoice[] {
  const withoutCustom = choices.filter((choice) => choice.kind !== 'custom');
  return selected ? [...withoutCustom, { kind: 'custom' }] : withoutCustom;
}

function updateCurrentAnswer(
  state: AskUserFormState,
  update: (answer: AskUserAnswerState) => AskUserAnswerState
): AskUserFormState {
  const answer = getAskUserAnswerState(state.answers, state.questionIndex);
  const nextAnswer = update(answer);
  if (nextAnswer === answer) {
    return state;
  }
  return {
    ...state,
    answers: {
      ...state.answers,
      [state.questionIndex]: nextAnswer,
    },
  };
}

function showReview(
  state: AskUserFormState,
  questions: AskUserParsedQuestion[]
): AskUserFormState {
  return {
    questionIndex: questions.length,
    answers: state.answers,
  };
}

function showQuestion(
  state: AskUserFormState,
  questions: AskUserParsedQuestion[],
  questionIndex: number
): AskUserFormState {
  if (questionIndex === state.questionIndex) {
    return state;
  }
  if (questionIndex === questions.length) {
    return canShowAskUserReview(questions, state)
      ? showReview(state, questions)
      : state;
  }
  if (questionIndex < 0 || questionIndex > questions.length) {
    return state;
  }

  const answer = state.answers[questionIndex];
  if (!answer) {
    return { questionIndex, answers: state.answers };
  }
  const focus = getAskUserRestingFocus(answer);
  const answers = isSameFocus(answer.focus, focus)
    ? state.answers
    : {
        ...state.answers,
        [questionIndex]: { ...answer, focus },
      };
  return {
    questionIndex,
    answers,
  };
}

function continueQuestion(
  state: AskUserFormState,
  questions: AskUserParsedQuestion[]
): AskUserTransition {
  if (isEveryAskUserQuestionAnswered(questions, state)) {
    // A multi-question set is submitted from its review, never by the
    // answer that happens to complete it.
    return questions.length > 1
      ? { state: showReview(state, questions), shouldComplete: false }
      : { state, shouldComplete: true };
  }

  for (let offset = 1; offset <= questions.length; offset++) {
    const questionIndex = (state.questionIndex + offset) % questions.length;
    if (
      !hasAskUserAnswer(questions[questionIndex], state.answers[questionIndex])
    ) {
      return {
        state: showQuestion(state, questions, questionIndex),
        shouldComplete: false,
      };
    }
  }

  return { state, shouldComplete: false };
}

function transitionReview(
  state: AskUserFormState,
  questions: AskUserParsedQuestion[],
  event: AskUserFormEvent
): AskUserTransition {
  switch (event.type) {
    case 'navigate':
      return {
        state: showQuestion(state, questions, event.questionIndex),
        shouldComplete: false,
      };
    case 'continue':
      return {
        state,
        shouldComplete: isEveryAskUserQuestionAnswered(questions, state),
      };
    case 'move-focus':
    case 'hover':
    case 'activate-option':
    case 'edit-custom':
    case 'submit-custom':
    case 'focus-custom':
      return { state, shouldComplete: false };
    default:
      return assertNever(event);
  }
}

export function transitionAskUserForm(
  state: AskUserFormState,
  questions: AskUserParsedQuestion[],
  event: AskUserFormEvent
): AskUserTransition {
  if (isAskUserReview(questions, state)) {
    return transitionReview(state, questions, event);
  }
  const question = questions[state.questionIndex];
  if (!question) {
    return { state, shouldComplete: false };
  }

  switch (event.type) {
    case 'move-focus':
      return {
        state: updateCurrentAnswer(state, (answer) => ({
          ...answer,
          focus: moveAskUserFocus(
            answer.focus,
            question.options.length,
            !!question.multiSelect,
            event.direction
          ),
        })),
        shouldComplete: false,
      };
    case 'hover': {
      const { focus } = event;
      return {
        // Keys type into the own-answer field, so a drifting pointer never
        // takes focus out of it: the next key would replace the typed text
        // or pick an option.
        state: updateCurrentAnswer(state, (answer) =>
          answer.focus.kind === 'custom' ||
          !askUserFocusExists(question, focus) ||
          isSameFocus(answer.focus, focus)
            ? answer
            : { ...answer, focus }
        ),
        shouldComplete: false,
      };
    }
    case 'navigate':
      return {
        state: showQuestion(state, questions, event.questionIndex),
        shouldComplete: false,
      };
    case 'activate-option':
      return question.multiSelect
        ? {
            state: updateCurrentAnswer(state, (answer) => ({
              ...answer,
              choices: toggleChoice(answer.choices, {
                kind: 'option',
                index: event.optionIndex,
              }),
            })),
            shouldComplete: false,
          }
        : continueQuestion(
            updateCurrentAnswer(state, (answer) => ({
              ...answer,
              focus: { kind: 'option', index: event.optionIndex },
              choices: [{ kind: 'option', index: event.optionIndex }],
              customAnswer: '',
            })),
            questions
          );
    case 'edit-custom':
      return {
        state: updateCurrentAnswer(state, (answer) => ({
          ...answer,
          focus: { kind: 'custom' },
          choices: question.multiSelect
            ? setCustomChoice(answer.choices, !!event.value.trim())
            : [],
          customAnswer: event.value,
        })),
        shouldComplete: false,
      };
    case 'focus-custom':
    case 'submit-custom': {
      const current = getAskUserAnswerState(state.answers, state.questionIndex);
      const customAnswer = current.customAnswer.trim();
      // A blank field takes focus to type an answer, and a clicked one keeps
      // a draft it holds unsent.
      if (!customAnswer || event.type === 'focus-custom') {
        return {
          state: updateCurrentAnswer(state, (answer) =>
            answer.focus.kind === 'custom'
              ? answer
              : { ...answer, focus: { kind: 'custom' } }
          ),
          shouldComplete: false,
        };
      }
      const nextState = updateCurrentAnswer(state, (answer) => ({
        ...answer,
        focus: question.multiSelect ? { kind: 'action' } : { kind: 'custom' },
        choices: question.multiSelect
          ? setCustomChoice(answer.choices, true)
          : [{ kind: 'custom' }],
        customAnswer,
      }));
      return question.multiSelect
        ? { state: nextState, shouldComplete: false }
        : continueQuestion(nextState, questions);
    }
    case 'continue':
      return continueQuestion(state, questions);
    default:
      return assertNever(event);
  }
}
