export const PENDING_DAEMON_REQUEST_TTL_MS = 5 * 60 * 1000;

export const PENDING_DAEMON_REQUEST_MAX_RESEND_ATTEMPTS = 5;

/**
 * Serialized size a daemon->client JSON-RPC response should stay under.
 * Response shaping (session message windows) fits to this; the relay
 * transport delivers larger frames up to its private hard limit with a
 * warning rather than failing the request.
 */
export const CLIENT_FRAME_TARGET_BYTES = 8 * 1024 * 1024;
