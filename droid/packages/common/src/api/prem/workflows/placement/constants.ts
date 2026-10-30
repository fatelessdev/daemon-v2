/** Most organization and surface pairs in one placement request. */
export const PREM_WORKFLOW_PLACEMENT_BATCH_MAX = 200;

/** Upper bound on a caller-chosen loop key. */
export const WORKFLOW_LOOP_KEY_MAX_LENGTH = 128;

/** Latest a loop may promise its next lease renewal. */
export const WORKFLOW_LOOP_RENEW_DUE_MAX_MS = 60 * 60_000;
