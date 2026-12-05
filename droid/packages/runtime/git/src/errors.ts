import { MetaError, type ErrorMetadata } from '@factory/common/errors';

/**
 * Error thrown during worktree setup. The message is user-facing; the
 * underlying git failure travels in the metadata and cause, which reach
 * telemetry only because this extends `MetaError` — `logException` merges
 * metadata and walks the cause chain for `MetaError` alone, so a plain
 * `Error` subclass would report the user-facing message and nothing else.
 */
export class WorktreeSetupError extends MetaError {
  constructor(message: string, metadata?: ErrorMetadata) {
    super(message, metadata);
    this.name = 'WorktreeSetupError';
    // MetaError's constructor pins the prototype to its own, which would
    // otherwise make `instanceof WorktreeSetupError` false.
    Object.setPrototypeOf(this, WorktreeSetupError.prototype);
  }
}

/**
 * Entry into a checkout was refused because a removal holds it. Callers
 * tell it by its class, which is what a JSON-RPC answer maps to CONFLICT and
 * what keeps its message the one the user reads, so a catch that wraps
 * other failures passes this one on as it is.
 */
export class CheckoutRemovalInProgressError extends MetaError {
  constructor(checkoutPath: string) {
    super('The checkout is being removed', { path: checkoutPath });
    this.name = 'CheckoutRemovalInProgressError';
    Object.setPrototypeOf(this, CheckoutRemovalInProgressError.prototype);
  }
}
