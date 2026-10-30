/**
 * SkillCommandsLoader - Registers user-invocable skills as slash commands
 *
 * Skills with `user-invocable: true` (or not set, since it defaults to true)
 * are registered as slash commands, allowing users to invoke them via `/skill-name`.
 */
import { SlashCommandSource } from '@/commands/enums';
import { commandRegistry } from '@/commands/registry';
import {
  buildSlashCommandsForSkills,
  isUserInvocableSkill,
} from '@/commands/skills/BuildSlashCommandsForSkills';
import { getSessionService } from '@/services/SessionService';
import { getEffectiveSkillsResolution } from '@/skills/builtin';
import { computeSessionVisibleSkillsCount } from '@/skills/resolveEffectiveSkills';

import type { Skill } from '@factory/common/settings';

class SkillCommandsLoader {
  /**
   * Get user-invocable skills from builtin + filesystem skills.
   * Filters to skills that are:
   * - Valid (validationResult.valid === true)
   * - Enabled (enabled !== false)
   * - User-invocable (userInvocable !== false)
   */
  public async getUserInvocableSkills(): Promise<{
    skills: Skill[];
    skillsCount: number;
  }> {
    const resolution = await getEffectiveSkillsResolution({
      ignoreSessionBuiltinSkillPolicy: true,
    });
    const skills = resolution.effectiveSkills;

    return {
      skills: skills.filter(isUserInvocableSkill),
      skillsCount: computeSessionVisibleSkillsCount(
        resolution,
        getSessionService().areBuiltinSkillsDisabled()
      ),
    };
  }

  /**
   * Atomically swaps the registered skill slash commands. Every producer owns
   * only its source layer; the registry resolves cross-source precedence.
   */
  public registerSkills(skills: Skill[]): void {
    const { commands } = buildSlashCommandsForSkills({
      skills,
      existingCommandNamesLowercase: new Set(),
    });

    commandRegistry.replaceSource(SlashCommandSource.Skill, commands);
  }

  public unregisterAll(): void {
    commandRegistry.replaceSource(SlashCommandSource.Skill, []);
  }
}

export const skillCommandsLoader = new SkillCommandsLoader();
