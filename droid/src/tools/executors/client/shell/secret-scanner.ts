import { spawn } from 'child_process';
import {
  copyFile,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  stat,
  utimes,
} from 'fs/promises';
import { tmpdir } from 'os';
import path from 'path';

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
  [GitFailureClass.OutsideRepository, /is outside repository/],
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

/**
 * Streams a git read to `onChunk`. The deadline covers the whole read,
 * including the time `onChunk` spends on the output.
 */
const gitStreamExecutor =
  (env: NodeJS.ProcessEnv, gitArgs: string[] = []): GitStreamExecutor =>
  async ({ args, cwd, okExitCodes }, onChunk) => {
    const timeoutMs =
      args[0] === 'log' ? GIT_HISTORY_TIMEOUT_MS : GIT_READ_TIMEOUT_MS;
    const deadline = AbortSignal.timeout(timeoutMs);
    const startedAt = performance.now();
    // The deadline cannot fire inside `onChunk`, and time after it is spent
    // shutting down, which a helper holding stdout open can stretch.
    let deadlineAt = 0;
    deadline.addEventListener(
      'abort',
      () => {
        deadlineAt = performance.now();
      },
      { once: true }
    );
    // Whether a failed read leaves content unscanned is the caller's call:
    // staging replays, line remaps and base-material probes tolerate one.
    // The hook reports a failure where it declares the scan unavailable;
    // `args` and `cwd` never reach telemetry from this security path.
    const exec = (outcome?: unknown) =>
      failedGitExec(args[0], outcome, performance.now() - startedAt, timeoutMs);
    const child = spawn('git', [...gitArgs, ...args], {
      cwd,
      env,
      signal: deadline,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    // stderr can name private paths: it stays in this function and only its
    // failure class leaves it, never the text.
    let stderrTail = '';
    let outputLength = 0;
    let scanMs = 0;
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      stderrTail = (stderrTail + chunk).slice(-STDERR_TAIL_LENGTH);
    });
    const exited = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => {
        if (code === 0 || (code !== null && okExitCodes?.includes(code))) {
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
        deadline.throwIfAborted();
        const scanStartedAt = performance.now();
        onChunk(chunk as string);
        scanMs += performance.now() - scanStartedAt;
        outputLength += (chunk as string).length;
      }
      await exited;
    } catch (error) {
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
      throw new ScanUnavailableError(
        `Droid-Shield could not read the Git content for \`git ${args[0]}\`.`,
        'gitFailure',
        { ...exec(error), failureClass: classifyGitFailure(stderrTail) }
      );
    } finally {
      child.kill();
      await exited.catch(() => {});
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

const REPLAY_DIR_PREFIX = 'droid-shield-index-';
// A replay takes well under a second; an older directory was orphaned by a
// process that died before its cleanup ran.
const STALE_REPLAY_DIR_MS = 10 * 60 * 1000;

async function removeStaleReplayDirs(root: string): Promise<void> {
  const names = await readdir(root).catch(() => []);
  await Promise.all(
    names
      .filter((name) => name.startsWith(REPLAY_DIR_PREFIX))
      .map(async (name) => {
        const dir = path.join(root, name);
        const info = await stat(dir).catch(() => undefined);
        if (info && Date.now() - info.mtimeMs > STALE_REPLAY_DIR_MS) {
          await rm(dir, { recursive: true, force: true }).catch(() => {});
        }
      })
  );
}

function replayUnavailable(): never {
  throw new ScanUnavailableError(
    'Droid-Shield could not prepare a scratch copy of the Git index to scan.',
    'gitFailure'
  );
}

/**
 * Runs `read` against a scratch copy of the repository index after replaying
 * the command's staging on it. New objects go to a scratch object directory,
 * so the real index and object store are never written.
 */
async function withReplayedIndex<T>(
  { cwd, gitArgs }: Pick<ScopedGitCommand, 'cwd' | 'gitArgs'>,
  operation: Extract<GitScanOperation, { kind: 'commit' }>,
  read: (git: GitExecutor, streamGit: GitStreamExecutor) => Promise<T>
): Promise<T> {
  const execGit = gitExecutor(gitStreamExecutor(process.env, gitArgs));
  const root = tmpdir();
  await removeStaleReplayDirs(root);
  const [indexPath, objectsPath] = (
    await execGit({
      args: ['rev-parse', '--git-path', 'index', '--git-path', 'objects'],
      cwd,
    })
  )
    .trim()
    .split(/\r?\n/)
    .map((gitPath) => path.resolve(cwd, gitPath));
  const dir = await mkdtemp(path.join(root, REPLAY_DIR_PREFIX)).catch(
    replayUnavailable
  );
  try {
    const index = path.join(dir, 'index');
    const objects = path.join(dir, 'objects');
    await mkdir(objects).catch(replayUnavailable);
    const indexStat = await stat(indexPath).catch((error: unknown) => {
      // A repository that has never staged anything has no index yet.
      if (
        !(error instanceof Error && 'code' in error && error.code === 'ENOENT')
      ) {
        replayUnavailable();
      }
    });
    if (indexStat) {
      await copyFile(indexPath, index).catch(replayUnavailable);
      // Git re-reads entries modified no earlier than the index file itself
      // (racy-git). A fresh mtime would make `git add` trust stale stat data
      // and miss same-size edits, so the copy keeps the original timestamps.
      await utimes(index, indexStat.atime, indexStat.mtime).catch(
        replayUnavailable
      );
    }
    const streamGit = gitStreamExecutor(
      {
        ...process.env,
        GIT_INDEX_FILE: index,
        GIT_OBJECT_DIRECTORY: objects,
        // Quoted so a path containing the list separator stays one entry.
        GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objectsPath),
      },
      gitArgs
    );
    const git = gitExecutor(streamGit);
    // A failed index-only operation leaves the snapshot as it was.
    for (const step of operation.stage) await git(step).catch(() => {});
    return await read(git, streamGit);
  } finally {
    await rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch(
      () => {}
    );
  }
}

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

async function indexIdentity(
  cwd: string,
  paths: string[] | undefined,
  git: GitExecutor
): Promise<string> {
  return await git({
    args: paths
      ? ['ls-files', '--stage', '-z', '--', ...paths]
      : ['write-tree'],
    cwd,
  });
}

/**
 * Scan a resolved git operation for secrets using the shared implementation.
 * A commit with staging also reports an opaque index identity for rechecks:
 * a tree hash for the full index or staged-entry listing for selected paths.
 */
export async function scanGitCommandForSecretContexts({
  operation: requestedOperation,
  cwd,
  gitArgs,
}: ScopedGitCommand): Promise<
  SecretScanWithContextsResult & { indexIdentity: string | undefined }
> {
  const streamGit = gitStreamExecutor(process.env, gitArgs);
  const execGit = gitExecutor(streamGit);
  let operation = requestedOperation;
  if (
    operation.kind === 'push' &&
    operation.sourceRef === 'HEAD' &&
    !(
      await execGit({
        args: ['rev-parse', '--verify', '--quiet', 'HEAD'],
        cwd,
        okExitCodes: [1],
      })
    ).trim() &&
    (
      await execGit({
        args: ['symbolic-ref', '--quiet', 'HEAD'],
        cwd,
        okExitCodes: [1],
      })
    )
      .trim()
      .startsWith('refs/heads/')
  ) {
    // An unborn branch has no history yet, not unreadable history. Scan what
    // is staged now; preflight does not predict later writes or hook changes.
    operation = { kind: 'commit', stage: [] };
  }
  const options = {
    gitleaksAllowlistPathPatterns: await loadGitleaksAllowlistPathPatterns(
      cwd,
      execGit
    ),
    excludeSkippedPaths:
      process.env.GIT_LITERAL_PATHSPECS === undefined &&
      process.env.GIT_ICASE_PATHSPECS === undefined,
  };
  if (operation.kind === 'push' || operation.stage.length === 0) {
    return {
      ...(await scanGitCommandForSecretContextsShared(
        operation,
        cwd,
        execGit,
        streamGit,
        options
      )),
      indexIdentity: undefined,
    };
  }
  return await withReplayedIndex(
    { cwd, gitArgs },
    operation,
    async (git, stream) => ({
      ...(await scanGitCommandForSecretContextsShared(
        operation,
        cwd,
        git,
        stream,
        options
      )),
      indexIdentity: await indexIdentity(cwd, operation.paths, git),
    })
  );
}

/** Recompute the opaque identity of selected index content after staging. */
export async function replayedIndexIdentity(
  scope: Pick<ScopedGitCommand, 'cwd' | 'gitArgs'>,
  operation: Extract<GitScanOperation, { kind: 'commit' }>
): Promise<string> {
  return await withReplayedIndex(scope, operation, (git) =>
    indexIdentity(scope.cwd, operation.paths, git)
  );
}
