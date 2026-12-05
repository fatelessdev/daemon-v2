import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { Metrics } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { getFactoryHome } from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';
import { buildSkillCreationPrompt } from '@factory/utils/skills';

import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { areAutomationMemoryToolsEnabled } from '@/feature-flags/service';
import { MessageType } from '@/hooks/enums';
import type { SkillCreatorMessageComponents } from '@/hooks/skill-creation/types';
import { getI18n } from '@/i18n';
import { getAgentSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

async function getSkillCreatorContext(remoteSessionId?: string): Promise<{
  factoryDir: string;
  existingSkillFilePaths: string[];
}> {
  if (remoteSessionId) {
    const { skills } = await getTuiDaemonAdapter().listSkills(remoteSessionId);
    return {
      // This machine doesn't know the other machine's home directory.
      factoryDir: `~/${getFactoryDirName()}`,
      existingSkillFilePaths: skills.map((skill) => skill.filePath),
    };
  }
  const settings = await getAgentSettingsManager().getResolvedSettings();
  return {
    factoryDir: `${getFactoryHome()}/${getFactoryDirName()}`,
    existingSkillFilePaths: (settings.skills ?? [])
      .filter((s) => s.validationResult.valid)
      .map((s) => s.filePath),
  };
}

/**
 * Generates the skill creator message components.
 * Returns both a user-visible opening line and the full message with hidden instructions.
 * `remoteSessionId` names a session on another machine; the prompt then
 * describes that machine's skills and directories.
 */
export async function getSkillCreatorMessage(
  description: string,
  remoteSessionId?: string
): Promise<SkillCreatorMessageComponents> {
  const { factoryDir, existingSkillFilePaths } =
    await getSkillCreatorContext(remoteSessionId);

  // User-visible opening line (truncate long descriptions)
  const truncatedDesc =
    description.length > 60
      ? `${description.substring(0, 60)}...`
      : description;
  const openingLine = getI18n().t(
    'commands:slashMessages.createSkill.creatingSkill',
    {
      description: truncatedDesc,
    }
  );

  return {
    openingLine,
    instructionsMessage: buildSkillCreationPrompt({
      description,
      projectSkillsDir: `${getFactoryDirName()}/skills`,
      personalSkillsDir: `${factoryDir}/skills`,
      sessionsDir: `${factoryDir}/sessions`,
      existingSkillFilePaths,
      // What registers EditAutomationFiles in a session this machine's
      // droid runs. A session on another machine checks for the tool itself,
      // as the prompt asks.
      automationSkillsEnabled: areAutomationMemoryToolsEnabled(),
    }),
  };
}

// eslint-disable-next-line factory/constants-file-organization
export const createSkillCommand: SlashCommand = {
  name: 'create-skill',
  description: 'Create a reusable skill from the current session',
  execute: async (
    args: string[],
    context: CommandContext,
    rawArgs?: string
  ): Promise<CommandResult> => {
    const { addEphemeralSystemMessage } = context;
    const description = (rawArgs ?? args.join(' ')).trim();

    // Preferred TUI flow: always open the guided overlay (even when description is empty).
    if (context.showCreateSkillFlow) {
      Metrics.addToCounter(Metric.SKILL_CREATE_COMMAND_INVOKED_COUNT, 1);
      context.showCreateSkillFlow(description);
      return { handled: true };
    }

    if (!description) {
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.createSkill.usage'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }

    // Fallback if confirmation UI is not available
    addEphemeralSystemMessage(
      getI18n().t('commands:slashMessages.createSkill.notAvailable'),
      {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      }
    );
    return { handled: true };
  },
};
