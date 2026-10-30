import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';

function compactionCommand(mode: 'compress' | 'handoff'): SlashCommand {
  return {
    name: mode,
    description:
      mode === 'compress'
        ? 'Compress the current session in place. Add instructions to customize the summary.'
        : 'Start a new session with a summary of this conversation.',
    execute: async (
      args: string[],
      context: CommandContext,
      rawArgs?: string
    ): Promise<CommandResult> => {
      if (context.showCompactConfirmation) {
        // Prefer rawArgs to avoid shell-quote operator stringification
        const joined = (rawArgs ?? args.join(' ')).trim();
        const instructions = joined.length > 0 ? joined : undefined;
        // Fold the busy-confirm (§4.1): if a submit-time confirm-interrupt already
        // got the user's consent to stop the run, skip the redundant /compress
        // confirmation and compact directly.
        context.showCompactConfirmation(instructions, {
          skipConfirm: context.busyInterruptConfirmed,
          ...(mode === 'handoff' ? { mode } : {}),
        });
        return { handled: true };
      }
      context.addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.compact.notAvailable'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    },
  };
}

export const compactCommand = compactionCommand('compress');
export const handoffCommand = compactionCommand('handoff');
