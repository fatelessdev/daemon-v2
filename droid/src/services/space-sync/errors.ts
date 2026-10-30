import { MetaError } from '@factory/logging/errors';

import type { SharedDocWriteErrorDetails } from '@/services/space-sync/types';

/**
 * A shared document change that was not published. `details` holds the
 * document path and versions for the caller, and stays out of logged error
 * metadata because paths are user content.
 */
export class SharedDocWriteError extends MetaError {
  constructor(
    message: string,
    readonly details: SharedDocWriteErrorDetails
  ) {
    super(message, { reason: details.reason });
    this.name = 'SharedDocWriteError';
    Object.setPrototypeOf(this, SharedDocWriteError.prototype);
  }
}
