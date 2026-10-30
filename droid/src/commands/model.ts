import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';

import { SlashCommand, CommandContext, CommandResult } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { PaneKind } from '@/panes/enums';
import { isMissionOrchestratorSession } from '@/services/mission/sessionTags';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';

// eslint-disable-next-line factory/constants-file-organization
export const modelCommand: SlashCommand = {
  name: 'model',
  description: 'Open model selector',
  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const { addEphemeralSystemMessage, openPane, showSettingsSelector } =
      context;

    const tags = getSessionService().getCurrentSessionTags();
    const isMissionMode = isMissionOrchestratorSession(tags);

    // Open the /model picker pane (§4 Picker variant). It renders the mission
    // orchestrator/worker/validator tabs when opened in Mission mode, and the
    // main/spec tabs otherwise.
    if (openPane) {
      openPane(PaneKind.Model, { missionMode: isMissionMode });
      return { handled: true };
    }

    // Fallback to settings menu focused path when the pane system is unavailable
    if (showSettingsSelector) {
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.openingSettings'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      const settings = getSettingsService().getSettings();
      showSettingsSelector(settings);
      return { handled: true };
    }

    if (!openPane && !showSettingsSelector) {
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.modelNotAvailable'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
    }

    return { handled: true };
  },
};
