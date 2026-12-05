import { getCommandSessionId } from '@/commands/_helpers/commandSession';
import { SlashCommand, CommandContext, CommandResult } from '@/commands/types';
import { getI18n } from '@/i18n';
import { PaneKind } from '@/panes/enums';

// eslint-disable-next-line factory/constants-file-organization
export const contextCommand: SlashCommand = {
  name: 'context',
  description: 'Show compaction usage and estimated context breakdown',
  execute: (_args: string[], context: CommandContext): CommandResult => {
    const sessionId = getCommandSessionId(context);
    if (!sessionId) {
      context.receipt?.(getI18n().t('commands:slashMessages.noActiveSession'));
      return { handled: true, shouldRunAgent: false };
    }

    context.openPane?.(PaneKind.Context, { sessionId });
    return { handled: true, shouldRunAgent: false };
  },
};
