import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import { defineCommand } from '@/commands/defineCommand';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';

export const vimCommand: SlashCommand = defineCommand({
  name: 'vim',
  description: 'Toggle vim keybindings for the chat input',
  execute: (args: string[], context: CommandContext): CommandResult => {
    const notify = (message: string): void => {
      context.addEphemeralSystemMessage(message, {
        messageType: MessageType.SystemNotification,
        visibility: MessageVisibility.UserOnly,
      });
    };
    const t = getI18n().t.bind(getI18n());

    const arg = args[0]?.toLowerCase();
    if (arg && arg !== 'on' && arg !== 'off') {
      notify(t('commands:slashMessages.vim.usage', { arg: args[0] }));
      return { handled: true };
    }

    const settingsService = getSettingsService();
    const enabled = arg ? arg === 'on' : !settingsService.getVimMode();
    settingsService.setVimMode(enabled);
    notify(
      enabled
        ? t('commands:slashMessages.vim.enabled')
        : t('commands:slashMessages.vim.disabled')
    );
    return { handled: true };
  },
});
