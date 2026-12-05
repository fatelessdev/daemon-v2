import { MachineType } from '@factory/droid-sdk-core/protocol/daemon';

import { MACHINE_TYPE_WEBSOCKET_OVERRIDES } from '../constants';
import { ConnectionFailureReason } from './enums';
import {
  MachineConnectionConfig,
  MachineConnectionConfigExtras,
} from './types';

/**
 * Default connection configuration used as base for all machine types.
 */
export const DEFAULT_CONNECTION_CONFIG: MachineConnectionConfig = {
  connectionTimeoutMs: 5000,
  requestTimeoutMs: 30000,
  maxReconnectAttempts: 3,
  reconnectInitialDelayMs: 1000,
  reconnectMaxDelayMs: 10000,
  reconnectBackoffFactor: 1.5,
};

/**
 * Machine-type-specific config overrides applied on top of
 * {@link DEFAULT_CONNECTION_CONFIG} by {@link DaemonConnectionManager}.
 */
export const MACHINE_TYPE_CONFIG: Record<
  MachineType,
  MachineConnectionConfigExtras
> = {
  [MachineType.Ephemeral]: { maxPollAttempts: 15 },
  [MachineType.Local]: { maxPollAttempts: 15 },
  [MachineType.Computer]: {
    maxPollAttempts: 15,
    // Computers auto-reconnect only after a daemon update restart. Prod relay
    // logs put the restart gap at ~5s median, ~11s p99 and ~32s at worst; ten
    // attempts on the default 1s-10s backoff keep dialing for about a minute.
    maxReconnectAttempts: 10,
    connectionTimeoutMs:
      MACHINE_TYPE_WEBSOCKET_OVERRIDES[MachineType.Computer]
        .connectionTimeoutMs,
  },
};

/**
 * Poll budget for passive catalog discovery. Offline Computers stop at the
 * first attempt; the extra attempts absorb transient relay failures so
 * discovery does not miss an online Computer.
 */
export const PASSIVE_CATALOG_DISCOVERY_MAX_POLL_ATTEMPTS = 3;
export const PASSIVE_CATALOG_DISCOVERY_STOP_ON_RETRYABLE_ERRORS: readonly ConnectionFailureReason[] =
  [ConnectionFailureReason.ComputerOffline];

/**
 * Bounded retry/backoff for triggerSelfResume() loadSession attempts.
 * Used to recover transient failures (network blip, daemon respawn) without
 * silently stranding the user when their buffered answer cannot be flushed.
 */
export const SELF_RESUME_MAX_ATTEMPTS = 3;
export const SELF_RESUME_INITIAL_DELAY_MS = 500;
export const SELF_RESUME_MAX_DELAY_MS = 4000;
export const SELF_RESUME_BACKOFF_FACTOR = 2;

/**
 * Retry budget for initializeSession against a connected daemon.
 *
 * The daemon may take >30s to spawn the underlying droid exec child on a
 * cold start (Windows AV scanning the binary, slow disk, daemon-side retry
 * after a stuck child). Surfacing the renderer's request timeout as a
 * terminal error in that window confused users — the daemon would often
 * still succeed shortly after. We instead retry transparently and only
 * raise a single, terminal error after the budget is exhausted.
 */
export const INITIALIZE_SESSION_MAX_ATTEMPTS = 2;

/**
 * How long a request that depends on a daemon capability waits for the
 * connection status that advertises it.
 */
export const CONNECTION_STATUS_WAIT_MS = 5_000;

/** Default deadline for an explicit {@link DaemonSessionController.checkLiveness} probe. */
export const DEFAULT_LIVENESS_PROBE_TIMEOUT_MS = 5_000;

/**
 * In-flight request silence window before the WebSocket stall watch sends a
 * lightweight liveness probe to distinguish a slow daemon from a dead link.
 */
export const STALL_WATCH_SILENCE_MS = 20_000;

/**
 * Maximum time the stall watch waits for a reply or any inbound frame after
 * dispatching its liveness probe before aborting the half-open socket.
 */
export const STALL_WATCH_PROBE_TIMEOUT_MS = 15_000;
