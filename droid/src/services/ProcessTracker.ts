import { execFile } from 'node:child_process';

import treeKill from 'tree-kill';

import { logInfo, logWarn, Metric, Metrics } from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { getEnv } from '@/environment';
import {
  canReadFilesOpenForWriting,
  readFilesOpenForWriting,
} from '@/perf-engine/procfs';
import type { OpenFileStamp } from '@/perf-engine/types';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';
import {
  FamilyCleanupSurvivorKind,
  OwnedFamilyReapOutcome,
  ProcessCleanupTrigger,
  ProcessSource,
} from '@/services/enums';
import { ExitEnvelopeKind } from '@/services/exitCourier/enums';
import {
  dispatchExitEnvelopes,
  ExitSpool,
} from '@/services/exitCourier/ExitSpool';
import type { ExitEnvelopeInput } from '@/services/exitCourier/types';
import type {
  FamilyCleanupReport,
  FamilyCleanupSurvivors,
  ProcessOwnershipRoot,
  TrackedProcessRegistration,
} from '@/services/types';
import {
  SHUTDOWN_HOOK_PRIORITY,
  UNKNOWN_START_TOKEN,
  WINDOWS_CREATION_DATE_TOKEN,
} from '@/utils/constants';
import { compareOrderedStartTokens } from '@/utils/process-utils';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import { withWindowsPowerShellFallback } from '@/utils/windowsShell';

interface ProcessInfo {
  command: string;
  cwd: string;
  startTime: number;
  toolId: string;
  /** Who started the root; `Other` when omitted. */
  source?: ProcessSource;
  detachedProcessGroup?: boolean;
  /**
   * The registering owner terminates and unregisters this process on every
   * shutdown path itself (`LocalTerminalService.releaseAll`).
   * `killAllProcesses` leaves it alone: dropping it first would discard the
   * recorded family the owner's reap depends on.
   */
  releasedByOwner?: boolean;
  /**
   * Take one family sample right after registration instead of waiting for
   * the first interval. Only for roots whose short-lived children must be
   * recorded before they exit (Windows Execute wrappers): on Windows every
   * sample is a PowerShell CIM spawn, so it is not paid for every hook.
   */
  sampleFamilyPromptly?: boolean;
  /**
   * Called once when a sample finds the root gone or its PID held by another
   * process. The tracker does not unregister on its own: only the owner knows
   * whether that exit is natural (release) or part of its own kill (reap
   * first, then release).
   */
  onRootGone?: () => void;
}

/**
 * One row of the OS process table. `startToken` is the OS-reported start time
 * and forms, together with the PID, the identity of a process: a PID alone is
 * reused by the OS and can point at an unrelated process by the time cleanup
 * runs.
 */
interface ProcessTableEntry {
  pid: number;
  parentPid: number;
  /** POSIX process group; `UNKNOWN_PROCESS_GROUP` where the OS has no groups. */
  processGroupId: number;
  startToken: string;
}

/**
 * Why a process-table read could not be trusted. Kept to a bounded set of
 * categories because cleanup telemetry must never carry a raw error message:
 * `execFile` failures embed the full command line and the child's stderr.
 */
type ProcessInspectionFailure = {
  reason: 'spawn-failed' | 'timed-out' | 'nonzero-exit' | 'empty-table';
  errnoCode?: string;
  exitCode?: number;
};

/** See `ProcessTracker.recordOwnership`. */
interface OwnershipRecord {
  source: ProcessSource;
  processGroup: boolean;
  recordedAtMs: number;
}

type ProcessTableRead =
  | { entries: ProcessTableEntry[]; failure?: undefined }
  | { entries?: undefined; failure: ProcessInspectionFailure };

const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 500;

/**
 * Descendants are only discoverable through the parent chain while the root is
 * alive; once it exits POSIX reparents them. Ownership is therefore sampled
 * while the root runs, at an interval that trades staleness against the cost
 * of a process-table read (a PowerShell CIM query on Windows).
 *
 * A registration that sets `sampleFamilyPromptly` also gets one sample right
 * away, so the root's identity and any early descendants are recorded before
 * the first interval.
 *
 * Limit: a descendant never observed while its parent was alive is not reaped
 * here. On Windows that includes a descendant whose parent spawns it and exits
 * between two samples, even though it still names that parent: a sample cannot
 * prove the parent's PID was not reused in between. On POSIX it includes any
 * descendant spawned within the last interval before an abrupt root exit.
 *
 * The sampler runs whenever any registration exists, which on Windows
 * includes every foreground Execute terminal.
 */
const OWNED_FAMILY_SAMPLE_INTERVAL_MS =
  process.platform === 'win32' ? 2_000 : 1_000;

const PROCESS_TABLE_TIMEOUT_MS = 10_000;
const PROCESS_TABLE_MAX_BUFFER_BYTES = 16 * 1024 * 1024;

/** Windows has no process groups. */
const UNKNOWN_PROCESS_GROUP = 0;

const WINDOWS_PROCESS_TABLE_COMMAND = [
  "$ErrorActionPreference = 'Stop'",
  `Get-CimInstance Win32_Process | ForEach-Object { '{0} {1} ${UNKNOWN_PROCESS_GROUP} {2}' -f $_.ProcessId, $_.ParentProcessId, $(if ($null -ne $_.CreationDate) { ${WINDOWS_CREATION_DATE_TOKEN} } else { '${UNKNOWN_START_TOKEN}' }) }`,
].join('; ');

function runProcessTableCommand(file: string, args: string[]): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      file,
      args,
      {
        // `ps -o lstart=` prints localized month names, and a start token that
        // differs by locale between reads would break identity matching.
        env: stripWholeProcessSandboxBridgeEnv({
          ...process.env,
          LC_ALL: 'C',
          LANG: 'C',
        }),
        timeout: PROCESS_TABLE_TIMEOUT_MS,
        maxBuffer: PROCESS_TABLE_MAX_BUFFER_BYTES,
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) {
          reject(error);
          return;
        }
        resolve(stdout);
      }
    );
  });
}

function parseProcessTable(output: string): ProcessTableEntry[] {
  const entries: ProcessTableEntry[] = [];

  for (const line of output.split('\n')) {
    const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S.*?)\s*$/.exec(line);
    if (!match) continue;
    const pid = Number(match[1]);
    const parentPid = Number(match[2]);
    const processGroupId = Number(match[3]);
    if (
      !Number.isSafeInteger(pid) ||
      !Number.isSafeInteger(parentPid) ||
      !Number.isSafeInteger(processGroupId)
    ) {
      continue;
    }
    entries.push({ pid, parentPid, processGroupId, startToken: match[4] });
  }

  return entries;
}

/**
 * Reduces a spawn failure to a bounded category. The error object itself is
 * never logged or propagated: its `message` contains the executed command line
 * and the child's stderr.
 */
function classifyProcessInspectionFailure(
  error: unknown
): ProcessInspectionFailure {
  if (typeof error !== 'object' || error === null) {
    return { reason: 'spawn-failed' };
  }
  if (
    ('killed' in error && error.killed === true) ||
    ('signal' in error && error.signal)
  ) {
    return { reason: 'timed-out' };
  }
  const code = 'code' in error ? error.code : undefined;
  if (typeof code === 'string') {
    return { reason: 'spawn-failed', errnoCode: code };
  }
  if (typeof code === 'number') {
    return { reason: 'nonzero-exit', exitCode: code };
  }
  return { reason: 'spawn-failed' };
}

async function readProcessTable(): Promise<ProcessTableRead> {
  let stdout: string;
  try {
    stdout =
      process.platform === 'win32'
        ? await withWindowsPowerShellFallback((powershell) =>
            runProcessTableCommand(powershell, [
              '-NoProfile',
              '-NonInteractive',
              '-Command',
              WINDOWS_PROCESS_TABLE_COMMAND,
            ])
          )
        : await runProcessTableCommand('ps', [
            '-Ao',
            'pid=,ppid=,pgid=,lstart=',
          ]);
  } catch (error) {
    return { failure: classifyProcessInspectionFailure(error) };
  }

  const entries = parseProcessTable(stdout);

  // A machine always has running processes, so an empty read is a broken
  // probe. Accepting it as an empty table would look exactly like "every owned
  // process already exited" and would silently release ownership.
  if (entries.length === 0) {
    return { failure: { reason: 'empty-table' } };
  }

  return { entries };
}

/**
 * Whether a recorded root, or for a POSIX group leader any member of its
 * group, may still be running. EPERM means it exists under another user.
 */
function isPidOrGroupAlive(pid: number, processGroup: boolean): boolean {
  for (const target of processGroup ? [pid, -pid] : [pid]) {
    try {
      process.kill(target, 0);
      return true;
    } catch (error) {
      if (getErrorCode(error) === 'EPERM') return true;
    }
  }
  return false;
}

/**
 * Walks breadth-first below `root`, descending into each child `adopt`
 * accepts. Only children no older than their parent are offered: on Windows
 * a live PID can still be named as parent by children of an earlier holder,
 * which were created before it.
 */
function walkLiveDescendants(
  root: ProcessTableEntry,
  childrenByParent: ReadonlyMap<number, readonly ProcessTableEntry[]>,
  adopt: (child: ProcessTableEntry) => boolean
): void {
  const queue = [root];
  for (let index = 0; index < queue.length; index += 1) {
    const parent = queue[index]!;
    for (const child of childrenByParent.get(parent.pid) ?? []) {
      if (
        (compareOrderedStartTokens(child.startToken, parent.startToken) ?? 0) >=
          0 &&
        adopt(child)
      ) {
        queue.push(child);
      }
    }
  }
}

function indexProcessTable(entries: readonly ProcessTableEntry[]): {
  byPid: Map<number, ProcessTableEntry>;
  childrenByParent: Map<number, ProcessTableEntry[]>;
} {
  const byPid = new Map<number, ProcessTableEntry>();
  const childrenByParent = new Map<number, ProcessTableEntry[]>();
  for (const entry of entries) {
    byPid.set(entry.pid, entry);
    const siblings = childrenByParent.get(entry.parentPid);
    if (siblings) {
      siblings.push(entry);
    } else {
      childrenByParent.set(entry.parentPid, [entry]);
    }
  }
  return { byPid, childrenByParent };
}

/**
 * Descriptors one `readFamilyFilesOpenForWriting` call inspects at most,
 * shared evenly by the families, so a server holding thousands of sockets
 * costs a bounded scan instead of flooding the I/O thread pool, and cannot
 * use up another family's share.
 */
const FAMILY_OPEN_FILES_MAX_DESCRIPTORS = 4096;

/**
 * The regular files each root's process family (the root and its live
 * descendants) holds open for writing, by root, for telling a background
 * command that writes from an idle one. Roots no longer in the table are left
 * out. Undefined when the process table cannot be read, or anywhere
 * `canReadFilesOpenForWriting` is false.
 */
export async function readFamilyFilesOpenForWriting(
  rootPids: readonly number[]
): Promise<Map<number, Map<string, OpenFileStamp>> | undefined> {
  if (!canReadFilesOpenForWriting()) return undefined;
  const { entries, failure } = await readProcessTable();
  if (!entries) {
    logWarn('[Agent] Background process activity inspection failed', {
      reason: failure.reason,
      errnoCode: failure.errnoCode,
      exitCode: failure.exitCode,
    });
    return undefined;
  }
  const { byPid, childrenByParent } = indexProcessTable(entries);
  const families = new Map<number, number[]>();
  for (const rootPid of rootPids) {
    const root = byPid.get(rootPid);
    if (!root) continue;
    const memberPids = [rootPid];
    const visited = new Set([rootPid, process.pid]);
    walkLiveDescendants(root, childrenByParent, (child) => {
      if (visited.has(child.pid)) return false;
      visited.add(child.pid);
      memberPids.push(child.pid);
      return true;
    });
    families.set(rootPid, memberPids);
  }
  const maxDescriptorsPerFamily = Math.floor(
    FAMILY_OPEN_FILES_MAX_DESCRIPTORS / Math.max(1, families.size)
  );
  const filesByRoot = new Map<number, Map<string, OpenFileStamp>>();
  for (const [rootPid, memberPids] of families) {
    filesByRoot.set(
      rootPid,
      await readFilesOpenForWriting(memberPids, maxDescriptorsPerFamily)
    );
  }
  return filesByRoot;
}
function sendTreeKillSignal(
  pid: number,
  signal: NodeJS.Signals
): Promise<void> {
  return new Promise<void>((resolve) => {
    treeKill(pid, signal, (error) => {
      if (error) {
        const errnoCode = getErrorCode(error);
        if (errnoCode === 'ESRCH' || errnoCode === 'ENOENT') {
          logInfo('[Agent] Tracked process already exited before signal', {
            pid,
            signal,
          });
        } else {
          // `error.message` from tree-kill embeds the enumeration command line
          // and its stderr, so only the bounded classification is logged.
          logWarn('[Agent] Failed to send signal to tracked process', {
            pid,
            signal,
            errnoCode,
            errorName: error.name,
          });
        }
      } else {
        logInfo('[Agent] Sent signal to tracked process', {
          pid,
          signal,
        });
      }

      resolve();
    });
  });
}

/**
 * Service to track and manage spawned processes for proper cleanup on cancellation
 */
class ProcessTracker {
  // eslint-disable-next-line no-use-before-define
  private static instance: ProcessTracker;

  // Every tracker not yet disposed, so a process-wide memory sample can read
  // the ownership held by each agent scope. Weak, so a scope that is dropped
  // without disposing cannot be kept alive through this set; `dispose`
  // removes its tracker before any await.

  private static readonly liveTrackers = new Set<WeakRef<ProcessTracker>>();

  private readonly liveTrackerRef = new WeakRef(this);

  constructor() {
    ProcessTracker.liveTrackers.add(this.liveTrackerRef);
  }

  private static *iterateLiveTrackers(): Generator<ProcessTracker> {
    for (const ref of ProcessTracker.liveTrackers) {
      const tracker = ref.deref();
      if (tracker) yield tracker;
      else ProcessTracker.liveTrackers.delete(ref);
    }
  }

  // Attribution-only records keyed by root pid; see `recordOwnership`.
  private ownershipRecords: Map<number, OwnershipRecord> = new Map();

  // Map of toolId -> Set of process IDs
  private activeProcesses: Map<string, Set<number>> = new Map();

  // Map of pid -> process metadata
  private processMetadata: Map<number, ProcessInfo> = new Map();

  readonly removeExitSpoolSource = ExitSpool.addSource((spool) => {
    for (const envelope of this.endLiveProcesses()) spool.append(envelope);
  });

  // Map of tracked root pid -> descendants observed while that root was alive,
  // keyed by descendant pid. Entries outlive the root on purpose.
  private ownedFamilies: Map<number, Map<number, ProcessTableEntry>> =
    new Map();

  // Map of tracked root pid -> start token from its first observation after
  // registration. A live PID with a different token is a reused PID, whose
  // descendants must never be attributed to this registration.
  private rootStartTokens: Map<number, string> = new Map();

  // Map of tracked root pid -> other registrations observed inside its family.
  private nestedRegistrations: Map<number, Set<number>> = new Map();

  private familySampleTimer: NodeJS.Timeout | undefined;

  // A slow tick must never start a second process-table spawn (a PowerShell
  // CIM query on Windows), so a sample in flight skips rather than queues.
  private familySampleInFlight = false;

  // Registrations arriving before a queued prompt sample starts its read are
  // covered by that read, so bursts cost one table read rather than many.
  private promptFamilySampleQueued = false;

  // Registrations awaiting the queued prompt sample. The read is skipped when
  // none of them is still registered by the time it would start.
  private promptFamilySampleRequests: Map<number, ProcessInfo> = new Map();

  // Registrations whose `onRootGone` has already been called.
  private rootGoneNotified = new WeakSet<ProcessInfo>();

  private familyRefreshChain: Promise<void> = Promise.resolve();

  static getInstance(): ProcessTracker {
    if (!ProcessTracker.instance) {
      const tracker = new ProcessTracker();
      ProcessTracker.instance = tracker;
      // Hooks can spawn before TerminalService exists. Bind shutdown to this
      // process owner, not the ambient scope at the time shutdown runs.
      getShutdownCoordinator().registerHook(
        'tool-processes',
        () => tracker.killAllProcesses(),
        { priority: SHUTDOWN_HOOK_PRIORITY.ToolProcesses }
      );
    }
    return ProcessTracker.instance;
  }

  /**
   * Register a new process with the tracker
   */
  registerProcess(
    toolId: string,
    pid: number,
    metadata: Omit<ProcessInfo, 'toolId'>
  ): TrackedProcessRegistration {
    logInfo('[Agent] Registering tracked process', {
      toolId,
      pid,
    });

    // Add to toolId -> pids mapping
    if (!this.activeProcesses.has(toolId)) {
      this.activeProcesses.set(toolId, new Set());
    }
    this.activeProcesses.get(toolId)!.add(pid);

    // Store metadata
    const info: ProcessInfo = { ...metadata, toolId };
    this.processMetadata.set(pid, info);
    this.startFamilySampling();
    if (info.sampleFamilyPromptly) {
      this.requestPromptFamilySample(pid, info);
    }

    let registered = true;
    // The registration can be dropped elsewhere (tool cancellation, shutdown)
    // and its PID re-registered by another owner, whose family is not ours.
    const isCurrent = () =>
      registered && this.processMetadata.get(pid) === info;
    return {
      reapOwnedFamily: async () =>
        isCurrent()
          ? this.terminateOwnedFamily({
              rootPid: pid,
              signal: 'SIGTERM',
              registration: info,
              trigger: ProcessCleanupTrigger.OwnerReap,
            })
          : OwnedFamilyReapOutcome.None,
      unregister: () => {
        const current = isCurrent();
        registered = false;
        if (current) {
          this.unregisterProcess(toolId, pid);
        } else {
          this.releaseStaleToolMembership(toolId, pid);
        }
      },
      kill: async (signal = 'SIGTERM') => {
        if (!isCurrent()) {
          registered = false;
          this.releaseStaleToolMembership(toolId, pid);
          return;
        }
        await this.killProcess(
          pid,
          signal,
          info,
          ProcessCleanupTrigger.OwnerKill
        );
        if (isCurrent()) {
          this.unregisterProcess(toolId, pid);
        } else {
          this.releaseStaleToolMembership(toolId, pid);
        }
        registered = false;
      },
    };
  }

  /**
   * Records who started a process whose owner terminates it itself, for
   * memory attribution only. Unlike `registerProcess` the record is never
   * signalled, never starts family sampling, and is never handed to the exit
   * courier, so recording ownership changes no cleanup behavior.
   *
   * The owner calls the returned release once the process exits or the owner
   * closes. A record whose process (and, for a group leader, whole group) is
   * gone is pruned on the next record or snapshot, so a missed release
   * cannot accumulate records. With `retainWhileGroupAlive`, a release while
   * the group still has members leaves the record to that pruning instead,
   * so children that outlive the root stay attributed.
   */
  recordOwnership(
    source: ProcessSource,
    pid: number,
    {
      processGroup = false,
      retainWhileGroupAlive = false,
    }: { processGroup?: boolean; retainWhileGroupAlive?: boolean } = {}
  ): () => void {
    this.pruneExitedOwnership();
    const record: OwnershipRecord = {
      source,
      processGroup: processGroup && process.platform !== 'win32',
      recordedAtMs: Date.now(),
    };
    this.ownershipRecords.set(pid, record);
    return () => {
      if (this.ownershipRecords.get(pid) !== record) return;
      if (
        retainWhileGroupAlive &&
        record.processGroup &&
        isPidOrGroupAlive(-pid, false)
      ) {
        return;
      }
      this.ownershipRecords.delete(pid);
    };
  }

  private pruneExitedOwnership(): void {
    for (const [pid, record] of this.ownershipRecords) {
      if (!isPidOrGroupAlive(pid, record.processGroup)) {
        this.ownershipRecords.delete(pid);
      }
    }
  }

  /**
   * Copies every live ownership record in this process, across agent
   * scopes. A PID held by both kinds of record is reported once, from its
   * registration, which carries the stronger identity.
   */
  static getOwnershipSnapshot(): ProcessOwnershipRoot[] {
    const roots = new Map<number, ProcessOwnershipRoot>();
    const trackers = Array.from(ProcessTracker.iterateLiveTrackers());
    for (const tracker of trackers) {
      for (const [pid, info] of tracker.processMetadata) {
        if (roots.has(pid)) continue;
        const startToken = tracker.rootStartTokens.get(pid);
        roots.set(pid, {
          pid,
          source: info.source ?? ProcessSource.Other,
          ...(startToken !== undefined && startToken !== UNKNOWN_START_TOKEN
            ? { startToken }
            : {}),
          recordedAtMs: info.startTime,
          processGroup:
            info.detachedProcessGroup === true && process.platform !== 'win32',
          recordedDescendants: Array.from(
            tracker.ownedFamilies.get(pid)?.values() ?? [],
            (owned) => ({ pid: owned.pid, startToken: owned.startToken })
          ),
        });
      }
    }
    for (const tracker of trackers) {
      tracker.pruneExitedOwnership();
      for (const [pid, record] of tracker.ownershipRecords) {
        if (roots.has(pid)) continue;
        roots.set(pid, { pid, ...record, recordedDescendants: [] });
      }
    }
    return Array.from(roots.values());
  }

  /** Ends an agent scope's tracker: retires it, then kills what it owns. */
  async dispose(): Promise<void> {
    ProcessTracker.liveTrackers.delete(this.liveTrackerRef);
    this.ownershipRecords.clear();
    try {
      await this.killAllProcesses(
        'SIGTERM',
        ProcessCleanupTrigger.SessionClose
      );
    } finally {
      this.removeExitSpoolSource();
    }
  }

  /**
   * Drops `pid` from a superseded registration's tool without touching the
   * metadata, which now belongs to the owner that re-registered the PID.
   * Leaving it would let `killToolProcesses(toolId)` signal that other owner.
   */
  private releaseStaleToolMembership(toolId: string, pid: number): void {
    if (this.processMetadata.get(pid)?.toolId === toolId) {
      return;
    }
    const pids = this.activeProcesses.get(toolId);
    if (!pids?.delete(pid)) {
      return;
    }
    if (pids.size === 0) {
      this.activeProcesses.delete(toolId);
    }
  }

  /**
   * Unregister a process when it exits naturally
   */
  unregisterProcess(toolId: string, pid: number): void {
    logInfo('[Agent] Unregistering tracked process', {
      toolId,
      pid,
    });

    // Remove from toolId mapping
    const pids = this.activeProcesses.get(toolId);
    if (pids) {
      pids.delete(pid);
      if (pids.size === 0) {
        this.activeProcesses.delete(toolId);
      }
    }

    this.forgetRegistration(pid);
    this.stopFamilySamplingWhenIdle();
  }

  private forgetRegistration(pid: number): void {
    this.processMetadata.delete(pid);
    this.ownedFamilies.delete(pid);
    this.rootStartTokens.delete(pid);
    this.nestedRegistrations.delete(pid);
    // A later registration can reuse this PID; it must not inherit the
    // nesting relationships observed for this one.
    for (const nested of this.nestedRegistrations.values()) {
      nested.delete(pid);
    }
  }

  /**
   * Kill all processes associated with a tool
   */
  async killToolProcesses(
    toolId: string,
    signal: NodeJS.Signals = 'SIGTERM',
    trigger: ProcessCleanupTrigger = ProcessCleanupTrigger.ToolCancel
  ): Promise<void> {
    const pids = this.activeProcesses.get(toolId);
    if (!pids || pids.size === 0) {
      logInfo('[Agent] No processes to kill for tool', {
        toolId,
      });
      return;
    }

    logInfo('[Agent] Killing processes for tool', {
      toolId,
      pids: Array.from(pids),
      signal,
    });

    const targets = Array.from(pids, (pid) => ({
      pid,
      metadata: this.processMetadata.get(pid),
    }));
    await Promise.allSettled(
      targets.map(({ pid, metadata }) =>
        this.killProcess(pid, signal, metadata, trigger)
      )
    );

    // A PID dropped and re-registered during the kill belongs to its new
    // registration, whose tracking must survive this cleanup.
    const toolPids = this.activeProcesses.get(toolId);
    for (const { pid, metadata } of targets) {
      if (!this.isSuperseded(pid, metadata)) {
        toolPids?.delete(pid);
        this.forgetRegistration(pid);
      } else if (this.processMetadata.get(pid)?.toolId !== toolId) {
        toolPids?.delete(pid);
      }
    }
    if (toolPids?.size === 0) {
      this.activeProcesses.delete(toolId);
    }
    this.stopFamilySamplingWhenIdle();
  }

  /**
   * Get the PIDs registered for a given tool
   */
  getToolPids(toolId: string): number[] {
    const pids = this.activeProcesses.get(toolId);
    return pids ? Array.from(pids) : [];
  }

  /**
   * Get the number of tools with tracked processes
   */
  getTrackedToolCount(): number {
    return this.activeProcesses.size;
  }

  /**
   * Kill all tracked processes
   */
  async killAllProcesses(
    signal: NodeJS.Signals = 'SIGTERM',
    trigger: ProcessCleanupTrigger = ProcessCleanupTrigger.ProcessExit
  ): Promise<void> {
    if (getEnv().extras.preserveBackgroundProcesses) {
      Metrics.addToCounter(Metric.CLI_PROCESS_FAMILY_CLEANUP_COUNT, 1, {
        outcome: 'preserved',
        count: this.processMetadata.size,
        context: trigger,
      });
      logInfo('[Agent] Preserving tracked processes on shutdown', {
        reason: 'FACTORY_PRESERVE_BACKGROUND_PROCESSES',
      });
      return;
    }

    logInfo('[Agent] Killing all tracked processes', {
      count: this.processMetadata.size,
      totalTools: this.activeProcesses.size,
    });

    const allToolIds = Array.from(this.activeProcesses).flatMap(
      ([toolId, pids]) =>
        Array.from(pids).every(
          (pid) => this.processMetadata.get(pid)?.releasedByOwner === true
        )
          ? []
          : [toolId]
    );
    const killPromises = allToolIds.map((toolId) =>
      this.killToolProcesses(toolId, signal, trigger)
    );

    await Promise.allSettled(killPromises);
  }

  /**
   * SIGKILLs every live tracked POSIX process group at once, for an owner
   * that is gone and so cannot wait out `killAllProcesses`' grace period:
   * one synchronous signal reaches every member, so no hook or tool
   * descendant in it outlives the owner and writes to the workspace after
   * the shell has its prompt back. Returns the roots it could not end this
   * way: every other live root, and on Windows every registered root, since
   * one that died in an unfinished kill can leave children naming it.
   */
  private killLiveProcessGroups(): Array<[number, ProcessInfo]> {
    if (getEnv().extras.preserveBackgroundProcesses) return [];
    const survivors: Array<[number, ProcessInfo]> = [];
    for (const [pid, metadata] of this.processMetadata) {
      if (process.platform === 'win32') {
        survivors.push([pid, metadata]);
      } else if (!this.isProcessRunning(pid, metadata)) {
        continue;
      } else if (metadata.detachedProcessGroup) {
        this.killProcessGroupNow(pid);
      } else {
        survivors.push([pid, metadata]);
      }
    }
    return survivors;
  }

  /**
   * Ends every tracked tree still running when an exit on schedule stops
   * waiting on the kills `killAllProcesses` started (or never got to).
   * Process groups end at once; every other root is returned for a courier,
   * which ends its tree once this process is gone.
   */
  private endLiveProcesses(): ExitEnvelopeInput[] {
    return this.killLiveProcessGroups().map(([pid, metadata]) => ({
      kind: ExitEnvelopeKind.Reap,
      pid,
      processGroup: metadata.detachedProcessGroup === true,
      graceMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS,
      startedAtMs: metadata.startTime,
    }));
  }

  /**
   * `endLiveProcesses` for an owner that is gone, handing what a group kill
   * cannot end to a courier now: this process may not live to its own exit
   * (on Windows a child dies with its parent).
   */
  handOffLiveProcesses(): Promise<void> {
    return dispatchExitEnvelopes(this.endLiveProcesses());
  }

  /**
   * The group's id is its leader's pid, which the OS does not reuse while
   * any member remains, so a live group is still the one this tracker
   * spawned.
   */
  private killProcessGroupNow(pid: number): void {
    try {
      process.kill(-pid, 'SIGKILL');
    } catch (error) {
      const errnoCode = getErrorCode(error);
      if (errnoCode !== 'ESRCH') {
        logWarn('[Agent] Failed to kill tracked process group at exit', {
          pid,
          errnoCode,
        });
      }
    }
  }

  /**
   * Kill a single process with graceful shutdown attempt
   */
  private async killProcess(
    pid: number,
    signal: NodeJS.Signals,
    metadata: ProcessInfo | undefined,
    trigger: ProcessCleanupTrigger
  ): Promise<void> {
    try {
      if (!this.isProcessRunning(pid, metadata)) {
        logInfo('[Agent] Tracked process already exited', {
          pid,
        });
      } else {
        // Record the family before signalling: once the root is gone its
        // descendants are reparented and can no longer be attributed to it.
        // The same read decides which signal may be used below, so it has a
        // purpose even when nothing new is discovered.
        const liveProcesses = await this.refreshOwnedFamilies();
        if (this.isSuperseded(pid, metadata)) {
          logInfo(
            '[Agent] Registration was replaced before its kill could signal',
            { pid }
          );
        } else if (this.rootIdentityLost(pid, liveProcesses, metadata)) {
          logWarn(
            '[Agent] Registered PID no longer identifies the registered process',
            { pid }
          );
        } else {
          await this.signalRoot(pid, signal, liveProcesses, metadata);
        }
      }
    } catch (error) {
      // Process might have already exited or we don't have permission
      logWarn('[Agent] Failed to kill tracked process', {
        pid,
        errnoCode: getErrorCode(error),
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }

    // Root liveness is not evidence of family liveness: a tracked root that
    // exited (or was just killed) can leave descendants of its own running.
    try {
      await this.terminateOwnedFamily({
        rootPid: pid,
        signal,
        registration: metadata,
        trigger,
      });
    } catch (error) {
      logWarn('[Agent] Owned-family cleanup failed', {
        pid,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  /**
   * Whether a different registration now holds `pid`, checked after every
   * await that a PID-keyed cleanup continues from. Only a successor counts:
   * an owner unregistering mid-kill (a hook closing once its root exits) must
   * not stop the escalation of processes this cleanup already began killing.
   */
  private isSuperseded(
    pid: number,
    registration: ProcessInfo | undefined
  ): boolean {
    const current = this.processMetadata.get(pid);
    return current !== undefined && current !== registration;
  }

  /**
   * Whether the registered root's PID no longer identifies the process first
   * observed for this registration: it is held by a different process, or it
   * is gone. Such a PID must never be signalled on the registration's behalf.
   *
   * Without a recorded identity (the root was never observed, or the process
   * table cannot be read) this answers no and the root is signalled on PID
   * liveness alone, as before identity tracking: refusing would leave
   * cancellation unable to stop any tool while inspection is failing. A root
   * missing from a readable table has exited; it is only still signalled as a
   * POSIX group leader, whose group ID the OS does not reuse while members
   * remain.
   */
  private rootIdentityLost(
    pid: number,
    liveProcesses: Map<number, ProcessTableEntry> | undefined,
    metadata?: ProcessInfo
  ): boolean {
    const recorded = this.rootStartTokens.get(pid);
    if (
      !liveProcesses ||
      recorded === undefined ||
      recorded === UNKNOWN_START_TOKEN
    ) {
      return false;
    }
    const live = liveProcesses.get(pid);
    if (live) {
      return live.startToken !== recorded;
    }
    return !(
      metadata?.detachedProcessGroup === true && process.platform !== 'win32'
    );
  }

  private async signalRoot(
    pid: number,
    signal: NodeJS.Signals,
    liveProcesses: Map<number, ProcessTableEntry> | undefined,
    metadata?: ProcessInfo
  ): Promise<void> {
    // A group signal reaches every member of the group, including a
    // separately registered process that never left it, so it is only
    // used once the group is known to hold no other registration.
    const mayKillProcessGroup =
      metadata?.detachedProcessGroup === true &&
      process.platform !== 'win32' &&
      this.processGroupHasNoOtherRegistration(pid, liveProcesses);

    const sendSignal = async (sig: NodeJS.Signals) => {
      if (mayKillProcessGroup) {
        try {
          process.kill(-pid, sig);
        } catch (error) {
          const errnoCode = getErrorCode(error);
          if (errnoCode !== 'ESRCH') {
            logWarn('[Agent] Failed to signal tracked process group', {
              pid,
              signal: sig,
              errnoCode,
              errorName: error instanceof Error ? error.name : 'unknown',
            });
          }
        }
        return;
      }
      await this.signalRespectingRegistrations(pid, sig, liveProcesses, pid);
    };

    await sendSignal(signal);

    const exited = await this.waitForProcessExit(
      pid,
      GRACEFUL_SHUTDOWN_TIMEOUT_MS,
      metadata
    );

    if (
      !exited &&
      !this.isSuperseded(pid, metadata) &&
      this.isProcessRunning(pid, metadata)
    ) {
      logWarn('[Agent] Tracked process did not exit gracefully, forcing kill', {
        pid,
      });

      await sendSignal('SIGKILL');
      await this.waitForProcessExit(
        pid,
        GRACEFUL_SHUTDOWN_TIMEOUT_MS,
        metadata
      );
    }
  }

  private startFamilySampling(): void {
    if (this.familySampleTimer || this.processMetadata.size === 0) {
      return;
    }

    this.familySampleTimer = setInterval(() => {
      void this.sampleOwnedFamilies();
    }, OWNED_FAMILY_SAMPLE_INTERVAL_MS);
    this.familySampleTimer.unref?.();
  }

  /**
   * Queues one family sample through the serialized refresh chain without
   * waiting for the next interval tick. The timer is unref'd so a pending
   * sample never holds the process open.
   */
  private requestPromptFamilySample(pid: number, info: ProcessInfo): void {
    this.promptFamilySampleRequests.set(pid, info);
    if (this.promptFamilySampleQueued) {
      return;
    }
    this.promptFamilySampleQueued = true;
    const timer = setTimeout(() => {
      void this.refreshOwnedFamilies(() => {
        this.promptFamilySampleQueued = false;
        const requests = Array.from(this.promptFamilySampleRequests);
        this.promptFamilySampleRequests.clear();
        return requests.some(
          ([requestedPid, requestedInfo]) =>
            this.processMetadata.get(requestedPid) === requestedInfo
        );
      });
    }, 0);
    timer.unref?.();
  }

  private stopFamilySamplingWhenIdle(): void {
    if (this.processMetadata.size > 0 || !this.familySampleTimer) {
      return;
    }

    clearInterval(this.familySampleTimer);
    this.familySampleTimer = undefined;
  }

  private async sampleOwnedFamilies(): Promise<void> {
    if (this.familySampleInFlight) {
      return;
    }

    this.familySampleInFlight = true;
    try {
      await this.refreshOwnedFamilies();
    } finally {
      this.familySampleInFlight = false;
    }
  }

  /**
   * Re-reads the process table and reconciles the owned families.
   *
   * New descendants are discovered only below the live root whose identity
   * matches its first observation. Previously established ownership is kept
   * after the root exits, but only for entries whose (pid, start time)
   * identity still matches the live table, so a recycled PID can never
   * inherit ownership.
   *
   * Returns the live table indexed by pid, or undefined when the process
   * table could not be read - an inconclusive read, never an empty one. It is
   * also undefined when `shouldRead`, checked once this call's turn comes,
   * declines the read.
   *
   * Calls are serialized: the sampler and a cleanup can otherwise interleave
   * their read-modify-write of the family maps, and the later writer would
   * discard descendants the earlier read had just discovered. Each call still
   * performs its own fresh read, so no caller acts on another's snapshot.
   */
  async refreshOwnedFamilies(
    shouldRead?: () => boolean
  ): Promise<Map<number, ProcessTableEntry> | undefined> {
    const runExclusively = async () => {
      if (shouldRead && !shouldRead()) {
        return undefined;
      }
      return this.reconcileOwnedFamilies();
    };
    const refresh = this.familyRefreshChain.then(
      runExclusively,
      runExclusively
    );
    this.familyRefreshChain = refresh.then(
      () => undefined,
      () => undefined
    );
    return refresh;
  }

  private async reconcileOwnedFamilies(): Promise<
    Map<number, ProcessTableEntry> | undefined
  > {
    // A root registered while the table was being read can be missing from
    // it without having exited; only the next read can judge it.
    const registeredBeforeRead = new Set(this.processMetadata.values());
    const { entries, failure } = await readProcessTable();
    if (!entries) {
      logWarn('[Agent] Tracked process inspection failed', {
        reason: failure.reason,
        errnoCode: failure.errnoCode,
        exitCode: failure.exitCode,
      });
      return undefined;
    }

    const { byPid, childrenByParent } = indexProcessTable(entries);

    const rootsGone: ProcessInfo[] = [];
    for (const [rootPid, info] of this.processMetadata) {
      const family = new Map<number, ProcessTableEntry>();

      for (const owned of this.ownedFamilies.get(rootPid)?.values() ?? []) {
        if (byPid.get(owned.pid)?.startToken !== owned.startToken) {
          continue;
        }
        // A registration boundary can appear after capture, so recorded PIDs
        // are retained here and filtered at termination, which is the single
        // place that decides whether this root may kill them.
        family.set(owned.pid, owned);
        if (this.processMetadata.has(owned.pid)) {
          this.recordNestedRegistration(rootPid, owned.pid);
        }
      }

      const liveRoot = byPid.get(rootPid);
      if (liveRoot && !this.rootStartTokens.has(rootPid)) {
        this.rootStartTokens.set(rootPid, liveRoot.startToken);
      }
      const rootStartToken = this.rootStartTokens.get(rootPid);
      // A root absent from a readable table has exited even if it was never
      // observed; a different start token means its PID was reused.
      if (
        info.onRootGone &&
        registeredBeforeRead.has(info) &&
        !this.rootGoneNotified.has(info) &&
        (!liveRoot ||
          (rootStartToken !== undefined &&
            liveRoot.startToken !== rootStartToken))
      ) {
        this.rootGoneNotified.add(info);
        rootsGone.push(info);
      }

      const visited = new Set<number>([rootPid, process.pid]);
      const adopt = (child: ProcessTableEntry): boolean => {
        if (visited.has(child.pid)) return false;
        visited.add(child.pid);
        // A separately registered PID is its own cleanup boundary: it and
        // everything below it belong to that registration, not this root.
        if (this.processMetadata.has(child.pid)) {
          this.recordNestedRegistration(rootPid, child.pid);
          return false;
        }
        family.set(child.pid, child);
        return true;
      };

      // Children are discovered only below live parents whose identity is
      // proven. A child still naming an exited parent is never adopted: a
      // short-lived process can reuse that PID, spawn it, and exit between two
      // samples, so no sample proves who created it.
      if (
        liveRoot &&
        rootStartToken !== UNKNOWN_START_TOKEN &&
        liveRoot.startToken === rootStartToken
      ) {
        walkLiveDescendants(liveRoot, childrenByParent, adopt);
      }

      if (family.size > 0) {
        this.ownedFamilies.set(rootPid, family);
      } else {
        this.ownedFamilies.delete(rootPid);
      }
    }

    // Notified after the loop, since an owner may unregister in response.
    for (const info of rootsGone) {
      try {
        info.onRootGone?.();
      } catch (error) {
        logWarn('[Agent] Root-exit callback failed', {
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      }
    }

    return byPid;
  }

  private recordNestedRegistration(rootPid: number, nestedPid: number): void {
    const nested = this.nestedRegistrations.get(rootPid);
    if (nested) {
      nested.add(nestedPid);
    } else {
      this.nestedRegistrations.set(rootPid, new Set([nestedPid]));
    }
  }

  /**
   * Starts the `cli_process_family_cleanup_*` report of one family cleanup.
   * Every cleanup owner reports through it, so an outcome and a survivor
   * count mean the same thing for every `processSource` and `context`.
   *
   * Survivor counts are recorded only for `terminated` (always zero) and for
   * `survivors` (each verified count, split by `kind`). Escaped descendants
   * are recorded only when some survive.
   */
  startFamilyCleanupReport(labels: {
    processSource: ProcessSource;
    context: ProcessCleanupTrigger;
  }): FamilyCleanupReport {
    Metrics.addToCounter(Metric.CLI_PROCESS_FAMILY_CLEANUP_COUNT, 1, {
      ...labels,
      outcome: 'attempted',
    });
    return {
      finish: (outcome, survivors) => {
        Metrics.addToCounter(Metric.CLI_PROCESS_FAMILY_CLEANUP_COUNT, 1, {
          ...labels,
          outcome,
        });
        const counts: FamilyCleanupSurvivors | undefined =
          outcome === OwnedFamilyReapOutcome.Terminated
            ? { targeted: 0 }
            : outcome === OwnedFamilyReapOutcome.Survivors
              ? survivors
              : undefined;
        if (counts?.targeted !== undefined) {
          Metrics.recordHistogram(
            Metric.CLI_PROCESS_FAMILY_CLEANUP_SURVIVOR_COUNT,
            counts.targeted,
            { ...labels, outcome, kind: FamilyCleanupSurvivorKind.Targeted }
          );
        }
        if (counts?.escaped) {
          Metrics.recordHistogram(
            Metric.CLI_PROCESS_FAMILY_CLEANUP_SURVIVOR_COUNT,
            counts.escaped,
            { ...labels, outcome, kind: FamilyCleanupSurvivorKind.Escaped }
          );
        }
        return outcome;
      },
    };
  }

  /**
   * Terminates the descendants recorded for a root, whether or not the root
   * itself is still alive. Only descendants whose recorded identity still
   * matches the live process table are touched.
   */
  private async terminateOwnedFamily({
    rootPid,
    signal,
    registration,
    trigger,
  }: {
    rootPid: number;
    signal: NodeJS.Signals;
    /** The registration this cleanup acts for, as it was when it started. */
    registration: ProcessInfo | undefined;
    trigger: ProcessCleanupTrigger;
  }): Promise<OwnedFamilyReapOutcome> {
    const report = this.startFamilyCleanupReport({
      processSource: registration?.source ?? ProcessSource.Other,
      context: trigger,
    });
    const finish = (outcome: OwnedFamilyReapOutcome, targeted?: number) =>
      report.finish(outcome, { targeted });
    // The family maps are keyed by PID. If the registration is dropped and
    // the PID re-registered during an await, they describe the successor.
    const stillOwned = () => !this.isSuperseded(rootPid, registration);
    if (!stillOwned() || (this.ownedFamilies.get(rootPid)?.size ?? 0) === 0) {
      return finish(OwnedFamilyReapOutcome.None);
    }

    const liveProcesses = await this.refreshOwnedFamilies();
    if (!stillOwned()) {
      return finish(OwnedFamilyReapOutcome.None);
    }
    if (!liveProcesses) {
      logWarn('[Agent] Owned-family cleanup is inconclusive', {
        pid: rootPid,
        reason: 'process-inspection-failed',
      });
      return finish(OwnedFamilyReapOutcome.InspectionFailed);
    }

    const targets = Array.from(
      this.ownedFamilies.get(rootPid)?.values() ?? []
    ).filter((owned) =>
      this.isOwnedDescendantKillable(owned, liveProcesses, rootPid)
    );
    if (targets.length === 0) {
      return finish(OwnedFamilyReapOutcome.None);
    }

    logInfo('[Agent] Terminating owned descendants', {
      pid: rootPid,
      count: targets.length,
      signal,
    });

    await Promise.allSettled(
      targets.map(async (owned) => {
        if (!stillOwned()) {
          return;
        }
        await this.signalRespectingRegistrations(
          owned.pid,
          signal,
          liveProcesses,
          rootPid
        );
        if (
          (await this.waitForProcessExit(
            owned.pid,
            GRACEFUL_SHUTDOWN_TIMEOUT_MS
          )) ||
          !stillOwned()
        ) {
          return;
        }
        await this.signalRespectingRegistrations(
          owned.pid,
          'SIGKILL',
          liveProcesses,
          rootPid
        );
        await this.waitForProcessExit(owned.pid, GRACEFUL_SHUTDOWN_TIMEOUT_MS);
      })
    );

    // A requested termination is not a verified one: confirm against a fresh
    // table read and report survivors separately from an unverifiable result.
    const verification = await this.refreshOwnedFamilies();
    if (!verification) {
      logWarn('[Agent] Owned-family cleanup could not be verified', {
        pid: rootPid,
        reason: 'process-inspection-failed',
        outcome: 'unverified',
        count: targets.length,
      });
      return finish(OwnedFamilyReapOutcome.InspectionFailed);
    }

    const survivorCount = targets.filter(
      (owned) => verification.get(owned.pid)?.startToken === owned.startToken
    ).length;
    if (survivorCount > 0) {
      logWarn('[Agent] Owned descendants survived cleanup', {
        pid: rootPid,
        outcome: 'survivors',
        count: targets.length,
        errorCount: survivorCount,
      });
      return finish(OwnedFamilyReapOutcome.Survivors, survivorCount);
    }

    logInfo('[Agent] Owned descendants terminated', {
      pid: rootPid,
      outcome: 'verified',
      count: targets.length,
    });
    return finish(OwnedFamilyReapOutcome.Terminated);
  }

  /**
   * Signals one approved target without letting the signal cross into a
   * separately registered subtree.
   *
   * tree-kill is kept whenever the target's live subtree holds no other
   * registration, because it also reaps descendants spawned since the last
   * sample. When another registration does sit below the target, only the
   * target itself is signalled; its own unregistered descendants are recorded
   * separately and are signalled as targets in their own right, each after
   * passing the same boundary checks.
   */
  private async signalRespectingRegistrations(
    targetPid: number,
    signal: NodeJS.Signals,
    liveProcesses: Map<number, ProcessTableEntry> | undefined,
    rootPid: number
  ): Promise<void> {
    if (this.subtreeHasNoOtherRegistration(targetPid, liveProcesses, rootPid)) {
      await sendTreeKillSignal(targetPid, signal);
      return;
    }

    try {
      process.kill(targetPid, signal);
      logInfo(
        '[Agent] Sent signal to tracked process at a registration boundary',
        {
          pid: targetPid,
          signal,
        }
      );
    } catch (error) {
      const errnoCode = getErrorCode(error);
      if (errnoCode !== 'ESRCH') {
        logWarn(
          '[Agent] Failed to send signal to tracked process at a registration boundary',
          {
            pid: targetPid,
            signal,
            errnoCode,
            errorName: error instanceof Error ? error.name : 'unknown',
          }
        );
      }
    }
  }

  /**
   * Whether a tree-wide signal on `targetPid` is known not to reach another
   * registration. Without a readable table the answer is no whenever other
   * registrations exist at all: an unprovable boundary must not be crossed.
   */
  private subtreeHasNoOtherRegistration(
    targetPid: number,
    liveProcesses: Map<number, ProcessTableEntry> | undefined,
    rootPid: number
  ): boolean {
    // `others` is read live while `liveProcesses` is the caller's snapshot, so
    // a registration added after the snapshot is still counted here. That
    // asymmetry is deliberate: it can only make the boundary check stricter.
    const others = Array.from(this.processMetadata.keys()).filter(
      (pid) => pid !== targetPid && pid !== rootPid
    );
    if (others.length === 0) {
      return true;
    }
    if (!liveProcesses) {
      return false;
    }

    return !others.some(
      (pid) =>
        liveProcesses.has(pid) &&
        this.isDescendantOf(pid, targetPid, liveProcesses)
    );
  }

  /**
   * Whether a POSIX group signal on `rootPid` is known not to reach another
   * registration. Group membership is read from the table rather than inferred
   * from the parent chain: a reparented descendant keeps its process group.
   */
  private processGroupHasNoOtherRegistration(
    rootPid: number,
    liveProcesses: Map<number, ProcessTableEntry> | undefined
  ): boolean {
    const others = Array.from(this.processMetadata.keys()).filter(
      (pid) => pid !== rootPid
    );
    if (others.length === 0) {
      return true;
    }

    const group = liveProcesses?.get(rootPid)?.processGroupId;
    if (group === undefined || group === UNKNOWN_PROCESS_GROUP) {
      return false;
    }

    return !others.some(
      (pid) => liveProcesses?.get(pid)?.processGroupId === group
    );
  }

  private isDescendantOf(
    pid: number,
    ancestorPid: number,
    liveProcesses: Map<number, ProcessTableEntry>
  ): boolean {
    const visited = new Set<number>([pid]);
    let parentPid = liveProcesses.get(pid)?.parentPid;

    while (
      parentPid !== undefined &&
      parentPid > 1 &&
      !visited.has(parentPid)
    ) {
      if (parentPid === ancestorPid) {
        return true;
      }
      visited.add(parentPid);
      parentPid = liveProcesses.get(parentPid)?.parentPid;
    }

    return false;
  }

  private isOwnedDescendantKillable(
    owned: ProcessTableEntry,
    liveProcesses: Map<number, ProcessTableEntry>,
    rootPid: number
  ): boolean {
    if (owned.pid === process.pid || owned.pid === process.ppid) {
      return false;
    }

    // Ambiguous identity must never authorize a kill: the PID has to still be
    // held by the exact process that was observed as owned.
    const current = liveProcesses.get(owned.pid);
    if (
      !current ||
      current.startToken === UNKNOWN_START_TOKEN ||
      current.startToken !== owned.startToken
    ) {
      return false;
    }

    // A separately registered process has its own owner and cleanup boundary.
    if (this.processMetadata.has(owned.pid)) {
      return false;
    }

    // The parent chain loses a boundary once a nested registration's root
    // exits and the OS reparents its children, so ownership recorded by a
    // registration observed below this root is honored as a boundary too.
    // Only nested registrations count: this root's own pre-registration
    // capture of a nested subtree must never block the nested owner.
    for (const nestedPid of this.nestedRegistrations.get(rootPid) ?? []) {
      if (nestedPid === rootPid || !this.processMetadata.has(nestedPid)) {
        continue;
      }
      const recorded = this.ownedFamilies.get(nestedPid)?.get(owned.pid);
      if (recorded?.startToken === current.startToken) {
        return false;
      }
    }

    // The boundary covers the whole subtree below a separate registration,
    // including descendants recorded before that registration existed.
    return !this.hasSeparatelyRegisteredAncestor(
      current,
      liveProcesses,
      rootPid
    );
  }

  private hasSeparatelyRegisteredAncestor(
    entry: ProcessTableEntry,
    liveProcesses: Map<number, ProcessTableEntry>,
    rootPid: number
  ): boolean {
    const visited = new Set<number>([entry.pid]);
    let parentPid = entry.parentPid;

    // Stops at the root being cleaned: that registration is the owner here,
    // not a foreign boundary.
    while (parentPid > 1 && parentPid !== rootPid && !visited.has(parentPid)) {
      if (this.processMetadata.has(parentPid)) {
        return true;
      }
      visited.add(parentPid);
      const parent = liveProcesses.get(parentPid);
      if (!parent) {
        // The chain ends at a process that has already exited, so nothing
        // above can still own this one: it is genuinely orphaned, and killable.
        return false;
      }
      parentPid = parent.parentPid;
    }

    return false;
  }

  /**
   * Check if a process is still running
   */
  private isProcessRunning(pid: number, metadata?: ProcessInfo): boolean {
    try {
      // Sending signal 0 checks if process exists without actually sending a signal
      process.kill(
        metadata?.detachedProcessGroup && process.platform !== 'win32'
          ? -pid
          : pid,
        0
      );
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Wait for a process to exit with timeout
   */
  private async waitForProcessExit(
    pid: number,
    timeoutMs: number,
    metadata?: ProcessInfo
  ): Promise<boolean> {
    const startTime = Date.now();
    const checkInterval = 100; // Check every 100ms

    while (Date.now() - startTime < timeoutMs) {
      if (!this.isProcessRunning(pid, metadata)) {
        return true;
      }
      // eslint-disable-next-line no-promise-executor-return
      await new Promise((resolve) => setTimeout(resolve, checkInterval));
    }

    return false;
  }

  /**
   * Get active process information for debugging
   */
  getActiveProcessInfo(): {
    toolProcesses: Map<string, number[]>;
    processDetails: Map<number, ProcessInfo>;
    ownedDescendants: Map<number, number[]>;
  } {
    const toolProcesses = new Map<string, number[]>();

    for (const [toolId, pids] of this.activeProcesses) {
      toolProcesses.set(toolId, Array.from(pids));
    }

    const ownedDescendants = new Map<number, number[]>();
    for (const [rootPid, family] of this.ownedFamilies) {
      ownedDescendants.set(rootPid, Array.from(family.keys()));
    }

    return {
      toolProcesses,
      processDetails: new Map(this.processMetadata),
      ownedDescendants,
    };
  }
}

const ProcessTrackerClass = ProcessTracker;
const processTrackerDescriptor = createAgentServiceDescriptor({
  name: 'ProcessTracker',
  lifecycle: 'agent',
  create: () => new ProcessTracker(),
  dispose: (tracker: ProcessTracker) => tracker.dispose(),
});
const processTrackerSingleton = ProcessTrackerClass.getInstance();

function getProcessTracker(): ProcessTracker {
  return (
    getAgentScopedService(processTrackerDescriptor) ?? processTrackerSingleton
  );
}

/**
 * `recordOwnership` on the process-wide tracker, for owners whose processes
 * outlive the agent scope that started them.
 */
export function recordProcessWideOwnership(
  ...args: Parameters<ProcessTracker['recordOwnership']>
): () => void {
  return processTrackerSingleton.recordOwnership(...args);
}

/** See `ProcessTracker.getOwnershipSnapshot`. */
export function getProcessOwnershipSnapshot(): ProcessOwnershipRoot[] {
  return ProcessTrackerClass.getOwnershipSnapshot();
}

export const processTracker = new Proxy(processTrackerSingleton, {
  get: (_target, property) => {
    const target = getProcessTracker();
    const value = Reflect.get(target, property, target);
    return typeof value === 'function' ? value.bind(target) : value;
  },
});
