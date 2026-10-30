import { execFile } from 'child_process';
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
import { promisify } from 'util';

import {
  parseGitleaksAllowlistPathPatterns,
  scanGitCommandForSecretContexts as scanGitCommandForSecretContextsShared,
} from '@factory/utils/secretScrubber/gitDiffScanner';

import { SECRET_SCANNER_MAX_BUFFER } from '@/tools/executors/client/shell/constants';
import { ScanUnavailableError } from '@/tools/executors/client/shell/errors';
import type {
  FailedGitExec,
  ScopedGitCommand,
} from '@/tools/executors/client/shell/types';

import type {
  GitExecutor,
  GitScanOperation,
  SecretScanWithContextsResult,
} from '@factory/utils/secretScrubber/types';

const execFileAsync = promisify(execFile);
const GITLEAKS_CONFIG_FILE = '.gitleaks.toml';
const GIT_READ_TIMEOUT_MS = 15_000;
// Pushes read every unpublished commit's patch, not just a ref or tree.
const GIT_HISTORY_TIMEOUT_MS = 60_000;

/**
 * Heuristic: was the error raised because execFile's stdout/stderr buffer
 * overflowed? Node sets `code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER'` on
 * recent versions; older versions only expose a matching message string.
 */
function isMaxBufferError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const err = error as { code?: unknown; message?: unknown };
  if (err.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER') return true;
  if (typeof err.message === 'string' && err.message.includes('maxBuffer')) {
    return true;
  }
  return false;
}

function isOkExit(
  error: unknown,
  okExitCodes: number[] | undefined
): error is { stdout: string } {
  return (
    error instanceof Error &&
    'code' in error &&
    typeof error.code === 'number' &&
    (okExitCodes ?? []).includes(error.code) &&
    'stdout' in error &&
    typeof error.stdout === 'string'
  );
}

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

/**
 * Node.js-specific git executor implementation
 */
const gitExecutor =
  (env: NodeJS.ProcessEnv, gitArgs: string[] = []): GitExecutor =>
  async ({ args, cwd, okExitCodes }) => {
    const timeoutMs =
      args[0] === 'log' ? GIT_HISTORY_TIMEOUT_MS : GIT_READ_TIMEOUT_MS;
    const startedAt = performance.now();
    try {
      const pending = execFileAsync('git', [...gitArgs, ...args], {
        cwd,
        env,
        encoding: 'utf8',
        timeout: timeoutMs,
        maxBuffer: SECRET_SCANNER_MAX_BUFFER,
      });
      // Scanner commands never consume interactive input.
      pending.child?.stdin?.end();
      const { stdout } = await pending;
      return stdout || '';
    } catch (error) {
      if (isOkExit(error, okExitCodes)) return error.stdout;
      // Whether a failed read leaves content unscanned is the caller's call:
      // staging replays, line remaps and base-material probes tolerate one.
      // The hook reports a failure where it declares the scan unavailable;
      // `args` and `cwd` never reach telemetry from this security path.
      const exec = failedGitExec(
        args[0],
        error,
        performance.now() - startedAt,
        timeoutMs
      );
      if (isMaxBufferError(error)) {
        const joinedArgs = args.join(' ');
        const message = `Droid-Shield secret scanner could not buffer the full output of \`git ${joinedArgs}\` (diff exceeded the configured buffer size).`;
        throw new ScanUnavailableError(message, 'maxBuffer', exec);
      }
      // execFile does not give deadline kills a distinct error code. Do not
      // mislabel another SIGTERM before the deadline as a scanner timeout.
      if (
        error instanceof Error &&
        'killed' in error &&
        error.killed === true &&
        exec.signal === 'SIGTERM' &&
        exec.durationMs >= timeoutMs
      ) {
        throw new ScanUnavailableError(
          `Droid-Shield's Git ${args[0]} scan exceeded its ${timeoutMs / 1000}-second time limit.`,
          'gitTimeout',
          exec
        );
      }
      throw new ScanUnavailableError(
        `Droid-Shield could not read the Git content for \`git ${args[0]}\`.`,
        'gitFailure',
        exec
      );
    }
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
  read: (git: GitExecutor) => Promise<T>
): Promise<T> {
  const execGit = gitExecutor(process.env, gitArgs);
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
    const git = gitExecutor(
      {
        ...process.env,
        GIT_INDEX_FILE: index,
        GIT_OBJECT_DIRECTORY: objects,
        // Quoted so a path containing the list separator stays one entry.
        GIT_ALTERNATE_OBJECT_DIRECTORIES: JSON.stringify(objectsPath),
      },
      gitArgs
    );
    // A failed index-only operation leaves the snapshot as it was.
    for (const step of operation.stage) await git(step).catch(() => {});
    return await read(git);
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
  const repoRoot = (
    await execGit({
      args: ['rev-parse', '--show-toplevel'],
      cwd,
    })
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
  const execGit = gitExecutor(process.env, gitArgs);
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
  };
  if (operation.kind === 'push' || operation.stage.length === 0) {
    return {
      ...(await scanGitCommandForSecretContextsShared(
        operation,
        cwd,
        execGit,
        options
      )),
      indexIdentity: undefined,
    };
  }
  return await withReplayedIndex({ cwd, gitArgs }, operation, async (git) => ({
    ...(await scanGitCommandForSecretContextsShared(
      operation,
      cwd,
      git,
      options
    )),
    indexIdentity: await indexIdentity(cwd, operation.paths, git),
  }));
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
