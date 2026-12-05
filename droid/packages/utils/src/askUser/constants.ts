/**
 * Heads the list of still-pending queued sets the executor appends to an
 * AskUser result for the model. Readers see those sets elsewhere, so
 * `parseAskUserResult` drops the list; its wording is persisted format.
 */
export const PENDING_QUEUED_ASK_USER_HEADING = 'Pending queued questions:';

/**
 * How long a queued AskUser form or card that opened on its own, rather than
 * at the user's request, ignores typed characters and Enter. It can open while
 * the user is typing a message, and the rest of that message must not start a
 * custom answer, pick an option, or submit.
 */
export const QUEUED_ASK_USER_TYPING_GUARD_MS = 1000;

/** A line break as AskUser text can hold one. */
export const ASK_USER_LINE_BREAK_RE = /[\r\n\u2028\u2029]/;

/** The most characters a context lead holds, its omission mark included. */
export const ASK_USER_LEAD_MAX_CHARS = 360;
