/**
 * Type guard for Node.js system errors across VM realms. Narrows `code` to a
 * required string because that is what the guard checks; callers do not need
 * to re-test it.
 */
export function isErrnoException(
  error: unknown
): error is NodeJS.ErrnoException & { code: string } {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    typeof error.code === 'string'
  );
}

/**
 * Errno codes meaning the host cannot spare what the work needs: disk full or
 * read-only filesystem, out of memory, or a process/resource limit.
 */
const HOST_RESOURCE_ERRNO_CODES: ReadonlySet<string> = new Set([
  'ENOSPC',
  'EROFS',
  'ENOMEM',
  'EAGAIN',
]);

/** Whether `error` is a Node.js system error caused by host resource exhaustion. */
export function isHostResourceErrno(
  error: unknown
): error is NodeJS.ErrnoException & { code: string } {
  return isErrnoException(error) && HOST_RESOURCE_ERRNO_CODES.has(error.code);
}

/**
 * Errno codes a best-effort directory open or fsync treats as expected
 * no-ops, under the transcript writer's existing policy. Other errors are
 * reported.
 */
const UNSUPPORTED_DIRECTORY_FSYNC_ERRNO_CODES: ReadonlySet<string> = new Set([
  'EINVAL',
  'EPERM',
  'EISDIR',
]);

/** Whether a directory open or fsync failed with an errno the best-effort sync treats as expected. */
export function isUnsupportedDirectoryFsyncErrno(
  error: unknown
): error is NodeJS.ErrnoException & { code: string } {
  return (
    isErrnoException(error) &&
    UNSUPPORTED_DIRECTORY_FSYNC_ERRNO_CODES.has(error.code)
  );
}

/** Extracts a Node.js system error code without loading the full error graph. */
export function getErrorCode(error: unknown): string | undefined {
  return isErrnoException(error) ? error.code : undefined;
}

/** Whether a filesystem error means the path, or one of its parents, does not exist. */
export function isMissingPathError(error: unknown): boolean {
  const code = getErrorCode(error);
  return code === 'ENOENT' || code === 'ENOTDIR';
}

/**
 * Bounded, path-free classification of a caught value for telemetry: the
 * errno code when present (`ENOENT`, `EACCES`), else the error class name
 * (`ZodError`, `SyntaxError`), else the primitive type. Never the message,
 * which for fs and parse errors carries the offending path.
 */
export function getErrorKind(error: unknown): string {
  return (
    getErrorCode(error) ?? (error instanceof Error ? error.name : typeof error)
  );
}
