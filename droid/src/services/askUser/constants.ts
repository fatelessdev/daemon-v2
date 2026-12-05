import { SYSTEM_REMINDER_MESSAGE_ID_PREFIX } from '@factory/utils/session';

/**
 * Message id prefix of the LLM-only reminder that re-announces the queued
 * AskUser sets still pending at a compaction. The compaction summary id
 * follows.
 */
export const QUEUED_ASK_USER_COMPACTION_REMINDER_MESSAGE_ID_PREFIX = `${SYSTEM_REMINDER_MESSAGE_ID_PREFIX}queued-askuser__`;
