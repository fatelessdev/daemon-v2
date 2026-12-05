/** Slack's native diff limit, measured in UTF-8 bytes, not characters. */
export const CODE_CHANNEL_DIFF_MAX_BYTES = 1_000_000;
/** Leaves room for JSON escaping while staying below the API transport ceiling. */
export const REMOTE_DELEGATION_EVENT_MAX_BYTES = 2_000_000;
/** More than any surface shows; surfaces truncate further to their own limits. */
export const REMOTE_DELEGATION_USER_MESSAGE_MAX_CHARS = 40_000;
export const REMOTE_DELEGATION_USER_MESSAGE_MAX_ATTACHMENTS = 50;
