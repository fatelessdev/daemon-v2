import * as fs from 'fs';
import * as path from 'path';

import { logWarn } from '@factory/logging';
import { getFactoryDirName } from '@factory/utils/environment';

import { getFactoryHome } from '../../cli/src';
import { findGitRoot } from '../../shell/src';

const EXPECTED_STAT_ERROR_CODES = new Set([
  'ENOENT',
  'EACCES',
  'EPERM',
  'ENOTDIR',
  'ELOOP',
]);

/** Returns the user-level ~/.factory directory path for a given home (defaults to getFactoryHome()). */
export function getUserFactoryDir(homeDir?: string): string {
  const home = homeDir || getFactoryHome();
  return path.join(home, getFactoryDirName());
}

/**
 * Where specs are saved when no setting names a folder. `~` is the home of
 * the machine that saves them; pass that machine's factory dir name to
 * describe another machine's default.
 */
export function getDefaultSpecSaveDir(
  factoryDirName = getFactoryDirName()
): string {
  return `~/${factoryDirName}/specs`;
}

/**
 * Walk up from startPath to the first Git repo boundary. While traversing,
 * remember the nearest .factory (excluding ~/.factory). Returns both the
 * nearest .factory path (if any) and the git root (if found). Does not
 * cross the git root.
 */
export function findProjectFactoryWithinGit(startPath?: string): {
  factoryDir: string | null;
  gitRootDir: string | null;
} {
  const startDir = path.resolve(startPath || process.cwd());
  const homeFactory = path.join(getFactoryHome(), getFactoryDirName());
  let foundFactory: string | null = null;

  const foundGitRoot = findGitRoot(startDir);

  let dir = startDir;
  while (true) {
    const candidateFactory = path.join(dir, getFactoryDirName());
    if (candidateFactory !== homeFactory) {
      try {
        const stat = fs.statSync(candidateFactory);
        if (stat.isDirectory() && !foundFactory) {
          foundFactory = candidateFactory;
        }
      } catch (err) {
        const code = (err as NodeJS.ErrnoException | undefined)?.code;
        if (!code || !EXPECTED_STAT_ERROR_CODES.has(code)) {
          logWarn(
            '[specPaths] Unexpected error stat-ing candidate .factory dir',
            { cause: err, path: candidateFactory }
          );
        }
      }
    }

    if (foundGitRoot && dir === foundGitRoot) {
      break;
    }

    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }

  return { factoryDir: foundFactory, gitRootDir: foundGitRoot };
}

/** Convenience: return only the nearest .factory within the git boundary. */
export function findNearestProjectFactoryDir(
  startPath?: string
): string | null {
  return findProjectFactoryWithinGit(startPath).factoryDir;
}

function stripLeadingSeparators(segment: string): string {
  return segment.replace(/^[/\\]+/, '');
}

/** Resolve the spec save directory setting to an absolute path, git-aware for project .factory. */
export function resolveSpecSaveDirectory(
  dirSetting: string,
  cwd?: string
): string {
  const trimmed = dirSetting.trim();
  if (path.isAbsolute(trimmed)) return path.normalize(trimmed);
  if (trimmed === '~' || trimmed.startsWith('~/')) {
    const home = getFactoryHome();
    return path.normalize(
      path.join(home, stripLeadingSeparators(trimmed.slice(2)))
    );
  }
  const factoryDirName = getFactoryDirName();
  const factoryShorthandPrefix = `${factoryDirName}/`;
  if (
    trimmed === factoryDirName ||
    trimmed.startsWith(factoryShorthandPrefix)
  ) {
    const rawSuffix =
      trimmed === factoryDirName
        ? ''
        : trimmed.slice(factoryShorthandPrefix.length);
    const suffix = stripLeadingSeparators(rawSuffix);
    const { factoryDir } = findProjectFactoryWithinGit(cwd || process.cwd());
    const root = factoryDir ?? getUserFactoryDir();
    return path.normalize(path.join(root, suffix));
  }
  return path.normalize(path.join(cwd || process.cwd(), trimmed));
}
