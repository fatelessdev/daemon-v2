import { SecureChannelFailureCode } from './enums';

import type {
  SecureChannelCleanupErrorDetails,
  SecureChannelErrorOptions,
  SecureChannelNativeErrorDetails,
} from './types';

/** Error raised when secure-channel validation or lifecycle requirements fail. */
export class SecureChannelError extends Error {
  public readonly nativeError?: SecureChannelNativeErrorDetails;

  public readonly cleanupError?: SecureChannelCleanupErrorDetails;

  constructor(
    message: string,
    public readonly code = SecureChannelFailureCode.InternalFailure,
    options?: SecureChannelErrorOptions
  ) {
    super(message, options);
    this.name = 'SecureChannelError';
    this.nativeError = options?.nativeError;
    this.cleanupError = options?.cleanupError;
  }
}
