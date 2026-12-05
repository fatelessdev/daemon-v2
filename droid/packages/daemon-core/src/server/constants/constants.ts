import { SESSION_CODE_MAX_BYTES } from '@factory/runtime/git';

export const PENDING_DAEMON_REQUEST_TTL_MS = 5 * 60 * 1000;

export const PENDING_DAEMON_REQUEST_MAX_RESEND_ATTEMPTS = 5;

/**
 * How long a prompt stays worth answering. An older one is not restored after
 * a restart, and no longer keeps its session through the inactivity cleanup.
 */
export const PENDING_ELICITATION_MAX_AGE_MS = 24 * 60 * 60 * 1000;

/**
 * Serialized size a daemon->client JSON-RPC response should stay under.
 * Response shaping (session message windows) fits to this; the relay
 * transport delivers larger frames up to its private hard limit with a
 * warning rather than failing the request.
 */
export const CLIENT_FRAME_TARGET_BYTES = 8 * 1024 * 1024;

/** The base64 length of the largest code a session copy carries. */
export const SESSION_CODE_MAX_BASE64_BYTES =
  Math.ceil(SESSION_CODE_MAX_BYTES / 3) * 4;

/** Largest transcript, in UTF-8 bytes, one session history may carry. */
export const SESSION_HISTORY_MAX_BYTES = 64 * 1024 * 1024;

/**
 * A code unit of JSONL text serializes to at most 6 bytes inside a JSON
 * string (`\uXXXX`), so a session history chunk this long keeps its
 * response under the frame target whatever the transcript holds.
 */
export const SESSION_HISTORY_CHUNK_UNITS = Math.floor(
  CLIENT_FRAME_TARGET_BYTES / 6
);

/**
 * Bytes of session code per chunk. Base64 spends 4 characters on every 3
 * bytes and needs no escaping in JSON, so the chunk plus the manifest beside
 * it keeps the response under the frame target.
 */
export const SESSION_CODE_CHUNK_BYTES =
  Math.floor((CLIENT_FRAME_TARGET_BYTES - 64 * 1024) / 4) * 3;

/** Most files one listing returns, in a workspace or a shared folder. */
export const FILES_TAB_LIST_MAX_ENTRIES = 25_000;

/**
 * Approximate serialized size of one listing, with ample headroom below the
 * daemon relay's 8 MiB frame guard for the envelope and JSON escaping.
 */
export const FILES_TAB_LIST_MAX_BYTES = 4 * 1024 * 1024;

export const SESSION_TRANSFER_TTL_MS = 10 * 60 * 1000;

/**
 * How long one read of the cloud session sync setting answers for every
 * caller. A setting switched off reaches attention publishing within this
 * window; reading it sooner would reload the settings hierarchy per event.
 */
export const CLOUD_SESSION_SYNC_SETTING_TTL_MS = 5 * 1000;

/** Each held session transfer can be up to its size cap, so few are kept. */
export const SESSION_TRANSFER_MAX_COUNT = 4;

/**
 * How long a session copy waits for its reservation: the backend's own
 * function limit, since provisioning a profile's Computer can take minutes.
 */
export const SESSION_COPY_RESERVATION_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * How long a failed session copy waits to free its reservation before
 * leaving it to the backend's stale-allocation prune.
 */
export const SESSION_COPY_RELEASE_TIMEOUT_MS = 30 * 1000;

/**
 * How long a request for a session waits for the request before it to be
 * admitted. Past that, the earlier request's access check is abandoned and
 * that request fails, so a Stop is never held longer than this behind a check
 * that has not settled; it sits below the daemon SDK's default 30 s request
 * timeout. A restore waits at most this long, from its arrival, for its
 * session's worker to answer the unload its archive asked for, and a start
 * that long for a slot.
 */
export const SESSION_ADMISSION_WAIT_MS = 20 * 1000;

/**
 * How long a session's worker has to acknowledge an event handed to it, or
 * taken back from it. A worker acknowledges in the step that reads the
 * request, so one that has not by then is busy or stuck; the request gives
 * up and leaves the worker running, and the producer's next call hands the
 * event over again.
 */
export const HAND_OVER_DEADLINE_MS = 5_000;

/**
 * Each session's last forwarded client, in the Factory home's state
 * directory. The file keeps the name it had when it held only origins.
 */
export const FORWARDED_SESSION_ORIGINS_FILE_NAME =
  'forwarded-session-origins.json';
