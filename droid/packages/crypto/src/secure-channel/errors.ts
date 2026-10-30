import { SecureChannelFailureCode } from './enums';

/** Error raised when secure-channel validation or lifecycle requirements fail. */
export class SecureChannelError extends Error {
  constructor(
    message: string,
    public readonly code = SecureChannelFailureCode.InternalFailure,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.name = 'SecureChannelError';
  }
}
