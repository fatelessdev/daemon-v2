import { randomBytes } from 'crypto';
import fs from 'fs';
import path from 'path';

import { logException, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  sleepSync,
  withFileLockSync,
  withFileLockSyncSection,
} from '../../auth/src/storage/common/fileLock';

import type { JsonStoreTooLarge } from './types';
import type { FileLockOptions } from '../../auth/src/storage/common/types';

const SECURE_FILE_MODE = 0o600;
const UNREADABLE_STORE_SUFFIX = '.unreadable';

const lastLoadErrors = new Map<string, string | null>();
const lastSaveErrors = new Map<string, string | null>();

/**
 * Whether a read of `filePath` failed because the file is absent. Beyond
 * ENOENT, a sandbox masks absent deny-write paths with a /dev/null bind on a
 * nodev mount: the masked path reads as EACCES and children of a masked
 * directory read as ENOTDIR. Only a stat-confirmed character device on the
 * path or an ancestor makes those codes a missing file; a genuinely
 * unreadable file keeps its permission error.
 */
export function isMissingFileError(error: unknown, filePath: string): boolean {
  const code = getErrorCode(error);
  if (code === 'ENOENT') return true;
  if (code !== 'EACCES' && code !== 'ENOTDIR') return false;

  let current = path.resolve(filePath);
  while (true) {
    try {
      return fs.statSync(current).isCharacterDevice();
    } catch (statError) {
      const statCode = getErrorCode(statError);
      if (statCode !== 'ENOENT' && statCode !== 'ENOTDIR') {
        logWarn('Cannot classify a file read error against its path', {
          code,
          reason: `stat failed with ${statCode ?? 'unknown'}`,
        });
        return false;
      }
    }
    const parent = path.dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function isPermissionError(error: unknown): boolean {
  const code = getErrorCode(error);
  return code === 'EACCES' || code === 'EPERM';
}

// Readers of these stores are lockless and rely on the atomic rename below.
// On Windows that rename fails with one of these codes while a reader,
// antivirus, or the Search Indexer briefly holds the store or the freshly
// written temp file open. POSIX rename replaces atomically, so the same codes
// are permanent there and are not retried.
const WINDOWS_TRANSIENT_RENAME_CODES = new Set(['EACCES', 'EPERM', 'EBUSY']);
const WINDOWS_RENAME_MAX_ATTEMPTS = 10;
const WINDOWS_RENAME_RETRY_STEP_MS = 10;

function renameStoreSync(tempPath: string, storePath: string): void {
  for (let attempt = 1; ; attempt++) {
    try {
      fs.renameSync(tempPath, storePath);
      return;
    } catch (error) {
      const code = getErrorCode(error);
      if (
        process.platform !== 'win32' ||
        !WINDOWS_TRANSIENT_RENAME_CODES.has(code ?? '') ||
        attempt >= WINDOWS_RENAME_MAX_ATTEMPTS
      ) {
        throw error;
      }
      logWarn('Retrying JSON store rename after a Windows sharing violation', {
        code,
        attempt,
      });
    }
    sleepSync(WINDOWS_RENAME_RETRY_STEP_MS * attempt);
  }
}

function setSecureFilePermissions(filePath: string): void {
  try {
    fs.chmodSync(filePath, SECURE_FILE_MODE);
  } catch (error) {
    logException(error, '[Security] Failed to set file permissions');
  }
}

function tryParseJsonFile<T>(
  filePath: string,
  validate: (data: unknown) => data is T
):
  | { status: 'missing' }
  | { status: 'invalid' }
  | { status: 'loaded'; value: T } {
  try {
    const raw = fs.readFileSync(filePath, 'utf-8');
    const content = raw.replace(/\0+$/u, '').trim();
    if (!content) return { status: 'invalid' };
    const parsed: unknown = JSON.parse(content);
    return validate(parsed)
      ? { status: 'loaded', value: parsed }
      : { status: 'invalid' };
  } catch (error) {
    if (isMissingFileError(error, filePath)) return { status: 'missing' };
    logWarn('Failed to parse JSON store', {
      code: getErrorCode(error) ?? 'invalid-json',
    });
    return { status: 'invalid' };
  }
}

/**
 * O_NONBLOCK keeps a FIFO from blocking the open itself: a reader returns at
 * once, and a writer without a reader fails with ENXIO. Whether the opened
 * path is a regular file is then decided on the descriptor. Read at call
 * time, since suites that mock `fs` without `constants` import this module
 * transitively. Open flags are distinct bits, so adding them combines them.
 */
function getNonblockingOpenFlag(): number {
  const constants: Record<string, number> = fs.constants;
  const value = constants.O_NONBLOCK;
  return typeof value === 'number' ? value : 0;
}

function notRegularFileError(): MetaError {
  return Object.assign(new MetaError('Path is not a regular file'), {
    code: 'not-regular-file',
  });
}

/**
 * Reads a whole file as UTF-8 only when the opened path is a regular file.
 * Symlinks are followed, so symlink-managed files keep working. Deciding on
 * the descriptor means a FIFO or device is rejected before any read can block.
 */
export async function readRegularFileText(filePath: string): Promise<string> {
  const file = await fs.promises.open(
    filePath,
    fs.constants.O_RDONLY + getNonblockingOpenFlag()
  );
  try {
    if (!(await file.stat()).isFile()) throw notRegularFileError();
    return await file.readFile('utf-8');
  } finally {
    await file.close();
  }
}

/** Synchronous variant of {@link readRegularFileText}. */
export function readRegularFileTextSync(filePath: string): string {
  const descriptor = fs.openSync(
    filePath,
    fs.constants.O_RDONLY + getNonblockingOpenFlag()
  );
  try {
    if (!fs.fstatSync(descriptor).isFile()) throw notRegularFileError();
    return fs.readFileSync(descriptor, 'utf-8');
  } finally {
    fs.closeSync(descriptor);
  }
}

type ExistingStore =
  | { kind: 'absent' }
  | { kind: 'unreadable' }
  | { kind: 'readable'; bytes: Buffer };

const UNREADABLE_STORE_WARNING =
  'Found an unreadable JSON store before rewriting it';

function unreadableStore(code: string): ExistingStore {
  logWarn(UNREADABLE_STORE_WARNING, { code });
  return { kind: 'unreadable' };
}

/**
 * The store about to be replaced, read once through one descriptor so the
 * bytes checked are the bytes backed up. A path that is not a regular file,
 * or is larger than `maxBytes`, is never read. An empty or whitespace-only
 * file has nothing to lose and is readable, matching what
 * {@link tryParseJsonFile} treats as absent.
 */
function snapshotExistingStore(
  filePath: string,
  maxBytes: number | undefined
): ExistingStore {
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      filePath,
      fs.constants.O_RDONLY + getNonblockingOpenFlag()
    );
  } catch (error) {
    // Absent, or vanished since the temp file was written: no bytes to keep.
    if (isMissingFileError(error, filePath)) return { kind: 'absent' };
    logWarn(UNREADABLE_STORE_WARNING, {
      code: getErrorCode(error) ?? 'open-failed',
    });
    return { kind: 'unreadable' };
  }
  try {
    const stats = fs.fstatSync(descriptor);
    if (!stats.isFile()) return unreadableStore('not-regular-file');
    if (maxBytes !== undefined && stats.size > maxBytes) {
      return unreadableStore('too-large');
    }
    let bytes: Buffer;
    if (maxBytes === undefined) {
      bytes = fs.readFileSync(descriptor);
    } else {
      // One byte past the stat size reveals a file still growing.
      const buffer = Buffer.allocUnsafe(stats.size + 1);
      const bytesRead = fs.readSync(descriptor, buffer, 0, buffer.length, 0);
      if (bytesRead !== stats.size) return unreadableStore('size-changed');
      bytes = buffer.subarray(0, bytesRead);
    }
    const content = bytes.toString('utf-8').replace(/\0+$/u, '').trim();
    if (content) JSON.parse(content);
    return { kind: 'readable', bytes };
  } catch (error) {
    logWarn(UNREADABLE_STORE_WARNING, {
      code: getErrorCode(error) ?? 'invalid-json',
    });
    return { kind: 'unreadable' };
  } finally {
    fs.closeSync(descriptor);
  }
}

/** Writes the backup only into a regular file, never into a FIFO or device. */
function writeBackupSync(backupPath: string, bytes: Buffer): void {
  const descriptor = fs.openSync(
    backupPath,
    fs.constants.O_WRONLY +
      fs.constants.O_CREAT +
      fs.constants.O_TRUNC +
      getNonblockingOpenFlag(),
    SECURE_FILE_MODE
  );
  try {
    if (!fs.fstatSync(descriptor).isFile()) {
      throw new MetaError('JSON store backup path is not a regular file');
    }
    // The open's mode applies only when it creates the file.
    fs.fchmodSync(descriptor, SECURE_FILE_MODE);
    fs.writeFileSync(descriptor, bytes);
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Moves an unreadable store aside so a rewrite cannot destroy the only copy of
 * whatever it held. The timestamp-plus-random name is unique by construction;
 * the occupancy check stays because `rename` silently replaces its destination.
 */
function preserveUnreadableStore(storePath: string): void {
  const uniqueSuffix = `${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
  const sidecarPath = `${storePath}${UNREADABLE_STORE_SUFFIX}.${uniqueSuffix}`;

  if (fs.existsSync(sidecarPath)) {
    throw new MetaError(
      'Cannot preserve an unreadable JSON store: the side-car path is occupied'
    );
  }

  fs.renameSync(storePath, sidecarPath);
}

function tryUnlinkAndRecreate<T>(
  storePath: string,
  backupPath: string,
  empty: () => T
): T | null {
  try {
    for (const filePath of [storePath, backupPath]) {
      if (fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch (error) {
          logWarn('Failed to remove inaccessible JSON store file', {
            code: getErrorCode(error) ?? 'unlink-failed',
          });
        }
      }
    }
    const data = empty();
    fs.writeFileSync(storePath, JSON.stringify(data, null, 2), {
      mode: SECURE_FILE_MODE,
    });
    setSecureFilePermissions(storePath);
    logWarn('Auto-remediated inaccessible store by recreating it');
    return data;
  } catch (error) {
    logWarn('Failed to recreate inaccessible JSON store', {
      code: getErrorCode(error) ?? 'recreate-failed',
    });
    return null;
  }
}

export function loadJsonFileWithBackup<T>(
  storePath: string,
  backupPath: string,
  validate: (data: unknown) => data is T,
  empty: () => T,
  options?: { throwOnError?: boolean; restoreFromBackup?: boolean }
): T {
  const primary = tryParseJsonFile(storePath, validate);
  if (primary.status === 'loaded') {
    lastLoadErrors.set(storePath, null);
    return primary.value;
  }

  const backup = tryParseJsonFile(backupPath, validate);
  if (backup.status === 'loaded') {
    if (options?.restoreFromBackup !== false) {
      try {
        fs.writeFileSync(storePath, JSON.stringify(backup.value, null, 2), {
          mode: SECURE_FILE_MODE,
        });
        setSecureFilePermissions(storePath);
      } catch (error) {
        logWarn('Failed to restore JSON store from backup', {
          code: getErrorCode(error) ?? 'restore-failed',
        });
      }
    }
    lastLoadErrors.set(storePath, null);
    logWarn('Recovered store from backup after primary corruption');
    return backup.value;
  }

  // Do not reclassify a stat-able mask as a corrupt or inaccessible store.
  // In particular, never try to unlink/recreate a sandbox's deny-write mask.
  if (primary.status === 'missing' && backup.status === 'missing') {
    lastLoadErrors.set(storePath, null);
    return empty();
  }

  if (primary.status !== 'missing') {
    try {
      fs.accessSync(storePath, fs.constants.R_OK);
    } catch (error) {
      if (isPermissionError(error)) {
        if (!options?.throwOnError) {
          const remediated = tryUnlinkAndRecreate(storePath, backupPath, empty);
          if (remediated) {
            lastLoadErrors.set(storePath, null);
            return remediated;
          }
        }
      }
      logWarn('Failed to access JSON store', {
        code: getErrorCode(error) ?? 'access-failed',
      });
    }
  }

  const errorKey = 'primary+backup';
  if (lastLoadErrors.get(storePath) !== errorKey) {
    lastLoadErrors.set(storePath, errorKey);
    logWarn('Failed to load store from primary and backup, returning empty');
  }
  if (
    options?.throwOnError &&
    (fs.existsSync(storePath) || fs.existsSync(backupPath))
  ) {
    throw new MetaError('Failed to load JSON store from primary and backup');
  }
  return empty();
}

/**
 * Atomically replaces the store, first backing up the file it replaces. A
 * file that cannot be backed up as a store (unparseable, not a regular file,
 * or larger than `maxExistingBytes`) is renamed aside instead, unread past
 * that point. `maxExistingBytes` omitted leaves the existing file's size
 * unbounded. A store whose serialization exceeds `maxBytes` is not written,
 * and is not an error even with `throwOnError`: its size is returned. Any
 * other outcome, including a failed save, which is logged, returns undefined.
 */
export function saveJsonFileAtomic<T>(
  storePath: string,
  backupPath: string,
  store: T,
  options?: {
    throwOnError?: boolean;
    maxExistingBytes?: number;
    maxBytes?: number;
  }
): JsonStoreTooLarge | undefined {
  const tempPath = `${storePath}.${process.pid}.${Date.now()}.tmp`;

  try {
    const content = JSON.stringify(store, null, 2);
    if (options?.maxBytes !== undefined) {
      const size = Buffer.byteLength(content, 'utf8');
      if (size > options.maxBytes) return { size };
    }

    const dir = path.dirname(storePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    fs.writeFileSync(tempPath, content, {
      mode: SECURE_FILE_MODE,
    });

    const existing = snapshotExistingStore(
      storePath,
      options?.maxExistingBytes
    );
    // Copying an unreadable store over the backup would put the only copy of
    // its bytes one write away from deletion, so it is moved aside instead.
    if (existing.kind === 'unreadable') {
      preserveUnreadableStore(storePath);
    } else if (existing.kind === 'readable') {
      try {
        writeBackupSync(backupPath, existing.bytes);
      } catch (error) {
        logWarn('Failed to back up JSON store', {
          code: getErrorCode(error) ?? 'backup-failed',
        });
      }
    }

    renameStoreSync(tempPath, storePath);
    setSecureFilePermissions(storePath);
    lastSaveErrors.set(storePath, null);
    return undefined;
  } catch (error) {
    try {
      fs.unlinkSync(tempPath);
    } catch (cleanupError) {
      logWarn('Failed to clean up JSON store temporary file', {
        code: getErrorCode(cleanupError) ?? 'cleanup-failed',
      });
    }
    const errorKey = getErrorCode(error) ?? 'unknown';
    if (lastSaveErrors.get(storePath) !== errorKey) {
      lastSaveErrors.set(storePath, errorKey);
      if (isPermissionError(error)) {
        logWarn('Failed to save store (permission denied)', {
          code: errorKey,
        });
      } else {
        logException(error, 'Failed to save store');
      }
    }
    if (options?.throwOnError) {
      throw error;
    }
    return undefined;
  }
}

/**
 * Serialize a read-modify-write of a JSON store across processes. The load and
 * save happen inside a cross-process file lock and the store is re-read inside
 * the critical section, so a stale whole-file snapshot from one process cannot
 * clobber a concurrent committed write from another. Writers only; readers rely
 * on the atomic rename in {@link saveJsonFileAtomic} and must not take the lock.
 * The mutator returns true only when the store changed, avoiding no-op writes.
 *
 * Only the wait yields; the lock is taken, used, and released synchronously.
 * A same-process writer therefore never finds it held and never sleeps a poll
 * interval, and the critical section never queues behind unrelated work.
 *
 * `options.lock` is passed straight to the lock, so a caller with its own
 * lifetime can bound or cancel the wait for it. That matters because the
 * store is read inside the lock: without it, a caller that has already given
 * up still queues, still wins the lock, and still performs a fresh read.
 * Omitted, the lock behaves exactly as before.
 */
export async function mutateJsonFileAtomic<T>(
  storePath: string,
  backupPath: string,
  validate: (data: unknown) => data is T,
  empty: () => T,
  mutator: (store: T) => boolean,
  options?: { throwOnError?: boolean; lock?: FileLockOptions }
): Promise<void> {
  await withFileLockSyncSection(
    `${storePath}.lock`,
    () => {
      const store = loadJsonFileWithBackup(
        storePath,
        backupPath,
        validate,
        empty,
        options
      );
      if (!mutator(store)) {
        return;
      }
      saveJsonFileAtomic(storePath, backupPath, store, options);
    },
    options?.lock
  );
}

/**
 * Synchronous counterpart for callers that cannot yield. Takes the same
 * cross-process file lock as the async helper and reloads under that lock
 * before mutating. Shares its load/save failure semantics; pass
 * `throwOnError` to fail closed when existing storage cannot be recovered.
 */
export function mutateJsonFileAtomicSync<T>(
  storePath: string,
  backupPath: string,
  validate: (data: unknown) => data is T,
  empty: () => T,
  mutator: (store: T) => boolean,
  options?: { throwOnError?: boolean }
): T {
  return withFileLockSync(`${storePath}.lock`, () => {
    const store = loadJsonFileWithBackup(
      storePath,
      backupPath,
      validate,
      empty,
      options
    );
    if (mutator(store)) {
      saveJsonFileAtomic(storePath, backupPath, store, options);
    }
    return store;
  });
}
