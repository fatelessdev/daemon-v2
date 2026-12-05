import { randomBytes } from 'node:crypto';
import { constants, existsSync, lstatSync } from 'node:fs';
import { mkdir, open, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

import { logWarn } from '@factory/logging';
import { getErrorCode, isDiskFullErrno } from '@factory/utils/errors/errorCode';

import {
  isMissingFileError,
  loadJsonFileWithBackup,
  readRegularFileTextSyncIfExists,
  retryTransientRename,
  saveJsonFileAtomic,
  tryWriteBackupSync,
} from '../../../json-store/src';
import { STATE_FILE_VERSION } from './constants';
import { StateFailureCode, StateUnwritableCause } from './enums';
import { StateUnwritable } from './errors';
import { backupPathFor } from './paths';
import { VersionedFileSchema } from './schema';

import type { StateFileRead } from './types';
import type { BigIntStats } from 'node:fs';
import type { z } from 'zod';

const ABSENT = Symbol('absent');

/**
 * Throws unless the path is missing or there. A file in a folder this
 * process cannot search reads as missing to the store's check for one.
 */
function assertReachable(path: string): void {
  try {
    lstatSync(path);
  } catch (error) {
    if (isMissingFileError(error, path)) return;
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      cause: error,
    });
  }
}

/**
 * O_NONBLOCK keeps a FIFO planted at the path from blocking the open;
 * Windows has no such flag. Read at call time, not at load: suites that mock
 * node:fs without `constants` load this module transitively.
 */
function readFlags(): number {
  const flags: Readonly<Record<string, number | undefined>> = constants;
  // Open flags are distinct bits, so adding them combines them.
  return constants.O_RDONLY + (flags.O_NONBLOCK ?? 0);
}

/** Resolves on a later turn of the event loop, after the I/O that is waiting. */
export function nextTurn(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

/** Writes this process made to each state file, by path; see `stateFileWrites`. */
const writesByPath = new Map<string, number>();

function noteWrite(storePath: string): void {
  writesByPath.set(storePath, (writesByPath.get(storePath) ?? 0) + 1);
}

/** What a state file that is there holds. */
type FoundStateFile<T> = Exclude<StateFileRead<T>, { kind: 'absent' }>;

/** What a parsed state file holds, or undefined when it is not a state file of this schema. */
function classify<T>(
  data: unknown,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>
): FoundStateFile<T> | undefined {
  const versioned = VersionedFileSchema.safeParse(data);
  if (!versioned.success) return undefined;
  if (versioned.data.version > STATE_FILE_VERSION) return { kind: 'newer' };
  const parsed = schema.safeParse(data);
  return parsed.success ? { kind: 'current', value: parsed.data } : undefined;
}

/**
 * Reads a versioned state file for a view, falling back to its backup, and
 * never writes either. A file from a newer Factory is reported as `newer`
 * and never parsed further. When the file or its backup exists and neither
 * can be read, or either cannot be reached, this throws `StateUnwritable`
 * instead of answering with an empty value, because an importer that starts
 * over with an empty ledger fails every later write. An update reads with `readStateFileForUpdate`.
 */
export function readStateFile<T>(
  storePath: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>
): StateFileRead<T> {
  let accepted: { raw: unknown; read: StateFileRead<T> } | undefined;
  const accept = (data: unknown): data is unknown => {
    const read = classify(data, schema);
    if (read === undefined) return false;
    accepted = { raw: data, read };
    return true;
  };

  let loaded: unknown;
  try {
    loaded = loadJsonFileWithBackup<unknown>(
      storePath,
      backupPathFor(storePath),
      accept,
      () => ABSENT,
      { throwOnError: true, readOnly: true }
    );
  } catch (error) {
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      cause: error,
    });
  }
  if (loaded === ABSENT) {
    assertReachable(storePath);
    assertReachable(backupPathFor(storePath));
    return { kind: 'absent' };
  }
  if (accepted === undefined || accepted.raw !== loaded) {
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      code: StateFailureCode.Rejected,
    });
  }
  return accepted.read;
}

/**
 * What the text of a state file holds: a value of this schema, or `newer`
 * for a file from a newer Factory. Text that is not JSON, or not a state
 * file of this schema, throws `StateUnwritable`.
 */
function parseStateFileText<T>(
  text: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>
): FoundStateFile<T> {
  let data: unknown;
  try {
    data = JSON.parse(text.replace(/\0+$/u, ''));
  } catch (error) {
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      cause: error,
      code: StateFailureCode.InvalidJson,
    });
  }
  const read = classify(data, schema);
  if (read === undefined) {
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      code: StateFailureCode.Rejected,
    });
  }
  return read;
}

/**
 * Reads a state file that is about to be updated or deleted: the file
 * itself, never its backup. It is absent only when the file and its backup
 * are both missing, the one case an update may start from an empty value. A
 * file that cannot be read or parsed, or a backup left with no file, throws
 * `StateUnwritable` and changes nothing, so an update never puts an empty
 * value or the backup's older state over what the file held.
 */
export function readStateFileForUpdate<T>(
  storePath: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>
): StateFileRead<T> {
  let text: string | null;
  try {
    text = readRegularFileTextSyncIfExists(storePath);
  } catch (error) {
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      cause: error,
    });
  }
  if (text === null) {
    if (existsSync(backupPathFor(storePath))) {
      throw new StateUnwritable(StateUnwritableCause.Unreadable, {
        code: StateFailureCode.BackupWithoutFile,
      });
    }
    return { kind: 'absent' };
  }
  return parseStateFileText(text, schema);
}

function stampOf(stats: BigIntStats): string {
  return `${stats.ino}:${stats.size}:${stats.mtimeNs}`;
}

/**
 * The state file's inode, size and modification time, as `ledgerFileStamp`
 * gives them for the ledger; undefined when the file is missing or cannot be
 * checked. Every write replaces the file by a rename, so a write changes the
 * stamp.
 */
export async function stateFileStamp(
  storePath: string
): Promise<string | undefined> {
  try {
    return stampOf(await stat(storePath, { bigint: true }));
  } catch (error) {
    if (!isMissingFileError(error, storePath)) {
      logWarn('[ExternalImport] State file could not be checked', {
        code: getErrorCode(error) ?? 'unknown',
      });
    }
    return undefined;
  }
}

/**
 * How many writes this process made to the state file. A cache that keys a
 * file by `stateFileStamp` checks this too: a file replaced twice within one
 * tick of the file system's clock can get back the inode of the copy cached,
 * and then, with the same size, the same stamp.
 */
export function stateFileWrites(storePath: string): number {
  return writesByPath.get(storePath) ?? 0;
}

/**
 * The state file's bytes with their stamp (see `stateFileStamp`), both from
 * one descriptor, without blocking on a FIFO planted at the path; undefined
 * when the file is missing. A file that cannot be read, or is not a regular
 * file, throws `StateUnwritable`.
 */
export async function readStateFileBytes(
  storePath: string
): Promise<{ bytes: Buffer; stamp: string } | undefined> {
  try {
    const handle = await open(storePath, readFlags());
    try {
      const stats = await handle.stat({ bigint: true });
      if (!stats.isFile()) {
        throw new StateUnwritable(StateUnwritableCause.Unreadable, {
          code: StateFailureCode.Rejected,
        });
      }
      return { bytes: await handle.readFile(), stamp: stampOf(stats) };
    } finally {
      await handle.close();
    }
  } catch (error) {
    if (error instanceof StateUnwritable) throw error;
    if (isMissingFileError(error, storePath)) return undefined;
    throw new StateUnwritable(StateUnwritableCause.Unreadable, {
      cause: error,
    });
  }
}

/**
 * Reads the state file itself, never its backup, without blocking, with the
 * stamp of the bytes read (see `stateFileStamp`): text and stamp come from
 * one descriptor, so a write that lands during the read cannot pair one
 * copy's value with another's stamp. Undefined when the file is missing. A
 * file that cannot be read, is not a regular file, or is not a state file of
 * this schema throws `StateUnwritable`.
 */
export async function readStampedStateFile<T>(
  storePath: string,
  schema: z.ZodType<T, z.ZodTypeDef, unknown>
): Promise<{ stamp: string; read: FoundStateFile<T> } | undefined> {
  const file = await readStateFileBytes(storePath);
  if (file === undefined) return undefined;
  return {
    stamp: file.stamp,
    read: parseStateFileText(file.bytes.toString('utf8'), schema),
  };
}

/** Writes a state file atomically with mode 0600, keeping the replaced file as its backup. */
export function writeStateFile(storePath: string, value: unknown): void {
  noteWrite(storePath);
  try {
    saveJsonFileAtomic(storePath, backupPathFor(storePath), value, {
      throwOnError: true,
    });
  } catch (error) {
    throw new StateUnwritable(
      isDiskFullErrno(error)
        ? StateUnwritableCause.DiskFull
        : StateUnwritableCause.WriteFailed,
      { cause: error }
    );
  }
}

/**
 * Writes a state file from `parts` in order, without blocking: a new file
 * of mode 0600 renamed over it. With `backup`, the bytes the file holds,
 * those are first written over its backup, as `writeStateFile` keeps one;
 * without, no backup is kept. With `moveAside`, the file it replaces is
 * first renamed aside under a name of its own, as `saveJsonFileAtomic` does
 * with a store it cannot read. Returns the stamp of the file written (see
 * `stateFileStamp`): a rename keeps the inode, size and modification time.
 */
export async function writeStateFileParts(
  storePath: string,
  parts: Iterable<string | Uint8Array>,
  options: { moveAside?: boolean; backup?: Buffer } = {}
): Promise<string> {
  const tempPath = `${storePath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
  noteWrite(storePath);
  try {
    await mkdir(dirname(storePath), { recursive: true, mode: 0o700 });
    await writeFile(tempPath, parts, { mode: 0o600, flag: 'wx' });
    const stamp = stampOf(await stat(tempPath, { bigint: true }));
    if (options.backup) {
      tryWriteBackupSync(backupPathFor(storePath), options.backup);
    }
    if (options.moveAside) {
      const aside = `${storePath}.unreadable.${Date.now().toString(36)}-${randomBytes(4).toString('hex')}`;
      await rename(storePath, aside).catch((error: unknown) => {
        if (getErrorCode(error) !== 'ENOENT') throw error;
      });
    }
    await retryTransientRename(() => rename(tempPath, storePath));
    return stamp;
  } catch (error) {
    await unlink(tempPath).catch((cleanupError: unknown) => {
      if (getErrorCode(cleanupError) !== 'ENOENT') {
        logWarn('External import state temporary file was not removed', {
          code: getErrorCode(cleanupError) ?? 'unknown',
        });
      }
    });
    throw new StateUnwritable(
      isDiskFullErrno(error)
        ? StateUnwritableCause.DiskFull
        : StateUnwritableCause.WriteFailed,
      { cause: error }
    );
  }
}
