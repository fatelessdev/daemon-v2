/**
 * File permission utilities for securing sensitive CLI data.
 *
 * Sets restrictive permissions on configuration files, auth tokens,
 * session data, and other sensitive information to prevent unauthorized access.
 */

import * as fs from 'fs';
import { join } from 'path';
import { promisify } from 'util';

import { logException, logInfo, logWarnOnce } from '@factory/logging';
import { getFactoryHome } from '@factory/runtime/cli/home';
import { getFactoryDirName } from '@factory/utils/environment';
import { getErrorCode, getErrorKind } from '@factory/utils/errors/errorCode';

import { getSudoUser } from '@/environment';
import { getOwnedProcessHost } from '@/runtime/agent/OwnedProcessHost';
import { deferStartupWarning } from '@/utils/startupTrace';

// Create chmodAsync only if fs.chmod exists (might not exist in test mocks)
const chmodAsync = fs.chmod ? promisify(fs.chmod) : async () => {};

// Permission constants
const SECURE_FILE_MODE = 0o600; // rw------- (owner read/write only)
const SECURE_DIRECTORY_MODE = 0o700; // rwx------ (owner read/write/execute only)

/**
 * Sets secure permissions on a file (600 - owner read/write only).
 */
export async function setSecureFilePermissions(path: string): Promise<void> {
  try {
    await chmodAsync(path, SECURE_FILE_MODE);
  } catch (error) {
    logException(error, '[Security] Failed to set file permissions (async)', {
      path,
    });
    // Don't throw - we don't want to break functionality due to permission issues
  }
}

/**
 * Sets secure permissions on a directory (700 - owner read/write/execute only).
 */
async function setSecureDirectoryPermissions(path: string): Promise<void> {
  try {
    await chmodAsync(path, SECURE_DIRECTORY_MODE);
  } catch (error) {
    logException(
      error,
      '[Security] Failed to set directory permissions (async)',
      {
        path,
      }
    );
    // Don't throw - we don't want to break functionality due to permission issues
  }
}

/**
 * Synchronously sets secure permissions on a file (600 - owner read/write only).
 */
export function setSecureFilePermissionsSync(path: string): void {
  try {
    if (fs.chmodSync) {
      fs.chmodSync(path, SECURE_FILE_MODE);
    }
  } catch (error) {
    logException(error, '[Security] Failed to set file permissions (sync)', {
      path,
    });
    // Don't throw - we don't want to break functionality due to permission issues
  }
}

/**
 * Synchronously sets secure permissions on a directory (700 - owner read/write/execute only).
 */
export function setSecureDirectoryPermissionsSync(path: string): void {
  try {
    if (fs.chmodSync) {
      fs.chmodSync(path, SECURE_DIRECTORY_MODE);
    }
  } catch (error) {
    logException(
      error,
      '[Security] Failed to set directory permissions (sync)',
      {
        path,
      }
    );
    // Don't throw - we don't want to break functionality due to permission issues
  }
}

/**
 * Ensures all Factory CLI files and directories have secure permissions.
 * This should be called on startup to fix permissions for existing installations.
 * Runs silently and logs warnings if permissions can't be set.
 */
export async function ensureAllSecurePermissions(): Promise<void> {
  const { promises: fsPromises } = await import('fs');
  const path = await import('path');

  const factoryDir = path.join(getFactoryHome(), getFactoryDirName());

  // Check if .factory exists
  try {
    await fsPromises.access(factoryDir);
  } catch {
    // Directory doesn't exist yet, nothing to fix
    return;
  }

  try {
    // Fix directory permissions
    await setSecureDirectoryPermissions(factoryDir);

    // Fix subdirectory permissions
    const subdirs = ['sessions', 'updates', 'logs', 'droids', 'state'];
    for (const subdir of subdirs) {
      const subdirPath = path.join(factoryDir, subdir);
      try {
        await fsPromises.access(subdirPath);
        await setSecureDirectoryPermissions(subdirPath);
      } catch {
        // Subdirectory doesn't exist, skip
      }
    }

    // Fix file permissions for root-level files
    const rootFiles = ['auth.json', 'config.json', 'mcp.json', 'settings.json'];

    for (const file of rootFiles) {
      const filePath = path.join(factoryDir, file);
      try {
        await fsPromises.access(filePath);
        await setSecureFilePermissions(filePath);
      } catch {
        // File doesn't exist, skip
      }
    }

    // Fix session files
    const sessionsDir = path.join(factoryDir, 'sessions');
    try {
      const files = await fsPromises.readdir(sessionsDir);
      for (const file of files) {
        if (file.endsWith('.jsonl') || file.endsWith('.settings.json')) {
          const filePath = path.join(sessionsDir, file);
          await setSecureFilePermissions(filePath);
        }
      }
    } catch {
      // Sessions directory doesn't exist or can't be read, skip
    }

    // Fix droid files
    const droidsDir = path.join(factoryDir, 'droids');
    try {
      const files = await fsPromises.readdir(droidsDir);
      for (const file of files) {
        if (file.endsWith('.json')) {
          const filePath = path.join(droidsDir, file);
          await setSecureFilePermissions(filePath);
        }
      }
    } catch {
      // Droids directory doesn't exist or can't be read, skip
    }

    logInfo('[Security] File permissions secured on startup');
  } catch (error) {
    logException(error, '[Security] Could not fully secure file permissions');
  }
}

type Account = { readonly uid: number; readonly gid: number };

/**
 * How long before the process started an entry may have been created and
 * still count as this run's: HFS+ stores whole seconds and FAT even ones.
 */
const TIMESTAMP_GRANULARITY_MS = 2_000;

const CHOWN_FAILED_KEY = 'sudo-ownership-chown-failed';
const CHOWN_FAILED_MESSAGE = 'Could not give a file back to the sudo user';

/** The tree moved under the walk, so no name can be trusted any more. */
class WalkedTreeMovedError extends Error {
  constructor() {
    super('The Factory directory moved while its ownership was handed back');
    this.name = 'WalkedTreeMovedError';
  }
}

function isSameEntry(a: Readonly<fs.Stats>, b: Readonly<fs.Stats>): boolean {
  return a.dev === b.dev && a.ino === b.ino;
}

/**
 * Whether root created this file or directory since `sinceMs`, and it has no
 * other name. Birth time rather than ctime, because
 * {@link ensureAllSecurePermissions} chmods files an earlier run left, which
 * moves their ctime but not their birth time. A second link is refused
 * because its other name can be one the account gave to a file of root's
 * outside the Factory directory.
 */
function isCreatedByRootSince(
  stat: Readonly<fs.Stats>,
  sinceMs: number
): boolean {
  return (
    stat.uid === 0 &&
    stat.birthtimeMs >= sinceMs &&
    (stat.isDirectory() || (stat.isFile() && stat.nlink === 1))
  );
}

/**
 * Chown `name` to `owner` if it is still the entry `inspected` describes and
 * root still created it since `sinceMs`. The chown goes through a descriptor
 * opened without following a symlink or waiting on a FIFO, and checked
 * against `inspected`, so a name replaced after it was inspected, by a
 * symlink, a FIFO or a link to another file, is left alone.
 */
function chownIfCreatedByRoot(
  name: string,
  inspected: Readonly<fs.Stats>,
  owner: Account,
  sinceMs: number
): void {
  const { O_RDONLY, O_NOFOLLOW, O_NONBLOCK } = fs.constants;
  const fd = fs.openSync(name, O_RDONLY + O_NOFOLLOW + O_NONBLOCK);
  try {
    const opened = fs.fstatSync(fd);
    if (
      isSameEntry(opened, inspected) &&
      isCreatedByRootSince(opened, sinceMs)
    ) {
      fs.fchownSync(fd, owner.uid, owner.gid);
    }
  } finally {
    fs.closeSync(fd);
  }
}

/**
 * Make `name` the working directory, provided it is the directory `expected`
 * describes. This moves the OS process itself, not an agent: the walk runs
 * at exit, inside the Factory directory, and puts the process back where it
 * was, so no checkout is entered or left and nothing is held.
 */
function enterDirectory(name: string, expected: Readonly<fs.Stats>): void {
  getOwnedProcessHost().moveProcess(name);
  if (!isSameEntry(fs.lstatSync('.'), expected)) {
    throw new WalkedTreeMovedError();
  }
}

/**
 * Chown to `owner` what root created in the working directory since
 * `sinceMs`, children before the directory they are in, so while a
 * directory's entries are walked it is still root's.
 *
 * Each name is resolved in the working directory, which the walk enters and
 * leaves by identity: renaming or replacing a directory above it cannot send
 * the walk elsewhere, and a step that does not land where it expects stops
 * the walk. Creating or renaming an entry changes its directory's ctime, so
 * in a directory unchanged since `sinceMs` the entries are still listed but
 * only the subdirectories are inspected and entered.
 */
function chownCreatedInWorkingDirectory(
  here: Readonly<fs.Stats>,
  owner: Account,
  sinceMs: number
): void {
  const entriesChanged = here.ctimeMs >= sinceMs;
  for (const entry of fs.readdirSync('.', { withFileTypes: true })) {
    if (!entry.isDirectory() && !entriesChanged) continue;
    try {
      const stat = fs.lstatSync(entry.name, { throwIfNoEntry: false });
      if (stat?.isDirectory()) {
        enterDirectory(entry.name, stat);
        try {
          chownCreatedInWorkingDirectory(stat, owner, sinceMs);
        } finally {
          enterDirectory('..', here);
        }
      }
      if (stat !== undefined && isCreatedByRootSince(stat, sinceMs)) {
        chownIfCreatedByRoot(entry.name, stat, owner, sinceMs);
      }
    } catch (error) {
      if (error instanceof WalkedTreeMovedError) throw error;
      // An entry the run's last writers removed in the meantime needs nothing.
      if (getErrorCode(error) !== 'ENOENT') {
        logWarnOnce(CHOWN_FAILED_KEY, CHOWN_FAILED_MESSAGE, {
          reason: getErrorKind(error),
        });
      }
    }
  }
}

/**
 * Chown to `owner` what root created in `factoryDir` since `sinceMs`, the
 * directory itself included. A Factory directory that is a symlink is not
 * followed. The working directory is restored afterwards.
 */
function chownCreatedInFactoryDirectory(
  factoryDir: string,
  owner: Account,
  sinceMs: number
): void {
  const stat = fs.lstatSync(factoryDir, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  const host = getOwnedProcessHost();
  const origin = host.cwd();
  try {
    enterDirectory(factoryDir, stat);
    chownCreatedInWorkingDirectory(stat, owner, sinceMs);
  } finally {
    host.moveProcess(origin);
  }
  if (isCreatedByRootSince(stat, sinceMs)) {
    chownIfCreatedByRoot(factoryDir, stat, owner, sinceMs);
  }
}

/**
 * When root runs this process for another account, give that account the
 * files the run creates in its Factory directory, at exit.
 *
 * `sudo droid` keeps the invoking account's `HOME` on macOS, so what the run
 * creates under `~/.factory` (transcripts, settings, logs, the session index
 * and the `-wal` and `-shm` SQLite opens beside it) would stay root's, and
 * the account's own later runs could no longer write to it. At exit because
 * files appear for as long as the run lasts, the shutdown's own included. A
 * home the account does not own, such as `/root` where sudo resets `HOME`, is
 * left alone. A failure is warned about on a best-effort basis: during `exit`
 * only synchronous work runs, and the CLI's telemetry sink sends later.
 *
 * Such a run is also reported once, with whether that account owns the home,
 * so sudo runs and the ones that would leave root's files behind can be
 * counted. The report waits for startup to settle, because no log sink is
 * installed this early.
 */
export function chownToSudoUserOnExit(
  startedAtMs: number = performance.timeOrigin
): void {
  if (process.geteuid?.() !== 0) return;
  const sudoUser = getSudoUser();
  if (sudoUser === undefined) return;
  deferStartupWarning((warn) =>
    warn('[Security] Running as root for the account that ran sudo', {
      state:
        fs.statSync(getFactoryHome(), { throwIfNoEntry: false })?.uid ===
        sudoUser.uid
          ? 'sudo-user-owns-home'
          : 'sudo-user-does-not-own-home',
    })
  );
  const handBack = (): void => {
    try {
      const home = getFactoryHome();
      // A home that does not exist has nothing to hand back.
      if (fs.statSync(home, { throwIfNoEntry: false })?.uid !== sudoUser.uid) {
        return;
      }
      chownCreatedInFactoryDirectory(
        join(home, getFactoryDirName()),
        sudoUser,
        startedAtMs - TIMESTAMP_GRANULARITY_MS
      );
    } catch (error) {
      logWarnOnce(CHOWN_FAILED_KEY, CHOWN_FAILED_MESSAGE, {
        reason: getErrorKind(error),
      });
    }
  };
  process.once('exit', handBack);
  // Exit listeners run in the order they were added, and ones added later,
  // such as the profiler's last flush or the session index's close, can still
  // create files. So this one moves back to the end after each addition; the
  // addition itself has not landed yet when `newListener` fires.
  process.on('newListener', (event, listener) => {
    if (event !== 'exit' || listener === handBack) return;
    queueMicrotask(() => {
      if (!process.listeners('exit').includes(handBack)) return;
      process.removeListener('exit', handBack);
      process.once('exit', handBack);
    });
  });
}
