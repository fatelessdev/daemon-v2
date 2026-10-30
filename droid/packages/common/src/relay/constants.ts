/**
 * Header authenticating relay ↔ backend internal metadata.
 * Compared constant-time against `FACTORY_RELAY_INTERNAL_SECRET`.
 */
export const RELAY_INTERNAL_AUTH_HEADER = 'x-relay-internal-auth';

/** Header carrying the ALB-observed WebSocket peer IP on relay → backend calls. */
export const RELAY_FORWARDED_CLIENT_IP_HEADER = 'x-relay-forwarded-client-ip';

/**
 * Max gap between inbound frames from the daemon before the relay
 * stops forwarding to it. Enforced by the relay itself.
 */
export const COMPUTER_STALE_MS = 5_000;

/**
 * How long the relay holds JSON-RPC clients after the computer socket
 * drops, waiting for the same daemon process to reconnect. The daemon
 * reconnects with 500ms initial delay and 2x backoff, so 15s covers ~5
 * attempts; it stays well under the daemon's own 60s
 * MAX_DISCONNECTED_HOLD_MS so a grace-window re-announce always lands
 * on preserved daemon-side client state.
 */
export const COMPUTER_RECONNECT_GRACE_MS = 15_000;

/**
 * Max bytes of client frames buffered per computer while its clients
 * are held through the disconnect grace window. Typical gaps are
 * ~0.5-2s of interactive JSON-RPC traffic, so the cap only bounds
 * pathological senders; frames past it are dropped (the pre-buffering
 * behavior for the whole window).
 */
export const GRACE_FRAME_BUFFER_MAX_BYTES = 256 * 1024;

/**
 * Max number of frames buffered through the disconnect grace window,
 * complementing {@link GRACE_FRAME_BUFFER_MAX_BYTES}: bytes alone
 * would let a flood of tiny frames grow the buffer's object overhead
 * unbounded. Interactive JSON-RPC traffic over a ~15s gap stays far
 * below this.
 */
export const GRACE_FRAME_BUFFER_MAX_FRAMES = 512;

/**
 * Max inbound WebSocket message size the relay accepts before Bun closes the
 * socket with 1009 MessageTooBig. Generous because client frames carry whole
 * JSON-RPC payloads (file contents, tool results) inside a relay envelope; the
 * daemon's per-frame guard keeps JSON-RPC frames far below this.
 */
export const RELAY_MAX_WS_PAYLOAD_BYTES = 128 * 1024 * 1024;

/**
 * Backend-side "skip resume" gate. Deliberately tighter than
 * {@link COMPUTER_STALE_MS} so we resume ~2s before the relay would
 * refuse to forward, avoiding a TOCTOU race where the daemon dies
 * between the status check and the client's WS upgrade. The buffer is
 * larger than warm-resume p99 (~2.3s in production), so even if we
 * "wastefully" resume a borderline-fresh daemon, the client's connect
 * window still covers it.
 */
export const COMPUTER_FRESH_MS = 3_000;

/** Subprotocol prefix for relay<->daemon version negotiation (`factory-relay.N`). */
export const RELAY_SUBPROTOCOL_PREFIX = 'factory-relay';

/** Current subprotocol version. Increment for each new capability. */
export const RELAY_PROTOCOL_VERSION = 1;

/**
 * Subprotocol version at which the relay begins initiating ping/pong
 * (relay->daemon). Daemons at this version or above receive
 * `relay.ping` from the relay and must reply `relay.pong`; older
 * daemons stay on the passive {@link COMPUTER_STALE_MS} path.
 */
export const RELAY_PROTOCOL_VERSION_INITIATE_PING = 1;

/**
 * Ping interval shared by both liveness directions: relay->daemon
 * (ComputerLivenessMonitor) and daemon->relay (RelayConnection).
 * Keeping a single source of truth keeps the two symmetrical.
 * Overridable via env on the relay side.
 */
export const DEFAULT_PING_INTERVAL_MS = 1_000;

/**
 * Max pong age before closing (~5 missed pings). Shared by both directions.
 * Overridable via env on the relay side. Deliberately generous: BYOM daemons
 * on consumer WANs see multi-second latency/loss spikes while otherwise
 * healthy, and a tighter deadline (previously 2s) killed those connections
 * en masse (~161 pong-timeout closes per 14d on a single active machine).
 */
export const DEFAULT_PING_TIMEOUT_MS = 5_000;

/**
 * Send-buffer ceiling (bytes). Socket closed after {@link RELAY_BUFFER_STALL_TICKS}
 * consecutive ticks above this. Version-agnostic (inspects relay's own buffer).
 * Overridable via env.
 */
export const RELAY_MAX_BUFFERED_BYTES = 8 * 1024 * 1024;

/** Consecutive stalls above {@link RELAY_MAX_BUFFERED_BYTES} before close. Overridable via env. */
export const RELAY_BUFFER_STALL_TICKS = 3;
