import {
  COMPUTE_LIMIT_EXCEEDED_MESSAGE,
  RelayAuthErrorCode,
  RelayFailureDisposition,
  relayFailureDisposition,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  DaemonAuthenticateErrorDataSchema,
  DaemonAuthenticateFailureReason,
  JsonRpcErrorCode,
  RelayCloseCode,
} from '@factory/droid-sdk-core/protocol/shared';

import { DaemonClientErrorCode } from '../enums';
import {
  ClientDestroyedError,
  ComputeLimitExceededError,
  ConnectionClosedError,
  DaemonClientError,
  RelayConnectionError,
  RequestTimeoutError,
  WebSocketConnectionError,
} from '../errors';
import { ConnectionFailureReason } from './enums';
import { ConnectionFailureError } from './errors';

import type { JsonRpcError } from '@factory/droid-sdk-core/protocol/shared';

// ---------------------------------------------------------------------------
// Reason behavior
// ---------------------------------------------------------------------------

/**
 * Retryability and user-facing text for every failure reason.
 *
 * A full `Record`, so a new {@link ConnectionFailureReason} fails to compile
 * until its retryability is declared. Retrying something permanent burns the
 * caller's whole connection budget, which is too quiet a failure to leave to
 * a hand-maintained list.
 */
const REASON_BEHAVIOR: Record<
  ConnectionFailureReason,
  { retryable: boolean; message: string }
> = {
  [ConnectionFailureReason.NoToken]: {
    retryable: false,
    message: 'Authentication required. Please sign in.',
  },
  [ConnectionFailureReason.AuthRejected]: {
    retryable: false,
    message: 'Authentication failed. Please sign in again.',
  },
  [ConnectionFailureReason.IdentityMismatch]: {
    retryable: false,
    message: 'Identity mismatch. Please sign in again.',
  },
  [ConnectionFailureReason.SecureIdentityRejected]: {
    retryable: false,
    message:
      'Could not verify this computer’s secure identity. Refresh the computer connection details.',
  },
  [ConnectionFailureReason.SecureProtocolViolation]: {
    retryable: false,
    message:
      'The secure connection was closed because its protocol verification failed.',
  },
  [ConnectionFailureReason.ProtocolMismatch]: {
    retryable: false,
    message: 'Protocol version mismatch. Please update your client.',
  },
  [ConnectionFailureReason.ComputeLimitExceeded]: {
    retryable: false,
    message: COMPUTE_LIMIT_EXCEEDED_MESSAGE,
  },
  [ConnectionFailureReason.ComputerSessionLimitExceeded]: {
    retryable: false,
    message: 'This organization has reached its active Cloud session limit.',
  },
  [ConnectionFailureReason.ComputerPolicyDisabled]: {
    retryable: false,
    message: 'Your organization does not allow this computer to run.',
  },
  [ConnectionFailureReason.RelayUnauthorized]: {
    retryable: false,
    message: 'Relay authentication failed. Please sign in again.',
  },
  [ConnectionFailureReason.RelayWrongRegion]: {
    retryable: false,
    message: 'This computer belongs to a different Factory region.',
  },
  [ConnectionFailureReason.DaemonConflict]: {
    retryable: false,
    message:
      'Another daemon is already connected to this computer. Restart it to reconnect.',
  },
  [ConnectionFailureReason.SharedSessionAccessDenied]: {
    retryable: false,
    message: 'You are not a member of this shared session.',
  },
  [ConnectionFailureReason.SharedSessionUnavailable]: {
    retryable: true,
    message: 'The computer for this shared session is not available.',
  },
  [ConnectionFailureReason.RelayUnreachable]: {
    retryable: true,
    message: 'Relay server is unreachable. Please try again.',
  },
  [ConnectionFailureReason.RelayCredentialUnavailable]: {
    retryable: true,
    message:
      'Relay authentication credential is unavailable. Please try again.',
  },
  [ConnectionFailureReason.RelayTimeout]: {
    retryable: true,
    message: 'Relay connection timed out.',
  },
  [ConnectionFailureReason.RelayAuthRejected]: {
    retryable: true,
    message: 'Relay authentication failed. Please sign in again.',
  },
  [ConnectionFailureReason.RelayGatewayError]: {
    retryable: true,
    message: 'Factory API is temporarily unavailable. Please try again.',
  },
  [ConnectionFailureReason.RelayRateLimited]: {
    retryable: true,
    message:
      'Too many connection attempts. Please wait a moment and try again.',
  },
  [ConnectionFailureReason.ComputerOffline]: {
    retryable: true,
    message: 'Computer is offline or hibernating.',
  },
  [ConnectionFailureReason.ComputerDisconnected]: {
    retryable: true,
    message: 'Computer disconnected unexpectedly.',
  },
  [ConnectionFailureReason.DaemonNotSpawned]: {
    retryable: true,
    message: 'Could not reach the daemon. It may still be starting.',
  },
  [ConnectionFailureReason.DaemonUnreachable]: {
    retryable: true,
    message: 'Could not reach the daemon. It may still be starting.',
  },
  [ConnectionFailureReason.DaemonTimeout]: {
    retryable: true,
    message: 'Daemon connection timed out.',
  },
  [ConnectionFailureReason.DaemonShuttingDown]: {
    retryable: true,
    message: 'The computer is shutting down.',
  },
  [ConnectionFailureReason.DaemonUpdating]: {
    retryable: true,
    message: 'The computer is restarting to apply an update.',
  },
  [ConnectionFailureReason.ClientOrphaned]: {
    retryable: true,
    message: 'Connection was reset by the relay. Reconnecting.',
  },
  [ConnectionFailureReason.GraceBufferOverflow]: {
    retryable: true,
    message:
      'Connection was reset while the computer was reconnecting. Reconnecting.',
  },
  [ConnectionFailureReason.HeartbeatTimeout]: {
    retryable: true,
    message: 'Connection timed out waiting for a response.',
  },
  [ConnectionFailureReason.SecureLocalFailure]: {
    retryable: true,
    message: 'Connection interrupted. Try again.',
  },
  [ConnectionFailureReason.SecureHandshakeFailed]: {
    retryable: true,
    message: "Couldn't establish a secure connection. Try again.",
  },
  [ConnectionFailureReason.ConnectionLost]: {
    retryable: true,
    message: 'Connection lost.',
  },
  [ConnectionFailureReason.Unknown]: {
    retryable: true,
    message: 'An unexpected connection error occurred.',
  },
};

export function isRetryableReason(reason: ConnectionFailureReason): boolean {
  return REASON_BEHAVIOR[reason].retryable;
}

const MAX_CAUSE_DEPTH = 10;

/**
 * Next link in an error's cause chain. Standard `Error.cause` first; the
 * backend's `ResponseError` family keeps its cause under `metadata.cause`
 * instead, and this package cannot import that class to narrow on it.
 */
function nextCause(error: unknown): unknown {
  if (!(error instanceof Error)) return undefined;
  if (error.cause !== undefined) return error.cause;
  if (
    'metadata' in error &&
    typeof error.metadata === 'object' &&
    error.metadata !== null &&
    'cause' in error.metadata
  ) {
    return error.metadata.cause;
  }
  return undefined;
}

/**
 * The classified reason carried by a connect-phase error, looking through
 * `cause` wrappers (callers such as the backend wrap the SDK error in their
 * own domain error before it reaches the code that records the failure).
 */
export function findConnectionFailureReason(
  error: unknown
): ConnectionFailureReason | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current; depth++) {
    if (current instanceof ConnectionFailureError) return current.reason;
    if (current instanceof RelayConnectionError) return current.reason;
    current = nextCause(current);
  }
  return undefined;
}

/**
 * Whether `error` or an error it wraps satisfies `matches`, looking through
 * the same `cause` wrappers as {@link findConnectionFailureReason}.
 */
export function someErrorInCauseChain(
  error: unknown,
  matches: (link: unknown) => boolean
): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH && current; depth++) {
    if (matches(current)) return true;
    current = nextCause(current);
  }
  return false;
}

/**
 * Whether a connect-phase error is worth another attempt. Errors that carry a
 * classified reason answer from {@link REASON_BEHAVIOR}; anything unclassified
 * (a raw socket error, a daemon RPC failure) stays retryable so a transient
 * blip is never mistaken for a permanent rejection.
 */
export function isRetryableConnectionError(error: unknown): boolean {
  if (error instanceof ConnectionFailureError) return error.retryable;
  if (error instanceof RelayConnectionError) {
    return isRetryableReason(error.reason);
  }
  return true;
}

/**
 * Whether a request on an established link failed because the link itself is
 * gone: the socket closed or errored, the transport refused to send, the
 * client was torn down, the request got no answer in time, or a dial failed.
 *
 * A JSON-RPC error answer or a response that failed schema validation proves
 * the daemon is reachable, so redialing cannot change what it says. A canceled
 * caller or a request the client rejected locally is not evidence of loss
 * either. Every such case answers false. Whether a lost link is worth dialing
 * again is left to the caller that owns the redial.
 */
export function isConnectionLossError(error: unknown): boolean {
  return (
    error instanceof ConnectionClosedError ||
    error instanceof WebSocketConnectionError ||
    error instanceof ClientDestroyedError ||
    error instanceof RequestTimeoutError ||
    error instanceof ConnectionFailureError ||
    error instanceof RelayConnectionError ||
    (error instanceof DaemonClientError &&
      error.code === DaemonClientErrorCode.TransportNotConnected)
  );
}

/**
 * True when the relay signalled the computer is unreachable, regardless
 * of which connect phase it surfaced in (WS handshake, relay-auth, or
 * in-flight RPC). `ComputerOffline` and `ComputerDisconnected` are
 * equivalent here — the user's machine isn't there.
 */
export function isComputerOfflineError(e: unknown): boolean {
  if (
    e instanceof ConnectionClosedError &&
    (e.closeCode === RelayCloseCode.ComputerOffline ||
      e.closeCode === RelayCloseCode.ComputerDisconnected)
  ) {
    return true;
  }
  if (
    e instanceof WebSocketConnectionError &&
    (e.closeCode === RelayCloseCode.ComputerOffline ||
      e.closeCode === RelayCloseCode.ComputerDisconnected)
  ) {
    return true;
  }
  if (
    e instanceof RelayConnectionError &&
    (e.reason === ConnectionFailureReason.ComputerOffline ||
      e.reason === ConnectionFailureReason.ComputerDisconnected)
  ) {
    return true;
  }
  return false;
}

// ---------------------------------------------------------------------------
// Close-code classification
// ---------------------------------------------------------------------------

/**
 * Classify a close code, for both relay-auth and established-connection
 * closes so the same code never means two things.
 *
 * Covers agent-directed codes too. They should not reach a client socket, but
 * classifying them costs a case and the alternative is the silent
 * misclassification this mapping exists to prevent.
 *
 * Returns undefined for standard 1xxx codes and for relay codes that carry no
 * distinct client-facing meaning, leaving the default to the caller.
 */
export function failureReasonFromCloseCode(
  closeCode: number | undefined
): ConnectionFailureReason | undefined {
  switch (closeCode) {
    case RelayCloseCode.ComputerOffline:
      return ConnectionFailureReason.ComputerOffline;
    case RelayCloseCode.ComputerDisconnected:
    case RelayCloseCode.RelayShuttingDown:
    case RelayCloseCode.ComputerPongTimeout:
      return ConnectionFailureReason.ComputerDisconnected;
    case RelayCloseCode.AuthTimeout:
      return ConnectionFailureReason.RelayTimeout;
    case RelayCloseCode.Unauthorized:
      return ConnectionFailureReason.RelayUnauthorized;
    case RelayCloseCode.WrongRegion:
      return ConnectionFailureReason.RelayWrongRegion;
    case RelayCloseCode.ServiceUnavailable:
      return ConnectionFailureReason.RelayGatewayError;
    case RelayCloseCode.ComputerRateLimited:
      return ConnectionFailureReason.RelayRateLimited;
    case RelayCloseCode.DuplicateComputerConflict:
      return ConnectionFailureReason.DaemonConflict;
    case RelayCloseCode.DaemonShuttingDown:
      return ConnectionFailureReason.DaemonShuttingDown;
    case RelayCloseCode.DaemonUpdating:
      return ConnectionFailureReason.DaemonUpdating;
    case RelayCloseCode.ClientOrphaned:
      return ConnectionFailureReason.ClientOrphaned;
    case RelayCloseCode.GraceBufferOverflow:
      return ConnectionFailureReason.GraceBufferOverflow;
    // Protocol faults the user cannot act on differently from a generic drop.
    case RelayCloseCode.MalformedEnvelope:
    case RelayCloseCode.DuplicateComputer:
    case RelayCloseCode.ComputerSendStalled:
      return undefined;
    case RelayCloseCode.TamperDetected:
      return ConnectionFailureReason.SecureProtocolViolation;
    default:
      return undefined;
  }
}

/**
 * Whether a connection that closed with this code is worth dialing again.
 * Codes with a classified reason answer from {@link REASON_BEHAVIOR}; standard
 * 1xxx codes and relay codes without a client-facing meaning stay retryable,
 * the same default as {@link isRetryableConnectionError}.
 */
export function isRetryableCloseCode(closeCode: number | undefined): boolean {
  const reason = failureReasonFromCloseCode(closeCode);
  return reason === undefined || isRetryableReason(reason);
}

/**
 * Classify a relay `auth_error`. The relay's `code` picks the reason. A frame
 * without one, from a relay that predates the code field, is read through the
 * shared {@link relayFailureDisposition} table, which the daemon's own relay
 * connection uses too.
 */
export function failureReasonFromRelayAuthError(
  code: RelayAuthErrorCode | undefined,
  retryable: boolean | undefined
): ConnectionFailureReason {
  switch (code) {
    case RelayAuthErrorCode.ComputerAlreadyConnected:
      return ConnectionFailureReason.DaemonConflict;
    case RelayAuthErrorCode.Unauthorized:
      return ConnectionFailureReason.RelayUnauthorized;
    case RelayAuthErrorCode.WrongRegion:
      return ConnectionFailureReason.RelayWrongRegion;
    case RelayAuthErrorCode.ServiceUnavailable:
      return ConnectionFailureReason.RelayGatewayError;
    case RelayAuthErrorCode.RateLimited:
      return ConnectionFailureReason.RelayRateLimited;
    case undefined:
      return relayFailureDisposition({ authError: { retryable } }) ===
        RelayFailureDisposition.Retry
        ? ConnectionFailureReason.RelayAuthRejected
        : ConnectionFailureReason.RelayUnauthorized;
    default: {
      const exhaustiveCheck: never = code;
      return exhaustiveCheck;
    }
  }
}

/**
 * Classify a rejected `daemon.authenticate` response.
 *
 * The daemon distinguishes "you are not this computer's user/organization"
 * and "I could not reach the backend to check" from a plain credential
 * rejection through `error.data.reason`. Identity mismatches keep the
 * daemon's message because it says what mismatched (user, selected
 * organization, organization access) and no client-side reason can.
 */
export function classifyDaemonAuthenticateError(error: JsonRpcError): {
  reason: ConnectionFailureReason;
  message?: string;
} {
  if (error.code !== JsonRpcErrorCode.AUTHENTICATION_ERROR) {
    return { reason: ConnectionFailureReason.Unknown };
  }
  const reason = DaemonAuthenticateErrorDataSchema.safeParse(error.data).data
    ?.reason;
  switch (reason) {
    case DaemonAuthenticateFailureReason.UserMismatch:
    case DaemonAuthenticateFailureReason.OrganizationSelectionMismatch:
    case DaemonAuthenticateFailureReason.OrganizationAccessDenied:
      return {
        reason: ConnectionFailureReason.IdentityMismatch,
        message: error.message,
      };
    case DaemonAuthenticateFailureReason.VerificationUnavailable:
      return { reason: ConnectionFailureReason.RelayGatewayError };
    case undefined:
      return { reason: ConnectionFailureReason.AuthRejected };
    default: {
      const exhaustiveCheck: never = reason;
      return exhaustiveCheck;
    }
  }
}

// ---------------------------------------------------------------------------
// Factory helper for constructing ConnectionFailure instances
// ---------------------------------------------------------------------------

export function createConnectionFailure(
  reason: ConnectionFailureReason,
  opts?: {
    cause?: Error;
    retryable?: boolean;
    /** Server-authored user-facing text that is more specific than the reason's default. */
    message?: string;
    /** Per-attempt correlation id logged with secure-channel telemetry, when available. */
    attemptId?: string;
  }
): ConnectionFailureError {
  const behavior = REASON_BEHAVIOR[reason];
  return new ConnectionFailureError(reason, {
    retryable: opts?.retryable ?? behavior.retryable,
    cause: opts?.cause,
    message: opts?.message ?? behavior.message,
    attemptId: opts?.attemptId,
  });
}

/**
 * Classify an error thrown while starting a managed computer or opening the
 * transport. Transports can throw an already-classified failure (e.g. the IPC
 * transport's DaemonNotSpawned), which keeps its specific reason instead of
 * collapsing into the DaemonUnreachable fallback.
 */
export function classifyConnectError(error: unknown): ConnectionFailureError {
  if (error instanceof ConnectionFailureError) {
    return error;
  }
  const reason =
    error instanceof RelayConnectionError
      ? error.reason
      : error instanceof ComputeLimitExceededError
        ? ConnectionFailureReason.ComputeLimitExceeded
        : ConnectionFailureReason.DaemonUnreachable;
  return createConnectionFailure(reason, {
    cause: error instanceof Error ? error : undefined,
    message:
      error instanceof ComputeLimitExceededError ? error.detail : undefined,
    attemptId:
      error instanceof RelayConnectionError ? error.attemptId : undefined,
  });
}
