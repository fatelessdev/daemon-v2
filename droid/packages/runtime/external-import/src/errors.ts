import { MetaError } from '@factory/common/errors';

import { TEST_ROOTS_ENV_VAR } from './sources/constants';

import type { SourceReadRefusalReason } from './sources/types';
import type {
  ExternalImportRequestErrorCode,
  ExternalImportRunner,
} from '@factory/droid-sdk-core/protocol/daemon';

/**
 * A request the library refused before doing any work. The daemon handler
 * maps `reason` (and, for `another_import_running`, `importId` and `runner`)
 * to the JSON-RPC error data; the terminal command maps it to an exit code.
 * `another_import_running` names the run only when it is the caller's own
 * user and organisation's; another scope's run leaves both unset.
 */
export class ExternalImportRequestFailure extends MetaError {
  readonly reason: ExternalImportRequestErrorCode;

  readonly importId: string | undefined;

  readonly runner: ExternalImportRunner | undefined;

  constructor({
    reason,
    importId,
    runner,
  }: {
    reason: ExternalImportRequestErrorCode;
    importId?: string;
    runner?: ExternalImportRunner;
  }) {
    super('External import request refused', { reason });
    this.name = 'ExternalImportRequestFailure';
    this.reason = reason;
    this.importId = importId;
    this.runner = runner;
    // MetaError's constructor pins the prototype to its own, which would
    // otherwise make `instanceof ExternalImportRequestFailure` false.
    Object.setPrototypeOf(this, ExternalImportRequestFailure.prototype);
  }
}

/**
 * A start that a shutdown of the service stopped before it began a run. It
 * leaves no job file, and no lease once the shutdown or the start let it go.
 */
export class ExternalImportStartStopped extends MetaError {
  constructor() {
    super('External import start stopped by a shutdown');
    this.name = 'ExternalImportStartStopped';
    Object.setPrototypeOf(this, ExternalImportStartStopped.prototype);
  }
}

/**
 * The test root override is set to something other than a JSON object of
 * source to a list of folders. Discovery fails with it instead of reading no
 * roots, so a test that sets the variable wrongly sees why. The message never
 * carries the value, which holds paths.
 */
export class TestRootOverrideInvalid extends MetaError {
  constructor() {
    super(
      `${TEST_ROOTS_ENV_VAR} must be a JSON object of source to a list of folders, such as {"claude-code":["/tmp/claude"]}`
    );
    this.name = 'TestRootOverrideInvalid';
    Object.setPrototypeOf(this, TestRootOverrideInvalid.prototype);
  }
}

/**
 * A read the shared read layer refused or could not do. The message is fixed
 * and the error never carries the path, so it can be logged as it is.
 */
export class SourceReadRefusal extends MetaError {
  readonly reason: SourceReadRefusalReason;

  constructor(reason: SourceReadRefusalReason, options?: { cause?: unknown }) {
    super('Source read refused', { reason, cause: options?.cause });
    this.name = 'SourceReadRefusal';
    this.reason = reason;
    Object.setPrototypeOf(this, SourceReadRefusal.prototype);
  }
}
