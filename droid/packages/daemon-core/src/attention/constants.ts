import { ATTENTION_INGEST_MAX_BODY_BYTES } from '@factory/common/api/inbox';

/**
 * Serialized bytes the event or pending array of one ingest request may fill:
 * the shared body cap less headroom for the JSON envelope around the array.
 */
export const ATTENTION_INGEST_ARRAY_BUDGET_BYTES =
  ATTENTION_INGEST_MAX_BODY_BYTES - 4 * 1024;

/** Directory under the Factory home that holds per-principal attention outboxes. */
export const ATTENTION_OUTBOX_DIR_NAME = 'attention-outbox';
export const ATTENTION_OUTBOX_FILE_NAME = 'outbox.json';
export const ATTENTION_OUTBOX_FILE_VERSION = 1;

/** Hard cap on queued events; oldest informational events are evicted first. */
export const ATTENTION_OUTBOX_MAX_EVENTS = 2_000;
/**
 * Cap on persisted revision watermarks; the oldest one-shot (AskUser /
 * permission) keys are forgotten past this. Recurring session/mission keys
 * are exempt so their revisions stay monotonic.
 */
export const ATTENTION_OUTBOX_MAX_REVISIONS = 10_000;
/**
 * An outbox at capacity evicts on every append, so evictions are reported in
 * windows: one warning per interval, or sooner once this many have piled up,
 * naming at most this many of the sessions they came from.
 */
export const ATTENTION_OUTBOX_EVICTION_LOG_INTERVAL_MS = 60 * 1_000;
export const ATTENTION_OUTBOX_EVICTION_LOG_MAX_COUNT = 100;
export const ATTENTION_OUTBOX_EVICTION_LOG_MAX_SESSIONS = 10;
/**
 * Requests one session may raise in a window before the producer stops
 * filing them for the rest of it. A healthy session asks a handful of
 * questions an hour; the fleet's evictions came from a few sessions
 * raising hundreds of thousands, and nothing they filed past the first few
 * hundred could have been read. Resolutions and terminations still go
 * through, so whatever did reach the inbox is still closed.
 */
export const ATTENTION_REQUEST_BURST_LIMIT = 200;
export const ATTENTION_REQUEST_BURST_WINDOW_MS = 10 * 60 * 1_000;

export const ATTENTION_PUBLISH_BACKOFF_MIN_MS = 1_000;
export const ATTENTION_PUBLISH_BACKOFF_MAX_MS = 5 * 60 * 1_000;
/**
 * How long publishing stays paused after the backend rejects the credential,
 * or after a request could not be sent at all (no daemon credentials, no
 * known host): replaying either would fail identically until the daemon's
 * configuration changes.
 */
export const ATTENTION_PUBLISH_AUTH_PAUSE_MS = 5 * 60 * 1_000;
/**
 * How long the host found for an organization other than the active one is
 * trusted before `whoami` is asked again. Organizations change region or
 * gain a Prem host rarely, and a host that refuses the organization (451)
 * forgets the route at once.
 */
export const ATTENTION_ROUTE_TTL_MS = 60 * 60 * 1_000;
/**
 * Transient failures one session's head batch may accumulate before the
 * publisher stops retrying it in line: roughly twenty minutes at the backoff
 * schedule above. The first time, the batch is only deferred behind the other
 * sessions, so an outage never loses anything. Only a batch that then keeps
 * failing while other batches succeed is dropped, and that loses what the
 * snapshot lane cannot re-assert: snapshots carry pending AskUser and
 * permission requests only, so a dropped batch's mission-attention requested
 * or resolved events, session or mission completions, and a lone resolution
 * for a session with nothing else pending never reach the inbox.
 */
export const ATTENTION_PUBLISH_MAX_CONSECUTIVE_FAILURES = 12;

export const ATTENTION_SNAPSHOT_DEBOUNCE_MS = 2_000;
/** Wait before the one retry a snapshot gets after a transient failure. */
export const ATTENTION_SNAPSHOT_RETRY_DELAY_MS = 1_000;
/**
 * How long emission and snapshots stay paused after the backend reports the
 * recipient is disabled (flag off or non-human principal). Every daemon of
 * every organization probes at this rate while the rollout flag is off for
 * it, and with per-session snapshots the ten-minute window this started at
 * cost the Prem ingest about 100k discarded requests a day. Events produced
 * during the pause stay in the outbox and snapshots are re-armed when it
 * ends, so a daemon that was probing when the flag flips on publishes at
 * most one window late.
 */
export const ATTENTION_RECIPIENT_DISABLED_PAUSE_MS = 4 * 60 * 60 * 1_000;
/**
 * Longest the backend's `retryAfterMs` hint is honored for: a recipient
 * enabled after that still publishes within a week of a hint gone wrong.
 */
export const ATTENTION_RECIPIENT_DISABLED_PAUSE_MAX_MS =
  7 * 24 * 60 * 60 * 1_000;

/** Bound on how long graceful shutdown waits for the outbox to drain. */
export const ATTENTION_FLUSH_TIMEOUT_MS = 3_000;

/**
 * How much of the assistant's closing message a session keeps for its
 * turn-complete summary. The queue shows one clamped line, but a message may
 * open with headings, fences, or blank lines before its first prose line.
 */
export const ATTENTION_FINAL_MESSAGE_CAPTURE_CHARS = 2_000;

/**
 * Mission queue lines are state phrases: the daemon sees the run transition,
 * not the orchestrator's question, so the queue says what kind of input is
 * due. Only Mission V1 publishes run states; a Missions 2.0 orchestrator
 * idling is its normal state between agent turns, not a cue for the user, so
 * it produces no mission-level item (its AskUser and permission requests do).
 */
export const MISSION_AWAITING_INPUT_SUMMARY =
  'Run stopped; the orchestrator is waiting for your input';
export const MISSION_AWAITING_INPUT_DETAIL =
  'The Mission run stopped and the orchestrator is waiting for your input before it continues.';
/** Queue line of a completed Mission run; the daemon sees only the transition. */
export const MISSION_COMPLETED_SUMMARY =
  'Run finished; open to view the results';
export const MISSION_COMPLETED_DETAIL =
  'The Mission run finished and the orchestrator is idle.';
