import { EventEmitter } from 'events';
import * as fs from 'fs';
import * as path from 'path';

import chokidar, { FSWatcher } from 'chokidar';

import { AUTOMATIONS_DIR_NAME } from '@factory/common/automations';
import { SkillLocation } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import {
  collectSkillFilesSync,
  directoryExists,
  findSkillDirectories,
  loadSkillFile,
} from '../../frontmatter/src';

import type { Settings, Skill, SkillSettings } from '@factory/common/settings';

const SKILLS_DIR_NAME = 'skills';
const SKILL_PROMPT_FILE = 'SKILL.md';

const DEBOUNCE_MS = 300;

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

  private watcher: FSWatcher | null = null;

  private debounceTimer: NodeJS.Timeout | null = null;

  private rebuildDebounceTimer: NodeJS.Timeout | null = null;

  private isWatching = false;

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

  // Non-persisting folder: no guard parameter, the write contract's
  // commitCheck belongs only to sources that can actually commit.
  patchSettingsJsonRaw = async (
    _patch: Record<string, unknown>
  ): Promise<never> => {
    throw new MetaError('settings.json is not supported for automation skills');
  };

  /**
   * Watch the automation directory for skill changes. Watches the base
   * folder so creation of `skills/` triggers a rebuild, and seeds individual
   * SKILL.md files so edits at any depth are detected (mirrors
   * AgentSettingsFolder's skills watching).
   */
  startWatching(): void {
    if (this.isWatching) return;
    this.isWatching = true;

    if (!fs.existsSync(this.folderPath)) return;

    this.createWatcher();
  }

  stopWatching(): void {
    if (!this.isWatching) return;
    this.isWatching = false;

    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
      this.debounceTimer = null;
    }

    if (this.rebuildDebounceTimer) {
      clearTimeout(this.rebuildDebounceTimer);
      this.rebuildDebounceTimer = null;
    }

    if (this.watcher) {
      this.watcher.close().catch((error) => {
        logWarn('[Automation] Error closing automation skills watcher', {
          error,
        });
      });
      this.watcher = null;
    }
  }

  private scheduleRebuild(): void {
    if (this.rebuildDebounceTimer) {
      clearTimeout(this.rebuildDebounceTimer);
    }
    this.rebuildDebounceTimer = setTimeout(() => {
      this.rebuildDebounceTimer = null;
      this.rebuildWatcher();
    }, DEBOUNCE_MS);
  }

  private rebuildWatcher(): void {
    if (this.watcher) {
      this.watcher.close().catch((error) => {
        logWarn(
          '[Automation] Error closing automation skills watcher during rebuild',
          {
            error,
          }
        );
      });
      this.watcher = null;
    }

    this.createWatcher();
    this.scheduleChange();
  }

  private createWatcher(): void {
    // Watch the skills dir (not the whole scaffold): automation runs churn
    // memory/, reports/, and VISUAL.html constantly, and those must not
    // trigger settings reloads. The base folder is watched at depth 0 only
    // so `skills/` creation is detected.
    const watchTargets: string[] = [this.folderPath];

    const skillsDir = path.join(this.folderPath, SKILLS_DIR_NAME);
    if (fs.existsSync(skillsDir)) {
      watchTargets.push(skillsDir);
      collectSkillFilesSync(skillsDir, watchTargets);
    }

    const knownTargets = new Set(watchTargets);

    this.watcher = chokidar.watch(watchTargets, {
      ignoreInitial: true,
      depth: 0,
      atomic: true,
    });

    this.watcher.on('all', (event, filePath) => {
      if (event === 'addDir' || event === 'add') {
        if (!knownTargets.has(filePath)) {
          if (this.isRelevantPath(filePath)) {
            this.scheduleRebuild();
          }
        }
        return;
      }
      if (this.isRelevantPath(filePath)) {
        this.scheduleChange();
      }
    });

    this.watcher.on('error', (error) => {
      logWarn('[Automation] Automation skills watcher error', { error });
    });
  }

  /**
   * Only paths under `skills/` (or the skills dir itself) are relevant.
   * Scaffold bookkeeping files (HEARTBEAT.md, VISUAL.html, memory/, reports/)
   * live directly under the base folder and must not trigger reloads.
   */
  private isRelevantPath(filePath: string): boolean {
    const skillsDir = path.join(this.folderPath, SKILLS_DIR_NAME);
    return (
      filePath === skillsDir || filePath.startsWith(`${skillsDir}${path.sep}`)
    );
  }

  private scheduleChange(): void {
    if (this.debounceTimer) {
      clearTimeout(this.debounceTimer);
    }
    this.debounceTimer = setTimeout(() => {
      this.debounceTimer = null;
      this.emit('change', { folderPath: this.folderPath });
    }, DEBOUNCE_MS);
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
