import { ChildProcess, execFile, spawn, spawnSync } from 'child_process';
import { once } from 'events';
import * as fs from 'fs';
import * as os from 'os';
import path from 'path';

import treeKill from 'tree-kill';

import { SCRUB_CONTEXT_BYTES } from '@factory/droid-core/tools/utils/constants';
import { readFileRange } from '@factory/droid-core/tools/utils/large-output';
import { InvalidCwdReason } from '@factory/droid-sdk-core/protocol/shared';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryHome } from '@factory/runtime/cli';
import { isZombieState, withWorkloadCgroup } from '@factory/runtime/shell';
import { isAgentBrowserCommand } from '@factory/utils/agent-browser';
import { getFactoryDirName } from '@factory/utils/environment';
import { assertNever } from '@factory/utils/errors';
import { getErrorCode } from '@factory/utils/errors/errorCode';
import { scrubSecrets } from '@factory/utils/secretScrubber';
import { invokesBareRipgrep, NON_INTERACTIVE_ENV } from '@factory/utils/shell';

import {
  getAgentRuntimeScope,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { prepareShellChildProcessEnv, toolShellEnv } from '@/sandbox/env';
import {
  OwnedFamilyReapOutcome,
  ProcessCleanupTrigger,
  ProcessSource,
} from '@/services/enums';
import { processTracker } from '@/services/ProcessTracker';
import { applySelfKillGuard } from '@/services/TerminalService/selfKillGuard';
import type {
  ITerminalService,
  TerminalCreateParams,
  TerminalOutputOptions,
  TerminalReleaseOptions,
} from '@/services/TerminalService/types';
import type { TrackedProcessRegistration } from '@/services/types';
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

import type {
  TerminalOutputResponse,
  WaitForTerminalExitResponse,
} from '@agentclientprotocol/sdk';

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
const PROCESS_INSPECTION_TIMEOUT_MS = 5_000;
/**
 * Cleanup-metric reads only observe, and one runs before the cleanup signals,
 * so a slow `ps` must not hold cancellation for the full inspection timeout.
 */
const PROCESS_OBSERVATION_TIMEOUT_MS = 1_000;
// `ps` reports start times with one-second resolution, so a descendant started
// in the same second as the wrapper can look marginally older than it.
const PROCESS_START_TIME_SKEW_MS = 2_000;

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

# ps pads the PID it prints; trim it explicitly instead of relying on IFS
# holding a space.
owner_is_alive() {
  ps -o ppid= -p "$$" 2>/dev/null | {
    IFS= read -r parent_pid &&
      [[ "\${parent_pid//[[:space:]]/}" == "$owner_pid" ]]
  } && kill -0 "$owner_pid" 2>/dev/null
}

# The watcher reaps its own sleep when stopped, so a finished command's
# process group holds only what the command itself left running. The trap
# names the sleep by job rather than by a saved PID: a stop that lands after
# the sleep starts but before its PID is saved would otherwise leave it
# running, and a job that has already been waited for names no process.
watch_owner() {
  trap 'kill %% 2>/dev/null || :; wait; exit 0' TERM
  while owner_is_alive; do
    sleep 2 &
    wait "$!"
  done
  kill -KILL -- -$$ 2>/dev/null || true
}

owner_pid=$1
command_shell=$2
command=$3
shift 3
watch_owner &
watcher_pid=$!
quoted_args=
if (( $# > 0 )); then
  printf -v quoted_args ' %q' "$@"
fi
"$command_shell" -c "$command$quoted_args"
status=$?
kill "$watcher_pid" 2>/dev/null || true
wait "$watcher_pid" 2>/dev/null || true
exit "$status"
`.trim();

/**
 * Outcome of a cleanup pass over the processes this terminal owns. Only
 * `terminated` and `no-survivors` mean the family is verifiably gone; the
 * remaining outcomes mean cleanup could not be completed or could not be
 * authorized, and must never be reported as a successful reap.
 */
type OwnedFamilyCleanupOutcome =
  | 'terminated'
  | 'no-survivors'
  | 'survivors-remain'
  | 'ambiguous-ownership'
  | 'inspection-failed'
  | 'ownership-unsupported';

interface ProcessGroupMember {
  pid: number;
  startedAtMs: number;
}

/** Ownership identity carried by every cleanup log line for one terminal. */
type TerminalCleanupContext = WindowsProcessCleanupContext & {
  terminalId: string;
  reason: 'kill' | 'release';
};

/**
 * Reduces a cleanup failure to a bounded category.
 *
 * `err.message` is deliberately dropped: tree-kill and the process-group
 * signal paths surface messages that embed the executed command line and the
 * child's stderr, which can carry user content.
 */
function classifyCleanupError(error: unknown): {
  errnoCode: string | undefined;
  errorName: string;
} {
  return {
    errnoCode: getErrorCode(error),
    errorName: error instanceof Error ? error.name : 'unknown',
  };
}

type WindowsReapCleanupOutcome = Extract<
  OwnedFamilyCleanupOutcome,
  'terminated' | 'survivors-remain' | 'inspection-failed'
>;

const WINDOWS_REAP_SEVERITY: Record<WindowsReapCleanupOutcome, number> = {
  terminated: 0,
  'inspection-failed': 1,
  'survivors-remain': 2,
};

function windowsSweepCleanupOutcome(
  outcome: WindowsFamilySweepOutcome
): WindowsReapCleanupOutcome {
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
): WindowsReapCleanupOutcome {
  switch (outcome) {
    case OwnedFamilyReapOutcome.None:
    case OwnedFamilyReapOutcome.Terminated:
      return 'terminated';
    case OwnedFamilyReapOutcome.Survivors:
      return 'survivors-remain';
    case OwnedFamilyReapOutcome.InspectionFailed:
    case OwnedFamilyReapOutcome.Ambiguous:
      return 'inspection-failed';
    default:
      return assertNever(outcome);
  }
}

/** Maps a POSIX terminal cleanup onto the tracker's owned-family outcomes. */
function posixCleanupMetricOutcome(
  outcome: OwnedFamilyCleanupOutcome
): OwnedFamilyReapOutcome {
  switch (outcome) {
    case 'terminated':
      return OwnedFamilyReapOutcome.Terminated;
    case 'no-survivors':
      return OwnedFamilyReapOutcome.None;
    case 'survivors-remain':
      return OwnedFamilyReapOutcome.Survivors;
    case 'ambiguous-ownership':
      return OwnedFamilyReapOutcome.Ambiguous;
    case 'inspection-failed':
    case 'ownership-unsupported':
      return OwnedFamilyReapOutcome.InspectionFailed;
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
 * Closing Droid's console window delivers SIGHUP, and `when-exit` (loaded via
 * `atomically`) answers it on Windows by terminating Droid synchronously from
 * its own listener, so the async shutdown hooks never run. Commands get their
 * own hidden console, so the window close does not reach them either. This
 * listener goes first and kills them synchronously.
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

interface LocalTerminalState {
  terminalId: string;
  process: ChildProcess;
  /**
   * Wrapper PID retained independently of `process`, because it stays a valid
   * ownership token (the POSIX process-group id, or the Windows family root)
   * after the wrapper itself has exited.
   */
  ownedPid: number | undefined;
  exitPromise: Promise<WaitForTerminalExitResponse>;
  exitResult?: WaitForTerminalExitResponse;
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
  reportedExit?: WaitForTerminalExitResponse;
  cwd: string;
  createdAt: number;
  usesDetachedProcessGroup: boolean;
  /**
   * Windows only: records the wrapper's descendants while they are still
   * linked to it, which is the only ownership evidence left once an
   * intermediate parent exits. POSIX reasons from the process group instead.
   */
  registration?: TrackedProcessRegistration;
  /**
   * POSIX only: releases the attribution-only ownership record. Windows
   * attributes through `registration` instead.
   */
  releaseOwnership?: () => void;
  /**
   * POSIX only: cleanup reasons already reported. Overlapping callers each
   * run their own signalling pass, but each reason is counted once.
   */
  reportedCleanups?: Set<'kill' | 'release'>;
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
   * A detached process group runs one pass per caller instead.
   */
  cleanup?: Promise<void>;
}

export class LocalTerminalService implements ITerminalService {
  private terminals = new Map<string, LocalTerminalState>();

  private toolTerminals = new Map<string, Set<string>>();

  async create(params: TerminalCreateParams): Promise<{ terminalId: string }> {
    const terminalId = generateUUID();

    const { outputDirPath, outputFilePath, outputFileHandle } =
      await LocalTerminalService.createTerminalOutputFile(terminalId);

    const createdAt = Date.now();
    let subprocess: ChildProcess;
    try {
      subprocess = await this.spawnProcess(params, {
        outputFd: outputFileHandle.fd,
      });
    } catch (error) {
      // Only close here on the spawn-failure path: there is no child holding
      // the fd. On success the child (or, on Windows, the copy of its output
      // pipes) writes to outputFileHandle for its whole lifetime, so the
      // handle is intentionally left open and closed later in release(). A
      // `finally` here would close the fd out from under a running process.
      await outputFileHandle.close().catch(() => {});
      await LocalTerminalService.removeOutputDir(outputDirPath);
      throw error;
    }

    let resolveExit: (result: WaitForTerminalExitResponse) => void;
    const exitPromise = new Promise<WaitForTerminalExitResponse>((resolve) => {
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
      // Keyed by terminal rather than tool: tool cancellation already reaches
      // this terminal through killByToolId.
      registration:
        process.platform === 'win32' && subprocess.pid !== undefined
          ? processTracker.registerProcess(
              `terminal:${terminalId}`,
              subprocess.pid,
              {
                command: params.command,
                cwd,
                startTime: createdAt,
                source: ProcessSource.Execute,
                releasedByOwner: true,
                sampleFamilyPromptly: true,
              }
            )
          : undefined,
      releaseOwnership:
        process.platform !== 'win32' && subprocess.pid !== undefined
          ? processTracker.recordOwnership(
              ProcessSource.Execute,
              subprocess.pid,
              { processGroup: true }
            )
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
      // A group that outlives its wrapper is still this terminal's until
      // release reaps it.
      if (
        state.releaseOwnership &&
        state.ownedPid !== undefined &&
        !LocalTerminalService.signalTargetExists(-state.ownedPid)
      ) {
        state.releaseOwnership();
      }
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
  ): Promise<TerminalOutputResponse> {
    const state = this.terminals.get(terminalId);
    if (!state) {
      throw new MetaError(`Unknown terminal: ${terminalId}`, { terminalId });
    }

    const { output, truncated } = await this.readTerminalOutput(
      state,
      options?.tailBytes ?? 'whole'
    );

    return {
      output,
      truncated,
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

  async waitForExit(terminalId: string): Promise<WaitForTerminalExitResponse> {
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
        LocalTerminalService.terminateOwnedFamily(state, 'kill')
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
    const ownership =
      await LocalTerminalService.inspectSurvivorsAfterDetachGrace(state, pid);
    return ownership.status === 'owned' ? ownership.members.length : 0;
  }

  async release(
    terminalId: string,
    options?: TerminalReleaseOptions
  ): Promise<void> {
    const state = this.terminals.get(terminalId);
    if (state) {
      // The registration outlives the cleanup so that an exit which stops
      // waiting on it still hands the process to its courier.
      await LocalTerminalService.awaitCleanup(
        state,
        LocalTerminalService.terminateOwnedFamily(state, 'release').finally(
          () => {
            state.registration?.unregister();
            state.releaseOwnership?.();
          }
        )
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
          toolTerminalIds.delete(terminalId);
          if (toolTerminalIds.size === 0) {
            this.toolTerminals.delete(state.toolId);
          }
        }
      }
      this.terminals.delete(terminalId);
    }
  }

  async releaseAll(): Promise<void> {
    const terminalIds = Array.from(this.terminals.keys());
    await Promise.all(terminalIds.map((id) => this.release(id)));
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
      ? getShutdownCoordinator().withinExitStage(ExitStage.Trigger, cleanup)
      : cleanup;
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
   * caller instead: a release waits out the detach grace, which a kill must
   * not inherit, and the group is each pass's own token, so signalling it
   * twice is harmless.
   */
  private static terminateOwnedFamily(
    state: LocalTerminalState,
    reason: 'kill' | 'release'
  ): Promise<void> {
    if (state.usesDetachedProcessGroup) {
      return LocalTerminalService.reportOwnedFamilyCleanup(state, reason);
    }
    state.cleanup ??= LocalTerminalService.reportOwnedFamilyCleanup(
      state,
      reason
    ).finally(() => {
      state.cleanup = undefined;
    });
    return state.cleanup;
  }

  /**
   * Reports one cleanup pass through the cleanup counters. Windows terminals
   * already report through their tracker registration's owned-family reap;
   * POSIX terminals have no registration to do so.
   */
  private static async reportOwnedFamilyCleanup(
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
      await LocalTerminalService.cleanUpOwnedFamily(state, pid, context);
      return;
    }
    // Cancellation's killByToolId runs beside the abort kill, and both
    // release: one cancelled command must count as one kill and one release.
    state.reportedCleanups ??= new Set();
    if (state.reportedCleanups.has(reason)) {
      await LocalTerminalService.cleanUpOwnedFamily(state, pid, context);
      return;
    }
    state.reportedCleanups.add(reason);

    const report = processTracker.startFamilyCleanupReport({
      processSource: ProcessSource.Execute,
      context:
        reason === 'kill'
          ? ProcessCleanupTrigger.TerminalKill
          : ProcessCleanupTrigger.TerminalRelease,
    });
    // Descendants that moved to another process group (`setsid`, `setpgid`)
    // are outside the group kill and the group check. They are only
    // identifiable while the live wrapper still links them, so this is read
    // before cleanup and only observed afterwards, never signalled. An
    // unreadable read leaves `escaped` undefined, which is not "none".
    const wrapperRunningAtStart = !state.exitResult;
    const escaped = wrapperRunningAtStart
      ? await LocalTerminalService.readEscapedDescendants(pid)
      : new Map<number, string>();
    let outcome = await LocalTerminalService.cleanUpOwnedFamily(
      state,
      pid,
      context
    );
    // A live kill whose wrapper exited mid-kill hands the group to the
    // exited-wrapper reap; finding nothing left there means the kill
    // emptied it, not that there was nothing to clean.
    if (wrapperRunningAtStart && outcome === 'no-survivors') {
      outcome = 'terminated';
    }
    let survivors: ProcessGroupMember[] | undefined;
    if (outcome === 'survivors-remain') {
      // Counted with the exited-wrapper reap's own re-inspection, so a group
      // holding only zombies reads as terminated on both paths.
      // Re-read, not the snapshot: a wrapper that exited during the kill
      // must face the exited-leader identity check.
      const group = LocalTerminalService.reconcileOwnedGroup(
        pid,
        state.createdAt,
        PROCESS_OBSERVATION_TIMEOUT_MS,
        !state.exitResult
      );
      if (Array.isArray(group)) survivors = group;
      else outcome = group;
    }
    let metricOutcome = posixCleanupMetricOutcome(outcome);
    // Running group members still owned after cleanup; zero when the group
    // was gone or emptied.
    const targeted =
      survivors?.length ??
      (outcome === 'terminated' || outcome === 'no-survivors' ? 0 : undefined);
    const escapedSurvivors =
      escaped === undefined
        ? undefined
        : escaped.size > 0
          ? await LocalTerminalService.countLiveIdentities(escaped)
          : 0;
    if (escapedSurvivors === undefined) {
      if (metricOutcome === OwnedFamilyReapOutcome.Terminated) {
        metricOutcome = OwnedFamilyReapOutcome.InspectionFailed;
      }
    } else if (escapedSurvivors > 0) {
      logWarn(
        '[LocalTerminalService] Descendants outside the process group survived cleanup',
        { pid, count: escapedSurvivors, phase: 'live-wrapper', ...context }
      );
      metricOutcome = OwnedFamilyReapOutcome.Survivors;
    }
    report.finish(metricOutcome, { targeted, escaped: escapedSurvivors });
  }

  /**
   * Descendants of a live wrapper that left its process group, keyed by PID
   * with their start time as identity. Undefined when the table cannot be
   * read.
   */
  private static async readEscapedDescendants(
    pid: number
  ): Promise<Map<number, string> | undefined> {
    const rows = await LocalTerminalService.readProcessFamilyTable();
    if (!rows) return undefined;
    const children = new Map<number, typeof rows>();
    for (const row of rows) {
      const siblings = children.get(row.ppid);
      if (siblings) siblings.push(row);
      else children.set(row.ppid, [row]);
    }
    const escaped = new Map<number, string>();
    const pending = [pid];
    const visited = new Set<number>(pending);
    for (
      let parent = pending.pop();
      parent !== undefined;
      parent = pending.pop()
    ) {
      for (const child of children.get(parent) ?? []) {
        if (visited.has(child.pid)) continue;
        visited.add(child.pid);
        pending.push(child.pid);
        if (child.pgid !== pid && child.live) {
          escaped.set(child.pid, child.started);
        }
      }
    }
    return escaped;
  }

  /** How many of `identities` are still running; undefined if unreadable. */
  private static async countLiveIdentities(
    identities: ReadonlyMap<number, string>
  ): Promise<number | undefined> {
    const rows = await LocalTerminalService.readProcessFamilyTable();
    if (!rows) return undefined;
    return rows.filter(
      (row) => row.live && identities.get(row.pid) === row.started
    ).length;
  }

  /**
   * Async because these reads only observe: a synchronous `ps` would stall
   * every session the daemon serves while it runs.
   */
  private static async readProcessFamilyTable(): Promise<
    | {
        pid: number;
        ppid: number;
        pgid: number;
        /** Not a zombie, by the same rule as group inspection. */
        live: boolean;
        started: string;
      }[]
    | undefined
  > {
    const stdout = await new Promise<string | undefined>((resolve) => {
      // `lstart` is compared as text, never parsed, but the C locale keeps
      // the two reads byte-identical for the same process.
      execFile(
        'ps',
        ['-A', '-o', 'pid=,ppid=,pgid=,stat=,lstart='],
        {
          encoding: 'utf-8',
          env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
          timeout: PROCESS_OBSERVATION_TIMEOUT_MS,
        },
        (error, output) => resolve(error ? undefined : output)
      );
    });
    if (typeof stdout !== 'string') return undefined;
    const rows = [];
    for (const line of stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\d+)\s+(\S+)\s+(\S.*\S)\s*$/.exec(
        line
      );
      if (!match) {
        if (line.trim().length > 0) return undefined;
        continue;
      }
      rows.push({
        pid: Number(match[1]),
        ppid: Number(match[2]),
        pgid: Number(match[3]),
        live: !isZombieState(match[4]!),
        started: match[5]!,
      });
    }
    return rows;
  }

  /**
   * A cached `exitResult` only proves the wrapper is gone. Descendants it
   * spawned survive it, so the wrapper-exited path still has to sweep the
   * owned family - but it must do so from retained ownership information
   * rather than by signalling the wrapper PID, which the OS may have reused.
   * A wrapper that exits while its group refuses the live kill joins that
   * path for the same reason.
   */
  private static async cleanUpOwnedFamily(
    state: LocalTerminalState,
    pid: number,
    context: TerminalCleanupContext
  ): Promise<OwnedFamilyCleanupOutcome> {
    // A Windows wrapper whose exit landed during the kill's sweep still owes
    // the exited-wrapper sweep below.
    if (
      !state.exitResult &&
      !(await LocalTerminalService.killProcessTree(pid, state, context))
    ) {
      // Only the POSIX caller reads this; there the group is the family.
      return process.platform !== 'win32' &&
        LocalTerminalService.signalTargetExists(-pid)
        ? 'survivors-remain'
        : 'terminated';
    }
    const startedAt = Date.now();
    const outcome = await LocalTerminalService.reapOwnedSurvivors(
      state,
      pid,
      context
    );
    if (outcome !== 'terminated' && outcome !== 'no-survivors') {
      logWarn(
        '[LocalTerminalService] Could not verify cleanup of owned descendants',
        {
          pid,
          outcome,
          phase: 'exited-wrapper',
          durationMs: Date.now() - startedAt,
          ...context,
        }
      );
    }
    return outcome;
  }

  /**
   * Cleans up descendants left behind by an exited wrapper.
   *
   * On POSIX the wrapper PID doubles as the process-group id of every
   * descendant that did not call `setpgid`, so the group is the ownership
   * token. On Windows there is no group, so this delegates to the identity-
   * matched family sweep plus the descendants recorded while the wrapper ran;
   * `taskkill /T` against the dead wrapper PID is deliberately not retried,
   * since that PID no longer identifies anything. Both verify that their
   * targets are gone, so success means no targeted survivor remains. A
   * descendant whose parent exited before it was ever recorded is not
   * reachable and is not reaped.
   */
  private static async reapOwnedSurvivors(
    state: LocalTerminalState,
    pid: number,
    context: TerminalCleanupContext
  ): Promise<OwnedFamilyCleanupOutcome> {
    if (process.platform === 'win32') {
      return LocalTerminalService.reapWindowsFamily(pid, state.registration, {
        startedAtMs: state.createdAt,
        rootExited: true,
        rootExitedAtMs: state.exitedAtMs,
        ...context,
      });
    }

    // Without a detached group there is no ownership token to reason from
    // once the wrapper is gone, so cleanup is inconclusive rather than clean.
    if (!state.usesDetachedProcessGroup) {
      return 'ownership-unsupported';
    }
    if (!LocalTerminalService.signalTargetExists(-pid)) {
      return 'no-survivors';
    }

    const ownership =
      context.reason === 'release'
        ? await LocalTerminalService.inspectSurvivorsAfterDetachGrace(
            state,
            pid
          )
        : LocalTerminalService.inspectOwnedProcessGroup(pid, state.createdAt);
    if (ownership.status !== 'owned') {
      return ownership.status === 'ambiguous'
        ? 'ambiguous-ownership'
        : 'inspection-failed';
    }
    if (ownership.members.length === 0) {
      return 'no-survivors';
    }

    // `kill(-pgid, 0)` keeps succeeding while the group holds only zombies,
    // so a group the signal did not empty is re-inspected before the next
    // step; only owned processes that are still running justify escalating.
    const reconcile = () =>
      LocalTerminalService.reconcileOwnedGroup(pid, state.createdAt);

    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      try {
        process.kill(-pid, signal);
      } catch (error) {
        const errnoCode = getErrorCode(error);
        if (errnoCode === 'ESRCH' || errnoCode === 'ENOENT') {
          return 'terminated';
        }
        const survivors = reconcile();
        if (!Array.isArray(survivors)) {
          return survivors;
        }
        logWarn(
          '[LocalTerminalService] Failed to signal owned process group after wrapper exit',
          {
            pid,
            signal,
            phase: 'exited-wrapper',
            count: survivors.length,
            ...context,
            ...classifyCleanupError(error),
          }
        );
        return 'survivors-remain';
      }
      if (await LocalTerminalService.waitForProcessExit(-pid)) {
        return 'terminated';
      }
      const survivors = reconcile();
      if (!Array.isArray(survivors)) {
        return survivors;
      }
    }
    return 'survivors-remain';
  }

  /**
   * Re-inspects a group that a signal did not empty: its running owned
   * members, `terminated` when only zombies are left, or why ownership could
   * not be established.
   */
  private static reconcileOwnedGroup(
    pgid: number,
    createdAtMs: number,
    timeoutMs = PROCESS_INSPECTION_TIMEOUT_MS,
    leaderRunning = false
  ): OwnedFamilyCleanupOutcome | ProcessGroupMember[] {
    const fresh = LocalTerminalService.inspectOwnedProcessGroup(
      pgid,
      createdAtMs,
      timeoutMs,
      leaderRunning
    );
    if (fresh.status !== 'owned') {
      return fresh.status === 'ambiguous'
        ? 'ambiguous-ownership'
        : 'inspection-failed';
    }
    return fresh.members.length === 0 ? 'terminated' : fresh.members;
  }

  /** Give exiting commands' children time to detach, then verify ownership again. */
  private static async inspectSurvivorsAfterDetachGrace(
    state: LocalTerminalState,
    pid: number
  ): Promise<ReturnType<typeof LocalTerminalService.inspectOwnedProcessGroup>> {
    const ownership = LocalTerminalService.inspectOwnedProcessGroup(
      pid,
      state.createdAt
    );
    if (ownership.status !== 'owned' || ownership.members.length === 0)
      return ownership;
    const remaining =
      (state.exitedAtMs ?? Date.now()) + PROCESS_DETACH_GRACE_MS - Date.now();
    if (remaining > 0)
      await new Promise<void>((resolve) => {
        setTimeout(resolve, remaining);
      });
    return LocalTerminalService.inspectOwnedProcessGroup(pid, state.createdAt);
  }

  /**
   * Liveness probe for a PID or (negated) process-group id. ESRCH and ENOENT
   * mean the target is gone; success or any other error, EPERM included,
   * means it is present or its state is unknown. Cheap enough to keep the
   * common already-clean release off the `ps` path.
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
   * Establishes whether the process group `pgid` still holds running
   * processes this terminal owns.
   *
   * After the wrapper exits, a live process whose PID equals the group id is a
   * new group leader on a recycled PID, not our descendant, and a member that
   * predates the terminal cannot have descended from it. Either case is
   * ambiguous identity and must not authorize a group kill. A `ps` invocation
   * that cannot be run or parsed is reported as a failed inspection rather
   * than as an empty group, which would otherwise read as a clean terminal.
   *
   * A zombie keeps its group id until its parent reaps it, which may never
   * happen when that parent left the group or is an init that does not wait
   * on adopted orphans. It has already exited and no signal can change that,
   * so it is not a member; it still counts for the identity checks above.
   *
   * `leaderRunning` is for a wrapper whose exit Node has not yet observed:
   * its PID cannot have been reused, so the leader is the wrapper itself and
   * counts as a member while it is still running.
   */
  static inspectOwnedProcessGroup(
    pgid: number,
    createdAtMs: number,
    timeoutMs = PROCESS_INSPECTION_TIMEOUT_MS,
    leaderRunning = false
  ):
    | { status: 'owned'; members: ProcessGroupMember[] }
    | { status: 'ambiguous' }
    | { status: 'inspection-failed' } {
    // `lstart` is localized, and Date.parse only understands English month
    // names, so any other locale would fail every inspection.
    const result = spawnSync('ps', ['-A', '-o', 'pid=,pgid=,stat=,lstart='], {
      encoding: 'utf-8',
      env: { ...process.env, LC_ALL: 'C', LANG: 'C' },
      timeout: timeoutMs,
    });
    if (
      !result ||
      result.error ||
      result.status !== 0 ||
      typeof result.stdout !== 'string'
    ) {
      return { status: 'inspection-failed' };
    }

    const members: ProcessGroupMember[] = [];
    for (const line of result.stdout.split('\n')) {
      const match = /^\s*(\d+)\s+(\d+)\s+(\S+)\s+(\S.*\S)\s*$/.exec(line);
      if (!match) {
        if (line.trim().length > 0) return { status: 'inspection-failed' };
        continue;
      }
      if (Number(match[2]) !== pgid) continue;

      const startedAtMs = Date.parse(match[4]);
      if (!Number.isFinite(startedAtMs)) return { status: 'inspection-failed' };
      const pid = Number(match[1]);
      const ownLeader = leaderRunning && pid === pgid;
      if (
        !ownLeader &&
        (pid === pgid || startedAtMs < createdAtMs - PROCESS_START_TIME_SKEW_MS)
      ) {
        return { status: 'ambiguous' };
      }
      if (isZombieState(match[3])) continue;
      members.push({ pid, startedAtMs });
    }
    return { status: 'owned', members };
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
   * Kills a live wrapper and what it owns. Resolves `true` when the family
   * still owes the exited-wrapper cleanup. On POSIX that is a failed group
   * kill followed by the wrapper's observed exit, whenever it lands: the group
   * is then the only ownership token, so no positive-PID signal follows the
   * exit (the PID may already belong to another process) and the caller reaps
   * the group from retained ownership. On Windows it is the wrapper's 'exit'
   * landing only after the sweep had run without its timestamp: only the
   * exited-wrapper sweep can then adopt the dead wrapper's children.
   */
  private static async killProcessTree(
    pid: number,
    state: LocalTerminalState,
    context: TerminalCleanupContext
  ): Promise<boolean> {
    const groupOwned =
      state.usesDetachedProcessGroup && process.platform !== 'win32';
    if (
      groupOwned &&
      (await LocalTerminalService.killUnixProcessGroup(pid, context))
    ) {
      return false;
    }

    let wrapperExited = false;
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      if (groupOwned && state.exitResult) {
        return true;
      }
      await LocalTerminalService.killWithTreeKill(pid, signal, context);
      wrapperExited = await LocalTerminalService.waitForProcessExit(pid);
      if (wrapperExited) break;
    }

    // The waits above only observe the wrapper, and on Windows `taskkill /T`
    // walks parent links that are still live. A grandchild orphaned as the
    // wrapper died is therefore invisible to both: cleanup reports success
    // while the process keeps running. The sweep adopts the exited wrapper's
    // remaining children, and descendants recorded while they were still
    // linked are reaped through the registration.
    //
    // Deliberately not gated on the wrapper surviving - the leak happens on
    // the path where the wrapper exits cleanly. Unix needs none of this: a
    // successful group kill above already swept every descendant and
    // returned, and survivors of a failed one are handed back to the caller's
    // ownership reap once the wrapper's exit is observed (the return below).
    if (process.platform === 'win32') {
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
      await LocalTerminalService.reapWindowsFamily(pid, state.registration, {
        startedAtMs: state.createdAt,
        // Once the wrapper is gone its PID may be reused, so the sweep must
        // not treat whatever holds it now as the root of this family.
        rootExited,
        rootExitedAtMs,
        ...context,
      });
      // The 'exit' can land after the bounded wait gave up, while the sweep
      // ran without its timestamp.
      return rootExitedAtMs === undefined && state.exitedAtMs !== undefined;
    }
    return groupOwned && state.exitResult !== undefined;
  }

  private static async killUnixProcessGroup(
    pid: number,
    context: TerminalCleanupContext
  ): Promise<boolean> {
    const pgid = -pid;
    for (const signal of ['SIGTERM', 'SIGKILL'] as const) {
      try {
        process.kill(pgid, signal);
      } catch (error) {
        const errnoCode = getErrorCode(error);
        if (errnoCode === 'ESRCH' || errnoCode === 'ENOENT') return true;
        logWarn(
          '[LocalTerminalService] Failed to signal owned process group of a live wrapper',
          {
            pid,
            signal,
            phase: 'live-wrapper',
            ...context,
            ...classifyCleanupError(error),
          }
        );
        return false;
      }
      if (await LocalTerminalService.waitForProcessExit(pgid)) return true;
    }
    return false;
  }

  private static async killWithTreeKill(
    pid: number,
    signal: NodeJS.Signals,
    context: TerminalCleanupContext
  ): Promise<void> {
    return new Promise<void>((resolve) => {
      treeKill(pid, signal, (error) => {
        // On Windows tree-kill reports taskkill /T /F's numeric exit status,
        // which never matches the errno guard and cannot tell an already-
        // exited member from a real failure; the family sweep that follows
        // verifies and reports survivors.
        if (error && process.platform !== 'win32') {
          const errnoCode = getErrorCode(error);
          if (errnoCode !== 'ESRCH' && errnoCode !== 'ENOENT') {
            logWarn('[LocalTerminalService] Failed to kill process tree', {
              pid,
              signal,
              phase: 'tree-kill',
              ...context,
              ...classifyCleanupError(error),
            });
          }
        }
        resolve();
      });
    });
  }

  private static async waitForProcessExit(
    target: number,
    timeoutMs = PROCESS_KILL_GRACE_MS
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (
      let intervalMs = PROCESS_KILL_POLL_FIRST_INTERVAL_MS;
      Date.now() < deadline;
      intervalMs = Math.min(intervalMs * 2, PROCESS_KILL_POLL_MAX_INTERVAL_MS)
    ) {
      if (!LocalTerminalService.signalTargetExists(target)) return true;
      await new Promise<void>((r) => {
        setTimeout(r, intervalMs);
      });
    }
    return !LocalTerminalService.signalTargetExists(target);
  }

  private async spawnProcess(
    params: TerminalCreateParams,
    io: { outputFd: number }
  ): Promise<ChildProcess> {
    let childEnv: NodeJS.ProcessEnv = {
      ...process.env,
      PYTHONUNBUFFERED: '1',
      DEBIAN_FRONTEND: 'noninteractive',
      ...NON_INTERACTIVE_ENV,
      ...(process.platform === 'win32' ? WINDOWS_PYTHON_UTF8_ENV : {}),
    };

    // Add custom env vars if provided
    if (params.env) {
      for (const { name, value } of params.env) {
        childEnv[name] = value;
      }
    }
    childEnv = prepareShellChildProcessEnv(childEnv, params.agentSessionId);

    // Ensure ~/.factory/bin is on PATH for embedded tools
    // Note: Windows uses 'Path' while Unix uses 'PATH' - find the key case-insensitively
    const factoryBinDir = path.join(
      getFactoryHome(),
      getFactoryDirName(),
      'bin'
    );
    const rgPath = invokesBareRipgrep(params.command)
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
    if (isAgentBrowserCommand(params.command)) {
      await ensureAgentBrowserInstalled();
      childEnv.AGENT_BROWSER_SKILLS_DIR = getAgentBrowserSkillDataDir();
    }
    await applyAgentBrowserDefaults(params.command, childEnv);

    await applySelfKillGuard(childEnv);

    if (process.platform === 'win32') {
      // PowerShell profiles may replace Path after process creation, so also
      // prepend the embedded tool directory in the command itself.
      const command = withRipgrepPathOnWindowsCommand(params.command, rgPath);
      return await this.createWindowsProcess({ ...params, command }, childEnv);
    }
    return await this.createUnixProcess(params, childEnv, io.outputFd);
  }

  private createUnixProcess(
    params: TerminalCreateParams,
    childEnv: NodeJS.ProcessEnv,
    outputFd: number
  ): Promise<ChildProcess> {
    const commandShell = LocalTerminalService.resolveUnixBashShell();
    const child = spawn(
      commandShell,
      [
        '-c',
        withWorkloadCgroup(UNIX_OWNER_LIVENESS_SUPERVISOR),
        'factory-execute-supervisor',
        String(process.pid),
        commandShell,
        params.command,
        ...(params.args ?? []),
      ],
      {
        cwd: params.cwd ?? undefined,
        windowsHide: true,
        env: {
          ...toolShellEnv(childEnv),
          TERM: 'dumb',
          PS1: '',
          DEBIAN_FRONTEND: 'noninteractive',
        },
        stdio: ['ignore', outputFd, outputFd],
        shell: false,
        detached: true,
      }
    );
    return LocalTerminalService.waitForSpawn(child, params.cwd);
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
   * Starts the command's PowerShell with its output on pipes that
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
  private async createWindowsProcess(
    params: TerminalCreateParams,
    childEnv: NodeJS.ProcessEnv
  ): Promise<ChildProcess> {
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

    const child = spawn(powershellPath, powershellArgs, {
      cwd: params.cwd ?? undefined,
      windowsHide: true,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: false,
      shell: false,
    });
    return LocalTerminalService.waitForSpawn(child, params.cwd);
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

  private static async createTerminalOutputFile(terminalId: string): Promise<{
    outputDirPath: string;
    outputFilePath: string;
    outputFileHandle: fs.promises.FileHandle;
  }> {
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

  private async readTerminalOutput(
    state: LocalTerminalState,
    tailBytes: number | 'whole'
  ): Promise<{ output: string; truncated: boolean }> {
    const stat = await state.outputFileHandle.stat().catch(() => null);
    const size = stat?.size ?? 0;

    if (
      state.cached &&
      state.cached.tailBytes === tailBytes &&
      state.cached.size === size
    ) {
      state.output = state.cached.output;
      return { output: state.cached.output, truncated: state.cached.truncated };
    }

    const result =
      tailBytes === 'whole'
        ? await this.readWholeOutput(state, size)
        : await this.readTailOutput(state, size, tailBytes);

    state.cached = { ...result, tailBytes, size };
    state.lastKnownSize = size;
    state.output = result.output;
    return result;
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
      scrubbed = scrubSecrets(text);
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
      text = scrubSecrets(text);
    } catch {
      // best-effort scrubbing only
    }
    return { output: text.toWellFormed(), truncated: false };
  }
}
