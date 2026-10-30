import * as fs from 'node:fs';
import * as path from 'node:path';

import { getErrorCode } from '@factory/utils/errors/errorCode';

import { discoverGitRootSync } from './git-discovery';
import { arePathsEqual } from './path-comparison';

import type {
  DotFolderPathDiscoveryOptions,
  DotFolderPathDiscoveryResult,
} from './types';

function directoryExistsForDiscovery(dirPath: string): {
  exists: boolean;
  authoritative: boolean;
} {
  try {
    return {
      exists: fs.statSync(dirPath).isDirectory(),
      authoritative: true,
    };
    // eslint-disable-next-line factory/require-catch-handling -- callers consume the authority bit and fail closed without logging before startup telemetry is ready
  } catch (error) {
    const code = getErrorCode(error);
    return {
      exists: false,
      authoritative: code === 'ENOENT' || code === 'ENOTDIR',
    };
  }
}

function realpathForDiscovery(target: string): {
  path: string;
  authoritative: boolean;
} {
  try {
    return { path: fs.realpathSync(target), authoritative: true };
    // eslint-disable-next-line factory/require-catch-handling -- callers consume the authority bit and fail closed without logging before startup telemetry is ready
  } catch {
    return { path: target, authoritative: false };
  }
}

/**
 * Resolves the user, project, and nearest-to-farthest folder dot-directories
 * shared by settings startup and the full settings manager.
 */
export function discoverDotFolderPathsSync({
  cwd,
  homeDir,
  userDirName,
  projectDirName,
  folderDirName,
}: DotFolderPathDiscoveryOptions): DotFolderPathDiscoveryResult {
  let authoritative = true;
  const userPath = path.join(homeDir, userDirName);
  const gitDiscovery = discoverGitRootSync(cwd);
  const gitRoot = gitDiscovery.gitRoot;
  authoritative &&= gitDiscovery.authoritative;

  const realpaths = new Map<string, ReturnType<typeof realpathForDiscovery>>();
  const getRealpath = (
    target: string
  ): ReturnType<typeof realpathForDiscovery> => {
    const cached = realpaths.get(target);
    if (cached) return cached;
    const discovered = realpathForDiscovery(target);
    realpaths.set(target, discovered);
    return discovered;
  };

  const rawTrustRoot = gitRoot ?? cwd;
  const trustRootDiscovery = getRealpath(rawTrustRoot);
  const trustRoot = trustRootDiscovery.path;
  authoritative &&= trustRootDiscovery.authoritative;
  const homeRealpath = getRealpath(homeDir);
  authoritative &&= homeRealpath.authoritative;
  const isHomeDir = (dir: string): boolean => {
    const dirRealpath = getRealpath(dir);
    authoritative &&= dirRealpath.authoritative;
    return (
      arePathsEqual(dir, homeDir) ||
      arePathsEqual(dirRealpath.path, homeRealpath.path)
    );
  };

  let projectPath: string | null;
  if (gitRoot) {
    projectPath = isHomeDir(gitRoot)
      ? null
      : path.join(gitRoot, projectDirName);
  } else {
    projectPath = isHomeDir(cwd) ? null : path.join(cwd, projectDirName);
  }

  const folderPaths: string[] = [];
  if (gitRoot) {
    let current = cwd;
    while (current !== gitRoot && current !== path.dirname(current)) {
      const dir = path.join(current, folderDirName);
      const directory = directoryExistsForDiscovery(dir);
      authoritative &&= directory.authoritative;
      if (
        directory.exists &&
        (!projectPath || !arePathsEqual(dir, projectPath)) &&
        !arePathsEqual(dir, userPath)
      ) {
        folderPaths.push(dir);
      }
      current = path.dirname(current);
    }
  }

  return {
    userPath,
    projectPath,
    folderPaths,
    gitRoot,
    trustRoot,
    authoritative,
  };
}
