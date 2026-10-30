import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException } from '@factory/logging';

import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getSettingsService } from '@/services/SettingsService';

// eslint-disable-next-line factory/constants-file-organization
export const settingsCommand: SlashCommand = {
  name: 'settings',
  description: 'Configure application settings',
  execute: async (
    args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const {
      addEphemeralSystemMessage,
      showSettingsSelector,
      showRemoteSettings,
      remoteDroid,
    } = context;

    if (remoteDroid) {
      // Never fall back to this machine's settings for a droid elsewhere.
      if (showRemoteSettings) {
        showRemoteSettings({
          machineId: remoteDroid.machineId,
          machine: remoteDroid.computerName,
          cwd: remoteDroid.cwd,
        });
      } else {
        addEphemeralSystemMessage(
          getI18n().t('commands:slashMessages.settingsNotAvailable'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
      }
      return { handled: true };
    }

    try {
      const settings = getSettingsService().getSettings();

      if (showSettingsSelector) {
        showSettingsSelector(settings);
        return { handled: true };
      }

      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.settingsNotAvailable'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );

      return { handled: true };
    } catch (error) {
      logException(error, 'Error loading settings');
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.errorLoadingSettings'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }
  },
};
