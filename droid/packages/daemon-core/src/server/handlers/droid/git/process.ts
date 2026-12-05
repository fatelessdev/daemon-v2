import { logInfo, logWarn } from '@factory/logging';
import { getProcessEnvironment } from '@factory/runtime/environment';
import { wrapWorkloadCommand } from '@factory/runtime/shell';
import { isErrnoException } from '@factory/utils/errors';
import { withTimeout } from '@factory/utils/function';
import { GIT_GLOBAL_VALUE_OPTIONS } from '@factory/utils/git';
import { NON_INTERACTIVE_ENV } from '@factory/utils/shell';

import { validateGitRef } from '../../command-sanitization';

import type { ProcessResult } from '../../types';
import type { GitCommandOptions } from './types';

/**
 * How long a command killed at its deadline gets to exit on SIGTERM before it
 * is sent SIGKILL, and how long its output is waited on after that.
 */
const PROCESS_KILL_GRACE_MS = 2_000;

/**
 * When a git command without a deadline is logged as stalled: once it has run
 * for `logAfterMs`, under the client's 30s request timeout so a read that never
 * returns still leaves a trace, or once its output is still open
 * `outputAfterExitMs` after git exited. git's output closes as it exits, so
 * output that stays open is held by something git started and left running,
 * such as an fsmonitor daemon that inherited the pipes.
 */
const GIT_COMMAND_STALL_MS = {
  logAfterMs: 10_000,
  outputAfterExitMs: 2_000,
} as const;

/** A git command watched by `watchGitCommand`. */
interface GitCommandWatch {
  /** Its output has been read to the end or abandoned. */
  outputClosed: () => void;
  /** It is done; a command logged as stalled is logged again with its duration. */
  stop: () => void;
}

/** Whether `pending` settles, either way, within `ms`. */
function settlesWithin(
  pending: Promise<unknown>,
  ms: number
): Promise<boolean> {
  return withTimeout(
    pending.then(
      () => true,
      () => true
    ),
    ms
  ).catch(() => false);
}

/**
 * The subcommand `args` runs, past git's global options, or `other`. Telemetry
 * names a command by this alone: its other arguments carry refs, paths and
 * config values.
 */
function gitSubcommand(args: readonly string[]): string {
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!;
    if (GIT_GLOBAL_VALUE_OPTIONS.has(arg)) {
      index++;
    } else if (arg === '--version') {
      return 'version';
    } else if (!arg.startsWith('-')) {
      return /^[a-z][a-z-]*$/.test(arg) ? arg : 'other';
    }
  }
  return 'other';
}

/**
 * The daemon's environment for git, without `GIT_CONFIG`. That points
 * `git config` alone at another file, so the settings the daemon reads would
 * not be the ones the git commands it runs apply.
 */
function gitProcessEnvironment(): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(getProcessEnvironment()).filter(
      ([name]) =>
        // Windows env names are case-insensitive.
        (process.platform === 'win32' ? name.toUpperCase() : name) !==
        'GIT_CONFIG'
    )
  );
}

/**
 * Logs a git command once if it is still going after
 * `GIT_COMMAND_STALL_MS.logAfterMs`, or if its output is still open
 * `GIT_COMMAND_STALL_MS.outputAfterExitMs` after git exited. Neither runner
 * gives up on a command without a deadline, so for one that never returns
 * this log is the only trace. `readBytes` reports how much output has been
 * read so far.
 */
function watchGitCommand(
  proc: {
    exited: Promise<unknown>;
    exitCode: number | null;
    signalCode: string | null;
  },
  args: readonly string[],
  readBytes?: () => number
): GitCommandWatch {
  const operation = gitSubcommand(args);
  const startedAt = Date.now();
  let exited = false;
  let outputOpen = true;
  let reported = false;
  let stopped = false;
  let exitTimer: ReturnType<typeof setTimeout> | undefined;
  const report = () => {
    if (reported || stopped) return;
    reported = true;
    logWarn('[Daemon] Git command stalled', {
      operation,
      durationMs: Date.now() - startedAt,
      exitCode: proc.exitCode,
      // Set when git was killed, as the runner does at its output cap; on
      // Windows that can leave a process git started holding the output open.
      signal: proc.signalCode,
      size: readBytes?.(),
      state: exited ? 'output_open_after_exit' : 'running',
    });
  };
  const stallTimer = setTimeout(report, GIT_COMMAND_STALL_MS.logAfterMs);
  proc.exited.then(
    () => {
      exited = true;
      // From here only output still open past the grace period is a stall.
      clearTimeout(stallTimer);
      if (outputOpen && !stopped) {
        exitTimer = setTimeout(report, GIT_COMMAND_STALL_MS.outputAfterExitMs);
      }
    },
    // The runner awaits the exit itself and handles its failure.
    () => {}
  );
  return {
    outputClosed: () => {
      outputOpen = false;
      clearTimeout(exitTimer);
    },
    stop: () => {
      if (stopped) return;
      stopped = true;
      clearTimeout(stallTimer);
      clearTimeout(exitTimer);
      if (reported) {
        logInfo('[Daemon] Stalled git command finished', {
          operation,
          durationMs: Date.now() - startedAt,
          exitCode: proc.exitCode,
          signal: proc.signalCode,
        });
      }
    },
  };
}

/**
 * Reads `stream` until it ends, its output exceeds the limit, or `signal`
 * aborts. Past the limit the stream is cancelled rather than left unread.
 */
async function readStreamWithLimit(
  stream: ReadableStream<Uint8Array>,
  maxOutputSize?: number,
  onLimitExceeded?: () => void,
  signal?: AbortSignal
): Promise<string> {
  const chunks: Buffer[] = [];
  let totalSize = 0;
  const reader = stream.getReader();
  const cancel = () => {
    reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', cancel, { once: true });

  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;

      if (
        maxOutputSize !== undefined &&
        totalSize + value.length > maxOutputSize
      ) {
        const remaining = Math.max(0, maxOutputSize - totalSize);
        if (remaining > 0) {
          chunks.push(Buffer.from(value.slice(0, remaining)));
        }
        onLimitExceeded?.();
        // A full pipe nobody reads blocks whatever still writes to it. On
        // Windows the kill ends only Git for Windows' launcher, and the git
        // it started holds stderr open until a write to this pipe fails.
        cancel();
        break;
      }

      chunks.push(Buffer.from(value));
      totalSize += value.length;
    }
  } finally {
    signal?.removeEventListener('abort', cancel);
    reader.releaseLock();
  }

  return Buffer.concat(chunks).toString('utf-8');
}

/**
 * Ends a process that ran past its deadline along with its process group:
 * SIGTERM first, then SIGKILL if its output is still open after a grace
 * period. Returns once the output closes or one more grace period passes,
 * so a descendant that left the group cannot hold the caller past it.
 */
async function terminateTimedOutProcess(
  proc: { pid: number; kill: (signal?: NodeJS.Signals) => void },
  completion: Promise<unknown>
): Promise<void> {
  const signal = (name: NodeJS.Signals) => {
    try {
      if (process.platform === 'win32') {
        proc.kill(name);
      } else {
        process.kill(-proc.pid, name);
      }
    } catch (error) {
      // ESRCH: the group exited between the deadline and the signal.
      if (!isErrnoException(error) || error.code !== 'ESRCH') {
        logWarn('[Daemon] Could not signal a timed-out process', {
          cause: error,
          signal: name,
        });
      }
    }
  };

  signal('SIGTERM');
  if (await settlesWithin(completion, PROCESS_KILL_GRACE_MS)) {
    return;
  }
  signal('SIGKILL');
  await settlesWithin(completion, PROCESS_KILL_GRACE_MS);
}

/**
 * Runs git, and other processes, for the daemon's handlers. The runners call
 * each other through the class, so replacing one, as tests do, also changes
 * what the others run.
 */
export class GitProcess {
  /**
   * Runs a git command in the given directory and returns the output.
   * Returns null if the command fails.
   */
  static async runGitCommand(
    args: string[],
    cwd: string,
    maxOutputSize?: number,
    {
      preserveWhitespace = false,
    }: Pick<GitCommandOptions, 'preserveWhitespace'> = {}
  ): Promise<string | null> {
    let watch: GitCommandWatch | undefined;
    try {
      const workload = wrapWorkloadCommand('git', args);
      const proc = Bun.spawn([workload.command, ...workload.args], {
        cwd,
        env: { ...gitProcessEnvironment(), LC_ALL: 'C' },
        stdout: 'pipe',
        stderr: 'pipe',
      });

      const chunks: Buffer[] = [];
      let totalSize = 0;
      watch = watchGitCommand(proc, args, () => totalSize);
      const reader = proc.stdout.getReader();

      // Read stdout with size limit

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;

        if (maxOutputSize && totalSize + value.length > maxOutputSize) {
          const remaining = maxOutputSize - totalSize;
          if (remaining > 0) {
            chunks.push(Buffer.from(value.slice(0, remaining)));
          }
          totalSize = maxOutputSize;
          proc.kill();
          break;
        }

        chunks.push(Buffer.from(value));
        totalSize += value.length;
      }
      watch.outputClosed();

      await proc.exited;

      if (proc.exitCode !== 0 && totalSize < (maxOutputSize ?? Infinity)) {
        return null;
      }

      const output = Buffer.concat(chunks).toString('utf-8');
      return preserveWhitespace ? output : output.trim();
    } catch (err) {
      logWarn('[Daemon] Failed to run process for output', { cause: err });
      return null;
    } finally {
      watch?.stop();
    }
  }

  /**
   * Environment for git commands that must not prompt. GIT_SSH_COMMAND
   * outranks core.sshCommand, so setting it wholesale would cut off any
   * repository whose remote needs an identity file, port or proxy to be
   * reachable. The batch options are appended to whatever transport is
   * configured instead; ssh keeps the first value it sees for an option, so
   * they only fill in what the user left unsaid.
   */
  static async buildNonInteractiveGitEnv(
    cwd: string
  ): Promise<Record<string, string>> {
    const configuredSsh =
      getProcessEnvironment().GIT_SSH_COMMAND ??
      (await GitProcess.runGitCommand(
        ['config', '--get', 'core.sshCommand'],
        cwd
      )) ??
      'ssh';
    return {
      ...NON_INTERACTIVE_ENV,
      GIT_SSH_COMMAND: `${configuredSsh} -o BatchMode=yes -o StrictHostKeyChecking=accept-new`,
    };
  }

  /**
   * Runs a process and returns stdout, stderr, and exitCode. Unlike
   * runGitCommand, this preserves stderr for error reporting.
   */
  static async runProcessWithStderr(
    command: string[],
    cwd: string,
    {
      env,
      maxStdoutSize,
      nonInteractive,
      preserveWhitespace = false,
      timeoutMs,
    }: GitCommandOptions & { maxStdoutSize?: number } = {}
  ): Promise<ProcessResult> {
    let watch: GitCommandWatch | undefined;
    try {
      const workload = wrapWorkloadCommand(command[0]!, command.slice(1));
      const proc = Bun.spawn([workload.command, ...workload.args], {
        cwd,
        env: {
          ...(command[0] === 'git'
            ? gitProcessEnvironment()
            : getProcessEnvironment()),
          ...(nonInteractive
            ? await GitProcess.buildNonInteractiveGitEnv(cwd)
            : {}),
          ...env,
          LC_ALL: 'C',
        },
        stdout: 'pipe',
        stderr: 'pipe',
        // A command with a deadline leads its own process group, so the
        // deadline can also end what it started: git hands a transfer to ssh
        // or a credential helper, which keep the output pipes open after git
        // itself is gone.
        ...(timeoutMs !== undefined && process.platform !== 'win32'
          ? { detached: true }
          : {}),
      });

      // A command with a deadline is ended there instead.
      if (command[0] === 'git' && timeoutMs === undefined) {
        watch = watchGitCommand(proc, command.slice(1));
      }

      const abandonOutput = new AbortController();
      const output = Promise.all([
        readStreamWithLimit(
          proc.stdout,
          maxStdoutSize,
          () => proc.kill(),
          abandonOutput.signal
        ),
        readStreamWithLimit(
          proc.stderr,
          undefined,
          undefined,
          abandonOutput.signal
        ),
      ]);
      output.then(
        () => watch?.outputClosed(),
        () => {}
      );
      const completion = Promise.all([output, proc.exited]);

      // A command that talks to a remote can block on a credential helper, an
      // unreachable host or a stalled SSH handshake. Without a deadline that
      // wedges the caller's request (and leaks a process per attempt).
      if (
        timeoutMs !== undefined &&
        !(await settlesWithin(completion, timeoutMs))
      ) {
        await terminateTimedOutProcess(proc, completion);
        abandonOutput.abort();
        return {
          stdout: '',
          stderr: '',
          // git may have exited 0 while something it started held the
          // output open; with the output discarded that is not a success.
          exitCode: proc.exitCode || 1,
          timedOut: true,
        };
      }

      const [[stdout, stderr]] = await completion;

      return {
        stdout: preserveWhitespace ? stdout : stdout.trim(),
        stderr: stderr.trim(),
        exitCode: proc.exitCode ?? 1,
      };
    } catch (err) {
      logWarn('[Daemon] Failed to run process with stderr', { cause: err });
      return {
        stdout: '',
        stderr: err instanceof Error ? err.message : String(err),
        exitCode: 1,
      };
    } finally {
      watch?.stop();
    }
  }

  static runGitCommandWithStderr(
    args: string[],
    cwd: string,
    maxStdoutSize?: number,
    options?: GitCommandOptions
  ): Promise<ProcessResult> {
    return GitProcess.runProcessWithStderr(['git', ...args], cwd, {
      maxStdoutSize,
      ...options,
    });
  }

  /**
   * Commits in `fromRef..toRef`: what `toRef` has and `fromRef` does not. Used
   * both for what a branch could push and for what a pull brought in, the two
   * being the same question asked in opposite directions.
   *
   * Undefined when git could not resolve the range, or when either end cannot
   * be handed to git safely. Callers must not read that as "no commits".
   *
   * The range is composed here out of separately validated ends because `..`
   * is exactly what a valid ref may not contain: neither side can smuggle in
   * a range of its own.
   *
   * `confineToCwd` counts only the commits that change something under `cwd`.
   */
  static async countCommits({
    confineToCwd = false,
    cwd,
    fromRef,
    toRef,
  }: {
    confineToCwd?: boolean;
    cwd: string;
    fromRef: string;
    toRef: string;
  }): Promise<number | undefined> {
    let range: string;
    try {
      range = `${validateGitRef(fromRef, 'fromRef')}..${validateGitRef(
        toRef,
        'toRef'
      )}`;
    } catch (error) {
      logWarn('[Daemon] Skipping a commit count for an unusable ref', {
        type: 'git_commit_count',
        cause: error,
      });
      return undefined;
    }

    const output = await GitProcess.runGitCommand(
      ['rev-list', '--count', range, ...(confineToCwd ? ['--', '.'] : [])],
      cwd
    );
    const count = output === null ? Number.NaN : Number.parseInt(output, 10);
    return Number.isSafeInteger(count) && count >= 0 ? count : undefined;
  }

  /**
   * How many commits the branch could push. Counted against the upstream when
   * there is one, and against the base branch otherwise. A missing upstream ref
   * (a deleted remote branch) fails the first count, so the base branch is also
   * the fallback; `undefined` means neither could be counted, which callers must
   * not read as "nothing to push".
   */
  static async countPushableCommits({
    baseBranch,
    confineToCwd,
    cwd,
    upstreamBranch,
  }: {
    baseBranch: string | undefined;
    confineToCwd: boolean;
    cwd: string;
    upstreamBranch: string | null;
  }): Promise<number | undefined> {
    for (const ref of [upstreamBranch, baseBranch]) {
      if (!ref) continue;

      const count = await GitProcess.countCommits({
        confineToCwd,
        cwd,
        fromRef: ref,
        toRef: 'HEAD',
      });
      if (count !== undefined) return count;
    }

    return undefined;
  }
}
