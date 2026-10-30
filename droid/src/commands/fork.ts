import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException } from '@factory/logging';

import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';

// eslint-disable-next-line factory/constants-file-organization
export const forkCommand: SlashCommand = {
  name: 'fork',
  description: 'Fork the current session',
  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const { addEphemeralSystemMessage, forkSession } = context;

    if (!forkSession) {
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.forkNotAvailable'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }

    try {
      // Forking keeps the current session active: the receipt names the fork's
      // session ID and the `droid --resume` command that opens it elsewhere.
      const newSessionId = await forkSession();
      // A remote droid's fork lives on its machine, where `droid --resume`
      // on this one cannot reach it; the Droids view lists it instead.
      addEphemeralSystemMessage(
        context.remoteDroid
          ? getI18n().t('commands:slashMessages.remoteSessionForked', {
              sessionId: newSessionId,
              machine: context.remoteDroid.machine,
            })
          : getI18n().t('commands:slashMessages.sessionForked', {
              sessionId: newSessionId,
            }),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    } catch (error) {
      logException(error, 'Error forking session');
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.errorForking'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }
  },
};
