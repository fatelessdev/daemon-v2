import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import {
  EnvironmentVariable,
  resolveEnvAsPositiveInt,
} from '@factory/environment';
import { isErrnoException } from '@factory/utils/errors';
import { isTimeoutError, withTimeout } from '@factory/utils/function';

import { getProcessEnvironment } from '../../environment/src';

import type { SimpleGit, SimpleGitOptions } from 'simple-git';

const GIT_TIMEOUT_MS = 60000;

// Resolved per call so tests can shrink both bounds via env.
function getGitTimeoutMs(): number {
  return (
    resolveEnvAsPositiveInt({
      name: EnvironmentVariable.FACTORY_GIT_TIMEOUT_MS,
    }) ?? GIT_TIMEOUT_MS
  );
}

/**
 * Bound a git operation with the hard marketplace git timeout, twice the idle
 * timeout. simple-git's block timeout only fires between output chunks, and on
 * some hosts a spawn that cannot start (e.g. no `git` binary) produces a
 * promise that never settles at all, wedging the plugin sync and every
 * session-bootstrap caller behind it. `run` must pass its signal to every git
 * client it creates: on timeout the signal kills the git process, and the
 * rejection waits (up to the idle timeout) for it to stop, so a caller's
 * cleanup or next attempt never races a live git in the same directory. Only
 * that process is killed; a transport helper it spawned (git-remote-http,
 * ssh) outlives it until the stall limits in buildMarketplaceGitEnv end it.
 */
export async function boundGitOperation<T>(
  run: (attemptSignal: AbortSignal) => Promise<T>,
  signal?: AbortSignal
): Promise<T> {
  const deadline = new AbortController();
  const operation = run(
    signal ? AbortSignal.any([signal, deadline.signal]) : deadline.signal
  );
  try {
    return await withTimeout(operation, 2 * getGitTimeoutMs());
  } catch (error) {
    if (isTimeoutError(error)) {
      deadline.abort(error);
      await withTimeout(operation, getGitTimeoutMs()).catch(() => undefined);
    }
    throw error;
  }
}

/**
 * True for either git time limit: the hard bound from boundGitOperation, or
 * simple-git's idle block timeout, which rejects with a GitPluginError from
 * its "timeout" plugin rather than a timeout MetaError.
 */
export function isGitTimeoutError(error: unknown): boolean {
  return (
    isTimeoutError(error) ||
    (error instanceof Error && 'plugin' in error && error.plugin === 'timeout')
  );
}

/**
 * True when the path names an executable regular file. A directory also
 * passes an X_OK access check (execute means search), so the isFile guard is
 * what keeps a stray `git/` directory on PATH from defeating the preflight.
 * A candidate under a directory without search permission is skipped like a
 * missing one instead of failing the lookup.
 */
function isExecutableFile(filePath: string): boolean {
  let stats: fs.Stats | undefined;
  try {
    stats = fs.statSync(filePath, { throwIfNoEntry: false });
  } catch (error) {
    if (isErrnoException(error) && error.code === 'EACCES') return false;
    throw error;
  }
  if (!stats?.isFile()) {
    return false;
  }
  // Octal mode ends in three rwx digits; executable when any of them is odd.
  const permissions = (stats.mode % 0o1000).toString(8).padStart(3, '0');
  const executable = [...permissions].some(
    (digit) => Number.parseInt(digit, 8) % 2 === 1
  );
  return process.platform === 'win32' || executable;
}

/**
 * Locate a `git` executable on PATH without spawning a process. Spawning is
 * exactly what hangs on hosts where git is absent, so marketplace operations
 * preflight with this and fail fast instead.
 */
export function findGitOnPath(): string | null {
  const env = getProcessEnvironment();
  const pathValue = env.PATH ?? env.Path ?? '';
  const extensions =
    process.platform === 'win32' ? ['.exe', '.cmd', '.bat'] : [''];
  for (const dir of pathValue.split(path.delimiter)) {
    if (!dir) continue;
    for (const extension of extensions) {
      const candidate = path.join(dir, `git${extension}`);
      if (isExecutableFile(candidate)) {
        return candidate;
      }
    }
  }
  return null;
}

/**
 * Variables that would redirect marketplace and plugin git into the caller's
 * repository, as hooks and `rebase -x` export them. GIT_CONFIG_COUNT entries
 * stay: they carry credential helpers and URL rewrites, and git ignores
 * repository-locating keys from that scope.
 */
const REPOSITORY_GIT_ENV_VARIABLES = new Set([
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CEILING_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_DIR',
  'GIT_DISCOVERY_ACROSS_FILESYSTEM',
  'GIT_GRAFT_FILE',
  'GIT_IMPLICIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_NAMESPACE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_PREFIX',
  'GIT_REPLACE_REF_BASE',
  'GIT_SHALLOW_FILE',
  'GIT_WORK_TREE',
]);

// Windows env names are case-insensitive, so `git_dir` locates a repository too.
function isRepositoryGitEnvVariable(name: string): boolean {
  return REPOSITORY_GIT_ENV_VARIABLES.has(
    process.platform === 'win32' ? name.toUpperCase() : name
  );
}

/**
 * Editor and pager programs. Marketplace and plugin git never opens either,
 * and simple-git treats each as a command-execution vector that would need an
 * `unsafe` opt-in, which would also relax its argument checks.
 */
const INTERACTIVE_PROGRAM_ENV_VARIABLES = new Set([
  'EDITOR',
  'VISUAL',
  'GIT_EDITOR',
  'GIT_SEQUENCE_EDITOR',
  'PAGER',
  'GIT_PAGER',
]);

/**
 * simple-git refuses an explicitly supplied environment that sets Git
 * variables it guards. This one is the user's own process environment plus
 * the fixed overrides of buildMarketplaceGitEnv, never repository or
 * marketplace input, so allow exactly the variables and `unsafe` categories
 * it uses (for example credential helpers carried by GIT_CONFIG_COUNT).
 * Arguments stay under simple-git's checks for every other category.
 */
async function getEnvironmentAllowances(
  env: NodeJS.ProcessEnv
): Promise<Pick<SimpleGitOptions, 'allowEnvironment' | 'unsafe'>> {
  const { isGitEnvKey, parseEnv } = await import('@simple-git/argv-parser');
  const allowEnvironment = Object.keys(env).filter((name) => {
    const key = name.toLowerCase().trim();
    return key.startsWith('git_') || isGitEnvKey(key);
  });
  const unsafe: SimpleGitOptions['unsafe'] = {};
  for (const { category } of parseEnv(env).vulnerabilities) {
    unsafe[category] = true;
  }
  return { allowEnvironment, unsafe };
}

/**
 * The inherited env without repository-locating variables, plus overrides
 * that make `git` fail fast instead of hanging on an interactive prompt (no
 * TTY during marketplace/plugin clones). simple-git's `.env()` replaces the
 * whole map, so the rest of the inherited env is carried over.
 *
 * Transport helpers also abandon a stalled connection after the git idle
 * timeout on their own, because aborting git does not reach them: HTTP below
 * 1 byte/s, or ssh with a server that stops answering keepalives.
 */
function buildMarketplaceGitEnv(): NodeJS.ProcessEnv {
  const stallSeconds = Math.max(1, Math.ceil(getGitTimeoutMs() / 1000));
  const sshCommand = [
    'ssh',
    '-o',
    'BatchMode=yes',
    // Avoid prompting for host key trust on first contact, but still fail if a
    // host key changes.
    '-o',
    'StrictHostKeyChecking=accept-new',
    '-o',
    `ServerAliveInterval=${Math.ceil(stallSeconds / 3)}`,
    '-o',
    'ServerAliveCountMax=3',
  ].join(' ');

  const env = { ...getProcessEnvironment() };
  for (const name of Object.keys(env)) {
    if (
      isRepositoryGitEnvVariable(name) ||
      INTERACTIVE_PROGRAM_ENV_VARIABLES.has(name.toUpperCase())
    ) {
      delete env[name];
    }
  }
  return {
    ...env,
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_SSH_COMMAND: sshCommand,
    GIT_HTTP_LOW_SPEED_LIMIT: '1',
    GIT_HTTP_LOW_SPEED_TIME: String(stallSeconds),
    SSH_ASKPASS: '',
    GIT_ASKPASS: '',
  };
}

interface CreateGitOptions {
  baseDir?: string;
  signal?: AbortSignal;
}

/**
 * Construct a `SimpleGit` instance with the shared clone timeout and the
 * marketplace git environment. Every command it runs speaks protocol v2,
 * which answers a want for a commit or blob no ref advertises: the pinned
 * fetch and the lazy blob fetch a sparse `reset --hard` triggers both need
 * it, and an inherited protocol.version=0 would make either fail.
 */
export async function createPromptlessGit(
  options: CreateGitOptions = {}
): Promise<SimpleGit> {
  const { baseDir, signal } = options;

  const { simpleGit } = await import('simple-git');
  const env = buildMarketplaceGitEnv();
  const git = simpleGit({
    baseDir,
    config: ['protocol.version=2'],
    timeout: { block: getGitTimeoutMs() },
    ...(signal ? { abort: signal } : {}),
    ...(await getEnvironmentAllowances(env)),
  });

  git.env(env);

  return git;
}

let gitVersion: Promise<{ major: number; minor: number }> | undefined;

/**
 * The major and minor version of the git on PATH, asked once per process. A
 * failed probe is not kept, so the next caller asks again. The probe runs in
 * the temp directory because simple-git refuses a working directory that no
 * longer exists, and the process's own may have been deleted under it.
 *
 * The probe is shared, so `signal` releases only this caller: its promise
 * rejects with the abort reason while the probe keeps running for the next
 * one.
 */
export function getGitVersion(
  signal?: AbortSignal
): Promise<{ major: number; minor: number }> {
  if (!gitVersion) {
    const probe = createPromptlessGit({ baseDir: os.tmpdir() })
      .then((git) => git.version())
      .then(({ major, minor }) => ({ major, minor }));
    probe.catch(() => {
      if (gitVersion === probe) gitVersion = undefined;
    });
    gitVersion = probe;
  }
  const probe = gitVersion;
  if (!signal) return probe;
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason);
    if (signal.aborted) {
      abort();
      return;
    }
    signal.addEventListener('abort', abort, { once: true });
    probe.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', abort);
    });
  });
}
