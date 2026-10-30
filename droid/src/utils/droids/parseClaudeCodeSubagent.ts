import { getAvailableModelsForExec } from '@/models/availability';
import { DroidParser } from '@/services/droids/DroidParser';

import type { DroidMetadata } from '@factory/common/settings';

/**
 * Parse a Claude Code subagent file
 */
export async function parseClaudeCodeSubagent(content: string): Promise<{
  metadata: DroidMetadata;
  systemPrompt: string;
}> {
  const availableModels = await getAvailableModelsForExec();
  const parsed = DroidParser.parse(content, availableModels);

  return {
    metadata: parsed.metadata,
    systemPrompt: parsed.systemPrompt,
  };
}
