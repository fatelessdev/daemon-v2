import { DaemonListenMode } from '@/entrypoints/daemon/enums';

export const DAEMON_LISTEN_MODE_VALUES = [
  DaemonListenMode.WebSocket,
  DaemonListenMode.Ipc,
];

/**
 * Sent over an inherited IPC channel once the daemon's transport accepts
 * clients, whichever transport that is.
 */
export const DAEMON_READY_MESSAGE_TYPE = 'factory.daemon.ready';

/**
 * Bound on each wait of the daemon's startup bootstrap: the waits the command
 * action runs ahead of the run module (certificate extraction, the credential
 * refresh) and the run module's own (identity, settings init, updates, the
 * flags load). Each continues on expiry so a stuck step cannot strand daemon
 * readiness.
 */
export const DAEMON_BOOTSTRAP_TIMEOUT_MS = 15_000;

/**
 * Bound on each handler-owned bootstrap step other than shell loading (host
 * identity, tracing init).
 */
export const DAEMON_BOOTSTRAP_STEP_TIMEOUT_MS = 10_000;
