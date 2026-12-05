import { MetaError } from '@factory/logging/errors';

/** A successful whoami response whose body could not be read as an identity. */
export class WhoamiBodyError extends MetaError {
  constructor(message: string, options: { cause: unknown }) {
    super(message, options);
    Object.setPrototypeOf(this, WhoamiBodyError.prototype);
    this.name = 'WhoamiBodyError';
  }
}
