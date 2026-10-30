import path from 'path';

import { MetaError } from '@factory/logging/errors';
import { isErrnoException } from '@factory/utils/errors';

/**
 * Blame-safe error cause: an errno string or error name only, never the
 * heap message. Handlers attach this as `cause` so a probe cannot leak file
 * or directory contents into the failure path.
 */
export function safeErrorCause(error: unknown): Error {
  if (isErrnoException(error)) {
    return new Error(error.code);
  }
  if (error instanceof Error) {
    return new Error(error.name || 'Error');
  }
  return new Error('Unknown error');
}

/**
 * Whether a canonicalized target path escapes the canonical working
 * directory. Both inputs must already be `fs.realpath`-resolved absolute
 * paths.
 */
export function isCanonicalPathOutsideCwd(
  canonicalCwd: string,
  canonicalTarget: string
): boolean {
  const relativeFromCwd = path.relative(canonicalCwd, canonicalTarget);
  // Only a leading `..` segment escapes; `..cache` is a name inside the cwd.
  return (
    relativeFromCwd === '..' ||
    relativeFromCwd.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeFromCwd)
  );
}

/**
 * Throws when a canonicalized target path escapes the canonical working
 * directory. Sharing this guard, rather than copying it per handler, keeps
 * repository-path containment from silently drifting between request
 * handlers that read files off the daemon's working tree.
 */
export function assertCanonicalPathInsideCwd({
  sessionId,
  canonicalCwd,
  canonicalTarget,
  outsideCwdMessage,
}: {
  sessionId: string;
  canonicalCwd: string;
  canonicalTarget: string;
  outsideCwdMessage: string;
}): void {
  if (isCanonicalPathOutsideCwd(canonicalCwd, canonicalTarget)) {
    throw new MetaError(outsideCwdMessage, { sessionId });
  }
}
