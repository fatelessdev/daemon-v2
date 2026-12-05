import { Text } from 'ink';
import { useTranslation } from 'react-i18next';
import stringWidth from 'string-width';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { assertNever } from '@factory/utils/errors';
import { getMcpServerUiState } from '@factory/utils/mcp';

import {
  McpLoadState,
  ServerListEntryKind,
  ServerListSection,
} from '@/commands/mcp/views/enums';
import { McpMenuList } from '@/commands/mcp/views/McpMenuList';
import type {
  McpMenuListItem,
  ServerListEntry,
} from '@/commands/mcp/views/types';
import {
  getServerListEntryKey,
  isServerListEntrySelectable,
} from '@/commands/mcp/views/utils';
import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';

const STATUS_COLUMN_GAP = 8;

interface ServerListViewProps {
  mcpLoadState?: McpLoadState;
  connectingServers: Set<string>;
  connectorsUpdating?: boolean;
  connectorsLastUpdated?: Date;
  connectorsUpdateFailed?: boolean;
  /** Set while the connectors list is rate limited; when to try again. */
  connectorsRateLimitedUntil?: Date;
  entries: ServerListEntry[];
  onSelectEntry: (entry: ServerListEntry) => void;
  paneHeight?: number;
}

const stripStatusParens = (status: string) =>
  status.trim().replace(/^\((.*)\)$/u, '$1');

function StatusSuffix({
  label,
  status,
}: {
  label: string;
  status?: 'connected' | 'disconnected';
}) {
  const icon =
    status === 'connected' ? '✓' : status === 'disconnected' ? '✗' : '';
  const iconColor =
    status === 'connected'
      ? COLORS.success
      : status === 'disconnected'
        ? COLORS.error
        : undefined;

  return (
    <>
      <Text color={iconColor}>{label}</Text>
      {icon ? <Text color={iconColor}> {icon}</Text> : null}
    </>
  );
}

function padLabelToStatusColumn(label: string, statusColumn: number): string {
  return `${label}${' '.repeat(Math.max(0, statusColumn - stringWidth(label)))}`;
}

export function ServerListView({
  mcpLoadState = McpLoadState.Ready,
  connectingServers,
  connectorsUpdating = false,
  connectorsLastUpdated,
  connectorsUpdateFailed = false,
  connectorsRateLimitedUntil,
  entries,
  onSelectEntry,
  paneHeight,
}: ServerListViewProps) {
  const { t } = useTranslation('common');
  const hasConnectorsSection = entries.some(
    (entry) => entry.kind === ServerListEntryKind.SectionHeader
  );

  // Canonical menu-list selection: identity-keyed rows, arrows skip headers
  // and spacers, Enter reports the selected entry to the navigator.
  const { selectedIndex } = useMenuListSelection<ServerListEntry>({
    rows: entries,
    isSelectable: isServerListEntrySelectable,
    rowKey: getServerListEntryKey,
    onSelect: onSelectEntry,
  });

  // Statuses share one column across connectors and servers so the screen reads
  // as a single aligned list rather than two independently padded blocks.
  const labelByEntryIndex = new Map<number, string>();
  entries.forEach((entry, index) => {
    if (entry.kind === ServerListEntryKind.Connector) {
      labelByEntryIndex.set(index, entry.connector.name);
      return;
    }
    if (entry.kind === ServerListEntryKind.Server) {
      const sourceLabel =
        entry.server.source === SettingsLevel.Org
          ? t('mcpViews.serverList.orgBadge')
          : entry.server.isUserCloud
            ? t('mcpViews.cloudBadge')
            : entry.server.isManaged
              ? t('mcpViews.serverList.projectBadge')
              : '';
      const overrideLabel = entry.server.overridesUserCloudServer
        ? t('mcpViews.serverList.overridesUserCloudBadge')
        : '';
      labelByEntryIndex.set(
        index,
        `${entry.server.displayName ?? entry.server.name}${sourceLabel}${overrideLabel}`
      );
    }
  });
  const statusColumn =
    Math.max(
      0,
      ...[...labelByEntryIndex.values()].map((label) => stringWidth(label))
    ) + STATUS_COLUMN_GAP;

  const items: McpMenuListItem[] = entries.map((entry, index) => {
    switch (entry.kind) {
      case ServerListEntryKind.SectionHeader:
        return {
          key: `section-${entry.section}`,
          label:
            entry.section === ServerListSection.Connectors
              ? t('mcpViews.serverList.connectorsSection')
              : t('mcpViews.serverList.mcpServersSection'),
          labelColor: COLORS.text.secondary,
        };

      case ServerListEntryKind.ConnectorsStatus:
        return {
          key: 'connectors-status',
          label:
            [
              connectorsUpdating
                ? t('mcpViews.serverList.connectorsUpdating')
                : connectorsRateLimitedUntil
                  ? t('mcpViews.serverList.connectorsRateLimited', {
                      time: connectorsRateLimitedUntil.toLocaleTimeString(),
                    })
                  : connectorsUpdateFailed
                    ? t('mcpViews.serverList.connectorsUpdateFailed')
                    : undefined,
              connectorsLastUpdated
                ? t('mcpViews.serverList.connectorsLastUpdated', {
                    time: connectorsLastUpdated.toLocaleTimeString(),
                  })
                : undefined,
            ]
              .filter(Boolean)
              .join(' · ') || ' ',
          dimmed: true,
          suffix: (
            <Text color={COLORS.text.muted}>
              {'  '}
              {t('mcpViews.serverList.refreshHint')}
            </Text>
          ),
        };

      case ServerListEntryKind.Spacer:
        // A single space keeps the row exactly one physical row tall (an empty
        // label would collapse to zero height).
        return { key: `spacer-${index}`, label: ' ' };

      case ServerListEntryKind.Connector:
        return {
          key: `connector-${entry.connector.slug}`,
          label: padLabelToStatusColumn(
            labelByEntryIndex.get(index) ?? entry.connector.name,
            statusColumn
          ),
          value: entry.connector.slug,
          suffix: (
            <StatusSuffix
              label={stripStatusParens(
                t('mcpViews.serverList.connectedStatus')
              )}
              status="connected"
            />
          ),
        };

      case ServerListEntryKind.ConnectorsEmpty:
        return {
          key: 'connectors-empty',
          label:
            !connectorsLastUpdated &&
            (connectorsUpdating || connectorsUpdateFailed)
              ? ' '
              : t('mcpViews.serverList.noConnectors'),
          dimmed: true,
        };

      case ServerListEntryKind.BrowseConnectors:
        return {
          key: 'browse-connectors',
          label: t('mcpViews.serverList.browseConnectors'),
          value: '__browse_connectors__',
        };

      case ServerListEntryKind.Server: {
        const { server } = entry;
        const uiState = getMcpServerUiState(server, {
          isConnecting: connectingServers.has(server.name),
        });

        let suffixLabel: string;
        let suffixStatus: 'connected' | 'disconnected' | undefined;

        if (server.blockedByPolicy) {
          suffixLabel = stripStatusParens(
            t('mcpViews.serverList.disabledByAdmin')
          );
        } else if (server.isDisabled) {
          suffixLabel = stripStatusParens(t('mcpViews.serverList.disabled'));
        } else if (uiState.isConnected) {
          suffixLabel = stripStatusParens(
            t('mcpViews.serverList.connectedStatus')
          );
          suffixStatus = 'connected';
        } else if (uiState.isConnecting) {
          suffixLabel = stripStatusParens(
            t('mcpViews.serverList.connectingStatus')
          );
        } else {
          suffixLabel = stripStatusParens(
            t('mcpViews.serverList.disconnectedStatus')
          );
          suffixStatus = 'disconnected';
        }

        return {
          key: `server-${server.name}`,
          label: padLabelToStatusColumn(
            labelByEntryIndex.get(index) ?? server.displayName ?? server.name,
            statusColumn
          ),
          value: server.name,
          suffix: <StatusSuffix label={suffixLabel} status={suffixStatus} />,
        };
      }

      case ServerListEntryKind.ManageAllTools:
        return {
          key: 'manage-all-tools',
          label: t('mcpViews.serverList.manageAllTools'),
          value: '__manage_all_tools__',
        };

      case ServerListEntryKind.AddFromRegistry:
        return {
          key: 'add-server-from-registry',
          label: t('mcpViews.serverList.addFromRegistry'),
          value: '__add_server_from_registry__',
        };

      case ServerListEntryKind.AddManually:
        return {
          key: 'add-server-manually',
          label: t('mcpViews.serverList.addManually'),
          value: '__add_server_manually__',
        };

      default:
        return assertNever(entry);
    }
  });

  return (
    <McpMenuList
      title={
        hasConnectorsSection
          ? t('mcpViews.serverList.connectorsTitle')
          : t('mcpViews.serverList.title')
      }
      items={items}
      selectedIndex={selectedIndex}
      helpText={t('mcpViews.serverList.hint')}
      helpRight={t('mcpViews.serverList.refreshHint')}
      reservedContentRows={mcpLoadState === McpLoadState.Ready ? 0 : 1}
      footer={
        mcpLoadState !== McpLoadState.Ready ? (
          <Text
            color={
              mcpLoadState === McpLoadState.Error
                ? COLORS.error
                : COLORS.text.muted
            }
          >
            {t(
              mcpLoadState === McpLoadState.Loading
                ? 'mcpViews.serverList.mcpLoading'
                : 'mcpViews.serverList.mcpLoadFailed'
            )}
          </Text>
        ) : undefined
      }
      paneHeight={paneHeight}
    />
  );
}
