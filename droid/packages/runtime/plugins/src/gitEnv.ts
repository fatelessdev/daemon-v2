import * as fs from 'fs';
import * as path from 'path';

import {
  EnvironmentVariable,
  resolveEnvAsPositiveInt,
} from '@factory/environment';
import { withTimeout } from '@factory/utils/function';

import { getProcessEnvironment } from '../../environment/src';

import type { SimpleGit } from 'simple-git';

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
 * session-bootstrap caller behind it. The outer race guarantees the
 * operation's promise always settles. The underlying process may keep running
 * after rejection; callers treat the operation as failed either way.
 */
export function boundGitOperation<T>(operation: Promise<T>): Promise<T> {
  return withTimeout(operation, 2 * getGitTimeoutMs());
}

/**
 * True when the path names an executable regular file. A directory also
 * passes an X_OK access check (execute means search), so the isFile guard is
 * what keeps a stray `git/` directory on PATH from defeating the preflight.
 */
function isExecutableFile(filePath: string): boolean {
  const stats = fs.statSync(filePath, { throwIfNoEntry: false });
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
 * Environment overrides that make `git` fail fast instead of hanging on an
 * interactive prompt (no TTY during marketplace/plugin clones). Merged onto
 * the inherited env because simple-git's `.env()` replaces the whole map.
 */
function buildGitPromptDisableEnv(): NodeJS.ProcessEnv {
  const sshCommand = [
    'ssh',
    '-o',
    'BatchMode=yes',
    // Avoid prompting for host key trust on first contact, but still fail if a
    // host key changes.
    '-o',
    'StrictHostKeyChecking=accept-new',
  ].join(' ');

  return {
    ...getProcessEnvironment(),
    GIT_TERMINAL_PROMPT: '0',
    GCM_INTERACTIVE: 'never',
    GIT_SSH_COMMAND: sshCommand,
    SSH_ASKPASS: '',
    GIT_ASKPASS: '',
  };
}

interface CreateGitOptions {
  baseDir?: string;
  signal?: AbortSignal;
  // When true (default), disables interactive prompts (GIT_TERMINAL_PROMPT=0).
  disablePrompts?: boolean;
}

/**
 * Construct a `SimpleGit` instance with the shared clone timeout and, unless
 * opted out, the prompt-disabling environment.
 */
export async function createPromptlessGit(
  options: CreateGitOptions = {}
): Promise<SimpleGit> {
  const { baseDir, disablePrompts = true, signal } = options;

  const { default: simpleGit } = await import('simple-git');
  const git = simpleGit({
    baseDir,
    timeout: { block: getGitTimeoutMs() },
    ...(signal ? { abort: signal } : {}),
  });

  if (disablePrompts) {
    git.env(buildGitPromptDisableEnv());
  }

  return git;
}
