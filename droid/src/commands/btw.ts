import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import { defineCommand } from '@/commands/defineCommand';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';

// eslint-disable-next-line factory/constants-file-organization
export const btwCommand: SlashCommand = {
  name: 'btw',
  description: 'Ask a side question without polluting the main transcript',
  execute: (
    args: string[],
    context: CommandContext,
    rawArgs?: string
  ): CommandResult => {
    const { addEphemeralSystemMessage, submitBtwQuestion, openSideChat } =
      context;

    // Prefer the raw argument text — shell-quote turns chars like `?` into
    // operator objects that otherwise surface as "[object Object]".
    const question = (rawArgs ?? args.join(' ')).trim();

    if (!openSideChat || !submitBtwQuestion) {
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.btwNotAvailable'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }

    // The side chat opens even without a question, on its thread so far.
    openSideChat();

    if (question.length > 0) submitBtwQuestion(question);
    return { handled: true };
  },
};

export const sideCommand: SlashCommand = defineCommand({
  ...btwCommand,
  name: 'side',
});
