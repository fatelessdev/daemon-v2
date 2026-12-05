import { promises as fs } from 'fs';
import os from 'os';
import * as path from 'path';

import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

interface CgroupMemoryFiles {
  /** The controller's directory under `/sys/fs/cgroup`. */
  mount: string;
  limit: string;
  usage: string;
  /** Matches the reclaimable page cache line of the cgroup's `memory.stat`. */
  inactiveFile: RegExp;
}

const CGROUP_V1_MEMORY: CgroupMemoryFiles = {
  mount: 'memory',
  limit: 'memory.limit_in_bytes',
  usage: 'memory.usage_in_bytes',
  // v1's unprefixed `inactive_file` excludes descendant groups; usage does not.
  inactiveFile: /^total_inactive_file (\d+)$/m,
};

const CGROUP_V2_MEMORY: CgroupMemoryFiles = {
  mount: '',
  limit: 'memory.max',
  usage: 'memory.current',
  inactiveFile: /^inactive_file (\d+)$/m,
};

const CGROUP_MEMBERSHIP_PATH = '/proc/self/cgroup';
const CGROUP_MOUNT = '/sys/fs/cgroup';
const MEMINFO_PATH = '/proc/meminfo';

const MEM_AVAILABLE = /^MemAvailable:\s+(\d+) kB$/m;

const V1_MEMORY_MEMBERSHIP = /^\d+:(?:[^:\n]*,)?memory(?:,[^:\n]*)?:(.*)$/m;
const V2_MEMBERSHIP = /^0::(.*)$/m;

function parseCgroupBytes(text: string, file: string): number {
  const trimmed = text.trim();
  if (trimmed === 'max') return Number.POSITIVE_INFINITY;
  if (!/^\d+$/.test(trimmed)) {
    throw new MetaError('Unreadable cgroup memory accounting', { path: file });
  }
  return Number(trimmed);
}

/** Inactive page cache of one cgroup; 0 when `memory.stat` does not report it. */
async function readInactiveFileBytes(
  directory: string,
  files: CgroupMemoryFiles
): Promise<number> {
  let stat: string;
  try {
    stat = await fs.readFile(path.posix.join(directory, 'memory.stat'), 'utf8');
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return 0;
    throw error;
  }
  return Number(files.inactiveFile.exec(stat)?.[1] ?? 0);
}

/**
 * `limit` less the working set (`usage - inactive_file`) of one cgroup, or
 * undefined when it has no memory files. Usage counts page cache the kernel
 * reclaims before it kills, so after any file I/O `limit - usage` alone
 * reports almost no headroom.
 */
async function readCgroupLevelHeadroom(
  directory: string,
  files: CgroupMemoryFiles
): Promise<number | undefined> {
  const limitPath = path.posix.join(directory, files.limit);
  const usagePath = path.posix.join(directory, files.usage);
  let limitText: string;
  let usageText: string;
  let inactiveFile: number;
  try {
    [limitText, usageText, inactiveFile] = await Promise.all([
      fs.readFile(limitPath, 'utf8'),
      fs.readFile(usagePath, 'utf8'),
      readInactiveFileBytes(directory, files),
    ]);
  } catch (error) {
    if (getErrorCode(error) === 'ENOENT') return undefined;
    throw error;
  }
  const limit = parseCgroupBytes(limitText, limitPath);
  const workingSet = Math.max(
    0,
    parseCgroupBytes(usageText, usagePath) - inactiveFile
  );
  return Math.max(0, limit - workingSet);
}

/**
 * Memory the cgroups this process belongs to can still grant: the least
 * limit less working set over its own cgroup and every ancestor, since usage
 * counts every process in a group. A level missing under the mount is
 * skipped: a container without its own cgroup namespace lists its host path
 * but mounts only its own group, at the root. Undefined when no level sets a
 * limit.
 */
async function cgroupHeadroomBytes(): Promise<number | undefined> {
  const membership = await fs.readFile(CGROUP_MEMBERSHIP_PATH, 'utf8');
  // On a hybrid host a v1 memory controller owns memory even though the
  // unified v2 hierarchy is listed too.
  const v1Path = V1_MEMORY_MEMBERSHIP.exec(membership)?.[1];
  const v2Path = V2_MEMBERSHIP.exec(membership)?.[1];
  const files = v1Path === undefined ? CGROUP_V2_MEMORY : CGROUP_V1_MEMORY;
  const cgroupPath = v1Path ?? v2Path;
  if (cgroupPath === undefined) return undefined;

  const mount = path.posix.join(CGROUP_MOUNT, files.mount);
  const segments = cgroupPath.split('/').filter(Boolean);
  let headroom: number | undefined;
  for (let depth = segments.length; depth >= 0; depth -= 1) {
    const level = await readCgroupLevelHeadroom(
      path.posix.join(mount, ...segments.slice(0, depth)),
      files
    );
    if (level !== undefined) {
      headroom = Math.min(headroom ?? Number.POSITIVE_INFINITY, level);
    }
  }
  return headroom === Number.POSITIVE_INFINITY ? undefined : headroom;
}

/**
 * The host's `MemAvailable`: free memory plus the page cache and reclaimable
 * slab the kernel hands out before it swaps or kills. `os.freemem()` reads
 * `MemFree`, which after any file I/O leaves out gigabytes of cache.
 */
async function availableHostBytes(): Promise<number> {
  const kibibytes = MEM_AVAILABLE.exec(
    await fs.readFile(MEMINFO_PATH, 'utf8')
  )?.[1];
  if (kibibytes === undefined) {
    throw new MetaError('Unreadable host memory accounting', {
      path: MEMINFO_PATH,
    });
  }
  return Number(kibibytes) * 1024;
}

async function readOrFallBack<T>(
  read: () => Promise<T>,
  fallBack: () => T,
  source: 'host' | 'cgroup'
): Promise<T> {
  try {
    return await read();
  } catch (error) {
    logWarn('Failed to read memory accounting; using fallback', {
      cause: error,
      source,
    });
    return fallBack();
  }
}

function constrainedHeadroomBytes(): number {
  const limit = process.constrainedMemory();
  return limit > 0
    ? limit - process.memoryUsage.rss()
    : Number.POSITIVE_INFINITY;
}

/**
 * Memory this process can grow into before the OS kills it. Bun's
 * `process.availableMemory()` ignores cgroup limits, and the cgroup's limit
 * is shared with every other process in it, so Linux bounds it by what the
 * cgroup has left (when that cannot be read, by the process's own limit less
 * its RSS) and by the host's available memory (when that cannot be read, by
 * its free memory). macOS reports only never-used pages as free and
 * compresses or swaps before it kills, so its free count does not bound it.
 */
export async function memoryHeadroomBytes(): Promise<number> {
  if (process.platform === 'darwin') return constrainedHeadroomBytes();
  if (process.platform !== 'linux') {
    return Math.min(os.freemem(), constrainedHeadroomBytes());
  }
  const [host, cgroup] = await Promise.all([
    readOrFallBack(availableHostBytes, () => os.freemem(), 'host'),
    readOrFallBack(cgroupHeadroomBytes, () => undefined, 'cgroup'),
  ]);
  return Math.min(host, cgroup ?? constrainedHeadroomBytes());
}
