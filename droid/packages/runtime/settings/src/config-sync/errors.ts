import { MetaError } from '@factory/common/errors';
import {
  DaemonConfigImportBlockedReason,
  DaemonConfigSyncFailureReason as ConfigSyncFailureReason,
} from '@factory/droid-sdk-core/protocol/daemon';

import { ConfigImportBlockCause } from './enums';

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

/** Pull reports a blocked row; other operations surface the refusal as a local conflict. */
export class ConfigImportBlockedError extends ConfigSyncError {
  static readonly #guidance = {
    [ConfigImportBlockCause.OccupiedFile]: {
      reason: DaemonConfigImportBlockedReason.DestinationOccupied,
      message:
        'Not imported because a file already exists at this destination. Existing files were preserved. Review the local file. If you want this import, deliberately move or rename the conflicting file, then Pull again.',
    },
    [ConfigImportBlockCause.OtherOwner]: {
      reason: DaemonConfigImportBlockedReason.DestinationOwnedByAnotherItem,
      message:
        'Not imported because another configuration item owns this destination. Existing files were preserved. If the owning item is still present, you can move it with its files and ownership binding, then Pull again. If its files are gone, leave the import blocked. Pull will not release the binding.',
    },
    [ConfigImportBlockCause.FolderLayout]: {
      reason: DaemonConfigImportBlockedReason.DestinationOccupied,
      message:
        'Not imported because this folder uses a different configuration layout. Existing files were preserved. If the folder was moved here by mistake, move it back with its files and bindings, then Pull again. Otherwise leave the import blocked.',
    },
    [ConfigImportBlockCause.SameItemBinding]: {
      reason: DaemonConfigImportBlockedReason.DestinationOccupied,
      message:
        'Not imported because this item is already bound under a different name. If the bound file exists, align its name and binding with the cloud entrypoint, then move the aligned file aside as a backup without changing its binding. Pull again to install. If the bound file is missing, leave the import blocked.',
    },
    [ConfigImportBlockCause.MarkerRejected]: {
      reason: DaemonConfigImportBlockedReason.DestinationOccupied,
      message:
        'Not imported because this folder cannot accept another configuration binding. Existing files and bindings were preserved. Leave the import blocked unless you can free space by moving an existing item with its binding.',
    },
  } satisfies Record<
    ConfigImportBlockCause,
    { reason: DaemonConfigImportBlockedReason; message: string }
  >;

  readonly #destinationPath: string;

  readonly blockedReason: DaemonConfigImportBlockedReason;

  constructor(cause: ConfigImportBlockCause, destinationPath: string) {
    const { reason, message } = ConfigImportBlockedError.#guidance[cause];
    super(message, ConfigSyncFailureReason.LocalChanged);
    Object.setPrototypeOf(this, ConfigImportBlockedError.prototype);
    this.name = 'ConfigImportBlockedError';
    this.blockedReason = reason;
    this.#destinationPath = destinationPath;
  }

  get destinationPath(): string {
    return this.#destinationPath;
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
