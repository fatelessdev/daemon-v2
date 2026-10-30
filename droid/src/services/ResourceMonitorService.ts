import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import {
  logError,
  logInfo,
  logWarn,
  logWarnOnce,
  Metric,
  Metrics,
} from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getErrorCode } from '@factory/utils/errors';

import { parsePssKb, parseSwapPssKb } from '@/perf-engine/procfs';
import { getAgentProcessHost } from '@/runtime/agent/AgentRuntimeScope';
import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';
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
  UNKNOWN_START_TOKEN,
  WINDOWS_CREATION_DATE_TOKEN,
} from '@/utils/constants';
import {
  compareOrderedStartTokens,
  parsePosixLstartMs,
} from '@/utils/process-utils';

import type { MetricLabels } from '@factory/logging/metrics/types';

const DEFAULT_INTERVAL_MS = 600_000; // Log every 10 minutes (reduced from 60s to lower log volume)
const PROCESS_TREE_PROBE_TIMEOUT_MS = 10_000;
const BYTES_PER_MB = 1024 * 1024;
const TRUSTED_POSIX_PS_PATHS = [
  '/bin/ps',
  '/usr/bin/ps',
  '/run/current-system/sw/bin/ps',
] as const;
const execFileAsync = promisify(execFile);

type ProcessRssUnit = 'kb' | 'bytes';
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
type ProcessTableProbe = {
  command: string;
  args: string[];
  rssUnit: ProcessRssUnit;
  env: NodeJS.ProcessEnv;
};
type ProcessTableExecutor = (
  probe: ProcessTableProbe
) => Promise<{ stdout: string; probePid?: number }>;
type ProcessFootprintSample = ReadonlyMap<number, number>;
/** Keeps per-PID readings until identity validation and component sums finish. */
type ProcessFootprintReader = (
  pids: number[]
) => Promise<ProcessFootprintSample | undefined>;

/**
 * Best-effort samplers log only a bounded reason, never the raw error,
 * because execFile failures can embed the spawned command line.
 */
function getProbeFailureReason(error: unknown): ProcessMemoryOutcome {
  const code = getErrorCode(error);
  return code === 'ETIMEDOUT' ||
    code === 'ABORT_ERR' ||
    (error instanceof Error && 'killed' in error && error.killed === true)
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

/**
 * `ps -o lstart=` under the C locale, then `pgid=` and `comm=`. The
 * executable name comes last because it may contain spaces.
 */
const POSIX_PROBE_ROW_TAIL_PATTERN =
  /^([A-Z][a-z]{2} [A-Z][a-z]{2} +\d{1,2} \d{2}:\d{2}:\d{2} \d{4})(?: (\d+)(?: (.*))?)?$/u;
/** `lstart` has whole-second resolution. */
const POSIX_START_TOKEN_RESOLUTION_MS = 1000;
const WINDOWS_START_TOKEN_PATTERN =
  /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})\d*Z$/u;

function normalizeStartToken(token: string): string {
  return token.trim().replace(/\s+/gu, ' ');
}

/** Epoch ms of a start token, or undefined when the token has no time. */
function parseStartTokenMs(token: string): number | undefined {
  const windows = WINDOWS_START_TOKEN_PATTERN.exec(token);
  if (windows) return Date.parse(`${windows[1]}Z`);
  return parsePosixLstartMs(normalizeStartToken(token));
}

function parseProcessRssOutput(
  output: string,
  rssUnit: ProcessRssUnit
): ProcessRssRow[] {
  const multiplier = rssUnit === 'kb' ? 1024 : 1;
  const rows: ProcessRssRow[] = [];

  for (const line of output.split(/\r?\n/u)) {
    const [pidText, parentPidText, rssText, ...rest] = line
      .trim()
      .split(/\s+/u);
    const pid = Number(pidText);
    const parentPid = Number(parentPidText);
    const rss = Number(rssText);
    if (
      !Number.isInteger(pid) ||
      pid <= 0 ||
      !Number.isInteger(parentPid) ||
      parentPid < 0
    ) {
      continue;
    }
    let privateBytes = NaN;
    let startToken = UNKNOWN_START_TOKEN;
    let processGroupId: number | undefined;
    let programKind = ProcessProgramKind.Unknown;
    if (rssUnit === 'bytes') {
      privateBytes = Number(rest.shift());
      startToken = rest.shift() || UNKNOWN_START_TOKEN;
      programKind = classifyProgramKind(rest.join(' '));
    } else {
      // A tail that does not parse yields no identity and no kind, so an
      // unexpected format can never carry the executable name into a token.
      const tail = POSIX_PROBE_ROW_TAIL_PATTERN.exec(rest.join(' '));
      if (tail) {
        startToken = tail[1]!;
        const group = Number(tail[2]);
        if (Number.isInteger(group) && group > 0) processGroupId = group;
        programKind = classifyProgramKind(tail[3]);
      }
    }
    rows.push({
      pid,
      parentPid,
      rssBytes: Number.isFinite(rss) && rss >= 0 ? rss * multiplier : undefined,
      startToken,
      ...(Number.isFinite(privateBytes) && privateBytes >= 0
        ? { privateBytes }
        : {}),
      ...(processGroupId === undefined ? {} : { processGroupId }),
      programKind,
    });
  }

  return rows;
}

/**
 * Whether a table row is the process an owner recorded rather than a later
 * holder of its PID. Attribution-only records carry no start token, so the
 * row must have started no later than the record was made.
 */
function isRecordedRoot(
  row: ProcessRssRow,
  root: ProcessOwnershipRoot
): boolean {
  if (row.startToken === UNKNOWN_START_TOKEN) return false;
  if (root.startToken !== undefined) {
    return (
      normalizeStartToken(root.startToken) ===
      normalizeStartToken(row.startToken)
    );
  }
  const startedAtMs = parseStartTokenMs(row.startToken);
  return (
    startedAtMs !== undefined &&
    startedAtMs <= root.recordedAtMs + POSIX_START_TOKEN_RESOLUTION_MS
  );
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
        normalizeStartToken(descendant.startToken),
      ])
    );
    for (const row of tree.tableRows) {
      if (counted.has(row.pid)) continue;
      const held =
        (holdsGroup && row.processGroupId === owner.pid) ||
        (row.startToken !== UNKNOWN_START_TOKEN &&
          recorded.get(row.pid) === normalizeStartToken(row.startToken)) ||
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
      const order = compareOrderedStartTokens(child.startToken, row.startToken);
      // A child older than its Windows parent names an earlier holder of the PID.
      if (order !== undefined && order < 0) continue;
      queue.push({
        row: child,
        uncertain:
          uncertain ||
          child.startToken === UNKNOWN_START_TOKEN ||
          (process.platform === 'win32' && order === undefined),
      });
    }
  }
  return { rows: treeRows, tableRows: rows, identityUncertainPids };
}

const WINDOWS_PROBE_ARGS = [
  '-NoProfile',
  '-NonInteractive',
  '-Command',
  `$ErrorActionPreference = 'Stop'; Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} {2} {3} {4} {5}' -f $_.ProcessId, $_.ParentProcessId, $_.WorkingSetSize, $_.PrivatePageCount, $(if ($null -ne $_.CreationDate) { ${WINDOWS_CREATION_DATE_TOKEN} } else { '${UNKNOWN_START_TOKEN}' }), $_.Name }`,
] as const;
const POSIX_PROBE_ARGS = [
  '-Ao',
  'pid=,ppid=,rss=,lstart=,pgid=,comm=',
] as const;

function isTrustedExecutable(candidate: string): boolean {
  try {
    const stats = fs.statSync(candidate, { throwIfNoEntry: false });
    if (!stats?.isFile()) return false;
    fs.accessSync(candidate, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const TRUSTED_MACOS_FOOTPRINT_PATH = '/usr/bin/footprint';
const MACOS_FOOTPRINT_HEADER_PATTERN = /\[(\d+)\]: \d+-bit\s+Footprint:/u;
const MACOS_PHYS_FOOTPRINT_PATTERN = /^\s*phys_footprint:\s+(\d+)\s+B\s*$/u;

/**
 * macOS: `footprint` reports `phys_footprint`, the figure the kernel's
 * memory-pressure killer ranks by. It includes compressed and swapped pages
 * and excludes clean shared pages such as the mapped binary.
 *
 * `-p` falls back to matching process names when a pid is gone or not
 * inspectable (`-p 1` matches every process with "1" in its name), so only
 * sections whose header pid is in the tree count.
 */
async function readMacosFootprintBytes(
  pids: number[]
): Promise<ProcessFootprintSample | undefined> {
  if (!isTrustedExecutable(TRUSTED_MACOS_FOOTPRINT_PATH)) return undefined;
  const { stdout } = await execFileAsync(
    TRUSTED_MACOS_FOOTPRINT_PATH,
    [
      '--noCategories',
      '-f',
      'bytes',
      ...pids.flatMap((pid) => ['-p', String(pid)]),
    ],
    {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      timeout: PROCESS_TREE_PROBE_TIMEOUT_MS,
    }
  );
  const pending = new Set(pids);
  let sectionPid: number | undefined;
  const readings = new Map<number, number>();
  for (const line of stdout.split('\n')) {
    const header = MACOS_FOOTPRINT_HEADER_PATTERN.exec(line);
    if (header) {
      sectionPid = Number(header[1]);
      continue;
    }
    const footprint = MACOS_PHYS_FOOTPRINT_PATTERN.exec(line);
    if (!footprint || sectionPid === undefined || !pending.has(sectionPid)) {
      continue;
    }
    pending.delete(sectionPid);
    const bytes = Number(footprint[1]);
    if (Number.isFinite(bytes) && bytes >= 0) readings.set(sectionPid, bytes);
  }
  return readings;
}

/**
 * Linux: PSS splits shared pages across the processes mapping them, and
 * SwapPss adds the swapped share, so the sum is what the tree costs the host.
 */
async function readLinuxFootprintBytes(
  pids: number[]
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
  if (process.platform === 'darwin') return readMacosFootprintBytes(pids);
  if (process.platform === 'linux') return readLinuxFootprintBytes(pids);
  return undefined;
};

function getTrustedPosixPsPath(): string {
  for (const candidate of TRUSTED_POSIX_PS_PATHS) {
    if (isTrustedExecutable(candidate)) return candidate;
  }

  throw new MetaError('No trusted ps executable found', {
    reason: 'no_trusted_ps_executable',
  });
}

function getTrustedWindowsPowershellPath(): string {
  // SystemRoot is environment-derived, so validate it (absolute root, real
  // executable at the canonical relative path) before trusting it; fall back
  // to the stock install root rather than following a forged value.
  const roots = [process.env.SystemRoot, 'C:\\Windows'];
  for (const root of roots) {
    if (root === undefined || !path.win32.isAbsolute(root)) continue;
    const candidate = path.win32.join(
      root,
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe'
    );
    if (isTrustedExecutable(candidate)) return candidate;
  }

  throw new MetaError('No trusted PowerShell executable found', {
    reason: 'no_trusted_powershell_executable',
  });
}

function getProcessTableProbe(): ProcessTableProbe {
  const isWindows = process.platform === 'win32';
  return {
    command: isWindows
      ? getTrustedWindowsPowershellPath()
      : getTrustedPosixPsPath(),
    args: [...(isWindows ? WINDOWS_PROBE_ARGS : POSIX_PROBE_ARGS)],
    rssUnit: isWindows ? 'bytes' : 'kb',
    env: stripWholeProcessSandboxBridgeEnv({
      ...process.env,
      LC_ALL: 'C',
      LANG: 'C',
    }),
  };
}

const defaultProcessTableExecutor: ProcessTableExecutor = async (probe) => {
  const promise = execFileAsync(probe.command, probe.args, {
    encoding: 'utf8',
    env: probe.env,
    maxBuffer: 10 * 1024 * 1024,
    timeout: PROCESS_TREE_PROBE_TIMEOUT_MS,
    windowsHide: true,
  });
  const probePid = promise.child.pid;
  const { stdout } = await promise;
  return { stdout, probePid };
};

export function formatBytes(bytes: number): string {
  const absBytes = Math.abs(bytes);
  const sign = bytes < 0 ? '-' : '';
  if (absBytes < 1024) return `${sign}${absBytes}B`;
  if (absBytes < 1024 * 1024) return `${sign}${(absBytes / 1024).toFixed(1)}KB`;
  if (absBytes < 1024 * 1024 * 1024)
    return `${sign}${(absBytes / (1024 * 1024)).toFixed(1)}MB`;
  return `${sign}${(absBytes / (1024 * 1024 * 1024)).toFixed(2)}GB`;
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
  private readonly executeProcessTable: ProcessTableExecutor;

  private readonly readProcessFootprint: ProcessFootprintReader;

  private readonly rootPid: number;

  private readonly readOwnership: () => ProcessOwnershipRoot[];

  constructor(
    executeProcessTable: ProcessTableExecutor = defaultProcessTableExecutor,
    readProcessFootprint: ProcessFootprintReader = defaultProcessFootprintReader,
    rootPid: number = process.pid,
    // Injected rather than imported: importing ProcessTracker would create its
    // process-wide singleton for every consumer of this module.
    readOwnership: () => ProcessOwnershipRoot[] = () => []
  ) {
    this.executeProcessTable = executeProcessTable;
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
    try {
      return (await this.sampleProcessTree()).rssSample;
    } catch (error) {
      logWarn('[ResourceMonitor] Failed to sample process tree RSS', {
        reason: getProbeFailureReason(error),
      });
      return undefined;
    }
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
      const tree = await this.sampleProcessTree();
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
          const after = await this.sampleProcessTree();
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

  private async sampleProcessTree(): Promise<ProcessTree> {
    const probe = getProcessTableProbe();
    const { stdout, probePid } = await this.executeProcessTable(probe);
    const tree = collectProcessTree(
      parseProcessRssOutput(stdout, probe.rssUnit).filter(
        (row) => row.pid !== probePid
      ),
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
