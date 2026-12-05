import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import { defineCommand } from '@/commands/defineCommand';
import type { SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';

export const answerCommand: SlashCommand = defineCommand({
  name: 'answer',
  description: 'Answer pending questions',
  execute: (_args, context) => {
    if (!context.openQueuedAskUser?.()) {
      context.addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.answerNonePending'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
    }
    return { handled: true };
  },
});
