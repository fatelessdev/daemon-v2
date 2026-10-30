import { MetaError } from '@factory/common/errors';
import { DaemonConfigSyncFailureReason as ConfigSyncFailureReason } from '@factory/droid-sdk-core/protocol/daemon';

import type { ConfigConflict } from '@factory/common/api/config-sync';

/** A safe domain failure that wrappers preserve and public boundaries can classify. */
export class ConfigSyncError extends MetaError {
  constructor(
    message: string,
    readonly reason: ConfigSyncFailureReason
  ) {
    super(message, { reason });
    Object.setPrototypeOf(this, ConfigSyncError.prototype);
    this.name = 'ConfigSyncError';
  }
}

/** Relative validation paths are for local recovery, not error metadata or serialization. */
export class ConfigSyncValidationError extends ConfigSyncError {
  readonly #filePath: string | undefined;

  constructor(filePath?: string) {
    super(
      'Configuration item is not valid for synchronization',
      ConfigSyncFailureReason.InvalidPayload
    );
    Object.setPrototypeOf(this, ConfigSyncValidationError.prototype);
    this.name = 'ConfigSyncValidationError';
    this.#filePath = filePath;
  }

  get filePath(): string | undefined {
    return this.#filePath;
  }
}

/** Safe status/conflict details for reconciliation, without raw HTTP bodies. */
export class ConfigSyncApiError extends MetaError {
  constructor(
    readonly status?: number,
    readonly conflict?: ConfigConflict,
    errorName?: string
  ) {
    super('Configuration sync request failed.', {
      statusCode: status,
      errorName,
    });
    Object.setPrototypeOf(this, ConfigSyncApiError.prototype);
    this.name = 'ConfigSyncApiError';
  }
}
