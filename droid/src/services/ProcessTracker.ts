import treeKill from 'tree-kill';

import {
  logInfo,
  logWarn,
  logWarnOnce,
  Metric,
  Metrics,
} from '@factory/logging';
import { getErrorCode } from '@factory/utils/errors/errorCode';

import { getEnv } from '@/environment';
import {
  canReadFilesOpenForWriting,
  readFilesOpenForWriting,
} from '@/perf-engine/procfs';
import type { OpenFileStamp } from '@/perf-engine/types';
import { EXIT_STOP_BUDGET_MS } from '@/repl/constants';
import { getAgentScopedService } from '@/runtime/agent/AgentRuntimeScope';
import { createAgentServiceDescriptor } from '@/runtime/agent/AgentServiceDescriptor';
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
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { classifySignalSendFailure, isPidGone } from '@/utils/process-utils';
import {
  indexProcessTable,
  isRunningAs,
  readProcessTable,
  walkLiveDescendants,
} from '@/utils/processTable';
import {
  endTree,
  killTreeNow,
  reconcileFamily,
  runs,
} from '@/utils/processTree';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import type {
  DistributiveOmit,
  OwnedTree,
  ProcessEvidence,
  ProcessIdentity,
  ProcessTableEntry,
  ProcessTableIndex,
  TreeEndOptions,
} from '@/utils/types';

/**
 * What shows a registered root still running (`runs`).
 *
 * `startToken` is the root's start token, read when it was spawned
 * (`readChildStartToken`). With the PID it identifies the root, so a later
 * holder of the PID is never sampled, attributed, or signalled as this
 * root. Without one the root is never matched in a table and none of its
 * family is recorded.
 *
 * `exitShown` is whether this process has been shown the root's exit
 * (`isExitShown`). It is what shows a root still running when its row
 * cannot be read: the host gave no start token at its spawn (under Node,
 * where the unit tests run, macOS and Windows have no reader at all), or
 * this process has no file descriptor left for the read. It is weaker than
 * a row: the runtime can collect a child off its main thread (a Linux
 * kernel without `pidfd_open`, a macOS child slow to become a zombie)
 * before it shows the exit, and the PID can be reused in between. A stop
 * that ends nothing on such a host would be worse. A function, so that the
 * child and its command line stay out of metadata that is listed for
 * debugging. A Windows stop does not read it: it ends a root whose PID
 * answers, unless the root has a start token that a readable table does
 * not show at that PID (`killWindowsRoot`).
 */
type RootEvidence = {
  startToken: string | undefined;
  exitShown: () => boolean;
};

type ProcessInfo = RootEvidence & {
  command: string;
  cwd: string;
  startTime: number;
  toolId: string;
  /** Who started the root; `Other` when omitted. */
  source?: ProcessSource;
  detachedProcessGroup?: boolean;
  /**
   * The registering owner signals and unregisters this process on every
   * shutdown path itself (`LocalTerminalService.releaseAll`), so the tracker
   * never ends it. `killAllProcesses` leaves it alone: dropping it first
   * would discard the recorded family the owner's reap depends on. An exit
   * hands it to the courier rather than killing its group: a root the
   * tracker ended would look to its owner like one that exited on its own.
   */
  releasedByOwner?: boolean;
  /**
   * Whether the root's command exited on its own, before any stop of it, as
   * the owner was shown (`escapedOf`, `killLiveProcessGroups`). Absent for
   * an owner that never leaves running what its root moved out of its group.
   */
  exitedOnItsOwn?: () => boolean;
  /**
   * Take one family sample right after registration instead of waiting for
   * the first interval. Only for roots whose short-lived children must be
   * recorded before they exit (Execute wrappers), so the extra read is not
   * paid for every hook.
   */
  sampleFamilyPromptly?: boolean;
  /**
   * Whether this root keeps the interval sample running. One that does not
   * has its family read right after registration (`sampleFamilyPromptly`)
   * and by each stop, and on the interval only while another registration
   * keeps that running. That is a POSIX foreground command, whose process
   * group ends the descendants that stay in it, so that it does not pay for
   * a read of every process each second it runs. What that gives up is a
   * descendant that leaves the group after the first read and whose parent
   * then exits before the stop: no read links it to the command any more.
   * Its owner can change it through the registration.
   */
  keepsIntervalSample: boolean;
  /**
   * Called once when a sample finds the root gone or its PID held by another
   * process. The tracker does not unregister on its own: only the owner knows
   * whether that exit is natural (release) or part of its own kill (reap
   * first, then release).
   */
  onRootGone?: () => void;
};

/**
 * Whether `FACTORY_PRESERVE_BACKGROUND_PROCESSES` leaves a process Droid
 * started running as a background process: `root` when a tracker holds it as
 * a registered root, no argument for any other process, which is a
 * background command or a descendant that left its command's process group.
 *
 * The setting's rule, said here for the three places that act on it:
 *
 * - Droid's exit and the close of an agent's scope end only a root its owner
 *   ends whatever the setting says. Those are the roots registered as
 *   released by their owner: a terminal service's foreground command and
 *   doctor's worker. The background tracker's root is the exception, and the
 *   source is asked because the registration cannot tell it apart: on
 *   Windows that tracker registers its roots as released by their owner so
 *   that it alone decides their lifetime, and it is the owner the setting is
 *   about.
 * - A background command is started so that it does not stop with Droid.
 * - The stop of a foreground command, whenever it comes, ends the command's
 *   process group and not what left it.
 *
 * No other stop asks. A hook's timeout or abort, a tool's cancel, a Script
 * worker's stop and the user's kill of a background command end their root
 * and what is recorded below it, with the setting as without. The eval
 * harness sets it so that a server a task started is still running for the
 * task's verifier once `droid exec` has exited.
 */
export function preservedAsBackground(root?: {
  releasedByOwner?: boolean;
  source?: ProcessSource;
}): boolean {
  return (
    getEnv().extras.preserveBackgroundProcesses &&
    !(
      root?.releasedByOwner === true &&
      root.source !== ProcessSource.BackgroundExecute
    )
  );
}

/**
 * Why a process-table read could not be trusted. Kept to a bounded set of
 * categories because cleanup telemetry must never carry a raw error message.
 */
type ProcessInspectionFailure = {
  reason: 'read-failed' | 'empty-table';
  /** Set when enumerating `/proc` failed with an errno. */
  errnoCode?: string;
};

/** See `ProcessTracker.recordOwnership`. */
interface OwnershipRecord {
  source: ProcessSource;
  processGroup: boolean;
  startToken: string;
}

type ProcessTableRead =
  | { table: ProcessTableIndex; failure?: undefined }
  | { table?: undefined; failure: ProcessInspectionFailure };

const GRACEFUL_SHUTDOWN_TIMEOUT_MS = 500;

/**
 * Descendants are only discoverable through the parent chain while the root is
 * alive; once it exits POSIX reparents them. Ownership is therefore sampled
 * while the root runs, at an interval that trades staleness against the cost
 * of a process-table read.
 *
 * A registration that sets `sampleFamilyPromptly` also gets one sample right
 * away, so any early descendants are recorded before the first interval.
 *
 * Limit: a descendant never observed while its parent was alive is not reaped
 * here. On Windows that includes a descendant whose parent spawns it and exits
 * between two samples, even though it still names that parent: a sample cannot
 * prove the parent's PID was not reused in between. On POSIX it includes any
 * descendant spawned within the last interval before an abrupt root exit.
 *
 * The sampler runs while a registration keeps it running, which a POSIX
 * foreground Execute terminal does not (`keepsIntervalSample`).
 */
const OWNED_FAMILY_SAMPLE_INTERVAL_MS =
  process.platform === 'win32' ? 2_000 : 1_000;

/**
 * Runs one tracker's or one owner's step of a shared table read, so a
 * failure in it stays its own: the other trackers still apply the table and
 * every caller waiting on the read still gets it.
 */
function runApart(
  step: 'family-reconciliation' | 'root-exit-callback',
  run: () => void
): void {
  try {
    run();
  } catch (error) {
    logWarn('[Agent] A step of a process-table read failed', {
      step,
      errorName: error instanceof Error ? error.name : 'unknown',
    });
  }
}

/**
 * The stop of the Script runs this process holds, set by ScriptRuns once it
 * starts; this module cannot import ScriptRuns, whose workers it tracks.
 */
let exitStop: (() => Promise<void>) | undefined;

/** Has every exit kill (`killForExit`) start `stop` first. */
export function stopBeforeExitKill(stop: () => Promise<void>): void {
  exitStop = stop;
}

async function inspectProcessTable(): Promise<ProcessTableRead> {
  let entries: ProcessTableEntry[];
  try {
    entries = await readProcessTable({ memory: false });
  } catch (error) {
    const errnoCode = getErrorCode(error);
    return {
      failure: {
        reason: 'read-failed',
        ...(errnoCode === undefined ? {} : { errnoCode }),
      },
    };
  }

  // A machine always has running processes, so an empty read is a broken
  // reader. Accepting it as an empty table would look exactly like "every
  // owned process already exited" and would silently release ownership.
  if (entries.length === 0) {
    return { failure: { reason: 'empty-table' } };
  }

  return { table: indexProcessTable(entries) };
}

function rootOf(pid: number, info: ProcessInfo): ProcessEvidence {
  return { pid, startToken: info.startToken, exitShown: info.exitShown };
}

/**
 * What a stop of a registered root, by its owner or by a courier, does with
 * a recorded descendant that has left the group the root leads
 * (`TreeEndOptions.escaped`). What a command moved out before exiting on its
 * own is left running; otherwise `preservedAsBackground` decides.
 */
function escapedOf(info: ProcessInfo): 'end' | 'count' | 'leave' {
  if (info.exitedOnItsOwn?.() === true) return 'leave';
  return preservedAsBackground() ? 'count' : 'end';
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
  const { table, failure } = await inspectProcessTable();
  if (!table) {
    logWarn('[Agent] Background process activity inspection failed', {
      reason: failure.reason,
      errnoCode: failure.errnoCode,
    });
    return undefined;
  }
  const { byPid, childrenByParent } = table;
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

/**
 * A round's sender error, with the signal that produced it, in the bounded
 * shape cleanup telemetry carries. `error.message` embeds the command line and
 * stderr and is never kept.
 */
interface SignalFailure {
  signal: NodeJS.Signals;
  errnoCode?: string;
  exitCode?: number;
  errorName: string;
}

type SignalDelivery = { failure?: SignalFailure };

/**
 * Windows: the sender's round error, shaped for telemetry. It is *not* a
 * verdict: the target's fate is decided once, after every round, by
 * `reportFailedSignal`, which asks the target's own probe.
 */
function sendTreeKillSignal(
  pid: number,
  signal: NodeJS.Signals
): Promise<SignalDelivery> {
  return new Promise<SignalDelivery>((resolve) => {
    treeKill(pid, signal, (error) => {
      if (error) {
        resolve({
          failure: { signal, ...classifySignalSendFailure(error) },
        });
        return;
      }
      logInfo('[Agent] Sent signal to tracked process', {
        pid,
        signal,
      });
      resolve({});
    });
  });
}

/**
 * A sender's error does not establish the target's liveness when we report.
 * Probe the target's own pid after the rounds actually performed: the grace
 * wait can return false without probing at its deadline. Report only the
 * last round's failure, and only while the target still belongs to this
 * cleanup.
 *
 * A failed send is a warning unless the target is *proven* gone, which only
 * a probe that reported `ESRCH` does ({@link isPidGone}). A probe that
 * denies access (`EPERM`) proves the process exists under another identity,
 * and any other probe error means the probe could not be run: both keep the
 * failure, so no error code is ever read as absence.
 */
function reportFailedSignal(
  pid: number,
  { signal, errnoCode, exitCode, errorName }: SignalFailure
): void {
  if (!isPidGone(pid)) {
    logWarn('[Agent] Failed to send signal to tracked process', {
      pid,
      signal,
      errnoCode,
      exitCode,
      errorName,
    });
    return;
  }
  logInfo('[Agent] Tracked process is gone after a failed signal', {
    pid,
    signal,
    errnoCode,
    exitCode,
  });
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
export function startFamilyCleanupReport(labels: {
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

  // Map of pid -> process metadata, which names the owning tool
  private processMetadata: Map<number, ProcessInfo> = new Map();

  // Set while this tracker holds a registration. Disposal does not end it:
  // a root its owner releases stays registered until that owner is done with
  // it, and an exit before then still hands it to the courier.
  private removeExitSpoolSource?: () => void;

  // Map of tracked root pid -> descendants observed while that root was alive,
  // keyed by descendant pid. Entries outlive the root on purpose.
  private ownedFamilies: Map<number, Map<number, ProcessTableEntry>> =
    new Map();

  // Map of tracked root pid -> other registrations observed inside its family.
  private nestedRegistrations: Map<number, Set<number>> = new Map();

  // Every tracker holding a registration: each applies every table read.
  // One timer and one process-table reader serve them all: a read costs the
  // same whoever asks for it, and a process can host one tracker per agent.
  private static readonly sampledTrackers = new Set<ProcessTracker>();

  private static familySampleTimer: NodeJS.Timeout | undefined;

  // The process-table read in flight. Reads never overlap, so every tracker
  // applies tables in the order they were read.
  private static tableRead: Promise<ProcessTableRead> | undefined;

  // The read that begins when the one in flight ends, shared by every
  // request made meanwhile.
  private static queuedTableRead:
    | PromiseWithResolvers<ProcessTableRead>
    | undefined;

  // Whether each registration awaiting the queued prompt sample is still
  // registered. Those arriving before it runs are covered by its one read,
  // so a burst costs one table read, whichever trackers it lands in.
  private static readonly promptSampleRequests: Array<() => boolean> = [];

  // Registrations whose `onRootGone` has already been called.
  private rootGoneNotified = new WeakSet<ProcessInfo>();

  static getInstance(): ProcessTracker {
    if (!ProcessTracker.instance) {
      const tracker = new ProcessTracker();
      ProcessTracker.instance = tracker;
      // Hooks can spawn before TerminalService exists. Bind shutdown to this
      // process owner, not the ambient scope at the time shutdown runs.
      getShutdownCoordinator().registerHook(
        'tool-processes',
        () => tracker.killForExit(),
        {
          priority: SHUTDOWN_HOOK_PRIORITY.ToolProcesses,
          timeoutMs: EXIT_STOP_BUDGET_MS,
        }
      );
    }
    return ProcessTracker.instance;
  }

  /**
   * Registers a process for this tracker to end.
   *
   * On POSIX a registration is for a process this process spawned, which is
   * why it has to say whether the root's exit has been shown. A root
   * registered with `detachedProcessGroup: true` is spawned detached, so it
   * leads its own session, and no other process this process spawns can
   * enter its group: a signal to that group reaches no other registration.
   * A root registered without the flag is signalled by its PID, whatever
   * group it leads.
   */
  registerProcess(
    toolId: string,
    pid: number,
    metadata: DistributiveOmit<ProcessInfo, 'toolId'>
  ): TrackedProcessRegistration {
    logInfo('[Agent] Registering tracked process', {
      toolId,
      pid,
    });

    // A record never loses evidence it holds. A registration that comes
    // without a start token keeps the one the PID's earlier registration
    // holds, unless that registration was shown its root's exit: a child
    // this process has not collected keeps its number, so a record not
    // shown an exit is of the same process, and one shown it is of an
    // earlier holder, whose token says nothing about this one.
    const held = this.processMetadata.get(pid);
    const heldToken = held?.exitShown() === true ? undefined : held?.startToken;
    const info: ProcessInfo =
      metadata.startToken === undefined && heldToken !== undefined
        ? { ...metadata, toolId, startToken: heldToken }
        : { ...metadata, toolId };
    this.processMetadata.set(pid, info);
    if (info.startToken === undefined && !info.exitShown()) {
      logWarnOnce(
        'process-tracker-start-token-unreadable',
        "[Agent] A running child's start token could not be read at its spawn",
        { platform: process.platform }
      );
    }
    this.removeExitSpoolSource ??= ExitSpool.addSource((spool) => {
      for (const envelope of this.endLiveProcesses()) spool.append(envelope);
    });
    ProcessTracker.sampledTrackers.add(this);
    ProcessTracker.runIntervalSampleWhileNeeded();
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
          ? this.endFamily(pid, info, {
              signal: 'SIGTERM',
              scope: 'descendants',
              trigger: ProcessCleanupTrigger.OwnerReap,
            })
          : OwnedFamilyReapOutcome.None,
      end: async (options) =>
        isCurrent()
          ? endTree(this.treeOf(pid, info), {
              ...options,
              escaped: escapedOf(info),
              logContext: { toolId },
            })
          : {
              outcome: OwnedFamilyReapOutcome.None,
              survivors: {},
              signalled: false,
            },
      unregister: () => {
        if (isCurrent()) this.unregisterProcess(toolId, pid);
        registered = false;
      },
      keepIntervalSample: (keeps) => {
        if (!isCurrent()) return;
        info.keepsIntervalSample = keeps;
        ProcessTracker.runIntervalSampleWhileNeeded();
      },
      kill: async (signal = 'SIGTERM') => {
        if (isCurrent()) {
          await this.killProcess(
            pid,
            signal,
            info,
            ProcessCleanupTrigger.OwnerKill
          );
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
   *
   * `startToken` is the process's start token, read when it was spawned
   * (`readChildStartToken`). Without one there is nothing to tell the
   * process from a later holder of its PID, so nothing is recorded.
   */
  recordOwnership(
    source: ProcessSource,
    pid: number,
    {
      startToken,
      processGroup = false,
      retainWhileGroupAlive = false,
    }: {
      startToken: string | undefined;
      processGroup?: boolean;
      retainWhileGroupAlive?: boolean;
    }
  ): () => void {
    this.pruneExitedOwnership();
    if (startToken === undefined) return () => {};
    const record: OwnershipRecord = {
      source,
      processGroup: processGroup && process.platform !== 'win32',
      startToken,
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
        roots.set(pid, {
          pid,
          source: info.source ?? ProcessSource.Other,
          ...(info.startToken === undefined
            ? {}
            : { startToken: info.startToken }),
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
    await this.killAllProcesses('SIGTERM', ProcessCleanupTrigger.SessionClose);
  }

  /**
   * Unregister a process when it exits naturally
   */
  unregisterProcess(toolId: string, pid: number): void {
    logInfo('[Agent] Unregistering tracked process', {
      toolId,
      pid,
    });
    this.forgetRegistration(pid);
    this.retireWhenIdle();
  }

  private forgetRegistration(pid: number): void {
    this.processMetadata.delete(pid);
    this.ownedFamilies.delete(pid);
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
    const pids = this.getToolPids(toolId);
    if (pids.length === 0) {
      logInfo('[Agent] No processes to kill for tool', {
        toolId,
      });
      return;
    }

    logInfo('[Agent] Killing processes for tool', {
      toolId,
      pids,
      signal,
    });

    await Promise.allSettled(
      pids.map((pid) =>
        this.killProcess(pid, signal, this.processMetadata.get(pid), trigger)
      )
    );
  }

  /**
   * Get the PIDs registered for a given tool
   */
  getToolPids(toolId: string): number[] {
    return Array.from(this.processMetadata).flatMap(([pid, info]) =>
      info.toolId === toolId ? [pid] : []
    );
  }

  /**
   * Get the number of tools with tracked processes
   */
  getTrackedToolCount(): number {
    return new Set(
      Array.from(this.processMetadata.values(), (info) => info.toolId)
    ).size;
  }

  /**
   * Kill all tracked processes
   */
  async killAllProcesses(
    signal: NodeJS.Signals = 'SIGTERM',
    trigger: ProcessCleanupTrigger = ProcessCleanupTrigger.ProcessExit
  ): Promise<void> {
    // This kill ends no root its owner releases, so under the setting it
    // ends nothing.
    if (preservedAsBackground()) {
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
      totalTools: this.getTrackedToolCount(),
    });

    // A tool any of whose roots its owner has not released is killed whole.
    const toolIds = new Set(
      Array.from(this.processMetadata.values()).flatMap((info) =>
        info.releasedByOwner === true ? [] : [info.toolId]
      )
    );
    await Promise.allSettled(
      Array.from(toolIds, (toolId) =>
        this.killToolProcesses(toolId, signal, trigger)
      )
    );
  }

  /**
   * Droid's exit kill of the processes this tracker holds. It starts the
   * stop of every held Script run first, which claims and aborts each run
   * synchronously, so a worker killed here records its run's stop rather
   * than a failure. Settles once the stop has too, so what an exit tears
   * down after its kill comes after the runs' records; the stop holds the
   * exit itself, so an owner on a deadline can stop waiting.
   */
  async killForExit(trigger?: ProcessCleanupTrigger): Promise<void> {
    await Promise.all([
      exitStop?.(),
      this.killAllProcesses('SIGTERM', trigger),
    ]);
  }

  /**
   * SIGKILLs every live tracked POSIX process group at once, for an owner
   * that is gone and so cannot wait out `killAllProcesses`' grace period:
   * one synchronous signal reaches every member, so no hook or tool
   * descendant in it outlives the owner and writes to the workspace after
   * the shell has its prompt back. A group its owner has not released is
   * killed with what was recorded leaving it (`killTreeNow`).
   *
   * Returns every root it did not kill, unless it shows it has ended
   * (`runs`), and every one it killed whose tree had a process that could
   * not be told. Those go to the courier, which shows each root against its
   * envelope before it signals. A root its owner releases is not judged by
   * its group: the release ends the group of a command that exited on its
   * own, once the detach grace its children get to leave it has passed, and
   * a courier would end them inside it. Such a root is returned unless its
   * command exited on its own (`exitedOnItsOwn`), so a stop the exit
   * interrupts after the command died still hands over what it was ending. On
   * Windows every registered root is returned, since one that died in an
   * unfinished kill can leave children naming it. A root the setting leaves
   * running is neither killed nor returned.
   */
  private killLiveProcessGroups(): Array<[number, ProcessInfo]> {
    const survivors: Array<[number, ProcessInfo]> = [];
    for (const [pid, metadata] of this.processMetadata) {
      if (preservedAsBackground(metadata)) continue;
      const left =
        process.platform === 'win32' ||
        (metadata.releasedByOwner
          ? metadata.exitedOnItsOwn?.() !== true
          : metadata.detachedProcessGroup === true
            ? killTreeNow(this.treeOf(pid, metadata)).length > 0
            : runs({ kind: 'process', process: rootOf(pid, metadata) }) !==
              false);
      if (left) survivors.push([pid, metadata]);
    }
    return survivors;
  }

  /**
   * Ends every tracked tree still running when an exit on schedule stops
   * waiting on the kills `killAllProcesses` started (or never got to).
   * Process groups end at once; every other root is returned for a courier,
   * which ends its tree once this process is gone. A courier runs seconds
   * later and reads no state of this process, so each envelope carries the
   * identities a signal then has to be shown against.
   */
  private endLiveProcesses(): ExitEnvelopeInput[] {
    return this.reapEnvelopes(this.killLiveProcessGroups());
  }

  private reapEnvelopes(
    roots: ReadonlyArray<[number, ProcessInfo]>
  ): ExitEnvelopeInput[] {
    return roots.map(([pid, metadata]) => ({
      kind: ExitEnvelopeKind.Reap,
      pid,
      processGroup: metadata.detachedProcessGroup === true,
      graceMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS,
      startedAtMs: metadata.startTime,
      ...(metadata.startToken !== undefined && {
        startToken: metadata.startToken,
      }),
      descendants: this.reapDescendants(pid, metadata),
    }));
  }

  /**
   * The identities of every descendant recorded for `pid`, or none for a
   * group root whose stop leaves what left the group running (`escapedOf`).
   * A recorded group is no evidence of the group a descendant is in when
   * the courier signals, since it can call `setsid` meanwhile: the courier
   * decides that by its own read (`endTree`).
   */
  private reapDescendants(
    pid: number,
    metadata: ProcessInfo
  ): ProcessIdentity[] {
    const leadsGroup = metadata.detachedProcessGroup === true;
    if (leadsGroup && escapedOf(metadata) !== 'end') return [];
    return Array.from(this.ownedFamilies.get(pid)?.values() ?? []).map(
      (owned) => ({ pid: owned.pid, startToken: owned.startToken })
    );
  }

  /**
   * `endLiveProcesses` for an owner that is gone, handing what a group kill
   * cannot end to a courier now: this process may not live to its own exit
   * (on Windows a child dies with its parent).
   *
   * A courier may end a root as soon as it is handed over, and a root that
   * keeps no interval sample has had its family read only right after its
   * spawn: what has left its group since is ended by its owner's stop only
   * if a read links it to the root while the root still runs. With such a
   * root among them, the roots are therefore handed over once a read begun
   * here has been applied, and only those still registered then: a root
   * unregistered meanwhile has been released by its owner, and what is
   * recorded under its PID after that is another registration's. The groups
   * this ends itself are ended first, in the calling turn.
   *
   * A read that fails is neither repeated nor waited out, and the roots are
   * handed over at once: a command that outlives its session is the worse
   * failure. What left a root's group then outlives the stop, unless its
   * owner's own read links it before the courier ends the root.
   */
  async handOffLiveProcesses(): Promise<void> {
    const roots = this.killLiveProcessGroups();
    if (roots.some(([, metadata]) => !metadata.keepsIntervalSample)) {
      await this.refreshOwnedFamilies();
    }
    await dispatchExitEnvelopes(
      this.reapEnvelopes(
        roots.filter(
          ([pid, metadata]) => this.processMetadata.get(pid) === metadata
        )
      )
    );
  }

  /**
   * POSIX: the tree a stop of the root registered as `info` at `pid` ends.
   * Each read is applied to the recorded family before the stop chooses its
   * targets. An owner that unregisters while the stop runs (a hook closing
   * once its root exits) drops the tracker's record of the family, not what
   * the stop has begun to end: the tree then goes on from what it had,
   * applying each read to that itself.
   */
  private treeOf(pid: number, info: ProcessInfo): OwnedTree {
    const root = rootOf(pid, info);
    let family = this.ownedFamilies.get(pid);
    const current = () => this.processMetadata.get(pid) === info;
    return {
      root,
      leadsGroup: info.detachedProcessGroup === true,
      read: async () => {
        const { table } = await ProcessTracker.readTableAfterNow();
        if (current()) {
          family = this.ownedFamilies.get(pid);
        } else if (table) {
          family = reconcileFamily(root, family?.values() ?? [], table, (p) =>
            this.processMetadata.has(p)
          );
        }
        return table;
      },
      descendants: () =>
        (current() ? this.ownedFamilies.get(pid) : family)?.values() ?? [],
      spares: (descendant, table) =>
        this.belongsToAnotherOwner(descendant, table?.byPid, pid),
      stillOwned: () => !this.isSuperseded(pid, info),
    };
  }

  /**
   * Ends a registered root and what is recorded below it, reports the
   * cleanup, and then forgets the registration, unless another one has
   * taken its PID meanwhile. A failure is logged, not thrown.
   */
  private async killProcess(
    pid: number,
    signal: NodeJS.Signals,
    metadata: ProcessInfo | undefined,
    trigger: ProcessCleanupTrigger
  ): Promise<void> {
    if (!metadata) return;
    try {
      await this.endFamily(pid, metadata, { signal, scope: 'tree', trigger });
    } catch (error) {
      logWarn('[Agent] Failed to end tracked process tree', {
        pid,
        errnoCode: getErrorCode(error),
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
    if (this.processMetadata.get(pid) === metadata) {
      this.unregisterProcess(metadata.toolId, pid);
    }
  }

  /**
   * Ends the tree of the root registered as `info` at `pid` (`endTree`), or
   * with `scope: 'descendants'` only what is recorded below it, and reports
   * the cleanup (`startFamilyCleanupReport`). On Windows the root is ended
   * through tree-kill (`killWindowsRoot`) and what is recorded below it by
   * `terminateOwnedFamily`, which reports the cleanup.
   */
  private async endFamily(
    pid: number,
    info: ProcessInfo,
    {
      signal,
      scope,
      trigger,
    }: Required<Pick<TreeEndOptions, 'signal' | 'scope'>> & {
      trigger: ProcessCleanupTrigger;
    }
  ): Promise<OwnedFamilyReapOutcome> {
    if (process.platform === 'win32') {
      if (scope === 'tree') await this.killWindowsRoot(pid, signal, info);
      return this.terminateOwnedFamily({
        rootPid: pid,
        signal,
        registration: info,
        trigger,
      });
    }
    const report = startFamilyCleanupReport({
      processSource: info.source ?? ProcessSource.Other,
      context: trigger,
    });
    const { outcome, survivors } = await endTree(this.treeOf(pid, info), {
      signal,
      graceMs: GRACEFUL_SHUTDOWN_TIMEOUT_MS,
      scope,
      logContext: { toolId: info.toolId },
    });
    if (
      outcome === OwnedFamilyReapOutcome.Survivors ||
      outcome === OwnedFamilyReapOutcome.InspectionFailed
    ) {
      logWarn('[Agent] A tracked process tree outlived its stop', {
        pid,
        signal,
        outcome,
        ...survivors,
      });
    }
    return report.finish(outcome, survivors);
  }

  /**
   * Windows: kills a registered root with a graceful shutdown attempt.
   *
   * The pre-flight sends nothing and records "already exited" only when the
   * target is *proven* gone (`isPidGone`: a probe that reported `ESRCH`), so a
   * target this cleanup may not inspect still gets its send attempted, and the
   * failure is the report's to judge. `waitForProcessExit` and the escalation
   * gate keep reading a probe error as "exited" on purpose: that bounds
   * cancellation to one grace period for a target nothing can signal. A
   * failure is logged, not thrown, so the family cleanup that follows runs.
   */
  private async killWindowsRoot(
    pid: number,
    signal: NodeJS.Signals,
    metadata: ProcessInfo
  ): Promise<void> {
    try {
      if (isPidGone(pid)) {
        logInfo('[Agent] Tracked process already exited', { pid });
        return;
      }
      // Record the family before signalling: once the root is gone its
      // descendants can no longer be attributed to it. The same read decides
      // which signal may be used below, so it has a purpose even when nothing
      // new is discovered.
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
    } catch (error) {
      logWarn('[Agent] Failed to kill tracked process', {
        pid,
        errnoCode: getErrorCode(error),
        errorName: error instanceof Error ? error.name : 'unknown',
      });
    }
  }

  /**
   * Windows: whether the registered root's PID no longer identifies the
   * process spawned for this registration: it is held by a different
   * process, or a readable table no longer lists it. Such a PID must never
   * be signalled on the registration's behalf.
   *
   * Without a recorded identity (no start token was read at the spawn, or
   * the process table cannot be read) this answers no and the root is
   * signalled on PID liveness alone: refusing would leave cancellation
   * unable to stop any tool while inspection is failing.
   */
  private rootIdentityLost(
    pid: number,
    liveProcesses: Map<number, ProcessTableEntry> | undefined,
    metadata: ProcessInfo
  ): boolean {
    const recorded = metadata.startToken;
    if (!liveProcesses || recorded === undefined) return false;
    return liveProcesses.get(pid)?.startToken !== recorded;
  }

  private async signalRoot(
    pid: number,
    signal: NodeJS.Signals,
    liveProcesses: Map<number, ProcessTableEntry> | undefined,
    metadata: ProcessInfo
  ): Promise<void> {
    const send = (sig: NodeJS.Signals): Promise<SignalDelivery> =>
      this.signalRespectingRegistrations(pid, sig, liveProcesses, pid);

    let { failure } = await send(signal);

    const exited = await this.waitForProcessExit(
      pid,
      GRACEFUL_SHUTDOWN_TIMEOUT_MS
    );

    if (
      !exited &&
      !this.isSuperseded(pid, metadata) &&
      this.isProcessRunning(pid)
    ) {
      logWarn('[Agent] Tracked process did not exit gracefully, forcing kill', {
        pid,
      });

      failure = (await send('SIGKILL')).failure;
      await this.waitForProcessExit(pid, GRACEFUL_SHUTDOWN_TIMEOUT_MS);
    }

    if (failure && !this.isSuperseded(pid, metadata)) {
      reportFailedSignal(pid, failure);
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

  /** Runs the interval sample while a registration keeps it running. */
  private static runIntervalSampleWhileNeeded(): void {
    for (const tracker of ProcessTracker.sampledTrackers) {
      for (const info of tracker.processMetadata.values()) {
        if (!info.keepsIntervalSample) continue;
        ProcessTracker.familySampleTimer ??= setInterval(() => {
          // A read in flight is this tick's sample: a slow read queues no
          // other.
          if (!ProcessTracker.tableRead) {
            void ProcessTracker.beginTableRead();
          }
        }, OWNED_FAMILY_SAMPLE_INTERVAL_MS);
        ProcessTracker.familySampleTimer.unref?.();
        return;
      }
    }
    clearInterval(ProcessTracker.familySampleTimer);
    ProcessTracker.familySampleTimer = undefined;
  }

  /**
   * Queues one family sample without waiting for the next interval tick.
   * Nothing is read when every registration that asked is gone by then. The
   * timer is unref'd so a pending sample never holds the process open.
   */
  private requestPromptFamilySample(pid: number, info: ProcessInfo): void {
    const requests = ProcessTracker.promptSampleRequests;
    requests.push(() => this.processMetadata.get(pid) === info);
    if (requests.length > 1) {
      return;
    }
    const timer = setTimeout(() => {
      if (requests.splice(0).some((isRegistered) => isRegistered())) {
        void ProcessTracker.readTableAfterNow();
      }
    }, 0);
    timer.unref?.();
  }

  /** A tracker with no registration is not sampled and owes an exit nothing. */
  private retireWhenIdle(): void {
    if (this.processMetadata.size === 0) {
      this.removeExitSpoolSource?.();
      this.removeExitSpoolSource = undefined;
      ProcessTracker.sampledTrackers.delete(this);
    }
    ProcessTracker.runIntervalSampleWhileNeeded();
  }

  /**
   * A process-table read that began after this call, already applied to
   * every tracker when it resolves. The caller waits for the read in flight,
   * if there is one, and then for one read that every caller arriving
   * meanwhile shares: two reads at most, whatever the other trackers and
   * callers are doing. Every read that records or judges ownership is this
   * one. `readFamilyFilesOpenForWriting` reads the table for itself and
   * records nothing.
   */
  private static readTableAfterNow(): Promise<ProcessTableRead> {
    if (!ProcessTracker.tableRead) {
      return ProcessTracker.beginTableRead();
    }
    ProcessTracker.queuedTableRead ??= Promise.withResolvers();
    return ProcessTracker.queuedTableRead.promise;
  }

  private static beginTableRead(): Promise<ProcessTableRead> {
    // A root registered while the table is being read can be missing from
    // it without having exited; only the next read can judge it.
    const registeredBeforeRead = new Set<ProcessInfo>();
    for (const tracker of ProcessTracker.sampledTrackers) {
      for (const info of tracker.processMetadata.values()) {
        registeredBeforeRead.add(info);
      }
    }
    const read = inspectProcessTable().then((result) => {
      // The queued read begins here, before any caller of this one resumes,
      // so a request those callers make next finds it in flight; and before
      // this table is applied, so nothing in applying it can keep it back.
      const queued = ProcessTracker.queuedTableRead;
      ProcessTracker.queuedTableRead = undefined;
      ProcessTracker.tableRead = undefined;
      queued?.resolve(ProcessTracker.beginTableRead());
      ProcessTracker.applyTableRead(result, registeredBeforeRead);
      return result;
    });
    ProcessTracker.tableRead = read;
    return read;
  }

  /**
   * Reconciles every sampled tracker against one read, in one synchronous
   * run, then tells the owners whose roots are gone: an owner may unregister
   * in response, so each hears only once every tracker has applied the table.
   */
  private static applyTableRead(
    { table, failure }: ProcessTableRead,
    registeredBeforeRead: ReadonlySet<ProcessInfo>
  ): void {
    if (!table) {
      logWarn('[Agent] Tracked process inspection failed', {
        reason: failure.reason,
        errnoCode: failure.errnoCode,
      });
      return;
    }
    const rootsGone: ProcessInfo[] = [];
    for (const tracker of Array.from(ProcessTracker.sampledTrackers)) {
      runApart('family-reconciliation', () => {
        rootsGone.push(
          ...tracker.reconcileOwnedFamilies(table, registeredBeforeRead)
        );
      });
    }
    for (const info of rootsGone) {
      runApart('root-exit-callback', () => info.onRootGone?.());
    }
  }

  /**
   * Reconciles the owned families against a process-table read that began
   * after this call.
   *
   * New descendants are discovered only below the live root whose start
   * token matches the one read at its spawn. Previously established
   * ownership is kept after the root exits, but only for entries whose
   * (pid, start time) identity still matches the live table, so a recycled
   * PID can never inherit ownership.
   *
   * Returns the live table indexed by pid, or undefined when the process
   * table could not be read - an inconclusive read, never an empty one.
   */
  async refreshOwnedFamilies(): Promise<
    Map<number, ProcessTableEntry> | undefined
  > {
    return (await ProcessTracker.readTableAfterNow()).table?.byPid;
  }

  /** Applies one table to the owned families; returns the roots now gone. */
  private reconcileOwnedFamilies(
    table: ProcessTableIndex,
    registeredBeforeRead: ReadonlySet<ProcessInfo>
  ): ProcessInfo[] {
    const rootsGone: ProcessInfo[] = [];
    for (const [rootPid, info] of this.processMetadata) {
      // A registration boundary can appear after capture, so a recorded PID
      // that has become a registration is kept, and the stop decides.
      const family = reconcileFamily(
        { pid: rootPid, startToken: info.startToken },
        this.ownedFamilies.get(rootPid)?.values() ?? [],
        table,
        (pid) => {
          if (!this.processMetadata.has(pid)) return false;
          this.recordNestedRegistration(rootPid, pid);
          return true;
        }
      );

      const liveRoot = table.byPid.get(rootPid);
      // A root absent from a readable table has exited; a different start
      // token means its PID was reused.
      if (
        info.onRootGone &&
        registeredBeforeRead.has(info) &&
        !this.rootGoneNotified.has(info) &&
        (!liveRoot ||
          (info.startToken !== undefined &&
            liveRoot.startToken !== info.startToken))
      ) {
        this.rootGoneNotified.add(info);
        rootsGone.push(info);
      }

      if (family.size > 0) {
        this.ownedFamilies.set(rootPid, family);
      } else {
        this.ownedFamilies.delete(rootPid);
      }
    }

    return rootsGone;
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
   * Windows: terminates the descendants recorded for a root, whether or not
   * the root itself is still alive. Only descendants whose recorded identity
   * still matches the live process table are touched.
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
    registration: ProcessInfo;
    trigger: ProcessCleanupTrigger;
  }): Promise<OwnedFamilyReapOutcome> {
    const report = startFamilyCleanupReport({
      processSource: registration.source ?? ProcessSource.Other,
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
        let { failure } = await this.signalRespectingRegistrations(
          owned.pid,
          signal,
          liveProcesses,
          rootPid
        );
        const exited = await this.waitForProcessExit(
          owned.pid,
          GRACEFUL_SHUTDOWN_TIMEOUT_MS
        );
        if (!exited && stillOwned()) {
          failure = (
            await this.signalRespectingRegistrations(
              owned.pid,
              'SIGKILL',
              liveProcesses,
              rootPid
            )
          ).failure;
          await this.waitForProcessExit(
            owned.pid,
            GRACEFUL_SHUTDOWN_TIMEOUT_MS
          );
        }
        if (failure && stillOwned() && !this.processMetadata.has(owned.pid)) {
          reportFailedSignal(owned.pid, failure);
        }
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
   * Windows: signals one approved target without letting the signal cross
   * into a separately registered subtree.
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
  ): Promise<SignalDelivery> {
    if (this.subtreeHasNoOtherRegistration(targetPid, liveProcesses, rootPid)) {
      return sendTreeKillSignal(targetPid, signal);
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
    return {};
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
    // Ambiguous identity must never authorize a kill: the PID has to still be
    // held by the exact process that was observed as owned.
    const current = liveProcesses.get(owned.pid);
    return (
      current !== undefined &&
      isRunningAs(owned, current) &&
      !this.belongsToAnotherOwner(owned, liveProcesses, rootPid)
    );
  }

  /**
   * Whether `owned`, recorded below `rootPid`, belongs to another owner, who
   * ends it itself.
   */
  private belongsToAnotherOwner(
    owned: ProcessIdentity,
    liveProcesses: Map<number, ProcessTableEntry> | undefined,
    rootPid: number
  ): boolean {
    if (owned.pid === process.pid || owned.pid === process.ppid) {
      return true;
    }

    // A separately registered process has its own owner and cleanup boundary.
    if (this.processMetadata.has(owned.pid)) {
      return true;
    }

    // The parent chain loses a boundary once a nested registration's root
    // exits and the OS reparents its children, so ownership recorded by a
    // registration observed below this root is honored as a boundary too.
    // Only nested registrations count: this root's own pre-registration
    // capture of a nested subtree must never block the nested owner. A root
    // unregistered during its kill has lost which registrations were nested
    // below it, so there every registration counts, which is only stricter.
    const boundaries = this.processMetadata.has(rootPid)
      ? (this.nestedRegistrations.get(rootPid) ?? [])
      : this.processMetadata.keys();
    for (const nestedPid of boundaries) {
      if (nestedPid === rootPid || !this.processMetadata.has(nestedPid)) {
        continue;
      }
      const recorded = this.ownedFamilies.get(nestedPid)?.get(owned.pid);
      if (recorded?.startToken === owned.startToken) {
        return true;
      }
    }

    // The boundary covers the whole subtree below a separate registration,
    // including descendants recorded before that registration existed.
    if (!liveProcesses) return false;
    const current = liveProcesses.get(owned.pid);
    return (
      current !== undefined &&
      this.hasSeparatelyRegisteredAncestor(current, liveProcesses, rootPid)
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

  /** Windows: whether a process holds `pid`. */
  private isProcessRunning(pid: number): boolean {
    try {
      // Sending signal 0 checks if process exists without actually sending a signal
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  }

  /** Windows: waits for `pid` to exit, for at most `timeoutMs`. */
  private async waitForProcessExit(
    pid: number,
    timeoutMs: number
  ): Promise<boolean> {
    const startTime = Date.now();
    const checkInterval = 100; // Check every 100ms

    while (Date.now() - startTime < timeoutMs) {
      if (!this.isProcessRunning(pid)) {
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
    for (const [pid, { toolId }] of this.processMetadata) {
      const pids = toolProcesses.get(toolId);
      if (pids) pids.push(pid);
      else toolProcesses.set(toolId, [pid]);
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

/**
 * The tracker of the current agent scope, for an owner whose process can
 * outlive that scope's services: `processTracker` resolves on every call
 * and throws once the scope is disposed.
 */
export function getProcessTracker(): ProcessTracker {
  return (
    getAgentScopedService(processTrackerDescriptor) ?? processTrackerSingleton
  );
}

export type { ProcessTracker };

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
