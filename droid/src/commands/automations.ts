import {
  createAutomationCliTool,
  deleteAutomationCliTool,
  editAutomationCliTool,
  listAutomationsCliTool,
  readAutomationCliTool,
  runAutomationCliTool,
} from '@factory/droid-core/tools/definitions';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { Metrics } from '@factory/logging';

import { AUTOMATIONS_COMMAND_METRIC } from '@/commands/constants';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { isAirgapEnabled } from '@/environment';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getDeferredToolsService } from '@/services/deferredTools/DeferredToolsService';
import { getSessionService } from '@/services/SessionService';

const AUTOMATION_TOOLS = [
  createAutomationCliTool,
  listAutomationsCliTool,
  readAutomationCliTool,
  editAutomationCliTool,
  deleteAutomationCliTool,
  runAutomationCliTool,
];

function logAutomationsCommand(action: string): void {
  Metrics.addToCounter(AUTOMATIONS_COMMAND_METRIC, 1, { type: action });
}

function enableAndLoadAutomationToolsForSession(sessionId: string): void {
  const sessionService = getSessionService();
  const currentEnabled = sessionService.getEnabledToolIds();
  const nextEnabled = new Set(currentEnabled);
  for (const tool of AUTOMATION_TOOLS) {
    nextEnabled.add(tool.id);
  }
  if (AUTOMATION_TOOLS.some((tool) => !currentEnabled.includes(tool.id))) {
    sessionService.setEnabledToolIds([...nextEnabled]);
  }
  getDeferredToolsService().markLoadedBatch(
    sessionId,
    AUTOMATION_TOOLS.map((tool) => tool.llmId ?? tool.id)
  );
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
      const sessionId = getSessionService().getCurrentSessionId();
      // A remote droid's tools live in its machine's session, not this one.
      if (sessionId && !context.remoteDroid) {
        enableAndLoadAutomationToolsForSession(sessionId);
      }
      if (context.showAutomationsModal) {
        context.showAutomationsModal();
        logAutomationsCommand('opened_modal');
      }
      return { handled: true };
    },
  };
}
