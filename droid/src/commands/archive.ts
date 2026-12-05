import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import { getCommandSession } from '@/commands/_helpers/commandSession';
import { defineCommand } from '@/commands/defineCommand';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getSessionService } from '@/services/SessionService';

export const archiveCommand: SlashCommand = defineCommand({
  name: 'archive',
  description:
    'Archive the current session (continuing it or unarchiving it from /sessions brings it back)',
  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const { addEphemeralSystemMessage, showArchiveConfirmation } = context;
    const notify = (key: string) =>
      addEphemeralSystemMessage(getI18n().t(key), {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      });

    const session = getCommandSession(context);
    const currentSessionId = session.sessionId;

    // Fresh sessions are a no-op, mirroring /sessions (which lists only
    // non-empty sessions): archiving an empty session would just clutter the
    // Archived tab.
    // A remote droid's transcript is on its own machine, not in this
    // machine's session files.
    if (
      !currentSessionId ||
      (!context.remoteDroid &&
        !getSessionService().sessionHasMessages(currentSessionId))
    ) {
      notify('commands:slashMessages.archiveNothingToArchive');
      return { handled: true };
    }

    // Only the main chat's session keeps its archive state here; a host's
    // other session lists only live sessions.
    if (session.getArchivedAt()) {
      notify('commands:slashMessages.archiveAlreadyArchived');
      return { handled: true };
    }

    if (!showArchiveConfirmation) {
      notify('commands:slashMessages.archiveNotAvailable');
      return { handled: true };
    }

    showArchiveConfirmation();
    return { handled: true };
  },
});
