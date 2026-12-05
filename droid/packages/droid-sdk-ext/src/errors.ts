import {
  DroidClientError,
  ProtocolError,
} from '@factory/droid-sdk-core/errors';
import { ContextErrorResponseSchema } from '@factory/droid-sdk-core/protocol/context';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';

import type { ContextErrorResponse } from '@factory/droid-sdk-core/protocol/context';
import type { JsonRpcError } from '@factory/droid-sdk-core/protocol/shared';

/**
 * The connection the call needed is not usable: a Factory API request that
 * never got a response, a session handle that is detached, or a session that
 * another client closed or whose host ended while a turn was streaming.
 */
export class ConnectionError extends DroidClientError {
  constructor(message: string, metadata?: Record<string, unknown>) {
    super(message, metadata);
    this.name = 'ConnectionError';
    Object.setPrototypeOf(this, ConnectionError.prototype);
  }
}

/**
 * Thrown by `fork()`, `rewind()` and `handoff()` when the successor session
 * was created but this connection could not open it. The source session
 * is untouched; `sessions.resume(replacementSessionId)` opens the successor
 * later.
 */
export class SessionReplacementError extends DroidClientError {
  readonly sessionId: string;

  readonly replacementSessionId: string;

  constructor(
    sessionId: string,
    replacementSessionId: string,
    options: { cause: unknown }
  ) {
    super(
      `Created session ${replacementSessionId} from session ${sessionId}, but could not open it.`,
      { cause: options.cause, sessionId, replacementSessionId }
    );
    this.sessionId = sessionId;
    this.replacementSessionId = replacementSessionId;
    this.name = 'SessionReplacementError';
    Object.setPrototypeOf(this, SessionReplacementError.prototype);
  }
}

/**
 * Thrown when `stream()` is called on a session that is already streaming.
 * A session runs one turn at a time, and session notifications carry no turn
 * identifier, so overlapping streams would receive each other's messages.
 * Await the first stream, or call `interrupt()` before starting another.
 */
export class ConcurrentStreamError extends DroidClientError {
  readonly sessionId: string;

  constructor(sessionId: string) {
    super(
      `Session ${sessionId} is already streaming. A session runs one turn at a time: await the active stream or call interrupt() before starting another.`,
      { sessionId }
    );
    this.sessionId = sessionId;
    this.name = 'ConcurrentStreamError';
    Object.setPrototypeOf(this, ConcurrentStreamError.prototype);
  }
}

/**
 * Non-2xx response from the context API. `code` and the version/sequence
 * fields let callers resolve conflicts, e.g. resume an append from
 * `currentSequence` after `sequence_gap`.
 */
export class ContextApiError extends ProtocolError {
  readonly status: number;

  readonly code?: string;

  readonly requestId?: string;

  readonly expectedVersion?: string;

  readonly currentVersion?: string;

  readonly currentSequence?: string;

  constructor(status: number, body: unknown) {
    const parsed = ContextErrorResponseSchema.safeParse(body);
    const error: Partial<ContextErrorResponse> = parsed.success
      ? parsed.data
      : {};
    super(error.detail ?? `Factory context API error (status ${status})`, {
      code: status,
    });
    this.name = 'ContextApiError';
    this.status = status;
    this.code = error.code;
    this.requestId = error.requestId;
    this.expectedVersion = error.expectedVersion;
    this.currentVersion = error.currentVersion;
    this.currentSequence = error.currentSequence;
    Object.setPrototypeOf(this, ContextApiError.prototype);
  }
}

/**
 * Either the SDK found no API key, so it started or launched nothing, or droid
 * refused to connect or to open a session with the caller's API key: it
 * answered JSON-RPC `AUTHENTICATION_ERROR`. A refused connection says only that
 * the daemon refused it, so the key may be invalid or revoked, or the daemon
 * may have no confirmed identity of its own. `metadata.code` is
 * `AUTHENTICATION_ERROR` in both cases, though droid never answered when no
 * key was found. `cause` is the error that carried a refusal.
 */
export class AuthenticationError extends ProtocolError {
  constructor(message: string, metadata?: Record<string, unknown>) {
    super(message, {
      ...metadata,
      code: JsonRpcErrorCode.AUTHENTICATION_ERROR,
    });
    this.name = 'AuthenticationError';
    Object.setPrototypeOf(this, AuthenticationError.prototype);
  }

  /** The error for a JSON-RPC error answer, if that answer refused the credential. */
  static fromRpcError(
    rpcError: JsonRpcError,
    metadata?: Record<string, unknown>
  ): AuthenticationError | undefined {
    if (rpcError.code !== JsonRpcErrorCode.AUTHENTICATION_ERROR) {
      return undefined;
    }
    return new AuthenticationError(rpcError.message, {
      ...metadata,
      data: rpcError.data,
    });
  }
}
