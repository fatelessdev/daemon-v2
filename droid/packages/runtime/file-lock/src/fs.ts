/**
 * Owner-only file-system helpers for lock, credential, and settings files.
 */

import fsSync from 'fs';
import fsPromises from 'fs/promises';

import { logWarn } from '@factory/logging';
import { getErrorCode, isMissingPathError } from '@factory/utils/errors';

import type { PublishingRename } from './enums';
import type { FileIdentity } from './types';

/**
 * Whether two credential-file stats describe the same file version. Every
 * credential write replaces the file by rename, so a different `ino` is new
 * content even when the size and nanosecond mtime are identical.
 */
export function sameFileIdentity(a: FileIdentity, b: FileIdentity): boolean {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mtimeNs === b.mtimeNs &&
    a.size === b.size
  );
}

/**
 * Whether `stats` is a regular file whose permission bits are exactly
 * `mode`, as an owner-only write leaves it. Windows has no POSIX permission
 * bits for a write to set or repair, so there only the file type counts.
 */
export function isRegularFileWithMode(
  stats: fsSync.Stats,
  mode: number
): boolean {
  return process.platform === 'win32'
    ? stats.isFile()
    : stats.mode === fsSync.constants.S_IFREG + mode;
}

// Node swallows EEXIST for an existing directory under `recursive: true`, but
// the Bun-compiled Windows binary has been observed surfacing it for existing
// `.factory` subdirectories (AUT-2308), so it cannot be treated as fatal here.
// A file occupying the path still fails on the caller's first write.

/**
 * Ensure a directory exists with secure permissions (0700).
 */
export async function ensureDirectoryExists(dirPath: string): Promise<void> {
  try {
    await fsPromises.mkdir(dirPath, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (getErrorCode(error) === 'EEXIST') {
      return;
    }
    throw error;
  }
}

export function ensureDirectoryExistsSync(dirPath: string): void {
  try {
    fsSync.mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  } catch (error) {
    if (getErrorCode(error) === 'EEXIST') {
      return;
    }
    throw error;
  }
}

/**
 * Whether nothing is at `filePath`: it is absent, or an ancestor is not a
 * directory, as under an old single-file lock. Any other answer is thrown. A
 * stale handle (ESTALE) says nothing about the path, so it is thrown too.
 */
export function isGoneSync(filePath: string): boolean {
  try {
    fsSync.lstatSync(filePath);
    return false;
  } catch (error) {
    if (isMissingPathError(error)) return true;
    throw error;
  }
}

/** {@link isGoneSync} over `fs/promises`. */
export async function isGone(filePath: string): Promise<boolean> {
  try {
    await fsPromises.lstat(filePath);
    return false;
  } catch (error) {
    if (isMissingPathError(error)) return true;
    throw error;
  }
}

const LANDED_RENAME_WARNING = 'A rename that reported an error had landed';
const UNASKED_RENAME_WARNING =
  'Could not ask whether a rename that reported an error landed';

/**
 * Whether a rename from `from` that threw has landed: `from` is gone and
 * `isPublished` says the destination holds what the caller published. A test
 * that cannot be asked throws; that is logged and counts as not landed.
 */
function hasLandedSync(
  from: string,
  isPublished: () => boolean,
  rename: PublishingRename
): boolean {
  try {
    return isGoneSync(from) && isPublished();
  } catch (error) {
    logWarn(UNASKED_RENAME_WARNING, {
      code: getErrorCode(error) ?? 'unknown',
      operation: rename,
    });
    return false;
  }
}

async function hasLanded(
  from: string,
  isPublished: () => Promise<boolean>,
  rename: PublishingRename
): Promise<boolean> {
  try {
    return (await isGone(from)) && (await isPublished());
  } catch (error) {
    logWarn(UNASKED_RENAME_WARNING, {
      code: getErrorCode(error) ?? 'unknown',
      operation: rename,
    });
    return false;
  }
}

/**
 * Renames `from` onto `to`. A rename can be applied and still fail: a network
 * file system can lose the reply, or answer the retransmit with ENOENT. So a
 * rename that threw has landed when `from` is gone and `isPublished`, the
 * caller's own test of `to`, says that `to` holds what the caller published;
 * this then returns as a rename that succeeded. Otherwise the rename's error
 * is thrown, also when either test cannot be asked. Nothing is asked before
 * the rename, or after one that succeeded.
 *
 * `isPublished` returns false when it knows `to` does not hold what the
 * caller published, and throws when it cannot be asked.
 */
export function renameOrConfirmSync(
  from: string,
  to: string,
  isPublished: () => boolean,
  rename: PublishingRename
): void {
  try {
    fsSync.renameSync(from, to);
  } catch (error) {
    if (hasLandedSync(from, isPublished, rename)) {
      logWarn(LANDED_RENAME_WARNING, {
        code: getErrorCode(error) ?? 'unknown',
        operation: rename,
      });
      return;
    }
    throw error;
  }
}

/** {@link renameOrConfirmSync} over `fs/promises`. */
export async function renameOrConfirm(
  from: string,
  to: string,
  isPublished: () => Promise<boolean>,
  rename: PublishingRename
): Promise<void> {
  try {
    await fsPromises.rename(from, to);
  } catch (error) {
    if (await hasLanded(from, isPublished, rename)) {
      logWarn(LANDED_RENAME_WARNING, {
        code: getErrorCode(error) ?? 'unknown',
        operation: rename,
      });
      return;
    }
    throw error;
  }
}
