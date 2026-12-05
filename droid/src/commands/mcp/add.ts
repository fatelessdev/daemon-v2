import shellQuote from 'shell-quote';

import { McpServerConfig } from '@factory/common/settings';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException, logInfo } from '@factory/logging';
import { SettingsOrigin } from '@factory/runtime/settings';

import { AddCommandOptions, McpCommandResult } from '@/commands/mcp/types';
import { waitForOrgSettings } from '@/commands/mcp/utils';
import { getI18n } from '@/i18n';
import { getAgentMcpSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';

function looksLikeHttpUrl(str: string): boolean {
  const trimmed = str.trim().toLowerCase();
  return trimmed.startsWith('http://') || trimmed.startsWith('https://');
}

export async function handleAddCommand(
  name: string,
  commandOrUrl: string,
  options: AddCommandOptions
): Promise<McpCommandResult> {
  try {
    const t = getI18n().t;
    // Default type to 'stdio', allow override via options
    const type = options.type || 'stdio';

    // Validate type
    if (type !== 'stdio' && type !== 'http' && type !== 'sse') {
      return {
        success: false,
        error: t('commands:mcp.add.invalidServerType', { type }),
      };
    }

    // Validate that options are appropriate for the server type
    if (type !== 'stdio' && options.env && options.env.length > 0) {
      return {
        success: false,
        error: t('commands:mcp.add.envOnlyStdio'),
      };
    }

    if (type === 'stdio' && options.header && options.header.length > 0) {
      return {
        success: false,
        error: t('commands:mcp.add.headerOnlyHttp'),
      };
    }

    // The copy of the organization settings an earlier process saved has
    // neither a server nor a policy the administrator added since.
    await waitForOrgSettings();
    const settingsManager = getAgentMcpSettingsManager();

    // Check if server already exists
    const [existingServers, owner] = await Promise.all([
      settingsManager.getMcpServers(),
      settingsManager.getMcpServerOwner(name),
    ]);
    // Removing the entry first, as the message below advises, does not free
    // a name an organization server owns.
    if (owner?.source === SettingsLevel.Org) {
      return {
        success: false,
        error: t('commands:mcp.add.nameUsedByOrg', { name: owner.name }),
      };
    }
    // A local entry replaces a user server (cloud) with its name.
    const existingServer =
      owner && owner.origin !== SettingsOrigin.UserCloud
        ? existingServers[owner.name]
        : undefined;
    if (existingServer) {
      let configDetails = '';
      if (existingServer.type === 'http' || existingServer.type === 'sse') {
        configDetails = t(
          existingServer.type === 'sse'
            ? 'commands:mcp.add.configTypeSse'
            : 'commands:mcp.add.configTypeHttp',
          {
            url: existingServer.url,
            headers:
              Object.keys(existingServer.headers || {}).join(', ') || 'none',
            disabled: String(existingServer.disabled || false),
          }
        );
      } else {
        configDetails = t('commands:mcp.add.configTypeStdio', {
          command: existingServer.command,
          args: JSON.stringify(existingServer.args || []),
          env: Object.keys(existingServer.env || {}).join(', ') || 'none',
          disabled: String(existingServer.disabled || false),
        });
      }

      return {
        success: false,
        error: t('commands:mcp.add.serverAlreadyExists', {
          name,
          configDetails,
        }),
      };
    }

    let serverConfig: McpServerConfig;
    let successMessage: string;

    if (type !== 'stdio') {
      // Parse HTTP headers
      const headers: Record<string, string> = {};
      if (options.header) {
        for (const headerVar of options.header) {
          const colonIndex = headerVar.indexOf(':');
          if (colonIndex === -1) {
            return {
              success: false,
              error: t('commands:mcp.add.invalidHeaderFormat', {
                header: headerVar,
              }),
            };
          }
          const key = headerVar.slice(0, colonIndex).trim();
          const value = headerVar.slice(colonIndex + 1).trim();
          if (!key || !value) {
            return {
              success: false,
              error: t('commands:mcp.add.invalidHeaderFormat', {
                header: headerVar,
              }),
            };
          }
          headers[key] = value;
        }
      }

      // Validate URL format
      try {
        const _ = new URL(commandOrUrl);
      } catch (_error) {
        return {
          success: false,
          error: t('commands:mcp.add.invalidUrlFormat', { url: commandOrUrl }),
        };
      }

      const remoteConfig = {
        url: commandOrUrl,
        headers: Object.keys(headers).length > 0 ? headers : undefined,
        ...(options.oauth === false ? ({ oauth: false } as const) : {}),
        disabled: false,
      };
      serverConfig =
        type === 'http'
          ? { ...remoteConfig, type: 'http' }
          : { ...remoteConfig, type: 'sse' };

      successMessage = t(
        type === 'sse'
          ? 'commands:mcp.add.addedSse'
          : 'commands:mcp.add.addedHttp',
        {
          name,
          url: commandOrUrl,
        }
      );
    } else {
      // type === 'stdio'

      // Parse environment variables
      const env: Record<string, string> = {};
      if (options.env) {
        for (const envVar of options.env) {
          const [key, ...valueParts] = envVar.split('=');
          if (!key || valueParts.length === 0) {
            return {
              success: false,
              error: t('commands:mcp.add.invalidEnvFormat', { envVar }),
            };
          }
          env[key] = valueParts.join('=');
        }
      }

      // Parse command and args using shell-quote to handle quoted strings properly
      // First, remove outer quotes if present (for wrapping the entire command)
      let commandString = commandOrUrl.trim();
      if (
        (commandString.startsWith('"') && commandString.endsWith('"')) ||
        (commandString.startsWith("'") && commandString.endsWith("'"))
      ) {
        commandString = commandString.slice(1, -1);
      }

      // Check if user is trying to add a remote URL without specifying transport
      // This check happens after stripping quotes so it works with quoted URLs
      if (!options.type && looksLikeHttpUrl(commandString)) {
        return {
          success: false,
          error: t('commands:mcp.add.looksLikeUrl', {
            command: commandString,
            name,
            commandOrUrl,
          }),
        };
      }

      // Then use shell-quote to parse arguments that may contain quoted strings with spaces
      const commandParts = shellQuote
        .parse(commandString)
        .map((part) => part.toString());

      if (commandParts.length === 0) {
        return {
          success: false,
          error: t('commands:mcp.add.commandEmpty'),
        };
      }

      const executableCommand = commandParts[0];
      const commandArgs = commandParts.slice(1);

      serverConfig = {
        type: 'stdio',
        command: executableCommand,
        args: commandArgs,
        env: Object.keys(env).length > 0 ? env : undefined,
        disabled: false,
      };

      successMessage = t('commands:mcp.add.addedStdio', {
        name,
        command: commandString,
      });
    }

    // Check if the server is allowed by org MCP policy
    const isAllowed =
      await settingsManager.checkServerAgainstPolicy(serverConfig);

    if (!isAllowed) {
      return {
        success: false,
        error: t('commands:mcp.add.blockedByPolicy', { name }),
      };
    }

    // Add the server to the user config
    await settingsManager.addMcpServer(name, serverConfig, SettingsLevel.User);

    logInfo('Added MCP server via slash command', {
      name,
      type,
    });

    return {
      success: true,
      message: successMessage,
    };
  } catch (error) {
    logException(error, 'Error adding MCP server');
    return {
      success: false,
      error: getI18n().t('commands:mcp.add.addError', {
        message: error instanceof Error ? error.message : 'Unknown error',
      }),
    };
  }
}
