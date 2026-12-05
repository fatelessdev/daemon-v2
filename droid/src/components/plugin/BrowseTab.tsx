import { Box } from 'ink';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import { STANDARD_MENU_VISIBLE_ROW_COUNT } from '@/components/common/constants';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { usePluginBackend } from '@/components/plugin/pluginBackend';
import {
  buildMarketplaceDisplayNames,
  getPluginSearchTabChromeRows,
  sanitizePluginText,
} from '@/components/plugin/pluginDisplay';
import {
  PluginListRow,
  PluginTabMessage,
} from '@/components/plugin/PluginListRow';
import type { BrowsePluginInfo } from '@/hooks/types';

// Fallback visible-row count when rendered outside a pane (no height budget).
const VISIBLE_COUNT = STANDARD_MENU_VISIBLE_ROW_COUNT;
const MIN_BROWSE_TAB_ROWS = 3;

interface BrowseTabProps {
  searchQuery: string;
  onSelectPlugin: (plugin: BrowsePluginInfo) => void;
  onClose: () => void;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
}

interface AvailablePlugin {
  name: string;
  displayName: string;
  marketplace: string;
  marketplaceDisplayName: string;
  description?: string;
  category?: string;
  marketplaceSource?: string;
}

export function BrowseTab({
  searchQuery,
  onSelectPlugin,
  onClose,
  paneHeight,
}: BrowseTabProps) {
  const { t } = useTranslation();
  const backend = usePluginBackend();
  const [plugins, setPlugins] = useState<AvailablePlugin[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [hasMarketplaces, setHasMarketplaces] = useState(true);

  const loadPlugins = async () => {
    try {
      setLoading(true);
      setError(null);
      const [{ marketplaces, plugins: catalog }, installedPluginIds] =
        await Promise.all([
          backend.listCatalog(),
          backend.listInstalledPluginIds(),
        ]);
      if (marketplaces.length === 0) {
        setHasMarketplaces(false);
        setPlugins([]);
        return;
      }

      setHasMarketplaces(true);
      const marketplaceDisplayNames =
        buildMarketplaceDisplayNames(marketplaces);
      const marketplaceSources = new Map(
        marketplaces.map(({ name, sourceLabel }) => [name, sourceLabel])
      );
      const installedIds = new Set(installedPluginIds);
      setPlugins(
        catalog
          .filter(
            (plugin) =>
              !installedIds.has(`${plugin.name}@${plugin.marketplace}`)
          )
          .map((plugin) => ({
            ...plugin,
            displayName: sanitizePluginText(plugin.name),
            marketplaceDisplayName:
              marketplaceDisplayNames.get(plugin.marketplace) ??
              sanitizePluginText(plugin.marketplace),
            description:
              plugin.description === undefined
                ? undefined
                : sanitizePluginText(plugin.description),
            category:
              plugin.category === undefined
                ? undefined
                : sanitizePluginText(plugin.category),
            marketplaceSource: marketplaceSources.get(plugin.marketplace),
          }))
      );
    } catch (err) {
      logException(err, 'Failed to load available plugins');
      setError(t('common:plugins.failedToLoadPlugins'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadPlugins();
  }, []);

  const filteredPlugins = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    return plugins
      .filter(
        (plugin) =>
          !query ||
          `${plugin.name}@${plugin.marketplace}`
            .toLowerCase()
            .includes(query) ||
          `${plugin.displayName}@${plugin.marketplaceDisplayName}`
            .toLowerCase()
            .includes(query) ||
          plugin.description?.toLowerCase().includes(query)
      )
      .sort((a, b) =>
        `${a.name}@${a.marketplace}`.localeCompare(`${b.name}@${b.marketplace}`)
      );
  }, [plugins, searchQuery]);

  const menuOptions = useMemo(
    () =>
      filteredPlugins.map((plugin) => ({
        type: 'plugin' as const,
        plugin,
      })),
    [filteredPlugins]
  );

  const { selectedIndex } = useMenuListSelection({
    rows: menuOptions,
    rowKey: (option) => `${option.plugin.name}@${option.plugin.marketplace}`,
    onSelect: (selected) => {
      onSelectPlugin({
        name: selected.plugin.name,
        marketplace: selected.plugin.marketplace,
        description: selected.plugin.description,
        category: selected.plugin.category,
        marketplaceSource: selected.plugin.marketplaceSource,
      });
    },
    onCancel: onClose,
    isActive: menuOptions.length > 0,
    enableCharKeys: false,
  });

  // Cap the visible rows to the pane's height budget so the list scrolls
  // internally instead of overflowing the terminal (falls back to the fixed
  // count when rendered outside a pane).
  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows: getPluginSearchTabChromeRows(paneHeight),
    fallbackRows: VISIBLE_COUNT,
    minRows: MIN_BROWSE_TAB_ROWS,
  });
  const bodyRows = paneHeight === undefined ? undefined : visibleCount;

  if (loading) {
    return (
      <PluginTabMessage
        message={t('common:plugins.loadingPlugins')}
        rows={bodyRows}
      />
    );
  }

  if (error) {
    return (
      <PluginTabMessage
        message={t('common:plugins.errorPrefix', { error })}
        color={COLORS.error}
        rows={bodyRows}
      />
    );
  }

  if (!hasMarketplaces) {
    return (
      <PluginTabMessage
        message={t('common:plugins.addMarketplaceHint')}
        hint={t('common:plugins.useMarketplacesTab')}
        rows={bodyRows}
      />
    );
  }

  if (plugins.length === 0) {
    return (
      <PluginTabMessage
        message={t('common:plugins.allInstalled')}
        hint={t('common:plugins.checkInstalledTab')}
        rows={bodyRows}
      />
    );
  }

  const { windowStart, visibleItems: visibleSlice } = getWindowedListSlice({
    items: menuOptions,
    selectedIndex,
    visibleCount,
    anchorRow:
      selectedIndex < visibleCount
        ? selectedIndex
        : Math.floor(visibleCount / 2),
  });

  if (searchQuery.trim().length > 0 && filteredPlugins.length === 0) {
    return (
      <PluginTabMessage
        message={t('common:plugins.noPluginsMatch', { query: searchQuery })}
        rows={bodyRows}
      />
    );
  }

  return (
    <Box flexDirection="column" height={visibleCount}>
      {visibleSlice.map((option, index) => {
        const globalIndex = windowStart + index;
        const isSelected = globalIndex === selectedIndex;
        const { plugin } = option;
        return (
          <PluginListRow
            key={`${plugin.marketplace}-${plugin.name}`}
            description={plugin.description}
            isSelected={isSelected}
            marketplace={plugin.marketplaceDisplayName}
            name={plugin.displayName}
          />
        );
      })}
    </Box>
  );
}
