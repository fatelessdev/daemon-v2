import { isUtf8 } from 'node:buffer';
import { execFile, spawn } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { writeFile as writeFileAtomic } from 'atomically';

import { WorktreeLifecycle } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn, logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { isMissingPathError } from '@factory/utils/errors/errorCode';
import { isTimeoutError, withTimeout } from '@factory/utils/function/timeout';
import { formatShellCommand } from '@factory/utils/git';

import { getProcessEnvironment } from '../../environment/src';
import { withFileLock } from '../../file-lock/src';
import {
  expandTilde,
  findGitRoot,
  signalProcessGroup,
  wrapWorkloadCommand,
} from '../../shell/src';
import {
  discoverGitRootAsync,
  discoverGitRootSync,
} from '../../shell/src/git-discovery';
import { isPathEqualOrDescendant } from '../../shell/src/path-comparison';
import { getUserFactoryDir } from '../../spec-paths/src';
import {
  CHECKOUT_ROOT_LOOKUP_TIMEOUT_MS,
  UNREACHABLE_ROOT_RETRY_MS,
  WORKTREE_TRASH_DIRECTORY,
} from './constants';
import { WorktreeCreationSnapshotState } from './enums';
import { SetupOutputSnapshotSchema } from './schemas';

import type { GitRootDiscoveryResult } from '../../shell/src/types';
import type {
  CheckoutHead,
  CreateWorktreeResult,
  EphemeralWorktreeSetupReceipt,
  SetupOutputSnapshot,
  StoppableGitResult,
  WorktreeCheckoutControls,
  WorktreeInfo,
  WorktreeSessionInfo,
  WorktreeStatusEntries,
  WorktreeUserWorkState,
} from './types';
import type { ChildProcess } from 'node:child_process';

const execFileAsync = promisify(execFile);
const DIRECTORY_SIZE_TIMEOUT_MS = 30_000;
const DIRECTORY_SIZE_STAT_BATCH = 64;
/** How long a stopped checkout's processes get after each kill signal. */
const STOPPED_CHECKOUT_EXIT_GRACE_MS = 5_000;
/** Matches `execFile`'s default output buffer. */
const STOPPABLE_GIT_OUTPUT_CAP = 1024 * 1024;

function isUnknownRecord(
  value: unknown
): value is Record<PropertyKey, unknown> {
  return value !== null && typeof value === 'object';
}

/** Extract a string or numeric code from an unknown caught value. */
export function getErrorCode(error: unknown): string | number | undefined {
  if (!isUnknownRecord(error)) return undefined;
  const code = error.code;
  return typeof code === 'string' || typeof code === 'number'
    ? code
    : undefined;
}

/** Extract a safe error class name from an unknown caught value. */
export function getErrorName(error: unknown): string | undefined {
  if (!isUnknownRecord(error)) return undefined;
  return typeof error.name === 'string' ? error.name : undefined;
}

/** Extract captured child-process output from an unknown caught value. */
export function getErrorOutput(
  error: unknown,
  field: 'stderr' | 'stdout'
): string {
  if (!isUnknownRecord(error)) return '';
  const output = error[field];
  return typeof output === 'string' || output instanceof Buffer
    ? String(output)
    : '';
}

/** The failure of a git command, led by its stderr when it wrote any. */
function toGitCommandError(args: string[], error: unknown): MetaError {
  const stderr = getErrorOutput(error, 'stderr').trim();
  const reason =
    stderr || (error instanceof Error ? error.message : String(error));
  return new MetaError(`git ${args.join(' ')} failed: ${reason}`, {
    args: args.join(' '),
    // Git's output quotes repository paths and can quote credentials; under
    // this key the log drops it for orgs whose content must stay opaque and
    // scans it for credentials for the rest.
    stderr: stderr || undefined,
    cause: error,
  });
}

/**
 * Execute a git command and return the raw stdout without trimming.
 * Used by callers that need to parse structured output where whitespace
 * matters (e.g., NUL-separated `git status -z` output where trimming would
 * corrupt status entries with leading spaces).
 */
export async function executeGitCommandRaw(
  args: string[],
  cwd?: string
): Promise<string> {
  try {
    const workload = wrapWorkloadCommand('git', args);
    const { stdout } = await execFileAsync(workload.command, workload.args, {
      cwd,
      // Recovery paths match Git diagnostics, so their language must be stable.
      env: { ...getProcessEnvironment(), LC_ALL: 'C' },
    });
    return stdout;
  } catch (error) {
    throw toGitCommandError(args, error);
  }
}

export async function executeGitCommand(
  args: string[],
  cwd?: string
): Promise<string> {
  return (await executeGitCommandRaw(args, cwd)).trim();
}

/** Git's own output is small; a hook printing without end must not grow it. */
function appendBoundedOutput(current: string, chunk: string): string {
  return current.length >= STOPPABLE_GIT_OUTPUT_CAP ? current : current + chunk;
}

/** Resolves once `child` has exited, or after `timeoutMs` if it has not. */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, timeoutMs);
    child.once('exit', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function signalStoppedGit(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid !== undefined && process.platform !== 'win32') {
    try {
      signalProcessGroup(child.pid, signal);
    } catch (error) {
      logWarn('[Daemon] Worktree failed to signal a stopped checkout', {
        code: getErrorCode(error),
        errorName: getErrorName(error),
        signal,
      });
    }
  }
  // Windows has no process groups; elsewhere this is a no-op once the group
  // signal reached git.
  child.kill(signal);
}

/**
 * SIGTERM first, which lets git delete a half-written checkout itself, then
 * SIGKILL for anything in the group that outlived the grace period.
 */
async function stopProcessGroup(child: ChildProcess): Promise<void> {
  signalStoppedGit(child, 'SIGTERM');
  await waitForExit(child, STOPPED_CHECKOUT_EXIT_GRACE_MS);
  signalStoppedGit(child, 'SIGKILL');
  await waitForExit(child, STOPPED_CHECKOUT_EXIT_GRACE_MS);
}

/**
 * Runs git as the leader of its own process group (`execFile` does not pass
 * `detached` through, hence `spawn`), so stopping it also stops what git
 * started under it: filters such as Git LFS, remote helpers, and hooks,
 * which killing git alone would leave running. Aborting `signal` stops the
 * group and rejects with the signal's reason once the group has been killed;
 * a process in it can take a moment more to exit. stdout past `maxBytes`
 * stops the group too and reports `overflow`; without `maxBytes`, output
 * past the default cap is dropped. Otherwise rejects only when git cannot be
 * started.
 */
export function runStoppableGitCommand(
  args: string[],
  cwd: string,
  {
    signal,
    env,
    input,
    maxBytes,
  }: {
    signal?: AbortSignal;
    /** Set over the inherited environment; `undefined` unsets a variable. */
    env?: Readonly<Record<string, string | undefined>>;
    input?: Buffer;
    maxBytes?: number;
  } = {}
): Promise<StoppableGitResult> {
  return new Promise((resolve, reject) => {
    signal?.throwIfAborted();
    const childEnv = { ...getProcessEnvironment(), ...env, LC_ALL: 'C' };
    const workload = wrapWorkloadCommand('git', args, { cwd, env: childEnv });
    const child = spawn(workload.command, workload.args, {
      cwd,
      env: childEnv,
      detached: process.platform !== 'win32',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const chunks: Buffer[] = [];
    let size = 0;
    let overflow = false;
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => {
      if (overflow) return;
      size += chunk.length;
      if (size <= (maxBytes ?? STOPPABLE_GIT_OUTPUT_CAP)) {
        chunks.push(chunk);
      } else if (maxBytes !== undefined) {
        overflow = true;
        void stopProcessGroup(child);
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk: string) => {
      stderr = appendBoundedOutput(stderr, chunk);
    });
    const onAbort = (): void => {
      void stopProcessGroup(child).then(() => reject(signal?.reason));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    child.once('error', (error) => {
      signal?.removeEventListener('abort', onAbort);
      reject(error);
    });
    child.once('close', (code, exitSignal) => {
      signal?.removeEventListener('abort', onAbort);
      if (signal?.aborted) {
        return;
      }
      resolve({
        exitCode: code,
        exitSignal,
        stdout: Buffer.concat(chunks),
        stderr,
        overflow,
      });
    });
    // git may exit before reading all of its input. Past the input, nothing
    // answers a prompt, so a read gets end-of-file instead of waiting forever.
    child.stdin.on('error', () => {});
    child.stdin.end(input);
  });
}

/**
 * `executeGitCommandRaw` for a command the caller can stop; see
 * `runStoppableGitCommand`.
 */
async function executeStoppableGitCommand(
  args: string[],
  cwd: string,
  controls: WorktreeCheckoutControls
): Promise<string> {
  let result: StoppableGitResult;
  try {
    result = await runStoppableGitCommand(args, cwd, controls);
  } catch (error) {
    if (controls.signal?.aborted) throw error;
    throw toGitCommandError(args, error);
  }
  if (result.exitCode === 0) return result.stdout.toString('utf8');
  const exitError = new MetaError('git exited with an error', {
    exitCode: result.exitCode,
    signal: result.exitSignal,
  });
  throw toGitCommandError(
    args,
    Object.assign(exitError, {
      stdout: result.stdout.toString('utf8'),
      stderr: result.stderr,
    })
  );
}

export async function listWorktrees(repoRoot: string): Promise<WorktreeInfo[]> {
  // NUL-terminated, because a path may hold a newline, which the line format
  // prints as it is.
  const output = await executeGitCommandRaw(
    ['worktree', 'list', '--porcelain', '-z'],
    repoRoot
  );

  const worktrees: WorktreeInfo[] = [];
  for (const block of output.split('\0\0')) {
    const lines = block.split('\0').filter(Boolean);
    let wtPath = '';
    let branch = '';
    let head = '';
    let locked = false;

    for (const line of lines) {
      if (line.startsWith('worktree ')) {
        wtPath = line.slice('worktree '.length);
      } else if (line.startsWith('HEAD ')) {
        head = line.slice('HEAD '.length);
      } else if (line.startsWith('branch ')) {
        branch = line.slice('branch '.length);
      } else if (line === 'locked' || line.startsWith('locked ')) {
        locked = true;
      }
    }

    if (wtPath) {
      worktrees.push({
        path: wtPath,
        branch,
        head,
        ...(locked ? { locked } : {}),
      });
    }
  }

  return worktrees;
}

async function gitExitCode(args: string[], cwd?: string): Promise<number> {
  return new Promise((resolve) => {
    const workload = wrapWorkloadCommand('git', args);
    const child = spawn(workload.command, workload.args, {
      cwd,
      stdio: 'ignore',
    });
    child.once('close', (code) => resolve(code ?? -1));
    child.once('error', () => resolve(-1));
  });
}

export async function branchExists(
  repoRoot: string,
  branchName: string
): Promise<boolean> {
  // Use exit code rather than try/catch around `git rev-parse`: a non-zero
  // exit is the documented "branch does not exist" signal, not an error.
  const code = await gitExitCode(
    ['rev-parse', '--verify', '--quiet', `refs/heads/${branchName}`],
    repoRoot
  );
  return code === 0;
}

/**
 * Resolve symlinked prefixes for path comparisons, falling back to the
 * absolute lexical path when the target cannot be resolved.
 */
export function canonicalizePathForComparison(input: string): string {
  try {
    return fs.realpathSync.native(input);
  } catch (error) {
    const code = getErrorCode(error);
    if (code !== 'ENOENT') {
      logWarn('[Daemon] Worktree failed to canonicalize path for comparison', {
        code,
        errorName: getErrorName(error),
      });
    }
    return path.resolve(input);
  }
}

/**
 * Whether `worktreePath` is still one of `repoRoot`'s registered checkouts.
 * Registrations that cannot be listed count as still holding it, so the
 * caller reports the failed removal rather than hiding it.
 */
async function isWorktreeStillRegistered(
  repoRoot: string,
  worktreePath: string
): Promise<boolean> {
  const worktrees = await listWorktrees(repoRoot).catch(() => undefined);
  if (worktrees === undefined) {
    return true;
  }
  const target = canonicalizePathForComparison(worktreePath);
  return worktrees.some(
    (worktree) => canonicalizePathForComparison(worktree.path) === target
  );
}

/**
 * Remove a checkout that was never marked Factory's, which the removal of
 * marked checkouts (`cleanupWorktree`) refuses: one whose `git worktree add`
 * was stopped, or whose mark could not be written. Drops the checkout's
 * registration, with the files git checked out for it, then the branch the
 * add created. Best-effort, because the failure that led here is the error
 * that matters.
 */
export async function discardUnmarkedCheckout(
  repoRoot: string,
  worktreePath: string,
  newBranch?: string
): Promise<void> {
  // Each step fails harmlessly when git's own SIGTERM cleanup, or an early
  // stop, got there first, so only a failure that left its target behind is
  // reported. Forced twice because a checkout stopped mid-add is still locked
  // as initializing; git accepts removing a registration whose directory is
  // already gone.
  try {
    await executeGitCommand(
      ['worktree', 'remove', '--force', '--force', worktreePath],
      repoRoot
    );
  } catch (error) {
    if (await isWorktreeStillRegistered(repoRoot, worktreePath)) {
      logWarn('[Daemon] Worktree failed to unregister an unmarked checkout', {
        code: getErrorCode(error),
        errorName: getErrorName(error),
        state: 'unmarked_checkout_unregister_failed',
      });
    }
  }
  if (newBranch !== undefined) {
    try {
      await executeGitCommand(['branch', '-D', '--', newBranch], repoRoot);
    } catch (error) {
      if (await branchExists(repoRoot, newBranch)) {
        logWarn(
          '[Daemon] Worktree failed to delete an unmarked checkout branch',
          {
            code: getErrorCode(error),
            errorName: getErrorName(error),
            state: 'unmarked_checkout_branch_cleanup_failed',
          }
        );
      }
    }
  }
}

/**
 * The single root Factory-managed worktree checkouts live under, and the only
 * root whose worktrees have their lifecycle managed. The `worktreeDirectory`
 * setting names it; `~/.factory/worktrees` is that setting's default value.
 *
 * The setting is an absolute path. A relative one cannot name a single root
 * (it would mean a different directory per repository, which is what the
 * lifecycle passes would then have to enumerate), so it is ignored in favour
 * of the default.
 */
export function resolveWorktreesRoot(worktreeDirectory?: string): string {
  const defaultRoot = path.join(getUserFactoryDir(), 'worktrees');
  if (worktreeDirectory === undefined) {
    return defaultRoot;
  }
  const expanded = expandTilde(worktreeDirectory);
  if (!path.isAbsolute(expanded)) {
    logWarn('[Daemon] Ignoring a relative worktree directory setting');
    return defaultRoot;
  }
  return path.resolve(expanded);
}

/**
 * What one file takes on disk: its allocated blocks, which is what `du`
 * counts. Windows reports no block count, so there it is the file's length.
 */
export function fileDiskBytes(stat: fs.Stats): number {
  return process.platform === 'win32' ? stat.size : stat.blocks * 512;
}

type FolderListener = (folderPath: string, bytes: number) => void;

/**
 * The arm of {@link measureFolders} that runs in this process, where `du` is
 * not the one to ask. Reports each folder `level` levels below `directoryPath`
 * at the sum of the files under it, each at {@link fileDiskBytes}, without
 * following symlinks; a file above that level is in no folder's total and is
 * not read. Gives what it summed, or undefined once `deadline` passes: a sum
 * the deadline cuts is no size. It takes a directory's folders in the order
 * of their names, so which folders a cut pass finished does not turn on the
 * order the filesystem gives them in. It reads no device, so what is mounted
 * below a folder is in that folder's total. An unreadable subdirectory or
 * file only removes itself from the total. Only the directory's own readdir
 * error propagates, because then there is nothing to total at all.
 */
async function sumFolders(
  directoryPath: string,
  level: number,
  deadline: number,
  onFolder: FolderListener
): Promise<number | undefined> {
  const entries = await fs.promises.readdir(directoryPath, {
    withFileTypes: true,
  });
  let sizeBytes = 0;
  const filePaths: string[] = [];
  const directoryPaths: string[] = [];
  for (const entry of entries) {
    if (entry.isDirectory()) {
      directoryPaths.push(path.join(directoryPath, entry.name));
    } else if (entry.isFile() && level <= 0) {
      filePaths.push(path.join(directoryPath, entry.name));
    }
  }
  for (
    let start = 0;
    start < filePaths.length;
    start += DIRECTORY_SIZE_STAT_BATCH
  ) {
    if (Date.now() >= deadline) {
      return undefined;
    }
    const batchSizes = await Promise.all(
      filePaths
        .slice(start, start + DIRECTORY_SIZE_STAT_BATCH)
        .map(async (filePath) => {
          try {
            return fileDiskBytes(await fs.promises.stat(filePath));
          } catch (error) {
            // An unreadable file only removes itself from the estimate.
            logWarnOnce(
              'worktree-size-stat-failed',
              '[Daemon] Worktree skipping an unreadable file in a size estimate',
              { errorName: getErrorName(error) }
            );
            return 0;
          }
        })
    );
    for (const batchSize of batchSizes) {
      sizeBytes += batchSize;
    }
  }
  for (const childPath of directoryPaths.sort()) {
    if (Date.now() >= deadline) {
      return undefined;
    }
    try {
      const childBytes = await sumFolders(
        childPath,
        level - 1,
        deadline,
        onFolder
      );
      if (childBytes === undefined) {
        return undefined;
      }
      sizeBytes += childBytes;
    } catch (error) {
      // An unreadable subdirectory only removes itself from the estimate.
      logWarnOnce(
        'worktree-size-readdir-failed',
        '[Daemon] Worktree skipping an unreadable directory in a size estimate',
        { errorName: getErrorName(error) }
      );
    }
  }
  if (level === 0) {
    onFolder(directoryPath, sizeBytes);
  }
  return sizeBytes;
}

/**
 * The `du` arm of {@link measureFolders}: one process, whatever the tree holds.
 * It is not told to stay on one filesystem: `-x` leaves out every file an
 * overlay numbers apart from its folder, so what is mounted below a folder is
 * in that folder's total, as in {@link sumFolders}. `-l` counts a file in
 * every folder that holds a link to it, so a folder's total is the same
 * whatever else the run visited. `-k` fixes the unit whatever the environment
 * says. Its stderr is not read and its exit status is no verdict: `du` exits
 * 1 when it could not read something and has still printed each folder at
 * what it could. A `du` that ends without its root record, and not by the
 * deadline, is logged once with how it ended.
 *
 * `du` prints names raw, as the bytes the filesystem holds, so a name can
 * hold a line break, a tab, text shaped like another folder's record, or
 * bytes that are no UTF-8. A record is therefore found in the bytes by what
 * no name can spell: a tab followed by the operand. The operand, `<root>/.`,
 * holds two separators at least, and after a tab the two names `du` prints
 * below it can supply one. A record ends where the next begins, so the record
 * in hand when `du` is cut is not reported. `du` prints the root last, once
 * it has totalled everything below it: that record, ended by its line break,
 * is the proof that the pass ran to its end.
 */
function measureFoldersWithDu(
  root: string,
  level: number,
  deadline: number,
  onFolder: FolderListener
): Promise<boolean> {
  return new Promise((resolve) => {
    const operand = `${root}/.`;
    const mark = Buffer.from(`\t${operand}`);
    const child: ChildProcess = spawn(
      'du',
      ['-l', '-k', '-d', String(level), '--', operand],
      { stdio: ['ignore', 'pipe', 'ignore'] }
    );
    let failure: unknown;
    child.once('error', (error) => {
      failure = error;
    });
    let cut = false;
    const timer = setTimeout(() => {
      cut = true;
      child.kill();
    }, deadline - Date.now());
    // Joined once, not per folder: a path `path.join` returns keeps the
    // pieces it was built from, four times its own memory, and a scan holds
    // every folder's path.
    const stem = path.join(root, '/');
    const report = (kilobytes: string, below: Buffer): void => {
      // Bytes that are no UTF-8 would decode to the string of another name:
      // no string is that folder's path, so it is not reported.
      if (!/^\d+$/.test(kilobytes) || !isUtf8(below)) {
        return;
      }
      const names = below.toString();
      // '' is the root and '/a/b' two levels below it: a name holds no '/'.
      if (names.split('/').length - 1 === level) {
        onFolder(
          names === '' ? root : stem + names.slice(1),
          Number(kilobytes) * 1024
        );
      }
    };
    // The size of the record in hand, and what `du` has printed since its mark.
    let kilobytes = '';
    let pending: Buffer = Buffer.alloc(0);
    // A `du` that could not start for want of a descriptor has no stdout.
    child.stdout?.on('data', (chunk: Buffer) => {
      pending = Buffer.concat([pending, chunk]);
      for (
        let at = pending.indexOf(mark);
        at !== -1;
        at = pending.indexOf(mark)
      ) {
        // Before a mark: the rest of the record in hand, then the next's size.
        const before = pending.subarray(0, at);
        const end = before.lastIndexOf('\n');
        report(kilobytes, before.subarray(0, end));
        kilobytes = before.subarray(end + 1).toString('latin1');
        pending = pending.subarray(at + mark.length);
      }
    });
    // A `du` that could not start closes too, having printed nothing.
    child.once('close', (exitCode, signal) => {
      clearTimeout(timer);
      const whole = kilobytes !== '' && pending.toString('latin1') === '\n';
      if (whole) {
        report(kilobytes, Buffer.alloc(0));
      } else if (!cut) {
        logWarnOnce(
          'folder-size-du-failed',
          '[Daemon] du ended without totalling the folders it was asked for',
          { errorName: getErrorName(failure), exitCode, signal }
        );
      }
      resolve(whole);
    });
  });
}

/**
 * The one measurer of what folders hold on disk. Calls `onFolder` for each
 * folder exactly `level` levels below `root` (`root` itself at level 0) once
 * its total is whole, and resolves when nothing it started is still running:
 * to true when it ran to its end, to false when `deadline` cut it or it could
 * not start. Past its deadline it starts nothing. A folder it did not finish
 * is never reported, and a folder holding something unreadable is reported at
 * what could be read. It follows no symlink below `root` and never rejects.
 * It is right for an absolute `root` and a `level` of at most 2, where no
 * folder name can spell the mark the `du` arm finds a record by: its callers
 * pass a resolved path and level 0 or 2.
 */
export async function measureFolders(
  root: string,
  level: number,
  deadline: number,
  onFolder: FolderListener
): Promise<boolean> {
  if (Date.now() >= deadline) {
    return false;
  }
  // `du` wherever a cut loses nothing it had totalled. For the root alone it
  // has one record to write, so any `du` will do, and Windows has none. For
  // the folders below, a cut pass keeps those whose records had reached the
  // pipe: GNU `du` writes each as its folder finishes, BSD `du` holds 16 KiB
  // back, so only Linux asks it.
  const byDu =
    level === 0 ? process.platform !== 'win32' : process.platform === 'linux';
  return byDu
    ? measureFoldersWithDu(root, level, deadline, onFolder)
    : sumFolders(root, level, deadline, onFolder).then(
        (total) => total !== undefined,
        (error: unknown) => {
          logWarn('[Daemon] Could not measure a folder', {
            errorName: getErrorName(error),
          });
          return false;
        }
      );
}

/**
 * What a checkout holds on disk, as {@link measureFolders} counts it, or
 * undefined when it was not totalled within the timeout.
 */
export async function getDirectorySizeBytes(
  directoryPath: string
): Promise<number | undefined> {
  let sizeBytes: number | undefined;
  await measureFolders(
    directoryPath,
    0,
    Date.now() + DIRECTORY_SIZE_TIMEOUT_MS,
    (_folderPath, bytes) => {
      sizeBytes = bytes;
    }
  );
  if (sizeBytes === undefined) {
    logWarn('[Daemon] Worktree failed to estimate directory size');
  }
  return sizeBytes;
}

/** The group directory name `getWorktreePath` files `worktreeName` under. */
export function toWorktreeGroupName(worktreeName: string): string {
  return worktreeName.replace(/[^a-zA-Z0-9._-]/g, '-');
}

/**
 * Where a worktree checkout for `repoRoot` belongs: `<root>/<name>/<repo>`.
 * `worktreesRoot` is an already-resolved absolute root, so every caller goes
 * through `resolveWorktreesRoot` and no checkout can land outside the one
 * root whose lifecycle Factory manages.
 */
export function getWorktreePath(
  repoRoot: string,
  worktreeName: string,
  worktreesRoot: string = resolveWorktreesRoot()
): string {
  const repoBasename = path.basename(repoRoot);
  const safeWorktreeName = toWorktreeGroupName(worktreeName);
  if (
    safeWorktreeName.length === 0 ||
    safeWorktreeName === '.' ||
    safeWorktreeName === '..'
  ) {
    throw new MetaError('Invalid worktree name');
  }

  return path.join(worktreesRoot, safeWorktreeName, repoBasename);
}

/**
 * Git for Windows refuses a path past MAX_PATH unless `core.longpaths` is on,
 * and a checkout under the worktrees root sits deeper than its repository, so
 * a path that fits there can pass the limit in the checkout: `git worktree
 * add` fails with "Filename too long". The add gets the setting on its
 * command line, which outranks every config file. Config keeps it on for
 * every later git in the checkout, Factory's, the agent's and the user's
 * own, since one without it reports such a file modified and fails
 * `git add`. Each read names the one file it checks, so a global or system
 * value, which another environment need not share, never stands in for the
 * repository's.
 */
const LONG_PATHS_OVERRIDE = ['-c', 'core.longpaths=true'];
const LONG_PATHS_LOCK = 'factory-longpaths.lock';

/** Whether the one config file `scope` names sets `key` true. */
async function readConfigFlag(
  cwd: string,
  scope: '--local' | '--worktree',
  key: string,
  signal: AbortSignal | undefined
): Promise<boolean> {
  const stdout = await executeStoppableGitCommand(
    ['config', scope, '--type=bool', '--default=false', '--get', key],
    cwd,
    { signal }
  );
  return stdout.trim() === 'true';
}

/**
 * Turns `core.longpaths` on in the file `scope` names unless it holds. The
 * write is never stopped: Windows ends a stopped git with TerminateProcess,
 * which leaves `config.lock` behind and fails every later config write,
 * including the upstream a branch-creating `git worktree add` saves.
 */
async function writeLongPaths(
  cwd: string,
  scope: '--local' | '--worktree',
  signal: AbortSignal | undefined
): Promise<void> {
  if (await readConfigFlag(cwd, scope, 'core.longpaths', signal)) return;
  await executeGitCommand(['config', scope, 'core.longpaths', 'true'], cwd);
}

/**
 * Turns `core.longpaths` on in the config every checkout of `repoRoot`
 * shares. The write runs under a lock in the git directory and reads the
 * value again inside it, so of the launches that find it off, in any
 * process, one writes and the rest read it on: a second write could hold
 * `config.lock` just as another launch's add saves its branch's upstream,
 * and that add would fail.
 *
 * Resolves `true` instead when `extensions.worktreeConfig` is on: git then
 * copies the repository's `config.worktree`, which outranks the shared
 * config, into each new checkout, so the checkout takes its own value
 * after the add.
 */
async function turnOnSharedLongPaths(
  repoRoot: string,
  signal: AbortSignal | undefined
): Promise<boolean> {
  const worktreeConfig = await readConfigFlag(
    repoRoot,
    '--local',
    'extensions.worktreeConfig',
    signal
  );
  if (worktreeConfig) return true;
  if (await readConfigFlag(repoRoot, '--local', 'core.longpaths', signal)) {
    return false;
  }
  const commonDir = await executeStoppableGitCommand(
    ['rev-parse', '--git-common-dir'],
    repoRoot,
    { signal }
  );
  await withFileLock(
    path.join(path.resolve(repoRoot, commonDir.trim()), LONG_PATHS_LOCK),
    async () => await writeLongPaths(repoRoot, '--local', signal),
    { signal }
  );
  return false;
}

/**
 * Runs a long-paths step, warning when it fails: the add has the setting on
 * its command line, so only later gits in the checkout go without it. A stop
 * ends the wait, not the step: a config write already started runs to its
 * end, and the lock the step holds goes only with it.
 */
async function keepLongPaths<T>(
  step: () => Promise<T>,
  signal: AbortSignal | undefined
): Promise<T | undefined> {
  const running = step();
  let onAbort: (() => void) | undefined;
  const stopped = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal?.reason);
    signal?.addEventListener('abort', onAbort, { once: true });
    if (signal?.aborted) onAbort();
  });
  try {
    return await Promise.race([running, stopped]);
  } catch (error) {
    if (signal?.aborted) return undefined;
    // No cause: a git error's message holds the repository's path, and a
    // warning's cause reaches the log whatever the org.
    logWarn('[Daemon] Worktree failed to turn on core.longpaths', {
      errorName: getErrorName(error),
    });
    return undefined;
  } finally {
    if (onAbort) signal?.removeEventListener('abort', onAbort);
    // A step left running after a stop must not surface as an unhandled
    // rejection.
    running.catch(() => undefined);
  }
}

/**
 * Run `git worktree add` with the checkout's `<root>/<group>` directory
 * created up front, removing that directory again when the command fails.
 * Without the removal a failed add leaks the group forever: the cleanup
 * sweeps only ever visit groups that still contain a checkout.
 */
async function addWorktreeAt(
  repoRoot: string,
  worktreePath: string,
  addArgs: string[],
  controls?: WorktreeCheckoutControls,
  /** The branch `addArgs` creates (`-b`), for removal after a stop. */
  newBranch?: string
): Promise<string> {
  const signal = controls?.signal;
  const onWindows = process.platform === 'win32';
  // Ahead of the abort check: a stop that lands while git config runs ends
  // the launch here, not in the add's stop cleanup, which force-removes
  // whatever checkout already sits at the target.
  const checkoutTakesLongPaths =
    onWindows &&
    (await keepLongPaths(
      async () => await turnOnSharedLongPaths(repoRoot, signal),
      signal
    )) === true;
  signal?.throwIfAborted();
  const args = [
    ...(onWindows ? LONG_PATHS_OVERRIDE : []),
    'worktree',
    'add',
    ...addArgs,
  ];
  const groupDir = path.dirname(worktreePath);
  const createdDirectory = !fs.existsSync(worktreePath);
  fs.mkdirSync(groupDir, { recursive: true });
  try {
    if (controls) {
      await executeStoppableGitCommand(args, repoRoot, controls);
    } else {
      await executeGitCommand(args, repoRoot);
    }
    if (checkoutTakesLongPaths) {
      await keepLongPaths(
        async () => await writeLongPaths(worktreePath, '--worktree', signal),
        signal
      );
    }
    // A stop that lands after git exits still stops the checkout, which
    // goes the way of one stopped mid-add.
    signal?.throwIfAborted();
  } catch (error) {
    if (controls?.signal?.aborted) {
      // A stopped add can leave files behind that git never registered.
      if (createdDirectory) {
        try {
          await fs.promises.rm(worktreePath, { recursive: true, force: true });
        } catch (cleanupError) {
          logWarn('[Daemon] Worktree failed to delete a stopped checkout', {
            code: getErrorCode(cleanupError),
            errorName: getErrorName(cleanupError),
            state: 'stopped_checkout_cleanup_failed',
          });
        }
      }
      await discardUnmarkedCheckout(repoRoot, worktreePath, newBranch);
    }
    try {
      // Non-recursive on purpose: ENOTEMPTY means the group holds a sibling
      // checkout (or whatever git left behind) and must survive.
      fs.rmdirSync(groupDir);
    } catch (cleanupError) {
      // Best-effort; the git failure is the error that matters. ENOTEMPTY
      // means git left content (or a sibling exists) and the dir must stay.
      const code = getErrorCode(cleanupError);
      if (code !== 'ENOTEMPTY' && code !== 'ENOENT') {
        logWarn(
          '[Daemon] Worktree failed to remove group dir after add failure',
          {
            code,
            errorName: getErrorName(cleanupError),
            state: 'group_directory_cleanup_failed',
          }
        );
      }
    }
    throw error;
  }
  return formatShellCommand(['git', ...args]);
}

export async function createWorktreeForBranch(
  repoRoot: string,
  branch: string,
  worktreePath: string,
  controls?: WorktreeCheckoutControls
): Promise<CreateWorktreeResult> {
  const command = await addWorktreeAt(
    repoRoot,
    worktreePath,
    [worktreePath, branch],
    controls
  );
  return { worktreePath, branchName: branch, command };
}

/**
 * Whether Git refused `--track` because no remote's fetch refspec maps the
 * start point. An explicit fetch populates a remote-tracking ref without
 * widening that mapping, so in a shallow (single-branch) clone every branch
 * but the cloned one fails this way. Expects Git's untranslated (`LC_ALL=C`)
 * stderr.
 */
export function isUnmappedTrackingStartPointError(stderr: string): boolean {
  return (
    stderr.includes('cannot set up tracking information') &&
    stderr.includes('is not a branch')
  );
}

/**
 * Add `remoteBranch` to `remote`'s fetch mapping so Git can install its
 * remote-tracking ref as an upstream. Meant as the recovery for
 * {@link isUnmappedTrackingStartPointError}, letting Git detect the missing
 * mapping first so existing or custom refspecs stay untouched whenever a
 * checkout succeeds without it.
 */
export async function addRemoteBranchFetchMapping(
  cwd: string,
  remote: string,
  remoteBranch: string
): Promise<void> {
  await executeGitCommand(
    ['remote', 'set-branches', '--add', '--', remote, remoteBranch],
    cwd
  );
}

/**
 * Create a local tracking branch from a remote-tracking ref and check it out
 * directly in a new worktree, leaving the parent checkout untouched.
 */
export async function createWorktreeForRemoteBranch(
  repoRoot: string,
  branch: string,
  worktreePath: string,
  startRef: string,
  controls?: WorktreeCheckoutControls
): Promise<CreateWorktreeResult> {
  const addArgs = ['-b', branch, '--track', worktreePath, startRef];
  let command: string;
  try {
    command = await addWorktreeAt(
      repoRoot,
      worktreePath,
      addArgs,
      controls,
      branch
    );
  } catch (error) {
    const stderr = getErrorOutput(
      error instanceof Error ? error.cause : undefined,
      'stderr'
    );
    if (!isUnmappedTrackingStartPointError(stderr)) {
      throw error;
    }

    const remotes = (await executeGitCommand(['remote'], repoRoot)).split('\n');
    const remote = remotes
      .filter((name) => name && startRef.startsWith(`refs/remotes/${name}/`))
      .sort((a, b) => b.length - a.length)[0];
    if (!remote) {
      throw error;
    }
    const remoteBranch = startRef.slice(`refs/remotes/${remote}/`.length);
    logWarn(
      '[Daemon] Worktree adding missing fetch mapping before retrying checkout',
      {
        errorName: getErrorName(error),
      }
    );
    await addRemoteBranchFetchMapping(repoRoot, remote, remoteBranch);
    command = await addWorktreeAt(
      repoRoot,
      worktreePath,
      addArgs,
      controls,
      branch
    );
  }
  return { worktreePath, branchName: branch, command };
}

export async function createWorktreeWithNewBranch(
  repoRoot: string,
  branch: string,
  worktreePath: string,
  controls?: WorktreeCheckoutControls
): Promise<CreateWorktreeResult> {
  const command = await addWorktreeAt(
    repoRoot,
    worktreePath,
    ['-b', branch, worktreePath, 'HEAD'],
    controls,
    branch
  );
  return { worktreePath, branchName: branch, command };
}

/**
 * Create a worktree with a new branch based off an explicit start ref
 * (e.g. `refs/heads/main`). Used by the selected-base worktree flow to
 * always create a copy of the base branch, leaving the base branch
 * available wherever it is already checked out.
 */
export async function createWorktreeWithNewBranchFromRef(
  repoRoot: string,
  branch: string,
  worktreePath: string,
  startRef: string,
  controls?: WorktreeCheckoutControls
): Promise<CreateWorktreeResult> {
  const command = await addWorktreeAt(
    repoRoot,
    worktreePath,
    [
      '-b',
      branch,
      // The start ref may be a remote-tracking ref (a branch copy cut from
      // freshly fetched origin state), which git would otherwise adopt as the
      // new branch's upstream. The copy is a new line of work, not a checkout
      // of its base, so it must not inherit the base's remote counterpart.
      '--no-track',
      worktreePath,
      startRef,
    ],
    controls,
    branch
  );
  return { worktreePath, branchName: branch, command };
}

/**
 * Validate that a string is a well-formed git ref name using
 * `git check-ref-format`. Uses argv-based execution (no shell).
 * Throws a MetaError if the ref is invalid.
 */
export async function validateGitRef(
  ref: string,
  repoRoot?: string
): Promise<void> {
  await executeGitCommand(['check-ref-format', '--branch', ref], repoRoot);
}

/**
 * Sanitize a string for use as part of a git branch name. Replaces
 * characters that are invalid in git ref names with hyphens and
 * collapses consecutive hyphens.
 */
export function sanitizeBranchNamePart(input: string): string {
  return (
    input
      .replace(/[^a-zA-Z0-9._-]/g, '-')
      .replace(/\.lock$/i, '')
      // Git rejects any `..` sequence and any leading or trailing dot, so
      // runs of dots collapse in one pass: replacing pairs left to right
      // leaves `...` as `..`, which git still rejects.
      .replace(/\.{2,}/g, '.')
      .replace(/-+/g, '-')
      .replace(/^[-.]+|[-.]+$/g, '')
      .toLowerCase()
  );
}

/**
 * Whether a caller-supplied start ref resolves to a commit in the repository.
 * Accepts anything commit-ish (`refs/heads/x`, `refs/remotes/origin/x`, a
 * SHA); `--end-of-options` keeps a ref that starts with `-` from being read
 * as a git option. Argv-based execution (no shell).
 */
export async function commitishExists(
  repoRoot: string,
  ref: string
): Promise<boolean> {
  const code = await gitExitCode(
    ['rev-parse', '--verify', '--quiet', '--end-of-options', `${ref}^{commit}`],
    repoRoot
  );
  return code === 0;
}

export async function getCurrentBranch(repoRoot?: string): Promise<string> {
  return executeGitCommand(['rev-parse', '--abbrev-ref', 'HEAD'], repoRoot);
}

/**
 * Rename a local branch in `repoRoot`. Git rewrites the `HEAD` of a linked
 * worktree that has the branch checked out, so a session running in that
 * worktree carries on with its working tree and untracked files untouched.
 */
export async function renameBranch(
  repoRoot: string,
  fromBranch: string,
  toBranch: string
): Promise<void> {
  await executeGitCommand(
    ['branch', '-m', '--', fromBranch, toBranch],
    repoRoot
  );
}

/**
 * Whether `branch` holds commits that no other local branch and no
 * remote-tracking ref does — that is, whether anything has been committed on it
 * since it was cut. Remote refs are excluded so a branch whose commits were
 * pushed still reads as "nothing of its own"; callers that must not touch a
 * published branch pair this with {@link isBranchPublished}.
 */
export async function branchHasOwnCommits(
  repoRoot: string,
  branch: string
): Promise<boolean> {
  const output = await executeGitCommand(
    [
      'rev-list',
      '--count',
      branch,
      '--not',
      // Applies to the `--branches` that follows it, so the branch itself does
      // not exclude its own commits and make every branch look empty.
      `--exclude=${branch}`,
      '--branches',
      '--remotes',
    ],
    repoRoot
  );
  const count = Number.parseInt(output, 10);
  // An unparseable count means git told us something we did not expect; report
  // the branch as holding work, which is the answer that changes nothing.
  return Number.isSafeInteger(count) ? count > 0 : true;
}

/**
 * Whether `branch` exists on a remote: it tracks an upstream, or a
 * remote-tracking ref of the same name is present. Renaming such a branch
 * leaves its remote counterpart behind under the old name, so it is off limits.
 */
export async function isBranchPublished(
  repoRoot: string,
  branch: string
): Promise<boolean> {
  const hasUpstream = await gitExitCode(
    ['rev-parse', '--verify', '--quiet', `${branch}@{upstream}`],
    repoRoot
  );
  if (hasUpstream === 0) {
    return true;
  }
  const remoteRefs = await executeGitCommand(
    ['for-each-ref', '--format=%(refname)', `refs/remotes/*/${branch}`],
    repoRoot
  );
  return remoteRefs.length > 0;
}

/** Trunk names to fall back on when the remote publishes no `origin/HEAD`. */
const DEFAULT_BRANCH_FALLBACKS = ['main', 'master', 'develop', 'dev'];

/** The branch `origin/HEAD` points at, when the remote publishes one. */
export async function getRemoteDefaultBranch(
  repoRoot: string
): Promise<string | undefined> {
  // Probe by exit code first: a repository with no published `origin/HEAD`
  // is the routine case, not an error worth a throw/catch or a log line.
  const code = await gitExitCode(
    ['symbolic-ref', '--quiet', 'refs/remotes/origin/HEAD'],
    repoRoot
  );
  if (code !== 0) {
    // No remote HEAD published; a caller falls back to a conventional trunk.
    return undefined;
  }
  const remoteHead = await executeGitCommand(
    ['symbolic-ref', '--short', 'refs/remotes/origin/HEAD'],
    repoRoot
  );
  return remoteHead.replace(/^origin\//, '') || undefined;
}

/** Every local branch name, in the order git lists refs. */
async function listLocalBranches(repoRoot: string): Promise<string[]> {
  const output = await executeGitCommand(
    ['for-each-ref', '--format=%(refname:short)', 'refs/heads'],
    repoRoot
  );
  return output
    .split('\n')
    .map((branch) => branch.trim())
    .filter(Boolean);
}

/**
 * The repository's default branch, chosen from branches that are already known
 * to exist: `remoteDefaultBranch` when the remote published one and it is held
 * locally, else the first conventional trunk among `branches`.
 *
 * Only local branches qualify, because every caller uses the answer to reason
 * about a branch it can check out. Taking the candidates as an argument keeps
 * the existence test in memory: a caller that has listed the branches already
 * spends nothing here, rather than a `git rev-parse` per candidate.
 */
export function pickDefaultBranch(
  branches: string[],
  remoteDefaultBranch: string | undefined
): string | undefined {
  const local = new Set(branches);
  return [
    ...(remoteDefaultBranch ? [remoteDefaultBranch] : []),
    ...DEFAULT_BRANCH_FALLBACKS,
  ].find((candidate) => local.has(candidate));
}

/** Resolve the repository's default branch from its remote and local branches. */
export async function getDefaultBranch(
  repoRoot: string
): Promise<string | undefined> {
  const [remoteDefault, branches] = await Promise.all([
    getRemoteDefaultBranch(repoRoot),
    listLocalBranches(repoRoot),
  ]);
  return pickDefaultBranch(branches, remoteDefault);
}

/**
 * The options that have git read the checkout at `worktreePath`. `gitDir` is
 * as for {@link getWorktreeStatusEntries}.
 */
export function checkoutGitOptions(
  worktreePath: string,
  gitDir?: string
): string[] {
  return [
    '-C',
    worktreePath,
    ...(gitDir === undefined
      ? []
      : ['--git-dir', gitDir, '--work-tree', worktreePath]),
  ];
}

/**
 * What `git status` lists in the checkout at `worktreePath`, read from the
 * work tree as it is now: an unattended removal deletes a checkout this
 * reads as clean. Untracked files are listed, a new directory as one entry,
 * whatever `status.showUntrackedFiles` says and whatever an untracked cache
 * holds. The mode does not reach the status git runs inside a submodule,
 * which takes it from configuration: an untracked file there stays hidden
 * under a `no` that status reads. `gitDir` names the checkout's Git
 * directory for one that is off the path Git knows it at, where its own
 * `.git` need not lead there: a relative pointer does not.
 */
export async function getWorktreeStatusEntries(
  worktreePath: string,
  gitDir?: string
): Promise<WorktreeStatusEntries> {
  // `-z` output is NUL-separated and unquoted, so paths with special
  // characters compare byte-for-byte against stored snapshot entries. The
  // untrimmed output matters: trimming would eat the leading space of a
  // first ` M <path>` entry.
  // A checkout off its path is read where it is and whole: an inherited
  // GIT_WORK_TREE names another checkout, and `diff.ignoreSubmodules` hides
  // a submodule's work, which `git worktree remove` refuses to delete.
  const output = await executeGitCommandRaw([
    ...checkoutGitOptions(worktreePath, gitDir),
    // Git's untracked cache answers from the directory timestamps it
    // recorded, in whichever mode last filled it, so it misses a file
    // written without moving them. Status is told not to use it, and when
    // it refreshes the index it writes it without one.
    '-c',
    'core.untrackedCache=false',
    'status',
    '--porcelain',
    '-z',
    // The mode a setup-output snapshot is written and read in, so the two
    // readings name the same entries.
    '--untracked-files=normal',
    ...(gitDir === undefined ? [] : ['--ignore-submodules=none']),
  ]);
  const tracked: string[] = [];
  const untracked: string[] = [];
  const segments = output.split('\0');
  let skipSource = false;
  for (const segment of segments) {
    if (skipSource) {
      skipSource = false;
      continue;
    }
    if (segment.length === 0) {
      continue;
    }
    const status = segment.slice(0, 2);
    const entryPath = segment.slice(3);
    if (status === '??') {
      untracked.push(entryPath);
      continue;
    }
    tracked.push(entryPath);
    // Renames and copies carry the source path as an extra NUL-separated
    // segment, which is not a status entry of its own.
    if (status.includes('R') || status.includes('C')) {
      skipSource = true;
    }
  }
  return { tracked, untracked };
}

const SETUP_OUTPUT_SNAPSHOT_FILENAME = 'factory-setup-output.json';
const SETUP_OUTPUT_FINGERPRINT_CONTENT_BUDGET = 1024 * 1024;

function fingerprintSetupOutputEntry(
  worktreePath: string,
  entry: string
): string {
  const rootPath = path.resolve(worktreePath);
  const entryPath = path.resolve(rootPath, entry);
  if (!isPathEqualOrDescendant(entryPath, rootPath)) {
    throw new MetaError('Setup output entry is outside the worktree');
  }

  const hash = crypto.createHash('sha256');
  let remainingContentBytes = SETUP_OUTPUT_FINGERPRINT_CONTENT_BUDGET;
  const visit = (currentPath: string, relativePath: string): void => {
    const stats = fs.lstatSync(currentPath);
    hash.update(
      [
        relativePath,
        stats.dev,
        stats.ino,
        stats.mode,
        stats.size,
        stats.mtimeMs,
        stats.ctimeMs,
      ].join('\0')
    );
    if (stats.isSymbolicLink()) {
      hash.update(`symlink\0${fs.readlinkSync(currentPath)}\0`);
      return;
    }
    if (stats.isDirectory()) {
      hash.update('directory\0');
      const names = fs.readdirSync(currentPath).sort();
      for (const name of names) {
        visit(
          path.join(currentPath, name),
          path.posix.join(relativePath, name)
        );
      }
      return;
    }
    if (stats.isFile()) {
      hash.update('file\0');
      if (stats.size <= remainingContentBytes) {
        hash.update(fs.readFileSync(currentPath));
        remainingContentBytes -= stats.size;
      }
      return;
    }
    hash.update(`special\0${stats.rdev}\0${stats.size}\0`);
  };

  visit(entryPath, entry);
  return hash.digest('hex');
}

/**
 * The snapshot lives in the checkout's private git dir
 * (`<repoRoot>/.git/worktrees/<name>`): invisible to `git status`, survives
 * daemon restarts, and is deleted together with the checkout.
 */
async function resolveSetupOutputSnapshotPath(
  worktreePath: string,
  gitDir?: string
): Promise<string> {
  return path.join(
    gitDir ??
      (await executeGitCommand([
        '-C',
        worktreePath,
        'rev-parse',
        '--absolute-git-dir',
      ])),
    SETUP_OUTPUT_SNAPSHOT_FILENAME
  );
}

/** The commit a checkout has checked out, or undefined when git would not say. */
async function readHeadSha(worktreePath: string): Promise<string | undefined> {
  try {
    return (
      (await executeGitCommand(['-C', worktreePath, 'rev-parse', 'HEAD'])) ||
      undefined
    );
  } catch (error) {
    // An unborn branch has no HEAD to record, which leaves the checkout
    // without a reference rather than failing the write it belongs to.
    logWarn('[Daemon] Failed to read worktree HEAD commit', {
      reason: 'worktree_head_read_failed',
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
    return undefined;
  }
}

type SetupOutputSnapshotRead =
  | {
      state: WorktreeCreationSnapshotState.Present;
      snapshot: SetupOutputSnapshot;
    }
  | {
      state: Exclude<
        WorktreeCreationSnapshotState,
        WorktreeCreationSnapshotState.Present
      >;
      snapshot?: undefined;
    };

async function inspectSetupOutputSnapshotFile(
  snapshotPath: string
): Promise<SetupOutputSnapshotRead> {
  let raw: string;
  try {
    raw = fs.readFileSync(snapshotPath, 'utf8');
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return { state: WorktreeCreationSnapshotState.Missing };
    }
    logWarn('[Daemon] Worktree failed to read setup output snapshot', {
      reason: 'setup_output_snapshot_read_failed',
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
    return { state: WorktreeCreationSnapshotState.Unreadable };
  }

  // Callers treat a malformed snapshot as no snapshot, which errs toward
  // preserving the worktree.
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(raw);
  } catch (error) {
    logWarn(
      '[Daemon] Worktree ignoring setup output snapshot with invalid JSON',
      {
        reason: 'setup_output_snapshot_json_invalid',
        errorName: getErrorName(error),
      }
    );
    return { state: WorktreeCreationSnapshotState.Invalid };
  }
  const parsed = SetupOutputSnapshotSchema.safeParse(parsedJson);
  if (!parsed.success) {
    logWarn(
      '[Daemon] Worktree ignoring setup output snapshot with invalid schema',
      {
        reason: 'setup_output_snapshot_schema_invalid',
      }
    );
    return { state: WorktreeCreationSnapshotState.Invalid };
  }
  return {
    state: WorktreeCreationSnapshotState.Present,
    snapshot: parsed.data,
  };
}

async function readSetupOutputSnapshot(
  worktreePath: string,
  gitDir?: string
): Promise<SetupOutputSnapshot | undefined> {
  return (
    await inspectSetupOutputSnapshotFile(
      await resolveSetupOutputSnapshotPath(worktreePath, gitDir)
    )
  ).snapshot;
}

async function writeSetupOutputSnapshotFile(
  worktreePath: string,
  snapshot: SetupOutputSnapshot
): Promise<void> {
  await writeFileAtomic(
    await resolveSetupOutputSnapshotPath(worktreePath),
    `${JSON.stringify(snapshot)}\n`,
    { encoding: 'utf8' }
  );
}

/** Snapshot setup output and, unless adopting a branch, its HEAD baseline. */
export async function writeSetupOutputSnapshot(
  worktreePath: string,
  untracked: string[],
  { recordHead }: { recordHead?: boolean } = {}
): Promise<void> {
  let shouldRecordHead = recordHead;
  if (shouldRecordHead === undefined) {
    // An unreadable or malformed snapshot already degrades to `undefined`
    // inside `readSetupOutputSnapshot`, which records a fresh baseline here; a
    // failure to resolve the snapshot path would surface from the write below
    // regardless, so nothing is caught on this read.
    const existing = await readSetupOutputSnapshot(worktreePath);
    shouldRecordHead = existing === undefined || existing.headSha !== undefined;
  }
  const headSha = shouldRecordHead
    ? await readHeadSha(worktreePath)
    : undefined;
  const snapshot: SetupOutputSnapshot = {
    entries: untracked.map((entry) => ({
      path: entry,
      fingerprint: fingerprintSetupOutputEntry(worktreePath, entry),
    })),
    createdAt: new Date().toISOString(),
    ...(headSha ? { headSha } : {}),
  };
  await writeSetupOutputSnapshotFile(worktreePath, snapshot);
}

/**
 * Mark a newly created ephemeral checkout as fully set up. No snapshot is
 * created or repaired here: when the creation snapshot is absent or invalid,
 * recovery must preserve the checkout instead of manufacturing provenance.
 */
export async function markEphemeralWorktreeSetupCompleted(
  worktreePath: string
): Promise<boolean> {
  const snapshot = await readSetupOutputSnapshot(worktreePath);
  if (!snapshot) {
    return false;
  }
  await writeSetupOutputSnapshotFile(worktreePath, {
    ...snapshot,
    lifecycle: WorktreeLifecycle.Ephemeral,
    setupCompletedAt: new Date().toISOString(),
  });
  return true;
}

/** Read a completed ephemeral setup receipt, or nothing for legacy state. */
export async function readEphemeralWorktreeSetupReceipt(
  worktreePath: string
): Promise<EphemeralWorktreeSetupReceipt | undefined> {
  const snapshot = await readSetupOutputSnapshot(worktreePath);
  if (
    snapshot?.lifecycle !== WorktreeLifecycle.Ephemeral ||
    !snapshot.setupCompletedAt
  ) {
    return undefined;
  }
  return { setupCompletedAt: snapshot.setupCompletedAt };
}

/** Best-effort baseline for a new checkout before user work begins. */
export async function writeWorktreeCreationSnapshot(
  worktreePath: string,
  { recordHead = true }: { recordHead?: boolean } = {}
): Promise<void> {
  try {
    const { untracked } = await getWorktreeStatusEntries(worktreePath);
    await writeSetupOutputSnapshot(worktreePath, untracked, { recordHead });
  } catch (error) {
    logWarn('[Daemon] Failed to snapshot the new worktree', {
      reason: 'worktree_creation_snapshot_failed',
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
  }
}

/**
 * Snapshot-aware uncommitted-work check: untracked entries recorded by
 * `writeSetupOutputSnapshot` do not count as user work, so a worktree whose
 * only dirt is what its setup script wrote can still be reclaimed. Without a
 * snapshot every dirty entry counts as user work.
 *
 * The entries are returned alongside the verdict so the deletion dialog can
 * report the same reading the cleanup passes decide on, rather than counting
 * `git status` lines itself and naming setup output as work at risk.
 *
 * `gitDir` is as for {@link getWorktreeStatusEntries}: with it, nothing is
 * read through the checkout's `.git`.
 */
export async function getWorktreeUserWorkState(
  worktreePath: string,
  gitDir?: string
): Promise<WorktreeUserWorkState> {
  const { tracked, untracked } = await getWorktreeStatusEntries(
    worktreePath,
    gitDir
  );
  // Nothing untracked leaves the snapshot with nothing to excuse, so it is
  // not read at all.
  const snapshot =
    untracked.length > 0
      ? await readSetupOutputSnapshot(worktreePath, gitDir)
      : undefined;
  const snapshotEntries = new Map(
    snapshot?.entries.map((entry) => [entry.path, entry.fingerprint]) ?? []
  );
  const userUntracked: string[] = [];
  for (const entry of untracked) {
    const expectedFingerprint = snapshotEntries.get(entry);
    if (!expectedFingerprint) {
      userUntracked.push(entry);
      continue;
    }
    try {
      if (
        fingerprintSetupOutputEntry(worktreePath, entry) !== expectedFingerprint
      ) {
        userUntracked.push(entry);
      }
    } catch (error) {
      // A concurrent or unreadable entry cannot be proved to be unchanged
      // setup output, so preserve it as user work.
      logWarn('[Daemon] Worktree could not verify setup output fingerprint', {
        reason: 'setup_output_fingerprint_failed',
        code: getErrorCode(error),
        errorName: getErrorName(error),
      });
      userUntracked.push(entry);
    }
  }
  return {
    tracked,
    userUntracked,
    hasUserWork: tracked.length > 0 || userUntracked.length > 0,
  };
}

function fingerprintChangedEntry(worktreePath: string, entry: string): string {
  try {
    fs.lstatSync(path.resolve(worktreePath, entry));
  } catch (error) {
    // A deleted tracked file is a change with nothing left on disk to read.
    if (getErrorCode(error) === 'ENOENT') {
      return 'missing';
    }
    throw error;
  }
  // Only the entry itself may be missing. Anything beneath it that vanishes
  // mid-scan leaves the reading incomplete, so that fails instead.
  return fingerprintSetupOutputEntry(worktreePath, entry);
}

/**
 * A digest of every change `git status` reports in a checkout, each entry
 * fingerprinted the way setup output is, plus the blobs staged for them and
 * the commit checked out. Two readings differ whenever anything was written in
 * between, including another write to a path that had already changed, a
 * change staged without touching the working tree, or a commit that left
 * nothing changed behind it, so a caller can tell whether a checkout it
 * inspected earlier has been touched since.
 */
export async function readWorktreeChangesFingerprint(
  worktreePath: string
): Promise<string> {
  const [{ tracked, untracked }, staged, head] = await Promise.all([
    getWorktreeStatusEntries(worktreePath),
    executeGitCommandRaw([
      '-C',
      worktreePath,
      'diff',
      '--cached',
      '--raw',
      '--no-abbrev',
      '--no-renames',
      '-z',
    ]),
    readHeadSha(worktreePath),
  ]);
  const hash = crypto.createHash('sha256');
  hash.update(`head\0${head ?? ''}\0`);
  hash.update(`staged\0${staged}\0`);
  for (const entry of tracked) {
    hash.update(
      `tracked\0${entry}\0${fingerprintChangedEntry(worktreePath, entry)}\0`
    );
  }
  for (const entry of untracked) {
    hash.update(
      `untracked\0${entry}\0${fingerprintChangedEntry(worktreePath, entry)}\0`
    );
  }
  return hash.digest('hex');
}

/** Count commits on HEAD that none of `exclusions` reach. */
async function countHeadCommitsExcluding(
  worktreePath: string,
  exclusions: string[]
): Promise<number | undefined> {
  const output = await executeGitCommand([
    '-C',
    worktreePath,
    'rev-list',
    '--count',
    'HEAD',
    '--not',
    ...exclusions,
  ]);
  const count = Number.parseInt(output, 10);
  return Number.isNaN(count) ? undefined : count;
}

/**
 * Count commits beyond a ref that no remote has, or return nothing when the
 * ref cannot resolve.
 */
async function countCommitsSince(
  worktreePath: string,
  ref: string
): Promise<number | undefined> {
  // Probe both ends by exit code before counting: an unknown or
  // garbage-collected reference (and an unborn HEAD) is the expected failure,
  // which the caller answers by trying the next reference, not an error.
  for (const probe of [ref, 'HEAD']) {
    if (!(await commitishExists(worktreePath, probe))) {
      return undefined;
    }
  }
  // A branch rebased onto a newer base, or stacked on another pushed branch,
  // holds commits `ref` does not reach but some remote branch does. Those are
  // published, so they are not work the checkout alone holds.
  return await countHeadCommitsExcluding(worktreePath, [ref, '--remotes']);
}

/**
 * Count the commits on HEAD beyond the first resolvable merged head, upstream,
 * setup, or base reference that no remote-tracking ref reaches. With none of
 * those references resolvable, count against the remote-tracking refs alone.
 * A zero count means no unpublished commits beyond that accepted baseline;
 * setup snapshot ancestors are part of the baseline, even if never pushed.
 * Nothing is returned when HEAD itself cannot be read.
 */
export async function countWorktreeLocalCommits({
  baseRef,
  mergedHeadSha,
  upstreamRef,
  worktreePath,
}: {
  baseRef?: string;
  /**
   * The head commit of the branch's merged pull request. A squash merge
   * shares no ancestry with the branch, and the remote branch is often
   * deleted after it, so only this commit shows which commits the merge took.
   */
  mergedHeadSha?: string;
  upstreamRef?: string;
  worktreePath: string;
}): Promise<number | undefined> {
  let snapshotHeadSha: string | undefined;
  try {
    snapshotHeadSha = (await readSetupOutputSnapshot(worktreePath))?.headSha;
  } catch (error) {
    logWarn('[Daemon] Worktree failed to read the setup snapshot commit', {
      reason: 'setup_snapshot_commit_read_failed',
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
  }

  for (const ref of [mergedHeadSha, upstreamRef, snapshotHeadSha, baseRef]) {
    if (!ref) continue;

    const count = await countCommitsSince(worktreePath, ref);
    if (count !== undefined) return count;
  }
  if (!(await commitishExists(worktreePath, 'HEAD'))) {
    return undefined;
  }
  return await countHeadCommitsExcluding(worktreePath, ['--remotes']);
}

export function isInWorktree(dir?: string): boolean {
  const resolvedDir = dir ?? process.cwd();
  const gitPath = path.join(resolvedDir, '.git');
  const st = fs.statSync(gitPath, { throwIfNoEntry: false });
  if (!st || !st.isFile()) return false;
  const content = fs.readFileSync(gitPath, 'utf8').trim();
  return content.includes('/worktrees/');
}

/**
 * Parse the `gitdir: <path>` pointer a linked worktree's `.git` file holds.
 * The pointer is relative to the worktree checkout when not absolute, and
 * it is everything after the label: Git writes a path whole, line breaks
 * included.
 */
function parseGitdirPointer(
  contents: string,
  worktreePath: string
): { gitdir: string; resolvedGitdir: string } | undefined {
  const label = 'gitdir:';
  const gitdir = contents.startsWith(label)
    ? contents.slice(label.length).trim()
    : '';
  if (!gitdir) {
    return undefined;
  }
  return {
    gitdir,
    resolvedGitdir: path.isAbsolute(gitdir)
      ? gitdir
      : path.resolve(worktreePath, gitdir),
  };
}

/**
 * The `.git` file that `contents`, a registration's `gitdir` file, names,
 * as {@link hasRegisteredBackLink} reads it.
 */
function resolveBackLink(adminDir: string, contents: string): string {
  const backLink = contents.trim();
  return path.isAbsolute(backLink)
    ? backLink
    : path.resolve(adminDir, backLink);
}

/**
 * The checkout that `contents`, a registration's `gitdir` file, names, as
 * {@link hasRegisteredCheckout} reads it: the directory of that `.git` file.
 */
function resolveRegisteredCheckout(adminDir: string, contents: string): string {
  return path.dirname(path.resolve(adminDir, contents.trim()));
}

/**
 * True when the per-worktree git dir's `gitdir` file names this checkout's
 * `.git`. Git writes its own spelling of the path there (on Windows the
 * long name of a directory the caller reached by its 8.3 short name), so
 * the two are compared as entries of their directories, each directory in
 * the one spelling the platform gives it. Neither `.git` name is followed
 * for that: a link there is not the entry it leads to.
 */
function hasRegisteredBackLink(
  resolvedGitdir: string,
  expectedGitFile: string
): boolean {
  const backLinkPath = path.join(resolvedGitdir, 'gitdir');
  if (!fs.existsSync(backLinkPath)) return false;
  const resolvedBackLink = resolveBackLink(
    resolvedGitdir,
    fs.readFileSync(backLinkPath, 'utf8')
  );
  if (!fs.existsSync(resolvedBackLink)) return false;
  const entry = (gitFile: string): string =>
    path.join(
      canonicalizePathForComparison(path.dirname(gitFile)),
      path.basename(gitFile)
    );
  return entry(resolvedBackLink) === entry(expectedGitFile);
}

export function getMainRepoRoot(worktreePath: string): string {
  const gitPath = path.join(worktreePath, '.git');

  let content: string;
  try {
    content = fs.readFileSync(gitPath, 'utf8').trim();
  } catch (error) {
    throw new MetaError(
      `Failed to read .git file in worktree: ${worktreePath}`,
      { cause: error }
    );
  }

  const pointer = parseGitdirPointer(content, worktreePath);
  if (!pointer) {
    throw new MetaError('Invalid .git file format in worktree:', {
      path: worktreePath,
    });
  }

  // The `.git` pointer is plain text an untrusted folder can ship, or a
  // link to a registered checkout's, and folder trust resolves through
  // this function: honouring the pointer verbatim would let any directory
  // claim a trusted repository as its root and skip the trust prompt. git
  // registers every linked worktree bidirectionally, so only a
  // per-worktree git dir whose `gitdir` file names the `.git` this
  // directory itself holds is followed.
  if (!hasRegisteredBackLink(pointer.resolvedGitdir, gitPath)) {
    throw new MetaError(
      'Worktree gitdir pointer is not registered to this checkout',
      { path: worktreePath, directory: pointer.gitdir }
    );
  }

  const { gitdir } = pointer;
  let current = pointer.resolvedGitdir;
  while (true) {
    const parent = path.dirname(current);
    if (path.basename(current) === '.git' && fs.existsSync(current)) {
      return parent;
    }
    if (parent === current) {
      throw new MetaError(
        `Could not resolve main repo root from worktree: ${worktreePath} (gitdir: ${gitdir})`,
        { path: worktreePath, directory: gitdir }
      );
    }
    current = parent;
  }
}

// Strings are resolved roots; numbers are when a lookup last found no root.
const repoRootCache = new Map<string, string | number>();
const checkoutRootCache = new Map<string, string | number>();

// On Windows a stat of an unreachable network share or disconnected drive can
// block for tens of seconds, and the failure is not a stable "no root" answer
// worth caching for the process lifetime. Shared by both caches above so a
// folder found unreachable by one resolver is skipped by every caller.
const unreachableRootRetryAt = new Map<string, number>();
// One filesystem lookup per folder at a time: an abandoned lookup can keep
// hanging on a worker thread long after its caller stopped waiting. Keyed by
// folder and whether the caller treats it as a managed checkout, because a
// missing folder resolves differently in the two cases.
const checkoutRootLookupsInFlight = new Map<
  string,
  Promise<string | undefined>
>();

function isMarkedUnreachable(cwd: string): boolean {
  const retryAt = unreachableRootRetryAt.get(cwd);
  if (retryAt === undefined) return false;
  if (Date.now() < retryAt) return true;
  unreachableRootRetryAt.delete(cwd);
  return false;
}

function markUnreachable(cwd: string): void {
  unreachableRootRetryAt.set(cwd, Date.now() + UNREACHABLE_ROOT_RETRY_MS);
}

function clearUnreachable(cwd: string): void {
  unreachableRootRetryAt.delete(cwd);
}

export function normalizeWorktreePath(dir: string): string {
  const resolved = path.resolve(dir);
  return process.platform === 'darwin' || process.platform === 'win32'
    ? resolved.toLowerCase()
    : resolved;
}

/**
 * Whether `dir` lives under the Factory-managed worktrees root. Answers from
 * the path alone so it still holds once the checkout has been removed, which
 * is exactly when the git-based checks stop working.
 */
export function isFactoryManagedWorktreePath(
  dir: string,
  worktreesRoot: string = resolveWorktreesRoot()
): boolean {
  const normalizedDir = normalizeWorktreePath(dir);
  const normalizedRoot = normalizeWorktreePath(worktreesRoot);
  // The root itself is not a worktree checkout, so equality does not count.
  return (
    normalizedDir !== normalizedRoot &&
    isPathEqualOrDescendant(normalizedDir, normalizedRoot)
  );
}

type CachedRootRead =
  | { settled: true; root: string | undefined }
  | { settled: false };

function readCachedRoot({
  cache,
  cwd,
  retryUnresolvedAfterMs = Number.POSITIVE_INFINITY,
  ignoreUnreachableMark = false,
}: {
  cache: Map<string, string | number>;
  cwd: string;
  retryUnresolvedAfterMs?: number;
  ignoreUnreachableMark?: boolean;
}): CachedRootRead {
  const cached = cache.get(cwd);
  if (typeof cached === 'string') return { settled: true, root: cached };
  if (cached !== undefined && Date.now() - cached < retryUnresolvedAfterMs) {
    return { settled: true, root: undefined };
  }
  if (!ignoreUnreachableMark && isMarkedUnreachable(cwd)) {
    return { settled: true, root: undefined };
  }
  return { settled: false };
}

/**
 * Applies the caching rules shared by the sync and async resolvers once the
 * filesystem has answered for `cwd`.
 */
function settleRootLookup({
  cache,
  caller,
  cwd,
  cwdExists,
  discovery,
  rootFromGitRoot,
}: {
  cache: Map<string, string | number>;
  caller: string;
  cwd: string;
  cwdExists: boolean;
  discovery: GitRootDiscoveryResult;
  rootFromGitRoot: (gitRoot: string) => string;
}): string | undefined {
  if (!discovery.authoritative) {
    logWarn('[Daemon] Git root discovery was incomplete', {
      caller,
      errorMessage: discovery.errorMessage,
      cause: discovery.error,
    });
  }

  let resolved: string | null = null;
  try {
    if (discovery.gitRoot) {
      resolved = rootFromGitRoot(discovery.gitRoot);
    }
  } catch (error) {
    // Cache the failure so we log at most once per cwd; sidebar/registry
    // will treat this cwd as non-repo and group by cwd directly.
    logWarn('[Daemon] Failed to resolve repo root', {
      caller,
      cwd,
      cause: error,
    });
    resolved = null;
  }

  if (discovery.gitRoot === null && !discovery.authoritative) {
    // A walk that found no root because a stat failed unexpectedly (EUNKNOWN,
    // ETIMEDOUT, EIO, EACCES) is likely on an unreachable folder rather than
    // outside a repository. The next lookup can hang just like this one did,
    // and the answer can change once the folder is reachable again, so it is
    // skipped for a while instead of cached for the process lifetime.
    markUnreachable(cwd);
  } else if (cwdExists || resolved !== null) {
    cache.set(cwd, resolved ?? Date.now());
  }
  if (discovery.authoritative) {
    // Every stat answered, so the folder is reachable: a mark left by this
    // lookup's own timeout must not keep the answer from the other resolver,
    // or from a managed checkout, which is checked for the mark first.
    clearUnreachable(cwd);
  }
  return resolved ?? undefined;
}

/**
 * Shared body of the root resolvers below.
 *
 * Results are cached per `cwd`, which turns this from a filesystem walk into a
 * single Map lookup after the first resolution. Roots don't change for the
 * lifetime of the daemon process, so an unresolved `cwd` stays unresolved
 * unless a caller asks to retry it after `retryUnresolvedAfterMs`. A `cwd`
 * marked unreachable is skipped until {@link UNREACHABLE_ROOT_RETRY_MS} passes.
 */
function resolveCachedRoot({
  cache,
  caller,
  cwd,
  allowMissingCwd = false,
  retryUnresolvedAfterMs,
  rootFromGitRoot,
}: {
  cache: Map<string, string | number>;
  caller: string;
  cwd: string;
  allowMissingCwd?: boolean;
  retryUnresolvedAfterMs?: number;
  rootFromGitRoot: (gitRoot: string) => string;
}): string | undefined {
  const cached = readCachedRoot({ cache, cwd, retryUnresolvedAfterMs });
  if (cached.settled) return cached.root;

  const cwdExists = fs.existsSync(cwd);
  // A removed worktree would otherwise walk every parent up to `/` looking for
  // a `.git`, logging a warning per level, and the negative result must not be
  // cached because the directory can come back.
  if (!allowMissingCwd && !cwdExists) {
    return undefined;
  }

  return settleRootLookup({
    cache,
    caller,
    cwd,
    cwdExists,
    discovery: discoverGitRootSync(cwd),
    rootFromGitRoot,
  });
}

/**
 * Resolve the canonical repo root for `cwd`.
 *
 * - If `cwd` is inside a linked worktree, returns the **main** repo's working
 *   directory.
 * - If `cwd` is inside a normal git repo, returns that repo's root.
 * - If `cwd` is not inside a git repo, returns `undefined`.
 *
 * This is the repository a checkout was cut from, so it is what callers running
 * git against the repository want (worktree pruning, branch deletion, setup
 * profiles keyed per project). It is not a grouping key: collapsing an
 * arbitrary `cwd` buries sessions from a worktree the user created themselves
 * under the parent repository. Use {@link resolveCheckoutRoot} there.
 */
export function resolveRepoRoot(cwd: string): string | undefined {
  return resolveCachedRoot({
    cache: repoRootCache,
    caller: 'resolveRepoRoot',
    cwd,
    rootFromGitRoot: (gitRoot) =>
      isInWorktree(gitRoot) ? getMainRepoRoot(gitRoot) : gitRoot,
  });
}

/**
 * Resolve the root of the checkout `cwd` sits in, leaving a linked worktree as
 * its own root rather than collapsing it into the main repository.
 *
 * - If `cwd` is inside a linked worktree, returns that **worktree's** root.
 * - If `cwd` is inside a normal git repo, returns that repo's root.
 * - If `cwd` is not inside a git repo, returns `undefined`.
 *
 * This is the sidebar grouping key: a worktree the user created with
 * `git worktree add` is a project of its own to them, and Factory's own
 * checkouts are re-grouped under their parent project from the worktree
 * metadata recorded for the session rather than by collapsing `cwd`.
 * `worktreesRoot` must match the configured managed root so a removed managed
 * checkout is not mistaken for a deleted subdirectory of a parent repository.
 * Callers that poll can pass `retryUnresolvedAfterMs` to notice a later
 * `git init` without repeating the ancestor walk on every poll.
 */
export function resolveCheckoutRoot(
  cwd: string,
  worktreesRoot: string = resolveWorktreesRoot(),
  { retryUnresolvedAfterMs }: { retryUnresolvedAfterMs?: number } = {}
): string | undefined {
  // The path check runs first so a cached or unmanaged `cwd` never touches the
  // disk here, and a managed checkout marked unreachable is not stat'ed again.
  if (
    isFactoryManagedWorktreePath(cwd, worktreesRoot) &&
    (isMarkedUnreachable(cwd) || !fs.existsSync(cwd))
  ) {
    return undefined;
  }

  return resolveCachedRoot({
    cache: checkoutRootCache,
    caller: 'resolveCheckoutRoot',
    cwd,
    allowMissingCwd: true,
    retryUnresolvedAfterMs,
    rootFromGitRoot: (gitRoot) => gitRoot,
  });
}

async function lookUpCheckoutRoot(
  cwd: string,
  isManagedCheckout: boolean
): Promise<string | undefined> {
  const accessFailure = await fs.promises.access(cwd).then(
    () => undefined,
    (error: unknown) => ({ error })
  );
  // The folder was found or reported missing, so it is reachable. A mark set
  // while this lookup waited on it, by its own timeout, is for lookups not yet
  // started: this one carries on and clears it once it has an answer.
  const folderAnswered =
    accessFailure === undefined || isMissingPathError(accessFailure.error);
  if (accessFailure !== undefined && isManagedCheckout) {
    // A removed checkout can come back, so only a failure other than a missing
    // folder is skipped like a lookup that timed out.
    if (folderAnswered) {
      clearUnreachable(cwd);
    } else {
      markUnreachable(cwd);
      logWarn('[Daemon] Managed checkout folder could not be read', {
        caller: 'resolveCheckoutRootAsync',
        cause: accessFailure.error,
      });
    }
    return undefined;
  }
  const cached = readCachedRoot({
    cache: checkoutRootCache,
    cwd,
    ignoreUnreachableMark: folderAnswered,
  });
  if (cached.settled) {
    if (folderAnswered) clearUnreachable(cwd);
    return cached.root;
  }

  return settleRootLookup({
    cache: checkoutRootCache,
    caller: 'resolveCheckoutRootAsync',
    cwd,
    cwdExists: accessFailure === undefined,
    discovery: await discoverGitRootAsync(cwd),
    rootFromGitRoot: (gitRoot) => gitRoot,
  });
}

function startCheckoutRootLookup(
  cwd: string,
  isManagedCheckout: boolean
): Promise<string | undefined> {
  const key = `${isManagedCheckout ? 'managed' : 'unmanaged'}:${cwd}`;
  const inFlight = checkoutRootLookupsInFlight.get(key);
  if (inFlight) return inFlight;

  const lookup = lookUpCheckoutRoot(cwd, isManagedCheckout).finally(() => {
    checkoutRootLookupsInFlight.delete(key);
  });
  checkoutRootLookupsInFlight.set(key, lookup);
  return lookup;
}

/**
 * {@link resolveCheckoutRoot} for callers on a long-lived event loop, such as
 * the daemon's session lists. The filesystem is read without blocking the
 * thread, and a lookup still running after
 * {@link CHECKOUT_ROOT_LOOKUP_TIMEOUT_MS} is abandoned: the folder is reported
 * as not being in a repository and is skipped for
 * {@link UNREACHABLE_ROOT_RETRY_MS}, unless the abandoned lookup still gets a
 * definite answer from the filesystem, which ends the skip at once. Shares its
 * cache and unreachable marks with the sync resolver, and never rejects.
 */
export async function resolveCheckoutRootAsync(
  cwd: string,
  worktreesRoot: string = resolveWorktreesRoot()
): Promise<string | undefined> {
  // As in the sync resolver, a managed checkout can be removed, so its cached
  // root is trusted only after the lookup confirms the checkout still exists.
  const isManagedCheckout = isFactoryManagedWorktreePath(cwd, worktreesRoot);
  if (isManagedCheckout) {
    if (isMarkedUnreachable(cwd)) return undefined;
  } else {
    const cached = readCachedRoot({ cache: checkoutRootCache, cwd });
    if (cached.settled) return cached.root;
  }

  try {
    return await withTimeout(
      startCheckoutRootLookup(cwd, isManagedCheckout),
      CHECKOUT_ROOT_LOOKUP_TIMEOUT_MS
    );
  } catch (error) {
    const isTimeout = isTimeoutError(error);
    if (isTimeout) markUnreachable(cwd);
    logWarn('[Daemon] Checkout root lookup failed', {
      caller: 'resolveCheckoutRootAsync',
      isTimeout,
      cause: error,
    });
    return undefined;
  }
}

/** Resolve metadata storage, never repository/folder-trust identity. */
export async function resolveWorktreeGitDirectory(
  worktreePath: string,
  allowOrdinaryPointers: boolean
): Promise<string | undefined> {
  const gitPath = path.join(worktreePath, '.git');
  const stats = await fs.promises.stat(gitPath);
  if (!stats.isFile()) return gitPath;
  const contents = await fs.promises.readFile(gitPath, 'utf-8');
  const pointer = parseGitdirPointer(contents.trim(), worktreePath);
  if (!pointer) return undefined;
  if (hasRegisteredBackLink(pointer.resolvedGitdir, gitPath))
    return pointer.resolvedGitdir;
  if (!allowOrdinaryPointers) return undefined;

  // Separate git dirs and submodules store objects/refs themselves, unlike a
  // linked worktree. Never let this fallback bypass a linked-worktree backlink
  // (even when that pointer names another checkout's real git directory).
  const gitDir = pointer.resolvedGitdir;
  if (
    fs.existsSync(path.join(gitDir, 'commondir')) ||
    fs.existsSync(path.join(gitDir, 'gitdir'))
  )
    return undefined;
  const [objects, refs] = await Promise.all([
    fs.promises.stat(path.join(gitDir, 'objects')),
    fs.promises.stat(path.join(gitDir, 'refs')),
  ]);
  return objects.isDirectory() && refs.isDirectory() ? gitDir : undefined;
}

/**
 * The Git admin directory the `.git` file in `directory` names, as the
 * linked worktree at `worktreePath` names its own. Nothing asks that
 * directory to name `directory` back, so this also reads a worktree a rename
 * has taken off `worktreePath`, the path Git knows it at, which
 * {@link resolveLinkedWorktreeAdminDir} cannot. A copy of the worktree reads
 * the same. So does a `.git` file that is no linked worktree's: for a
 * submodule, or a repository whose git directory is kept apart from its
 * work tree, this gives the git directory the file names.
 */
export function readLinkedWorktreePointer(
  directory: string,
  worktreePath: string = directory
): string | undefined {
  const gitFile = path.join(directory, '.git');
  if (!fs.statSync(gitFile, { throwIfNoEntry: false })?.isFile()) {
    return undefined;
  }
  return parseGitdirPointer(
    fs.readFileSync(gitFile, 'utf8').trim(),
    worktreePath
  )?.resolvedGitdir;
}
/**
 * The Git admin directory (`<repo>/.git/worktrees/<id>`) of the linked
 * worktree at `worktreePath`: the one its `.git` file names and whose
 * `gitdir` names that file back. Undefined for every other directory,
 * including a main checkout, a copy of a linked one, and one whose
 * registration Git has dropped.
 */
export function resolveLinkedWorktreeAdminDir(
  worktreePath: string
): string | undefined {
  const adminDir = readLinkedWorktreePointer(worktreePath);
  return adminDir !== undefined &&
    hasRegisteredBackLink(adminDir, path.join(worktreePath, '.git'))
    ? adminDir
    : undefined;
}

/**
 * Whether a checkout is registered in the Git admin directory `adminDir`:
 * the `.git` file its `gitdir` names is there and names it back. False once
 * the checkout has left the path Git knows it at.
 */
export function hasRegisteredCheckout(adminDir: string): boolean {
  const backLinkPath = path.join(adminDir, 'gitdir');
  if (!fs.existsSync(backLinkPath)) return false;
  const registered = resolveLinkedWorktreeAdminDir(
    resolveRegisteredCheckout(adminDir, fs.readFileSync(backLinkPath, 'utf8'))
  );
  return (
    registered !== undefined &&
    canonicalizePathForComparison(registered) ===
      canonicalizePathForComparison(adminDir)
  );
}

/**
 * Read what a checkout's Factory creation snapshot shows without changing it,
 * from the admin directory its own `.git` names and that names it back, so
 * neither a copy of a checkout nor a directory that is no linked worktree is
 * read as one. Only `Present` proves creation, and it does not prove an
 * ephemeral lifecycle or completed setup.
 */
export async function readWorktreeCreationSnapshotState(
  worktreePath: string
): Promise<WorktreeCreationSnapshotState> {
  const adminDir = resolveLinkedWorktreeAdminDir(worktreePath);
  if (adminDir === undefined) return WorktreeCreationSnapshotState.Missing;
  return (
    await inspectSetupOutputSnapshotFile(
      path.join(adminDir, SETUP_OUTPUT_SNAPSHOT_FILENAME)
    )
  ).state;
}

/**
 * Watches the directory, not HEAD's inode: git replaces HEAD atomically.
 * `onClose` runs when a watcher error closes the watch, so callers can replace it.
 */
export async function watchWorktreeHead(
  checkoutPath: string,
  onChange: () => void,
  onClose?: () => void
): Promise<(() => void) | undefined> {
  try {
    const gitDir = await resolveWorktreeGitDirectory(checkoutPath, true);
    if (!gitDir) return undefined;
    const watcher = fs.watch(gitDir, { persistent: false }, (_event, name) => {
      if (!name || name.toString() === 'HEAD') onChange();
    });
    watcher.on('error', () => {
      watcher.close();
      onClose?.();
      onChange();
    });
    return () => watcher.close();
  } catch (error) {
    logWarn('[Daemon] Could not observe worktree checkout HEAD', {
      errorName: getErrorName(error),
    });
    return undefined;
  }
}

async function readHead(
  worktreePath: string,
  allowOrdinaryPointers: boolean
): Promise<CheckoutHead> {
  try {
    const gitDir = await resolveWorktreeGitDirectory(
      worktreePath,
      allowOrdinaryPointers
    );
    if (!gitDir) return { branchKnown: false };
    const head = (
      await fs.promises.readFile(path.join(gitDir, 'HEAD'), 'utf-8')
    ).trim();
    const match = /^ref:\s*refs\/heads\/(.+)$/.exec(head);
    const branch = match?.[1]?.trim();
    if (branch) return { branchKnown: true, branch };
    return /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(head)
      ? { branchKnown: true, detachedSha: head.toLowerCase() }
      : { branchKnown: false };
  } catch (error) {
    // A checkout removed outside Factory is read on every session list, so
    // only unexpected failures are worth a line in the log.
    if (
      !(error && typeof error === 'object' && 'code' in error) ||
      error.code !== 'ENOENT'
    ) {
      // The checkout path comes from persisted session metadata, so neither it
      // nor the filesystem error that repeats it belongs in telemetry.
      logWarn('[Daemon] Failed to read worktree HEAD', {
        code: getErrorCode(error),
        errorName: getErrorName(error),
      });
    }
    return { branchKnown: false };
  }
}

/**
 * Read checkout HEAD without subprocesses, including separate git dirs and
 * submodules. A failed read is unknown, not detached. Never use this reader to
 * establish repository identity or folder trust.
 */
export async function readCheckoutHead(
  checkoutPath: string
): Promise<CheckoutHead> {
  return await readHead(checkoutPath, true);
}

/**
 * The current branch of a registered worktree (or main checkout), read without
 * subprocesses. Preserves the branch-only API: detached and failed reads both
 * return undefined. Use readCheckoutHead when those states must be distinguished.
 */
export async function readWorktreeHeadBranch(
  worktreePath: string
): Promise<string | undefined> {
  return (await readHead(worktreePath, false)).branch;
}
/**
 * Describes an existing worktree checkout so a session can adopt it instead
 * of cutting a fresh one (`isNewlyCreated: false`).
 *
 * The branch comes from the per-worktree `HEAD` when the gitdir pointer
 * resolves, falling back to a `git rev-parse` subprocess otherwise; a
 * detached HEAD is reported as a branchless checkout (`branch: ''`). Returns
 * nothing when the cwd is not inside a linked worktree or its parent
 * repository root cannot be resolved.
 */
export async function getExistingWorktreeSessionInfo(
  cwd: string
): Promise<WorktreeSessionInfo | undefined> {
  const gitRoot = findGitRoot(cwd);
  if (!gitRoot || !isInWorktree(gitRoot)) {
    return undefined;
  }

  const repoRoot = resolveRepoRoot(gitRoot);
  if (!repoRoot) {
    return undefined;
  }

  // The HEAD reader owns the pointer/back-link parsing; it reports nothing
  // for a detached HEAD (or a pointer git never registered), so fall back to
  // asking git itself, mapping the literal `HEAD` it prints when detached to
  // a branchless checkout.
  let branch = (await readWorktreeHeadBranch(gitRoot)) ?? '';
  if (!branch) {
    try {
      const currentBranch = await getCurrentBranch(gitRoot);
      branch = currentBranch === 'HEAD' ? '' : currentBranch;
    } catch (error) {
      logWarn('[Daemon] Failed to resolve existing worktree session branch', {
        cause: error,
      });
    }
  }

  return {
    name: path.basename(path.dirname(gitRoot)),
    path: gitRoot,
    branch,
    repoRoot,
    isNewlyCreated: false,
  };
}
/**
 * What the filesystem `device` names says of `target`: `file` or `directory`
 * when `target` is one on it, and `absent` when nothing has its name and the
 * nearest directory above it is on it. Nothing has a name when `lstat` says
 * so, and no other failure says it. Undefined when another filesystem
 * answers for `target`, or none did, so nothing is removed, or read without
 * yielding, on a guess; and for whatever else is there, a pipe for one,
 * which a read would wait on. The answer is the one a lookup got: it follows
 * links, it says nothing of the directories it passed through, and a mount
 * that answered it can stop answering.
 *
 * A filesystem is told by the device number of its directories: an overlay
 * over two filesystems numbers the files in them apart. So what is no
 * directory is taken to be on the filesystem of the directory holding it,
 * which a filesystem mounted on that one file belies. A name that is a link
 * to a file, or to nothing, leads wherever it says and is undefined here.
 *
 * Undefined too for a `target` not spelled as `path.resolve` spells it. A
 * reader joins names onto a path and so drops its `..` by name, where the
 * lookup follows each link before it: only a resolved spelling leads both
 * to one place.
 */
export async function lookUpOnDevice(
  target: string,
  device: number
): Promise<'file' | 'directory' | 'absent' | undefined> {
  if (path.resolve(target) !== target.replaceAll('/', path.sep)) {
    return undefined;
  }
  for (let current = target; ; current = path.dirname(current)) {
    try {
      const named = await fs.promises.lstat(current).catch((error: unknown) => {
        const code = getErrorCode(error);
        if (
          (code !== 'ENOENT' && code !== 'ENOTDIR') ||
          path.dirname(current) === current
        ) {
          throw error;
        }
        return undefined;
      });
      if (named === undefined) {
        // Nothing has the name: the directory above it answers.
        continue;
      }
      const found = named.isSymbolicLink()
        ? await fs.promises.stat(current)
        : named;
      if (
        found.isDirectory()
          ? found.dev !== device
          : named.isSymbolicLink() ||
            (await fs.promises.stat(path.dirname(current))).dev !== device
      ) {
        return undefined;
      }
      if (current !== target) {
        return 'absent';
      }
      if (found.isFile()) {
        return 'file';
      }
      return found.isDirectory() ? 'directory' : undefined;
    } catch (error) {
      logWarn('[Daemon] Could not read the filesystem of a worktree', {
        code: getErrorCode(error),
        errorName: getErrorName(error),
      });
      return undefined;
    }
  }
}

/**
 * Whether the filesystem `device` names answers for every path a reader of
 * the linked-worktree registration in `adminDir` follows: the directory, the
 * path its `gitdir` names, and the `.git` file of the checkout that names.
 * The readers' own functions say which those are. What follows ends where a
 * reader's does: at a registration, a `gitdir` or a `.git` that is gone or
 * is no file, at a `.git` that names no registration, and at one that names
 * `adminDir` back. It names it back as a reader tells: by where the path
 * leads, which Git's real path and one reached through a link spell apart;
 * a reader then reads on through that spelling, so what `gitdir` names from
 * it is looked up too. A `.git` that names another registration leads a
 * reader on to it, which is not followed: that one is not this filesystem's
 * to answer for. Only a file is read here, as a reader reads a `.git`.
 *
 * The answer owes a reader safety and no more: a true never leads it off
 * this filesystem or to a wait on these paths, and a false, given too for
 * a registration a reader would take, leaves it to a pass with no device.
 */
export async function isRegistrationOnDevice(
  adminDir: string,
  device: number
): Promise<boolean> {
  const registration = await lookUpOnDevice(adminDir, device);
  if (registration !== 'directory') {
    return registration !== undefined;
  }
  try {
    const backLinkFile = path.join(adminDir, 'gitdir');
    const recorded = await lookUpOnDevice(backLinkFile, device);
    if (recorded !== 'file') {
      return recorded !== undefined;
    }
    const backLink = await fs.promises.readFile(backLinkFile, 'utf8');
    if (
      (await lookUpOnDevice(resolveBackLink(adminDir, backLink), device)) ===
      undefined
    ) {
      return false;
    }
    const worktreePath = resolveRegisteredCheckout(adminDir, backLink);
    const gitFile = path.join(worktreePath, '.git');
    const checkout = await lookUpOnDevice(gitFile, device);
    if (checkout !== 'file') {
      return checkout !== undefined;
    }
    const pointer = parseGitdirPointer(
      (await fs.promises.readFile(gitFile, 'utf8')).trim(),
      worktreePath
    );
    if (pointer === undefined || pointer.resolvedGitdir === adminDir) {
      return true;
    }
    const named = pointer.resolvedGitdir;
    return (
      (await lookUpOnDevice(named, device)) === 'directory' &&
      (await fs.promises.realpath(named)) ===
        (await fs.promises.realpath(adminDir)) &&
      (await lookUpOnDevice(resolveBackLink(named, backLink), device)) !==
        undefined
    );
  } catch (error) {
    const code = getErrorCode(error);
    // Gone since its lookup: nothing left to follow.
    if (code === 'ENOENT') {
      return true;
    }
    logWarn('[Daemon] Could not read the registration of a worktree', {
      code,
      errorName: getErrorName(error),
    });
    return false;
  }
}

/**
 * Whether the filesystem `device` names answers for every path Git records
 * for the linked worktree at `worktreePath`: the checkout, its `.git` file,
 * and the registration that file names ({@link isRegistrationOnDevice}).
 */
async function isCheckoutOnDevice(
  worktreePath: string,
  device: number
): Promise<boolean> {
  const gitFile = path.join(worktreePath, '.git');
  if (
    (await lookUpOnDevice(worktreePath, device)) !== 'directory' ||
    (await lookUpOnDevice(gitFile, device)) !== 'file'
  ) {
    return false;
  }
  try {
    const pointer = parseGitdirPointer(
      (await fs.promises.readFile(gitFile, 'utf8')).trim(),
      worktreePath
    );
    return (
      pointer !== undefined &&
      (await isRegistrationOnDevice(pointer.resolvedGitdir, device))
    );
  } catch (error) {
    // Nothing there by now is no linked worktree's `.git`.
    const code = getErrorCode(error);
    if (code !== 'ENOENT') {
      logWarn('[Daemon] Could not read the `.git` file of a worktree', {
        code,
        errorName: getErrorName(error),
      });
    }
    return false;
  }
}

/**
 * Worktree checkouts (`<root>/<group>/<repo>`) directly under one root. With
 * a `device`, only those whose recorded paths that filesystem answers for:
 * the root, the group and the trash beside its checkouts, and each checkout
 * ({@link isCheckoutOnDevice}), every one looked up before anything reads it
 * without yielding.
 */
async function collectWorktreeCheckouts(
  worktreesRoot: string,
  device?: number
): Promise<string[]> {
  if (
    device !== undefined &&
    (await lookUpOnDevice(worktreesRoot, device)) !== 'directory'
  ) {
    return [];
  }
  let worktreeGroups: fs.Dirent[];
  try {
    worktreeGroups = fs.readdirSync(worktreesRoot, { withFileTypes: true });
  } catch (error) {
    if (
      error &&
      typeof error === 'object' &&
      'code' in error &&
      error.code === 'ENOENT'
    ) {
      return [];
    }
    logWarn('[Daemon] Failed to scan Factory-managed worktrees root', {
      reason: 'worktrees_root_scan_failed',
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
    return [];
  }

  const worktreePaths: string[] = [];
  for (const group of worktreeGroups) {
    const groupPath = path.join(worktreesRoot, group.name);
    if (
      !group.isDirectory() ||
      (device !== undefined &&
        ((await lookUpOnDevice(groupPath, device)) !== 'directory' ||
          (await lookUpOnDevice(
            path.join(groupPath, WORKTREE_TRASH_DIRECTORY),
            device
          )) === undefined))
    ) {
      continue;
    }
    try {
      for (const entry of fs.readdirSync(groupPath, {
        withFileTypes: true,
      })) {
        const worktreePath = path.join(groupPath, entry.name);
        if (
          entry.isDirectory() &&
          (device === undefined ||
            (await isCheckoutOnDevice(worktreePath, device))) &&
          fs
            .statSync(path.join(worktreePath, '.git'), {
              throwIfNoEntry: false,
            })
            ?.isFile()
        ) {
          worktreePaths.push(worktreePath);
        }
      }
    } catch (error) {
      logWarn('[Daemon] Failed to scan Factory-managed worktree group', {
        reason: 'worktree_group_scan_failed',
        code: getErrorCode(error),
        errorName: getErrorName(error),
      });
    }
  }
  return worktreePaths;
}

/**
 * The linked worktrees under `worktreesRoot`. With a `device`, only those on
 * that filesystem, registration included ({@link collectWorktreeCheckouts}).
 */
export async function listFactoryManagedWorktrees(
  worktreesRoot: string = resolveWorktreesRoot(),
  device: number | undefined = undefined
): Promise<WorktreeSessionInfo[]> {
  const worktrees = await Promise.all(
    (await collectWorktreeCheckouts(path.resolve(worktreesRoot), device)).map(
      async (worktreePath) => {
        try {
          return await getExistingWorktreeSessionInfo(worktreePath);
        } catch (error) {
          logWarn('[Daemon] Failed to inspect Factory-managed worktree', {
            reason: 'worktree_inspection_failed',
            code: getErrorCode(error),
            errorName: getErrorName(error),
          });
          return undefined;
        }
      }
    )
  );
  return worktrees.filter(
    (worktree): worktree is WorktreeSessionInfo => worktree !== undefined
  );
}
