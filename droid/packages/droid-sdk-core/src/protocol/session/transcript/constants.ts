/**
 * How many leading bytes of a transcript record
 * `readLeadingSessionEventTimestampMs` reads. Transcript writers put
 * `timestamp` right after `type`, `id` and `seq`.
 */
export const LEADING_SESSION_EVENT_TIMESTAMP_BYTES = 1024;
