import { MetaError } from '@factory/common/errors';

import type { ArchiveFailureReason } from './enums';

/** A user-facing refusal whose message never carries the URL. */
export class ArchiveInstallError extends MetaError {
  constructor(
    readonly reason: ArchiveFailureReason,
    message: string,
    cause?: unknown
  ) {
    super(message, { reason, cause });
    Object.setPrototypeOf(this, ArchiveInstallError.prototype);
    this.name = 'ArchiveInstallError';
  }
}
