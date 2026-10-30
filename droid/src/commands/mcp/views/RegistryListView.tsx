import { Box, Text } from 'ink';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { McpSettingsManager } from '@factory/runtime/settings';

import { getRegistryServers } from '@/commands/mcp/registry/servers';
import { McpMenuList } from '@/commands/mcp/views/McpMenuList';
import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { TextInput } from '@/components/common/TextInput';
import { cleanPastedText } from '@/utils/pasteHandler';

import type { RegistryServer, McpPolicy } from '@factory/common/settings';

interface RegistryListViewProps {
  onSelect: (server: RegistryServer) => void;
  mcpPolicy?: McpPolicy;
  paneHeight?: number;
}

export function RegistryListView({
  onSelect,
  mcpPolicy,
  paneHeight,
}: RegistryListViewProps) {
  const { t } = useTranslation('common');
  const registryServers = getRegistryServers();
  const [searchQuery, setSearchQuery] = useState('');

  const policyEnabled = mcpPolicy?.enabled === true;

  const allowedServers = useMemo(() => {
    if (!policyEnabled) return registryServers;
    return registryServers.filter((server) =>
      McpSettingsManager.isServerAllowedByPolicy(server, mcpPolicy)
    );
  }, [registryServers, policyEnabled, mcpPolicy]);

  const filteredServers = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) {
      return allowedServers;
    }

    return allowedServers.filter(
      (server) =>
        server.name.toLowerCase().includes(query) ||
        server.displayName.toLowerCase().includes(query)
    );
  }, [allowedServers, searchQuery]);

  // Canonical menu-list selection over the filtered servers. Identity-keyed
  // selection survives query edits: while the selected server still matches
  // the filter it stays selected; when it leaves the filtered set the
  // selection falls back to the first match (CLI-2129 semantics — no
  // positional re-pin on query change).
  // `enableCharKeys: false` so typing in the search input doesn't get
  // swallowed by the menu's j/k/q shortcuts.
  const { selectedIndex } = useMenuListSelection<RegistryServer>({
    rows: filteredServers,
    rowKey: (server) => server.name,
    onSelect,
    enableCharKeys: false,
  });

  const items = filteredServers.map((server) => ({
    key: `registry-${server.name}`,
    label: server.displayName,
    value: server.name,
    suffix: ` - ${server.description}`,
    suffixColor: COLORS.text.muted,
  }));

  const showNoResults = searchQuery.trim().length > 0 && items.length === 0;

  return (
    <McpMenuList
      title={t('mcpViews.registryList.title')}
      items={items}
      selectedIndex={selectedIndex}
      helpText={t('mcpViews.registryList.hint')}
      paneHeight={paneHeight}
      reservedContentRows={4}
    >
      <Box marginBottom={1}>
        <Text color={COLORS.primary}>
          {t('mcpViews.registryList.searchLabel')}
        </Text>
        <TextInput
          value={searchQuery}
          onChange={(value) => setSearchQuery(cleanPastedText(value))}
          placeholder={t('mcpViews.registryList.searchPlaceholder')}
        />
      </Box>
      {policyEnabled ? (
        <Text color={COLORS.text.muted}>
          {t('mcpViews.registryList.policyNote')}
        </Text>
      ) : null}
      {showNoResults && !policyEnabled && (
        <Text color={COLORS.text.muted}>
          {t('mcpViews.registryList.noMatch', { query: searchQuery })}
        </Text>
      )}
      {policyEnabled && allowedServers.length === 0 ? (
        <Text color={COLORS.warning}>
          {t('mcpViews.registryList.policyEmpty')}
        </Text>
      ) : null}
      {showNoResults && policyEnabled && allowedServers.length > 0 ? (
        <Text color={COLORS.text.muted}>
          {t('mcpViews.registryList.noMatch', { query: searchQuery })}
        </Text>
      ) : null}
    </McpMenuList>
  );
}
