import {
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_PING_TIMEOUT_MS,
} from '@factory/common/relay';

import type { RetrySchedule } from '@factory/utils/function';

/**
 * Hard upper bound on a single daemon->client JSON-RPC frame sent through the
 * relay. The relay's websocket server enforces `RELAY_MAX_WS_PAYLOAD_BYTES`
 * on the outer envelope, and when a message exceeds it uWS terminates the TCP
 * connection without a close frame (clients see a bare 1006 and
 * reconnect-loop), so oversized JSON-RPC frames must never reach the wire.
 * Kept well below the outer limit to leave room for envelope escaping.
 *
 * Response producers fit to the much smaller `CLIENT_FRAME_TARGET_BYTES`; the
 * gap between the two is a warned fallback for responses that cannot be
 * shrunk (a single giant message, an unbounded tool result).
 *
 * Tunnel frames (TunnelClientFrame) are deliberately not guarded by this
 * limit: they carry base64-encoded raw TCP reads, where chunk sizes are
 * bounded by the socket read buffer far below the relay limit, and dropping
 * or substituting a chunk would corrupt the byte stream rather than degrade
 * gracefully.
 */
export const MAX_CLIENT_FRAME_BYTES = 32 * 1024 * 1024;

/**
 * The ping interval normally fires every {@link DEFAULT_PING_INTERVAL_MS}.
 * A tick arriving this much later than the previous one means the process
 * was frozen (VM pause/snapshot, host suspend) or the wall clock jumped.
 * Either way the relay may still hold the socket, so a late tick only starts
 * a liveness probe; it never disconnects on its own.
 */
export const RESUME_DETECTION_GAP_MS = DEFAULT_PING_TIMEOUT_MS;

/**
 * How long the resume probe waits for a pong before treating the socket as
 * dead and reconnecting without backoff. Checked on ping ticks, so it is a
 * whole number of intervals. A pong that misses it only costs a reconnect,
 * which the pong timeout would also force after a pause this long.
 */
export const RESUME_PROBE_TIMEOUT_MS = DEFAULT_PING_INTERVAL_MS;

/**
 * Backoff for transient failures of relay startup. Jittered because
 * automations boot daemons on the same schedule, and retries in lockstep would
 * all land on a struggling relay and backend at once.
 */
export const RELAY_STARTUP_BACKOFF = {
  delay: 500,
  exponentialBackoff: true,
  backoffFactor: 2,
  maxDelay: 5_000,
  jitter: true,
} as const;

/**
 * Backoff for reconnects after the first admission. Jittered for the same
 * reason as {@link RELAY_STARTUP_BACKOFF}: a relay outage drops every
 * computer at once, and unjittered retries would land on the relay (and the
 * backend auth calls behind each handshake) in lockstep.
 */
export const RELAY_RECONNECT_BACKOFF = {
  retries: Infinity,
  delay: 500,
  exponentialBackoff: true,
  backoffFactor: 2,
  maxDelay: 30_000,
  jitter: true,
} as const satisfies RetrySchedule;

/**
 * A draining relay closes all of its computers in the same instant, so the
 * first reconnect after `RelayShuttingDown` is spread uniformly over this
 * window instead of the sub-second backoff. Kept short because browser
 * clients attached during the deploy reconnect within a few seconds and are
 * rejected until their computer is back.
 */
export const RELAY_DRAIN_RECONNECT_SPREAD_MS = 2_000;
