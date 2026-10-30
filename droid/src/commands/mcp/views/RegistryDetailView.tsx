import { Box, Text } from 'ink';
import { useTranslation } from 'react-i18next';

import { McpMenuList } from '@/commands/mcp/views/McpMenuList';
import type { McpMenuListItem } from '@/commands/mcp/views/types';
import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';

import type { RegistryServer } from '@factory/common/settings';

interface RegistryDetailViewProps {
  server: RegistryServer;
  onAdd: () => void;
  onBack: () => void;
  errorMessage?: string;
  paneHeight?: number;
}

export function RegistryDetailView({
  server,
  onAdd,
  onBack,
  errorMessage,
  paneHeight,
}: RegistryDetailViewProps) {
  const { t } = useTranslation('common');

  const actions: McpMenuListItem[] = [
    {
      key: 'add',
      label: t('mcpViews.registryDetail.addServer').replace(/^\d+\.\s*/u, ''),
      value: 'add',
    },
    {
      key: 'back',
      label: t('mcpViews.registryDetail.back').replace(/^\d+\.\s*/u, ''),
      value: 'back',
    },
  ];

  // Canonical menu-list selection: arrows walk the two actions, Enter fires
  // the chosen one.
  const { selectedIndex } = useMenuListSelection<McpMenuListItem>({
    rows: actions,
    rowKey: (item) => item.key,
    onSelect: (item) => (item.value === 'add' ? onAdd() : onBack()),
  });

  return (
    <>
      <McpMenuList
        items={actions}
        selectedIndex={selectedIndex}
        helpText={t('mcpViews.registryDetail.hint')}
        paneHeight={paneHeight}
      >
        <Text bold>{server.displayName}</Text>

        <Box marginTop={1} flexDirection="column">
          <Text color={COLORS.text.muted}>{server.description}</Text>
          <Text> </Text>
          <Text>
            {t('mcpViews.registryDetail.typeLabel')}
            {server.type}
          </Text>
          {(server.type === 'http' || server.type === 'sse') && server.url && (
            <Text>
              {t('mcpViews.registryDetail.urlLabel')}
              {server.url}
            </Text>
          )}
          {server.type === 'stdio' && server.command && (
            <>
              <Text>
                {t('mcpViews.registryDetail.commandLabel')}
                {server.command}
              </Text>
              {server.args && server.args.length > 0 && (
                <Text>
                  {t('mcpViews.registryDetail.argsLabel')}
                  {server.args.join(' ')}
                </Text>
              )}
            </>
          )}
          {server.note && (
            <>
              <Text> </Text>
              <Text color={COLORS.warning}>
                {t('mcpViews.registryDetail.noteLabel')}
                {server.note}
              </Text>
            </>
          )}
          {(server.type === 'http' || server.type === 'sse') &&
            server.headers &&
            Object.keys(server.headers).length > 0 && (
              <>
                <Text>{t('mcpViews.registryDetail.headersLabel')}</Text>
                {Object.entries(server.headers).map(([key, value]) => (
                  <Text key={key}>
                    • {key}: {value}
                  </Text>
                ))}
              </>
            )}
        </Box>

        <Box marginTop={1} />
      </McpMenuList>

      {errorMessage && (
        <Box marginTop={1} marginLeft={3}>
          <Text color={COLORS.error}>{errorMessage}</Text>
        </Box>
      )}
    </>
  );
}
