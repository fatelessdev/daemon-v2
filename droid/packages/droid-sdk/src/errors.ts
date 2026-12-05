import {
  DroidClientError,
  ProtocolError,
} from '@factory/droid-sdk-core/errors';

import type { LogMetadata } from './metadata/types';
import type { JsonRpcBaseResponseFailure } from '@factory/droid-sdk-core/protocol/shared';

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

/**
 * The droid's own transport failed: its spawn failed, its process is gone, or
 * its transport is closed, not connected, or cannot write to the droid's stdin.
 */
export class DroidConnectionEndedError extends ConnectionError {
  constructor(
    message: string,
    metadata?: LogMetadata & { cwd?: string; execPath?: string }
  ) {
    super(message, metadata);
    this.name = 'DroidConnectionEndedError';
    Object.setPrototypeOf(this, DroidConnectionEndedError.prototype);
  }
}

/**
 * The droid refused to serve: it answered the protocol probe with its own
 * error, as a droid refused at startup answers the first request it reads.
 * Its JSON-RPC code, message and data are the droid's answer, not a fault of
 * whoever relays them.
 */
export class DroidRefusalError extends ProtocolError {
  constructor(metadata: {
    requestId: string;
    code: number;
    message: string;
    data?: unknown;
  }) {
    super('Droid refused to serve', metadata);
    this.name = 'DroidRefusalError';
    Object.setPrototypeOf(this, DroidRefusalError.prototype);
  }
}

/** The request's owner deliberately cancelled it; the connection can stay live. */
export class RequestCancelledError extends DroidClientError {
  constructor(message: string, metadata?: LogMetadata) {
    super(message, metadata);
    this.name = 'RequestCancelledError';
    Object.setPrototypeOf(this, RequestCancelledError.prototype);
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
