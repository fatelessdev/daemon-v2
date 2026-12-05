import { MCP_SETTINGS_PATH } from '@factory/common/api/mcp-servers/user';
import {
  McpServerStatus,
  type McpServerStatusInfo,
} from '@factory/droid-sdk-core/protocol/droid';
import { logException, logWarn } from '@factory/logging';
import { McpSettingsManager, SettingsOrigin } from '@factory/runtime/settings';
import { getMcpServerUiState, normalizeServerName } from '@factory/utils/mcp';

import type {
  McpAuthAllProgress,
  McpAuthAllResult,
  McpAuthSkipSource,
  McpCommandResult,
} from '@/commands/mcp/types';
import { getEnv } from '@/environment';
import { buildMcpStatusNotification } from '@/exec/mcpStatusHandler';
import { getI18n } from '@/i18n';
import type { McpToolListRejection } from '@/mcp/enums';
import { getAgentMcpSettingsManager } from '@/runtime/agent/AgentRuntimeSettings';
import { MCP_VAULT_GUIDANCE_MESSAGES } from '@/services/mcp/credentials/constants';
import { McpVaultCacheState } from '@/services/mcp/credentials/enums';
import { McpServiceEventType } from '@/services/mcp/enums';
import { getMcpService, McpService } from '@/services/mcp/McpService';
import type { McpAuthRequiredInfo } from '@/services/mcp/types';
import { getSettingsService } from '@/services/SettingsService';
import { sanitizeInlineText } from '@/utils/sanitizeInlineText';
import {
  formatTerminalTable,
  sanitizeTerminalText,
  wrapTerminalText,
} from '@/utils/terminalSegments';

import type { McpPolicy, McpServerConfig } from '@factory/common/settings';

const MAX_DISPLAYED_SERVER_NAME_LENGTH = 64;

const MCP_LIST_START_TIMEOUT_MS = 5_000;
const MCP_LIST_CLEANUP_TIMEOUT_MS = 5_000;

/**
 * Wait for an MCP lifecycle operation, but never longer than `timeoutMs`.
 *
 * `droid mcp list` must stay responsive even when a configured server hangs
 * during startup or teardown, so slow or failing operations are abandoned
 * (logged as warnings) and the command reports whatever state is known.
 */
async function awaitWithTimeout(
  operation: Promise<unknown>,
  timeoutMs: number
): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  const guarded = operation.catch((error) => {
    logWarn('[mcp list] MCP lifecycle operation failed', { cause: error });
  });
  try {
    await Promise.race([
      guarded,
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

function formatServerState(params: {
  config: McpServerConfig;
  policy: McpPolicy | undefined;
  info: McpServerStatusInfo | undefined;
  toolsUnavailable: { rejection: McpToolListRejection | undefined } | undefined;
}): { state: string; needsAuth: boolean; issue?: string } {
  const t = getI18n().t;
  const { config, policy, info, toolsUnavailable } = params;

  if (config.disabled) {
    return { state: t('commands:mcp.list.disabled'), needsAuth: false };
  }
  if (
    info?.blockedByPolicy ||
    !McpSettingsManager.isServerAllowedByPolicy(config, policy)
  ) {
    return { state: t('commands:mcp.list.blockedByPolicy'), needsAuth: false };
  }
  if (!info) {
    return { state: t('commands:mcp.list.connecting'), needsAuth: false };
  }

  const uiState = getMcpServerUiState(info);
  if (uiState.needsAccountConnection) {
    return {
      state: t('commands:mcp.list.needsAuth'),
      needsAuth: true,
      issue: t('common:mcpViews.serverDetail.connectInAccount', {
        url: `${getEnv().appBaseUrl}${MCP_SETTINGS_PATH}`,
      }),
    };
  }
  if (uiState.needsAuth) {
    // The Reconnect guidance also offers a reconnect on the web, which a
    // local sign-in does not replace for other machines.
    const reconnect = MCP_VAULT_GUIDANCE_MESSAGES[McpVaultCacheState.Reconnect];
    return {
      state: t('commands:mcp.list.needsAuth'),
      needsAuth: true,
      issue: info.error?.includes(reconnect)
        ? t('commands:mcp.list.vaultReconnect')
        : t('commands:listTable.authHint'),
    };
  }
  if (info.status === McpServerStatus.Connected) {
    if (toolsUnavailable) {
      return {
        state: t('commands:listTable.toolsUnavailable'),
        issue: toolsUnavailable.rejection
          ? t('commands:mcp.list.toolsInvalid')
          : t('commands:mcp.list.toolsUnavailable'),
        needsAuth: false,
      };
    }
    return {
      state: uiState.isAuthenticated
        ? t('commands:mcp.list.connectedAuthenticated')
        : t('commands:mcp.list.connected'),
      needsAuth: false,
      ...(info.error ? { issue: info.error } : {}),
    };
  }
  if (info.status === McpServerStatus.Failed) {
    return {
      state: t('commands:listTable.failed'),
      issue: info.error ?? t('commands:mcp.unexpectedError'),
      needsAuth: false,
    };
  }
  return { state: t('commands:mcp.list.connecting'), needsAuth: false };
}

/**
 * A one-shot command reads its servers once, so it waits for the
 * organization layer. Before that layer arrives, organization servers and
 * policy are missing: a member entry that an organization server overrides,
 * or that policy blocks, would be read and started in their place. It also
 * waits for the member's user servers (cloud), which no later change event
 * would add to a command that has already read its servers.
 */
export async function waitForOrgSettings(): Promise<void> {
  const settingsService = getSettingsService();
  await settingsService.initialize({ startPreferenceSync: false });
  // Started first so the command waits for the slower of the two, not their
  // sum. It never rejects, so nothing is left unhandled when the org wait
  // throws.
  const userCloudMcpServers = settingsService.waitForUserCloudMcpServers();
  await settingsService.waitForOrgSettingsApplied();
  await userCloudMcpServers;
}

/**
 * Connects to configured MCP servers and reports connection and
 * authentication status for the standalone `droid mcp list` command.
 */
export async function handleListCommand(): Promise<McpCommandResult> {
  try {
    const t = getI18n().t;
    await waitForOrgSettings();
    const settingsManager = getAgentMcpSettingsManager();
    const [servers, attribution, policy] = await Promise.all([
      settingsManager.getMcpServers(),
      settingsManager.getMcpServerAttribution(),
      settingsManager.getMcpPolicy(),
    ]);
    const entries = Object.entries(servers).sort(([left], [right]) =>
      left.localeCompare(right)
    );

    if (entries.length === 0) {
      return {
        success: true,
        message: t('commands:mcp.list.noServers'),
      };
    }

    // Listing connects to configured servers (including project-level stdio
    // commands); disclose the side effect on stderr so stdout stays a clean
    // status table.
    process.stderr.write(`${t('commands:mcp.list.connectingNotice')}\n`);

    const mcpService = getMcpService();
    let statusInfoByName: Map<string, McpServerStatusInfo>;
    let protocolsByName: Map<string, string | undefined>;
    let toolCountsByName: Map<string, number | undefined>;
    let toolsUnavailableByName: Map<
      string,
      { rejection: McpToolListRejection | undefined }
    >;
    try {
      const deadlineAt = performance.now() + MCP_LIST_START_TIMEOUT_MS;
      await awaitWithTimeout(mcpService.start(), MCP_LIST_START_TIMEOUT_MS);
      // A server's first live tools/list lands in the background after it
      // connects, even when last session's catalog seeded its tools, so wait
      // for the live catalog within the same budget. Cleanup releases a
      // waiter cut short here.
      const remainingMs = deadlineAt - performance.now();
      const liveCatalog =
        remainingMs > 0 ? mcpService.whenStartupSettles() : null;
      if (liveCatalog) {
        await awaitWithTimeout(liveCatalog, remainingMs);
      }
      const notification = await buildMcpStatusNotification(mcpService);
      statusInfoByName = new Map(
        notification.servers.map((server) => [
          normalizeServerName(server.name),
          server,
        ])
      );
      // Capture negotiation before cleanup closes the clients.
      toolCountsByName = new Map(
        notification.servers.map((server) => [
          normalizeServerName(server.name),
          mcpService.getRegisteredToolCount(server.name),
        ])
      );
      protocolsByName = new Map(
        Object.entries(mcpService.listServers()).map(([name, server]) => [
          normalizeServerName(name),
          server.client.getNegotiatedProtocolVersion(),
        ])
      );
      // Only a listing that has already failed is reported; a server still
      // listing when the startup wait ends keeps its connection state.
      toolsUnavailableByName = new Map(
        mcpService
          .getToolsUnavailableServers()
          .map((serverName) => [
            normalizeServerName(serverName),
            { rejection: mcpService.getToolsUnavailableRejection(serverName) },
          ])
      );
    } finally {
      await awaitWithTimeout(mcpService.cleanup(), MCP_LIST_CLEANUP_TIMEOUT_MS);
    }

    const lines: string[] = [];
    const rows: string[][] = [];
    const issues: string[] = [];
    for (const [name, config] of entries) {
      const normalizedName = normalizeServerName(name);
      const displayName = sanitizeInlineText(
        sanitizeTerminalText(name),
        MAX_DISPLAYED_SERVER_NAME_LENGTH
      );
      const owner = attribution[normalizedName];
      const info = statusInfoByName.get(normalizedName);
      const toolsUnavailable = toolsUnavailableByName.get(normalizedName);
      const toolCount = toolCountsByName.get(normalizedName);
      const { state, issue, needsAuth } = formatServerState({
        config,
        policy,
        info,
        toolsUnavailable,
      });
      const connected =
        info?.status === McpServerStatus.Connected &&
        !config.disabled &&
        !info.blockedByPolicy &&
        !needsAuth &&
        McpSettingsManager.isServerAllowedByPolicy(config, policy);
      rows.push([
        displayName,
        state,
        owner?.origin === SettingsOrigin.UserCloud
          ? t('commands:mcp.list.sources.user_cloud')
          : owner
            ? t(`commands:mcp.list.sources.${owner.source}`)
            : t('commands:mcp.list.unknownSource'),
        config.type ?? 'stdio',
        connected && !toolsUnavailable && toolCount !== undefined
          ? String(toolCount)
          : '—',
        connected ? (protocolsByName.get(normalizedName) ?? '—') : '—',
      ]);
      if (issue) {
        issues.push(
          sanitizeInlineText(sanitizeTerminalText(`${displayName} → ${issue}`))
        );
      }
    }
    lines.push(
      formatTerminalTable({
        columns: [
          { title: t('commands:listTable.server'), maxWidth: 32 },
          { title: t('commands:listTable.status') },
          { title: t('commands:listTable.source') },
          { title: t('commands:listTable.transport') },
          { title: t('commands:listTable.tools'), align: 'right' },
          { title: t('commands:listTable.protocol') },
        ],
        rows,
      })
    );
    if (issues.length > 0) {
      const width = process.stdout.isTTY ? process.stdout.columns || 100 : 100;
      lines.push(
        '',
        t('commands:listTable.issues'),
        ...issues.flatMap((issue) =>
          wrapTerminalText(issue, width, Math.max(1, issue.length))
        )
      );
    }

    return {
      success: true,
      message: lines.join('\n'),
    };
  } catch (error) {
    return {
      success: false,
      error: getI18n().t('commands:mcp.list.listError', {
        message: error instanceof Error ? error.message : String(error),
      }),
    };
  }
}

function isOAuthRemoteServer(config: McpServerConfig): boolean {
  return (
    (config.type === 'http' || config.type === 'sse') && config.oauth !== false
  );
}

/**
 * Settings view for `droid mcp auth` that hides every server except remote
 * OAuth ones, so authenticating never spawns stdio commands. Project-level
 * config from an untrusted checkout can supply those commands.
 */
function createRemoteOAuthMcpSettingsManager(): McpSettingsManager {
  // Declared lazily: tests replace McpSettingsManager with plain objects that
  // cannot be extended at module load.
  class RemoteOAuthMcpSettingsManager extends McpSettingsManager {
    protected override selectMcpServers(
      servers: Record<string, McpServerConfig>
    ): Record<string, McpServerConfig> {
      return Object.fromEntries(
        Object.entries(servers).filter(([, config]) =>
          isOAuthRemoteServer(config)
        )
      );
    }
  }
  return new RemoteOAuthMcpSettingsManager(getSettingsService().getManager());
}

/**
 * Authenticates every enabled, policy-allowed remote MCP server that needs
 * authentication, for the standalone
 * `droid mcp auth` command. Servers run one at a time because each OAuth flow
 * waits on the user in the browser; parallel flows would open several sign-in
 * tabs at once. A request from `skipSource` abandons the server in progress
 * and continues with the next one.
 */
export async function handleAuthAllCommand(
  progress: McpAuthAllProgress,
  skipSource?: McpAuthSkipSource
): Promise<McpAuthAllResult> {
  try {
    await waitForOrgSettings();
    const settingsManager = getAgentMcpSettingsManager();
    const [servers, policy] = await Promise.all([
      settingsManager.getMcpServers(),
      settingsManager.getMcpPolicy(),
    ]);
    const candidates = Object.entries(servers)
      .filter(
        ([, config]) =>
          !config.disabled &&
          isOAuthRemoteServer(config) &&
          McpSettingsManager.isServerAllowedByPolicy(config, policy)
      )
      .map(([name]) => name)
      .sort((left, right) => left.localeCompare(right));

    if (candidates.length === 0) {
      progress.onPlan([]);
      return { success: true, authenticated: [], failed: [], skipped: [] };
    }

    progress.onChecking(candidates.length);

    const mcpService = new McpService(
      getSettingsService().getManager(),
      createRemoteOAuthMcpSettingsManager()
    );
    try {
      // Startup must finish before any explicit authentication: a server it
      // has not reached yet would otherwise get a second, overlapping
      // connection from startup, and its auth state would still be unknown.
      // The wait stays bounded because startup connects remote servers one at
      // a time, each within its connect timeout. A rejection propagates so a
      // failed startup is not reported as nothing to do.
      await mcpService.start();
      const notification = await buildMcpStatusNotification(mcpService);
      const statusInfoByName = new Map(
        notification.servers.map((server) => [
          normalizeServerName(server.name),
          server,
        ])
      );
      const pending = candidates.filter((name) => {
        const info = statusInfoByName.get(normalizeServerName(name));
        if (info === undefined) return false;
        const uiState = getMcpServerUiState(info);
        return uiState.needsAuth && !uiState.needsAccountConnection;
      });

      progress.onPlan(pending);

      const authenticated: string[] = [];
      const failed: string[] = [];
      const skipped: string[] = [];
      const abandoned = new Set<string>();
      let currentServer: string | undefined;
      const handleAuthRequired = (info: McpAuthRequiredInfo) => {
        const serverName = normalizeServerName(info.serverName);
        // A skipped attempt that was still in discovery when it was cancelled
        // reaches the browser step later; cancel it again so its callback does
        // not wait for the full authorization timeout.
        if (abandoned.has(serverName)) {
          void mcpService.cancelAuthentication(serverName).catch((error) => {
            logWarn('[mcp auth] Failed to cancel skipped authentication', {
              cause: error,
            });
          });
          return;
        }
        if (
          currentServer !== undefined &&
          serverName === normalizeServerName(currentServer)
        ) {
          progress.onAuthUrl({ name: currentServer, url: info.authUrl });
        }
      };
      mcpService.on(McpServiceEventType.AUTH_REQUIRED, handleAuthRequired);
      try {
        for (const [position, name] of pending.entries()) {
          const index = position + 1;
          const total = pending.length;
          const normalizedName = normalizeServerName(name);
          currentServer = name;
          progress.onServerStart({ name, index, total });
          let unsubscribeSkip: (() => void) | undefined;
          const skipRequested = new Promise<'skipped'>((resolve) => {
            unsubscribeSkip = skipSource?.subscribe(() => resolve('skipped'));
          });
          try {
            const outcome = await Promise.race([
              mcpService
                .triggerAuthentication(normalizedName)
                .then(() => 'authenticated' as const),
              skipRequested,
            ]);
            if (outcome === 'skipped') {
              abandoned.add(normalizedName);
              await mcpService.cancelAuthentication(normalizedName);
              skipped.push(name);
              progress.onServerDone({ name, index, total, skipped: true });
              continue;
            }
            authenticated.push(name);
            progress.onServerDone({ name, index, total });
          } catch (error) {
            failed.push(name);
            progress.onServerDone({
              name,
              index,
              total,
              // Auth errors are multi-line; the progress view is one line per
              // server.
              error: sanitizeInlineText(
                (error instanceof Error
                  ? error.message
                  : getI18n().t('common:unknownError')
                ).replace(/\s+/gu, ' ')
              ).trim(),
            });
          } finally {
            unsubscribeSkip?.();
          }
        }
      } finally {
        currentServer = undefined;
        mcpService.off(McpServiceEventType.AUTH_REQUIRED, handleAuthRequired);
      }

      return { success: true, authenticated, failed, skipped };
    } finally {
      await awaitWithTimeout(mcpService.cleanup(), MCP_LIST_CLEANUP_TIMEOUT_MS);
    }
  } catch (error) {
    logException(error, 'Error authenticating MCP servers');
    return {
      success: false,
      error: getI18n().t('commands:mcp.authAll.error', {
        message: error instanceof Error ? error.message : String(error),
      }),
    };
  }
}
