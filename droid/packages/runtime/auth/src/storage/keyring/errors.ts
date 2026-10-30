import { MetaError } from '@factory/logging/errors';

import { KeyringFailureReason } from '../common/enums';

import type { KeyringErrorOptions } from '../common/types';

/** Indicates the selected OS keyring backend could not perform an operation. */
export class KeyringAccessError extends MetaError {
  readonly reason: KeyringFailureReason;

  constructor(message: string, options?: KeyringErrorOptions) {
    super(message, options);
    Object.setPrototypeOf(this, KeyringAccessError.prototype);
    this.name = 'KeyringAccessError';
    this.reason = options?.reason ?? KeyringFailureReason.Unknown;
  }
}
