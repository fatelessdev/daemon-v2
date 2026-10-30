import * as Data from 'effect/Data';

/** Best-effort startup work that failed; the layer logs it and continues. */
export class StartupTaskError extends Data.TaggedError('StartupTaskError')<{
  readonly task: 'preserved-binary-cleanup' | 'feature-flag-fetch';
  readonly cause: unknown;
}> {}
