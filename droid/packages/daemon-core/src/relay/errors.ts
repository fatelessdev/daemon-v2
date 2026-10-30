import { MetaError } from '@factory/logging/errors';

import type { RelayAuthErrorCode } from '@factory/droid-sdk-core/protocol/daemon';

/**
 * Raised when a subprotocol-bearing connect attempt is closed before the
 * WebSocket reaches OPEN with close code 1002 (protocol error). Bun emits
 * this when the relay does not echo a matching `Sec-WebSocket-Protocol`,
 * i.e. it did not negotiate the `factory-relay.N` subprotocol. Triggers a
 * no-subprotocol retry so a rolled-back relay can still be reached.
 */
export class PreOpenConnectionError extends Error {
  override readonly cause: Error;

  readonly code: number;

  readonly reason: string;

  constructor(cause: Error, code: number, reason: string) {
    super(cause.message);
    this.name = 'PreOpenConnectionError';
    this.cause = cause;
    this.code = code;
    this.reason = reason;
  }
}

/**
 * Raised when the relay closes the socket before admitting the daemon. The
 * close code is the only carrier of the relay's verdict on close-only paths
 * (a backend brownout closes with `ServiceUnavailable` and no auth_error
 * frame), so startup keeps it to decide whether another attempt can succeed.
 */
export class RelayConnectionClosedError extends MetaError {
  constructor(
    message: string,
    readonly closeCode: number,
    metadata: { stage: string; reason?: string }
  ) {
    super(message, { code: closeCode, ...metadata });
    this.name = 'RelayConnectionClosedError';
    Object.setPrototypeOf(this, RelayConnectionClosedError.prototype);
  }
}

/**
 * Raised when the credential resolver has no credential to offer (signed
 * out). Unlike a resolver that throws while refreshing, no later attempt can
 * change that answer.
 */
export class RelayCredentialUnavailableError extends MetaError {
  constructor() {
    super('No credential is available for relay authentication');
    this.name = 'RelayCredentialUnavailableError';
    Object.setPrototypeOf(this, RelayCredentialUnavailableError.prototype);
  }
}

export class RelayAdmissionError extends MetaError {
  constructor(
    /** Absent when the relay predates `auth_error` codes. */
    readonly code: RelayAuthErrorCode | undefined,
    message: string,
    readonly retryable?: boolean,
    readonly retryAfterMs?: number
  ) {
    super(message);
    this.name = 'RelayAdmissionError';
    Object.setPrototypeOf(this, RelayAdmissionError.prototype);
  }
}
