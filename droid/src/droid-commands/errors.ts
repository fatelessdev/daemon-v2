import type { DroidCommandFailureCode } from '@/droid-commands/enums';
import type { DroidCommandFailure } from '@/droid-commands/types';

/**
 * A failed run, thrown from anywhere in a command's run. The runner reports
 * it as the command's failure unless the call was cancelled meanwhile; every
 * surface serializes it with toJSON.
 */
export class DroidCommandError extends Error {
  readonly code: DroidCommandFailureCode;

  readonly status: number | undefined;

  readonly details: unknown;

  readonly answers: Record<string, string[]> | undefined;

  constructor(
    code: DroidCommandFailureCode,
    message: string,
    {
      status,
      details,
      answers,
    }: Pick<DroidCommandFailure, 'status' | 'details' | 'answers'> = {}
  ) {
    super(message);
    this.name = 'DroidCommandError';
    this.code = code;
    this.status = status;
    this.details = details;
    this.answers = answers;
  }

  toJSON(): DroidCommandFailure {
    return {
      code: this.code,
      error: this.message,
      ...(this.status !== undefined && { status: this.status }),
      ...(this.details !== undefined && { details: this.details }),
      ...(this.answers !== undefined && { answers: this.answers }),
    };
  }
}
