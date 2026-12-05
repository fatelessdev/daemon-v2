import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException, logInfo } from '@factory/logging';
import { SettingsOrigin } from '@factory/runtime/settings';

import { McpCommandResult } from '@/commands/mcp/types';
import { waitForOrgSettings } from '@/commands/mcp/utils';
import { getI18n } from '@/i18n';
import { getAgentMcpSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';

export async function handleRemoveCommand(
  name: string
): Promise<McpCommandResult> {
  try {
    const t = getI18n().t;
    // The copy of the organization settings an earlier process saved can name
    // an owner the administrator changed since.
    await waitForOrgSettings();
    const settingsManager = getAgentMcpSettingsManager();
    const owner = await settingsManager.getMcpServerOwner(name);
    if (!owner) {
      return {
        success: false,
        error: t('commands:mcp.remove.serverNotFound', { name }),
      };
    }

    if (owner.origin === SettingsOrigin.UserCloud) {
      return {
        success: false,
        error: t('commands:mcp.remove.cannotRemoveUserCloud', {
          name: owner.name,
        }),
      };
    }

    if (owner.isManaged) {
      return {
        success: false,
        error: t('commands:mcp.remove.cannotRemoveManaged', { name }),
      };
    }

    const removed = await settingsManager.removeMcpServer(
      name,
      SettingsLevel.User
    );

    // An organization server keeps its name: only an entry of the member
    // that it hides can go.
    const orgName = owner.source === SettingsLevel.Org ? owner.name : undefined;
    if (!removed) {
      return {
        success: false,
        error:
          orgName === undefined
            ? t('commands:mcp.remove.serverNotFound', { name })
            : t('commands:mcp.remove.cannotRemoveOrg', { name: orgName }),
      };
    }

    logInfo('Removed MCP server via CLI command', { name });
    return {
      success: true,
      message:
        orgName === undefined
          ? t('commands:mcp.remove.removed', { name })
          : t('commands:mcp.remove.removedHiddenByOrg', { name, orgName }),
    };
  } catch (error) {
    logException(error, 'Error removing MCP server');
    return {
      success: false,
      error: getI18n().t('commands:mcp.remove.removeError', {
        message: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
}
