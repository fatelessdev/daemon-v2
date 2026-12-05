import { MetaError } from '@factory/common/errors';

import type { ExternalImportReasonCode } from '@factory/droid-sdk-core/protocol/daemon';

/**
 * A run must stop writing: its lease was lost (`interrupted`), the signed-in
 * user or organisation changed, or a state file cannot be written. The
 * message is fixed; `reason` becomes the job's state or failure reason.
 */
export class ImportRunStopped extends MetaError {
  readonly reason: ExternalImportReasonCode;

  constructor(reason: ExternalImportReasonCode) {
    super('External import run stopped', { reason });
    this.name = 'ImportRunStopped';
    this.reason = reason;
    Object.setPrototypeOf(this, ImportRunStopped.prototype);
  }
}
