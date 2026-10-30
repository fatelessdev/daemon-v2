import { getFactoryDirName } from '@factory/utils/environment';

import { getFactoryHome } from '../../../cli/src';
import { discoverDotFolderPathsSync } from '../../../shell/src/dot-folder-paths';

import type { SettingsPathsResult } from '../types';

/**
 * The settings folders the resolver loads for `cwd`: the user folder under
 * the Factory home, the git root's project folder, and the folder levels
 * between `cwd` and the git root. Pre-paint readers (the whole-process
 * sandbox seal) must derive their folders from this same discovery, or the
 * policy they seal differs from the one the resolver later enforces.
 */
export function discoverSettingsPathsSync(
  cwd: string,
  factoryHome: string = getFactoryHome()
): SettingsPathsResult {
  const { userPath, projectPath, folderPaths } = discoverDotFolderPathsSync({
    cwd,
    homeDir: factoryHome,
    userDirName: getFactoryDirName(),
    // Project and folder settings always use .factory (never .factory-dev)
    projectDirName: '.factory',
    folderDirName: '.factory',
  });
  return { userPath, projectPath, folderPaths };
}
