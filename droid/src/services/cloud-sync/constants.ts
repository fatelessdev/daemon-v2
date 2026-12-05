import { CLOUD_SYNC_BATCH_MAX_BYTES } from '@factory/common/api/prem/constants';

/** Default bound on how long shutdown waits for queued cloud sync writes. */
export const CLOUD_SYNC_FLUSH_TIMEOUT_MS = 5000;
export const CLOUD_SYNC_SHUTDOWN_HOOK_NAME = 'cloud-sync-flush';

/**
 * Coalescing window: the first queued write schedules a flush this far out,
 * and later writes ride along without pushing the flush back.
 */
export const CLOUD_SYNC_FLUSH_DELAY_MS = 1000;
/** Flush delay for writes another surface is waiting to observe. */
export const CLOUD_SYNC_EXPEDITED_FLUSH_DELAY_MS = 50;

/**
 * Serialized-operation budget for one batch, kept below the server's
 * whole-request cap to leave room for the envelope and measurement drift.
 */
export const CLOUD_SYNC_BATCH_BYTE_BUDGET = Math.floor(
  CLOUD_SYNC_BATCH_MAX_BYTES * 0.8
);
/** Abort deadline for one cloud sync request, batch or single-operation. */
export const CLOUD_SYNC_REQUEST_TIMEOUT_MS = 30_000;
/**
 * Halvings of the batch budget after consecutive timeouts; at this many, a
 * batch carries one operation and one message.
 */
export const CLOUD_SYNC_BATCH_MAX_SHRINK_STEPS = 9;
/** An older backend or Prem without the batch route is re-probed after this. */
export const CLOUD_SYNC_BATCH_UNSUPPORTED_TTL_MS = 10 * 60_000;

/** Bounds concurrent per-route requests when the batch route is unavailable. */
export const CLOUD_SYNC_LEGACY_REQUEST_CONCURRENCY = 10;

// Retry create so transient failures do not strand backend sessions.
export const SESSION_CREATE_MAX_ATTEMPTS = 6;
export const SESSION_CREATE_RETRY_BASE_DELAY_MS = 500;
/**
 * After a create retry ladder fails outright, a session's writes are retained
 * rather than sent for this window, so retry cadence is time-owned, never
 * owned by the session's write rate. Without it, a persistently missing
 * session (deleted remotely, revoked org, stubbed backend) amplifies every
 * write into HTTP traffic for the session's lifetime. Local failure memory is
 * not proof the session is absent now (a create whose response timed out may
 * have committed), so retained writes are sent again once the window ends.
 * A missing-session result the session has nothing to recreate from opens
 * the same window, doubling it with each consecutive result up to
 * SESSION_MISSING_RETRY_MAX_MS. The count can only rise once per window, or
 * once per forced flush that ignores the window, so even a lane that keeps
 * writing (mission metadata, coalesced upstream) costs about one attempt and
 * one doubling per window, never one per write.
 */
export const SESSION_CREATE_FAILED_RETRY_MS = 30_000;
export const SESSION_MISSING_RETRY_MAX_MS = 30 * 60_000;

/** Attempts for an operation the server answered with a per-operation error. */
export const CLOUD_SYNC_OPERATION_MAX_ATTEMPTS = 3;
export const CLOUD_SYNC_OPERATION_RETRY_BASE_DELAY_MS = 1000;

/** Backoff bounds after a whole batch request fails (network, 5xx, 429). */
export const CLOUD_SYNC_REQUEST_RETRY_MIN_DELAY_MS = 1000;
export const CLOUD_SYNC_REQUEST_RETRY_MAX_DELAY_MS = 30_000;

/**
 * Bounds on transcript messages a session may hold while its writes cannot
 * be delivered; the oldest are dropped first. A healthy queue is not
 * bounded: it drains in batches instead. State lanes are one slot each.
 */
export const CLOUD_SYNC_QUEUED_MESSAGES_MAX = 1000;
export const CLOUD_SYNC_QUEUED_MESSAGE_BYTES_MAX = 32 * 1024 * 1024;

/**
 * Sessions whose dedupe and self-heal bookkeeping is kept. The least recently
 * used idle sessions are evicted past this; sessions with queued or in-flight
 * writes are never evicted.
 */
export const CLOUD_SYNC_TRACKED_SESSIONS_MAX = 500;

/**
 * Shutdown batches: small enough that one finishes well inside the shutdown
 * deadline, sent several at once across sessions.
 */
export const CLOUD_SYNC_FINAL_FLUSH_BATCH_BYTE_BUDGET = 256 * 1024;
export const CLOUD_SYNC_FINAL_FLUSH_BATCH_MAX_OPERATIONS = 25;
export const CLOUD_SYNC_FINAL_FLUSH_BATCH_MAX_MESSAGES = 100;
export const CLOUD_SYNC_FINAL_FLUSH_CONCURRENCY = 4;
