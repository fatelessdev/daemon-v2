/**
 * Filesystem primitives for an automation's files: where its memory files
 * and the per-automation edit lock live, how a file is read or removed
 * without following a symlink, how one is written atomically, and how its
 * content is fingerprinted. The leaf under the file store
 * (`file-store.ts`), the daemon's own `state.json` / `runs.json` writers
 * (`automation-state.ts`), and the mirror restorer (`automation-loader.ts`),
 * so each gets the same symlink refusal and temp-then-rename semantics
 * without importing the others.
 */

import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';

import {
  AUTOMATION_MEMORY_DIR,
  MAX_AUTOMATION_MEMORY_FILE_READ_BYTES,
} from '@factory/common/automations';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  withFileLockSyncSection,
  type HeldFileLock,
} from '@factory/runtime/file-lock';
import {
  getErrorCode,
  isMissingPathError,
} from '@factory/utils/errors/errorCode';

import { AutomationFileOverReadBoundError } from './errors';

import type { MemoryFileContent } from './types';

// =============================================================================
// Paths
// =============================================================================

function getMemoryDir(automationPath: string): string {
  return path.join(automationPath, AUTOMATION_MEMORY_DIR);
}

/** @param memoryPath - Posix path relative to `memory/` */
function getMemoryFilePath(automationPath: string, memoryPath: string): string {
  return path.join(getMemoryDir(automationPath), ...memoryPath.split('/'));
}

/**
 * Lock covering every write of one automation's memory and skills, the edit
 * engines' and the daemon's `runs.json` writers alike; outside `memory/`
 * and `skills/`, so never mirrored.
 */
export function getAutomationMemoryLockPath(automationPath: string): string {
  return path.join(automationPath, '.memory-edit.lock');
}

/**
 * Run `fn` under the automation's edit lock, the one lock the memory store,
 * the skill store and the run-record writers share. Every holder's critical
 * section is synchronous and takes milliseconds, so a lock older than the
 * stale horizon is wedged even when its pid is alive (a crashed daemon's pid
 * can be reused by the restarted one) and is reclaimed; a holder paused
 * through its checks confirms it still holds the lock (`lock.assertHeld()`)
 * before it writes.
 */
export function withAutomationEditLock<T>(
  automationPath: string,
  fn: (lock: HeldFileLock) => T,
  signal?: AbortSignal
): Promise<T> {
  return withFileLockSyncSection(
    getAutomationMemoryLockPath(automationPath),
    fn,
    { reclaimStaleWhileAlive: true, signal }
  );
}

// =============================================================================
// Fingerprints
// =============================================================================

/**
 * Hex SHA-256 of a file's bytes, or of text as UTF-8: the fingerprint the
 * sync reports for a mirrored file and the restorer checks a mirrored file
 * against. The memory store fingerprints a file's text with the engine's
 * `textSha256` instead, so the base an edit names has one implementation.
 */
export function sha256Hex(input: Buffer | string): string {
  return crypto.createHash('sha256').update(input).digest('hex');
}

/** Code-unit order, the same on every machine and locale, for the listings the stores sort. */
export function compareStrings(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// =============================================================================
// Atomic writes
// =============================================================================

/**
 * Resolve an open flag that is defined on POSIX platforms but missing on
 * Windows, without an `as` cast; when absent it is 0, which adds nothing to
 * the flags.
 */
function optionalOpenFlag(name: 'O_NOFOLLOW' | 'O_NONBLOCK'): number {
  const constants: Record<string, number> = fs.constants;
  const value = constants[name];
  return typeof value === 'number' ? value : 0;
}

/** Mode of a file this module creates; a replaced file keeps its own. */
const NEW_FILE_MODE = 0o644;

/** The permission bits of a stat mode; the file type bits sit above them. */
function permissionBits(mode: number): number {
  return mode % 0o1000;
}

export function lstatIfExists(filePath: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(filePath);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

/** The stats of whatever `filePath` resolves to; `undefined` when there is nothing. */
export function statIfExists(filePath: string): fs.Stats | undefined {
  try {
    return fs.statSync(filePath);
  } catch (error) {
    if (isMissingPathError(error)) return undefined;
    throw error;
  }
}

function unlinkIfExists(filePath: string): void {
  try {
    fs.unlinkSync(filePath);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return;
    throw error;
  }
}

/**
 * Write `text` to `filePath` through a temp file in the same directory.
 * The temp name is a UUID on its own rather than a suffix on the target
 * name, so concurrent writers never collide and a long target name cannot
 * push it past the filesystem's name-length limit; O_EXCL + O_NOFOLLOW
 * refuse pre-existing files / symlinks at the temp path. The parent
 * directory must already exist and have been checked by the caller.
 *
 * A regular file already at `filePath` keeps its permission bits: the
 * rename replaces the inode, so without this a user's `0600` file would
 * come back as `0644`, and an executable script would stop being one. A
 * new file gets `newFileMode`, less the umask.
 */
export function writeTextFileAtomic(filePath: string, text: string): void {
  const tempPath = path.join(
    path.dirname(filePath),
    `.${crypto.randomUUID()}.tmp`
  );
  // The open flags are disjoint bits, so their sum is their bitwise OR.
  const flags =
    fs.constants.O_WRONLY +
    fs.constants.O_CREAT +
    fs.constants.O_EXCL +
    optionalOpenFlag('O_NOFOLLOW');
  const existing = lstatIfExists(filePath);
  const existingMode = existing?.isFile()
    ? permissionBits(existing.mode)
    : undefined;

  let fd: number | undefined;
  try {
    fd = fs.openSync(tempPath, flags, existingMode ?? NEW_FILE_MODE);
    if (existingMode !== undefined) {
      // The open applied the umask; the replaced file's bits were already final.
      fs.fchmodSync(fd, existingMode);
    }
    fs.writeFileSync(fd, text, 'utf-8');
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tempPath, filePath);
  } catch (err) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch (closeError) {
        logWarn('[Automation] Failed to close temp fd during cleanup', {
          errnoCode: getErrorCode(closeError),
        });
      }
    }
    try {
      fs.unlinkSync(tempPath);
    } catch (cleanupError) {
      if (getErrorCode(cleanupError) !== 'ENOENT') {
        logWarn('[Automation] Failed to clean up temp file', {
          errnoCode: getErrorCode(cleanupError),
        });
      }
    }
    throw err;
  }
}

/**
 * Walk from `root` down to `dir`, refusing to go through a symlink or a
 * non-directory at any level: a planted symlink would otherwise redirect a
 * write, a read, or a delete to a file outside `root`. With `create`,
 * missing levels are created (checking each level before creating the next
 * keeps directories from being created inside a symlink's target);
 * otherwise the walk stops at the first missing level and returns `false`,
 * since nothing below it exists.
 */
export function checkRegularDirectoryChain(
  root: string,
  dir: string,
  create: boolean
): boolean {
  const relative = path.relative(root, dir);
  const dirs = [root];
  for (const segment of relative === '' ? [] : relative.split(path.sep)) {
    dirs.push(path.join(dirs[dirs.length - 1] ?? root, segment));
  }
  for (const currentDir of dirs) {
    const stat = lstatIfExists(currentDir);
    if (stat === undefined) {
      if (!create) return false;
      // Only the root may be missing its own parents (a fresh automation
      // that has not been scaffolded yet); below it, each level was just
      // checked or created.
      fs.mkdirSync(currentDir, { recursive: currentDir === root });
      continue;
    }
    if (stat.isSymbolicLink() || !stat.isDirectory()) {
      throw new MetaError(
        'Refusing to reach automation file through non-regular directory',
        { path: currentDir }
      );
    }
  }
  return true;
}

export function ensureRegularDirectoryChain(root: string, dir: string): void {
  checkRegularDirectoryChain(root, dir, true);
}

/**
 * Visit every regular file under `dir`, a directory under `root` (or
 * `root` itself), until `visit` returns `false`. Symlinks are skipped (a
 * symlink among `dir`'s ancestors under `root` is refused, as reads refuse
 * it), and so is a directory that vanishes mid-walk. Nothing is visited
 * when `dir` does not exist.
 */
export function walkRegularFiles(
  root: string,
  dir: string,
  visit: (file: {
    /** Posix path relative to `dir`. */
    relativePath: string;
    name: string;
    filePath: string;
  }) => boolean
): void {
  if (!checkRegularDirectoryChain(root, dir, false)) return;
  const pending = [{ dir, prefix: '' }];
  for (let next = pending.pop(); next !== undefined; next = pending.pop()) {
    const { dir: currentDir, prefix } = next;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(currentDir, { withFileTypes: true });
    } catch (error) {
      if (getErrorCode(error) === 'ENOENT') continue;
      throw error;
    }
    for (const entry of entries) {
      const relativePath =
        prefix === '' ? entry.name : `${prefix}/${entry.name}`;
      if (entry.isDirectory()) {
        pending.push({
          dir: path.join(currentDir, entry.name),
          prefix: relativePath,
        });
      } else if (
        entry.isFile() &&
        !visit({
          relativePath,
          name: entry.name,
          filePath: path.join(currentDir, entry.name),
        })
      ) {
        return;
      }
    }
  }
}

/**
 * Atomically write a memory file, creating `memory/` and any nested directories as needed.
 *
 * @param memoryPath - Posix path relative to `memory/`
 */
export function writeAutomationMemoryFileAtomic(
  automationPath: string,
  memoryPath: string,
  text: string
): void {
  const filePath = getMemoryFilePath(automationPath, memoryPath);
  ensureRegularDirectoryChain(
    getMemoryDir(automationPath),
    path.dirname(filePath)
  );
  writeTextFileAtomic(filePath, text);
}

// =============================================================================
// Reads and deletes
// =============================================================================

/** How many leading bytes a memory file is sniffed for a NUL byte. */
const BINARY_SNIFF_BYTES = 8 * 1024;

/** Size of the reads that fetch the rest of a text file after its sniffed head. */
const READ_CHUNK_BYTES = 64 * 1024;

// `ignoreBOM: true` keeps a leading U+FEFF in the text, as `Buffer#toString`
// does, so a file with a BOM round-trips through an edit unchanged.
const utf8Decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

/**
 * The bytes as text, or `undefined` for an invalid UTF-8 sequence anywhere.
 * Decoding such a file leniently would turn every bad sequence into U+FFFD,
 * and the first text edit would write that back.
 */
function decodeUtf8(bytes: Buffer): string | undefined {
  try {
    return utf8Decoder.decode(bytes);
  } catch (error) {
    if (error instanceof TypeError) return undefined;
    throw error;
  }
}

/**
 * Up to `length` bytes of the open file from `position`, fewer only at its
 * end. One read may return fewer bytes than asked without reaching the end
 * of the file (a network filesystem can hand over 4 KiB of a 20 KiB file),
 * so reading goes on from where the last read stopped until the length is
 * filled or a read returns nothing. Treating a short read as the end would
 * take a prefix for the whole text, and the next edit would write that
 * prefix back.
 */
function readBytesAt(fd: number, position: number, length: number): Buffer {
  const buffer = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const read = fs.readSync(
      fd,
      buffer,
      filled,
      length - filled,
      position + filled
    );
    if (read === 0) break;
    filled += read;
  }
  return buffer.subarray(0, filled);
}

/** The first {@link BINARY_SNIFF_BYTES} of the open file, fewer when it is shorter. */
function readHead(fd: number): Buffer {
  return readBytesAt(fd, 0, BINARY_SNIFF_BYTES);
}

/**
 * Every byte of the open file from `position` to its end, or `undefined`
 * once the file proves longer than `maxBytes`: the size a caller checked
 * before reading does not bound a file another process is appending to
 * while it is read, and the read stops at the bound instead of following
 * the growth. The bytes before `position` count toward the bound.
 */
function readFromPosition(
  fd: number,
  position: number,
  maxBytes: number
): Buffer | undefined {
  const chunks: Buffer[] = [];
  for (let offset = position; ;) {
    const chunk = readBytesAt(fd, offset, READ_CHUNK_BYTES);
    offset += chunk.length;
    if (offset > maxBytes) return undefined;
    chunks.push(chunk);
    if (chunk.length < READ_CHUNK_BYTES) break;
  }
  return Buffer.concat(chunks);
}

/**
 * The open file's content as text, `binary` for a file that is not UTF-8
 * text, or `too_large` for one that grew past `maxBytes` while being read.
 * Its head is read and sniffed first, and a NUL byte there refuses the file
 * before the rest is read: a large database under `memory/` is answered
 * with the `binary_file` refusal without loading it. The rest is read only
 * for a file that passes the sniff, and an invalid UTF-8 sequence anywhere
 * in it is `binary` as well.
 */
function readMemoryFileContent(
  fd: number,
  maxBytes: number
): MemoryFileContent | { kind: 'too_large' } {
  const head = readHead(fd);
  if (head.includes(0)) return { kind: 'binary' };
  if (head.length < BINARY_SNIFF_BYTES) {
    const text = decodeUtf8(head);
    return text === undefined ? { kind: 'binary' } : { kind: 'text', text };
  }
  const rest = readFromPosition(fd, head.length, maxBytes);
  if (rest === undefined) return { kind: 'too_large' };
  const text = decodeUtf8(Buffer.concat([head, rest]));
  return text === undefined ? { kind: 'binary' } : { kind: 'text', text };
}

function notRegularFile(filePath: string): MetaError {
  return new MetaError('Automation content path is not a regular file', {
    path: filePath,
  });
}

/**
 * Open the regular file at `filePath` and hand its descriptor to `read`;
 * `undefined` when there is no file. The path is checked with `lstat`, then
 * opened without following a final symlink and without blocking, and the
 * descriptor itself is checked to be a regular file before anything is read
 * from it: an `lstat` followed by a read by path would let a writer outside
 * the memory lock swap a symlink or a FIFO in between the two, and a FIFO
 * without a writer would block the open indefinitely. Where `O_NOFOLLOW`
 * does not exist (Windows), the `lstat` is the only symlink check.
 */
function withRegularFileNoFollow<T>(
  filePath: string,
  read: (fd: number, stat: fs.Stats) => T
): T | undefined {
  const stat = lstatIfExists(filePath);
  if (stat === undefined) return undefined;
  if (!stat.isFile()) throw notRegularFile(filePath);
  let fd: number;
  try {
    fd = fs.openSync(
      filePath,
      fs.constants.O_RDONLY +
        optionalOpenFlag('O_NOFOLLOW') +
        optionalOpenFlag('O_NONBLOCK')
    );
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ENOENT') return undefined;
    // A symlink put at the path since the lstat.
    if (code === 'ELOOP') throw notRegularFile(filePath);
    throw error;
  }
  try {
    const opened = fs.fstatSync(fd);
    if (!opened.isFile()) throw notRegularFile(filePath);
    return read(fd, opened);
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * The bytes of the regular file at `filePath`; `undefined` when there is
 * none. A file over `maxBytes` is refused from its size, before any of it is
 * read, and again should it grow past the bound while being read
 * ({@link AutomationFileOverReadBoundError}), so a reader that only wants a
 * small file never loads a large one.
 */
export function readRegularFileNoFollow(
  filePath: string,
  maxBytes: number
): Buffer | undefined {
  return withRegularFileNoFollow(filePath, (fd, stat) => {
    if (stat.size > maxBytes) {
      throw new AutomationFileOverReadBoundError(stat.size);
    }
    const bytes = readFromPosition(fd, 0, maxBytes);
    if (bytes === undefined) {
      // Grown past the bound since the size check; its size now is reported.
      throw new AutomationFileOverReadBoundError(fs.fstatSync(fd).size);
    }
    return bytes;
  });
}

/**
 * Whether the regular file at `filePath` holds a NUL byte among its first
 * {@link BINARY_SNIFF_BYTES}, the test under which the sync inlines no
 * content for it; `undefined` when there is no file.
 */
export function sniffBinaryFile(filePath: string): boolean | undefined {
  return withRegularFileNoFollow(filePath, (fd) => readHead(fd).includes(0));
}

/**
 * Whether two memory-relative paths name the same file on a case-insensitive
 * volume. Trailing periods and spaces, the other spelling Windows drops, are
 * refused by the classifier before any path reaches the store.
 */
export function sameNameIgnoringCase(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

/**
 * The name the filesystem itself gives `target` under `rootDir`, as the
 * segments of its path relative to `rootDir` (`fs.realpathSync.native`
 * expands NTFS short names); `undefined` when it resolves to `rootDir`
 * itself or outside it, which only a link the directory checks did not see
 * could bring about.
 */
export function onDiskSegmentsUnder(
  rootDir: string,
  target: string
): string[] | undefined {
  const relative = path.relative(
    fs.realpathSync.native(rootDir),
    fs.realpathSync.native(target)
  );
  const segments = relative.split(path.sep);
  if (relative === '' || path.isAbsolute(relative) || segments.includes('..')) {
    return undefined;
  }
  return segments;
}

/**
 * The deepest existing directory of `relativePath` under `rootDir`, when
 * it is addressed under a spelling other than its on-disk name (ignoring
 * case): the addressed and on-disk spellings, posix, relative to
 * `rootDir`; `undefined` when it carries its own name or no directory of
 * the path exists yet. The rule behind {@link checkOnDiskMemoryParentAccess}
 * and the skill store's twin.
 */
export function findOnDiskParentAlias(
  rootDir: string,
  relativePath: string
): { addressed: string; onDisk: string } | undefined {
  const segments = relativePath.split('/');
  let depth = segments.length - 1;
  while (
    depth > 0 &&
    lstatIfExists(path.join(rootDir, ...segments.slice(0, depth))) === undefined
  ) {
    depth -= 1;
  }
  if (depth === 0) return undefined;
  const addressed = segments.slice(0, depth);
  const onDisk = path
    .relative(
      fs.realpathSync.native(rootDir),
      fs.realpathSync.native(path.join(rootDir, ...addressed))
    )
    .split(path.sep);
  if (
    onDisk.length !== addressed.length ||
    onDisk.some((name, i) => !sameNameIgnoringCase(name, addressed[i] ?? ''))
  ) {
    return { addressed: addressed.join('/'), onDisk: onDisk.join('/') };
  }
  return undefined;
}

/**
 * The content of the file at `filePath` under `root`, or `undefined` when
 * there is no file. A symlink or a directory at the path, or a symlink among
 * its ancestors under `root`, is refused rather than followed: following
 * one could read a file outside `root`. A file that is not UTF-8 text is
 * reported as `binary` rather than decoded (see
 * {@link readMemoryFileContent}). `checkOpenFile` runs once the file is
 * open as a regular one and before it is read, with its stats, for a check
 * on the file as it is on disk (its size, its on-disk name); the read
 * itself is held to {@link MAX_AUTOMATION_MEMORY_FILE_READ_BYTES}, the one
 * bound every store reads under, which the stats alone cannot hold it to:
 * a file a writer outside the lock is still growing is reported as
 * `too_large` rather than read whole.
 */
export function readContainedFile(
  root: string,
  filePath: string,
  checkOpenFile?: (stat: fs.Stats) => void
): MemoryFileContent | { kind: 'too_large' } | undefined {
  if (!checkRegularDirectoryChain(root, path.dirname(filePath), false)) {
    return undefined;
  }
  return withRegularFileNoFollow(filePath, (fd, stat) => {
    checkOpenFile?.(stat);
    return readMemoryFileContent(fd, MAX_AUTOMATION_MEMORY_FILE_READ_BYTES);
  });
}

/**
 * Remove the file at `filePath` under `root`, with the same ancestor
 * refusal as {@link readContainedFile}.
 */
export function deleteContainedFile(root: string, filePath: string): void {
  if (checkRegularDirectoryChain(root, path.dirname(filePath), false)) {
    unlinkIfExists(filePath);
  }
}
