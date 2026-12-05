import crypto from 'crypto';
import fs from 'fs';
import path from 'path';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorKind, isErrnoException } from '@factory/utils/errors';

import { toPosixPath } from '../../utils/file-listing-utils';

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
 * `O_NOFOLLOW` where the platform has it, so opening a path refuses a final
 * component swapped for a symlink; 0 on Windows, which has no such flag.
 */
export function getOpenNoFollowFlag(): number {
  const constants: Record<string, number> = fs.constants;
  const value = constants.O_NOFOLLOW;
  return typeof value === 'number' ? value : 0;
}

/** SHA-256 hex digest of a file's bytes, as clients compare versions by. */
export function fingerprintFileBytes(bytes: Buffer): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

/** Writes all of `bytes` at `position`, however many writes it takes. */
export async function writeFully(
  fileHandle: fs.promises.FileHandle,
  bytes: Uint8Array,
  position = 0
): Promise<void> {
  let written = 0;
  while (written < bytes.byteLength) {
    const { bytesWritten } = await fileHandle.write(
      bytes,
      written,
      bytes.byteLength - written,
      position + written
    );
    if (bytesWritten === 0) throw new MetaError('Failed to write file');
    written += bytesWritten;
  }
}

/**
 * Whether a path has a `..` segment, in the daemon's separator or POSIX.
 * The kernel resolves the segment after any symlink before it, so no
 * lexical resolve of such a path can say which entry it names.
 */
export function hasParentSegment(filePath: string): boolean {
  return toPosixPath(filePath).split('/').includes('..');
}

/**
 * Whether `target` lies outside `cwd` by segments alone: a lexical
 * comparison of two absolute paths that knows nothing of symlinks. A
 * containment check hands it `fs.realpath`-resolved paths (see
 * `assertCanonicalPathInsideCwd`); a caller that wants the path as
 * spelled, such as a link kept relative through a symlink, hands it the
 * spelling.
 */
export function isPathOutsideCwd(cwd: string, target: string): boolean {
  const relativeFromCwd = path.relative(cwd, target);
  // Only a leading `..` segment escapes; `..cache` is a name inside the cwd.
  return (
    relativeFromCwd === '..' ||
    relativeFromCwd.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeFromCwd)
  );
}

/**
 * Whether `filePath` itself is a symlink, or cannot be ruled out as one;
 * false when nothing is there.
 */
async function mayBeSymlink(filePath: string): Promise<boolean> {
  try {
    return (await fs.promises.lstat(filePath)).isSymbolicLink();
  } catch (error) {
    const reason = getErrorKind(error);
    if (reason === 'ENOENT' || reason === 'ENOTDIR') return false;
    if (reason !== 'EACCES' && reason !== 'EPERM') {
      logWarn('[Daemon] Symlink check failed', { reason });
    }
    return true;
  }
}

/**
 * Where the kernel sends `rawPath`: the real path of its nearest existing
 * ancestor with the rest of `rawPath` appended as written. A path that does
 * not exist is still placed through any symlink above it, and a `..` the
 * kernel never reached stays visible to the caller (see
 * `hasParentSegment`), since `path.join` and `path.resolve` would collapse
 * it lexically. Undefined when the walk cannot place it: a dangling symlink,
 * whose target could be anywhere and whose existence must not change the
 * answer; a root the kernel cannot place (an absent drive, an unreachable
 * share), which is its own parent; or an ancestor that cannot be read. A
 * failure is logged by kind only, since its message carries the path.
 */
export async function realpathThroughAncestors(
  rawPath: string
): Promise<string | undefined> {
  const rest: string[] = [];
  let existing = rawPath;
  for (;;) {
    try {
      const realPath = await fs.promises.realpath(existing);
      // macOS realpath(3) steps back over a `..` after a file, which the
      // kernel refuses with ENOTDIR; a stat asks the kernel itself.
      if (hasParentSegment(existing)) await fs.promises.stat(existing);
      if (rest.length === 0) return realPath;
      const separator = realPath.endsWith(path.sep) ? '' : path.sep;
      return `${realPath}${separator}${rest.join(path.sep)}`;
    } catch (error) {
      const reason = getErrorKind(error);
      if (reason !== 'ENOENT' && reason !== 'ENOTDIR') {
        if (reason !== 'EACCES' && reason !== 'EPERM') {
          logWarn('[Daemon] Real path check failed', { reason });
        }
        return undefined;
      }
    }
    const parent = path.dirname(existing);
    if (parent === existing || (await mayBeSymlink(existing))) return undefined;
    rest.unshift(path.basename(existing));
    existing = parent;
  }
}

/**
 * Throws when a canonicalized target path escapes the canonical working
 * directory. Both inputs must already be `fs.realpath`-resolved absolute
 * paths: a symlink inside the cwd may lead outside it. Sharing this guard,
 * rather than copying it per handler, keeps repository-path containment
 * from silently drifting between request handlers that read files off the
 * daemon's working tree.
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
  if (isPathOutsideCwd(canonicalCwd, canonicalTarget)) {
    throw new MetaError(outsideCwdMessage, { sessionId });
  }
}

/**
 * Whether `canonicalFolder`, an `fs.realpath`-resolved directory, is one of
 * `directories` or has one somewhere below it, going by where each really
 * is: a directory named through a symlink or with a trailing separator
 * still counts, and a folder that only lies in one does not. A directory
 * that is not there has nothing in it to reach. One that cannot be placed
 * for any other reason counts as held, since a caller asks this to keep a
 * reader of the folder out of the directory.
 */
export async function holdsAnyDirectory(
  canonicalFolder: string,
  directories: readonly string[]
): Promise<boolean> {
  for (const directory of new Set(directories)) {
    let canonicalDirectory: string;
    try {
      canonicalDirectory = await fs.promises.realpath(directory);
    } catch (error) {
      const reason = getErrorKind(error);
      if (reason === 'ENOENT' || reason === 'ENOTDIR') continue;
      // By kind only, since the failure's message carries the path.
      logWarn('[Daemon] Directory real path check failed', { reason });
      return true;
    }
    if (!isPathOutsideCwd(canonicalFolder, canonicalDirectory)) return true;
  }
  return false;
}
