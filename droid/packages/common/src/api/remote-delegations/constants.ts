/** Slack's native diff limit, measured in UTF-8 bytes, not characters. */
export const CODE_CHANNEL_DIFF_MAX_BYTES = 1_000_000;
/** Leaves room for JSON escaping while staying below the API transport ceiling. */
export const REMOTE_DELEGATION_EVENT_MAX_BYTES = 2_000_000;
