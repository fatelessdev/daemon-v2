import open from 'open';

import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { logException, logWarn } from '@factory/logging';
import {
  getCustomerPremAuthSnapshot,
  getCustomerPremOrigin,
} from '@factory/runtime/auth';

import type {
  CommandContext,
  CommandResult,
  SlashCommand,
} from '@/commands/types';
import { getEnv, getRuntimeAuthConfig } from '@/environment';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { PaneKind } from '@/panes/enums';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { RuntimeAuthConfig } from '@factory/runtime/auth';

let accountInvocationGeneration = 0;

function formatAccountValue(value: string): string {
  return sanitizeTerminalDisplayText(value, { stripSgr: true })
    .replace(/\s+/g, ' ')
    .trim();
}

function showAccountLines(context: CommandContext, lines: string[]): void {
  if (context.openPane) {
    context.openPane(PaneKind.Account, { lines });
    return;
  }
  context.addEphemeralSystemMessage(
    [getI18n().t('commands:slashMessages.account.title'), ...lines].join('\n'),
    {
      messageType: MessageType.SystemNotification,
      visibility: MessageVisibility.UserOnly,
    }
  );
}

async function getCustomerAccountLines(
  config: Readonly<RuntimeAuthConfig>,
  deploymentLine: string
): Promise<string[]> {
  const t = getI18n().t;
  try {
    const snapshot = await getCustomerPremAuthSnapshot(config, {
      readOnly: true,
    });
    if (snapshot) {
      const organizationId = snapshot.activeOrganizationId;
      return [
        deploymentLine,
        t('commands:slashMessages.account.status', {
          value: t('common:statusCommand.authenticated'),
        }),
        t('commands:slashMessages.account.userId', {
          value: formatAccountValue(snapshot.identity.userId),
        }),
        t('commands:slashMessages.account.organization', {
          value: organizationId
            ? formatAccountValue(organizationId)
            : t('commands:slashMessages.account.organizationNotSelected'),
        }),
      ];
    }
    return [
      deploymentLine,
      t('commands:slashMessages.account.status', {
        value: t('common:statusCommand.notAuthenticated'),
      }),
      t('commands:slashMessages.account.signInHint'),
    ];
  } catch (error) {
    logWarn('Unable to load account information', {
      errorName: error instanceof Error ? error.name : 'NonError',
    });
    return [deploymentLine, t('commands:slashMessages.account.unavailable')];
  }
}

// eslint-disable-next-line factory/constants-file-organization
export const accountCommand: SlashCommand = {
  name: 'account',
  description: 'Open Factory account in your browser',
  execute: async (
    _args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    const invocationGeneration = ++accountInvocationGeneration;
    const t = getI18n().t;
    try {
      const config = getRuntimeAuthConfig();
      if (!config.airgapEnabled && !getCustomerPremOrigin(config)) {
        const accountUrl = `${getEnv().appBaseUrl}/settings`;
        context.addEphemeralSystemMessage(
          t('commands:slashMessages.account.opening', { url: accountUrl }),
          {
            messageType: MessageType.SystemNotification,
            visibility: MessageVisibility.UserOnly,
          }
        );
        await open(accountUrl);
        return { handled: true };
      }
      const deploymentLine = t('commands:slashMessages.account.deployment', {
        value: config.airgapEnabled
          ? t('commands:slashMessages.account.airgap')
          : formatAccountValue(getCustomerPremOrigin(config) ?? 'Factory'),
      });

      if (config.airgapEnabled) {
        showAccountLines(context, [
          deploymentLine,
          t('commands:slashMessages.account.status', {
            value: t('commands:slashMessages.account.airgap'),
          }),
        ]);
      } else {
        const lines = await getCustomerAccountLines(config, deploymentLine);
        if (invocationGeneration !== accountInvocationGeneration) {
          return { handled: true, shouldRunAgent: false };
        }
        showAccountLines(context, lines);
      }
    } catch (error) {
      logException(error, 'Error opening account page');
      context.addEphemeralSystemMessage(
        t('commands:slashMessages.account.failed'),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
      return { handled: true };
    }
    return { handled: true, shouldRunAgent: false };
  },
};
