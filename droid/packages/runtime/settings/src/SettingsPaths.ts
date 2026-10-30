import { discoverSettingsPathsSync } from './paths';

import type { SettingsPathsResult } from './types';

export class SettingsPaths {
  private cached: SettingsPathsResult | null = null;

  private cachedCwd: string | null = null;

  private workingDirectory?: string;

  constructor(options: { workingDirectory?: string } = {}) {
    this.workingDirectory = options.workingDirectory;
  }

  getPathsSync(
    cwd = this.workingDirectory ?? process.cwd()
  ): SettingsPathsResult {
    if (this.cached) return this.cached;
    this.cached = discoverSettingsPathsSync(cwd);
    this.cachedCwd = cwd;
    return this.cached;
  }

  async getPaths(): Promise<SettingsPathsResult> {
    return this.getPathsSync();
  }

  /**
   * The directory this instance resolves (or would resolve) paths from.
   * Once `getPathsSync()` has cached, this stays the cwd captured at cache
   * time even if `process.cwd()` changes later.
   */
  getAnchorDirectory(): string {
    return this.workingDirectory ?? this.cachedCwd ?? process.cwd();
  }

  reset(): void {
    this.cached = null;
    this.cachedCwd = null;
  }
}
