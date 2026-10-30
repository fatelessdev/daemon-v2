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
