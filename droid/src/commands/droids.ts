import { runMenuCommand } from '@/commands/_helpers/menuCommand';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';

interface DroidsCommandContext extends CommandContext {
  showDroidsMenu?: () => void;
}

// eslint-disable-next-line factory/constants-file-organization
export const droidsCommand: SlashCommand = {
  name: 'droids',
  description: 'Manage custom Droids (subagents)',
  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> =>
    runMenuCommand({
      addMessage: context.addEphemeralSystemMessage,
      openMenu: (context as DroidsCommandContext).showDroidsMenu,
      fallbackMessageKey: 'commands:slashMessages.droidsNotAvailable',
      commandName: 'droids',
      errorMessageKey: 'commands:slashMessages.errorOpeningDroidsMenu',
    }),
};
