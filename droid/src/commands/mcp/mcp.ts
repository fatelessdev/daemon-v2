import { McpServerStatus } from '@factory/droid-sdk-core/protocol/droid';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException } from '@factory/logging';

import { runMenuCommand } from '@/commands/_helpers/menuCommand';
import { defineCommand } from '@/commands/defineCommand';
import type {
  CommandContext,
  CommandResult,
  SlashCommand,
} from '@/commands/types';
import { MessageType } from '@/hooks/enums';
import { getI18n } from '@/i18n';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';

function addMcpMessage(context: CommandContext, content: string): void {
  context.addEphemeralSystemMessage(content, {
    messageType: MessageType.SystemNotification,
    visibility: MessageVisibility.UserOnly,
  });
}

async function disableConfigurableServers(
  context: CommandContext
): Promise<void> {
  const sessionId = getSessionService().getCurrentSessionId();
  if (!sessionId) {
    addMcpMessage(
      context,
      getI18n().t('commands:slashMessages.noActiveSession')
    );
    return;
  }

  try {
    const adapter = getTuiDaemonAdapter();
    const { servers } = await adapter.listMcpServers(sessionId);
    const enabledConfigurableServers = servers.filter(
      (server) =>
        server.source !== SettingsLevel.Org &&
        server.status !== McpServerStatus.Disabled
    );

    if (enabledConfigurableServers.length === 0) {
      addMcpMessage(context, getI18n().t('commands:mcp.offAlreadyDisabled'));
      return;
    }

    for (const server of enabledConfigurableServers) {
      const result = await adapter.toggleMcpServer(
        sessionId,
        server.name,
        false
      );
      if (!result.success) {
        throw new Error(getI18n().t('commands:mcp.unexpectedError'));
      }
    }

    addMcpMessage(
      context,
      getI18n().t('commands:mcp.offSuccess', {
        count: enabledConfigurableServers.length,
      })
    );
  } catch (error) {
    logException(error, 'Failed to disable configurable MCP servers');
    addMcpMessage(
      context,
      getI18n().t('commands:mcp.offError', {
        message:
          error instanceof Error
            ? error.message
            : getI18n().t('commands:mcp.unexpectedError'),
      })
    );
  }
}

function openConnectorsManager(
  args: string[],
  context: CommandContext,
  commandName: string
): CommandResult {
  return runMenuCommand({
    addMessage: context.addEphemeralSystemMessage,
    openMenu: args.length === 0 ? context.showMcpManager : undefined,
    fallbackMessageKey:
      args.length === 0
        ? 'commands:mcp.uiNotAvailable'
        : 'commands:mcp.useInteractiveManager',
    commandName,
    errorMessageKey: 'commands:mcp.openError',
  });
}

export const connectorsCommand: SlashCommand = defineCommand({
  name: 'connectors',
  description: 'Manage connectors and MCP servers',

  execute: (args: string[], context: CommandContext): CommandResult =>
    openConnectorsManager(args, context, 'connectors'),
});

export const mcpCommand: SlashCommand = defineCommand({
  name: 'mcp',
  description: 'Manage MCP servers (/mcp off disables configurable servers)',

  execute: async (
    args: string[],
    context: CommandContext
  ): Promise<CommandResult> => {
    if (args.length === 1 && args[0]?.toLowerCase() === 'off') {
      await disableConfigurableServers(context);
      return { handled: true, shouldRunAgent: false };
    }

    return openConnectorsManager(args, context, 'mcp');
  },
});
