import { randomBytes } from 'crypto';
import fs from 'fs';
import fsPromises from 'fs/promises';
import path from 'path';

import { logException, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getErrorCode,
  isMissingPathError,
  isSharingViolationErrno,
  isWindowsSharingViolation,
} from '@factory/utils/errors/errorCode';

import {
  PublishingRename,
  sleepSync,
  withFileLockSync,
  withFileLockSyncSection,
} from '../../file-lock/src';
import {
  isGoneSync,
  renameOrConfirm,
  renameOrConfirmSync,
} from '../../file-lock/src/fs';
import {
  JsonStoreBackupStage,
  JsonStoreFileRole,
  JsonStoreSaveStage,
} from './enums';

import type { FileLockSectionOptions } from '../../file-lock/src';
import type { JsonStoreTooLarge } from './types';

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

/**
 * An open flag POSIX defines and Windows lacks, or 0 where it is absent.
 * O_NONBLOCK keeps a FIFO from blocking the open itself: a reader returns at
 * once, and a writer without a reader fails with ENXIO. Whether the opened
 * path is a regular file is then decided on the descriptor. O_NOFOLLOW makes
 * an open fail on a final symlink instead of writing into its target. Read
 * at call time, since suites that mock `fs` without `constants` import this
 * module transitively. Open flags are distinct bits, so adding them combines
 * them.
 */
function optionalOpenFlag(name: 'O_NOFOLLOW' | 'O_NONBLOCK'): number {
  const constants: Record<string, number> = fs.constants;
  const value = constants[name];
  return typeof value === 'number' ? value : 0;
}

/**
 * Whether the regular file at `filePath` holds exactly `bytes`. Asked only
 * after a rename onto it threw. A file of another size is not read, and a
 * path that is not a regular file is never read, so a FIFO cannot block it.
 * Nothing at the path is an answer, false; an open that fails any other way
 * is thrown.
 */
function readsBackAsSync(filePath: string, bytes: string | Buffer): boolean {
  const expected = Buffer.from(bytes);
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      filePath,
      fs.constants.O_RDONLY + optionalOpenFlag('O_NONBLOCK')
    );
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  try {
    const stats = fs.fstatSync(descriptor);
    return (
      stats.isFile() &&
      stats.size === expected.length &&
      fs.readFileSync(descriptor).equals(expected)
    );
  } finally {
    fs.closeSync(descriptor);
  }
}

async function readsBackAs(
  filePath: string,
  bytes: string | Buffer
): Promise<boolean> {
  const expected = Buffer.from(bytes);
  let handle: fsPromises.FileHandle;
  try {
    handle = await fsPromises.open(
      filePath,
      fs.constants.O_RDONLY + optionalOpenFlag('O_NONBLOCK')
    );
  } catch (error) {
    if (isMissingPathError(error)) return false;
    throw error;
  }
  try {
    const stats = await handle.stat();
    return (
      stats.isFile() &&
      stats.size === expected.length &&
      (await handle.readFile()).equals(expected)
    );
  } finally {
    await handle.close();
  }
}

function isPermissionError(error: unknown): boolean {
  const code = getErrorCode(error);
  return code === 'EACCES' || code === 'EPERM';
}

const WINDOWS_RENAME_MAX_ATTEMPTS = 10;
const WINDOWS_RENAME_RETRY_STEP_MS = 10;

/**
 * Renames `tempPath`, which holds `bytes`, onto `storePath`. Readers of
 * these stores are lockless and rely on this rename being atomic, so a
 * sharing violation is waited out rather than worked around. A rename that
 * threw has landed when the temp file is gone and `storePath` reads back as
 * `bytes`: that is this save on disk.
 */
export function renameStoreSync(
  tempPath: string,
  storePath: string,
  bytes: string | Buffer,
  rename: PublishingRename
): void {
  for (let attempt = 1; ; attempt++) {
    try {
      renameOrConfirmSync(
        tempPath,
        storePath,
        () => readsBackAsSync(storePath, bytes),
        rename
      );
      return;
    } catch (error) {
      const code = getErrorCode(error);
      if (
        !isWindowsSharingViolation(error) ||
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

// Waiting between attempts does not block, so the asynchronous rename can
// afford a longer budget than the synchronous one above.
const RENAME_MAX_ATTEMPTS = 10;
const RENAME_RETRY_DELAY_MS = 100;

/**
 * Runs `attempt`, a step that ends in a rename, retrying the transient lock
 * errors that occur on Windows when antivirus or the Search Indexer briefly
 * holds the destination open. The retry is not gated on win32: under WSL a
 * Linux process can rename on a Windows-backed mount such as `/mnt/c`, where a
 * Windows process can hold the file. A permanent refusal costs at most the
 * retry budget.
 */
export async function retryTransientRename<T>(
  attempt: () => Promise<T>
): Promise<T> {
  for (let tries = 1; ; tries++) {
    if (tries > 1) {
      await new Promise((resolve) => {
        setTimeout(resolve, RENAME_RETRY_DELAY_MS);
      });
    }
    try {
      return await attempt();
    } catch (error) {
      if (tries < RENAME_MAX_ATTEMPTS && isSharingViolationErrno(error)) {
        continue;
      }
      throw error;
    }
  }
}

/**
 * Renames `from`, which holds `bytes`, onto `to`, retrying transient
 * Windows lock errors. A rename that threw has landed when `from` is gone and
 * `to` reads back as `bytes`.
 */
export function renameWithRetry(
  from: string,
  to: string,
  bytes: string | Buffer,
  rename: PublishingRename
): Promise<void> {
  return retryTransientRename(() =>
    renameOrConfirm(from, to, () => readsBackAs(to, bytes), rename)
  );
}

// Worker threads share the process ID and can save in the same millisecond,
// so neither tells two writers apart: a shared name fails the second writer's
// exclusive create, and its cleanup deletes the first writer's temp file.
// Twelve hex characters keep the suffix short: long store names must still
// fit the 255-byte filename limit.
function tempPathFor(storePath: string): string {
  return `${storePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
}

/**
 * Creates `filePath` holding `content`, failing if anything is already at
 * the path: a link planted there is never written through, and the new file
 * starts with the secure mode.
 */
function writeNewFileSync(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, { mode: SECURE_FILE_MODE, flag: 'wx' });
}

function notRegularFileError(): MetaError {
  return Object.assign(new MetaError('Path is not a regular file'), {
    code: 'not-regular-file',
  });
}

/**
 * Reads a whole file's bytes only when the opened path is a regular file.
 * Symlinks are followed, so symlink-managed files keep working. Deciding on
 * the descriptor means a FIFO or device is rejected before any read can block.
 *
 * Synchronous on purpose: the descriptor never stays open across an
 * event-loop turn. On Windows a rename cannot replace a file that is open,
 * and settings commits rename synchronously in the same process, so a read
 * that awaited between open and close would make that commit fail with EPERM.
 */
export function readRegularFileBytesSync(filePath: string): Buffer {
  const descriptor = fs.openSync(
    filePath,
    fs.constants.O_RDONLY + optionalOpenFlag('O_NONBLOCK')
  );
  try {
    if (!fs.fstatSync(descriptor).isFile()) throw notRegularFileError();
    return fs.readFileSync(descriptor);
  } finally {
    fs.closeSync(descriptor);
  }
}

/** {@link readRegularFileBytesSync} decoded as UTF-8. */
export function readRegularFileTextSync(filePath: string): string {
  return readRegularFileBytesSync(filePath).toString('utf-8');
}

/**
 * The bytes a file holds right now, or null when it is absent: one notion of
 * "unchanged" (raw text, byte order mark included) for a writer comparing a
 * snapshot against its destination.
 */
export function readRegularFileTextSyncIfExists(
  filePath: string
): string | null {
  try {
    return readRegularFileTextSync(filePath);
  } catch (error) {
    if (isMissingFileError(error, filePath)) return null;
    throw error;
  }
}

function tryParseJsonFile<T>(
  filePath: string,
  validate: (data: unknown) => data is T,
  role: JsonStoreFileRole
):
  | { status: 'missing'; outcome: 'missing' }
  | { status: 'invalid'; outcome: string }
  | { status: 'loaded'; value: T } {
  try {
    const raw = readRegularFileTextSync(filePath);
    const content = raw.replace(/\0+$/u, '').trim();
    if (!content) return { status: 'invalid', outcome: 'empty' };
    const parsed: unknown = JSON.parse(content);
    return validate(parsed)
      ? { status: 'loaded', value: parsed }
      : { status: 'invalid', outcome: 'rejected' };
  } catch (error) {
    if (isMissingFileError(error, filePath)) {
      return { status: 'missing', outcome: 'missing' };
    }
    const code = getErrorCode(error) ?? 'invalid-json';
    logWarn('Failed to parse JSON store', { code, role });
    return { status: 'invalid', outcome: code };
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
 * file has nothing to lose and is absent, matching how
 * {@link tryParseJsonFile} treats it, so it is not copied over the backup,
 * which may be the last good copy of what the store held before it was emptied.
 * A symlink is never followed: a link planted at the store is moved aside,
 * never its target copied into a backup the planter may read.
 */
function snapshotExistingStore(
  filePath: string,
  maxBytes: number | undefined
): ExistingStore {
  let descriptor: number;
  try {
    descriptor = fs.openSync(
      filePath,
      fs.constants.O_RDONLY +
        optionalOpenFlag('O_NOFOLLOW') +
        optionalOpenFlag('O_NONBLOCK')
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
    if (!content) return { kind: 'absent' };
    JSON.parse(content);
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

/**
 * Opens `filePath` to be overwritten in place, creating it if absent. The
 * open refuses a final symlink before it can truncate the link's target, and
 * a file this process may not open is left as it was, where a rename would
 * replace it and lose whatever it held.
 */
function openForOverwriteSync(filePath: string): number {
  return fs.openSync(
    filePath,
    fs.constants.O_WRONLY +
      fs.constants.O_CREAT +
      fs.constants.O_TRUNC +
      optionalOpenFlag('O_NOFOLLOW') +
      optionalOpenFlag('O_NONBLOCK'),
    SECURE_FILE_MODE
  );
}

/**
 * Writes `bytes` through a descriptor from `openForOverwriteSync` only when
 * it is a regular file, never into a FIFO or device, then closes it.
 */
function overwriteOpenedFileSync(
  descriptor: number,
  bytes: string | Buffer
): void {
  try {
    if (!fs.fstatSync(descriptor).isFile()) {
      throw new MetaError('JSON store path is not a regular file');
    }
    // The open's mode applies only when it creates the file.
    fs.fchmodSync(descriptor, SECURE_FILE_MODE);
    fs.writeFileSync(descriptor, bytes);
  } finally {
    fs.closeSync(descriptor);
  }
}

/**
 * Writes `bytes` over the store's backup. A backup failure is logged with
 * the step it stopped at and is not thrown.
 */
export function tryWriteBackupSync(backupPath: string, bytes: Buffer): void {
  let stage = JsonStoreBackupStage.Open;
  try {
    const descriptor = openForOverwriteSync(backupPath);
    stage = JsonStoreBackupStage.Write;
    overwriteOpenedFileSync(descriptor, bytes);
  } catch (error) {
    logWarn('Failed to back up JSON store', {
      code: getErrorCode(error) ?? 'backup-failed',
      stage,
    });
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

  // The side-car's name is this call's alone, so anything at it after a
  // rename that threw is the store this call moved there.
  renameOrConfirmSync(
    storePath,
    sidecarPath,
    () => !isGoneSync(sidecarPath),
    PublishingRename.StoreAside
  );
}

function tryUnlinkAndRecreate<T>(
  storePath: string,
  backupPath: string,
  empty: () => T,
  reason: string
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
    writeNewFileSync(storePath, JSON.stringify(data, null, 2));
    logWarn('Auto-remediated inaccessible store by recreating it', { reason });
    return data;
  } catch (error) {
    logWarn('Failed to recreate inaccessible JSON store', {
      code: getErrorCode(error) ?? 'recreate-failed',
    });
    return null;
  }
}

/**
 * Loads the store, serving its backup when the primary does not load. A load
 * repairs what it finds: it restores the primary from a backup it served, and
 * recreates a store it may not read when no backup loads, unless
 * `throwOnError`. A `readOnly` load never writes, for a reader whose repair
 * could race a writer that holds the store's lock or put back what a clear
 * removed; the next save repairs the store.
 */
export function loadJsonFileWithBackup<T>(
  storePath: string,
  backupPath: string,
  validate: (data: unknown) => data is T,
  empty: () => T,
  options?: { throwOnError?: boolean; readOnly?: boolean }
): T {
  const primary = tryParseJsonFile(
    storePath,
    validate,
    JsonStoreFileRole.Primary
  );
  if (primary.status === 'loaded') {
    lastLoadErrors.set(storePath, null);
    return primary.value;
  }

  const backup = tryParseJsonFile(
    backupPath,
    validate,
    JsonStoreFileRole.Backup
  );
  if (backup.status === 'loaded') {
    if (!options?.readOnly) {
      try {
        overwriteOpenedFileSync(
          openForOverwriteSync(storePath),
          JSON.stringify(backup.value, null, 2)
        );
      } catch (error) {
        logWarn('Failed to restore JSON store from backup', {
          code: getErrorCode(error) ?? 'restore-failed',
        });
      }
    }
    // A primary left unrepaired is served from the backup again on each load.
    if (lastLoadErrors.get(storePath) !== 'backup') {
      lastLoadErrors.set(storePath, 'backup');
      logWarn('Recovered store from backup after primary corruption', {
        reason: `primary ${primary.outcome}`,
      });
    }
    return backup.value;
  }

  // Do not reclassify a stat-able mask as a corrupt or inaccessible store.
  // In particular, never try to unlink/recreate a sandbox's deny-write mask.
  if (primary.status === 'missing' && backup.status === 'missing') {
    lastLoadErrors.set(storePath, null);
    return empty();
  }

  const reason = `primary ${primary.outcome}, backup ${backup.outcome}`;
  if (primary.status !== 'missing') {
    try {
      fs.accessSync(storePath, fs.constants.R_OK);
    } catch (error) {
      if (isPermissionError(error)) {
        if (!options?.throwOnError && !options?.readOnly) {
          const remediated = tryUnlinkAndRecreate(
            storePath,
            backupPath,
            empty,
            reason
          );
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
    logWarn('Failed to load store from primary and backup, returning empty', {
      reason,
    });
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
 * and is not an error even with `throwOnError`: its size is returned.
 * A failed save is recorded on the first failure for its path and error code.
 * With `throwOnError`, it leaves a warning and rethrows; the catching caller
 * owns the exception report. Otherwise it returns undefined and the store
 * reports the exception. Permission failures remain warnings in either case.
 * A successful save returns undefined and resets failure suppression.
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
  const tempPath = tempPathFor(storePath);
  let stage = JsonStoreSaveStage.Serialize;

  try {
    const content = JSON.stringify(store, null, 2);
    if (options?.maxBytes !== undefined) {
      const size = Buffer.byteLength(content, 'utf8');
      if (size > options.maxBytes) return { size };
    }

    stage = JsonStoreSaveStage.Mkdir;
    const dir = path.dirname(storePath);
    if (!fs.existsSync(dir)) {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    stage = JsonStoreSaveStage.TempWrite;
    writeNewFileSync(tempPath, content);

    stage = JsonStoreSaveStage.Snapshot;
    const existing = snapshotExistingStore(
      storePath,
      options?.maxExistingBytes
    );
    stage = JsonStoreSaveStage.Publish;
    // Copying an unreadable store over the backup would put the only copy of
    // its bytes one write away from deletion, so it is moved aside instead.
    if (existing.kind === 'unreadable') {
      stage = JsonStoreSaveStage.Aside;
      preserveUnreadableStore(storePath);
      stage = JsonStoreSaveStage.PublishAfterAside;
    } else if (existing.kind === 'readable') {
      tryWriteBackupSync(backupPath, existing.bytes);
    }

    renameStoreSync(tempPath, storePath, content, PublishingRename.StoreSave);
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
          stage,
        });
      } else if (options?.throwOnError) {
        // Keep a breadcrumb if shutdown or an expired caller discards the error.
        logWarn('Failed to save store (rethrown)', { code: errorKey, stage });
      } else {
        logException(error, 'Failed to save store', { stage });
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
  options?: { throwOnError?: boolean; lock?: FileLockSectionOptions }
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
