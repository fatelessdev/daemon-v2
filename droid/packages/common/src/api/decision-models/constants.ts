/**
 * Preserve the Factory decision contract's per-question option and level
 * minimums. Maximums live in the decision-model registry.
 */
export const MIN_CHOICE_OPTIONS = 1;
export const MIN_SCORE_LEVELS = 1;

/**
 * Set by the DecisionModel tool so usage is attributed to the tool call that
 * produced it. Absent on direct API calls.
 */
export const DECISION_MODEL_TOOL_CALL_ID_HEADER = 'x-tool-call-id';
/**
 * Longest accepted tool-call id, in characters. The API rejects a longer
 * header with a 400; the CLI omits the header instead of sending it.
 */
export const DECISION_MODEL_TOOL_CALL_ID_MAX_LENGTH = 512;
