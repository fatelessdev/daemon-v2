import { logWarn } from '@factory/logging';

import { readCommandCatalogStartupMetadata } from '@/commands/commandCatalogCache';
import {
  getSlashCommandCatalogSnapshot,
  publishSlashCommandCatalogSnapshot,
} from '@/commands/commandCatalogSnapshot';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';

/**
 * Pre-render startup projection of the command-catalog cache. The full
 * catalog owns command validation and hydration after handoff; the early
 * shell only needs the persisted skills count before Header freezes.
 */
export async function primeStartupCommandCatalogFromDisk(): Promise<void> {
  const cwd = getAgentWorkingDirectory();
  try {
    const metadata = await readCommandCatalogStartupMetadata(cwd);
    if (!metadata) return;
    publishSlashCommandCatalogSnapshot({
      ...getSlashCommandCatalogSnapshot(),
      skillsCount: metadata.skillsCount,
    });
  } catch (error) {
    logWarn('[Commands] Failed to read startup command catalog metadata', {
      cause: error,
    });
  }
}
