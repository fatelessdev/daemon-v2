import {
  SecureChannelError,
  SecureChannelFailureCode,
} from '@factory/crypto/secure-channel';

import { MetaError } from '../errors';
import { SecureSessionFailure } from './enums';
/** A terminal secure-session failure that adapters can classify without strings. */
export class SecureSessionError extends MetaError {
  readonly code: SecureChannelFailureCode;

  constructor(
    public readonly failure: SecureSessionFailure,
    message: string,
    cause?: unknown,
    code?: SecureChannelFailureCode
  ) {
    super(message, { cause });
    this.name = 'SecureSessionError';
    if (code !== undefined) {
      this.code = code;
    } else if (
      cause instanceof SecureChannelError &&
      cause.code !== SecureChannelFailureCode.InternalFailure
    ) {
      this.code = cause.code;
    } else {
      switch (failure) {
        case SecureSessionFailure.Timeout:
          this.code = SecureChannelFailureCode.HandshakeTimeout;
          break;
        case SecureSessionFailure.IdentityRejected:
          this.code = SecureChannelFailureCode.IdentityRejected;
          break;
        case SecureSessionFailure.Transport:
          this.code = SecureChannelFailureCode.TransportFailed;
          break;
        default:
          this.code = SecureChannelFailureCode.InternalFailure;
      }
    }
  }
}

/** The peer closed the channel before answering the pinned ClientHello. */
export class SecureHandshakeRejectedError extends SecureSessionError {
  constructor(cause: unknown) {
    super(
      SecureSessionFailure.IdentityRejected,
      'Daemon rejected the secure-channel handshake',
      cause
    );
    this.name = 'SecureHandshakeRejectedError';
  }
}
