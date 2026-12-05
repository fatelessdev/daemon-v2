import { FactoryApiKeyRejectionDetail } from '@factory/common/factoryApiKeys';

import { DaemonListenMode } from '@/entrypoints/daemon/enums';

export const DAEMON_LISTEN_MODE_VALUES = [
  DaemonListenMode.WebSocket,
  DaemonListenMode.Ipc,
];

/**
 * Code of the refusal a `--listen ipc` daemon gives when its parent's channel
 * is already disconnected as the daemon starts.
 */
export const DAEMON_IPC_DISCONNECTED_ERROR_CODE =
  'droid.daemon.ipc-disconnected';

/**
 * Logged once the daemon's transport is open, after every declaration its
 * startup made (the catalog preparation start among them); the startup
 * performance harness reads a daemon log holding this line and no such
 * declaration as a revision that owns no preparation, rather than one whose
 * declaration is still unflushed. Unchanged across revisions for that reason.
 */
export const DAEMON_STARTED_LOG_MESSAGE = 'Daemon started';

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

/**
 * How long a remote-access start that failed with no usable Factory credential
 * (none at all, or one the server refused for good) waits before exiting.
 * Only a person signing in or provisioning a key fixes that,
 * so a service manager restarting at once (Factory-managed computers run
 * `Restart=always` with `RestartSec=1`) would only repeat the same refused
 * requests. A minute caps such a host at about 60 starts an hour, and a
 * credential provisioned meanwhile is still picked up within about a minute.
 */
export const REMOTE_ACCESS_MISSING_CREDENTIAL_EXIT_DELAY_MS = 60_000;

/**
 * Factory backend 401 `detail` values that name a credential no retry makes
 * valid, so a remote-access start refused with one waits before exiting.
 */
export const PERMANENT_AUTH_REJECTION_DETAILS: ReadonlySet<string> = new Set(
  Object.values(FactoryApiKeyRejectionDetail)
);
