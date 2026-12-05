import { MetaError } from '@factory/logging/errors';

/** A command line `droid import` cannot act on; the command exits with 2. */
export class ImportUsageError extends MetaError {
  /** The option the problem is with, such as `--since`. */
  readonly option: string | undefined;

  /** What was typed; printed to the terminal, never logged. */
  readonly value: string | undefined;

  /** Why a named session cannot be imported. */
  readonly sessionReason: string | undefined;

  constructor(
    problem: string,
    details: {
      option?: string;
      value?: string;
      reason?: string;
      cause?: unknown;
    } = {}
  ) {
    super(problem, { reason: 'usage', cause: details.cause });
    this.name = 'ImportUsageError';
    this.option = details.option;
    this.value = details.value;
    this.sessionReason = details.reason;
    Object.setPrototypeOf(this, ImportUsageError.prototype);
  }
}
