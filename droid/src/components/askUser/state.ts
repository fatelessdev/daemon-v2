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

  return answers.length > 0 ? answers.join(', ') : undefined;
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

function showQuestion(
  state: AskUserFormState,
  questions: AskUserParsedQuestion[],
  questionIndex: number
): AskUserFormState {
  if (
    questionIndex < 0 ||
    questionIndex >= questions.length ||
    questionIndex === state.questionIndex
  ) {
    return state;
  }

  const answer = state.answers[questionIndex];
  if (!answer) {
    return { ...state, questionIndex };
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
  if (
    questions.every((question, index) =>
      hasAskUserAnswer(question, state.answers[index])
    )
  ) {
    return { state, shouldComplete: true };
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

function assertNever(value: never): never {
  throw new MetaError('Unhandled AskUser form event', { value });
}

export function transitionAskUserForm(
  state: AskUserFormState,
  questions: AskUserParsedQuestion[],
  event: AskUserFormEvent
): AskUserTransition {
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
    case 'submit-custom': {
      const customAnswer = getAskUserAnswerState(
        state.answers,
        state.questionIndex
      ).customAnswer.trim();
      if (!customAnswer) {
        return { state, shouldComplete: false };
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
