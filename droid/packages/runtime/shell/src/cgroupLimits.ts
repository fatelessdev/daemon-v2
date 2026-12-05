import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';

import { logWarn } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import {
  cgroupLevels,
  controllerCgroup,
  isControllerMount,
  locateCgroupDirectory,
  reachableMounts,
} from './cgroupHierarchy';
import { CGROUP_MEMBERSHIP_LINE, MOUNTINFO_LINE } from './constants';
import { CgroupVersion } from './enums';
import { getWorkloadCgroupDir } from './workloadIsolation';

import type { CgroupLimits } from './types';

/**
 * A cgroup file that is not there, that this user may not read, or whose
 * cgroup was removed after it was found. Any other failure is unexpected.
 */
const ABSENT_FILE_CODES: ReadonlySet<string> = new Set([
  'ENOENT',
  'ENOTDIR',
  'ENODEV',
  'EACCES',
  'EPERM',
]);

async function readCgroupFile(file: string): Promise<string | undefined> {
  try {
    return await readFile(file, 'utf8');
  } catch (error) {
    const code = getErrorCode(error);
    if (code === undefined) throw error;
    if (!ABSENT_FILE_CODES.has(code))
      logWarn('Cgroup limit file unreadable', {
        source: path.posix.basename(file),
        reason: code,
      });
    return undefined;
  }
}

const readAt = (directory: string, file: string) =>
  readCgroupFile(path.posix.join(directory, file));

// The kernel writes no integer wider than u64's 20 digits.
const COUNT = /^\d{1,20}$/;

/** A kernel count; `max`, v1's `-1`, and anything else set no limit. */
function parseCount(text: string | undefined): number | undefined {
  const value = text?.trim();
  return value !== undefined && COUNT.test(value) ? Number(value) : undefined;
}

/** CPUs a CFS quota allows per period, rounded up. */
function parseCpuQuota(
  quota: string | undefined,
  period: string | undefined
): number | undefined {
  const quotaUs = parseCount(quota);
  const periodUs = parseCount(period);
  return quotaUs !== undefined &&
    periodUs !== undefined &&
    quotaUs > 0 &&
    periodUs > 0
    ? Math.ceil(quotaUs / periodUs)
    : undefined;
}

/** CPUs in a Linux cpulist such as `0-3,8`. */
function parseCpuList(text: string | undefined): number | undefined {
  const value = text?.trim();
  if (!value) return undefined;
  let count = 0;
  for (const part of value.split(',')) {
    const match = /^(\d+)(?:-(\d+))?$/.exec(part);
    if (!match) return undefined;
    const start = Number(match[1]);
    const end = match[2] === undefined ? start : Number(match[2]);
    if (end < start) return undefined;
    count += end - start + 1;
  }
  return count;
}

function tightest(
  values: ReadonlyArray<number | undefined>
): number | undefined {
  const caps = values.filter((value) => value !== undefined);
  return caps.length > 0 ? Math.min(...caps) : undefined;
}

/** The first of `files` readable at the innermost level that has one. */
async function nearest(
  levels: readonly string[],
  files: readonly string[]
): Promise<string | undefined> {
  for (const directory of levels)
    for (const file of files) {
      const text = await readAt(directory, file);
      if (text !== undefined) return text;
    }
  return undefined;
}

const HIERARCHICAL_MEMORY_LIMIT = /^hierarchical_memory_limit (\d+)$/m;

type LevelsReader = (levels: readonly string[]) => Promise<number | undefined>;

/**
 * How each controller's limit reads in each hierarchy version, over a
 * cgroup's directories, innermost first.
 * - Quotas and memory caps bind at every level, so the tightest one counts.
 *   v1 memory can turn hierarchy off (`memory.use_hierarchy=0`), so there the
 *   kernel's own `hierarchical_memory_limit` counts when it reports one.
 * - Effective cpusets do not nest: a v2 child partition takes its CPUs out of
 *   its parent's mask, and v1 hotplug can widen an effective mask past
 *   `cpuset.cpus`. Only the innermost effective mask counts.
 */
const CONTROLLER_LIMITS: ReadonlyArray<{
  controller: string;
  kind: keyof CgroupLimits;
  read: Record<CgroupVersion, LevelsReader>;
}> = [
  {
    controller: 'memory',
    kind: 'memoryBytes',
    read: {
      [CgroupVersion.V2]: async (levels) =>
        tightest(
          await Promise.all(
            levels.map(async (dir) =>
              parseCount(await readAt(dir, 'memory.max'))
            )
          )
        ),
      [CgroupVersion.V1]: async (levels) => {
        const stat = await nearest(levels, ['memory.stat']);
        const hierarchical = stat && HIERARCHICAL_MEMORY_LIMIT.exec(stat)?.[1];
        if (hierarchical) return parseCount(hierarchical);
        return tightest(
          await Promise.all(
            levels.map(async (dir) =>
              parseCount(await readAt(dir, 'memory.limit_in_bytes'))
            )
          )
        );
      },
    },
  },
  {
    controller: 'cpu',
    kind: 'cpus',
    read: {
      [CgroupVersion.V2]: async (levels) =>
        tightest(
          await Promise.all(
            levels.map(async (dir) => {
              const [quota, period] = ((await readAt(dir, 'cpu.max')) ?? '')
                .trim()
                .split(/\s+/);
              return parseCpuQuota(quota, period);
            })
          )
        ),
      [CgroupVersion.V1]: async (levels) =>
        tightest(
          await Promise.all(
            levels.map(async (dir) => {
              const [quota, period] = await Promise.all([
                readAt(dir, 'cpu.cfs_quota_us'),
                readAt(dir, 'cpu.cfs_period_us'),
              ]);
              return parseCpuQuota(quota, period);
            })
          )
        ),
    },
  },
  {
    controller: 'cpuset',
    kind: 'cpus',
    read: {
      [CgroupVersion.V2]: async (levels) =>
        parseCpuList(await nearest(levels, ['cpuset.cpus.effective'])),
      [CgroupVersion.V1]: async (levels) =>
        parseCpuList(
          await nearest(levels, ['cpuset.effective_cpus', 'cpuset.cpus'])
        ),
    },
  },
];

function records(text: string, shape: RegExp): RegExpExecArray[] {
  return text.split('\n').flatMap((line) => {
    const match = shape.exec(line);
    return match === null ? [] : [match];
  });
}

/** The routed workload cgroup as the kernel resolves it, links followed. */
async function routedDirectory(): Promise<string | undefined> {
  const directory = getWorkloadCgroupDir();
  if (directory === undefined) return undefined;
  try {
    return await realpath(directory);
  } catch (error) {
    if (getErrorCode(error) !== undefined) return undefined;
    throw error;
  }
}

/**
 * The tightest CPU and memory caps on the cgroups tool commands run in.
 * A routed workload cgroup replaces this process's cgroup only in the
 * hierarchy it belongs to: joining it moves a shell there alone, so every
 * other controller keeps the cgroup tools inherit. Each hierarchy is read
 * through its mounts in `/proc/self/mountinfo`. A kind nothing caps, and
 * every kind off Linux, is `undefined`.
 */
export async function readWorkloadCgroupLimits(): Promise<CgroupLimits> {
  if (process.platform !== 'linux')
    return { cpus: undefined, memoryBytes: undefined };
  const [membership, mountinfo, routed] = await Promise.all([
    readCgroupFile('/proc/self/cgroup'),
    readCgroupFile('/proc/self/mountinfo'),
    routedDirectory(),
  ]);
  if (membership === undefined || mountinfo === undefined)
    return { cpus: undefined, memoryBytes: undefined };
  const memberships = records(membership, CGROUP_MEMBERSHIP_LINE);
  const mounts = reachableMounts(records(mountinfo, MOUNTINFO_LINE));
  const target =
    routed === undefined ? undefined : locateCgroupDirectory(routed, mounts);

  const caps = await Promise.all(
    CONTROLLER_LIMITS.map(async ({ controller, kind, read }) => {
      const own = controllerCgroup(memberships, controller);
      if (own === undefined) return { kind, value: undefined };
      const controllerMounts = mounts.filter((mount) =>
        isControllerMount(mount, own.version, controller)
      );
      const routedHere =
        target !== undefined && controllerMounts.includes(target.mount);
      // Read the routed cgroup through the mount it was named in first.
      const { levels } = routedHere
        ? cgroupLevels(target.path, [
            target.mount,
            ...controllerMounts.filter((mount) => mount !== target.mount),
          ])
        : cgroupLevels(own.path, controllerMounts);
      return {
        kind,
        value: await read[own.version](
          levels.map(([, directory]) => directory)
        ),
      };
    })
  );
  const limitOf = (kind: keyof CgroupLimits) =>
    tightest(caps.filter((cap) => cap.kind === kind).map((cap) => cap.value));
  return { cpus: limitOf('cpus'), memoryBytes: limitOf('memoryBytes') };
}
