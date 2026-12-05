import {
  AUTOMATION_FILE_CLI_TOOLS,
  AUTOMATION_MANAGEMENT_CLI_TOOLS,
} from '@factory/droid-core/tools/definitions';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, Metrics } from '@factory/logging';

import { getCommandSession } from '@/commands/_helpers/commandSession';
import { AUTOMATIONS_COMMAND_METRIC } from '@/commands/constants';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { isAirgapEnabled } from '@/environment';
import { areAutomationMemoryToolsEnabled } from '@/feature-flags/service';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';

// The tuple `registerAutomationTools` registers.
const AUTOMATION_TOOLS = AUTOMATION_MANAGEMENT_CLI_TOOLS;
// Enabled for the session while `areAutomationMemoryToolsEnabled`; the tools
// themselves are registered from the same tuple with the automation tools
// and read the same gate on every turn.
const AUTOMATION_FILE_TOOLS = AUTOMATION_FILE_CLI_TOOLS;

function logAutomationsCommand(action: string): void {
  Metrics.addToCounter(AUTOMATIONS_COMMAND_METRIC, 1, { type: action });
}

function getAutomationToolIds(): string[] {
  return [
    ...AUTOMATION_TOOLS,
    ...(areAutomationMemoryToolsEnabled() ? AUTOMATION_FILE_TOOLS : []),
  ].map((tool) => tool.id);
}

/** Creates the `/automations` built-in slash command. */
export function automationsCommand(): SlashCommand {
  return {
    name: 'automations',
    description: 'Manage local scheduled automations',
    execute: async (
      _args: string[],
      context: CommandContext
    ): Promise<CommandResult> => {
      // Automations depend on the Factory backend, which airgap cannot reach.
      if (isAirgapEnabled()) {
        logAutomationsCommand('unavailable_airgap');
        context.addEphemeralSystemMessage(
          getI18n().t('commands:slashMessages.unavailableForDeployment'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return { handled: true };
      }
      // A remote droid's tools live in its daemon, so the manager opens
      // without changing them.
      if (!context.remoteDroid) {
        try {
          getCommandSession(context).enableTools(getAutomationToolIds());
        } catch (error) {
          // The tools are enabled only once saved, so none are: say so
          // rather than open automations the session cannot manage.
          logException(error, 'Failed to enable automation tools');
          context.addEphemeralSystemMessage(
            getI18n().t('commands:slashMessages.errorExecutingCommand', {
              error: error instanceof Error ? error.message : String(error),
            }),
            {
              messageType: MessageType.SystemNotification,
              visibility: MessageVisibility.UserOnly,
            }
          );
          return { handled: true };
        }
      }
      if (context.showAutomationsModal) {
        context.showAutomationsModal();
        logAutomationsCommand('opened_modal');
      }
      return { handled: true };
    },
  };
}
