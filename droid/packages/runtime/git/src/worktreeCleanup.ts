import { execFile, spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';

import { logInfo, logWarn } from '@factory/logging';

import {
  canonicalizePathForComparison,
  getErrorCode,
  getErrorName,
  getWorktreeUserWorkState,
  normalizeWorktreePath,
  resolveWorktreesRoot,
} from './worktree';
import { isPathEqualOrDescendant } from '../../shell/src/path-comparison';

import type {
  CleanupWorktreeOptions,
  WorktreeCleanupOutcome,
  WorktreeSessionInfo,
} from './types';

const execFileAsync = promisify(execFile);
const FORCE_REMOVE_ATTEMPTS = 5;
const FORCE_REMOVE_RETRY_DELAY_MS = 200;

function hasErrorCode(error: unknown, code: string): boolean {
  return (
    error !== null &&
    typeof error === 'object' &&
    'code' in error &&
    error.code === code
  );
}

/**
 * Remove the `<worktrees root>/<group>` directory the worktree checkout lived
 * in, but only when it is already empty. Unknown sibling content is never
 * recursively deleted.
 */
function removeWorktreeGroupDirectory(worktreePath: string): void {
  const groupPath = path.dirname(worktreePath);
  try {
    fs.rmdirSync(groupPath);
  } catch (error) {
    // ENOTDIR: the group path is a symlink, which is deliberately left alone.
    const code = getErrorCode(error);
    if (code === 'ENOENT' || code === 'ENOTDIR') {
      return;
    }
    if (code !== 'ENOTEMPTY') {
      logWarn(
        '[Daemon] Worktree cleanup failed to remove worktree group directory',
        {
          code,
          errorName: getErrorName(error),
        }
      );
    }
  }
}

/** OS-created files that do not make a checkout group user-owned. */
const DISPOSABLE_GROUP_ENTRIES = new Set([
  '.DS_Store',
  'Thumbs.db',
  'desktop.ini',
]);

/** Remove checkout-free managed groups only when they contain known OS debris. */
export function removeEmptyWorktreeGroupDirectories(
  worktreesRoot: string = resolveWorktreesRoot()
): void {
  const root = path.resolve(worktreesRoot);
  let groups: fs.Dirent[];
  try {
    groups = fs.readdirSync(root, { withFileTypes: true });
  } catch (error) {
    if (!hasErrorCode(error, 'ENOENT')) {
      logWarn('[Daemon] Worktree cleanup failed to scan worktree root', {
        code: getErrorCode(error),
        errorName: getErrorName(error),
      });
    }
    return;
  }
  for (const group of groups) {
    // Dirents report a symlink as a symlink rather than a directory, so
    // symlinked groups are skipped here instead of followed out of the root.
    if (!group.isDirectory()) {
      continue;
    }
    const groupPath = path.join(root, group.name);
    try {
      const entries = fs.readdirSync(groupPath, { withFileTypes: true });
      if (
        !entries.every(
          (entry) => entry.isFile() && DISPOSABLE_GROUP_ENTRIES.has(entry.name)
        )
      ) {
        continue;
      }
      for (const entry of entries) {
        fs.unlinkSync(path.join(groupPath, entry.name));
      }
      fs.rmdirSync(groupPath);
    } catch (error) {
      const code = getErrorCode(error);
      if (code !== 'ENOENT' && code !== 'ENOTEMPTY') {
        logWarn(
          '[Daemon] Worktree cleanup failed to remove empty worktree group',
          {
            code,
            errorName: getErrorName(error),
          }
        );
      }
    }
  }
}

/**
 * Drop admin entries under `.git/worktrees` whose directory is gone. Called
 * when the worktree directory has already been deleted outside git, so the
 * repository stops advertising a worktree that no longer exists.
 */
export async function pruneWorktrees(repoRoot: string): Promise<void> {
  try {
    await execFileAsync('git', ['worktree', 'prune'], { cwd: repoRoot });
  } catch (error) {
    logWarn(
      '[Daemon] Worktree cleanup failed to prune stale worktree entries',
      {
        reason: 'worktree_prune_failed',
        code: getErrorCode(error),
        errorName: getErrorName(error),
      }
    );
  }
}

/**
 * Remote a branch pushes to, from `branch.<name>.remote`. Falls back to
 * `origin` when the branch has no upstream configured.
 */
export async function resolveBranchRemote(
  repoRoot: string,
  branch: string
): Promise<string> {
  // `git config --get` exits 1 when the key is unset, which is the common
  // case for a branch that was never pushed, so read the exit code instead
  // of treating it as a thrown error.
  const remote = await new Promise<string>((resolve) => {
    const child = spawn('git', ['config', '--get', `branch.${branch}.remote`], {
      cwd: repoRoot,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk: Buffer) => {
      stdout += chunk.toString('utf-8');
    });
    child.once('error', () => resolve(''));
    child.once('close', (code) => resolve(code === 0 ? stdout.trim() : ''));
  });

  return remote.length > 0 ? remote : 'origin';
}

/**
 * Clean up a worktree directory after a session ends.
 * Only removes the worktree directory -- never deletes the branch.
 *
 * Behavior:
 * - If clean (no uncommitted user work; untracked setup-script output the
 *   setup output snapshot covers does not count): auto-remove worktree
 *   directory.
 * - If dirty: preserve and print message, unless `options.force` or
 *   `options.skipDirtyCheck` is set.
 * - If removal fails: print a warning with manual cleanup instructions.
 */
export async function cleanupWorktree(
  worktreeInfo: WorktreeSessionInfo,
  options: CleanupWorktreeOptions
): Promise<WorktreeCleanupOutcome> {
  const { path: worktreePath, repoRoot } = worktreeInfo;
  const print = options.print ?? (() => {});

  // Best-effort: chdir out of the worktree before removal. Opt-in, because
  // the working directory is process-wide state.
  if (
    options.allowProcessChdir === true &&
    isPathEqualOrDescendant(
      normalizeWorktreePath(canonicalizePathForComparison(process.cwd())),
      normalizeWorktreePath(canonicalizePathForComparison(worktreePath))
    )
  ) {
    try {
      process.chdir(repoRoot);
    } catch (error) {
      logWarn('[Daemon] Worktree cleanup failed to chdir out of worktree', {
        reason: 'worktree_chdir_failed',
        code: getErrorCode(error),
        errorName: getErrorName(error),
      });
    }
  }

  if (!fs.existsSync(worktreePath)) {
    logWarn('[Daemon] Worktree cleanup found no worktree directory');
    await pruneWorktrees(repoRoot);
    removeWorktreeGroupDirectory(worktreePath);
    return { removed: true, reason: 'already_missing' };
  }

  const force = options.force ?? false;
  // Untracked script output (setup output the snapshot covers, or on the
  // skipDirtyCheck path whatever the caller's cleanup script just wrote) may
  // still be present after the user-work check passes, and git refuses to
  // remove a checkout holding untracked files without force.
  let hasDisposableUntracked = options.skipDirtyCheck ?? false;
  if (!force && options.skipDirtyCheck !== true) {
    let dirty = false;
    try {
      const state = await getWorktreeUserWorkState(worktreePath);
      dirty = state.hasUserWork;
      hasDisposableUntracked = state.hasSetupOutput;
    } catch (error) {
      logWarn('[Daemon] Worktree cleanup failed to check worktree status', {
        reason: 'worktree_status_failed',
        code: getErrorCode(error),
        errorName: getErrorName(error),
      });
      dirty = true;
    }

    if (dirty) {
      logInfo(
        '[Daemon] Worktree cleanup preserved a worktree with uncommitted changes'
      );
      print(`Worktree preserved at ${worktreePath} (has uncommitted changes).`);
      return { removed: false, reason: 'uncommitted_changes' };
    }
  }

  try {
    // A single --force is what lets git remove an unclean worktree;
    // disposable untracked script output warrants it because the user-work
    // check (here or the caller's) already established none of it is the
    // user's, so dropping it is what removal means. The second --force
    // exists only to override an explicit `git worktree lock`, so it is
    // reserved for the caller-confirmed force path: an unattended pass must
    // respect a lock, which is the one git-level hold a user can place on a
    // checkout.
    const forceArgs = force
      ? ['--force', '--force']
      : hasDisposableUntracked
        ? ['--force']
        : [];
    await execFileAsync(
      'git',
      ['worktree', 'remove', ...forceArgs, worktreePath],
      { cwd: repoRoot }
    );
    removeWorktreeGroupDirectory(worktreePath);
    logInfo('[Daemon] Worktree cleanup removed the worktree directory');
    print(`Worktree directory removed. Branch preserved.`);
    return { removed: true };
  } catch (error) {
    logWarn('[Daemon] Worktree cleanup failed to remove worktree directory', {
      reason: 'worktree_remove_failed',
      code: getErrorCode(error),
      errorName: getErrorName(error),
    });
    // A forced removal was explicitly confirmed, so fall back to deleting the
    // checkout outright and letting git drop its admin entry afterwards.
    if (force) {
      try {
        // Re-enter rmSync so each attempt enumerates files a late writer added.
        // Its built-in retries can keep retrying rmdir on the same stale listing.
        for (let attempt = 0; attempt < FORCE_REMOVE_ATTEMPTS; attempt++) {
          try {
            fs.rmSync(worktreePath, { recursive: true, force: true });
            break;
          } catch (deleteError) {
            if (
              getErrorCode(deleteError) !== 'ENOTEMPTY' ||
              attempt === FORCE_REMOVE_ATTEMPTS - 1
            ) {
              throw deleteError;
            }
            logWarn(
              '[Daemon] Worktree cleanup retrying forced worktree deletion',
              {
                code: getErrorCode(deleteError),
                errorName: getErrorName(deleteError),
              }
            );
            await new Promise<void>((resolve) => {
              setTimeout(resolve, FORCE_REMOVE_RETRY_DELAY_MS * (attempt + 1));
            });
          }
        }
        await pruneWorktrees(repoRoot);
        removeWorktreeGroupDirectory(worktreePath);
        logInfo(
          '[Daemon] Worktree cleanup deleted the worktree directory after force'
        );
        return { removed: true };
      } catch (deleteError) {
        logWarn(
          '[Daemon] Worktree cleanup failed to delete worktree directory',
          {
            reason: 'worktree_delete_failed',
            code: getErrorCode(deleteError),
            errorName: getErrorName(deleteError),
          }
        );
      }
    }
    print(
      `Failed to clean up worktree. Clean up manually: git worktree remove ${worktreePath}`
    );
    return { removed: false, reason: 'removal_failed' };
  }
}

/** Force-delete a worktree branch after the caller removed its checkout. */
export async function deleteWorktreeBranch(
  repoRoot: string,
  branch: string
): Promise<void> {
  await execFileAsync('git', ['branch', '-D', '--', branch], { cwd: repoRoot });
}

/**
 * Delete a worktree branch on the remote it tracks (defaulting to `origin`).
 * Returns the remote the branch was deleted from.
 */
export async function deleteRemoteWorktreeBranch(
  repoRoot: string,
  branch: string
): Promise<string> {
  const remote = await resolveBranchRemote(repoRoot, branch);
  await execFileAsync('git', ['push', remote, '--delete', '--', branch], {
    cwd: repoRoot,
  });
  return remote;
}
