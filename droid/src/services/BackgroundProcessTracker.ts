import { spawnSync } from 'child_process';
import fs from 'fs';

import treeKill from 'tree-kill';

import { logInfo, logWarn, logWarnOnce } from '@factory/logging';
import { getFactoryHomeOperationalPath } from '@factory/runtime/cli/home';
import {
  loadJsonFileWithBackup,
  mutateJsonFileAtomicSync,
} from '@factory/runtime/json-store';

import type { OpenFileStamp } from '@/perf-engine/types';
import {
  type AgentRuntimeScope,
  bindAgentRuntimeScope,
  getAgentRuntimeScope,
  runOutsideAgentRuntimeScope,
} from '@/runtime/agent/AgentRuntimeScope';
import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';
import {
  buildBackgroundExecuteCompletionTurnId,
  getBackgroundExecuteReminderMs,
} from '@/services/backgroundExecuteWakes';
import {
  BACKGROUND_EXIT_POLL_INTERVAL_MS,
  UPDATE_STOP_COMPLETION_RETENTION_MS,
  WINDOWS_LIVENESS_CACHE_TTL_MS,
  WINDOWS_LIVENESS_PROBE_TIMEOUT_MS,
} from '@/services/constants';
import { cancelSessionTurnDelivery } from '@/services/daemon/sessionTurnDelivery';
import {
  type OwedCompletionReminderCause,
  OwedCompletionWakeState,
  OwnedFamilyReapOutcome,
  ProcessExitReason,
  ProcessSource,
  UpdateStop,
} from '@/services/enums';
import { ExitEnvelopeKind } from '@/services/exitCourier/enums';
import { ExitSpool } from '@/services/exitCourier/ExitSpool';
import {
  preservedAsBackground,
  processTracker,
  readFamilyFilesOpenForWriting,
  recordProcessWideOwnership,
} from '@/services/ProcessTracker';
import type {
  OwedCompletionWake,
  TrackedProcessRegistration,
} from '@/services/types';
import { SPAN_NAME_SUBJECT_REGEX } from '@/telemetry/agent/constants';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { WindowsFamilySweepOutcome } from '@/utils/enums';
import { classifySignalSendFailure } from '@/utils/process-utils';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import { sweepWindowsProcessFamily } from '@/utils/windowsShell';

import type { SessionBackgroundProcessesSnapshot } from '@factory/droid-sdk-core/protocol/droid';

/**
 * While a wait reads owed commands' activity, their process families are
 * sampled for file writes at most this far apart: a process-table read is
 * too costly for the 1s exit poll, and a reminder is minutes away.
 */
const OWED_WAKE_ACTIVITY_SAMPLE_MAX_INTERVAL_MS = 30_000;

/**
 * A quarter of the reminder interval, so a command's quiet time is dated to
 * within that much between the fresh samples its reminder and release take.
 */
function getOwedWakeActivitySampleIntervalMs(): number {
  return Math.min(
    OWED_WAKE_ACTIVITY_SAMPLE_MAX_INTERVAL_MS,
    Math.max(1000, Math.floor(getBackgroundExecuteReminderMs() / 4))
  );
}

/** The files a process family held open for writing at one sample. */
interface OpenFilesSample {
  sampledAtMs: number;
  files: ReadonlyMap<string, OpenFileStamp>;
}

/** Whether a family wrote to a file between two of its samples. */
function familyWroteToFile(
  previous: OpenFilesSample,
  current: OpenFilesSample
): boolean {
  for (const [file, stamp] of current.files) {
    const before = previous.files.get(file);
    if (
      before
        ? before.sizeBytes !== stamp.sizeBytes ||
          before.mtimeMs !== stamp.mtimeMs
        : stamp.mtimeMs > previous.sampledAtMs
    ) {
      return true;
    }
  }
  return false;
}

interface BackgroundProcessInfo {
  pid: number;
  command: string;
  cwd: string;
  startTime: number;
  sessionId?: string;
  outputFile?: string;
  parentPid?: number;
  toolUseId?: string;
  /**
   * Set at launch on a command whose session is told if an update of Droid
   * stops it, and turned by the daemon that exits for one. Absent on every
   * other command.
   */
  updateStop?: UpdateStop;
}

/**
 * The completion of a command that a daemon exiting for an update marked and
 * the command's owner then killed, kept for the host that next loads its
 * session. It names no owner and sits outside the tracked processes, so
 * nothing reads it as a running process, signals its PID, or counts it as
 * work its session waits on, whatever process the PID names by then.
 */
interface UpdateStopCompletion {
  pid: number;
  startTime: number;
  sessionId: string;
  toolUseId: string;
  /** When the command's owner had killed it. */
  stoppedAtMs: number;
}

interface BackgroundProcessRegistration {
  pid: number;
  command: string;
  cwd: string;
  sessionId?: string;
  outputFile?: string;
  toolUseId?: string;
  startedAtMs?: number;
  /** The start token of `pid`, read when it was spawned. */
  startToken: string | undefined;
  /** Runs once the process is no longer tracked; see `SandboxLaunch.release`. */
  release?: () => void;
  /**
   * Given for a command whose session is owed the completion if an update of
   * Droid stops the command: one with its completion wake on, in a session
   * that is not a Task child or a missions worker.
   */
  updateStop?: UpdateStop.OwesCompletion;
}

type OwedCompletionWakeRegistration = Omit<
  OwedCompletionWake,
  'pid' | 'state' | 'remindedFor' | 'lastActivityAtMs'
>;

/** The command an owed wake is for. A PID is only its process handle. */
type OwedCommand = Pick<OwedCompletionWake, 'sessionId' | 'toolUseId'>;

function owedCommandKey(command: OwedCommand): string {
  return `${command.sessionId}\0${command.toolUseId}`;
}

interface BackgroundProcessStore {
  processes: BackgroundProcessInfo[];
  /**
   * The {@link UpdateStopCompletion}s. They are not validated with the store,
   * so a damaged one never costs the tracked processes, and are read only
   * through {@link retainedUpdateStopCompletions}.
   */
  updateStopCompletions?: unknown;
}

function emptyStore(): BackgroundProcessStore {
  return { processes: [] };
}

/**
 * The completion the row of a killed command owes its session, or
 * `undefined` unless a daemon exiting for an update had marked the row.
 */
function updateStopCompletion(
  row: BackgroundProcessInfo,
  stoppedAtMs: number
): UpdateStopCompletion | undefined {
  const { pid, startTime, sessionId, toolUseId } = row;
  if (row.updateStop !== UpdateStop.Underway || !sessionId || !toolUseId) {
    return undefined;
  }
  return { pid, startTime, sessionId, toolUseId, stoppedAtMs };
}

/**
 * The stored update-stop completions still to deliver at `nowMs`: those that
 * carry what a delivery reads and are within their retention. Every write of
 * the list keeps only these. An entry past its retention is dropped without
 * a log. Entries a delivery cannot read are counted in one warning per
 * process, because every load reads the list and only a write drops them.
 *
 * A session's sandbox can write the store, and a completion's tool call id
 * goes on into a wake, a turn id and log metadata. So an entry is one a
 * delivery cannot read unless its id has the shape the agent trace requires
 * of a tool call id, which every id a launch stores has:
 * `call_<hash>_<slot>` for a model's call and `<uuid>-<n>` for a Script's.
 */
function retainedUpdateStopCompletions(
  store: BackgroundProcessStore,
  nowMs: number
): UpdateStopCompletion[] {
  const stored = store.updateStopCompletions;
  if (!Array.isArray(stored)) return [];
  const readable = stored.filter(
    (
      entry: Partial<UpdateStopCompletion> | null
    ): entry is UpdateStopCompletion =>
      typeof entry?.sessionId === 'string' &&
      typeof entry.toolUseId === 'string' &&
      SPAN_NAME_SUBJECT_REGEX.test(entry.toolUseId) &&
      typeof entry.pid === 'number' &&
      typeof entry.startTime === 'number' &&
      typeof entry.stoppedAtMs === 'number'
  );
  if (readable.length < stored.length) {
    logWarnOnce(
      'unreadable-update-stop-completions',
      '[Agent] Skipped unreadable update-stop background completions',
      { count: stored.length - readable.length }
    );
  }
  return readable.filter(
    ({ stoppedAtMs }) =>
      nowMs - stoppedAtMs < UPDATE_STOP_COMPLETION_RETENTION_MS
  );
}

/** The protocol ID of a tracked process: its tool call when known. */
function backgroundProcessId(info: BackgroundProcessInfo): string {
  return info.toolUseId ?? `${info.pid}:${info.startTime}`;
}

function ownProcessIdsKey(processes: BackgroundProcessInfo[]): string {
  return processes.map(backgroundProcessId).sort().join('\n');
}

function isValidStore(data: unknown): data is BackgroundProcessStore {
  if (typeof data !== 'object' || data === null) return false;
  const obj = data as Record<string, unknown>;
  if (!Array.isArray(obj.processes)) return false;
  // Reject the store if any entry is not a valid process object.
  // A store with null/invalid entries is treated as corrupt → falls back to .bak.
  return obj.processes.every(
    (entry) =>
      typeof entry === 'object' &&
      entry !== null &&
      typeof (entry as Record<string, unknown>).pid === 'number' &&
      Number.isFinite((entry as Record<string, unknown>).pid) &&
      typeof (entry as Record<string, unknown>).command === 'string'
  );
}

class BackgroundProcessTracker {
  // eslint-disable-next-line no-use-before-define
  private static instance: BackgroundProcessTracker;

  private readonly storePath: string;

  private readonly backupPath: string;

  private readonly windowsLivenessCache = new Map<
    number,
    { alive: boolean; checkedAt: number }
  >();

  private readonly exitWatchers = new Map<
    number,
    {
      timer: ReturnType<typeof setInterval>;
      onExit: (reason: ProcessExitReason) => void | Promise<void>;
      /** The in-process agent that started the watch, whose services onExit uses. */
      scope?: AgentRuntimeScope;
      owedWake?: OwedCompletionWake;
      /** The owed wake's log size and mtime at the last poll. */
      outputStamp?: string;
      /** The owed wake's process family at its last activity sample. */
      activitySample?: OpenFilesSample;
    }
  >();

  private owedWakeActivitySample: Promise<void> | undefined;

  private lastOwedWakeActivitySampleAtMs = Number.NEGATIVE_INFINITY;

  /**
   * Owed wakes whose process exited but whose exit callback has not settled,
   * by command: a later command may reuse the PID before this one settles.
   * Each keeps the in-process agent its watcher had.
   */
  private readonly exitedOwedWakes = new Map<
    string,
    { wake: OwedCompletionWake; scope?: AgentRuntimeScope }
  >();

  /**
   * Per session, which owed wakes its ended turn is held open waiting on;
   * see holdTurnForOwedCompletions.
   */
  private readonly heldTurnWaits = new Map<
    string,
    (wake: OwedCompletionWake) => boolean
  >();

  /**
   * Windows only: descendants recorded while their parents were still linked
   * to the background root. `taskkill /T` and the family sweep walk live
   * parent links, so a grandchild whose intermediate parent already exited is
   * reachable only through this record.
   */
  private readonly recordedFamilies = new Map<
    number,
    TrackedProcessRegistration
  >();

  /**
   * POSIX only: attribution-only ownership of each spawned background
   * group. Held by the process-wide tracker because jobs outlive the session
   * that launched them, and kept until the whole group is gone, not just the
   * root. Windows attributes through `recordedFamilies`.
   */
  private readonly ownershipReleases = new Map<number, () => void>();

  // The start token read when each background root was spawned, for the
  // courier that ends it after this process: without one it signals nothing.
  private readonly startTokens = new Map<number, string>();

  /** Windows only: each recorded family's launch release. */
  private readonly launchReleases = new WeakMap<
    TrackedProcessRegistration,
    () => void
  >();

  // Records whose root exit was reported while a kill held them detached. The
  // report fires once, so a failed kill must release rather than re-attach.
  private readonly rootGoneWhileDetached =
    new WeakSet<TrackedProcessRegistration>();

  /**
   * Pids killProcess has confirmed a signal was delivered to, for pids that
   * also have a registered exit watcher. The 1s poller in watchProcessExit
   * (not killProcess's own success callback) is what actually detects the
   * death and fires the watcher — often before killProcess's SIGTERM grace
   * period elapses — so this is how that poller learns to report 'killed'
   * instead of 'exited'. Only set when a watcher exists, removed again if a
   * signal send fails or the watcher is cancelled, and otherwise always
   * consumed (deleted) by notifyProcessExit, so it never outlives the pid it
   * names.
   */
  private readonly pendingKillReasons = new Set<number>();

  private readonly changeListeners = new Set<() => void>();

  /**
   * Detects exits of this CLI's processes while someone listens for changes.
   * Exit watchers only exist for completion wakes, so they cannot be relied on.
   */
  private livenessPoll: ReturnType<typeof setInterval> | undefined;

  private polledOwnProcessIds = '';

  private constructor() {
    this.storePath = getFactoryHomeOperationalPath(
      'state',
      'background-processes.json'
    );
    this.backupPath = `${this.storePath}.bak`;
    this.ensureStoreExists();
    this.registerShutdownHook();
  }

  static getInstance(): BackgroundProcessTracker {
    if (!BackgroundProcessTracker.instance) {
      BackgroundProcessTracker.instance = new BackgroundProcessTracker();
    }
    return BackgroundProcessTracker.instance;
  }

  private registerShutdownHook(): void {
    // An exit on schedule may stop waiting before the hook below kills
    // everything; the courier kills what is still running once this
    // process is gone, as the hook would have: with no grace.
    ExitSpool.addSource((spool) => {
      if (preservedAsBackground()) return;
      for (const { pid, startTime } of this.getProcesses()) {
        spool.append({
          kind: ExitEnvelopeKind.Reap,
          pid,
          processGroup: false,
          startToken: this.startTokens.get(pid),
          graceMs: 0,
          startedAtMs: startTime,
        });
      }
    });
    getShutdownCoordinator().registerHook('background-processes', async () => {
      const killedCount = await this.killAllProcesses();
      if (killedCount > 0) {
        logInfo('[Agent] Killed background processes on shutdown', {
          count: killedCount,
          pid: process.pid,
        });
      }
    });
  }

  private ensureStoreExists(): void {
    if (!fs.existsSync(this.storePath)) {
      this.mutateStore((store) => {
        if (fs.existsSync(this.storePath)) return false;
        store.processes = [];
        return true;
      });
    }
  }

  private loadStore(): BackgroundProcessStore {
    return loadJsonFileWithBackup(
      this.storePath,
      this.backupPath,
      isValidStore,
      emptyStore
    );
  }

  private mutateStore(
    mutator: (store: BackgroundProcessStore) => boolean
  ): BackgroundProcessStore {
    return mutateJsonFileAtomicSync(
      this.storePath,
      this.backupPath,
      isValidStore,
      emptyStore,
      mutator,
      { throwOnError: true }
    );
  }

  /**
   * Register a new background process
   */
  registerProcess({
    pid,
    command,
    cwd,
    sessionId,
    outputFile,
    toolUseId,
    startedAtMs = Date.now(),
    startToken,
    release,
    updateStop,
  }: BackgroundProcessRegistration): void {
    this.mutateStore((store) => {
      // Remove if PID already exists (shouldn't happen for active processes)
      store.processes = store.processes.filter((p) => p.pid !== pid);
      store.processes.push({
        pid,
        command,
        cwd,
        startTime: startedAtMs,
        sessionId,
        outputFile,
        parentPid: process.pid,
        ...(toolUseId ? { toolUseId } : {}),
        // A preserved command outlives its droid process: no update stops it.
        ...(updateStop && !preservedAsBackground() ? { updateStop } : {}),
      });
      return true;
    });
    this.notifyChanged();
    this.ensureLivenessPoll();
    this.releaseRecordedFamily(pid);
    if (startToken !== undefined) this.startTokens.set(pid, startToken);
    this.recordFamily(pid, command, cwd, startedAtMs, startToken, release);
    // The command stays in the local store but must not reach telemetry: it
    // is the tool's own input.
    logInfo('[Agent] Registered background process', { pid });
  }

  /**
   * Released by this tracker rather than by ProcessTracker's own shutdown, so
   * background lifetime and `preserveBackgroundProcesses` stay decided here.
   * A root that exits on its own is released without reaping, as
   * `watchProcessExit` does; ProcessTracker's sampler reports that exit even
   * when nothing else observes it, so sampling stops with the root.
   */
  private recordFamily(
    pid: number,
    command: string,
    cwd: string,
    startedAtMs: number,
    startToken: string | undefined,
    release: (() => void) | undefined
  ): void {
    if (process.platform !== 'win32') {
      const releaseOwnership = recordProcessWideOwnership(
        ProcessSource.BackgroundExecute,
        pid,
        { startToken, processGroup: true, retainWhileGroupAlive: true }
      );
      this.ownershipReleases.set(pid, () => {
        releaseOwnership();
        release?.();
      });
      return;
    }
    // As for the record above: without a start token no table row is ever
    // matched to the root, so there is no family to record for it, and its
    // launch is released with the root's record.
    if (startToken === undefined) {
      if (release) this.ownershipReleases.set(pid, release);
      return;
    }
    // The root is the inner `Start-Process` process, no child of this one,
    // so its exit is shown only by the sample that finds it gone.
    let rootGone = false;
    const registration: TrackedProcessRegistration =
      processTracker.registerProcess(`background:${pid}`, pid, {
        command,
        cwd,
        startTime: startedAtMs,
        startToken,
        exitShown: () => rootGone,
        source: ProcessSource.BackgroundExecute,
        releasedByOwner: true,
        sampleFamilyPromptly: true,
        keepsIntervalSample: true,
        // A kill in progress has detached its handle, so this only releases a
        // root that exited on its own.
        onRootGone: () => {
          rootGone = true;
          if (this.recordedFamilies.get(pid) === registration) {
            this.releaseRecordedFamily(pid);
          } else {
            this.rootGoneWhileDetached.add(registration);
          }
        },
      });
    if (release) this.launchReleases.set(registration, release);
    this.recordedFamilies.set(pid, registration);
  }

  private unregisterFamily(registration: TrackedProcessRegistration): void {
    registration.unregister();
    this.launchReleases.get(registration)?.();
    this.launchReleases.delete(registration);
  }

  private releaseRecordedFamily(pid: number): void {
    const registration = this.recordedFamilies.get(pid);
    if (registration) this.unregisterFamily(registration);
    this.recordedFamilies.delete(pid);
    this.ownershipReleases.get(pid)?.();
    this.ownershipReleases.delete(pid);
    this.startTokens.delete(pid);
  }

  /**
   * Takes the record out of the shared map for the duration of a kill, so
   * store cleanup or a root-exit report cannot release it before the kill
   * reaps. The kill must pass it to `reapAndRelease` or, on failure, to
   * `reattachRecordedFamily`.
   */
  private detachRecordedFamily(
    pid: number
  ): TrackedProcessRegistration | undefined {
    const registration = this.recordedFamilies.get(pid);
    this.recordedFamilies.delete(pid);
    return registration;
  }

  /**
   * Returns a failed kill's record so a retry can still reap the descendants
   * only it can reach. It is released instead when the root exited meanwhile
   * (matching a natural exit) or a newer spawn of the same PID owns the slot.
   */
  private reattachRecordedFamily(
    pid: number,
    registration: TrackedProcessRegistration | undefined
  ): void {
    if (!registration) {
      return;
    }
    if (
      this.rootGoneWhileDetached.has(registration) ||
      this.recordedFamilies.has(pid)
    ) {
      this.unregisterFamily(registration);
      return;
    }
    this.recordedFamilies.set(pid, registration);
  }

  /** Terminates the recorded descendants that outlived the root's tree kill. */
  private async reapAndRelease(
    pid: number,
    registration: TrackedProcessRegistration | undefined
  ): Promise<void> {
    if (!registration) {
      return;
    }
    let outcome: OwnedFamilyReapOutcome;
    try {
      outcome = await registration.reapOwnedFamily();
    } catch (error) {
      logWarn('[Agent] Background process recorded-descendant cleanup failed', {
        pid,
        errorName: error instanceof Error ? error.name : 'unknown',
      });
      return;
    } finally {
      this.unregisterFamily(registration);
    }
    if (
      outcome === OwnedFamilyReapOutcome.Survivors ||
      outcome === OwnedFamilyReapOutcome.InspectionFailed
    ) {
      logWarn(
        '[Agent] Could not verify cleanup of recorded background process descendants',
        { pid, outcome }
      );
    }
  }

  /**
   * Observe a registered process until it exits. The callback runs once,
   * whether the process exits on its own or is killed via killProcess: a
   * user-initiated cancellation is still a completion the model should be
   * woken for, not a silent cleanup. The reason passed to the callback lets
   * callers tell the two cases apart.
   *
   * `whileRunning` runs on every poll that finds the process alive. Work tied
   * to it stops exactly when the watch does, including when the watch is
   * cancelled without firing, which a separate timer could outlive.
   */
  watchProcessExit(
    pid: number,
    onExit: (reason: ProcessExitReason) => void | Promise<void>,
    whileRunning?: () => void,
    owedWake?: OwedCompletionWakeRegistration
  ): void {
    this.stopWatchingProcess(pid);
    const scope = getAgentRuntimeScope();
    // An agent that is ending takes no completion: its shutdown hooks may
    // already have run, so nothing would revoke one. The command still runs.
    if (scope?.isActive === false) return;
    const timer = setInterval(() => {
      if (this.isProcessRunning(pid)) {
        try {
          whileRunning?.();
          this.noteOwedWakeOutput(pid);
        } catch (error) {
          // A throw from a timer callback is uncaught and would take the
          // whole CLI process down with the watch.
          logWarn('[Agent] Background process watch poll callback failed', {
            pid,
            cause: error,
          });
        }
        return;
      }
      this.notifyProcessExit(pid);
    }, BACKGROUND_EXIT_POLL_INTERVAL_MS);
    timer.unref?.();
    if (scope && owedWake) this.abandonOwedWakesWithAgent(scope);
    this.exitWatchers.set(pid, {
      timer,
      onExit,
      ...(scope ? { scope } : {}),
      ...(owedWake
        ? {
            owedWake: {
              ...owedWake,
              pid,
              lastActivityAtMs: owedWake.startedAtMs,
              state: OwedCompletionWakeState.Running,
            },
          }
        : {}),
    });
  }

  /**
   * Has an in-process agent's end abandon the wakes owed in its scope.
   * Re-registering replaces the hook, so each agent has one. It runs after
   * owed-work settlement, which still counts these completions.
   */
  private abandonOwedWakesWithAgent(scope: AgentRuntimeScope): void {
    scope.processHost.registerShutdownHook(
      'background-execute-completions',
      () => this.abandonOwedWakes((owner) => owner === scope),
      { priority: SHUTDOWN_HOOK_PRIORITY.ToolProcesses }
    );
  }

  private noteOwedWakeOutput(pid: number): void {
    const watcher = this.exitWatchers.get(pid);
    const outputFile = watcher?.owedWake?.outputFile;
    if (!watcher?.owedWake || !outputFile) return;
    const stats = fs.statSync(outputFile, { throwIfNoEntry: false });
    if (!stats) return;
    const stamp = `${stats.size}:${stats.mtimeMs}`;
    if (stamp === watcher.outputStamp) return;
    // The first poll only takes the baseline unless the command already
    // printed.
    if (watcher.outputStamp !== undefined || stats.size > 0) {
      watcher.owedWake.lastActivityAtMs = Date.now();
    }
    watcher.outputStamp = stamp;
  }

  /**
   * Start a sample of owed commands' activity unless one ran within the
   * sample interval. Called by waits on owed commands, so nothing is sampled
   * in a session nobody waits in.
   */
  sampleOwedWakeActivityWhenDue(): void {
    if (
      this.owedWakeActivitySample ||
      Date.now() - this.lastOwedWakeActivitySampleAtMs <
        getOwedWakeActivitySampleIntervalMs()
    ) {
      return;
    }
    void this.sampleOwedWakeActivity();
  }

  /**
   * Sample the process families of every running owed command now, dating
   * each one's last activity by file writes since its previous sample (its
   * first only sets the baseline). Joins a sample in flight.
   */
  sampleOwedWakeActivity(): Promise<void> {
    this.owedWakeActivitySample ??= this.readOwedWakeActivity()
      .catch((error: unknown) => {
        logWarn('[Agent] Background process activity sample failed', {
          errorName: error instanceof Error ? error.name : 'unknown',
        });
      })
      .finally(() => {
        this.owedWakeActivitySample = undefined;
      });
    return this.owedWakeActivitySample;
  }

  private async readOwedWakeActivity(): Promise<void> {
    this.lastOwedWakeActivitySampleAtMs = Date.now();
    const watchers = [...this.exitWatchers].filter(
      ([, watcher]) => watcher.owedWake
    );
    if (watchers.length === 0) return;
    // Dated before the read, so a file first written while it ran still
    // counts as written since this sample at the next one.
    const sampledAtMs = Date.now();
    const filesByRoot = await readFamilyFilesOpenForWriting(
      watchers.map(([pid]) => pid)
    );
    if (!filesByRoot) return;
    for (const [pid, watcher] of watchers) {
      const files = filesByRoot.get(pid);
      if (!files || !watcher.owedWake || this.exitWatchers.get(pid) !== watcher)
        continue;
      const current = { sampledAtMs, files };
      if (
        watcher.activitySample &&
        familyWroteToFile(watcher.activitySample, current)
      ) {
        watcher.owedWake.lastActivityAtMs = sampledAtMs;
      }
      watcher.activitySample = current;
    }
  }

  /**
   * Completion wakes still owed to a session: running processes plus exited
   * ones whose completion turn has not been delivered yet.
   */
  getOwedCompletionWakes(sessionId: string): OwedCompletionWake[] {
    const owed: OwedCompletionWake[] = [];
    for (const watcher of this.exitWatchers.values()) {
      if (watcher.owedWake?.sessionId === sessionId) {
        owed.push({ ...watcher.owedWake });
      }
    }
    for (const { wake } of this.exitedOwedWakes.values()) {
      if (wake.sessionId === sessionId) owed.push({ ...wake });
    }
    return owed;
  }

  /** The running owed wakes of a session's commands, with their PIDs. */
  private runningOwedWakes(
    sessionId: string,
    toolUseIds: readonly string[]
  ): Array<[number, OwedCompletionWake]> {
    const running: Array<[number, OwedCompletionWake]> = [];
    for (const [pid, watcher] of this.exitWatchers) {
      const wake = watcher.owedWake;
      if (
        wake &&
        wake.sessionId === sessionId &&
        toolUseIds.includes(wake.toolUseId)
      ) {
        running.push([pid, wake]);
      }
    }
    return running;
  }

  /**
   * Detect, with a fresh probe, the exit of these owed commands now instead
   * of at their next poll (which on Windows may read a liveness result up to
   * 10s old), so a command the model just killed, or one that exited as its
   * reminder came due, is not judged as still running.
   */
  detectOwedWakeExits(sessionId: string, toolUseIds: readonly string[]): void {
    for (const [pid] of this.runningOwedWakes(sessionId, toolUseIds)) {
      this.windowsLivenessCache.delete(pid);
      if (!this.isProcessRunning(pid)) this.notifyProcessExit(pid);
    }
  }

  /** Record that a still-running reminder named these owed commands. */
  markOwedCompletionWakesReminded(
    sessionId: string,
    toolUseIds: readonly string[],
    cause: OwedCompletionReminderCause
  ): void {
    for (const [, wake] of this.runningOwedWakes(sessionId, toolUseIds)) {
      wake.remindedFor = cause;
    }
  }

  /**
   * Record that an exited owed wake's completion turn was admitted into its
   * session's turn queue. The wake stays owed (as `queued`) until its exit
   * callback settles, which happens once that turn's outcome is durable.
   */
  markOwedCompletionQueued(command: OwedCommand): void {
    const wake = this.exitedOwedWakes.get(owedCommandKey(command))?.wake;
    if (wake) wake.state = OwedCompletionWakeState.Queued;
  }

  /** The owed wake of one command, running or exited. */
  private owedWakeOf(command: OwedCommand): OwedCompletionWake | undefined {
    const [running] = this.runningOwedWakes(command.sessionId, [
      command.toolUseId,
    ]);
    return (
      running?.[1] ?? this.exitedOwedWakes.get(owedCommandKey(command))?.wake
    );
  }

  /**
   * Whether a command's completion is still owed to its session, which is
   * what admits it: the delivery asks right before each attempt to hand the
   * completion to the session, because its output read, durable lookup and
   * retries can straddle the turn end that revokes it (see
   * abandonOwedCompletionWakes). Read from the wake's own entry, which is
   * held by command (session and tool use), so a later command that reuses
   * the PID of one whose completion is still on its way, or another
   * session's command with the same tool-use id, neither answers for it nor
   * loses its own.
   */
  isCompletionOwed(sessionId: string, toolUseId: string): boolean {
    return this.owedWakeOf({ sessionId, toolUseId }) !== undefined;
  }

  /**
   * Record that the session's turn has ended and is held open waiting on the
   * owed wakes `isWaitingOn` accepts, until the returned release runs. Only
   * while held does such a command's progress count as the turn's progress.
   */
  holdTurnForOwedCompletions(
    sessionId: string,
    isWaitingOn: (wake: OwedCompletionWake) => boolean
  ): () => void {
    this.heldTurnWaits.set(sessionId, isWaitingOn);
    return () => {
      this.heldTurnWaits.delete(sessionId);
    };
  }

  /** Whether a held turn is waiting on this command's owed wake right now. */
  isHeldTurnWaitingOn(command: OwedCommand): boolean {
    const wake = this.owedWakeOf(command);
    if (!wake) return false;
    return this.heldTurnWaits.get(command.sessionId)?.(wake) ?? false;
  }

  /**
   * Stop delivering the completions owed to a session whose turn end is
   * final, so none of them opens a turn on the settled session. A running
   * command keeps running, but its exit no longer delivers. Every exited
   * command's completion stops being owed, whatever stage it is at (reading
   * output, looking up the durable outcome, between retries, or admitted),
   * which its delivery reads as a refusal before any further attempt. One
   * the host still holds queued is withdrawn, which settles its delivery;
   * one the turn already consumed is the host's receipt now, settled by that
   * turn's outcome as it would have been, and nothing here waits on it.
   */
  abandonOwedCompletionWakes(sessionId: string): void {
    this.abandonOwedWakes((_, wake) => wake.sessionId === sessionId);
  }

  /**
   * Abandon the owed wakes `isAbandoned` selects, by the in-process agent
   * that started each (if any) and the wake; see abandonOwedCompletionWakes.
   * An ending agent's hook selects its own, never a newer host's commands on
   * the same session.
   */
  private abandonOwedWakes(
    isAbandoned: (
      owner: AgentRuntimeScope | undefined,
      wake: OwedCompletionWake
    ) => boolean
  ): void {
    for (const [pid, watcher] of this.exitWatchers) {
      if (
        watcher.owedWake?.state === OwedCompletionWakeState.Running &&
        isAbandoned(watcher.scope, watcher.owedWake)
      ) {
        this.stopWatchingProcess(pid);
      }
    }
    for (const [key, { wake, scope }] of this.exitedOwedWakes) {
      if (!isAbandoned(scope, wake)) continue;
      this.exitedOwedWakes.delete(key);
      if (wake.state !== OwedCompletionWakeState.Queued) continue;
      const { sessionId } = wake;
      cancelSessionTurnDelivery({
        sessionId,
        messageId: buildBackgroundExecuteCompletionTurnId(wake.toolUseId),
      }).catch((error: unknown) => {
        logWarn(
          '[Agent] Failed to withdraw an abandoned background Execute completion',
          { sessionId, toolUseId: wake.toolUseId, pid: wake.pid, cause: error }
        );
      });
    }
  }

  /**
   * Cancel a watcher without firing its callback, e.g. to replace it. Its
   * pending kill reason goes with it: only the watcher consumes that, and a
   * later command may reuse the PID.
   */
  private stopWatchingProcess(pid: number): void {
    const watcher = this.exitWatchers.get(pid);
    if (!watcher) {
      return;
    }
    clearInterval(watcher.timer);
    this.exitWatchers.delete(pid);
    this.pendingKillReasons.delete(pid);
  }

  /**
   * Fire a registered exit watcher's callback and clean up its store entry.
   * Idempotent: a no-op once the watcher has already fired or was never
   * registered, so a call racing the poller's own detection can't
   * double-deliver the completion.
   */
  private notifyProcessExit(pid: number): void {
    const watcher = this.exitWatchers.get(pid);
    if (!watcher) {
      return;
    }
    const reason: ProcessExitReason = this.pendingKillReasons.delete(pid)
      ? ProcessExitReason.Killed
      : ProcessExitReason.Exited;
    const owedWake = watcher.owedWake;
    if (owedWake) {
      this.exitedOwedWakes.set(owedCommandKey(owedWake), {
        wake: {
          ...owedWake,
          state: OwedCompletionWakeState.Exited,
          exitedAtMs: Date.now(),
        },
        ...(watcher.scope ? { scope: watcher.scope } : {}),
      });
    }
    this.stopWatchingProcess(pid);
    try {
      this.removeProcessFromStore(pid);
    } catch (error) {
      // Persistence must fail closed without suppressing the completion
      // event or throwing from the caller.
      logWarn('[Agent] Background process exit cleanup failed', {
        pid,
        cause: error,
      });
    }
    void Promise.resolve()
      .then(() => {
        // Its agent may have begun ending since the exit was detected. Do not
        // dispatch a new callback; its shutdown hook revokes the owed wake.
        if (watcher.scope?.isActive === false) return;
        return watcher.onExit(reason);
      })
      .catch((error) => {
        logWarn('[Agent] Background process exit callback failed', {
          pid,
          cause: error,
        });
      })
      .finally(() => {
        if (owedWake) this.exitedOwedWakes.delete(owedCommandKey(owedWake));
      });
  }

  /**
   * Get all tracked processes, optionally filtered by session.
   * Defaults to this CLI's processes, so process controls remain owner-only.
   * A session-scoped status reader may include jobs owned by its TUI peer.
   */
  getProcesses(
    sessionId?: string,
    options?: { includeOtherOwners?: boolean }
  ): BackgroundProcessInfo[] {
    // Cleanup dead processes and reuse the resulting store (single read)
    const store = this.cleanupDeadProcesses();
    const currentPid = process.pid;

    const includeOtherOwners =
      options?.includeOtherOwners === true && !!sessionId;
    let results = store.processes.filter(
      (p) =>
        p.parentPid === currentPid ||
        (includeOtherOwners && p.parentPid !== undefined)
    );

    if (sessionId) {
      results = results.filter((p) => p.sessionId === sessionId);
    }
    return results;
  }

  /**
   * Check if a process is actually running (cross-platform)
   */
  private isProcessRunning(pid: number): boolean {
    if (pid <= 0) return false;

    try {
      // Sending signal 0 checks existence without killing
      process.kill(pid, 0);
      return true;
    } catch (_e) {
      if (process.platform !== 'win32') {
        return false;
      }

      return this.isWindowsProcessRunning(pid);
    }
  }

  /**
   * Bun can report a live Start-Process PID as absent on Windows, so fall back
   * to a native PowerShell probe. The result is cached briefly because this is
   * reached from getProcesses() by the once-a-second liveness poll and by
   * every client snapshot, and a synchronous PowerShell spawn per PID per call
   * would stall the event loop.
   */
  private isWindowsProcessRunning(pid: number): boolean {
    const cached = this.windowsLivenessCache.get(pid);
    if (
      cached &&
      Date.now() - cached.checkedAt < WINDOWS_LIVENESS_CACHE_TTL_MS
    ) {
      return cached.alive;
    }

    const result = spawnSync(
      'powershell.exe',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        '$proc = Get-Process -Id ([int]$env:FACTORY_BACKGROUND_PID) -ErrorAction SilentlyContinue; if ($null -ne $proc) { exit 0 }; exit 1',
      ],
      {
        env: stripWholeProcessSandboxBridgeEnv({
          ...process.env,
          FACTORY_BACKGROUND_PID: String(pid),
        }),
        stdio: 'ignore',
        windowsHide: true,
        timeout: WINDOWS_LIVENESS_PROBE_TIMEOUT_MS,
      }
    );

    // Only a clean "not found" (the script's `exit 1`) proves the process is
    // dead. A spawn failure or a timeout (status === null), or any other exit
    // code, means the probe could not determine liveness. In that case assume
    // the process is still alive and do NOT cache the inconclusive result, so a
    // transient PowerShell hiccup under CI load can neither drop a live
    // background process from the store (cleanupDeadProcesses) nor cause the
    // shutdown kill path to be skipped (forceKillProcess). The next poll
    // re-probes for a definitive answer.
    if (result.error || result.status === null) {
      return true;
    }
    if (result.status !== 0 && result.status !== 1) {
      return true;
    }

    const alive = result.status === 0;
    this.windowsLivenessCache.set(pid, { alive, checkedAt: Date.now() });
    return alive;
  }

  /**
   * Remove dead processes from the store.
   * Returns the current store to avoid redundant re-reads.
   */
  cleanupDeadProcesses(): BackgroundProcessStore {
    const snapshot = this.loadStore();
    const deadProcesses = snapshot.processes.filter(
      (processInfo) => !this.isProcessRunning(processInfo.pid)
    );
    if (deadProcesses.length === 0) return snapshot;

    const deadStarts = new Map(
      deadProcesses.map((processInfo) => [
        processInfo.pid,
        processInfo.startTime,
      ])
    );
    let removedCount = 0;
    const store = this.mutateStore((current) => {
      const initialCount = current.processes.length;
      current.processes = current.processes.filter(
        (p) =>
          deadStarts.get(p.pid) !== p.startTime || this.isProcessRunning(p.pid)
      );
      removedCount = initialCount - current.processes.length;
      return removedCount > 0;
    });
    if (removedCount > 0) {
      logInfo('[Agent] Cleaned up dead background processes', {
        count: removedCount,
      });
      const remaining = new Set(store.processes.map((p) => p.pid));
      for (const pid of deadStarts.keys()) {
        if (!remaining.has(pid)) this.releaseRecordedFamily(pid);
      }
      this.notifyChanged();
    }
    return store;
  }

  /**
   * Remove a process from the store
   */
  private removeProcessFromStore(pid: number): void {
    this.windowsLivenessCache.delete(pid);
    this.releaseRecordedFamily(pid);
    let removed = false;
    this.mutateStore((store) => {
      const initialCount = store.processes.length;
      store.processes = store.processes.filter((p) => p.pid !== pid);
      removed = store.processes.length !== initialCount;
      return removed;
    });
    if (removed) this.notifyChanged();
  }

  /**
   * Calls `listener` after this CLI's set of tracked processes may have
   * changed: a registration, a kill, or an exit. Returns the unsubscribe.
   */
  subscribeToChanges(listener: () => void): () => void {
    // The tracker is process-wide, but a shared-process daemon hosts several
    // agents in it. A change one agent makes must not run another agent's
    // listener in the changing agent's scope, where scope-resolved state such
    // as the current session ID belongs to the wrong agent.
    const scopedListener = bindAgentRuntimeScope(listener);
    this.changeListeners.add(scopedListener);
    this.ensureLivenessPoll();
    return () => {
      this.changeListeners.delete(scopedListener);
      if (this.changeListeners.size === 0) this.stopLivenessPoll();
    };
  }

  /**
   * Runs the listeners and nothing else. Also called by ScriptRuns, whose
   * background runs clients list with these processes.
   */
  notifyChanged(): void {
    for (const listener of this.changeListeners) {
      try {
        listener();
      } catch (error) {
        logWarn('[Agent] Background process change listener failed', {
          cause: error,
        });
      }
    }
  }

  private ownProcesses(): BackgroundProcessInfo[] {
    return this.loadStore().processes.filter(
      (p) => p.parentPid === process.pid
    );
  }

  private ensureLivenessPoll(): void {
    if (this.livenessPoll || this.changeListeners.size === 0) return;
    const ownAtStart = this.ownProcesses();
    if (ownAtStart.length === 0) return;
    this.polledOwnProcessIds = ownProcessIdsKey(ownAtStart);
    // Outlives whichever agent's change started it, so it must not keep that
    // agent's scope.
    this.livenessPoll = runOutsideAgentRuntimeScope(() =>
      setInterval(() => {
        try {
          const own = this.ownProcesses();
          // Another CLI sharing this store can remove this CLI's exited
          // entries while reading its own, and only its listeners hear it.
          const ownIds = ownProcessIdsKey(own);
          const changedElsewhere = ownIds !== this.polledOwnProcessIds;
          this.polledOwnProcessIds = ownIds;
          if (own.length === 0) {
            this.stopLivenessPoll();
            if (changedElsewhere) this.notifyChanged();
            return;
          }
          if (own.some((p) => !this.isProcessRunning(p.pid))) {
            this.cleanupDeadProcesses();
          }
          if (changedElsewhere) this.notifyChanged();
        } catch (error) {
          logWarn('[Agent] Background process liveness poll failed', {
            cause: error,
          });
        }
      }, BACKGROUND_EXIT_POLL_INTERVAL_MS)
    );
    this.livenessPoll.unref?.();
  }

  private stopLivenessPoll(): void {
    if (!this.livenessPoll) return;
    clearInterval(this.livenessPoll);
    this.livenessPoll = undefined;
  }

  /** The running processes this CLI started for `sessionId`, for clients. */
  getSessionSnapshot(sessionId: string): SessionBackgroundProcessesSnapshot {
    const capturedAtMs = Date.now();
    return {
      capturedAtMs,
      processes: this.getProcesses(sessionId).map((info) => ({
        id: backgroundProcessId(info),
        pid: info.pid,
        command: info.command,
        startedAtMs: info.startTime,
        ...(info.toolUseId ? { toolUseId: info.toolUseId } : {}),
        ...(info.outputFile ? { outputFile: info.outputFile } : {}),
      })),
    };
  }

  /**
   * Kills a process this CLI started for `sessionId`, named by its protocol
   * ID. Returns false when no such process is running or it could not be
   * signalled; a client can never signal an arbitrary PID through this.
   */
  async killSessionProcess(
    sessionId: string,
    processId: string
  ): Promise<boolean> {
    const target = this.getProcesses(sessionId).find(
      (info) => backgroundProcessId(info) === processId
    );
    if (!target) return false;
    return this.killProcess(target.pid);
  }

  private getProcessFromStore(pid: number): BackgroundProcessInfo | undefined {
    return this.loadStore().processes.find((p) => p.pid === pid);
  }

  /**
   * Kill a specific process
   * First attempts graceful shutdown with SIGTERM, then escalates to SIGKILL if needed
   */
  async killProcess(pid: number): Promise<boolean> {
    if (!this.isProcessRunning(pid)) {
      // Just cleanup if not running
      this.cleanupDeadProcesses();
      return false;
    }

    const registration = this.detachRecordedFamily(pid);

    // Record intent before the watcher's poller can observe the death, so
    // whichever notices first reports this as a user-initiated kill rather
    // than a natural exit.
    if (this.exitWatchers.has(pid)) {
      this.pendingKillReasons.add(pid);
    }

    return new Promise((resolve) => {
      // First attempt: SIGTERM (graceful)
      treeKill(pid, 'SIGTERM', (err) => {
        if (err) {
          // The signal was never confirmed delivered, so don't attribute
          // whatever happens to this pid next to a user kill.
          this.pendingKillReasons.delete(pid);
          logWarn('[Agent] Failed to send SIGTERM to background process', {
            pid,
            signal: 'SIGTERM',
            ...classifySignalSendFailure(err),
          });
          this.reattachRecordedFamily(pid, registration);
          resolve(false);
          return;
        }

        // The signal may change liveness; drop any cached probe result so the
        // post-SIGTERM check below observes the real state.
        this.windowsLivenessCache.delete(pid);

        // Wait 5 seconds for graceful shutdown, then check if process is still running
        setTimeout(() => {
          // Check if process is still running
          if (this.isProcessRunning(pid)) {
            logWarn(
              '[Agent] Background process did not respond to SIGTERM, escalating to SIGKILL',
              { pid }
            );

            // Escalate to SIGKILL
            treeKill(pid, 'SIGKILL', (killErr) => {
              if (killErr) {
                // Same reasoning as the SIGTERM failure above: neither
                // signal was confirmed delivered.
                this.pendingKillReasons.delete(pid);
                logWarn(
                  '[Agent] Failed to send SIGKILL to background process after SIGTERM timeout',
                  {
                    pid,
                    signal: 'SIGKILL',
                    ...classifySignalSendFailure(killErr),
                  }
                );
                this.reattachRecordedFamily(pid, registration);
                resolve(false);
              } else {
                void this.reapAndRelease(pid, registration).then(() => {
                  this.removeProcessFromStore(pid);
                  logInfo('[Agent] Killed background process with SIGKILL', {
                    pid,
                  });
                  resolve(true);
                });
              }
            });
          } else {
            // Process terminated gracefully
            void this.reapAndRelease(pid, registration).then(() => {
              this.removeProcessFromStore(pid);
              logInfo('[Agent] Killed background process with SIGTERM', {
                pid,
              });
              resolve(true);
            });
          }
        }, 5000);
      });
    });
  }

  /**
   * Force kill a process immediately with SIGKILL (no graceful shutdown).
   * Used only during full CLI shutdown (via killAllProcesses), which clears
   * every registered watcher itself before force-killing; this method no
   * longer cancels the watcher so a future non-shutdown caller would still
   * wake the model like killProcess does.
   */
  async forceKillProcess(pid: number): Promise<boolean> {
    if (!this.isProcessRunning(pid)) {
      this.cleanupDeadProcesses();
      return false;
    }

    const processInfo = this.getProcessFromStore(pid);
    const registration = this.detachRecordedFamily(pid);

    return new Promise((resolve) => {
      treeKill(pid, 'SIGKILL', async (err) => {
        if (err || process.platform === 'win32') {
          // Taken after the kill, failed or not: a root missing from the table
          // ended before it, or exited on its own later and its later children
          // are spared. It is no observed exit, so a row still at the PID is
          // swept as the root itself.
          const outcome = await sweepWindowsProcessFamily(pid, {
            startedAtMs: processInfo?.startTime,
            rootExitedAtMs: Date.now(),
          });
          if (outcome !== WindowsFamilySweepOutcome.Verified) {
            if (err) {
              logWarn(
                '[Agent] Failed to send SIGKILL to background process on force kill',
                {
                  pid,
                  signal: 'SIGKILL',
                  ...classifySignalSendFailure(err),
                  outcome,
                }
              );
              this.reattachRecordedFamily(pid, registration);
              resolve(false);
              return;
            }
            logWarn(
              '[Agent] Could not verify background process family cleanup on force kill',
              { pid, outcome }
            );
          }
        }

        void this.reapAndRelease(pid, registration).then(() => {
          this.removeProcessFromStore(pid);
          logInfo('[Agent] Force killed background process with SIGKILL', {
            pid,
          });
          resolve(true);
        });
      });
    });
  }

  /**
   * Marks the commands that a daemon's exit for an update is about to stop:
   * those owed a completion on such a stop whose owner is the process the
   * daemon runs their session in, which `getSessionHostPid` names. A command
   * that another process running a session it holds started (a terminal, an
   * exec) outlives the exit and stays unmarked. A command of a session the
   * daemon no longer holds stays unmarked too, although under shared agents
   * the daemon still owns it and its exit stops it: that session is not
   * told. It reads every owner's rows, because a session's worker owns its
   * commands' rows, not the daemon. Throws when the store cannot be written.
   */
  markUpdateStopUnderway(
    getSessionHostPid: (sessionId: string) => number | undefined
  ): void {
    this.mutateStore((store) => {
      const stopping = store.processes.filter(
        (row) =>
          row.updateStop === UpdateStop.OwesCompletion &&
          row.sessionId !== undefined &&
          row.parentPid === getSessionHostPid(row.sessionId)
      );
      for (const row of stopping) row.updateStop = UpdateStop.Underway;
      return stopping.length > 0;
    });
  }

  /**
   * Kill all tracked processes owned by this CLI instance
   */
  async killAllProcesses(): Promise<number> {
    if (preservedAsBackground()) {
      logInfo('[Agent] Preserving background processes on shutdown', {
        reason: 'FACTORY_PRESERVE_BACKGROUND_PROCESSES',
      });
      return 0;
    }

    // The CLI itself is exiting: cancel every pending completion watcher up
    // front. forceKillProcess no longer does this per-process, so without
    // this, tearing down a session with live watchers would try to wake a
    // model that's going away with it.
    for (const pid of [...this.exitWatchers.keys()]) {
      this.stopWatchingProcess(pid);
    }

    const processes = this.getProcesses();
    const killed: BackgroundProcessInfo[] = [];

    await Promise.all(
      processes.map(async (p) => {
        const success = await this.forceKillProcess(p.pid);
        if (success) killed.push(p);
      })
    );

    // Those a daemon exiting for an update had marked owe their sessions a
    // completion, kept for the hosts that next load those sessions.
    const nowMs = Date.now();
    const stopped = killed.flatMap(
      (row) => updateStopCompletion(row, nowMs) ?? []
    );
    if (stopped.length > 0) {
      try {
        this.mutateStore((store) => {
          store.updateStopCompletions = [
            ...retainedUpdateStopCompletions(store, nowMs),
            ...stopped,
          ];
          return true;
        });
      } catch (error) {
        // The commands are stopped all the same; their sessions are not told.
        logWarn('[Agent] Failed to keep update-stop background completions', {
          cause: error,
        });
      }
    }

    return killed.length;
  }

  /**
   * Takes out of the store the completions a loaded session is owed for
   * commands that were running when Droid stopped for an update, and hands
   * each to `deliver`. Taking them is one write, so of two hosts that load
   * the session at once only one delivers a completion. Once taken it is
   * owed here like an exited command's, until its delivery settles: one
   * whose delivery fails, or whose agent ends first, is not delivered again.
   */
  deliverUpdateStopCompletions(
    sessionId: string,
    deliver: (completion: UpdateStopCompletion) => Promise<void>
  ): void {
    const isOwedHere = (completion: UpdateStopCompletion): boolean =>
      completion.sessionId === sessionId;
    let taken: UpdateStopCompletion[] = [];
    try {
      // Nearly every load has none to take, and reads without the lock.
      if (
        !retainedUpdateStopCompletions(this.loadStore(), Date.now()).some(
          isOwedHere
        )
      ) {
        return;
      }
      this.mutateStore((store) => {
        const retained = retainedUpdateStopCompletions(store, Date.now());
        taken = retained.filter(isOwedHere);
        store.updateStopCompletions = retained.filter(
          (completion) => !isOwedHere(completion)
        );
        return taken.length > 0;
      });
    } catch (error) {
      // What the store still holds is for the session's next load.
      logWarn('[Agent] Failed to take update-stop background completions', {
        sessionId,
        cause: error,
      });
      return;
    }
    const scope = getAgentRuntimeScope();
    if (scope && taken.length > 0) this.abandonOwedWakesWithAgent(scope);
    for (const completion of taken) {
      const key = owedCommandKey(completion);
      this.exitedOwedWakes.set(key, {
        wake: {
          pid: completion.pid,
          sessionId,
          toolUseId: completion.toolUseId,
          // The summary the model gave the call went with the stopped process.
          summary: '',
          startedAtMs: completion.startTime,
          lastActivityAtMs: completion.stoppedAtMs,
          state: OwedCompletionWakeState.Exited,
          exitedAtMs: completion.stoppedAtMs,
        },
        ...(scope ? { scope } : {}),
      });
      void deliver(completion)
        .catch((error: unknown) => {
          logWarn('[Agent] Update-stop background completion delivery failed', {
            sessionId,
            cause: error,
          });
        })
        .finally(() => {
          this.exitedOwedWakes.delete(key);
        });
    }
  }
}

export const backgroundProcessTracker = BackgroundProcessTracker.getInstance();
