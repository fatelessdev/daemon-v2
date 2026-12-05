import {
  DEFAULT_PING_INTERVAL_MS,
  DEFAULT_PING_TIMEOUT_MS,
  RELAY_MAX_BUFFERED_BYTES,
} from '@factory/common/relay';

import type { RetrySchedule } from '@factory/utils/function';

/**
 * What one live tunnel may hold for a target that is not reading, before the
 * tunnel is closed.
 *
 * The byte ceiling is borrowed from {@link RELAY_MAX_BUFFERED_BYTES}, the point
 * where the relay closes a computer socket that is this far behind, so a tunnel
 * does not buffer past what the relay would carry. The scopes differ: the relay
 * bounds one computer socket shared by every client and tunnel, this bounds one
 * tunnel, so N stalled tunnels can hold N times this. The relay's value is also
 * env-tunable and this one is the compile-time default; a tighter relay setting
 * closes the computer socket first, which is the relay's call to make.
 *
 * Exceeding it closes the tunnel rather than dropping bytes, because a
 * truncated stream is worse than a failed one. A failed stream where a
 * deliverable one existed is worse still, so this is the queue's only budget:
 * a queued frame counts at {@link TUNNEL_FRAME_BOOKKEEPING_BYTES} or its own
 * length, whichever is larger, and no separate frame count can close a tunnel
 * that is far inside it.
 */
export const MAX_TUNNEL_WRITE_BYTES = RELAY_MAX_BUFFERED_BYTES;

/**
 * What one queued write costs its queue beyond the bytes it carries.
 *
 * A queued frame also costs a `Buffer` header and an array slot, and an empty
 * one would otherwise be free. Counting every frame at least this much keeps
 * the budgets below bounds on memory rather than on payload: a stream of tiny
 * frames reaches the budget in the same units a few large ones do, so no frame
 * size can claim more room than the budget accounts for. The value overstates
 * the real per-entry cost by design, so the budget never under-counts.
 */
export const TUNNEL_FRAME_BOOKKEEPING_BYTES = 1024;

/**
 * Bytes that may queue for a tunnel still connecting, before it is abandoned.
 *
 * Counted exactly as {@link MAX_TUNNEL_WRITE_BYTES} is, and strictly below it,
 * so replaying everything the pre-connect buffer holds into the retention
 * queue once the tunnel opens can never seat that queue at its ceiling and
 * close a tunnel that was merely still opening.
 */
export const MAX_PENDING_TUNNEL_BYTES = 1024 * 1024;

/**
 * How long a tunnel whose client is gone keeps its target socket open to
 * finish the bytes it still owes.
 *
 * A client that disconnects after `nc < file` has sent everything it meant to,
 * but a target reading slower than the link may still be owed the tail held in
 * the queue, and once the queue drains, the tail the kernel holds. Resetting at
 * once would fail a stream that was complete; holding the socket forever would
 * leak one per target that never closes. So the tunnel half-closes once its
 * queue drains and waits for the target to close until this deadline. At the
 * deadline it is released like any tunnel nobody waits for: one final flush,
 * then a reset if bytes are still owed, otherwise an end.
 */
export const TUNNEL_LINGER_TIMEOUT_MS = DEFAULT_PING_TIMEOUT_MS;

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
