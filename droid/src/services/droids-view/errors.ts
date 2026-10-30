import { MetaError } from '@factory/logging/errors';

/**
 * A droid can't start as asked and retrying the same start can't help, such
 * as a folder that doesn't exist on its machine. The message is shown to the
 * user as is.
 */
export class DroidStartRefusedError extends MetaError {
  constructor(message: string) {
    super(message);
    this.name = 'DroidStartRefusedError';
    Object.setPrototypeOf(this, DroidStartRefusedError.prototype);
  }
}
