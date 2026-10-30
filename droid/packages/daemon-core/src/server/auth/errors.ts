import { DaemonAuthenticateFailureReason } from '@factory/droid-sdk-core/protocol/shared';
import { MetaError } from '@factory/logging/errors';

import { DAEMON_IDENTITY_MISMATCH_MESSAGES } from './constants';

import type { DaemonIdentityMismatchReason } from './types';

/**
 * The client presented a valid credential, but for a different user or
 * organization than the one this daemon belongs to.
 */
export class DaemonIdentityMismatchError extends MetaError {
  constructor(readonly reason: DaemonIdentityMismatchReason) {
    super(DAEMON_IDENTITY_MISMATCH_MESSAGES[reason]);
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(this, DaemonIdentityMismatchError.prototype);
    this.name = 'DaemonIdentityMismatchError';
  }
}

/**
 * The daemon could not get an authoritative answer from its authentication service
 * while authorizing a client. Not a credential problem; the client should
 * retry.
 */
export class DaemonAuthVerificationUnavailableError extends MetaError {
  readonly reason = DaemonAuthenticateFailureReason.VerificationUnavailable;

  constructor(cause?: unknown) {
    super(
      'Authentication service is temporarily unavailable. Please try again.',
      cause === undefined ? undefined : { cause }
    );
    // MetaError's constructor pins the prototype to MetaError.prototype,
    // which would break instanceof checks for this subclass.
    Object.setPrototypeOf(
      this,
      DaemonAuthVerificationUnavailableError.prototype
    );
    this.name = 'DaemonAuthVerificationUnavailableError';
  }
}
