import { BackendRoute } from '@factory/common/api/backend';
import { SessionPrivacyLevel } from '@factory/common/session';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { getFactoryAppBaseUrl } from '@factory/utils/environment';

import { BackendClient } from '@/api/BackendClient';
import { isSessionInBackend } from '@/api/sessions';
import { CommandContext, CommandResult, SlashCommand } from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import { copyToClipboard } from '@/utils/clipboard';

// eslint-disable-next-line factory/constants-file-organization
export const shareCommand: SlashCommand = {
  name: 'share',
  description: 'Share this session with your organization',
  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const { addEphemeralSystemMessage } = context;

    try {
      const sessionService = getSessionService();
      const currentSessionId = sessionService.getCurrentSessionId();

      if (!currentSessionId) {
        addEphemeralSystemMessage(
          getI18n().t('commands:slashMessages.noActiveSessionToShare'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return { handled: true };
      }

      // A remote droid is shareable when its own machine synced it, which
      // only the backend knows.
      const { remoteDroid } = context;
      const cloudSyncEnabled = remoteDroid
        ? await isSessionInBackend(currentSessionId)
        : (getSettingsService().getSettings().general?.cloudSessionSync ??
          true);
      if (!cloudSyncEnabled) {
        addEphemeralSystemMessage(
          remoteDroid
            ? getI18n().t('commands:slashMessages.shareRemoteNotSynced', {
                machine: remoteDroid.machine,
              })
            : getI18n().t('commands:slashMessages.shareRequiresCloudSync'),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        return { handled: true };
      }
      const backendClient = new BackendClient();
      // Set session privacy to organization (idempotent - safe to call multiple times)
      const response = await backendClient.request({
        route: BackendRoute.UpdatePrivacy,
        params: { sessionId: currentSessionId },
        init: {
          headers: {
            'Content-Type': 'application/json',
          },
          body: JSON.stringify({
            privacyLevel: SessionPrivacyLevel.Organization,
          }),
        },
      });

      if (!response.ok) {
        const errorText = await response.text();
        throw new MetaError('Failed to share session', {
          errorMessage: errorText,
        });
      }

      const shareUrl = `${getFactoryAppBaseUrl()}/sessions/${currentSessionId}`;
      const copied = await copyToClipboard(shareUrl);

      logInfo('[Share Command] Session shared', {
        sessionId: currentSessionId,
      });

      const clipboardStatus = copied
        ? `\n${getI18n().t('commands:slashMessages.urlCopied')}`
        : '';
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.sessionShared', {
          url: shareUrl,
          clipboardStatus,
        }),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );

      return { handled: true };
    } catch (error) {
      logException(error, 'Error sharing session');
      const errorMessage =
        error instanceof Error ? error.message : 'Unknown error';
      addEphemeralSystemMessage(
        getI18n().t('commands:slashMessages.errorSharingSession', {
          message: errorMessage,
        }),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }
  },
};
