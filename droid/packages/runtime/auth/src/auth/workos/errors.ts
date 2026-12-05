/**
 * WorkOS-specific authentication errors.
 */

import { MetaError } from '@factory/logging/errors';

/**
 * Error thrown when token refresh fails.
 * `permanent` distinguishes unrecoverable failures (invalid/revoked token)
 * from transient ones (network errors, server outages).
 */
export class TokenRefreshError extends MetaError {
  readonly permanent: boolean;

  constructor(
    message: string,
    permanent: boolean,
    details?: Record<string, unknown>
  ) {
    super(message, details);
    Object.setPrototypeOf(this, TokenRefreshError.prototype);
    this.name = 'TokenRefreshError';
    this.permanent = permanent;
  }
}

/**
 * Exchanging a sign-in code for tokens failed. `codeSettled`: WorkOS
 * answered for good (it spent or refused the code), so the code must not be
 * sent again; otherwise (no answer, a timeout, a 5xx or 429) it may be.
 */
export class PKCECodeExchangeError extends MetaError {
  readonly codeSettled: boolean;

  constructor(codeSettled: boolean, details?: Record<string, unknown>) {
    super('WorkOS authentication request failed', details);
    Object.setPrototypeOf(this, PKCECodeExchangeError.prototype);
    this.name = 'PKCECodeExchangeError';
    this.codeSettled = codeSettled;
  }
}

/** The exchanged tokens belong to another user than the caller expected. */
export class PKCEAccountMismatchError extends MetaError {
  constructor() {
    super('PKCE sign-in returned a different account than expected');
    // MetaError resets the prototype to its own.
    Object.setPrototypeOf(this, PKCEAccountMismatchError.prototype);
    this.name = 'PKCEAccountMismatchError';
  }
}
