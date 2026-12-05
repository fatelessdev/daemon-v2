export const ASK_USER_MIN_QUESTIONS = 1;
export const ASK_USER_MAX_QUESTIONS = 4;
export const ASK_USER_MIN_OPTIONS = 2;
export const ASK_USER_MAX_OPTIONS = 4;
export const ASK_USER_MAX_OPTION_DESCRIPTION_LENGTH = 300;
/** The option description length the AskUser description asks for; longer ones up to the max are still accepted. */
export const ASK_USER_SUGGESTED_OPTION_DESCRIPTION_LENGTH = 100;
/** The context length the AskUser description asks for; longer contexts are still asked. */
export const ASK_USER_SUGGESTED_QUESTION_CONTEXT_LENGTH = 360;
/** Checked when a call runs, after trimming; saved inputs are read without it. */
export const ASK_USER_MAX_QUESTION_CONTEXT_LENGTH = 500;

/** Separator the question UIs use to join a multi-select answer. */
export const ASK_USER_MULTI_ANSWER_SEPARATOR = ', ';
