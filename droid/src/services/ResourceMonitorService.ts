import fs from 'node:fs';

import {
  logError,
  logInfo,
  logWarn,
  logWarnOnce,
  Metric,
  Metrics,
} from '@factory/logging';
import { UNKNOWN_START_TOKEN } from '@factory/runtime/host/constants';
import { getErrorCode } from '@factory/utils/errors';

import { parsePssKb, parseSwapPssKb } from '@/perf-engine/procfs';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import {
  ProcessMemoryOutcome,
  ProcessOwnershipGap,
  ProcessProgramKind,
  ProcessSource,
} from '@/services/enums';
import type {
  ProcessAttributionGroup,
  ProcessOwnershipRoot,
  ResourceSnapshot,
} from '@/services/types';
import {
  readMacosPhysFootprintBytes,
  readProcessTable,
} from '@/utils/processTable';
import type { OsProcessRow } from '@/utils/types';

import type { MetricLabels } from '@factory/logging/metrics/types';

const DEFAULT_INTERVAL_MS = 600_000; // Log every 10 minutes (reduced from 60s to lower log volume)
/** Bounds the Linux `smaps_rollup` reads, the one read left that can stall. */
const PROCESS_TREE_PROBE_TIMEOUT_MS = 10_000;
const BYTES_PER_MB = 1024 * 1024;

type ProcessRssRow = {
  pid: number;
  parentPid: number;
  rssBytes?: number;
  startToken: string;
  /** Windows only: private committed bytes, the closest analog of footprint. */
  privateBytes?: number;
  /** POSIX only. */
  processGroupId?: number;
  /** The executable name is reduced to this while parsing and never kept. */
  programKind: ProcessProgramKind;
};
type ProcessTreeRssSample = {
  treeRssMb: number;
  processCount: number;
};
type ProcessTreeMemorySample = {
  outcome: ProcessMemoryOutcome;
  processCount: number;
  identityUncertainCount: number;
  footprintProcessCount: number;
  treeRssMb?: number;
  hostRssMb?: number;
  descendantRssMb?: number;
  treeFootprintMb?: number;
  hostFootprintMb?: number;
  descendantFootprintMb?: number;
  /** Absent when the root is missing or the probe failed. */
  attribution?: ProcessAttributionGroup[];
};
type ProcessTree = {
  rows: ProcessRssRow[];
  /** Every row of the table the tree was selected from. */
  tableRows: ProcessRssRow[];
  identityUncertainPids: ReadonlySet<number>;
  rssSample?: ProcessTreeRssSample;
};
type ProcessTableReader = typeof readProcessTable;
type ProcessFootprintSample = ReadonlyMap<number, number>;
/** Keeps per-PID readings until identity validation and component sums finish. */
type ProcessFootprintReader = (
  pids: readonly number[]
) => Promise<ProcessFootprintSample | undefined>;

/** Best-effort samplers log only a bounded reason, never the raw error. */
function getProbeFailureReason(error: unknown): ProcessMemoryOutcome {
  const code = getErrorCode(error);
  return code === 'ETIMEDOUT' || code === 'ABORT_ERR'
    ? ProcessMemoryOutcome.Timeout
    : ProcessMemoryOutcome.Unavailable;
}

const SHELL_PROGRAMS: ReadonlySet<string> = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'fish',
  'ksh',
  'mksh',
  'tcsh',
  'csh',
  'nu',
  'cmd',
  'powershell',
  'pwsh',
]);

/**
 * Reduces an executable name to a bounded kind. Only the basename is
 * inspected; nothing from the name survives this function.
 */
function classifyProgramKind(name: string | undefined): ProcessProgramKind {
  const base = name
    ?.trim()
    .split(/[\\/]/u)
    .at(-1)
    ?.toLowerCase()
    .replace(/\.exe$/u, '');
  if (!base) return ProcessProgramKind.Unknown;
  if (SHELL_PROGRAMS.has(base)) return ProcessProgramKind.Shell;
  if (base === 'conhost') return ProcessProgramKind.ConsoleHost;
  if (base === 'node' || base === 'nodejs') return ProcessProgramKind.Node;
  if (base === 'bun') return ProcessProgramKind.Bun;
  if (base === 'droid') return ProcessProgramKind.Droid;
  if (/^python[\d.]*w?$/u.test(base)) return ProcessProgramKind.Python;
  if (/^git(?:-|$)/u.test(base)) return ProcessProgramKind.Git;
  if (base === 'rg') return ProcessProgramKind.Ripgrep;
  return ProcessProgramKind.Other;
}

function toNonNegativeBytes(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value >= 0
    ? value
    : undefined;
}

/**
 * Validates one table row and reduces its program name to a kind, so nothing
 * from the name survives into the sample. Rows without a usable pid are
 * dropped.
 */
function toProcessRssRow(row: Readonly<OsProcessRow>): ProcessRssRow[] {
  if (
    !Number.isInteger(row.pid) ||
    row.pid <= 0 ||
    !Number.isInteger(row.parentPid) ||
    row.parentPid < 0
  ) {
    return [];
  }
  const rssBytes = toNonNegativeBytes(row.rssBytes);
  const privateBytes = toNonNegativeBytes(row.privateBytes);
  const processGroupId =
    row.processGroupId !== undefined &&
    Number.isInteger(row.processGroupId) &&
    row.processGroupId > 0
      ? row.processGroupId
      : undefined;
  return [
    {
      pid: row.pid,
      parentPid: row.parentPid,
      ...(rssBytes === undefined ? {} : { rssBytes }),
      startToken: row.startToken || UNKNOWN_START_TOKEN,
      ...(privateBytes === undefined ? {} : { privateBytes }),
      ...(processGroupId === undefined ? {} : { processGroupId }),
      programKind: classifyProgramKind(row.programName),
    },
  ];
}

/**
 * Whether a table row is the process an owner recorded rather than a later
 * holder of its PID: by the start token read when the owner spawned it,
 * which is never the unknown token.
 */
function isRecordedRoot(
  row: ProcessRssRow,
  root: ProcessOwnershipRoot
): boolean {
  return root.startToken === row.startToken;
}

/**
 * Assigns every descendant of `rootPid` in `tree` to exactly one group:
 * the source of its nearest ancestor-or-self ownership root whose identity
 * matches, `agent_subprocess_descendant` below an agent subprocess (whose
 * own tracker lives in that process), or `unattributed`. Processes owners
 * still hold outside the tree are counted separately.
 */
function attributeProcessTree({
  tree,
  rootPid,
  identityUncertainPids,
  footprint,
  owners,
}: {
  tree: ProcessTree;
  rootPid: number;
  identityUncertainPids: ReadonlySet<number>;
  footprint: ProcessFootprintSample | undefined;
  owners: readonly ProcessOwnershipRoot[];
}): ProcessAttributionGroup[] {
  const rowsByPid = new Map(tree.rows.map((row) => [row.pid, row]));
  const ownerByPid = new Map(owners.map((owner) => [owner.pid, owner]));
  const ownerOf = new Map<number, ProcessOwnershipRoot | null>();
  const resolveOwner = (row: ProcessRssRow): ProcessOwnershipRoot | null => {
    const climbed: number[] = [];
    let current: ProcessRssRow | undefined = row;
    let owner: ProcessOwnershipRoot | null = null;
    while (current && current.pid !== rootPid) {
      const known = ownerOf.get(current.pid);
      if (known !== undefined) {
        owner = known;
        break;
      }
      climbed.push(current.pid);
      const candidate = ownerByPid.get(current.pid);
      if (candidate && isRecordedRoot(current, candidate)) {
        owner = candidate;
        break;
      }
      current = rowsByPid.get(current.parentPid);
    }
    for (const pid of climbed) ownerOf.set(pid, owner);
    return owner;
  };

  const groups = new Map<
    string,
    ProcessAttributionGroup & {
      rssBytes: number;
      rssComplete: boolean;
      footprintBytes: number;
      footprintComplete: boolean;
      outsideRssBytes: number;
      outsideRssComplete: boolean;
    }
  >();
  const groupFor = (
    source: ProcessSource | ProcessOwnershipGap,
    programKind: ProcessProgramKind
  ) => {
    const key = `${source}:${programKind}`;
    let group = groups.get(key);
    if (!group) {
      group = {
        source,
        programKind,
        inTreeCount: 0,
        identityUncertainCount: 0,
        footprintMeasuredCount: 0,
        outsideTreeCount: 0,
        rssBytes: 0,
        rssComplete: true,
        footprintBytes: 0,
        footprintComplete: true,
        outsideRssBytes: 0,
        outsideRssComplete: true,
      };
      groups.set(key, group);
    }
    return group;
  };

  for (const row of tree.rows) {
    if (row.pid === rootPid) continue;
    const owner = resolveOwner(row);
    const source =
      owner === null
        ? ProcessOwnershipGap.Unattributed
        : owner.source === ProcessSource.AgentSubprocess &&
            owner.pid !== row.pid
          ? ProcessOwnershipGap.AgentSubprocessDescendant
          : owner.source;
    const group = groupFor(source, row.programKind);
    group.inTreeCount += 1;
    const uncertain = identityUncertainPids.has(row.pid);
    if (uncertain) group.identityUncertainCount += 1;
    if (row.rssBytes === undefined || uncertain) group.rssComplete = false;
    else group.rssBytes += row.rssBytes;
    const bytes = footprint?.get(row.pid);
    if (bytes !== undefined) group.footprintMeasuredCount += 1;
    if (bytes === undefined || uncertain) group.footprintComplete = false;
    else group.footprintBytes += bytes;
  }

  const counted = new Set(tree.rows.map((row) => row.pid));
  counted.add(rootPid);
  const tableRowsByPid = new Map(tree.tableRows.map((row) => [row.pid, row]));
  for (const owner of owners) {
    // A live leader that is not the recorded root means the group is a later
    // holder of the PID, so its members are not this owner's.
    const leader = tableRowsByPid.get(owner.pid);
    const holdsGroup =
      owner.processGroup &&
      (leader === undefined || isRecordedRoot(leader, owner));
    const recorded = new Map(
      owner.recordedDescendants.map((descendant) => [
        descendant.pid,
        descendant.startToken,
      ])
    );
    for (const row of tree.tableRows) {
      if (counted.has(row.pid)) continue;
      const held =
        (holdsGroup && row.processGroupId === owner.pid) ||
        (row.startToken !== UNKNOWN_START_TOKEN &&
          recorded.get(row.pid) === row.startToken) ||
        (row.pid === owner.pid && isRecordedRoot(row, owner));
      if (!held) continue;
      counted.add(row.pid);
      const group = groupFor(owner.source, row.programKind);
      group.outsideTreeCount += 1;
      if (row.rssBytes === undefined) group.outsideRssComplete = false;
      else group.outsideRssBytes += row.rssBytes;
    }
  }

  return Array.from(
    groups.values(),
    ({
      rssBytes,
      rssComplete,
      footprintBytes,
      footprintComplete,
      outsideRssBytes,
      outsideRssComplete,
      ...group
    }) => ({
      ...group,
      ...(group.inTreeCount > 0 && rssComplete
        ? { rssMb: rssBytes / BYTES_PER_MB }
        : {}),
      ...(group.inTreeCount > 0 && footprintComplete
        ? { footprintMb: footprintBytes / BYTES_PER_MB }
        : {}),
      ...(group.outsideTreeCount > 0 && outsideRssComplete
        ? { outsideTreeRssMb: outsideRssBytes / BYTES_PER_MB }
        : {}),
    })
  );
}

/**
 * Emits one memory sample's attribution. `processSource` is the owner
 * category, and `binaryKind` the program kind, of each group. The
 * observation's own `source` (the host kind) passes through unchanged.
 */
export function recordProcessTreeAttribution(
  attribution: readonly ProcessAttributionGroup[] | undefined,
  labels: MetricLabels
): void {
  for (const group of attribution ?? []) {
    const groupLabels: MetricLabels = {
      ...labels,
      processSource: group.source,
      binaryKind: group.programKind,
    };
    for (const [type, count] of [
      ['in_tree', group.inTreeCount],
      ['footprint_measured', group.footprintMeasuredCount],
      ['identity_uncertain', group.identityUncertainCount],
      ['outside_tree', group.outsideTreeCount],
    ] as const) {
      if (count === 0) continue;
      Metrics.recordHistogram(
        Metric.DAEMON_AGENT_HOST_DESCENDANT_PROCESS_COUNT,
        count,
        { ...groupLabels, type }
      );
    }
    for (const [type, value] of [
      ['rss', group.rssMb],
      ['footprint', group.footprintMb],
      ['outside_tree_rss', group.outsideTreeRssMb],
    ] as const) {
      if (value === undefined) continue;
      Metrics.recordHistogram(
        Metric.DAEMON_AGENT_HOST_DESCENDANT_MEMORY_MB,
        value,
        { ...groupLabels, type }
      );
    }
  }
}

function collectProcessTree(
  rows: ProcessRssRow[],
  rootPid: number
): ProcessTree {
  const rowsByPid = new Map(rows.map((row) => [row.pid, row]));
  const childrenByParentPid = new Map<number, ProcessRssRow[]>();
  for (const row of rowsByPid.values()) {
    const children = childrenByParentPid.get(row.parentPid) ?? [];
    children.push(row);
    childrenByParentPid.set(row.parentPid, children);
  }
  const root = rowsByPid.get(rootPid);
  if (!root)
    return { rows: [], tableRows: rows, identityUncertainPids: new Set() };
  const queue = [
    { row: root, uncertain: root.startToken === UNKNOWN_START_TOKEN },
  ];
  const visited = new Set<number>();
  const treeRows: ProcessRssRow[] = [];
  const identityUncertainPids = new Set<number>();
  for (let index = 0; index < queue.length; index += 1) {
    const { row, uncertain } = queue[index]!;
    if (visited.has(row.pid)) continue;
    visited.add(row.pid);
    treeRows.push(row);
    if (uncertain) identityUncertainPids.add(row.pid);
    for (const child of childrenByParentPid.get(row.pid) ?? []) {
      queue.push({
        row: child,
        uncertain: uncertain || child.startToken === UNKNOWN_START_TOKEN,
      });
    }
  }
  return { rows: treeRows, tableRows: rows, identityUncertainPids };
}

/**
 * Linux: PSS splits shared pages across the processes mapping them, and
 * SwapPss adds the swapped share, so the sum is what the tree costs the host.
 */
async function readLinuxFootprintBytes(
  pids: readonly number[]
): Promise<ProcessFootprintSample | undefined> {
  const rollups = await Promise.all(
    pids.map((pid) =>
      fs.promises
        .readFile(`/proc/${pid}/smaps_rollup`, {
          encoding: 'utf8',
          signal: AbortSignal.timeout(PROCESS_TREE_PROBE_TIMEOUT_MS),
        })
        .catch((error: unknown) => {
          if (getProbeFailureReason(error) === ProcessMemoryOutcome.Timeout)
            throw error;
          return undefined;
        })
    )
  );
  const readings = new Map<number, number>();
  for (const [index, rollup] of rollups.entries()) {
    const pssKb = rollup === undefined ? undefined : parsePssKb(rollup);
    if (pssKb === undefined) continue;
    readings.set(pids[index]!, (pssKb + (parseSwapPssKb(rollup!) ?? 0)) * 1024);
  }
  return readings;
}

const defaultProcessFootprintReader: ProcessFootprintReader = async (pids) => {
  if (process.platform === 'darwin') {
    return await readMacosPhysFootprintBytes(pids);
  }
  if (process.platform === 'linux') return await readLinuxFootprintBytes(pids);
  return undefined;
};

// `round` turns the last digit down or up, for two sizes that must read apart.
export function formatBytes(bytes: number, round?: 'floor' | 'ceil'): string {
  const absBytes = Math.abs(bytes);
  const sign = bytes < 0 ? '-' : '';
  const fixed = (value: number, digits: number): string => {
    const unit = 10 ** digits;
    return (round ? Math[round](value * unit) / unit : value).toFixed(digits);
  };
  if (absBytes < 1024) return `${sign}${absBytes}B`;
  if (absBytes < 1024 * 1024) return `${sign}${fixed(absBytes / 1024, 1)}KB`;
  if (absBytes < 1024 * 1024 * 1024)
    return `${sign}${fixed(absBytes / (1024 * 1024), 1)}MB`;
  return `${sign}${fixed(absBytes / (1024 * 1024 * 1024), 2)}GB`;
}

function formatMicroseconds(us: number): string {
  if (us < 1000) return `${us}µs`;
  if (us < 1_000_000) return `${(us / 1000).toFixed(1)}ms`;
  return `${(us / 1_000_000).toFixed(2)}s`;
}

export function getResourceSnapshot(): ResourceSnapshot {
  const memUsage = getAgentProcessHost().memoryUsage();
  const cpuUsage = process.cpuUsage();
  let resourceUsage: NodeJS.ResourceUsage | undefined;
  try {
    resourceUsage = process.resourceUsage();
  } catch {
    // Optional diagnostics must not suppress memory/CPU samples on unsupported runtimes.
    logWarnOnce(
      'resource-monitor-resource-usage-unavailable',
      '[ResourceMonitor] Process resource counters unavailable',
      { reason: 'resource_usage_unavailable' }
    );
  }

  return {
    timestamp: Date.now(),
    rss: memUsage.rss,
    heapTotal: memUsage.heapTotal,
    heapUsed: memUsage.heapUsed,
    external: memUsage.external,
    arrayBuffers: memUsage.arrayBuffers,
    cpuUserMicros: cpuUsage.user,
    cpuSystemMicros: cpuUsage.system,
    ...(resourceUsage
      ? {
          minorPageFaults: resourceUsage.minorPageFault,
          majorPageFaults: resourceUsage.majorPageFault,
        }
      : {}),
  };
}

// Limit Performance API resource timing buffer to prevent unbounded memory growth
// This is a primary defense against the "object:url" memory leak in Bun/JSC
const RESOURCE_TIMING_BUFFER_SIZE = 100;

/**
 * Clear Performance API entries and hint garbage collection to Bun/JSC.
 * This helps prevent memory leaks from:
 * - Resource timing entries accumulating from HTTP requests
 * - Performance marks/measures not being cleared
 * - JSC holding onto objects longer than necessary
 */
export function clearPerformanceAndHintGC(options?: {
  forceGc?: boolean;
}): void {
  try {
    if (typeof performance !== 'undefined') {
      if (performance.setResourceTimingBufferSize) {
        // Set buffer size limit to prevent Performance API memory leak.
        // This caps the number of resource timing entries that can accumulate.
        performance.setResourceTimingBufferSize(RESOURCE_TIMING_BUFFER_SIZE);
      }
      // Clear any existing entries that may have accumulated before this limit was set.
      if (performance.clearResourceTimings) {
        performance.clearResourceTimings();
      }
      if (performance.clearMarks) {
        performance.clearMarks();
      }
      if (performance.clearMeasures) {
        performance.clearMeasures();
      }
    }

    // Hint to Bun's JSC garbage collector to run.
    // This helps JSC release memory more promptly than its default heuristics
    const bunGlobal = globalThis as { Bun?: { gc?: (sync: boolean) => void } };
    if (bunGlobal.Bun?.gc) {
      bunGlobal.Bun.gc(Boolean(options?.forceGc));
    } else if (options?.forceGc) {
      (globalThis as { gc?: () => void }).gc?.();
    }
  } catch {
    // Ignore errors - these APIs may not be available in all environments
  }
}

export class ResourceMonitorService {
  private readonly readTable: ProcessTableReader;

  private readonly readProcessFootprint: ProcessFootprintReader;

  private readonly rootPid: number;

  private readonly readOwnership: () => ProcessOwnershipRoot[];

  constructor(
    readTable: ProcessTableReader = readProcessTable,
    readProcessFootprint: ProcessFootprintReader = defaultProcessFootprintReader,
    rootPid: number = process.pid,
    // Injected rather than imported: importing ProcessTracker would create its
    // process-wide singleton for every consumer of this module.
    readOwnership: () => ProcessOwnershipRoot[] = () => []
  ) {
    this.readTable = readTable;
    this.readProcessFootprint = readProcessFootprint;
    this.rootPid = rootPid;
    this.readOwnership = readOwnership;
  }

  private intervalId: NodeJS.Timeout | null = null;

  private intervalMs: number = DEFAULT_INTERVAL_MS;

  private startTime: number = 0;

  private initialSnapshot: ResourceSnapshot | null = null;

  private lastSnapshot: ResourceSnapshot | null = null;

  async getProcessTreeRss(): Promise<ProcessTreeRssSample | undefined> {
    let tree: ProcessTree;
    try {
      tree = await this.sampleProcessTree(true);
    } catch (error) {
      logWarn('[ResourceMonitor] Failed to sample process tree RSS', {
        reason: getProbeFailureReason(error),
      });
      return undefined;
    }
    if (!tree.rssSample) {
      const missingRssCount = tree.rows.filter(
        (row) => row.rssBytes === undefined
      ).length;
      logWarn('[ResourceMonitor] Process tree RSS incomplete', {
        reason:
          tree.identityUncertainPids.size > 0
            ? 'identity_uncertain'
            : missingRssCount > 0
              ? 'missing_rss'
              : 'root_missing',
        count: tree.identityUncertainPids.size || missingRssCount,
        processedCount: tree.rows.length,
      });
    }
    return tree.rssSample;
  }

  /** Totals are absent when identity or coverage cannot support a complete tree. */
  async getProcessTreeMemory(): Promise<ProcessTreeMemorySample> {
    const sample: ProcessTreeMemorySample = {
      outcome: ProcessMemoryOutcome.Unavailable,
      processCount: 0,
      identityUncertainCount: 0,
      footprintProcessCount: 0,
    };
    try {
      const tree = await this.sampleProcessTree(true);
      const owners = this.readOwnership();
      sample.processCount = tree.rows.length;
      const uncertainPids = new Set(tree.identityUncertainPids);
      sample.identityUncertainCount = uncertainPids.size;
      const root = tree.rows.find((row) => row.pid === this.rootPid);
      if (!root) return sample;
      sample.hostRssMb =
        root.rssBytes === undefined ? undefined : root.rssBytes / BYTES_PER_MB;
      if (tree.rssSample) {
        sample.treeRssMb = tree.rssSample.treeRssMb;
        sample.descendantRssMb = sample.treeRssMb - sample.hostRssMb!;
      }
      const attribute = (footprint: ProcessFootprintSample | undefined) =>
        attributeProcessTree({
          tree,
          rootPid: this.rootPid,
          identityUncertainPids: uncertainPids,
          footprint,
          owners,
        });
      // Counts and RSS need only the table, so they survive a failed
      // footprint read; verified footprints replace this below.
      sample.attribution = attribute(undefined);
      let footprint: ProcessFootprintSample | undefined;
      if (process.platform === 'win32') {
        footprint = new Map(
          tree.rows.flatMap((row) =>
            row.privateBytes === undefined ? [] : [[row.pid, row.privateBytes]]
          )
        );
      } else {
        footprint = await this.readProcessFootprint(
          tree.rows.map((row) => row.pid)
        );
        if (footprint) {
          // This second table validates identity across the footprint read; it is
          // not a second memory observation and its RSS values are not emitted.
          const after = await this.sampleProcessTree(false);
          const byPid = new Map(after.rows.map((row) => [row.pid, row]));
          const verified = new Map<number, number>();
          for (const row of tree.rows) {
            const current = byPid.get(row.pid);
            if (
              row.startToken === UNKNOWN_START_TOKEN ||
              !current ||
              current.startToken !== row.startToken ||
              current.parentPid !== row.parentPid
            ) {
              uncertainPids.add(row.pid);
              continue;
            }
            const bytes = footprint.get(row.pid);
            if (bytes !== undefined) verified.set(row.pid, bytes);
          }
          footprint = verified;
        }
      }
      sample.identityUncertainCount = uncertainPids.size;
      sample.footprintProcessCount = footprint?.size ?? 0;
      sample.attribution = attribute(footprint);
      const hostBytes = footprint?.get(this.rootPid);
      if (hostBytes !== undefined && root.startToken !== UNKNOWN_START_TOKEN) {
        sample.hostFootprintMb = hostBytes / BYTES_PER_MB;
      }
      if (
        sample.identityUncertainCount === 0 &&
        sample.treeRssMb !== undefined &&
        footprint?.size === tree.rows.length
      ) {
        sample.treeFootprintMb =
          Array.from(footprint.values()).reduce(
            (sum, bytes) => sum + bytes,
            0
          ) / BYTES_PER_MB;
        sample.descendantFootprintMb =
          sample.treeFootprintMb - sample.hostFootprintMb!;
        sample.outcome = ProcessMemoryOutcome.Complete;
      } else {
        sample.outcome = footprint?.size
          ? ProcessMemoryOutcome.Partial
          : ProcessMemoryOutcome.Unavailable;
      }
      return sample;
    } catch (error) {
      sample.outcome = getProbeFailureReason(error);
      logWarn('[ResourceMonitor] Process memory observation incomplete', {
        reason: sample.outcome,
      });
      return sample;
    }
  }

  private async sampleProcessTree(memory: boolean): Promise<ProcessTree> {
    const tree = collectProcessTree(
      (await this.readTable({ memory })).flatMap(toProcessRssRow),
      this.rootPid
    );
    if (
      tree.rows.length > 0 &&
      tree.identityUncertainPids.size === 0 &&
      tree.rows.every((row) => row.rssBytes !== undefined)
    ) {
      tree.rssSample = {
        treeRssMb:
          tree.rows.reduce((sum, row) => sum + row.rssBytes!, 0) / BYTES_PER_MB,
        processCount: tree.rows.length,
      };
    }
    return tree;
  }

  start(intervalMs?: number): void {
    if (this.intervalId) {
      return; // Already running
    }

    if (intervalMs !== undefined) {
      this.intervalMs = intervalMs;
    }

    clearPerformanceAndHintGC();

    this.startTime = Date.now();
    this.initialSnapshot = getResourceSnapshot();
    this.lastSnapshot = this.initialSnapshot;

    // Log initial resource state
    this.logResourceUsage('initial');

    this.intervalId = setInterval(() => {
      this.logResourceUsage('periodic');
    }, this.intervalMs);

    // Don't prevent process exit
    if (typeof this.intervalId.unref === 'function') {
      this.intervalId.unref();
    }
  }

  stop(): void {
    if (this.intervalId) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
  }

  logResourceUsage(reason: 'initial' | 'periodic' | 'manual' = 'manual'): void {
    try {
      // Clear Performance API entries and hint GC to prevent memory leaks
      clearPerformanceAndHintGC();

      const snapshot = getResourceSnapshot();
      const uptimeMs = Date.now() - this.startTime;
      const intervalMs =
        this.lastSnapshot && reason !== 'initial'
          ? snapshot.timestamp - this.lastSnapshot.timestamp
          : this.intervalMs;

      const heapDelta =
        this.initialSnapshot && reason !== 'initial'
          ? snapshot.heapUsed - this.initialSnapshot.heapUsed
          : undefined;
      const rssDelta =
        this.initialSnapshot && reason !== 'initial'
          ? snapshot.rss - this.initialSnapshot.rss
          : undefined;

      // CPU time consumed since last snapshot (in microseconds)
      const cpuUserDelta =
        this.lastSnapshot && reason !== 'initial'
          ? snapshot.cpuUserMicros - this.lastSnapshot.cpuUserMicros
          : undefined;
      const cpuSystemDelta =
        this.lastSnapshot && reason !== 'initial'
          ? snapshot.cpuSystemMicros - this.lastSnapshot.cpuSystemMicros
          : undefined;

      // Calculate CPU utilization as percentage of wall clock time
      // (cpuDelta is in microseconds, intervalMs is in milliseconds)
      const cpuUtilization =
        cpuUserDelta !== undefined &&
        cpuSystemDelta !== undefined &&
        intervalMs > 0
          ? ((cpuUserDelta + cpuSystemDelta) / 1000 / intervalMs) * 100
          : undefined;

      logInfo('[ResourceMonitor] Resource usage snapshot', {
        reason,
        durationMs: uptimeMs,
        // eslint-disable-next-line factory/no-nested-log-metadata -- process memory snapshot (raw + human-formatted variants + deltas) consumed as a unit
        value: {
          // RSS: Total memory allocated to the process (heap + stack + code + buffers)
          rss: snapshot.rss,
          rssFormatted: formatBytes(snapshot.rss),
          // Heap: V8 JavaScript heap memory
          heapUsed: snapshot.heapUsed,
          heapTotal: snapshot.heapTotal,
          heapFormatted: `${formatBytes(snapshot.heapUsed)}/${formatBytes(snapshot.heapTotal)}`,
          // External: C++ objects bound to JS (includes arrayBuffers)
          external: snapshot.external,
          externalFormatted: formatBytes(snapshot.external),
          // ArrayBuffers: Subset of external, useful for tracking Buffer/TypedArray usage
          arrayBuffers: snapshot.arrayBuffers,
          arrayBuffersFormatted: formatBytes(snapshot.arrayBuffers),
          // Process-lifetime counters, including work before monitoring started.
          cpuUserMicros: snapshot.cpuUserMicros,
          cpuSystemMicros: snapshot.cpuSystemMicros,
          ...(snapshot.minorPageFaults !== undefined
            ? { minorPageFaults: snapshot.minorPageFaults }
            : {}),
          ...(snapshot.majorPageFaults !== undefined
            ? { majorPageFaults: snapshot.majorPageFaults }
            : {}),
          // Deltas from initial snapshot (only for periodic/manual)
          ...(heapDelta !== undefined
            ? {
                heapDelta,
                heapDeltaFormatted: `${heapDelta >= 0 ? '+' : ''}${formatBytes(heapDelta)}`,
              }
            : {}),
          ...(rssDelta !== undefined
            ? {
                rssDelta,
                rssDeltaFormatted: `${rssDelta >= 0 ? '+' : ''}${formatBytes(rssDelta)}`,
              }
            : {}),
          // CPU time consumed since last snapshot (user = JS execution, system = OS calls)
          ...(cpuUserDelta !== undefined
            ? {
                cpuUserDelta,
                cpuUserDeltaFormatted: formatMicroseconds(cpuUserDelta),
                cpuSystemDelta,
                cpuSystemDeltaFormatted: formatMicroseconds(cpuSystemDelta!),
                // CPU utilization: percentage of wall clock time spent on CPU
                // e.g., 50% means half the interval was spent executing, 200% means 2 cores fully utilized
                ...(cpuUtilization !== undefined
                  ? { cpuUtilization: `${cpuUtilization.toFixed(1)}%` }
                  : {}),
              }
            : {}),
        },
      });

      // Product-metric counterpart of the log line above: steady-state RSS
      // percentiles need an aggregatable histogram, not log parsing.
      Metrics.recordHistogram(
        Metric.CLI_MEMORY_RSS_MB,
        snapshot.rss / BYTES_PER_MB,
        { context: reason }
      );

      // Update last snapshot for next delta calculation
      this.lastSnapshot = snapshot;
    } catch (error) {
      logError('[ResourceMonitor] Failed to log resource usage', { error });
    }
  }

  isRunning(): boolean {
    return this.intervalId !== null;
  }
}
