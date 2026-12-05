import fs from 'fs';
import path from 'path';

import { logWarn } from '@factory/logging';

import { discoverGitRootSync } from './git-discovery';

/**
 * Find the root directory of a git repository by searching upward from the given directory
 *
 * @param startDir - Directory to start searching from (defaults to cwd)
 * @returns Path to the git repository root, or null if not found
 */
export function findGitRoot(startDir?: string): string | null {
  const discovery = discoverGitRootSync(startDir);
  if (discovery.errorMessage) {
    logWarn(discovery.errorMessage, { cause: discovery.error });
  }
  return discovery.gitRoot;
}

const CHILD_REPO_MAX_DEPTH = 2;

function isSearchableChildFolder(entry: fs.Dirent): boolean {
  return (
    entry.isDirectory() &&
    !entry.name.startsWith('.') &&
    entry.name !== 'node_modules'
  );
}

const UNREADABLE_CHILD_FOLDER_MESSAGE =
  'Skipped a folder that could not be read while looking for git repositories';

/**
 * Find git repository roots in the folders below `dir`, at most two levels
 * down, sorted by path. Covers sessions that start in a folder that holds
 * repositories rather than inside one, such as a cloud computer's home with
 * its clones under `repos/`. Hidden folders, `node_modules` and symlinks are
 * not searched, nor is anything inside a repository already found.
 */
export function findChildGitRepos(dir: string): string[] {
  const repos: string[] = [];
  const visit = (current: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      logWarn(UNREADABLE_CHILD_FOLDER_MESSAGE, { cause: error });
      return;
    }
    for (const entry of entries) {
      if (!isSearchableChildFolder(entry)) continue;
      const child = path.join(current, entry.name);
      if (fs.existsSync(path.join(child, '.git'))) {
        repos.push(child);
      } else if (depth < CHILD_REPO_MAX_DEPTH) {
        visit(child, depth + 1);
      }
    }
  };
  visit(path.resolve(dir), 1);
  return repos.sort();
}

/** Like `fs.existsSync`: any failure to reach `candidate` reads as absent. */
function pathExistsAsync(candidate: string): Promise<boolean> {
  return fs.promises.access(candidate).then(
    () => true,
    () => false
  );
}

/**
 * {@link findChildGitRepos} without blocking the calling thread. A child
 * folder on a stalled mount then holds a threadpool thread rather than the
 * event loop, so a caller's deadline can still expire while it hangs.
 */
export async function findChildGitReposAsync(dir: string): Promise<string[]> {
  const visit = async (current: string, depth: number): Promise<string[]> => {
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(current, { withFileTypes: true });
    } catch (error) {
      logWarn(UNREADABLE_CHILD_FOLDER_MESSAGE, { cause: error });
      return [];
    }
    const found = await Promise.all(
      entries.filter(isSearchableChildFolder).map(async (entry) => {
        const child = path.join(current, entry.name);
        if (await pathExistsAsync(path.join(child, '.git'))) return [child];
        return depth < CHILD_REPO_MAX_DEPTH ? visit(child, depth + 1) : [];
      })
    );
    return found.flat();
  };
  return (await visit(path.resolve(dir), 1)).sort();
}
