import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logInfo } from '@factory/logging';
import { hasMissionV2SessionTag } from '@factory/utils/session';

import { getCommandSession } from '@/commands/_helpers/commandSession';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { renameDroid } from '@/services/droids-view/droidActions';

// eslint-disable-next-line factory/constants-file-organization
export const renameCommand: SlashCommand = {
  name: 'rename',
  description: 'Rename the current session',
  execute: async (
    args: string[],
    context: CommandContext,
    rawArgs?: string
  ): Promise<CommandResult> => {
    const { addEphemeralSystemMessage } = context;

    const title = (rawArgs ?? args.join(' ')).trim();
    if (!title) {
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.renameUsage'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }

    const session = getCommandSession(context);
    const { sessionId } = session;
    if (!sessionId) {
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.noActiveSessionToRename'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }

    try {
      const tags = session.getTags();
      await renameDroid(
        {
          sessionId,
          machineId: context.session?.machineId ?? LOCAL_MACHINE_ID,
        },
        title,
        { missionSession: hasMissionV2SessionTag(tags ?? undefined) }
      );

      logInfo('[Rename Command] Session renamed', {
        sessionId,
        length: title.length,
      });

      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.sessionRenamed'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );

      return { handled: true };
    } catch (error) {
      logException(error, 'Error renaming session');
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.errorRenamingSession'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }
  },
};
