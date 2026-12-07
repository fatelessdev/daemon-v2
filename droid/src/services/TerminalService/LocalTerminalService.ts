import { ChildProcess, spawn } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import path from 'path';
import { setTimeout as sleep } from 'timers/promises';

import treeKill from 'tree-kill';

import { SCRUB_CONTEXT_BYTES } from '@factory/droid-core/tools/utils/constants';
import { readFileRange } from '@factory/droid-core/tools/utils/large-output';
import { InvalidCwdReason } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { withWorkloadCgroup } from '@factory/runtime/shell';
import { isAgentBrowserCommand } from '@factory/utils/agent-browser';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { formatShellCommand } from '@factory/utils/git';
import { scrubToolOutputForSession } from '@/sandbox/hackbotAirgap';
import { invokesBareRipgrep, NON_INTERACTIVE_ENV } from '@factory/utils/shell';

import {
  captureAgentLiveness,
  getAgentRuntimeScope,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { prepareShellChildProcessEnv, toolShellEnv } from '@/sandbox/env';
import type {
  PreparedSpawn,
  SandboxLaunch,
  SandboxLaunchRequest,
} from '@/sandbox/types';
import {
  OwnedFamilyReapOutcome,
  ProcessCleanupTrigger,
  ProcessSource,
} from '@/services/enums';
import {
  getProcessTracker,
  type ProcessTracker,
  startFamilyCleanupReport,
} from '@/services/ProcessTracker';
import { getSandboxService } from '@/services/SandboxService';
import { applySelfKillGuard } from '@/services/TerminalService/selfKillGuard';
import type {
  ITerminalService,
  TerminalCreateParams,
  TerminalExitStatus,
  TerminalOutput,
  TerminalOutputOptions,
  TerminalReleaseOptions,
} from '@/services/TerminalService/types';
import type {
  FamilyCleanupSurvivors,
  TrackedProcessRegistration,
} from '@/services/types';
import {
  applyAgentBrowserDefaults,
  ensureAgentBrowserInstalled,
  getAgentBrowserSkillDataDir,
} from '@/utils/agentBrowserEmbedded';
import {
  WINDOWS_PYTHON_UTF8_ENV,
  WORKLOAD_CGROUP_JOIN,
} from '@/utils/constants';
import { ExitStage, WindowsFamilySweepOutcome } from '@/utils/enums';
import { getRipgrepPath } from '@/utils/grep-utils';
import {
  groupMembersLeft,
  isExitShown,
  readChildStartToken,
} from '@/utils/processTable';
import { ensureRipgrepBinary } from '@/utils/ripgrepEmbedded';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import type {
  WindowsProcessCleanupContext,
  WindowsProcessIdentity,
} from '@/utils/types';
import { generateUUID } from '@/utils/uuid';
import { rewriteCommandForWindowsArgv } from '@/utils/windowsArgvEncoding';
import {
  forceKillWindowsProcessTree,
  resolveWindowsPowerShellExecutable,
  withRipgrepPathOnWindowsCommand,
  sweepWindowsProcessFamily,
} from '@/utils/windowsShell';

const PROCESS_KILL_GRACE_MS = 200;
const PROCESS_DETACH_GRACE_MS = 250;
/**
 * A signalled process usually dies within a millisecond or two, so the exit
 * poll starts there and backs off to the cap: a fixed cap-length first wait
 * puts that whole wait on every cancelled command, inside the exit budget.
 */
const PROCESS_KILL_POLL_FIRST_INTERVAL_MS = 1;
const PROCESS_KILL_POLL_MAX_INTERVAL_MS = 25;
/** How long a kill waits for 'exit' once the wrapper PID is seen dead. */
const WRAPPER_EXIT_EVENT_WAIT_MS = 1_000;

/**
 * How long a Windows command's waiters are held after it exits for its output
 * pipes to drain, when a process it left running keeps them open.
 */
const WINDOWS_OUTPUT_DRAIN_GRACE_MS = 500;
const WINDOWS_CONSOLE_UTF8_SWITCH =
  'try { [Console]::OutputEncoding = [Console]::InputEncoding = [Text.UTF8Encoding]::new($false) } catch {}';
/**
 * A `using` statement or a script `param` block (with its attributes) must be
 * the first statement, so nothing can be placed ahead of it.
 */
const POWERSHELL_LEADING_ONLY_STATEMENT =
  /^(?:using\s|(?:\[[\w.]+(?:\([^)]*\))?\]\s*)*param\s*\()/i;
const POWERSHELL_LEADING_TRIVIA = /^(?:\s+|#[^\n]*|<#[\s\S]*?#>)+/;

const UNIX_BASH_PATHS = ['/bin/bash', '/usr/bin/bash'] as const;
// Bun 1.3.14 intermittently rejects extra `child_process.spawn` pipe slots
// while constructing their parent-side streams. Poll the explicit owner PID
// instead so Execute still reaps its process group after a hard owner crash.
// The watcher must not use command or process substitution: bash 5.2 runs a
// TERM trap that lands during one inside the substitution's parser, where the
// trap fails to parse. The watcher then keeps polling, and the supervisor
// waits on it forever, so the command never reports its exit.
const UNIX_OWNER_LIVENESS_SUPERVISOR = `
${WORKLOAD_CGROUP_JOIN}

# kill -0 alone succeeds against an owner that died but is not yet reaped, so
# the parent check is what notices that death. It is skipped where ps cannot
# run at all: macOS forbids a sandboxed process from running a setuid binary
# such as /bin/ps, and minimal images may not ship ps. ps pads the PID it
# prints; trim it explicitly instead of relying on IFS holding a space.
owner_is_alive() {
  kill -0 "$owner_pid" 2>/dev/null || return 1
  [[ -n $check_parent ]] || return 0
  ps -o ppid= -p "$$" 2>/dev/null | {
    IFS= read -r parent_pid &&
      [[ "\${parent_pid//[[:space:]]/}" == "$owner_pid" ]]
  }
}

# The watcher reaps its own sleep when stopped, so a finished command's
# process group holds only what the command itself left running. The trap
# names the sleep by job rather than by a saved PID: a stop that lands after
# the sleep starts but before its PID is saved would otherwise leave it
# running, and a job that has already been waited for names no process.
watch_owner() {
  trap 'kill %% 2>/dev/null || :; wait; exit 0' TERM
  # Probed once so a sandbox that refuses ps is not asked on every poll.
  check_parent=
  ps -o ppid= -p "$$" >/dev/null 2>&1 && check_parent=1
  while owner_is_alive; do
    sleep 2 &
    wait "$!"
  done
  # TERM first, as for a background command: a Git that is killed outright
  # leaves its lock files behind. The trap above would end this watcher on it.
  trap '' TERM
  kill -TERM -- -$$ 2>/dev/null
  sleep 1
  kill -KILL -- -$$ 2>/dev/null || true
}

owner_pid=$1
shift
watch_owner &
watcher_pid=$!
"$@"
status=$?
kill "$watcher_pid" 2>/dev/null || true
wait "$watcher_pid" 2>/dev/null || true
exit "$status"
`.trim();

/**
 * Windows: outcome of a cleanup pass over the processes this terminal owns.
 * Only `terminated` means the family is verifiably gone.
 */
type OwnedFamilyCleanupOutcome =
  | 'terminated'
  | 'survivors-remain'
  | 'inspection-failed';

/** Ownership identity carried by every cleanup log line for one terminal. */
type TerminalCleanupContext = WindowsProcessCleanupContext & {
  terminalId: string;
  reason: 'kill' | 'release';
};

/**
 * What killing a live wrapper settled. `owesExitedWrapperCleanup` means the
 * wrapper's exit was observed in a way only the exited-wrapper cleanup can
 * finish (see `killProcessTree`); otherwise the kill itself has the outcome.
 */
type LiveKillResult =
  | { owesExitedWrapperCleanup: true }
  | { owesExitedWrapperCleanup: false; outcome: OwnedFamilyCleanupOutcome };

function warnUnverifiedCleanup({
  startedAt,
  pid,
  context,
  ...details
}: {
  outcome: OwnedFamilyCleanupOutcome;
  phase: 'live-wrapper' | 'exited-wrapper';
  startedAt: number;
  pid: number;
  context: TerminalCleanupContext;
} & FamilyCleanupSurvivors): void {
  if (details.outcome === 'terminated') return;
  logWarn(
    '[LocalTerminalService] Could not verify cleanup of owned descendants',
    {
      pid,
      ...details,
      durationMs: Date.now() - startedAt,
      ...context,
    }
  );
}

const WINDOWS_REAP_SEVERITY: Record<OwnedFamilyCleanupOutcome, number> = {
  terminated: 0,
  'inspection-failed': 1,
  'survivors-remain': 2,
};

function windowsSweepCleanupOutcome(
  outcome: WindowsFamilySweepOutcome
): OwnedFamilyCleanupOutcome {
  switch (outcome) {
    case WindowsFamilySweepOutcome.Verified:
      return 'terminated';
    case WindowsFamilySweepOutcome.Survivors:
      return 'survivors-remain';
    case WindowsFamilySweepOutcome.InspectionFailed:
      return 'inspection-failed';
    default:
      return assertNever(outcome);
  }
}

function recordedReapCleanupOutcome(
  outcome: OwnedFamilyReapOutcome
): OwnedFamilyCleanupOutcome {
  switch (outcome) {
    case OwnedFamilyReapOutcome.None:
    case OwnedFamilyReapOutcome.Terminated:
      return 'terminated';
    case OwnedFamilyReapOutcome.Survivors:
      return 'survivors-remain';
    case OwnedFamilyReapOutcome.InspectionFailed:
      return 'inspection-failed';
    default:
      return assertNever(outcome);
  }
}

/**
 * Windows command wrappers whose exit has not been observed, across every
 * service instance. Until the 'exit' event, Node holds the process handle,
 * so the PID cannot have been reused by an unrelated process.
 */
const liveWindowsWrappers = new Set<ChildProcess>();
let windowsConsoleCloseHandlerInstalled = false;

/**
 * Closing Droid's console window delivers SIGHUP, and Windows ends Droid about
 * five seconds later whether or not the async shutdown hooks are done.
 * Commands get their own hidden console, so the window close does not reach
 * them either. This listener goes first and kills them synchronously.
 */
function killLiveWindowsWrappersOnConsoleClose(): void {
  for (const wrapper of liveWindowsWrappers) {
    if (wrapper.pid !== undefined) {
      forceKillWindowsProcessTree(wrapper.pid);
    }
  }
  liveWindowsWrappers.clear();
}

function trackLiveWindowsWrapper(wrapper: ChildProcess): void {
  liveWindowsWrappers.add(wrapper);
  if (!windowsConsoleCloseHandlerInstalled) {
    windowsConsoleCloseHandlerInstalled = true;
    process.prependListener('SIGHUP', killLiveWindowsWrappersOnConsoleClose);
  }
}

interface TerminalOutputFile {
  outputDirPath: string;
  outputFilePath: string;
  outputFileHandle: fs.promises.FileHandle;
}

interface LocalTerminalState {
  terminalId: string;
  process: ChildProcess;
  /**
   * Wrapper PID retained independently of `process`, because it stays a valid
   * ownership token (the POSIX process-group id, or the Windows family root)
   * after the wrapper itself has exited.
   */
  ownedPid: number | undefined;
  exitPromise: Promise<TerminalExitStatus>;
  exitResult?: TerminalExitStatus;
  /**
   * Read in the 'exit' listener, which libuv runs right after closing the
   * wrapper's process handle; bounds which children can have been its own.
   */
  exitedAtMs?: number;
  /**
   * The exit as callers see it. On Windows it trails `exitResult` until the
   * output pipes drain (or the drain grace passes), so output read after
   * seeing it is complete.
   */
  reportedExit?: TerminalExitStatus;
  cwd: string;
  createdAt: number;
  usesDetachedProcessGroup: boolean;
  /**
   * The tracker of the scope that creates the command, taken in the
   * synchronous step that admits and spawns it: a scope that begins ending
   * after that step may no longer resolve its tracker, and the command must
   * still be recorded and released.
   */
  tracker: ProcessTracker;
  /**
   * Records the wrapper's descendants while they are still linked to it,
   * which is the only ownership evidence left once an intermediate parent
   * exits or a descendant leaves the wrapper's process group.
   */
  registration?: TrackedProcessRegistration;
  /**
   * The terminal's one release pass, which every release joins. Its end
   * drops the registration, so a second pass ending first would leave the
   * first nothing to reap by.
   */
  releasePass?: Promise<void>;
  /**
   * POSIX only: set when a kill or a release began while the command was
   * still running. Nothing such a command started was left behind on
   * purpose, so its cleanup also ends the descendants recorded outside its
   * process group. A command that exits on its own may leave a detached
   * child running.
   */
  stoppedWhileRunning?: true;
  /**
   * POSIX only: a kill was already reported. Overlapping callers each run
   * their own signalling pass, but one cancelled command counts one kill.
   */
  killReported?: true;
  toolId?: string;
  sessionId?: string;
  outputDirPath: string;
  outputFilePath: string;
  outputFileHandle: fs.promises.FileHandle;
  /**
   * Windows only: settles once the child's stdout and stderr pipes have
   * closed and everything read from them is in the output file.
   */
  outputCopied?: Promise<void>;
  lastKnownSize: number;
  cached:
    | {
        tailBytes: number | 'whole';
        size: number;
        output: string;
        truncated: boolean;
      }
    | undefined;
  // Used only for existing tests that introspect internal state.
  output: string;
  /**
   * Windows only: the cleanup pass in flight, which a concurrent caller joins.
   * A detached process group runs one pass per kill instead.
   */
  cleanup?: Promise<void>;
}

export class LocalTerminalService implements ITerminalService {
  private terminals = new Map<string, LocalTerminalState>();

  private toolTerminals = new Map<string, Set<string>>();

  /**
   * Commands this service has spawned whose terminals are not registered
   * yet, each settling once its terminal is registered or its spawn failed.
   */
  private readonly spawning = new Set<Promise<{ terminalId: string }>>();

  /** Set by `releaseAll`. From then on no create spawns a command. */
  private released = false;

  /**
   * Whether the agent scope this service was created in is still active,
   * asked at each spawn beside the service's own release: a scope stops
   * being active before it releases its services, and its shutdown hooks
   * run in between. A service created outside any scope belongs to the
   * process and is always active.
   */
  private readonly ownerStartsCommands = captureAgentLiveness();

  async create(params: TerminalCreateParams): Promise<{ terminalId: string }> {
    const terminalId = generateUUID();

    const output =
      await LocalTerminalService.createTerminalOutputFile(terminalId);

    const createdAt = Date.now();
    let registered: Promise<{ terminalId: string }>;
    try {
      const { file, args, options, release } = await this.prepareSpawn(params, {
        outputFd: output.outputFileHandle.fd,
      });
      // From the check to the record is one synchronous step. An await
      // inside it would let a release begin after the check and never learn
      // of the command, or begin after the spawn and not find it recorded.
      if (this.released || !this.ownerStartsCommands()) {
        release?.();
        throw new MetaError(
          'Terminal service is no longer starting commands: its owner is closing'
        );
      }
      const tracker = getProcessTracker();
      const child = spawn(file, args, options);
      if (release) {
        child.once('exit', release);
        child.once('error', release);
      }
      registered = this.registerSpawned(child, {
        terminalId,
        params,
        createdAt,
        tracker,
        ...output,
      });
      this.spawning.add(registered);
    } catch (error) {
      await LocalTerminalService.discardOutput(output);
      throw error;
    }
    try {
      return await registered;
    } finally {
      this.spawning.delete(registered);
    }
  }

  private async registerSpawned(
    child: ChildProcess,
    {
      terminalId,
      params,
      createdAt,
      tracker,
      outputDirPath,
      outputFilePath,
      outputFileHandle,
    }: TerminalOutputFile & {
      terminalId: string;
      params: TerminalCreateParams;
      createdAt: number;
      tracker: ProcessTracker;
    }
  ): Promise<{ terminalId: string }> {
    let subprocess: ChildProcess;
    try {
      subprocess = await LocalTerminalService.waitForSpawn(child, params.cwd);
    } catch (error) {
      await LocalTerminalService.discardOutput({
        outputDirPath,
        outputFileHandle,
      });
      throw error;
    }
    const startToken = readChildStartToken(subprocess);

    let resolveExit: (result: TerminalExitStatus) => void;
    const exitPromise = new Promise<TerminalExitStatus>((resolve) => {
      resolveExit = resolve;
    });

    const cwd = params.cwd ?? getAgentWorkingDirectory();
    const state: LocalTerminalState = {
      terminalId,
      process: subprocess,
      ownedPid: subprocess.pid,
      output: '',
      exitPromise,
      cwd,
      createdAt,
      usesDetachedProcessGroup: process.platform !== 'win32',
      tracker,
      // Keyed by terminal rather than tool: tool cancellation already reaches
      // this terminal through killByToolId.
      registration:
        subprocess.pid !== undefined
          ? tracker.registerProcess(`terminal:${terminalId}`, subprocess.pid, {
              command: params.commandAsWritten ?? params.command,
              cwd,
              startTime: createdAt,
              startToken,
              exitShown: () => isExitShown(subprocess),
              source: ProcessSource.Execute,
              detachedProcessGroup: process.platform !== 'win32',
              releasedByOwner: true,
              exitedOnItsOwn: () => LocalTerminalService.exitedOnItsOwn(state),
              sampleFamilyPromptly: true,
              keepsIntervalSample: process.platform === 'win32',
            })
          : undefined,
      toolId: params.toolId,
      sessionId: getAgentRuntimeScope()?.sessionId,
      outputDirPath,
      outputFilePath,
      outputFileHandle,
      outputCopied:
        process.platform === 'win32'
          ? LocalTerminalService.copyChildOutputToFile(
              subprocess,
              outputFileHandle,
              terminalId
            )
          : undefined,
      lastKnownSize: 0,
      cached: undefined,
    };

    if (process.platform === 'win32') {
      trackLiveWindowsWrapper(subprocess);
    }
    subprocess.on('exit', (code, signal) => {
      liveWindowsWrappers.delete(subprocess);
      state.exitedAtMs = Date.now();
      const exitResult = { exitCode: code, signal };
      state.exitResult = exitResult;
      const reportExit = () => {
        state.reportedExit = exitResult;
        resolveExit!(exitResult);
      };
      if (!state.outputCopied) {
        reportExit();
        return;
      }
      // Callers read the output file once they see the exit, so it is
      // reported after the pipes drain. A process the command left running
      // can keep the pipes open indefinitely, so the wait is bounded; later
      // output is still copied.
      void LocalTerminalService.settleWithin(
        state.outputCopied,
        WINDOWS_OUTPUT_DRAIN_GRACE_MS
      ).then(reportExit);
    });

    this.terminals.set(terminalId, state);

    if (params.toolId) {
      if (!this.toolTerminals.has(params.toolId)) {
        this.toolTerminals.set(params.toolId, new Set());
      }
      this.toolTerminals.get(params.toolId)!.add(terminalId);
    }

    return { terminalId };
  }

  async getOutput(
    terminalId: string,
    options?: TerminalOutputOptions
  ): Promise<TerminalOutput> {
    const state = this.terminals.get(terminalId);
    if (!state) {
      throw new MetaError(`Unknown terminal: ${terminalId}`, { terminalId });
    }

    return {
      ...(await this.readTerminalOutput(state, options?.tailBytes ?? 'whole')),
      exitStatus: state.reportedExit,
    };
  }

  async getOutputFile(
    terminalId: string
  ): Promise<{ path: string; bytes: number }> {
    const state = this.terminals.get(terminalId);
    if (!state) {
      throw new MetaError(`Unknown terminal: ${terminalId}`, { terminalId });
    }
    const { size } = await state.outputFileHandle.stat();
    return { path: state.outputFilePath, bytes: size };
  }

  async waitForExit(terminalId: string): Promise<TerminalExitStatus> {
    const state = this.terminals.get(terminalId);
    if (!state) {
      throw new MetaError(`Unknown terminal: ${terminalId}`, { terminalId });
    }
    return state.exitPromise;
  }

  async kill(terminalId: string): Promise<void> {
    const state = this.terminals.get(terminalId);
    if (state) {
      await LocalTerminalService.awaitCleanup(
        state,
        this.terminateOwnedFamily(state, 'kill')
      );
    }
  }

  async countLeftoverProcesses(terminalId: string): Promise<number> {
    const state = this.terminals.get(terminalId);
    const pid = state?.ownedPid;
    if (
      !state?.exitResult ||
      pid === undefined ||
      !state.usesDetachedProcessGroup ||
      !LocalTerminalService.signalTargetExists(-pid)
    ) {
      return 0;
    }
    // A child it lists gets the rest of the detach grace before it counts.
    let left = await LocalTerminalService.membersLeftInGroup(
      state.tracker,
      pid
    );
    const graceLeftMs = LocalTerminalService.detachGraceLeftMs(state);
    if (typeof left !== 'string' && left.length > 0 && graceLeftMs > 0) {
      await new Promise<void>((resolve) => {
        setTimeout(resolve, graceLeftMs);
      });
      left = await LocalTerminalService.membersLeftInGroup(state.tracker, pid);
    }
    return typeof left === 'string' ? 0 : left.length;
  }

  async release(
    terminalId: string,
    options?: TerminalReleaseOptions
  ): Promise<void> {
    const state = this.terminals.get(terminalId);
    if (state) {
      state.releasePass ??= this.runReleasePass(state, options);
      await state.releasePass;
    }
  }

  private async runReleasePass(
    state: LocalTerminalState,
    options: TerminalReleaseOptions | undefined
  ): Promise<void> {
    // The registration outlives the cleanup so that an exit which stops
    // waiting on it still hands the process to its courier.
    await LocalTerminalService.awaitCleanup(
      state,
      this.terminateOwnedFamily(state, 'release').finally(() => {
        state.registration?.unregister();
      })
    );
    if (state.outputCopied) {
      state.process.stdout?.destroy();
      state.process.stderr?.destroy();
      await state.outputCopied;
    }
    await state.outputFileHandle.close().catch(() => {});
    if (!options?.keepOutputFile) {
      await LocalTerminalService.removeOutputDir(state.outputDirPath);
    }
    if (state.toolId) {
      const toolTerminalIds = this.toolTerminals.get(state.toolId);
      if (toolTerminalIds) {
        toolTerminalIds.delete(state.terminalId);
        if (toolTerminalIds.size === 0) {
          this.toolTerminals.delete(state.toolId);
        }
      }
    }
    this.terminals.delete(state.terminalId);
  }

  /**
   * Ends the service. From this call on no create spawns a command, so every
   * terminal this service will ever own is registered or was just spawned;
   * each is released, a spawned one once it has registered. A create still
   * preparing is not waited for: it fails when it reaches its spawn.
   */
  releaseAll(): Promise<void> {
    this.released = true;
    return Promise.all([
      ...Array.from(this.terminals.keys(), (id) => this.release(id)),
      ...Array.from(this.spawning, (registered) =>
        registered.then(
          ({ terminalId }) => this.release(terminalId),
          () => {}
        )
      ),
    ]).then(() => {});
  }

  async killByToolId(toolId: string): Promise<void> {
    const terminalIds = this.toolTerminals.get(toolId);
    if (!terminalIds || terminalIds.size === 0) {
      return;
    }
    const idsToKill = Array.from(terminalIds);
    await Promise.all(
      idsToKill.map(async (terminalId) => {
        await this.kill(terminalId);
        await this.release(terminalId);
      })
    );
  }

  /**
   * Waits on a terminal's cleanup. A handed-off exit stops waiting at once
   * when the terminal is registered with the process tracker, whose exit
   * courier finishes the kill; on Windows a kill spawns process-table reads
   * that outlast the exit schedule. An unregistered terminal has no courier,
   * so its cleanup is always waited on.
   */
  private static awaitCleanup(
    state: LocalTerminalState,
    cleanup: Promise<void>
  ): Promise<void | undefined> {
    return state.registration
      ? LocalTerminalService.unlessExiting(cleanup)
      : cleanup;
  }

  /**
   * Waits on `work`, which a handed-off exit does not: it takes the result
   * only if `work` has already settled. Such an exit ends the process within
   * a few tens of milliseconds, so whatever a cleanup waits for there comes
   * out of the time it has left to signal.
   */
  private static unlessExiting<T>(work: Promise<T>): Promise<T | undefined> {
    return getShutdownCoordinator().withinExitStage(ExitStage.Trigger, work);
  }

  /**
   * Terminates everything this terminal owns, whether or not the wrapper is
   * still running.
   *
   * Callers overlap: Execute's timeout kill is still in flight when its
   * finally releases, and cancellation's killByToolId runs beside the abort
   * kill. On Windows a second caller joins the pass in flight: two passes
   * would race taskkill over the same PID, and a pass started during a
   * release would reap through the registration that release unregisters
   * once its own pass settles. A detached process group runs a pass per
   * kill beside its one release pass: a release waits out the detach grace,
   * which a kill must not inherit, and each pass sends a signal only to what
   * shows as this terminal's in the run that sends it (`endTree`), so two
   * passes are harmless.
   */
  private terminateOwnedFamily(
    state: LocalTerminalState,
    reason: 'kill' | 'release'
  ): Promise<void> {
    if (state.usesDetachedProcessGroup) {
      return this.reportOwnedFamilyCleanup(state, reason);
    }
    state.cleanup ??= this.reportOwnedFamilyCleanup(state, reason).finally(
      () => {
        state.cleanup = undefined;
      }
    );
    return state.cleanup;
  }

  /**
   * Ends what this terminal owns and, on POSIX, reports the pass through the
   * cleanup counters. Windows terminals already report through their
   * tracker registration's owned-family reap.
   */
  private async reportOwnedFamilyCleanup(
    state: LocalTerminalState,
    reason: 'kill' | 'release'
  ): Promise<void> {
    const pid = state.ownedPid;
    if (pid === undefined) {
      return;
    }

    const context: TerminalCleanupContext = {
      terminalId: state.terminalId,
      toolId: state.toolId,
      sessionId: state.sessionId,
      reason,
    };

    if (process.platform === 'win32') {
      await this.cleanUpWindowsFamily(state, pid, context);
      return;
    }
    const registration = state.registration;
    if (!registration) return;
    if (!state.exitResult) state.stoppedWhileRunning = true;
    const exitedOnItsOwn = LocalTerminalService.exitedOnItsOwn(state);
    // Cancellation's killByToolId runs beside the abort kill: one cancelled
    // command must count as one kill.
    const report =
      reason === 'kill' && state.killReported
        ? undefined
        : startFamilyCleanupReport({
            processSource: ProcessSource.Execute,
            context:
              reason === 'kill'
                ? ProcessCleanupTrigger.TerminalKill
                : ProcessCleanupTrigger.TerminalRelease,
          });
    if (reason === 'kill') state.killReported = true;
    const startedAt = Date.now();
    const phase = state.exitResult ? 'exited-wrapper' : 'live-wrapper';
    // A release gives the children of a command that exited on its own the
    // rest of the detach grace to leave its group or finish; a kill gives
    // them none. Only the group no longer answering ends the wait early: a
    // listing can miss a child, or fail. What such a command moved out of
    // its group is left running, so once its group is gone nothing is left
    // to end, and the common clean release reads no table.
    const groupGone =
      exitedOnItsOwn &&
      (await LocalTerminalService.waitForProcessExit(
        -pid,
        reason === 'release' ? LocalTerminalService.detachGraceLeftMs(state) : 0
      ));
    const { outcome, survivors } = groupGone
      ? { outcome: OwnedFamilyReapOutcome.None, survivors: {} }
      : await registration.end({ graceMs: PROCESS_KILL_GRACE_MS });
    warnUnverifiedCleanup({
      outcome: recordedReapCleanupOutcome(outcome),
      phase,
      ...survivors,
      startedAt,
      pid,
      context,
    });
    report?.finish(outcome, survivors);
  }

  /**
   * Windows: ends a live wrapper and its family, or what an exited one left.
   * A cached `exitResult` only proves the wrapper is gone. Descendants it
   * spawned survive it, so the wrapper-exited path still has to sweep the
   * owned family, from retained ownership information: `taskkill /T`
   * against the dead wrapper PID is deliberately not retried, since that
   * PID no longer identifies anything. A descendant whose parent exited
   * before it was ever recorded is not reachable and is not reaped.
   */
  private async cleanUpWindowsFamily(
    state: LocalTerminalState,
    pid: number,
    context: TerminalCleanupContext
  ): Promise<void> {
    // A wrapper whose exit landed during the kill's sweep still owes the
    // exited-wrapper sweep below.
    if (!state.exitResult) {
      const killStartedAt = Date.now();
      const killed = await LocalTerminalService.killProcessTree(
        pid,
        state,
        context
      );
      if (!killed.owesExitedWrapperCleanup) {
        warnUnverifiedCleanup({
          outcome: killed.outcome,
          phase: 'live-wrapper',
          startedAt: killStartedAt,
          pid,
          context,
        });
        return;
      }
    }
    const startedAt = Date.now();
    const outcome = await LocalTerminalService.reapWindowsFamily(
      pid,
      state.registration,
      {
        startedAtMs: state.createdAt,
        rootExited: true,
        rootExitedAtMs: state.exitedAtMs,
        ...context,
      }
    );
    warnUnverifiedCleanup({
      outcome,
      phase: 'exited-wrapper',
      startedAt,
      pid,
      context,
    });
  }

  /**
   * What the tracker's next read shows in the group this terminal's wrapper
   * led (`groupMembersLeft`), or that the table could not be read.
   */
  private static async membersLeftInGroup(
    tracker: ProcessTracker,
    pid: number
  ): Promise<ReturnType<typeof groupMembersLeft> | 'inspection-failed'> {
    const table = await tracker.refreshOwnedFamilies();
    return table ? groupMembersLeft(table.values(), pid) : 'inspection-failed';
  }

  /**
   * What is left of the detach grace since the command exited: never more
   * than the grace, whatever the wall clock was set to in between.
   */
  private static detachGraceLeftMs(state: LocalTerminalState): number {
    return Math.min(
      PROCESS_DETACH_GRACE_MS,
      (state.exitedAtMs ?? Date.now()) + PROCESS_DETACH_GRACE_MS - Date.now()
    );
  }

  /**
   * POSIX: the command exited before any kill or release of it began, so
   * what it moved out of its group was left behind on purpose. Its
   * registration carries this to every stop of the command, the exit
   * courier's included.
   */
  private static exitedOnItsOwn(state: LocalTerminalState): boolean {
    return state.exitResult !== undefined && !state.stoppedWhileRunning;
  }

  /**
   * Liveness probe for a PID or (negated) process-group id. ESRCH and ENOENT
   * mean the target is gone; success or any other error, EPERM included,
   * means it is present or its state is unknown. Cheap enough to keep the
   * common already-clean release off the table read.
   */
  private static signalTargetExists(target: number): boolean {
    try {
      process.kill(target, 0);
      return true;
    } catch (error) {
      const errnoCode = getErrorCode(error);
      return errnoCode !== 'ESRCH' && errnoCode !== 'ENOENT';
    }
  }

  /**
   * Runs the Windows family sweep, then terminates the recorded descendants,
   * and reports the worse of the two results: a verified survivor over an
   * unverifiable result, and either over success.
   */
  private static async reapWindowsFamily(
    pid: number,
    registration: TrackedProcessRegistration | undefined,
    identity: WindowsProcessIdentity
  ): Promise<OwnedFamilyCleanupOutcome> {
    const swept = windowsSweepCleanupOutcome(
      await sweepWindowsProcessFamily(pid, identity)
    );
    const recorded = recordedReapCleanupOutcome(
      (await registration?.reapOwnedFamily()) ?? OwnedFamilyReapOutcome.None
    );
    return WINDOWS_REAP_SEVERITY[swept] >= WINDOWS_REAP_SEVERITY[recorded]
      ? swept
      : recorded;
  }

  /**
   * Windows: kills a live wrapper and what it owns. The family still owes
   * the exited-wrapper cleanup when the wrapper's 'exit' lands only after
   * the sweep had run without its timestamp: only the exited-wrapper sweep
   * can then adopt the dead wrapper's children. Otherwise the result
   * carries the reap's outcome.
   */
  private static async killProcessTree(
    pid: number,
    state: LocalTerminalState,
    context: TerminalCleanupContext
  ): Promise<LiveKillResult> {
    let wrapperExited = false;
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      await LocalTerminalService.killWithTreeKill(pid, signal);
      wrapperExited = await LocalTerminalService.waitForProcessExit(pid);
      if (wrapperExited) break;
    }

    // The waits above only observe the wrapper, and `taskkill /T` walks
    // parent links that are still live. A grandchild orphaned as the wrapper
    // died is therefore invisible to both: cleanup reports success while the
    // process keeps running. The sweep adopts the exited wrapper's remaining
    // children, and descendants recorded while they were still linked are
    // reaped through the registration.
    //
    // Deliberately not gated on the wrapper surviving - the leak happens on
    // the path where the wrapper exits cleanly.
    const rootExited = wrapperExited || state.exitResult !== undefined;
    // Only the wrapper's own 'exit' bounds which children were its; without
    // it the sweep adopts none of the dead wrapper's children.
    if (rootExited && state.exitedAtMs === undefined) {
      // The raw event rather than `exitPromise`, which on Windows also
      // waits for the output pipes to drain.
      await LocalTerminalService.settleWithin(
        once(state.process, 'exit'),
        WRAPPER_EXIT_EVENT_WAIT_MS
      );
    }
    const rootExitedAtMs = rootExited ? state.exitedAtMs : undefined;
    const outcome = await LocalTerminalService.reapWindowsFamily(
      pid,
      state.registration,
      {
        startedAtMs: state.createdAt,
        // Once the wrapper is gone its PID may be reused, so the sweep must
        // not treat whatever holds it now as the root of this family.
        rootExited,
        rootExitedAtMs,
        ...context,
      }
    );
    // The 'exit' can land after the bounded wait gave up, while the sweep
    // ran without its timestamp.
    return rootExitedAtMs === undefined && state.exitedAtMs !== undefined
      ? { owesExitedWrapperCleanup: true }
      : { owesExitedWrapperCleanup: false, outcome };
  }

  /**
   * Windows: `taskkill /T /F` on the wrapper. tree-kill reports taskkill's
   * numeric exit status, which cannot tell an already-exited member from a
   * real failure; the family sweep that follows verifies and reports
   * survivors.
   */
  private static async killWithTreeKill(
    pid: number,
    signal: NodeJS.Signals
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      treeKill(pid, signal, () => resolve());
    });
  }

  /**
   * Whether `target`, a PID or a negated group id, stops answering
   * (`signalTargetExists`) within `timeoutMs`; a timeout of 0 asks once. The
   * wait is measured on the monotonic clock, so setting the wall clock back
   * cannot stretch it.
   */
  private static async waitForProcessExit(
    target: number,
    timeoutMs = PROCESS_KILL_GRACE_MS
  ): Promise<boolean> {
    const deadline = performance.now() + timeoutMs;
    for (
      let intervalMs = PROCESS_KILL_POLL_FIRST_INTERVAL_MS;
      ;
      intervalMs = Math.min(intervalMs * 2, PROCESS_KILL_POLL_MAX_INTERVAL_MS)
    ) {
      if (!LocalTerminalService.signalTargetExists(target)) return true;
      if (performance.now() >= deadline) return false;
      await sleep(intervalMs);
    }
  }

  /** Everything a command's spawn needs. The command is not started here. */
  private async prepareSpawn(
    params: TerminalCreateParams,
    io: { outputFd: number }
  ): Promise<PreparedSpawn> {
    let childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      DEBIAN_FRONTEND: 'noninteractive',
      ...NON_INTERACTIVE_ENV,
      ...(process.platform === 'win32' ? WINDOWS_PYTHON_UTF8_ENV : {}),
    };

    childEnv = prepareShellChildProcessEnv(
      childEnv,
      params.agentSessionId,
      params.env ?? []
    );

    // Ensure ~/.factory/bin is on PATH for embedded tools
    // Note: Windows uses 'Path' while Unix uses 'PATH' - find the key case-insensitively
    const factoryBinDir = path.join(
      getFactoryHome(),
      getFactoryDirName(),
      'bin'
    );
    const commandAsWritten = params.commandAsWritten ?? params.command;
    const rgPath = invokesBareRipgrep(commandAsWritten)
      ? (getRipgrepPath() ?? ensureRipgrepBinary())
      : undefined;
    const embeddedDirs = rgPath
      ? [path.dirname(rgPath), factoryBinDir]
      : [factoryBinDir];
    const pathKey = process.platform === 'win32' ? 'Path' : 'PATH';
    const existingPath = Object.entries(childEnv)
      .filter(([key]) => key.toUpperCase() === 'PATH')
      .map(([, value]) => value)
      .filter(Boolean)
      .join(path.delimiter);
    for (const key of Object.keys(childEnv)) {
      if (key.toUpperCase() === 'PATH') delete childEnv[key];
    }
    childEnv[pathKey] = [
      ...embeddedDirs.filter(
        (dir) => !existingPath.split(path.delimiter).includes(dir)
      ),
      existingPath,
    ].join(path.delimiter);

    // Lazily extract agent-browser when requested.
    if (isAgentBrowserCommand(commandAsWritten)) {
      await ensureAgentBrowserInstalled();
      childEnv.AGENT_BROWSER_SKILLS_DIR = getAgentBrowserSkillDataDir();
    }
    await applyAgentBrowserDefaults(commandAsWritten, childEnv);

    await applySelfKillGuard(childEnv);

    if (process.platform === 'win32') {
      // PowerShell profiles may replace Path after process creation, so also
      // prepend the embedded tool directory in the command itself.
      const command = withRipgrepPathOnWindowsCommand(params.command, rgPath);
      return await LocalTerminalService.prepareWindowsSpawn(
        { ...params, command },
        childEnv
      );
    }
    return await LocalTerminalService.prepareUnixSpawn(
      params,
      childEnv,
      io.outputFd
    );
  }

  /** The command's launch, under a host supervisor that stops it if Droid dies. */
  private static async prepareUnixSpawn(
    params: TerminalCreateParams,
    childEnv: NodeJS.ProcessEnv,
    outputFd: number
  ): Promise<PreparedSpawn> {
    const commandShell = LocalTerminalService.resolveUnixBashShell();
    const request: SandboxLaunchRequest = {
      file: commandShell,
      args: [
        '-c',
        params.args?.length
          ? `${params.command} ${formatShellCommand(params.args)}`
          : params.command,
      ],
      cwd: params.cwd ?? getAgentWorkingDirectory(),
      env: childEnv,
      isShellScript: true,
    };
    const launch: SandboxLaunchRequest & Pick<SandboxLaunch, 'release'> =
      params.sandboxed
        ? await getSandboxService().prepareLaunch(request)
        : request;
    return {
      file: commandShell,
      args: [
        '-c',
        withWorkloadCgroup(UNIX_OWNER_LIVENESS_SUPERVISOR),
        'factory-execute-supervisor',
        String(process.pid),
        launch.file,
        ...launch.args,
      ],
      options: {
        cwd: launch.cwd,
        windowsHide: true,
        env: {
          ...toolShellEnv(launch.env),
          TERM: 'dumb',
          PS1: '',
          DEBIAN_FRONTEND: 'noninteractive',
        },
        stdio: ['ignore', outputFd, outputFd],
        shell: false,
        detached: true,
      },
      release: launch.release,
    };
  }

  /**
   * Resolves with `child` once it has started, or rejects with its spawn
   * error. Call it on the value `spawn()` returns, before any `await`: a
   * spawn that fails, for example in a folder that no longer exists, returns a
   * child without a pid and emits 'error' on a later tick, and an 'error' event
   * with no listener crashes Droid.
   */
  private static async waitForSpawn(
    child: ChildProcess,
    requestedCwd: string | null | undefined
  ): Promise<ChildProcess> {
    child.on('error', (error) => {
      // `reason` lets telemetry count spawns into a deleted folder without
      // logging the folder's path.
      const cwdMissing =
        child.pid === undefined &&
        LocalTerminalService.missingSpawnCwd(error, requestedCwd) !== undefined;
      logWarn('[LocalTerminalService] Terminal process error', {
        pid: child.pid,
        errnoCode: getErrorCode(error),
        ...(cwdMissing ? { reason: InvalidCwdReason.NotFound } : {}),
      });
    });
    if (child.pid !== undefined) {
      return child;
    }
    try {
      await once(child, 'spawn');
    } catch (error) {
      const missingCwd = LocalTerminalService.missingSpawnCwd(
        error,
        requestedCwd
      );
      if (missingCwd !== undefined) {
        throw new MetaError(`Working directory does not exist: ${missingCwd}`, {
          cwd: missingCwd,
          code: 'ENOENT',
          cause: error,
        });
      }
      throw error;
    }
    return child;
  }

  /**
   * The working directory when `error` is an ENOENT spawn failure and that
   * directory no longer exists; otherwise `undefined`.
   */
  private static missingSpawnCwd(
    error: unknown,
    requestedCwd: string | null | undefined
  ): string | undefined {
    if (getErrorCode(error) !== 'ENOENT') {
      return undefined;
    }
    const cwd = requestedCwd ?? getAgentWorkingDirectory();
    return fs.existsSync(cwd) ? undefined : cwd;
  }

  static resolveUnixBashShell(): string {
    return (
      UNIX_BASH_PATHS.find((shellPath) => fs.existsSync(shellPath)) ?? 'bash'
    );
  }

  /**
   * The spawn of the command's PowerShell, with its output on pipes that
   * `copyChildOutputToFile` drains into the output file.
   *
   * Node and Bun give a Windows child a hidden console of its own only when
   * none of its stdio slots is an inherited handle. Passing the output file as
   * stdio would attach the command, and everything it starts, to Droid's
   * console, where anything written to the console directly (progress bars,
   * `>CON`, prompts) lands in the TUI. Pipes keep the command on its own
   * console.
   *
   * That console starts on the OEM code page, whereas an attached command
   * inherited Droid's UTF-8 console, so the command first switches it to
   * UTF-8. The switch is silent where it is not allowed (Constrained Language
   * mode), and skipped for a command that must start with `using` or `param`,
   * which then keeps the OEM code page.
   */
  private static async prepareWindowsSpawn(
    params: TerminalCreateParams,
    childEnv: NodeJS.ProcessEnv
  ): Promise<PreparedSpawn> {
    const powershellPath = await resolveWindowsPowerShellExecutable();
    const command = rewriteCommandForWindowsArgv(params.command);
    // Windows PowerShell quotes the failing line and its column in errors, so
    // the command starts its own line there to keep both intact; error line
    // numbers are one higher, and a top-level Write-Error also quotes the
    // switch. PowerShell 7 reports errors on the switch's line the same as
    // without it, and keeps the command's line numbers.
    const separator = powershellPath === 'pwsh.exe' ? '; ' : '\n';
    const mustLead = POWERSHELL_LEADING_ONLY_STATEMENT.test(
      command.replace(POWERSHELL_LEADING_TRIVIA, '')
    );
    const powershellArgs = [
      '-ExecutionPolicy',
      'Bypass',
      '-Command',
      mustLead
        ? command
        : `${WINDOWS_CONSOLE_UTF8_SWITCH}${separator}${command}`,
    ];

    const request: SandboxLaunchRequest = {
      file: powershellPath,
      args: powershellArgs,
      cwd: params.cwd ?? getAgentWorkingDirectory(),
      env: childEnv,
    };
    const launch: SandboxLaunchRequest & Pick<SandboxLaunch, 'release'> =
      params.sandboxed
        ? await getSandboxService().prepareLaunch(request)
        : request;
    return {
      file: launch.file,
      args: [...launch.args],
      options: {
        cwd: launch.cwd,
        windowsHide: true,
        env: launch.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        detached: false,
        shell: false,
      },
      release: launch.release,
    };
  }

  /**
   * Appends a child's stdout and stderr to its output file in the order the
   * chunks arrive. Settles once both pipes have closed.
   *
   * Writes are synchronous: chatty commands arrive as one small chunk per
   * line, and queuing an async write per chunk made copying a large log about
   * 20% slower. Each write is a small append to a local temp file.
   */
  private static copyChildOutputToFile(
    child: ChildProcess,
    file: fs.promises.FileHandle,
    terminalId: string
  ): Promise<void> {
    let writable = true;
    const closed = [child.stdout, child.stderr].map(
      (stream) =>
        new Promise<void>((resolve) => {
          if (!stream) {
            resolve();
            return;
          }
          stream.on('data', (chunk: Buffer) => {
            if (!writable) return;
            try {
              fs.writeSync(file.fd, chunk);
            } catch (error) {
              // Keep draining so the command never blocks on a full pipe,
              // but stop writing rather than leave gaps in the output.
              writable = false;
              logWarn('[LocalTerminalService] Failed to copy command output', {
                terminalId,
                errnoCode: getErrorCode(error),
              });
            }
          });
          stream.once('close', resolve);
          stream.once('error', () => resolve());
        })
    );
    return Promise.all(closed).then(() => {});
  }

  /** Waits for `promise` to settle, but no longer than `ms`. */
  private static async settleWithin(
    promise: Promise<unknown>,
    ms: number
  ): Promise<void> {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      promise.then(
        () => {},
        () => {}
      ),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, ms);
        timer.unref?.();
      }),
    ]);
    clearTimeout(timer);
  }

  private static async removeOutputDir(outputDirPath: string): Promise<void> {
    await fs.promises
      .rm(outputDirPath, { recursive: true, force: true })
      .catch(() => {});
  }

  /**
   * Only for a create that spawned nothing: no child holds the file. A
   * running command (or, on Windows, the copy of its output pipes) writes to
   * the handle for its whole lifetime, and `release` closes it.
   */
  private static async discardOutput({
    outputDirPath,
    outputFileHandle,
  }: Pick<
    TerminalOutputFile,
    'outputDirPath' | 'outputFileHandle'
  >): Promise<void> {
    await outputFileHandle.close().catch(() => {});
    await LocalTerminalService.removeOutputDir(outputDirPath);
  }

  private static async createTerminalOutputFile(
    terminalId: string
  ): Promise<TerminalOutputFile> {
    const outputDirPath = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), 'droid-terminal-')
    );
    const outputFilePath = path.join(outputDirPath, `${terminalId}.log`);
    try {
      const outputFileHandle = await fs.promises.open(
        outputFilePath,
        'a+',
        0o600
      );
      return { outputDirPath, outputFilePath, outputFileHandle };
    } catch (error) {
      await LocalTerminalService.removeOutputDir(outputDirPath);
      throw error;
    }
  }

  private static tailByBytes(text: string, maxBytes: number): string {
    if (maxBytes <= 0) return '';
    const bytes = Buffer.byteLength(text, 'utf-8');
    if (bytes <= maxBytes) return text;
    const buf = Buffer.from(text, 'utf-8');
    return buf.slice(Math.max(0, buf.length - maxBytes)).toString('utf-8');
  }

  // The output is read as the first `size` bytes, or the tail of them, so
  // `bytes` is the capture the text came from even where it has grown since.
  private async readTerminalOutput(
    state: LocalTerminalState,
    tailBytes: number | 'whole'
  ): Promise<{ output: string; truncated: boolean; bytes: number }> {
    const stat = await state.outputFileHandle.stat().catch(() => null);
    const size = stat?.size ?? 0;

    if (
      state.cached &&
      state.cached.tailBytes === tailBytes &&
      state.cached.size === size
    ) {
      state.output = state.cached.output;
      return {
        output: state.cached.output,
        truncated: state.cached.truncated,
        bytes: size,
      };
    }

    const result =
      tailBytes === 'whole'
        ? await this.readWholeOutput(state, size)
        : await this.readTailOutput(state, size, tailBytes);

    state.cached = { ...result, tailBytes, size };
    state.lastKnownSize = size;
    state.output = result.output;
    return { ...result, bytes: size };
  }

  private async readTailOutput(
    state: LocalTerminalState,
    size: number,
    maxBytes: number
  ): Promise<{ output: string; truncated: boolean }> {
    if (size === 0 || maxBytes <= 0) {
      return { output: '', truncated: false };
    }

    const readBytes = Math.min(size, maxBytes + SCRUB_CONTEXT_BYTES);
    const offset = Math.max(0, size - readBytes);
    let text = (
      await readFileRange(state.outputFileHandle, offset, readBytes)
    ).toString('utf-8');
    if (offset > 0) {
      const firstNewline = text.indexOf('\n');
      if (firstNewline >= 0) {
        text = text.slice(firstNewline + 1);
      }
    }

    let scrubbed = text;
    try {
      scrubbed = scrubToolOutputForSession(text);
    } catch {
      // best-effort scrubbing only
    }

    scrubbed = LocalTerminalService.tailByBytes(scrubbed, maxBytes);
    return {
      output: scrubbed.toWellFormed(),
      truncated: size > maxBytes,
    };
  }

  private async readWholeOutput(
    state: LocalTerminalState,
    size: number
  ): Promise<{ output: string; truncated: boolean }> {
    if (size === 0) {
      return { output: '', truncated: false };
    }
    let text = (await readFileRange(state.outputFileHandle, 0, size)).toString(
      'utf-8'
    );
    try {
      text = scrubToolOutputForSession(text);
    } catch {
      // best-effort scrubbing only
    }
    return { output: text.toWellFormed(), truncated: false };
  }
}
