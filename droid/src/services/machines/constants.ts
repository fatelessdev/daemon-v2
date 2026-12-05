import { ConnectionFailureReason } from '@factory/daemon-sdk/session';

/**
 * Retryable dial failures that say nothing about whether the computer is
 * paused: the relay's own, secure-channel handshake/local failures, and a
 * daemon that took the connection but didn't finish authenticating it in time,
 * which a paused computer never does.
 */
export const TRANSIENT_DIAL_FAILURE_REASONS: ReadonlySet<ConnectionFailureReason> =
  new Set([
    ConnectionFailureReason.RelayUnreachable,
    ConnectionFailureReason.RelayCredentialUnavailable,
    ConnectionFailureReason.RelayTimeout,
    ConnectionFailureReason.RelayAuthRejected,
    ConnectionFailureReason.RelayGatewayError,
    ConnectionFailureReason.RelayRateLimited,
    ConnectionFailureReason.DaemonTimeout,
    ConnectionFailureReason.SecureHandshakeFailed,
    ConnectionFailureReason.SecureLocalFailure,
  ]);

/**
 * How long an exit waits for template launches no droid claimed to delete
 * their computers. The backend's cleanup deletes one an exit leaves behind.
 */
export const TEMPLATE_LAUNCH_EXIT_CANCEL_TIMEOUT_MS = 10_000;

/** The home folder; the machine's daemon expands it. */
export const MACHINE_HOME_FOLDER = '~';

/** This machine's name when neither its hostname nor its OS name is usable. */
export const LOCAL_MACHINE_FALLBACK_NAME = 'this-machine';

/** Recent folders the folder step offers. */
export const MACHINE_RECENT_FOLDER_LIMIT = 8;

/**
 * How long Force reboot waits for a connect to the machine to settle, as in
 * Desktop: the backend's recovery doesn't wait for a wake's lifecycle lease.
 */
export const MACHINE_REBOOT_CONNECT_WAIT_MS = 30_000;
