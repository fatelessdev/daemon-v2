/** A tool input whose one-line JSON is longer than this is shortened in the record. */
export const RECORD_INPUT_MAX_CHARS = 600;

/** The string-value limits tried, in this order, to bring an input within budget. */
export const RECORD_INPUT_STRING_LIMITS: readonly number[] = [
  400, 200, 100, 50,
];

/** A result without a model form is cut to this many characters in the record. */
export const RECORD_RESULT_MAX_CHARS = 1500;

/** A text block keeps this many characters in the record. */
export const RECORD_TEXT_MAX_CHARS = 4000;

/** A source summary keeps this many characters in the record. */
export const RECORD_SUMMARY_MAX_CHARS = 4000;

/** The record's own text, `summaryText`, has at most this many characters. */
export const RECORD_TOTAL_MAX_CHARS = 24_000;

/**
 * Of a newest turn too long for the record, its end keeps at most this many
 * characters, and at most half the room left: when there is room, a whole
 * text block and its label, so the turn's final answer survives.
 */
export const RECORD_TAIL_MAX_CHARS = 6000;

/**
 * When the record is over budget, the first turn keeps at most this many
 * characters, so that a tool-heavy first turn leaves room for recent turns.
 */
export const RECORD_FIRST_TURN_MAX_CHARS = 8000;

/** The separator `serializeConversation` writes between groups. */
export const RECORD_GROUP_SEPARATOR = '\n\n---\n\n';

/** Put in front of a failed call's result, which the renderer prints without its error flag. */
export const CALL_FAILED_PREFIX = 'The call failed. ';
