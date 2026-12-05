/** Hidden subcommand that delivers exit spools after their process exits. */
export const EXIT_COURIER_COMMAND = 'exit-courier';

/** The spool's directory in the Factory dir. */
export const EXIT_SPOOL_DIR_NAME = 'exit-spool';

/** How long a courier keeps delivering before it requeues what is left. */
export const EXIT_COURIER_RUN_MS = 30_000;

/**
 * A claimed spool older than this has lost its courier (killed, or stalled
 * past its own hard deadline), so another courier may take it over.
 */
export const EXIT_SPOOL_CLAIM_LEASE_MS = 2 * EXIT_COURIER_RUN_MS;

/**
 * Envelopes and cloud sync writes older than this are dropped undelivered:
 * the telemetry is stale, and a write that old may overwrite newer state.
 */
export const EXIT_SPOOL_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Undelivered work a courier requeues, newest first, up to this many bytes
 * as the spool saves it: every courier rereads the spool, so an unreachable
 * backend or collector must not grow it with each exit.
 */
export const EXIT_SPOOL_REQUEUE_MAX_BYTES = 16 * 1024 * 1024;

/**
 * A reap older than this is dropped: its pid may since have been reused by
 * an unrelated process. Covers a courier's startup, never a requeue.
 */
export const EXIT_REAP_MAX_AGE_MS = 10_000;
