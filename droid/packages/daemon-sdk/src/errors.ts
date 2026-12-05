import {
  InternalErrorDataSchema,
  JsonRpcErrorCode,
  JsonRpcInternalErrorReason,
} from '@factory/droid-sdk-core/protocol/shared';

import { DaemonClientErrorCode } from './enums';

import type { ConnectionFailureReason } from './session/enums';
import type { RelayConnectionErrorOptions } from './types';
import type { RelayAuthErrorCode } from '@factory/droid-sdk-core/protocol/daemon';

class MetadataError extends Error {
  readonly metadata?: Record<string, unknown>;

  constructor(
    message: string,
    options?: Record<string, unknown> & { cause?: unknown }
  ) {
    const { cause, ...metadata } = options ?? {};
    super(message, { cause });
    this.metadata = Object.keys(metadata).length > 0 ? metadata : undefined;
    this.name = 'DaemonClientError';
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

export class MetaError extends MetadataError {}

/**
 * Thrown when a permission response targets a request id the controller no
 * longer tracks (already resolved elsewhere, or cleared when its session
 * closed). Callers use this to evict stale prompts instead of retrying.
 */
export class PermissionNotFoundError extends MetaError {
  constructor(requestId: string) {
    super('No pending permission found with ID', { requestId });
    this.name = 'PermissionNotFoundError';
    Object.setPrototypeOf(this, PermissionNotFoundError.prototype);
  }
}

/**
 * Thrown when an ask-user answer targets a request id the controller no
 * longer tracks (answered elsewhere, cleared by a stop, or its session
 * closed): nothing waits on the answer. An answer that does not fit a request
 * still pending throws a plain {@link MetaError} instead.
 */
export class AskUserNotFoundError extends MetaError {
  constructor(requestId: string) {
    super('No pending ask-user request found with ID', { requestId });
    this.name = 'AskUserNotFoundError';
    Object.setPrototypeOf(this, AskUserNotFoundError.prototype);
  }
}

export class AuthenticationError extends MetadataError {
  constructor(
    message?: string,
    options?: Record<string, unknown> & { cause?: unknown }
  ) {
    super(message ?? 'No access token available', options);
    this.name = 'AuthenticationError';
    Object.setPrototypeOf(this, AuthenticationError.prototype);
  }
}

export class DaemonClientError extends Error {
  constructor(
    message: string,
    public readonly code?: string
  ) {
    super(message);
    this.name = 'DaemonClientError';
    Object.setPrototypeOf(this, DaemonClientError.prototype);
  }
}

export class WebSocketConnectionError extends DaemonClientError {
  public readonly originalError?: Error;

  public readonly closeCode?: number;

  public readonly closeReason?: string;

  public readonly timeoutMs?: number;

  public readonly url?: string;

  constructor(
    message: string,
    metadata?: {
      originalError?: Error;
      closeCode?: number;
      closeReason?: string;
      timeoutMs?: number;
      url?: string;
    }
  ) {
    super(message, DaemonClientErrorCode.WsConnectionError);
    this.name = 'WebSocketConnectionError';
    this.originalError = metadata?.originalError;
    this.closeCode = metadata?.closeCode;
    this.closeReason = metadata?.closeReason;
    this.timeoutMs = metadata?.timeoutMs;
    this.url = metadata?.url;
    this.cause = metadata?.originalError;
    Object.setPrototypeOf(this, WebSocketConnectionError.prototype);
  }
}

/**
 * Thrown when the relay rejects `relay.authenticate`. Carries the relay's own
 * verdict on whether retrying is worthwhile.
 */
export class RelayAuthRejectedError extends DaemonClientError {
  constructor(
    message: string,
    public readonly authErrorCode?: RelayAuthErrorCode,
    public readonly retryable?: boolean
  ) {
    super(message, DaemonClientErrorCode.WsConnectionError);
    this.name = 'RelayAuthRejectedError';
    Object.setPrototypeOf(this, RelayAuthRejectedError.prototype);
  }
}

/** Thrown when the relay never answers `relay.authenticate` in time. */
export class RelayAuthTimeoutError extends DaemonClientError {
  constructor(public readonly timeoutMs: number) {
    super(
      `Relay authentication timed out after ${timeoutMs}ms`,
      DaemonClientErrorCode.WsConnectionError
    );
    this.name = 'RelayAuthTimeoutError';
    Object.setPrototypeOf(this, RelayAuthTimeoutError.prototype);
  }
}

/**
 * Thrown when an in-flight JSON-RPC request is rejected because the
 * underlying transport closed before a response arrived. Carries the
 * WebSocket close `code` and `reason` so callers can distinguish
 * benign disconnects (e.g. relay-signalled "computer offline") from
 * unexpected ones without string-matching error messages.
 */
export class ConnectionClosedError extends DaemonClientError {
  constructor(
    public readonly closeCode: number,
    public readonly closeReason: string
  ) {
    super(
      `Connection closed while request pending (code=${closeCode}, reason=${closeReason || 'unknown'})`,
      DaemonClientErrorCode.ConnectionClosed
    );
    this.name = 'ConnectionClosedError';
    Object.setPrototypeOf(this, ConnectionClosedError.prototype);
  }
}

export class RequestTimeoutError extends DaemonClientError {
  constructor(
    public readonly method: string,
    public readonly requestId: string,
    public readonly timeoutMs: number
  ) {
    super(
      `Request timeout after ${timeoutMs}ms: ${method} (${requestId})`,
      DaemonClientErrorCode.RequestTimeout
    );
    this.name = 'RequestTimeoutError';
    Object.setPrototypeOf(this, RequestTimeoutError.prototype);
  }
}

export class ClientDestroyedError extends DaemonClientError {
  constructor() {
    super('Client destroyed', DaemonClientErrorCode.ClientDestroyed);
    this.name = 'ClientDestroyedError';
    Object.setPrototypeOf(this, ClientDestroyedError.prototype);
  }
}

export class JsonRpcRequestError extends DaemonClientError {
  private static readonly RELAY_CAPABILITY_UNAVAILABLE_MESSAGE =
    'Relay is not available on this daemon instance. Start the daemon with --remote-control to enable Remote Control.';

  private static readonly LEGACY_RELAY_CAPABILITY_UNAVAILABLE_MESSAGE =
    'Relay is not available on this daemon instance. Start the daemon with --remote-access to enable relay capability.';

  private static readonly LEGACY_SESSION_NOT_FOUND_MESSAGE =
    'Session not found';

  private static readonly SESSION_NOT_RUNNING_MESSAGE =
    'No active session found for ID';

  private static readonly SHARED_SESSION_METHOD_REFUSAL_MESSAGE =
    'This method is not available on a shared session connection';

  private static readonly SHARED_SESSION_FIELDS_REFUSAL_MESSAGE =
    'These settings are not available on a shared session connection';

  private static readonly SHARED_SESSION_VIEWER_REFUSAL_MESSAGE =
    'This method is not available to a viewer of a shared session';

  private static readonly SHARED_SESSION_VIEWER_SESSION_NOT_RUNNING_MESSAGE =
    'This session is not running, and a viewer of a shared session cannot start it';

  private static readonly SHARED_SESSION_VIEWER_SESSION_FOLDER_IS_HOME_MESSAGE =
    'This session runs in the home directory, and a viewer of a shared session cannot read its files';

  private static isRelayCapabilityUnavailable(error: {
    code: number;
    message: string;
  }): boolean {
    return (
      error.code === JsonRpcErrorCode.INVALID_REQUEST &&
      (error.message === this.RELAY_CAPABILITY_UNAVAILABLE_MESSAGE ||
        error.message === this.LEGACY_RELAY_CAPABILITY_UNAVAILABLE_MESSAGE)
    );
  }

  constructor(
    message: string,
    public readonly error: { code: number; message: string; data?: unknown },
    public readonly requestId: string,
    /**
     * The protocol version the peer stamped on this refusal. A refused
     * request does not update the connection's own record of it, and a
     * refused authentication is the only answer that connection ever gets.
     */
    public readonly peerProtocolVersion?: string
  ) {
    // Keep the raw RPC error for older protocol consumers, but show current
    // terminology wherever the client error reaches the user.
    super(
      JsonRpcRequestError.isRelayCapabilityUnavailable(error)
        ? JsonRpcRequestError.RELAY_CAPABILITY_UNAVAILABLE_MESSAGE.replace(
            '--remote-control',
            '--remote-control (or --remote-access on older Droid versions)'
          )
        : message,
      DaemonClientErrorCode.JsonRpcError
    );
    this.name = 'JsonRpcRequestError';
    Object.setPrototypeOf(this, JsonRpcRequestError.prototype);
  }

  get isRelayCapabilityUnavailable(): boolean {
    return JsonRpcRequestError.isRelayCapabilityUnavailable(this.error);
  }

  /**
   * What telemetry records in place of `message`, which can be the droid's
   * local diagnostic (provider text, a configured AWS profile). The scrubber
   * reads it (`getOmittedMessage`).
   */
  get telemetryMessage(): string {
    return `JSON-RPC error ${this.error.code} (message omitted)`;
  }

  /**
   * Whether the daemon answered that it does not have the session. Daemons
   * from before the not-found code answer with an internal error that
   * carries only this message.
   */
  get isSessionNotFound(): boolean {
    const { code, message } = this.error;
    return (
      code === JsonRpcErrorCode.ENTITY_NOT_FOUND ||
      (code === JsonRpcErrorCode.INTERNAL_ERROR &&
        message === JsonRpcRequestError.LEGACY_SESSION_NOT_FOUND_MESSAGE)
    );
  }

  /**
   * Whether the daemon hosts no running process for the session id, as after
   * it reaped an idle one. The daemon answers this way whether or not the
   * session exists on disk, so it says only that nothing of it is running.
   */
  get isSessionNotRunning(): boolean {
    const { code, message } = this.error;
    return (
      code === JsonRpcErrorCode.INTERNAL_ERROR &&
      message === JsonRpcRequestError.SESSION_NOT_RUNNING_MESSAGE
    );
  }

  /**
   * Whether the daemon refused a request because a shared session
   * connection may not call this method or set these fields. Daemons from
   * before a capability reached members refuse it this way, so the caller
   * usually needs a newer daemon.
   */
  get isSharedSessionRefusal(): boolean {
    const { code, message } = this.error;
    return (
      (code === JsonRpcErrorCode.INVALID_REQUEST &&
        message ===
          JsonRpcRequestError.SHARED_SESSION_METHOD_REFUSAL_MESSAGE) ||
      (code === JsonRpcErrorCode.INVALID_PARAMS &&
        message === JsonRpcRequestError.SHARED_SESSION_FIELDS_REFUSAL_MESSAGE)
    );
  }

  /**
   * Whether the daemon refused a request because the caller is a viewer of
   * the shared session, who may only read it. Unlike
   * {@link isSharedSessionRefusal}, a newer daemon answers the same way: the
   * caller needs a role that may write.
   */
  get isSharedSessionViewerRefusal(): boolean {
    const { code, message } = this.error;
    return (
      code === JsonRpcErrorCode.INVALID_REQUEST &&
      message === JsonRpcRequestError.SHARED_SESSION_VIEWER_REFUSAL_MESSAGE
    );
  }

  /**
   * Whether the daemon refused a viewer's load because nothing there is
   * running the shared session, which a viewer cannot start. It says nothing
   * against the session: someone who may write can start it, and until then
   * its saved transcript is what there is to show.
   */
  get isSharedSessionViewerSessionNotRunning(): boolean {
    const { code, message } = this.error;
    return (
      code === JsonRpcErrorCode.INVALID_REQUEST &&
      message ===
        JsonRpcRequestError.SHARED_SESSION_VIEWER_SESSION_NOT_RUNNING_MESSAGE
    );
  }

  /**
   * Whether the daemon refused a viewer a read of the shared session's
   * folder (its files, their names, its changes or its file links) because
   * the session runs in the home directory of the account it runs as, or in
   * a folder that holds it. The answer is the same whatever the viewer asked
   * for and whether or not it exists, so it is never a missing file; the
   * session's transcript stays readable.
   */
  get isSharedSessionViewerSessionFolderIsHome(): boolean {
    const { code, message } = this.error;
    return (
      code === JsonRpcErrorCode.INVALID_REQUEST &&
      message ===
        JsonRpcRequestError.SHARED_SESSION_VIEWER_SESSION_FOLDER_IS_HOME_MESSAGE
    );
  }

  /**
   * Whether the daemon refused the request because its host ran out of
   * resources, named by `data.reason`. The daemon gives that reason when it
   * refuses work on a full disk and when an operation fails for a full disk,
   * a read-only filesystem, out of memory or a process limit, and does not
   * say which.
   */
  get isHostResourcesExhausted(): boolean {
    return (
      InternalErrorDataSchema.safeParse(this.error.data).data?.reason ===
      JsonRpcInternalErrorReason.HostResourcesExhausted
    );
  }
}

export class RelayConnectionError extends DaemonClientError {
  public readonly reason: ConnectionFailureReason;

  public readonly retryDelayMs?: number;

  public readonly attemptId?: string;

  constructor(
    reason: ConnectionFailureReason,
    originalError?: Error,
    options?: RelayConnectionErrorOptions
  ) {
    super(
      `Relay connection failed: ${reason}`,
      DaemonClientErrorCode.RelayConnection
    );
    this.name = 'RelayConnectionError';
    this.reason = reason;
    this.cause = originalError;
    this.retryDelayMs = options?.retryDelayMs;
    this.attemptId = options?.attemptId;
    Object.setPrototypeOf(this, RelayConnectionError.prototype);
  }
}

/**
 * Thrown when a caller's own lifetime (deadline or cancellation) ended before
 * the work it owns could run or finish.
 *
 * Distinct from {@link RequestTimeoutError}: that is one RPC exceeding its own
 * per-request budget, while this is the whole operation being over. Callers
 * use it to stop without treating the absence of a result as evidence about
 * whatever they were asking about.
 */
export class OperationCanceledError extends DaemonClientError {
  readonly metadata?: Record<string, unknown>;

  constructor(
    public readonly operation: string,
    metadata?: Record<string, unknown>
  ) {
    super(
      'Operation canceled before completion',
      DaemonClientErrorCode.OperationCanceled
    );
    this.name = 'OperationCanceledError';
    this.metadata = { operation, ...metadata };
    Object.setPrototypeOf(this, OperationCanceledError.prototype);
  }
}

/**
 * Thrown when the connected daemon does not implement a method this client
 * knows about (an older peer). Carries no verdict about the subject of the
 * call: callers must treat it as "no answer available here", never as a
 * negative answer, and must not fall back to a lifecycle RPC to fake one.
 */
export class DaemonMethodUnsupportedError extends DaemonClientError {
  constructor(
    public readonly method: string,
    options?: { cause?: unknown }
  ) {
    super(
      `Daemon does not support method: ${method}`,
      DaemonClientErrorCode.MethodUnsupported
    );
    this.name = 'DaemonMethodUnsupportedError';
    this.cause = options?.cause;
    Object.setPrototypeOf(this, DaemonMethodUnsupportedError.prototype);
  }
}

export class ComputeLimitExceededError extends DaemonClientError {
  /**
   * Server-authored user-facing text, shown instead of the generic
   * compute-limit copy once the error becomes a connection failure.
   */
  readonly detail?: string;

  /** The server's `metadata.errorType`, naming which limit refused the start. */
  readonly errorType?: string;

  constructor(
    message: string,
    cause?: Error,
    options?: { detail?: string; errorType?: string }
  ) {
    super(message, DaemonClientErrorCode.ComputeLimitExceeded);
    this.name = 'ComputeLimitExceededError';
    this.cause = cause;
    this.detail = options?.detail;
    this.errorType = options?.errorType;
    Object.setPrototypeOf(this, ComputeLimitExceededError.prototype);
  }
}

/**
 * `TunnelConnection.connect()` failed because a caller closed the tunnel while
 * it was dialing.
 *
 * Distinct from a dial failure: there is nothing to retry, and every caller
 * sees the same signal whether it closed before or after the socket existed.
 */
export class TunnelClosedError extends MetaError {
  constructor() {
    super('Tunnel connection closed while connecting');
    this.name = 'TunnelClosedError';
  }
}

/**
 * A sized workstream write (a start, a tag write or a machine edit) refused
 * before it was sent, because the authenticated daemon does not apply
 * computer sizes and would run every machine at its default size. Nothing
 * reached the daemon, so no session or edit exists for it.
 */
export class WorkstreamMachineSizesUnsupportedError extends MetaError {
  constructor(message: string, metadata: { sessionId: string | undefined }) {
    super(message, {
      ...metadata,
      reason: 'mission_machine_sizes_unsupported',
    });
    this.name = 'WorkstreamMachineSizesUnsupportedError';
  }
}

/**
 * Abort reason for a connection setup that a newer setup for the same machine
 * replaced (force-fresh or identity/configuration replacement). The replaced
 * dial's SLI row keeps `outcome=failure` but carries
 * `failureReason=superseded`, so failure rates can exclude it, and its
 * connect intent records no failure for it.
 */
export class ConnectAttemptSupersededError extends Error {
  constructor() {
    super('Connection setup superseded by a newer setup');
    Object.setPrototypeOf(this, ConnectAttemptSupersededError.prototype);
    this.name = 'ConnectAttemptSupersededError';
  }
}

export class AbortError extends Error {
  constructor(message: string = 'The operation was aborted') {
    super(message);
    Object.setPrototypeOf(this, AbortError.prototype);
    this.name = 'AbortError';
  }
}
