import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';

import { DaemonClientErrorCode } from './enums';

import type { ConnectionFailureReason } from './session/enums';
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
    public readonly requestId: string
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
}

export class RelayConnectionError extends DaemonClientError {
  public readonly reason: ConnectionFailureReason;

  constructor(reason: ConnectionFailureReason, originalError?: Error) {
    super(
      `Relay connection failed: ${reason}`,
      DaemonClientErrorCode.RelayConnection
    );
    this.name = 'RelayConnectionError';
    this.reason = reason;
    this.cause = originalError;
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
  constructor(message: string, cause?: Error) {
    super(message, DaemonClientErrorCode.ComputeLimitExceeded);
    this.name = 'ComputeLimitExceededError';
    this.cause = cause;
    Object.setPrototypeOf(this, ComputeLimitExceededError.prototype);
  }
}
