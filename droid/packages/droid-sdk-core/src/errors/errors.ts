import type { PeerProtocolTooOldErrorData } from '../protocol/shared/types';

/**
 * Base error for the SDK. Splits `cause` into the native `Error` cause
 * and exposes remaining keys as `metadata`.
 */
export class DroidClientError extends Error {
  readonly metadata?: Record<string, unknown>;

  constructor(message: string, options?: Record<string, unknown>) {
    const { cause, ...metadata } = options ?? {};
    super(message, { cause });
    this.metadata = Object.keys(metadata).length > 0 ? metadata : undefined;
    this.name = 'DroidClientError';
    Object.setPrototypeOf(this, DroidClientError.prototype);
  }
}

export class TimeoutError extends DroidClientError {
  constructor(message: string, metadata?: Record<string, unknown>) {
    super(message, metadata);
    this.name = 'TimeoutError';
    Object.setPrototypeOf(this, TimeoutError.prototype);
  }
}

export class ProtocolError extends DroidClientError {
  constructor(message: string, metadata?: Record<string, unknown>) {
    super(message, metadata);
    this.name = 'ProtocolError';
    Object.setPrototypeOf(this, ProtocolError.prototype);
  }
}

/**
 * A caller's request was refused because the peer that would serve it reports
 * a protocol below the caller's minimum, or none. Not a `ProtocolError`:
 * handlers that rebuild one keep only its code and message, and this
 * refusal's `data` must reach the caller.
 */
export class PeerProtocolTooOldError extends DroidClientError {
  constructor(
    readonly peerProtocolVersion: string | undefined,
    /** As the caller named it. Never part of the message, which is logged. */
    readonly minimumProtocolVersion: string,
    /** The executable the peer was spawned from. Never part of the message, which is logged. */
    readonly droidPath?: string
  ) {
    super(
      peerProtocolVersion === undefined
        ? 'Worker reports no protocol; its caller requires one'
        : `Worker protocol ${peerProtocolVersion} is below the protocol its caller requires`
    );
    this.name = 'PeerProtocolTooOldError';
    Object.setPrototypeOf(this, PeerProtocolTooOldError.prototype);
  }

  /** `error.data` of the response that refuses the caller. */
  get data(): PeerProtocolTooOldErrorData {
    return {
      minimumFactoryProtocolVersion: this.minimumProtocolVersion,
      ...(this.peerProtocolVersion !== undefined && {
        peerFactoryProtocolVersion: this.peerProtocolVersion,
      }),
      ...(this.droidPath !== undefined && { droidPath: this.droidPath }),
    };
  }
}
