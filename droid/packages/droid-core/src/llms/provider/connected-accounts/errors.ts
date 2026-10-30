import { AuthenticationError } from '@factory/logging/errors';

import type { LeasedCredentialFailureReason } from './enums';
import type { CustomModelCredentialSource } from '@factory/droid-sdk-core/protocol/settings';

/**
 * Raised when no usable leased access token can be produced for a connected
 * account. `reason` is the discriminator hosts map to recovery guidance and
 * `credentialSource` names the account; `message` is static and
 * telemetry-safe.
 */
export class LeasedCredentialError extends AuthenticationError {
  readonly reason: LeasedCredentialFailureReason;

  readonly credentialSource: CustomModelCredentialSource;

  constructor(
    credentialSource: CustomModelCredentialSource,
    reason: LeasedCredentialFailureReason,
    message: string,
    options: { cause?: unknown; statusCode?: number } = {}
  ) {
    // Connected provider types share their credential source's value.
    super(message, { reason, providerType: credentialSource, ...options });
    Object.setPrototypeOf(this, LeasedCredentialError.prototype);
    this.name = 'LeasedCredentialError';
    this.reason = reason;
    this.credentialSource = credentialSource;
  }
}
