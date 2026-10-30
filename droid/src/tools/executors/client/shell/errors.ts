import type { FailedGitExec } from '@/tools/executors/client/shell/types';

/**
 * Error thrown by the Node-side git executor when a secret scan cannot
 * reliably be performed (e.g. the staged/push diff exceeds the configured
 * `SECRET_SCANNER_MAX_BUFFER`). Callers MUST convert this into a
 * user-visible block — silently returning "no findings" is a fail-open
 * regression of Droid-Shield.
 *
 * A streaming `spawn` + chunked scanner could remove the current diff-size
 * limit while preserving this fail-closed contract.
 */
export class ScanUnavailableError extends Error {
  readonly reason: 'maxBuffer' | 'gitFailure' | 'gitTimeout';

  readonly exec?: FailedGitExec;

  constructor(
    message: string,
    reason: 'maxBuffer' | 'gitFailure' | 'gitTimeout',
    exec?: FailedGitExec
  ) {
    super(message);
    this.name = 'ScanUnavailableError';
    this.reason = reason;
    this.exec = exec;
  }
}
