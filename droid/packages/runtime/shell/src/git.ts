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

/**
 * Find git repository roots in the folders below `dir`, at most two levels
 * down, sorted by path. Covers sessions that start in a folder that holds
 * repositories rather than inside one, such as a cloud computer's home with
 * its clones under `repos/`. Hidden folders, `node_modules` and symlinks are
 * not searched, nor is anything inside a repository already found.
 */
export function findChildGitRepos(dir: string): string[] {
  const maxDepth = 2;
  const repos: string[] = [];
  const visit = (current: string, depth: number): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch (error) {
      logWarn(
        'Skipped a folder that could not be read while looking for git repositories',
        {
          cause: error,
        }
      );
      return;
    }
    for (const entry of entries) {
      if (
        !entry.isDirectory() ||
        entry.name.startsWith('.') ||
        entry.name === 'node_modules'
      ) {
        continue;
      }
      const child = path.join(current, entry.name);
      if (fs.existsSync(path.join(child, '.git'))) {
        repos.push(child);
      } else if (depth < maxDepth) {
        visit(child, depth + 1);
      }
    }
  };
  visit(path.resolve(dir), 1);
  return repos.sort();
}
