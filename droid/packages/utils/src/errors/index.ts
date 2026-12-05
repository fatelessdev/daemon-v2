import { toError as toErrorImpl } from '@factory/daemon-sdk';
import { MetaError } from '@factory/logging/errors';

export {
  findErrorCause,
  getErrorCode,
  getErrorKind,
  isDiskFullErrno,
  isErrnoException,
  isHostResourceErrno,
  isMissingPathError,
} from './errorCode';

export function toError(error: unknown): Error {
  return toErrorImpl(error);
}

/**
 * Exhaustive check helper for discriminated unions / switch statements.
 *
 * By typing the parameter as `never`, TypeScript produces an error when a new
 * union variant reaches this call. The runtime throw remains a safety net for
 * untyped callers and unexpected values.
 */
export function assertNever(value: never, message?: string): never {
  throw new MetaError(message ?? 'Unexpected value', { value });
}
