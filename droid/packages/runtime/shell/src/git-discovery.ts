import * as fs from 'node:fs';
import * as path from 'node:path';

import { isMissingPathError } from '@factory/utils/errors/errorCode';

import type { GitRootDiscoveryResult } from './types';

function withWalkAuthority(
  gitRoot: string | null,
  walkError: { error: unknown } | undefined
): GitRootDiscoveryResult {
  if (walkError === undefined) {
    return { gitRoot, authoritative: true };
  }
  return {
    gitRoot,
    authoritative: false,
    error: walkError.error,
    errorMessage: 'Failed to stat .git in directory',
  };
}

/**
 * Finds the nearest git root while preserving whether the result is
 * authoritative. An unexpected stat error mid-walk does not end discovery:
 * the walk continues upward (matching the pre-extraction implementations),
 * but the result carries `authoritative: false` and the first such error,
 * because a nearer root below the unreadable candidate can no longer be
 * ruled out. This dependency-light primitive intentionally does not log.
 */
export function discoverGitRootSync(startDir?: string): GitRootDiscoveryResult {
  try {
    let dir = path.resolve(startDir || process.cwd());
    let walkError: { error: unknown } | undefined;
    while (true) {
      const candidate = path.join(dir, '.git');
      try {
        const stats = fs.statSync(candidate);
        if (stats.isDirectory() || stats.isFile()) {
          return withWalkAuthority(dir, walkError);
        }
        // eslint-disable-next-line factory/require-catch-handling -- the authority result lets pre-paint callers fail closed without loading logging
      } catch (error) {
        if (!isMissingPathError(error)) {
          walkError ??= { error };
        }
      }

      const parent = path.dirname(dir);
      if (parent === dir) {
        return withWalkAuthority(null, walkError);
      }
      dir = parent;
    }
    // eslint-disable-next-line factory/require-catch-handling -- the authority result lets pre-paint callers fail closed without loading logging
  } catch (error) {
    return {
      gitRoot: null,
      authoritative: false,
      error,
      errorMessage: 'Failed to find git root',
    };
  }
}

/**
 * Stats one `.git` candidate, returning an unexpected failure rather than
 * throwing it so the walk can carry it in a non-authoritative result.
 */
function statGitCandidate(
  candidate: string
): Promise<{ found: boolean; walkError?: { error: unknown } }> {
  return fs.promises.stat(candidate).then(
    (stats) => ({ found: stats.isDirectory() || stats.isFile() }),
    (error: unknown) =>
      isMissingPathError(error)
        ? { found: false }
        : { found: false, walkError: { error } }
  );
}

/**
 * {@link discoverGitRootSync} without blocking the calling thread. On Windows a
 * stat of an unreachable network share can hang for tens of seconds, which a
 * long-lived process such as the daemon cannot afford on its only JS thread.
 * Stat failures are reported in the result exactly as in the sync walk.
 */
export async function discoverGitRootAsync(
  startDir: string
): Promise<GitRootDiscoveryResult> {
  let dir = path.resolve(startDir);
  let walkError: { error: unknown } | undefined;
  while (true) {
    const candidate = await statGitCandidate(path.join(dir, '.git'));
    if (candidate.found) {
      return withWalkAuthority(dir, walkError);
    }
    walkError ??= candidate.walkError;

    const parent = path.dirname(dir);
    if (parent === dir) {
      return withWalkAuthority(null, walkError);
    }
    dir = parent;
  }
}
