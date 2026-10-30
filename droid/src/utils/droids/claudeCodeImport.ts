import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';

import { DroidLocation } from '@factory/droid-sdk-core/protocol/settings';
import { logException } from '@factory/logging';
import { promisePool } from '@factory/utils/promise';

import { getAgentSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { DroidParser } from '@/services/droids/DroidParser';
import { DroidStorageService } from '@/services/droids/DroidStorageService';
import { parseClaudeCodeSubagent } from '@/utils/droids/parseClaudeCodeSubagent';
import type { ClaudeCodeSubagent, ImportResult } from '@/utils/droids/types';

const CONCURRENCY_LIMIT = 10;

/**
 * Detect subagents in a specific location
 */
async function detectSubagentsInLocation(
  location: DroidLocation
): Promise<ClaudeCodeSubagent[]> {
  let claudeAgentsDir: string;
  if (location === DroidLocation.Project) {
    // Only scan project subagents when we actually resolved a project root
    // (git-rooted .factory/). Without a project root, importing project
    // subagents would later fail in DroidStorageService.createDroid with
    // "Cannot determine target path for droid".
    const projectSettingsPath = getAgentSettingsManager().getProjectPath();
    if (!projectSettingsPath) {
      return [];
    }

    const projectRoot = path.dirname(projectSettingsPath);
    claudeAgentsDir = path.join(projectRoot, '.claude', 'agents');
  } else {
    claudeAgentsDir = path.join(os.homedir(), '.claude', 'agents');
  }

  try {
    // Check if directory exists
    const stats = await fs.promises.stat(claudeAgentsDir);
    if (!stats.isDirectory()) {
      return [];
    }

    // Read all .md files
    const files = await fs.promises.readdir(claudeAgentsDir);
    const mdFiles = files.filter((f) => f.endsWith('.md'));

    const tasks = mdFiles.map(
      (file) => async (): Promise<ClaudeCodeSubagent | null> => {
        const filePath = path.join(claudeAgentsDir, file);
        try {
          const content = await fs.promises.readFile(filePath, 'utf-8');
          const parsed = await parseClaudeCodeSubagent(content);

          const storage = new DroidStorageService(getAgentSettingsManager());
          const exists = await storage.readDroid(
            parsed.metadata.name,
            location
          );

          return {
            name: parsed.metadata.name,
            location,
            filePath,
            metadata: parsed.metadata,
            systemPrompt: parsed.systemPrompt,
            exists: exists !== null,
          };
        } catch (error) {
          logException(error, 'Failed to parse Claude Code subagent', {
            name: file,
            path: filePath,
            location,
          });
          return null;
        }
      }
    );

    // Process files with concurrency limit
    const { results } = await promisePool(tasks, CONCURRENCY_LIMIT, {
      throwErrors: false,
    });
    const subagents: ClaudeCodeSubagent[] = results.filter(
      (s): s is ClaudeCodeSubagent => !!s
    );

    return subagents;
  } catch (error) {
    // Directory doesn't exist or can't be read
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      logException(
        error,
        'Failed to detect Claude Code subagents from directory'
      );
    }
    return [];
  }
}

/**
 * Detect Claude Code subagents in the system
 */
export async function detectClaudeCodeSubagents(): Promise<{
  project: ClaudeCodeSubagent[];
  personal: ClaudeCodeSubagent[];
  totalCount: number;
}> {
  const [projectSubagents, personalSubagents] = await Promise.all([
    detectSubagentsInLocation(DroidLocation.Project),
    detectSubagentsInLocation(DroidLocation.Personal),
  ]);

  return {
    project: projectSubagents,
    personal: personalSubagents,
    totalCount: projectSubagents.length + personalSubagents.length,
  };
}

/**
 * Import selected Claude Code subagents
 */
export async function importClaudeCodeSubagents(
  subagents: ClaudeCodeSubagent[],
  options: {
    overwrite?: boolean;
    skipExisting?: boolean;
  } = {}
): Promise<ImportResult[]> {
  const storage = new DroidStorageService(getAgentSettingsManager());

  // Create tasks for importing subagents
  const tasks = subagents.map((subagent) => async (): Promise<ImportResult> => {
    try {
      // Check if already exists
      const existing = await storage.readDroid(
        subagent.metadata.name,
        subagent.location
      );

      if (existing) {
        if (options.skipExisting) {
          return {
            name: subagent.metadata.name,
            success: false,
            message: 'Skipped (already exists)',
            location: subagent.location,
          };
        }
        if (!options.overwrite) {
          return {
            name: subagent.metadata.name,
            success: false,
            message: 'Already exists (use overwrite option)',
            location: subagent.location,
          };
        }
      }

      const content = DroidParser.stringify(
        subagent.systemPrompt,
        subagent.metadata
      );
      await storage.importDroid(content, subagent.location, options.overwrite);

      return {
        name: subagent.metadata.name,
        success: true,
        message: existing ? 'Overwritten' : 'Imported',
        location: subagent.location,
      };
    } catch (error) {
      logException(error, 'Failed to import subagent');

      return {
        name: subagent.metadata.name,
        success: false,
        message:
          error instanceof Error ? error.message : 'Unknown error occurred',
        location: subagent.location,
      };
    }
  });

  // Process imports with concurrency limit
  const { results } = await promisePool(tasks, CONCURRENCY_LIMIT, {
    throwErrors: false,
  });
  return results.filter((r): r is ImportResult => r !== undefined);
}
