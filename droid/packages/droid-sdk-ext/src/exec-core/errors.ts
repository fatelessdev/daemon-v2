import type { LogMetadata } from './metadata/types.js';
import type { JsonRpcBaseResponseFailure } from '@factory/droid-sdk-core/protocol/shared';

/**
 * Base error for the SDK. Splits `cause` into the native `Error` cause
 * and exposes remaining keys as `metadata`.
 */
export class DroidClientError extends Error {
  readonly metadata?: LogMetadata;

  constructor(message: string, options?: LogMetadata) {
    const { cause, ...metadata } = options ?? {};
    super(message, { cause });
    this.metadata = Object.keys(metadata).length > 0 ? metadata : undefined;
    this.name = 'DroidClientError';
    Object.setPrototypeOf(this, DroidClientError.prototype);
  }
}

export class ConnectionError extends DroidClientError {
  /** The working directory that was used when spawning the process, if available. */
  readonly cwd?: string;

  /** The executable path that was used when spawning the process, if available. */
  readonly execPath?: string;

  constructor(
    message: string,
    metadata?: LogMetadata & { cwd?: string; execPath?: string }
  ) {
    super(message, metadata);
    this.cwd = metadata?.cwd;
    this.execPath = metadata?.execPath;
    this.name = 'ConnectionError';
    Object.setPrototypeOf(this, ConnectionError.prototype);
  }
}

export class TimeoutError extends DroidClientError {
  constructor(message: string, metadata?: LogMetadata) {
    super(message, metadata);
    this.name = 'TimeoutError';
    Object.setPrototypeOf(this, TimeoutError.prototype);
  }
}

export class ProtocolError extends DroidClientError {
  constructor(message: string, metadata?: LogMetadata) {
    super(message, metadata);
    this.name = 'ProtocolError';
    Object.setPrototypeOf(this, ProtocolError.prototype);
  }
}

/**
 * Reject a pick-options handler with this when no picker can be shown (for
 * example the attached client has no picker UI). The CLI is answered with
 * `rpcError` instead of a cancellation, so it can tell this apart from a user
 * who dismissed the picker and go on without one.
 */
export class PickOptionsUnavailableError extends DroidClientError {
  readonly rpcError: JsonRpcBaseResponseFailure['error'];

  constructor(rpcError: JsonRpcBaseResponseFailure['error']) {
    super(rpcError.message, { code: rpcError.code });
    this.rpcError = rpcError;
    this.name = 'PickOptionsUnavailableError';
    Object.setPrototypeOf(this, PickOptionsUnavailableError.prototype);
  }
}

export class SessionError extends DroidClientError {
  constructor(message: string, metadata?: LogMetadata) {
    super(message, metadata);
    this.name = 'SessionError';
    Object.setPrototypeOf(this, SessionError.prototype);
  }
}

export class SessionNotFoundError extends SessionError {
  constructor(sessionId: string, metadata?: LogMetadata) {
    super(`Session not found: ${sessionId}`, metadata);
    this.name = 'SessionNotFoundError';
    Object.setPrototypeOf(this, SessionNotFoundError.prototype);
  }
}

export class SessionReplacedError extends SessionError {
  readonly sessionId: string;

  readonly replacementSessionId: string;

  constructor(
    sessionId: string,
    replacementSessionId: string,
    metadata?: LogMetadata
  ) {
    super(
      `Session handle ${sessionId} was replaced by ${replacementSessionId}. Use the returned session handle, or resume ${sessionId} explicitly.`,
      { ...metadata, sessionId, replacementSessionId }
    );
    this.sessionId = sessionId;
    this.replacementSessionId = replacementSessionId;
    this.name = 'SessionReplacedError';
    Object.setPrototypeOf(this, SessionReplacedError.prototype);
  }
}

export class SessionReplacementError extends SessionError {
  readonly sessionId: string;

  readonly replacementSessionId: string;

  readonly rollbackFailed: boolean;

  readonly rollbackError?: unknown;

  constructor(
    sessionId: string,
    replacementSessionId: string,
    options: {
      cause: unknown;
      rollbackError?: unknown;
    }
  ) {
    const rollbackFailed = Object.hasOwn(options, 'rollbackError');
    super(
      rollbackFailed
        ? `Created replacement session ${replacementSessionId}, but could not attach it or restore session ${sessionId}.`
        : `Created replacement session ${replacementSessionId}, but could not attach it. The original session handle is still usable.`,
      {
        cause: options.cause,
        sessionId,
        replacementSessionId,
        rollbackFailed,
      }
    );
    this.sessionId = sessionId;
    this.replacementSessionId = replacementSessionId;
    this.rollbackFailed = rollbackFailed;
    this.rollbackError = options.rollbackError;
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
export class ConcurrentStreamError extends SessionError {
  readonly sessionId: string;

  constructor(sessionId: string, metadata?: LogMetadata) {
    super(
      `Session ${sessionId} is already streaming. A session runs one turn at a time: await the active stream or call interrupt() before starting another.`,
      { ...metadata, sessionId }
    );
    this.sessionId = sessionId;
    this.name = 'ConcurrentStreamError';
    Object.setPrototypeOf(this, ConcurrentStreamError.prototype);
  }
}

/**
 * Thrown when a session is created/loaded with an invalid `cwd` (missing,
 * not a directory, or unreadable). Mapped to JSON-RPC INVALID_PARAMS so
 * callers can surface a 4xx-equivalent error to end users.
 */
export class InvalidSessionCwdError extends SessionError {
  readonly cwd: string;

  constructor(cwd: string, message: string, metadata?: LogMetadata) {
    super(message, { ...metadata, cwd });
    this.cwd = cwd;
    this.name = 'InvalidSessionCwdError';
    Object.setPrototypeOf(this, InvalidSessionCwdError.prototype);
  }
}

export class ProcessExitError extends DroidClientError {
  /** The exit code of the process, if it exited normally. */
  readonly exitCode?: number;

  /** The signal that terminated the process, if it was killed. */
  readonly signal?: string;

  constructor(
    message: string,
    metadata?: LogMetadata & { exitCode?: number; signal?: string }
  ) {
    super(message, metadata);
    this.exitCode = metadata?.exitCode;
    this.signal = metadata?.signal;
    this.name = 'ProcessExitError';
    Object.setPrototypeOf(this, ProcessExitError.prototype);
  }

  /** SIGTERM is a requested stop, such as the owner shutting down with its children. */
  get isRequestedStop(): boolean {
    return this.signal === 'SIGTERM';
  }
}
