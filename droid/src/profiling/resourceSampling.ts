import { readFileSync, readdirSync } from 'node:fs';

import { logException } from '@factory/logging';

import type { ResourceSample } from '@/profiling/types';
import {
  clearPerformanceAndHintGC,
  getResourceSnapshot,
} from '@/services/ResourceMonitorService';

type BunLike = {
  version?: string;
};

type JscHeapStats = {
  heapSize?: number;
  heapCapacity?: number;
  objectCount?: number;
};

let hasLoggedJscHeapStatsError = false;

export function getBunVersion(): string | undefined {
  const bun = (globalThis as { Bun?: BunLike }).Bun;
  return bun?.version;
}

export function forceGarbageCollection(): void {
  clearPerformanceAndHintGC({ forceGc: true });
}

async function getJscHeapStats(): Promise<JscHeapStats | undefined> {
  if (!getBunVersion()) {
    return undefined;
  }

  try {
    const bunJscSpecifier = 'bun:jsc';
    const module = (await import(bunJscSpecifier)) as {
      heapStats?: () => JscHeapStats;
    };
    return module.heapStats?.();
  } catch (error) {
    if (!hasLoggedJscHeapStatsError) {
      hasLoggedJscHeapStatsError = true;
      logException(error, '[Profiler] Failed to read Bun JSC heap stats');
    }
    return undefined;
  }
}

interface ThreadCpuMicros {
  mainMicros: number;
  gcMicros: number;
  jitMicros: number;
  otherMicros: number;
}

// USER_HZ is 100 on every Linux target we ship to; /proc stat reports CPU
// time in those ticks.
const MICROS_PER_CLOCK_TICK = 10_000;

/**
 * Cumulative CPU per thread class from /proc/self/task (Linux only). JSC
 * runs GC on `HeapHelper` threads and background compilation on `JITWorker`
 * threads; neither appears in process.cpuUsage attribution or any JS-side
 * timer, so without this split allocation churn is invisible: a frame whose
 * JS work measures 4ms can cost 18ms of process CPU in GC sweep. Returns
 * undefined off-Linux or when /proc is unreadable.
 */
export function getThreadCpuMicros(): ThreadCpuMicros | undefined {
  if (process.platform !== 'linux') {
    return undefined;
  }
  try {
    const result: ThreadCpuMicros = {
      mainMicros: 0,
      gcMicros: 0,
      jitMicros: 0,
      otherMicros: 0,
    };
    for (const tid of readdirSync('/proc/self/task')) {
      let comm: string;
      let stat: string;
      try {
        comm = readFileSync(`/proc/self/task/${tid}/comm`, 'utf8').trim();
        stat = readFileSync(`/proc/self/task/${tid}/stat`, 'utf8');
      } catch {
        // Thread exited between readdir and read; skip it.
        continue;
      }
      // Fields after the parenthesized comm: state is index 0, utime is
      // index 11, stime is index 12.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ticks = Number(fields[11]) + Number(fields[12]);
      if (!Number.isFinite(ticks)) {
        continue;
      }
      const micros = ticks * MICROS_PER_CLOCK_TICK;
      if (Number(tid) === process.pid) {
        result.mainMicros += micros;
      } else if (comm.startsWith('HeapHelper')) {
        result.gcMicros += micros;
      } else if (comm.startsWith('JITWorker')) {
        result.jitMicros += micros;
      } else {
        result.otherMicros += micros;
      }
    }
    return result;
  } catch {
    return undefined;
  }
}

export async function getResourceSample(options: {
  reason: string;
  phase?: string;
  previousSample?: ResourceSample;
  intervalMs?: number;
  includeJsc?: boolean;
}): Promise<ResourceSample> {
  const snapshot = getResourceSnapshot();
  const jscStats = options.includeJsc ? await getJscHeapStats() : undefined;
  const threadCpu = getThreadCpuMicros();

  const cpuUserDeltaMicros = options.previousSample
    ? snapshot.cpuUserMicros - options.previousSample.cpuUserMicros
    : undefined;
  const cpuSystemDeltaMicros = options.previousSample
    ? snapshot.cpuSystemMicros - options.previousSample.cpuSystemMicros
    : undefined;
  const intervalMs = options.intervalMs;
  const cpuUtilization =
    cpuUserDeltaMicros !== undefined &&
    cpuSystemDeltaMicros !== undefined &&
    intervalMs !== undefined &&
    intervalMs > 0
      ? ((cpuUserDeltaMicros + cpuSystemDeltaMicros) / 1000 / intervalMs) * 100
      : undefined;

  return {
    ...snapshot,
    reason: options.reason,
    phase: options.phase,
    cpuUserDeltaMicros,
    cpuSystemDeltaMicros,
    cpuUtilization,
    jscHeapSize: jscStats?.heapSize,
    jscHeapCapacity: jscStats?.heapCapacity,
    jscObjectCount: jscStats?.objectCount,
    threadCpuMainMicros: threadCpu?.mainMicros,
    threadCpuGcMicros: threadCpu?.gcMicros,
    threadCpuJitMicros: threadCpu?.jitMicros,
    threadCpuOtherMicros: threadCpu?.otherMicros,
  };
}
