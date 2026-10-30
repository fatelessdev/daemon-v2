import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logInfo } from '@factory/logging';

import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';

// eslint-disable-next-line factory/constants-file-organization
export const loginCommand: SlashCommand = {
  name: 'login',
  description: 'Log in with Factory',
  execute: async (
    args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const { addEphemeralSystemMessage, showLoginSelector } = context;

    logInfo('Login command initiated');

    if (showLoginSelector) {
      showLoginSelector();
      return { handled: true };
    }

    addEphemeralSystemMessage(
      getI18n().t('commands:slashMessages.login.notAvailable'),
      {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      }
    );

    return { handled: true };
  },
};
