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
 * Errno codes meaning a write found no room: the filesystem is full or the
 * writer's quota is exhausted. Freeing space clears them and a restart would
 * hit them again, so the daemon's crash policy keeps serving through them.
 */
const DISK_FULL_ERRNO_CODES: ReadonlySet<string> = new Set([
  'ENOSPC',
  'EDQUOT',
]);

/**
 * Errno codes meaning the host cannot spare what the work needs: disk or
 * quota full, read-only filesystem, out of memory, or a process/resource limit.
 */
const HOST_RESOURCE_ERRNO_CODES: ReadonlySet<string> = new Set([
  ...DISK_FULL_ERRNO_CODES,
  'EROFS',
  'ENOMEM',
  'EAGAIN',
]);

/** Whether `error` is a Node.js system error caused by a full disk or quota. */
export function isDiskFullErrno(
  error: unknown
): error is NodeJS.ErrnoException & { code: string } {
  return isErrnoException(error) && DISK_FULL_ERRNO_CODES.has(error.code);
}

/** Find the first matching value in an error's cause chain, stopping at cycles. */
export function findErrorCause(
  error: unknown,
  predicate: (cause: unknown) => boolean
): unknown {
  const seen = new Set<unknown>();
  let cause = error;
  while (!seen.has(cause)) {
    if (predicate(cause)) return cause;
    if (cause === null || typeof cause !== 'object' || !('cause' in cause)) {
      return undefined;
    }
    seen.add(cause);
    cause = cause.cause;
  }
  return undefined;
}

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

/**
 * Errno codes Windows reports while another process (a lockless reader,
 * antivirus, or the Search Indexer) holds the file, or a file inside the
 * directory, open without delete sharing. The codes also describe other
 * failures, so callers decide whether to retry.
 */
const SHARING_VIOLATION_ERRNO_CODES: ReadonlySet<string> = new Set([
  'EACCES',
  'EPERM',
  'EBUSY',
]);

/** Whether `error` carries a sharing-violation errno, whatever the host. */
export function isSharingViolationErrno(error: unknown): boolean {
  return SHARING_VIOLATION_ERRNO_CODES.has(getErrorCode(error) ?? '');
}

/** Whether `error` is a Windows sharing violation on this host. */
export function isWindowsSharingViolation(error: unknown): boolean {
  return process.platform === 'win32' && isSharingViolationErrno(error);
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
