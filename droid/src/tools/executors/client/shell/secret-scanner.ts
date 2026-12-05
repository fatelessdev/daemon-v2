import { spawn } from 'child_process';
import { readFile } from 'fs/promises';
import path from 'path';

import { SAFE_GIT_READ_GLOBAL_OPTIONS } from '@factory/utils/git';
import { ScanLimitExceededError } from '@factory/utils/secretScrubber';
import {
  parseGitleaksAllowlistPathPatterns,
  scanGitCommandForSecretContexts as scanGitCommandForSecretContextsShared,
} from '@factory/utils/secretScrubber/gitDiffScanner';

import { SECRET_SCANNER_MAX_BUFFER } from '@/tools/executors/client/shell/constants';
import { GitFailureClass } from '@/tools/executors/client/shell/enums';
import { ScanUnavailableError } from '@/tools/executors/client/shell/errors';
import type {
  FailedGitExec,
  ScopedGitCommand,
} from '@/tools/executors/client/shell/types';

import type {
  GitExecutor,
  GitScanOperation,
  GitStreamExecutor,
  SecretScanWithContextsResult,
} from '@factory/utils/secretScrubber/types';

const GITLEAKS_CONFIG_FILE = '.gitleaks.toml';
const GIT_READ_TIMEOUT_MS = 15_000;
// Pushes read every unpublished commit's patch, not just a ref or tree.
const GIT_HISTORY_TIMEOUT_MS = 60_000;

function failedGitExec(
  command: string | undefined,
  error: unknown,
  durationMs: number,
  timeoutMs: number
): FailedGitExec {
  const { code, signal } = (error ?? {}) as {
    code?: unknown;
    signal?: unknown;
  };
  return {
    command,
    durationMs,
    timeoutMs,
    ...(typeof code === 'number' || typeof code === 'string' ? { code } : {}),
    ...(typeof signal === 'string' ? { signal } : {}),
  };
}

// Git's own (English) messages; checked in order, first match wins.
const GIT_FAILURE_PATTERNS: ReadonlyArray<[GitFailureClass, RegExp]> = [
  [GitFailureClass.AmbiguousArgument, /both revision and filename/],
  [GitFailureClass.DubiousOwnership, /detected dubious ownership/],
  [GitFailureClass.IndexLock, /\.lock': File exists/],
  [GitFailureClass.UnmergedIndex, /error building trees|: unmerged \(/],
  [GitFailureClass.NotARepository, /not a git repository/],
  [
    GitFailureClass.MissingObject,
    /unable to read [0-9a-f]{40}|invalid object [0-7]{6}|could not fetch [0-9a-f]+ from promisor|missing (?:blob|tree|commit) object/,
  ],
  [
    GitFailureClass.BadRevision,
    /unknown revision|bad revision|bad object|Needed a single revision|not a valid object name|invalid object name/,
  ],
];

function classifyGitFailure(stderr: string): GitFailureClass {
  return (
    GIT_FAILURE_PATTERNS.find(([, pattern]) => pattern.test(stderr))?.[0] ??
    GitFailureClass.Other
  );
}

// Git ends a refusal with its `fatal:` line; the tail is enough to classify.
const STDERR_TAIL_LENGTH = 4096;
const FAILED_EXIT_DRAIN_MS = 1000;

/**
 * Streams a git read to `onChunk`. The deadline covers the whole read,
 * including the time `onChunk` spends on the output. `stop` ends the read
 * with its own reason, which is not a scan failure.
 */
const gitStreamExecutor =
  (env: NodeJS.ProcessEnv, stop: AbortSignal): GitStreamExecutor =>
  async ({ args, cwd, okExitCodes }, onChunk) => {
    const timeoutMs =
      args[0] === 'log' ? GIT_HISTORY_TIMEOUT_MS : GIT_READ_TIMEOUT_MS;
    const deadline = AbortSignal.timeout(timeoutMs);
    const startedAt = performance.now();
    // The deadline cannot fire inside `onChunk`, so the read can end later.
    let deadlineAt = 0;
    // Whether a failed read leaves content unscanned is the caller's call:
    // line remaps and base-material probes tolerate one. The review reports
    // a failure where it declares the scan unavailable; `args` and `cwd`
    // never reach telemetry from this security path.
    const exec = (outcome?: unknown) =>
      failedGitExec(args[0], outcome, performance.now() - startedAt, timeoutMs);
    // The request names the repository from inside the command's sandbox, so
    // its config must not run a program outside it.
    const child = spawn('git', [...SAFE_GIT_READ_GLOBAL_OPTIONS, ...args], {
      cwd,
      env,
      signal: AbortSignal.any([deadline, stop]),
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    // A process that inherited the pipes (a Git helper, or the real Git
    // behind a launcher) can outlive the killed child and hold them open, so
    // neither the read nor `close` may wait for the pipes to end.
    const releasePipes = () => {
      child.stdout.destroy();
      child.stderr.destroy();
    };
    const onDeadline = () => {
      deadlineAt = performance.now();
      releasePipes();
    };
    deadline.addEventListener('abort', onDeadline, { once: true });
    let drainTimer: NodeJS.Timeout | undefined;
    // stderr can name private paths: it stays in this function and only its
    // failure class leaves it, never the text.
    let stderrTail = '';
    let outputLength = 0;
    let scanMs = 0;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LENGTH);
    });
    const succeeded = (code: number | null) =>
      code === 0 || (code !== null && okExitCodes?.includes(code) === true);
    // Git's exit comes before `close` when another process holds the pipes.
    child.once('exit', (code) => {
      if (succeeded(code)) {
        // Only stdout matters now, and it ends when its writers are done.
        child.stderr.destroy();
      } else {
        // A failed or stopped Git has written all it will; what is still in
        // the pipes gets this long to arrive before they are released.
        drainTimer = setTimeout(releasePipes, FAILED_EXIT_DRAIN_MS).unref();
      }
    });
    const exited = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (succeeded(code)) {
          resolve();
        } else {
          reject(Object.assign(new Error('git failed'), { code, signal }));
        }
      });
    });
    // Awaited in `finally`; observed now so an early spawn error is handled.
    exited.catch(() => {});
    try {
      child.stdout.setEncoding('utf8');
      for await (const chunk of child.stdout) {
        stop.throwIfAborted();
        deadline.throwIfAborted();
        const scanStartedAt = performance.now();
        onChunk(chunk as string);
        scanMs += performance.now() - scanStartedAt;
        outputLength += (chunk as string).length;
      }
      await exited;
    } catch (error) {
      stop.throwIfAborted();
      if (error instanceof ScanLimitExceededError) {
        throw new ScanUnavailableError(
          `Droid-Shield stopped reading \`git ${args.join(' ')}\` at its size limit.`,
          'maxBuffer',
          exec()
        );
      }
      if (deadline.aborted) {
        throw new ScanUnavailableError(
          `Droid-Shield's Git ${args[0]} scan exceeded its ${timeoutMs / 1000}-second time limit.`,
          'gitTimeout',
          {
            ...exec({ signal: 'SIGTERM' }),
            outputLength,
            waitedMs: Math.round(deadlineAt - startedAt - scanMs),
          }
        );
      }
      // Released pipes end the read before Git's own failure is known.
      child.kill();
      releasePipes();
      const outcome = await exited.then(
        () => error,
        (reason: unknown) => reason
      );
      throw new ScanUnavailableError(
        `Droid-Shield could not read the Git content for \`git ${args[0]}\`.`,
        'gitFailure',
        { ...exec(outcome), failureClass: classifyGitFailure(stderrTail) }
      );
    } finally {
      child.kill();
      releasePipes();
      await exited.catch(() => {});
      clearTimeout(drainTimer);
      deadline.removeEventListener('abort', onDeadline);
    }
  };

const gitExecutor =
  (streamGit: GitStreamExecutor): GitExecutor =>
  async (params) => {
    let output = '';
    await streamGit(params, (chunk) => {
      output += chunk;
      if (output.length > SECRET_SCANNER_MAX_BUFFER) {
        throw new ScanLimitExceededError();
      }
    });
    return output;
  };

async function loadGitleaksAllowlistPathPatterns(
  cwd: string,
  execGit: GitExecutor
): Promise<string[]> {
  // `--show-toplevel` exits 128 without a worktree (a bare repository, or
  // cwd inside the Git directory), where no worktree config can apply.
  // `--show-cdup` is no substitute: Git computes it from the physical cwd,
  // so it misplaces the root when cwd is reached through a symlink.
  const insideWorkTree = await execGit({
    args: ['rev-parse', '--is-inside-work-tree'],
    cwd,
  });
  if (insideWorkTree.trim() !== 'true') return [];
  const repoRoot = (
    await execGit({ args: ['rev-parse', '--show-toplevel'], cwd })
  ).trim();
  const configPath = path.join(repoRoot, GITLEAKS_CONFIG_FILE);

  try {
    const config = await readFile(configPath, 'utf8');
    return parseGitleaksAllowlistPathPatterns(config);
  } catch {
    return [];
  }
}

/** Scan a Git operation for secrets using the shared implementation. */
export async function scanGitCommandForSecretContexts(
  { operation, cwd, env }: ScopedGitCommand,
  stop: AbortSignal
): Promise<SecretScanWithContextsResult> {
  // A partial clone can fetch during a read. The empty protocol allowlist
  // takes precedence over even the repository's protocol-specific settings.
  const streamGit = gitStreamExecutor({ ...env, GIT_ALLOW_PROTOCOL: '' }, stop);
  const execGit = gitExecutor(streamGit);
  const options = {
    gitleaksAllowlistPathPatterns: await loadGitleaksAllowlistPathPatterns(
      cwd,
      execGit
    ),
    excludeSkippedPaths:
      env.GIT_LITERAL_PATHSPECS === undefined &&
      env.GIT_ICASE_PATHSPECS === undefined,
  };
  const scan = (target: GitScanOperation) =>
    scanGitCommandForSecretContextsShared(
      target,
      cwd,
      execGit,
      streamGit,
      options
    );
  return await scan(operation).catch(async (error: unknown) => {
    if (
      operation.kind !== 'push' ||
      !(error instanceof ScanUnavailableError) ||
      error.reason !== 'gitFailure' ||
      error.exec?.command !== 'log' ||
      error.exec.code !== 128 ||
      error.exec.failureClass !== GitFailureClass.BadRevision
    ) {
      throw error;
    }
    // A dangling tracking ref can break --not --remotes without affecting
    // the push. Retry from scratch without exclusions; the same source must
    // still resolve and its complete reachable history must be read.
    return await scan({ ...operation, includePublishedHistory: true });
  });
}
