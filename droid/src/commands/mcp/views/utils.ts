import {
  canChangeMcpServerTools,
  canMemberToggleMcpServer,
  canRemoveMcpServer,
  canSignInMcpServer,
  isManagedMcpServer,
  McpServerType,
  type McpServerStatusInfo,
  type McpToolInfo,
} from '@factory/droid-sdk-core/protocol/droid';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { assertNever } from '@factory/utils/errors';
import { getMcpServerUiState } from '@factory/utils/mcp';

import { registryNameKey } from '@/commands/mcp/registry/catalog';
import {
  AuthStatus,
  ServerListEntryKind,
  ServerListSection,
} from '@/commands/mcp/views/enums';
import type {
  ServerListEntry,
  ServerWithStatus,
  ToolInfo,
} from '@/commands/mcp/views/types';
import { getI18n } from '@/i18n';

import type { ConnectorListItem } from '@factory/common/api/connectors';

/**
 * Names an add refuses, in the key it compares. A local entry replaces a
 * user server (cloud) with its name, so that name stays free.
 */
export function getAddTakenServerNames(
  servers: readonly Pick<ServerWithStatus, 'name' | 'isUserCloud'>[]
): string[] {
  return servers
    .filter((server) => !server.isUserCloud)
    .map((server) => registryNameKey(server.name));
}

export function buildServerListFromDaemon(
  servers: McpServerStatusInfo[],
  tools: McpToolInfo[]
): ServerWithStatus[] {
  const toolCountByServer = new Map<
    string,
    { total: number; enabled: number }
  >();
  for (const tool of tools) {
    const entry = toolCountByServer.get(tool.serverName) ?? {
      total: 0,
      enabled: 0,
    };
    entry.total++;
    if (tool.isEnabled) entry.enabled++;
    toolCountByServer.set(tool.serverName, entry);
  }

  const result: ServerWithStatus[] = servers.map((server) => {
    const uiState = getMcpServerUiState(server);
    const { isConnected, isDisabled } = uiState;
    const authStatus = uiState.isAuthenticated
      ? AuthStatus.Authenticated
      : uiState.needsAuth
        ? AuthStatus.NeedsAuth
        : AuthStatus.NotApplicable;

    const counts = toolCountByServer.get(server.name) ?? {
      total: server.toolCount ?? 0,
      enabled: isDisabled ? 0 : (server.toolCount ?? 0),
    };

    return {
      name: server.name,
      displayName: server.displayName,
      status: server.status,
      serverType: server.serverType,
      isConnected,
      isDisabled,
      toolCount: counts.total,
      enabledToolCount: counts.enabled,
      authStatus,
      source: server.source,
      isManaged: isManagedMcpServer(server),
      memberCanToggle: canMemberToggleMcpServer(server),
      memberCanRemove: canRemoveMcpServer(server),
      memberCanChangeTools: canChangeMcpServerTools(server),
      memberCanSignIn: canSignInMcpServer(server),
      isUserCloud: server.isUserCloud === true,
      overridesUserCloudServer: server.overridesUserCloudServer,
      blockedByPolicy: server.blockedByPolicy,
      hasAuthTokens: server.hasAuthTokens,
      requiresAuth: server.requiresAuth,
      error: server.error,
      pendingAuthUrl: server.pendingAuthUrl,
      pendingAuthMessage: server.pendingAuthMessage,
      pendingAuthState: server.pendingAuthState,
    };
  });

  const groupOrder = (server: ServerWithStatus): number => {
    if (server.source === SettingsLevel.Org) return 0;
    if (server.isManaged) return 1;
    return 2;
  };

  return result.sort((a, b) => {
    const groupDiff = groupOrder(a) - groupOrder(b);
    if (groupDiff !== 0) return groupDiff;
    return a.name.localeCompare(b.name);
  });
}

export function formatServerType(serverType: McpServerType): string {
  const t = getI18n().t;
  if (serverType === McpServerType.Http) {
    return t('commands:mcp.views.typeHttp');
  }
  if (serverType === McpServerType.Sse) {
    return t('commands:mcp.views.typeSse');
  }
  return t('commands:mcp.views.typeStdio');
}

export function convertMcpToolInfoToToolInfo(tool: McpToolInfo): ToolInfo {
  return {
    name: tool.name,
    description: tool.description,
    isReadOnly: tool.isReadOnly === true,
    inputSchema: tool.inputSchema,
  };
}

/**
 * Build the rows of the connectors / MCP servers list screen.
 *
 * Passing `connectors: undefined` (connectors disabled for this org) yields the
 * MCP-only screen: no section headers and no connector rows, exactly as before
 * connectors existed.
 *
 * Visual grouping is expressed with explicit one-row Spacer entries (never
 * margins), so every entry in the returned list renders as exactly one
 * physical terminal row and the windowed count equals the rendered row count.
 */
export function buildServerListEntries({
  connectors,
  servers,
}: {
  connectors: ConnectorListItem[] | undefined;
  servers: ServerWithStatus[];
}): ServerListEntry[] {
  const entries: ServerListEntry[] = [];

  if (connectors) {
    entries.push({
      kind: ServerListEntryKind.SectionHeader,
      section: ServerListSection.Connectors,
    });
    if (connectors.length === 0) {
      entries.push({ kind: ServerListEntryKind.ConnectorsEmpty });
    }
    for (const connector of connectors) {
      entries.push({ kind: ServerListEntryKind.Connector, connector });
    }
    entries.push({ kind: ServerListEntryKind.BrowseConnectors });
    entries.push({ kind: ServerListEntryKind.ConnectorsStatus });
    entries.push({ kind: ServerListEntryKind.Spacer });
    entries.push({
      kind: ServerListEntryKind.SectionHeader,
      section: ServerListSection.McpServers,
    });
  }

  for (const server of servers) {
    entries.push({ kind: ServerListEntryKind.Server, server });
  }

  entries.push({ kind: ServerListEntryKind.Spacer });
  entries.push({ kind: ServerListEntryKind.ManageAllTools });
  entries.push({ kind: ServerListEntryKind.AddFromRegistry });
  entries.push({ kind: ServerListEntryKind.AddManually });

  return entries;
}

/**
 * Selectability contract for the server list, consumed by the canonical
 * menu-list selection core: headers, status, spacers, and the empty-state row
 * are presentation-only and skipped by navigation.
 */
export function isServerListEntrySelectable(entry: ServerListEntry): boolean {
  return (
    entry.kind !== ServerListEntryKind.SectionHeader &&
    entry.kind !== ServerListEntryKind.ConnectorsEmpty &&
    entry.kind !== ServerListEntryKind.ConnectorsStatus &&
    entry.kind !== ServerListEntryKind.Spacer
  );
}

/**
 * Stable identity key for a server-list row, consumed by the canonical
 * menu-list selection core. Non-selectable rows are never pinned by the
 * selection machine, so all spacers may share one key.
 */
export function getServerListEntryKey(entry: ServerListEntry): string {
  switch (entry.kind) {
    case ServerListEntryKind.SectionHeader:
      return `section-${entry.section}`;
    case ServerListEntryKind.Connector:
      return `connector-${entry.connector.slug}`;
    case ServerListEntryKind.Server:
      return `server-${entry.server.name}`;
    case ServerListEntryKind.Spacer:
      return 'spacer';
    case ServerListEntryKind.ConnectorsEmpty:
      return 'connectors-empty';
    case ServerListEntryKind.BrowseConnectors:
      return 'browse-connectors';
    case ServerListEntryKind.ConnectorsStatus:
      return 'connectors-status';
    case ServerListEntryKind.ManageAllTools:
      return 'manage-all-tools';
    case ServerListEntryKind.AddFromRegistry:
      return 'add-server-from-registry';
    case ServerListEntryKind.AddManually:
      return 'add-server-manually';
    default:
      return assertNever(entry);
  }
}
