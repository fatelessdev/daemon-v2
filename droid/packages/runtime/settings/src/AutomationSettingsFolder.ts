import { EventEmitter } from 'events';
import * as path from 'path';

import { AUTOMATIONS_DIR_NAME } from '@factory/common/automations';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import {
  collectTreeCoverage,
  directoryExists,
  findSkillDirectories,
  isSkillTreeChange,
  loadSkillFile,
} from '../../frontmatter/src';
import { watchTree } from './fileWatchers';

import type { TreeWatch } from './types';
import type { Settings, Skill, SkillSettings } from '@factory/common/settings';

const SKILLS_DIR_NAME = 'skills';
const SKILL_PROMPT_FILE = 'SKILL.md';

function automationRootUnder(resolved: string, root: string): string | null {
  if (!resolved.startsWith(`${root}${path.sep}`)) return null;
  const rest = resolved.slice(root.length + 1);
  const name = rest.split(path.sep)[0];
  return name ? path.join(root, name) : null;
}

/**
 * Resolve the automation scaffold directory that owns `cwd`, or null when
 * `cwd` is not inside an automation directory.
 *
 * Matches the two automation storage locations used by automation discovery
 * (`discoverAllAutomations`):
 * - user-level: `<userAutomationsDir>/<name>/**` (dev/prod isolation is the
 *   caller's concern: pass the automations dir under the resolved user
 *   settings folder, `.factory` or `.factory-dev`)
 * - project-level: `<any>/.factory/automations/<name>/**` (always `.factory`)
 *
 * Returns null when `cwd` is the automations root itself (no specific
 * automation owns it).
 */
export function resolveAutomationRootForCwd(
  cwd: string,
  userAutomationsDir: string
): string | null {
  const resolved = path.resolve(cwd);

  const userRoot = path.resolve(userAutomationsDir);
  const fromUser = automationRootUnder(resolved, userRoot);
  if (fromUser) return fromUser;

  const marker = `${path.sep}.factory${path.sep}${AUTOMATIONS_DIR_NAME}${path.sep}`;
  const markerIndex = resolved.lastIndexOf(marker);
  if (markerIndex >= 0) {
    const rest = resolved.slice(markerIndex + marker.length);
    const name = rest.split(path.sep)[0];
    if (name) {
      return resolved.slice(0, markerIndex + marker.length) + name;
    }
  }

  return null;
}

/**
 * AutomationSettingsFolder - Skills-only settings source for an automation
 * scaffold directory (`~/.factory[-dev]/automations/<name>/` or
 * `<repo>/.factory/automations/<name>/`).
 *
 * Loads `<automationPath>/skills/{name}/SKILL.md` files stamped with
 * `SkillLocation.Automation`. Deliberately loads nothing else from the
 * scaffold (no droids, hooks, commands, or settings.json), so an automation
 * directory can only contribute skills to the settings hierarchy.
 */
export class AutomationSettingsFolder extends EventEmitter {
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
    const skills = await this.loadSkills();
    return skills ? { skills } : {};
  }

  persist = async (_data: Settings): Promise<void> => {
    throw new MetaError('Persistence is not supported for automation skills');
  };

  readSettingsJsonRaw = async (): Promise<Record<string, unknown>> => {
    throw new MetaError('settings.json is not supported for automation skills');
  };

  readSettingsJson = async (): Promise<never> => {
    throw new MetaError('settings.json is not supported for automation skills');
  };

  readHooksFile = async (): Promise<never> => {
    throw new MetaError('hooks.json is not supported for automation skills');
  };

  // Non-persisting folder: no guard parameter, the write contract's
  // commitCheck belongs only to sources that can actually commit.
  patchSettingsJsonRaw = async (
    _patch: Record<string, unknown>
  ): Promise<never> => {
    throw new MetaError('settings.json is not supported for automation skills');
  };

  /**
   * Watch the automation directory for skill changes. Only skills/ matters:
   * scaffold bookkeeping (HEARTBEAT.md, VISUAL.html, memory/, reports/)
   * churns constantly and must not trigger reloads.
   */
  startWatching(): void {
    // A missing root is awaited at its nearest existing ancestor.
    if (this.tree) return;
    this.tree = watchTree({
      root: this.folderPath,
      collect: () =>
        collectTreeCoverage({
          skills: path.join(this.folderPath, SKILLS_DIR_NAME),
        }),
      isRelevant: (eventType, relativePath) =>
        isSkillTreeChange(eventType, this.folderPath, relativePath),
      onChange: () => this.emit('change', { folderPath: this.folderPath }),
    });
  }

  stopWatching(): void {
    this.tree?.close();
    this.tree = null;
  }

  private async loadSkills(): Promise<SkillSettings | undefined> {
    const skillsDir = path.join(this.folderPath, SKILLS_DIR_NAME);

    try {
      const exists = await directoryExists(skillsDir);
      if (!exists) return undefined;

      const skillDirPaths = await findSkillDirectories(skillsDir);
      if (skillDirPaths.length === 0) return undefined;

      const skillPromises = skillDirPaths.map((dirPath) => {
        const promptFile = path.join(dirPath, SKILL_PROMPT_FILE);
        return loadSkillFile(promptFile, SkillLocation.Automation);
      });

      const results = await Promise.all(skillPromises);
      const skills = results.filter((s): s is Skill => s !== null);

      return skills.length > 0 ? skills : undefined;
    } catch (error) {
      logWarn('[Automation] Failed to load skills from automation folder', {
        path: this.folderPath,
        directory: skillsDir,
        error,
      });
      return undefined;
    }
  }
}
