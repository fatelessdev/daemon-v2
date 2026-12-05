/** 5-minute sliding window in which a second peer/record violation blocks the machine. */
export const SECURE_VIOLATION_WINDOW_MS = 5 * 60_000;

/** One automatic fresh-handshake retry is allowed per 5-minute window before blocking. */
export const SECURE_VIOLATION_MAX_AUTO_RETRIES = 1;

/** Initial backoff delay for retryable local and handshake secure-channel failures. */
export const SECURE_LOCAL_BACKOFF_INITIAL_MS = 1_000;

/** Maximum backoff delay for retryable local and handshake secure-channel failures. */
export const SECURE_LOCAL_BACKOFF_MAX_MS = 30_000;

/** Exponential multiplier for local/handshake secure-channel backoff. */
export const SECURE_LOCAL_BACKOFF_FACTOR = 2;

/**
 * Maximum automatic reconnect attempts for repeated local/handshake failures
 * within an unhealthy streak. Prevents infinite tight reconnect loops while
 * keeping the machine unblocked so user activity or explicit retry can dial.
 */
export const SECURE_LOCAL_MAX_AUTO_RETRIES = 6;

/**
 * Sustained healthy connection duration required before resetting the
 * local/handshake backoff streak. Prevents a connect-then-immediate-OOM loop
 * from resetting the backoff back to 1 s on every reconnect.
 */
export const SECURE_LOCAL_HEALTHY_RESET_MS = 30_000;
