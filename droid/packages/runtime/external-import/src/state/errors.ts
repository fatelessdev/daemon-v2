import { MetaError } from '@factory/common/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { ERRNO_CODE_PATTERN } from './constants';

import type { StateFailureCode, StateUnwritableCause } from './enums';
import type { StateFailureFields, StateFailureLogFields } from './types';

/**
 * A state file of the importer could not be read or written as it must be.
 * The message is fixed and the original error is kept as `cause`. What may
 * be logged is only `logFields()`: the reason and an errno code or a fixed
 * code, never a path or parse text. The job maps it to `state_unwritable`.
 */
export class StateUnwritable extends MetaError {
  readonly reason: StateUnwritableCause;

  /**
   * Not `code`, so that a check for a filesystem code such as `ENOENT` never
   * takes this error for the filesystem's own.
   */
  readonly fsCode: string | undefined;

  constructor(
    reason: StateUnwritableCause,
    options: { cause?: unknown; code?: StateFailureCode } = {}
  ) {
    // Only an errno code is kept from the cause; any other code is dropped.
    const errno = getErrorCode(options.cause);
    const code =
      errno !== undefined && ERRNO_CODE_PATTERN.test(errno)
        ? errno
        : options.code;
    super('External import state is unusable', {
      reason,
      ...(code === undefined ? {} : { code }),
      cause: options.cause,
    });
    this.name = 'StateUnwritable';
    this.reason = reason;
    this.fsCode = code;
    Object.setPrototypeOf(this, StateUnwritable.prototype);
  }

  /**
   * What a log line about an error that may be this one adds: the state
   * failure's reason and code, and nothing for any other error.
   */
  static fieldsOf(error: unknown): StateFailureFields {
    if (!(error instanceof StateUnwritable)) return {};
    return error.fsCode === undefined
      ? { stateReason: error.reason }
      : { stateReason: error.reason, code: error.fsCode };
  }

  /** What the caller that handles the failure logs about it, once. */
  logFields(): StateFailureLogFields {
    return this.fsCode === undefined
      ? { reason: this.reason }
      : { reason: this.reason, code: this.fsCode };
  }
}
