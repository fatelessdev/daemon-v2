import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { isEnterpriseTier } from '@factory/utils/organization/subscription/utils';

import { rejectUnsupportedCliHostedAction } from '@/commands/deploymentAvailability';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getAgentSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';

// eslint-disable-next-line factory/constants-file-organization
export const limitsCommand: SlashCommand = {
  name: 'limits',
  description: 'Manage token usage limits and overage preferences',
  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const { addEphemeralSystemMessage, showTokenLimitChoice } = context;

    // Enterprise orgs manage limits through the web dashboard
    const orgTier = getAgentSettingsManager().getOrgTier();
    const isEnterprise = isEnterpriseTier(orgTier);

    if (isEnterprise) {
      if (
        rejectUnsupportedCliHostedAction(
          getRuntimeAuthConfig,
          addEphemeralSystemMessage
        )
      ) {
        return { handled: true, shouldRunAgent: false };
      }
      const settingsUrl = `${getEnv().appBaseUrl}/settings/usage`;
      addEphemeralSystemMessage(
        `Enterprise usage and limits are managed through your dashboard: ${settingsUrl}`,
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }

    if (!showTokenLimitChoice) {
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.limits.notAvailable'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }

    showTokenLimitChoice();
    return { handled: true };
  },
};
