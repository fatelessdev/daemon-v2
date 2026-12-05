import type { CronHandOff } from './types';

/**
 * How long a connected worker may take to accept a prompt. Acceptance is a
 * queue push, so this matches the bound DroidClient puts on its other
 * requests to a live worker; add_user_message carries one only when its
 * caller passes it.
 */
export const HAND_OFF_ACK_TIMEOUT_MS = 30_000;

export const UNACKNOWLEDGED: CronHandOff = {
  status: 'retryable',
  error: `The session did not accept the prompt within ${HAND_OFF_ACK_TIMEOUT_MS / 1000}s.`,
};
