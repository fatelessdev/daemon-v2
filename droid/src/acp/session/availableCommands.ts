import type { AvailableCommand } from '@/acp/types';

import type { SkillInfo } from '@factory/droid-sdk-core/protocol/droid';

/**
 * ACP advertises user-invocable skills as slash commands. The session worker
 * resolves a leading `/skill` in the prompt text itself.
 */
export function buildAcpAvailableCommands(
  skills: SkillInfo[]
): AvailableCommand[] {
  return skills
    .filter((skill) => skill.enabled !== false && skill.userInvocable !== false)
    .sort((a, b) => a.name.localeCompare(b.name))
    .map((skill) => ({
      name: skill.name,
      description: skill.description || 'No description provided',
    }));
}
