import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { MCP_SETTINGS_PATH } from '@factory/common/api/mcp-servers/user';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { getMcpServerUiState } from '@factory/utils/mcp';

import { AuthStatus, type ServerAction } from '@/commands/mcp/views/enums';
import { McpMenuList } from '@/commands/mcp/views/McpMenuList';
import { buildServerActions } from '@/commands/mcp/views/serverActions';
import type {
  ServerActionItem,
  ServerWithStatus,
} from '@/commands/mcp/views/types';
import { formatServerType } from '@/commands/mcp/views/utils';
import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { getEnv } from '@/environment';

interface ServerDetailViewProps {
  server: ServerWithStatus | null;
  onSelectAction: (action: ServerAction) => void;
  connectingServers: Set<string>;
  paneHeight?: number;
}

export function ServerDetailView({
  server,
  onSelectAction,
  connectingServers,
  paneHeight,
}: ServerDetailViewProps) {
  const { t } = useTranslation('common');

  // Calculate derived state before early returns to keep hooks in same order
  const uiState = server
    ? getMcpServerUiState(server, {
        isConnecting: connectingServers.has(server.name),
      })
    : null;
  const isServerConnecting = uiState?.isConnecting ?? false;

  // Build action list based on server state using the shared function
  const actions: ServerActionItem[] = server
    ? buildServerActions(server, isServerConnecting)
    : [];

  const items = actions.map((action) => ({
    key: `action-${action.action}`,
    label: action.label,
    value: action.action.toString(),
  }));

  // Canonical menu-list selection: arrows walk the action list, Enter reports
  // the chosen action to the navigator.
  const { selectedIndex } = useMenuListSelection<ServerActionItem>({
    rows: actions,
    rowKey: (action) => `action-${action.action}`,
    onSelect: (action) => onSelectAction(action.action),
  });

  if (!server) {
    return (
      <Box flexDirection="column" marginTop={1}>
        <Text color={COLORS.error}>{t('mcpViews.serverDetail.notFound')}</Text>
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('mcpViews.serverDetail.pressEscBack')}
          </Text>
        </Box>
      </Box>
    );
  }

  // Build status text and color
  let statusText = '';
  let statusColor: string | undefined;

  if (server.blockedByPolicy) {
    statusText = t('mcpViews.serverDetail.disabledByAdmin');
    statusColor = COLORS.text.muted;
  } else if (server.isDisabled) {
    statusText = t('mcpViews.serverDetail.disabled');
    statusColor = COLORS.text.muted;
  } else if (isServerConnecting) {
    statusText = t('mcpViews.serverDetail.connecting');
    statusColor = COLORS.text.muted;
  } else if (uiState?.isConnected) {
    statusText = t('mcpViews.serverDetail.connected');
    statusColor = COLORS.success;
  } else if (uiState?.needsAuth || server.authStatus === AuthStatus.NeedsAuth) {
    statusText = t('mcpViews.serverDetail.needsAuth');
    statusColor = COLORS.warning;
  } else {
    statusText = t('mcpViews.serverDetail.disconnected');
    statusColor = COLORS.error;
  }

  return (
    <McpMenuList
      items={items}
      selectedIndex={selectedIndex}
      helpText={t('mcpViews.serverDetail.hint')}
      paneHeight={paneHeight}
    >
      <Text bold>
        {server.displayName ?? server.name}
        {server.source === SettingsLevel.Org ? (
          <Text color={COLORS.text.muted}>
            {t('mcpViews.serverDetail.orgBadge')}
          </Text>
        ) : server.isUserCloud ? (
          <Text color={COLORS.text.muted}>{t('mcpViews.cloudBadge')}</Text>
        ) : server.isManaged ? (
          <Text color={COLORS.text.muted}>
            {t('mcpViews.serverDetail.projectBadge')}
          </Text>
        ) : null}
      </Text>

      <Box marginTop={1} flexDirection="column">
        {server.overridesUserCloudServer && (
          <Text color={COLORS.warning}>
            {t('mcpViews.serverDetail.overridesUserCloudServer')}
          </Text>
        )}
        {uiState?.needsAccountConnection ? (
          <Text color={COLORS.warning}>
            {t('mcpViews.serverDetail.connectInAccount', {
              url: `${getEnv().appBaseUrl}${MCP_SETTINGS_PATH}`,
            })}
          </Text>
        ) : (
          server.isUserCloud && (
            <Text color={COLORS.text.muted}>
              {t('mcpViews.serverDetail.userCloudManagedInAccount', {
                url: `${getEnv().appBaseUrl}${MCP_SETTINGS_PATH}`,
              })}
            </Text>
          )
        )}
        <Text>
          {t('mcpViews.serverDetail.statusLabel')}
          <Text color={statusColor}>{statusText}</Text>
        </Text>
        <Text>
          {t('mcpViews.serverDetail.typeLabel')}
          {formatServerType(server.serverType)}
        </Text>
        {server.error && (uiState?.shouldShowError ?? !isServerConnecting) && (
          <Text>
            <Text color={COLORS.error}>{server.error}</Text>
          </Text>
        )}
        {!server.isDisabled && (
          <Text>
            {t('mcpViews.serverDetail.toolsLabel')}
            {t('mcpViews.serverDetail.toolsEnabled', {
              enabled: server.enabledToolCount,
              total: server.toolCount,
            })}
          </Text>
        )}
      </Box>

      <Box marginTop={1} />
    </McpMenuList>
  );
}
