import { discoverDotFolderPathsSync } from '../../shell/src/dot-folder-paths';

import type { SettingsPathsResult } from './types';

type DotFolderPathsConfig = {
  homeDirProvider: () => string;
  userDirName: string;
  projectDirName: string;
  folderDirName: string;
};

export class DotFolderPaths {
  private cached: SettingsPathsResult | null = null;

  private readonly config: DotFolderPathsConfig;

  constructor(config: DotFolderPathsConfig) {
    this.config = config;
  }

  getPathsSync(cwd = process.cwd()): SettingsPathsResult {
    if (this.cached) return this.cached;

    const { userPath, projectPath, folderPaths } = discoverDotFolderPathsSync({
      cwd,
      homeDir: this.config.homeDirProvider(),
      userDirName: this.config.userDirName,
      projectDirName: this.config.projectDirName,
      folderDirName: this.config.folderDirName,
    });
    this.cached = { userPath, projectPath, folderPaths };
    return this.cached;
  }

  async getPaths(): Promise<SettingsPathsResult> {
    return this.getPathsSync();
  }

  reset(): void {
    this.cached = null;
  }
}
