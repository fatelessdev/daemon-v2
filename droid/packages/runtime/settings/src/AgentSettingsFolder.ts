import { EventEmitter } from 'events';
import * as path from 'path';

import {
  CommandSource,
  type CustomCommand,
  type CustomCommandSettings,
  type Settings,
  type Skill,
  type SkillSettings,
} from '@factory/common/settings';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { getFactoryHome } from '../../cli/src';
import {
  collectTreeCoverage,
  directoryExists,
  findCommandFiles,
  findSkillDirectories,
  isSkillTreeChange,
  loadCommandFile,
  loadSkillFile,
} from '../../frontmatter/src';
import { isPathEqualOrDescendant } from '../../shell/src/path-comparison';
import { AGENT_DIR_NAME, AGENTS_DIR_NAME } from './constants';
import { watchTree } from './fileWatchers';

import type { TreeWatch } from './types';
import type * as fs from 'fs';

const SKILLS_DIR_NAME = 'skills';
const COMMANDS_DIR_NAME = 'commands';
const SKILL_PROMPT_FILE = 'SKILL.md';

export class AgentSettingsFolder extends EventEmitter {
  private readonly folderPath: string;

  private tree: TreeWatch | null = null;

  constructor(folderPath: string, watch = false) {
    super();
    this.folderPath = folderPath;
    if (watch) {
      this.startWatching();
    }
  }

  getFolderPath(): string {
    return this.folderPath;
  }

  async load(): Promise<Settings> {
    const [skills, commands] = await Promise.all([
      this.loadSkills(),
      this.loadCommands(),
    ]);
    return { skills, commands };
  }

  persist = async (_data: Settings): Promise<void> => {
    throw new MetaError('Persistence is not supported for .agent settings');
  };

  readSettingsJsonRaw = async (): Promise<Record<string, unknown>> => {
    throw new MetaError('settings.json is not supported for .agent settings');
  };

  readSettingsJson = async (): Promise<never> => {
    throw new MetaError('settings.json is not supported for .agent settings');
  };

  readHooksFile = async (): Promise<never> => {
    throw new MetaError('hooks.json is not supported for .agent settings');
  };

  // Non-persisting folder: no guard parameter, the write contract's
  // commitCheck belongs only to sources that can actually commit.
  patchSettingsJsonRaw = async (
    _patch: Record<string, unknown>
  ): Promise<never> => {
    throw new MetaError('settings.json is not supported for .agent settings');
  };

  /** Start watching for changes to skill and command files. */
  startWatching(): void {
    // A missing root is awaited at its nearest existing ancestor.
    if (this.tree) return;
    this.tree = watchTree({
      root: this.folderPath,
      collect: () =>
        collectTreeCoverage({
          skills: path.join(this.folderPath, SKILLS_DIR_NAME),
          commands: path.join(this.folderPath, COMMANDS_DIR_NAME),
        }),
      isRelevant: (eventType, relativePath) =>
        this.isRelevantChange(eventType, relativePath),
      onChange: () => this.emit('change', { folderPath: this.folderPath }),
    });
  }

  stopWatching(): void {
    this.tree?.close();
    this.tree = null;
  }

  /** Whether a watcher event can change the loaded skills or commands. */
  isRelevantChange(
    eventType: fs.WatchEventType,
    relativePath: string
  ): boolean {
    return (
      relativePath.split('/')[0]?.toLowerCase() === COMMANDS_DIR_NAME ||
      isSkillTreeChange(eventType, this.folderPath, relativePath)
    );
  }

  private async loadSkills(): Promise<SkillSettings | undefined> {
    const skillsDir = path.join(this.folderPath, SKILLS_DIR_NAME);

    try {
      const exists = await directoryExists(skillsDir);
      if (!exists) return undefined;

      const skillDirPaths = await findSkillDirectories(skillsDir);
      if (skillDirPaths.length === 0) return undefined;

      const location = AgentSettingsFolder.determineLocation(this.folderPath);

      const skillPromises = skillDirPaths.map((dirPath) => {
        const promptFile = path.join(dirPath, SKILL_PROMPT_FILE);
        return loadSkillFile(promptFile, location);
      });

      const results = await Promise.all(skillPromises);
      const skills = results.filter((s): s is Skill => s !== null);

      return skills.length > 0 ? skills : undefined;
    } catch (error) {
      logWarn('Failed to load skills from .agent folder', {
        path: this.folderPath,
        directory: skillsDir,
        error,
      });
      return undefined;
    }
  }

  private static determineLocation(folderPath: string): SkillLocation {
    const homeAgentDir = path.join(getFactoryHome(), AGENT_DIR_NAME);
    const homeAgentsDir = path.join(getFactoryHome(), AGENTS_DIR_NAME);
    if (
      isPathEqualOrDescendant(folderPath, homeAgentDir) ||
      isPathEqualOrDescendant(folderPath, homeAgentsDir)
    ) {
      return SkillLocation.Personal;
    }
    return SkillLocation.Project;
  }

  // ===========================================================================
  // Commands (commands/*)
  // ===========================================================================

  private async loadCommands(): Promise<CustomCommandSettings | undefined> {
    const commandsDir = path.join(this.folderPath, COMMANDS_DIR_NAME);

    try {
      const exists = await directoryExists(commandsDir);
      if (!exists) return undefined;

      const filePaths = await findCommandFiles(commandsDir);
      if (filePaths.length === 0) return undefined;

      const source = AgentSettingsFolder.determineCommandSource(
        this.folderPath
      );

      const commandPromises = filePaths.map((fp) =>
        loadCommandFile(fp, source)
      );

      const results = await Promise.all(commandPromises);
      const commands = results.filter((c): c is CustomCommand => c !== null);

      return commands.length > 0 ? commands : undefined;
    } catch (error) {
      logWarn('Failed to load commands from .agent folder', {
        path: this.folderPath,
        directory: commandsDir,
        error,
      });
      return undefined;
    }
  }

  private static determineCommandSource(folderPath: string): CommandSource {
    const homeAgentDir = path.join(getFactoryHome(), AGENT_DIR_NAME);
    const homeAgentsDir = path.join(getFactoryHome(), AGENTS_DIR_NAME);
    if (
      isPathEqualOrDescendant(folderPath, homeAgentDir) ||
      isPathEqualOrDescendant(folderPath, homeAgentsDir)
    ) {
      return CommandSource.Global;
    }
    return CommandSource.Workspace;
  }
}
