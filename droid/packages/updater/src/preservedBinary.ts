import { randomBytes } from 'crypto';
import fsSync, { promises as fs, rmSync } from 'fs';
import * as os from 'os';
import * as path from 'path';

import { UpdatePlatform } from '@factory/common/updater';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import { PreservedBinaryResult } from './enums';
import {
  getFactoryDroidBinaryOverride,
  setFactoryDroidBinaryOverride,
} from './environment';
import { retryWhileLocked } from './utils/windowsRetry';

import type { PreservedBinary } from './types';

const SWAP_FILE_PATTERN = /^(old|next)-(\d+)(?:-(\d+))?$/;

const LEGACY_PRESERVED_DIR_PREFIX = 'droid-preserved-';
const LEGACY_PRESERVED_DIR_MAX_AGE_MS = 24 * 60 * 60 * 1000;

const preservedLinks = new Set<string>();

function removePreservedLinks(): void {
  for (const link of preservedLinks) {
    try {
      rmSync(link, { force: true });
    } catch (error) {
      // A leftover link is swept by the next startup once this pid is gone.
      logWarn('Failed to remove preserved droid binary', {
        path: link,
        cause: error,
      });
    }
  }
}

/**
 * Whether `.old-<pid>-<suffix>` names its writer's start time rather than the
 * preserve time. The writer and the sweep both ask the host, so a file is
 * always read the way it was written.
 */
function suffixIsStartTime(): boolean {
  return process.platform === 'linux';
}

/**
 * When `pid` started, in clock ticks since boot: field 22 of
 * /proc/<pid>/stat. The command name before it may hold spaces and parens.
 */
async function readLinuxStartTicks(pid: number): Promise<string> {
  const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
  const ticks = stat.slice(stat.lastIndexOf(')') + 2).split(' ')[19];
  if (ticks === undefined || !/^\d+$/.test(ticks)) {
    throw new MetaError('Unreadable process start time', { pid });
  }
  return ticks;
}

/**
 * Where this process keeps its own binary across an install-time swap. On
 * Linux the suffix is this process's start time, so the sweep can tell it
 * from a later process with the same pid: a container restart hands the
 * same pid to each new droid. Elsewhere it is the preserve time, which keeps
 * names unique: Windows cannot rename onto an earlier `.old-` file that a
 * process from an older version still maps, and pids are reused quickly
 * there. A pid reused on macOS or Windows names an unrelated process, so
 * the file is swept once that process exits.
 */
async function getPreservedBinaryPath(): Promise<string> {
  const suffix = suffixIsStartTime()
    ? await readLinuxStartTicks(process.pid)
    : Date.now();
  return `${process.execPath}.old-${process.pid}-${suffix}`;
}

/** Where this process writes the binary it is about to install. */
export function getNextBinaryPath(): string {
  return `${process.execPath}.next-${process.pid}`;
}

/**
 * A fresh, unguessable `<exe>.<kind>-<pid>-<n>` name. It matches
 * SWAP_FILE_PATTERN, so the startup sweep deletes a leaked one.
 */
function uniqueSwapPath(kind: 'old' | 'next'): string {
  const suffix = randomBytes(8).readBigUInt64BE();
  return `${process.execPath}.${kind}-${process.pid}-${suffix}`;
}

/**
 * A file name for one install-directory write probe. It never equals
 * getNextBinaryPath, which another update in this process may be staging.
 */
export function getWriteProbePath(): string {
  return uniqueSwapPath('next');
}

/**
 * Keep the running binary at `<exe>.old-<pid>-<suffix>` and point FACTORY_DROID_BINARY
 * at it, so the child processes this session spawns after the swap
 * (subagents, daemon, exec runners) stay on its version. An existing
 * FACTORY_DROID_BINARY (a wrapper's explicit override, or this process's
 * earlier swap) keeps winning.
 *
 * A hard link leaves the executable itself in place, so preserving never
 * makes it disappear, and Windows links a running image like any other
 * file. The link is removed on exit; one a running Windows image keeps is
 * swept by a later startup.
 */
export async function preserveCurrentBinary(): Promise<PreservedBinary> {
  const executablePath = process.execPath;
  if (getFactoryDroidBinaryOverride()) {
    return { result: PreservedBinaryResult.Skipped };
  }
  let preservedPath: string;
  try {
    preservedPath = await getPreservedBinaryPath();
    await fs.link(executablePath, preservedPath);
  } catch (error) {
    logWarn(
      'Failed to preserve current droid binary; child processes may use new version',
      { cause: error }
    );
    return { result: PreservedBinaryResult.Failed };
  }
  if (preservedLinks.size === 0) process.once('exit', removePreservedLinks);
  preservedLinks.add(preservedPath);
  setFactoryDroidBinaryOverride(preservedPath);
  logInfo('Preserved current droid binary for in-flight child processes', {
    path: preservedPath,
  });
  return { result: PreservedBinaryResult.Preserved, path: preservedPath };
}

/**
 * Put the staged binary at the executable path. POSIX renames it over the
 * executable, atomically.
 *
 * Windows cannot replace a running image, only rename it, so the image
 * moves aside and the staged binary is linked into its name in one
 * synchronous step: the executable is missing only between those two calls,
 * never across an await. A link, unlike a rename, is not refused while
 * another process (an antivirus scanner) holds the staged file open without
 * sharing delete access. A failed placement moves the image back before the
 * error propagates, so only moving the image aside is retried through
 * locks, while the executable is still in place.
 */
export async function replaceCurrentBinary(
  nextPath: string,
  platform: UpdatePlatform
): Promise<void> {
  const executablePath = process.execPath;
  if (platform !== UpdatePlatform.Windows) {
    await fs.rename(nextPath, executablePath);
    return;
  }
  const asidePath = uniqueSwapPath('old');
  await retryWhileLocked(() => {
    fsSync.renameSync(executablePath, asidePath);
    try {
      try {
        fsSync.linkSync(nextPath, executablePath);
      } catch (linkError) {
        // Filesystems without hard links (FAT, exFAT).
        logWarn('Failed to link the staged binary; renaming it instead', {
          path: nextPath,
          cause: linkError,
        });
        fsSync.renameSync(nextPath, executablePath);
      }
    } catch (error) {
      try {
        fsSync.renameSync(asidePath, executablePath);
      } catch (restoreError) {
        throw new MetaError(
          'Failed to restore the executable after a failed swap',
          {
            path: asidePath,
            targetPath: executablePath,
            cause: restoreError,
          }
        );
      }
      throw error;
    }
  });
}

/**
 * Whether the process that wrote a swap file may still be running. Signal 0
 * fails with ESRCH when no process holds the pid and with EPERM when a
 * process this user cannot signal does: a service, another user's, or an
 * elevated one. It may be the writer, so its files stay until it
 * exits, and keeping them is routine, not worth a warning on every startup.
 * A Linux `.old-` file also names its writer's start time, which a live
 * process that reuses the pid does not share; only a process this user may
 * signal has a /proc entry to compare, since hidepid hides the others.
 */
async function isSwapFileWriterAlive([
  ,
  kind,
  pid,
  suffix,
]: RegExpExecArray): Promise<boolean> {
  const writerPid = Number(pid);
  try {
    process.kill(writerPid, 0);
  } catch (error) {
    const code = getErrorCode(error);
    if (code === 'ESRCH') return false;
    if (code === 'EPERM') return true;
    throw error;
  }
  if (kind !== 'old' || suffix === undefined || !suffixIsStartTime()) {
    return true;
  }
  try {
    return (await readLinuxStartTicks(writerPid)) === suffix;
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return false;
    throw error;
  }
}

/**
 * Whether `<exe>.<suffix>` is a swap file nothing can still need. A bare
 * `<exe>.old` is the backup that updaters before the install-time swap left
 * when applying a pending update; no process writes it anymore.
 */
async function isStaleSwapFile(suffix: string): Promise<boolean> {
  if (suffix === 'old') return true;
  const swapFile = SWAP_FILE_PATTERN.exec(suffix);
  return swapFile !== null && !(await isSwapFileWriterAlive(swapFile));
}

async function removeStaleSwapFiles(): Promise<void> {
  const executablePath = process.execPath;
  const directory = path.dirname(executablePath);
  const prefix = `${path.basename(executablePath)}.`;
  const entries = await fs.readdir(directory);
  await Promise.all(
    entries.map(async (name) => {
      if (
        !name.startsWith(prefix) ||
        !(await isStaleSwapFile(name.slice(prefix.length)))
      ) {
        return;
      }
      const stalePath = path.join(directory, name);
      try {
        await fs.unlink(stalePath);
      } catch (error) {
        const code = getErrorCode(error);
        if (
          process.platform === 'win32' &&
          (code === 'EPERM' || code === 'EBUSY')
        ) {
          logInfo('Deferred deleting stale droid binary to a later startup', {
            path: stalePath,
            code,
          });
          return;
        }
        logWarn('Failed to delete stale droid binary', {
          path: stalePath,
          cause: error,
        });
      }
    })
  );
}

/**
 * Earlier updaters copied the binary into `os.tmpdir()/droid-preserved-*`.
 * A process from such a version may still spawn children from its copy, so
 * only copies older than a day go, as that version's own sweep did.
 */
async function removeLegacyPreservedDirectories(): Promise<void> {
  const tmp = os.tmpdir();
  const entries = await fs.readdir(tmp);
  const now = Date.now();
  await Promise.all(
    entries
      .filter((name) => name.startsWith(LEGACY_PRESERVED_DIR_PREFIX))
      .map(async (name) => {
        const directory = path.join(tmp, name);
        try {
          const { mtimeMs } = await fs.stat(directory);
          if (now - mtimeMs > LEGACY_PRESERVED_DIR_MAX_AGE_MS) {
            await fs.rm(directory, { recursive: true, force: true });
          }
        } catch (error) {
          logWarn('Failed to delete legacy preserved droid binary', {
            path: directory,
            cause: error,
          });
        }
      })
  );
}

/**
 * Delete swap files whose writer is gone: `<exe>.old-<pid>[-<suffix>]`,
 * `<exe>.next-<pid>[-<n>]` and a bare `<exe>.old`, plus day-old legacy
 * copies in the temp directory. A Windows image that is still running
 * refuses deletion, which doubles as a liveness check for reused pids.
 */
export async function cleanupStalePreservedBinaries(): Promise<void> {
  await Promise.all([
    removeStaleSwapFiles(),
    removeLegacyPreservedDirectories(),
  ]);
}
