import { MetaError } from '@factory/logging/errors';

/**
 * A sign-out or another sign-in changed the store between a new login's
 * failed save and its retry, so the retry did not write.
 */
export class NewLoginSupersededError extends MetaError {
  constructor() {
    super(
      'A newer sign-in or sign-out replaced this login before it could be saved'
    );
    Object.setPrototypeOf(this, NewLoginSupersededError.prototype);
    this.name = 'NewLoginSupersededError';
  }
}
