import {
  PluginMarketplaceManager,
  SettingsManager,
  SettingsOrigin,
} from '@factory/runtime/settings';
import { withTimeout } from '@factory/utils/function';

import type { Skill } from '@factory/common/settings';

const PLUGIN_SETUP_DECISION_TIMEOUT_MS = 2_000;

interface DynamicPluginDiscoveryResult {
  setupComplete: boolean;
  skills: Skill[];
}

// Kept behind a dynamic import so the settings/plugin install graph does not
// enter every read-only tool executor bundle.
export async function discoverPluginsForRepository(
  repoRoot: string,
  options: {
    onSetupDecision?: (setupNeeded: boolean) => void;
    waitForInstallTurn?: () => Promise<void>;
  } = {}
): Promise<DynamicPluginDiscoveryResult> {
  const { getRuntimeAuthConfig } = await import('@/environment');
  const airgap = getRuntimeAuthConfig().airgapEnabled;

  const rootManager = PluginMarketplaceManager.getInstance();
  const manager = rootManager.forWorkingDirectory(repoRoot);
  try {
    let setupNeeded = !airgap;
    if (!airgap) {
      try {
        setupNeeded = await withTimeout(
          manager.hasPendingConfiguredPluginWork(),
          PLUGIN_SETUP_DECISION_TIMEOUT_MS
        );
      } catch {
        // Fail open. The install pass owns repair and diagnostics.
      }
    }
    options.onSetupDecision?.(setupNeeded);
    await options.waitForInstallTurn?.();

    if (!airgap) {
      // The queue must remain owned until the actual install settles. A
      // timeout here only rejects the waiter, not the running install.
      await rootManager.ensureInstalledForDirectory(repoRoot);
    }
    // An incomplete sync may owe a rebind, so its checkout can predate the
    // configured source.
    if (!manager.isLastSyncComplete()) {
      return { setupComplete: false, skills: [] };
    }

    const scoped = SettingsManager.createForWorkingDirectory(repoRoot);
    try {
      const hierarchy = await scoped.getSettingsHierarchyWithAttribution();
      const skills = hierarchy
        .filter((entry) => entry.origin === SettingsOrigin.ProjectPlugin)
        .flatMap((entry) => entry.settings.skills ?? []);
      return {
        setupComplete:
          airgap || !(await manager.hasPendingConfiguredPluginWork()),
        skills,
      };
    } finally {
      scoped.dispose();
    }
  } finally {
    rootManager.releaseWorkingDirectory(repoRoot);
  }
}
