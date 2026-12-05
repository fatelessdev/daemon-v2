import { readdirSync, readFileSync, type Dirent } from 'node:fs';
import { readdir, readFile, stat as statPath } from 'node:fs/promises';

import { parseProcStat, type ProcessTableEntry } from '@factory/runtime/host';
import { promisePool } from '@factory/utils/promise';

import type {
  MountRecord,
  OpenFileStamp,
  SchedulerSample,
} from '@/perf-engine/types';

/**
 * Linux procfs readers and parsers, shared across the CLI.
 *
 * This module owns mechanism only: enumerating and parsing `/proc`. Policy
 * (which failures invalidate a measurement, which are benign races) stays
 * with the callers.
 */

/**
 * Parses `/proc/<pid>/schedstat`: time on CPU, time waiting on a runqueue,
 * and the timeslice count, all since boot in nanoseconds.
 */
export function parseSchedstat(
  content: string
): { onCpuNs: number; runqueueWaitNs: number; timeslices: number } | undefined {
  const fields = content.trim().split(/\s+/);
  if (fields.length !== 3) return undefined;
  const onCpuNs = Number(fields[0]);
  const runqueueWaitNs = Number(fields[1]);
  const timeslices = Number(fields[2]);
  if (!Number.isSafeInteger(onCpuNs) || onCpuNs < 0) return undefined;
  if (!Number.isSafeInteger(runqueueWaitNs) || runqueueWaitNs < 0) {
    return undefined;
  }
  if (!Number.isSafeInteger(timeslices) || timeslices < 0) return undefined;
  return { onCpuNs, runqueueWaitNs, timeslices };
}

/**
 * Parses the CPU the task last ran on from `/proc/<pid>/stat` content.
 *
 * The processor field sits at position 39 counting `pid` as 1 — the 37th
 * field after the comm's closing `)`, which may contain spaces and
 * parentheses, so fields are located relative to the last `)`.
 */
export function parseProcStatProcessor(content: string): number | undefined {
  const commandEnd = content.lastIndexOf(')');
  if (commandEnd === -1) return undefined;
  const fieldsAfterCommand = content
    .slice(commandEnd + 1)
    .trim()
    .split(/\s+/);
  const processor = Number(fieldsAfterCommand[36]);
  return Number.isSafeInteger(processor) && processor >= 0
    ? processor
    : undefined;
}

// The kernel delimits mountinfo fields with ASCII space; any other byte, CR
// included, is data. A mount's source, between its type and super options,
// can be empty. 9p prints three of its option values unescaped, so one
// holding a space breaks its record, which then matches no shape here.
const MOUNT_RECORD =
  /^(\d+) (\d+) ([^ ]+) ([^ ]+) ([^ ]+) ([^ ]+)(?: [^ ]+)*? - ([^ ]+) [^ ]* ([^ ]+)$/;

/** mountinfo writes space, tab, newline, and backslash as octal escapes. */
function unescapeMountField(field: string): string {
  return field.replace(/\\([0-7]{3})/g, (_, octal: string) =>
    String.fromCharCode(Number.parseInt(octal, 8))
  );
}

/**
 * Decodes one mountinfo record, without its LF; undefined for a line in any
 * other shape.
 */
export function parseMountRecord(line: string): MountRecord | undefined {
  const match = MOUNT_RECORD.exec(line);
  if (match === null) return undefined;
  const [
    ,
    id,
    parent,
    device,
    root,
    mountPoint,
    options,
    fstype,
    superOptions,
  ] = match;
  return {
    id,
    parent,
    device,
    root: unescapeMountField(root),
    mountPoint: unescapeMountField(mountPoint),
    options: options.split(','),
    fstype,
    superOptions: superOptions.split(','),
  };
}

/**
 * Samples where the scheduler last placed a process, from `/proc`.
 *
 * Reads `/proc/<pid>/schedstat`, `/proc/<pid>/stat`, and the last run
 * core's `cpuinfo_max_freq`. The two proc reads are essential: a missing
 * core frequency file (not every kernel exposes per-core cpufreq) only
 * drops `cpuMaxKhz`. Returns `undefined` when a proc read fails —
 * non-Linux kernels have no `/proc`, and an exited pid loses its files —
 * so callers can sample opportunistically beside other accounting.
 */
export function readProcessSchedulerSample(
  pid: number
): SchedulerSample | undefined {
  try {
    const schedstat = parseSchedstat(
      readFileSync(`/proc/${pid}/schedstat`, 'utf8')
    );
    const cpu = parseProcStatProcessor(
      readFileSync(`/proc/${pid}/stat`, 'utf8')
    );
    if (schedstat === undefined || cpu === undefined) return undefined;
    let cpuMaxKhz: number | undefined;
    try {
      const khz = Number(
        readFileSync(
          `/sys/devices/system/cpu/cpu${cpu}/cpufreq/cpuinfo_max_freq`,
          'utf8'
        ).trim()
      );
      if (Number.isSafeInteger(khz) && khz > 0) cpuMaxKhz = khz;
    } catch {
      cpuMaxKhz = undefined;
    }
    return {
      cpu,
      ...(cpuMaxKhz !== undefined && { cpuMaxKhz }),
      onCpuMs: schedstat.onCpuNs / 1e6,
      runqueueWaitMs: schedstat.runqueueWaitNs / 1e6,
      timeslices: schedstat.timeslices,
    };
  } catch {
    return undefined;
  }
}

/**
 * Parses proportional set size from Linux `smaps_rollup` content.
 *
 * Use at the procfs boundary before aggregating process-tree memory.
 */
export function parsePssKb(content: string): number | undefined {
  const match = /^Pss:\s+(\d+)\s+kB\s*$/m.exec(content);
  if (match === null) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * Parses the proportional share of swapped pages from Linux `smaps_rollup`
 * content. PSS excludes swapped pages, so add this to measure total cost.
 */
export function parseSwapPssKb(content: string): number | undefined {
  const match = /^SwapPss:\s+(\d+)\s+kB\s*$/m.exec(content);
  if (match === null) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : undefined;
}

/**
 * Parses resident set size from Linux `/proc/<pid>/status` content:
 * undefined when the task has no `VmRSS` line (no address space).
 */
export function parseVmRssKb(content: string): number | undefined {
  const match = /^VmRSS:\s+(\d+)\s+kB\s*$/m.exec(content);
  if (match === null) return undefined;
  const value = Number(match[1]);
  return Number.isSafeInteger(value) ? value : undefined;
}

/** The pid of every process `/proc` lists; throws when it cannot be read. */
export function listProcessIds(): number[] {
  // Numeric names are process directories. Dirent decoding may lstat an
  // unknown entry after it exits, failing the entire listing with ENOENT.
  return readdirSync('/proc').flatMap((name) =>
    /^\d+$/.test(name) ? [Number(name)] : []
  );
}

/**
 * Captures the identity of `pids` (by default every live process) in one
 * `/proc` pass.
 *
 * Throws when `/proc` itself cannot be enumerated. Individual entries that
 * vanish or refuse reads mid-scan are returned as their read errors, not
 * raised: on any live system foreign processes exit constantly, and which
 * failures matter is the caller's policy.
 */
export function readProcessTable(pids: readonly number[] = listProcessIds()): {
  table: Map<number, ProcessTableEntry>;
  skippedErrors: unknown[];
} {
  const table = new Map<number, ProcessTableEntry>();
  const skippedErrors: unknown[] = [];
  for (const pid of pids) {
    try {
      const parsed = parseProcStat(readFileSync(`/proc/${pid}/stat`, 'utf8'));
      if (parsed !== undefined) table.set(pid, parsed);
    } catch (error) {
      skippedErrors.push(error);
    }
  }
  return { table, skippedErrors };
}

/**
 * Pids belonging to the measured process: the root, its ppid-descendants,
 * and every member of the root's process group.
 *
 * The union matters because a worker that daemonizes reparents to init and
 * disappears from the ppid tree while still holding measured memory; the PTY
 * spawns the root as its process-group leader, so group membership keeps
 * such a worker attributed to the run.
 */
export function measuredProcessPids(
  rootPid: number,
  table: ReadonlyMap<number, ProcessTableEntry>
): number[] {
  const childrenByParent = new Map<number, number[]>();
  for (const [pid, entry] of table) {
    const children = childrenByParent.get(entry.ppid);
    if (children === undefined) {
      childrenByParent.set(entry.ppid, [pid]);
    } else {
      children.push(pid);
    }
  }

  const result: number[] = [];
  const seen = new Set<number>();
  const queue = [rootPid];
  for (let index = 0; index < queue.length; index += 1) {
    const pid = queue[index];
    if (pid === undefined || seen.has(pid)) continue;
    seen.add(pid);
    result.push(pid);
    for (const child of childrenByParent.get(pid) ?? []) queue.push(child);
  }
  for (const [pid, entry] of table) {
    if (entry.pgrp !== rootPid || seen.has(pid)) continue;
    seen.add(pid);
    result.push(pid);
  }
  return result;
}

/** Descriptors `readFilesOpenForWriting` inspects at once. */
const OPEN_FILE_INSPECTION_CONCURRENCY = 64;

/**
 * Whether `readFilesOpenForWriting` can see anything here: only Linux
 * exposes the files a process holds open.
 */
export function canReadFilesOpenForWriting(): boolean {
  return process.platform === 'linux';
}

/**
 * The regular files `pids` hold open for writing, keyed by device and inode
 * so a file held by several processes or descriptors appears once. Pipes,
 * sockets, terminals, and read-only descriptors are left out. Only the first
 * `maxDescriptors` descriptors, in `pids` order and each process's lowest
 * first, are inspected, so a process holding many sockets costs a bounded
 * scan; files behind the cap are missed. A process that exits or refuses
 * inspection mid-scan contributes nothing, and so does every process where
 * there is no `/proc`. A writer that reopens its file for each write is
 * seen only while it holds it open.
 */
export async function readFilesOpenForWriting(
  pids: readonly number[],
  maxDescriptors: number
): Promise<Map<string, OpenFileStamp>> {
  const descriptors: { pid: number; descriptor: number }[] = [];
  for (const pid of pids) {
    const room = maxDescriptors - descriptors.length;
    if (room <= 0) break;
    let listed: number[];
    try {
      listed = (await readdir(`/proc/${pid}/fd`)).map(Number);
    } catch {
      continue;
    }
    // Lowest first, where a redirected stdout or stderr sits; the listing
    // comes back in text order, which puts descriptor 2 after 19999.
    listed.sort((a, b) => a - b);
    for (const descriptor of listed.slice(0, room)) {
      descriptors.push({ pid, descriptor });
    }
  }
  const files = new Map<string, OpenFileStamp>();
  await promisePool(
    descriptors.map(({ pid, descriptor }) => async () => {
      try {
        // Stat through the descriptor: it reaches the open file even after
        // it was renamed or deleted. Statting first spares the fdinfo read
        // for sockets and pipes, most of a server's descriptors.
        const stats = await statPath(`/proc/${pid}/fd/${descriptor}`);
        if (!stats.isFile()) return;
        const flags = /^flags:\s+([0-7]+)$/m.exec(
          await readFile(`/proc/${pid}/fdinfo/${descriptor}`, 'utf8')
        )?.[1];
        // The low two bits are the access mode; 0 is O_RDONLY.
        if (flags === undefined || Number.parseInt(flags, 8) % 4 === 0) return;
        files.set(`${stats.dev}:${stats.ino}`, {
          sizeBytes: stats.size,
          mtimeMs: stats.mtimeMs,
        });
      } catch {
        // The descriptor closed between listing and read.
      }
    }),
    OPEN_FILE_INSPECTION_CONCURRENCY
  );
  return files;
}
/**
 * True when any live process is a direct child of `rootPid` with the given
 * comm name. Comm matching matters: a TUI spawns short-lived
 * helpers (ripgrep indexing) well before its agent worker exists.
 */
export function hasChildProcessNamed(rootPid: number, comm: string): boolean {
  let entries: Dirent[];
  try {
    entries = readdirSync('/proc', { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (!entry.isDirectory() || !/^\d+$/.test(entry.name)) continue;
    try {
      const parsed = parseProcStat(
        readFileSync(`/proc/${entry.name}/stat`, 'utf8')
      );
      if (parsed?.ppid === rootPid && parsed.comm === comm) return true;
    } catch {
      // The process vanished between listing and read.
    }
  }
  return false;
}
