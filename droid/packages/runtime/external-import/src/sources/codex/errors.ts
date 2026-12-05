import { MetaError } from '@factory/common/errors';

import type { ZstdContainerVerdict } from './enums';
import type { ExternalImportReasonCode } from '@factory/droid-sdk-core/protocol/daemon';

/**
 * A Codex file that cannot be read whole: a damaged compressed file, or one
 * over a size limit. The message is fixed and carries no path.
 */
export class CodexReadFailure extends MetaError {
  readonly reason: ExternalImportReasonCode;

  /** For a compressed file: what was wrong with it. */
  readonly verdict: ZstdContainerVerdict | undefined;

  constructor(
    reason: ExternalImportReasonCode,
    options?: { cause?: unknown; verdict?: ZstdContainerVerdict }
  ) {
    super('Codex file could not be read', { reason, cause: options?.cause });
    this.name = 'CodexReadFailure';
    this.reason = reason;
    this.verdict = options?.verdict;
    // MetaError's constructor pins the prototype to its own.
    Object.setPrototypeOf(this, CodexReadFailure.prototype);
  }
}
