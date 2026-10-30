import { Box, Text } from 'ink';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException } from '@factory/logging';
import { parsePluginId } from '@factory/runtime/plugins';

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
  isPluginManaged,
  pluginDisabledStatusLabel,
  pluginToggleWriteScope,
  sanitizePluginText,
  scopeShortLabel,
} from '@/components/plugin/pluginDisplay';
import { PluginListRow } from '@/components/plugin/PluginListRow';
import type { InstalledPluginStatus } from '@/components/plugin/types';
import { KeypressLayer } from '@/contexts/enums';
import type { InstalledPluginInfo } from '@/hooks/types';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { plainChar } from '@/keyboard/keyEventMatcher';

import type {
  FailedPluginInstall,
  PluginLoadWarning,
} from '@factory/runtime/plugins';
import type { TFunction } from 'i18next';

// Fallback visible-row count when rendered outside a pane (no height budget).
const VISIBLE_COUNT = STANDARD_MENU_VISIBLE_ROW_COUNT;
// Rows the frame + this tab's search header consume around the list (outer
// container/tab-bar chrome + search input + margins, with slack for the scope
// header rows woven into the list), subtracted from the pane budget.
const INSTALLED_TAB_CHROME_ROWS = 12;
const MIN_INSTALLED_TAB_ROWS = 3;

type InstalledPluginListItem = InstalledPluginStatus & {
  category?: string;
  description?: string;
  displayName: string;
  marketplaceDisplayName?: string;
  marketplaceSource?: string;
};

type MenuOption =
  | ({
      type: 'plugin';
      hasWarnings: boolean;
      /** Nothing in the plugin loaded, as opposed to one failing component. */
      blocked: boolean;
    } & InstalledPluginListItem)
  | { type: 'header'; label: string }
  | { type: 'failed'; failed: FailedPluginInstall };

interface InstalledTabProps {
  searchQuery: string;
  onSelectPlugin: (plugin: InstalledPluginInfo) => void;
  onSelectFailedPlugin: (failed: FailedPluginInstall) => void;
  onClose: () => void;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
}

function parseInstalledPluginId(id: string): {
  name: string;
  marketplace?: string;
} {
  const parsed = parsePluginId(id);
  if (parsed) {
    return { name: parsed.pluginName, marketplace: parsed.marketplace };
  }
  return { name: id };
}

function failedPluginDisplayValues(
  failed: FailedPluginInstall,
  t: TFunction
): { id: string; error: string; scope: string } {
  return {
    id: sanitizePluginText(failed.pluginId),
    error: sanitizePluginText(failed.error),
    scope: sanitizePluginText(scopeShortLabel(failed.scope, t)),
  };
}

/** Stable per-row identity for the selection hook (scope-qualified like the render keys). */
function menuRowKey(option: MenuOption): string {
  switch (option.type) {
    case 'header':
      return `header:${option.label}`;
    case 'failed':
      return `failed:${option.failed.pluginId}:${option.failed.scope}`;
    case 'plugin':
      return `plugin:${option.id}:${option.entry.scope}`;
    default: {
      const exhaustiveCheck: never = option;
      return exhaustiveCheck;
    }
  }
}

function pluginBadge(plugin: InstalledPluginListItem, t: TFunction) {
  const managed = isPluginManaged(plugin.managed, plugin.entry.scope);
  if (managed) return t('common:plugins.managed');
  if (plugin.entry.scope === SettingsLevel.Project) {
    return t('common:plugins.scopeProjectShort');
  }
  if (plugin.entry.scope === SettingsLevel.Org) {
    return t('common:plugins.scopeOrganization');
  }
  return undefined;
}

export function InstalledTab({
  searchQuery,
  onSelectPlugin,
  onSelectFailedPlugin,
  onClose,
  paneHeight,
}: InstalledTabProps) {
  const { t } = useTranslation();
  const backend = usePluginBackend();
  // Cap the visible rows to the pane's height budget so the list scrolls
  // internally instead of overflowing the terminal.
  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows: INSTALLED_TAB_CHROME_ROWS,
    fallbackRows: VISIBLE_COUNT,
    minRows: MIN_INSTALLED_TAB_ROWS,
  });
  const [plugins, setPlugins] = useState<InstalledPluginListItem[]>([]);
  const [failedPlugins, setFailedPlugins] = useState<FailedPluginInstall[]>([]);
  const [pluginWarnings, setPluginWarnings] = useState<
    Map<string, PluginLoadWarning[]>
  >(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [toggling, setToggling] = useState(false);

  const loadPlugins = async ({ silent = false } = {}) => {
    try {
      if (!silent) setLoading(true);
      setError(null);
      const [installed, { marketplaces, plugins: catalog }] = await Promise.all(
        [backend.listInstalledPlugins(), backend.listCatalog()]
      );
      const failed = backend.getFailedPluginInstalls();
      const warnings = backend.getPluginLoadWarnings();
      const marketplaceDisplayNames =
        buildMarketplaceDisplayNames(marketplaces);
      const marketplaceSources = new Map(
        marketplaces.map(({ name, sourceLabel }) => [name, sourceLabel])
      );
      const catalogInfoById = new Map(
        catalog.map((plugin) => [
          `${plugin.name}@${plugin.marketplace}`,
          {
            description: plugin.description
              ? sanitizePluginText(plugin.description)
              : undefined,
            category: plugin.category
              ? sanitizePluginText(plugin.category)
              : undefined,
          },
        ])
      );
      setPlugins(
        installed.map((plugin) => {
          const { name, marketplace } = parseInstalledPluginId(plugin.id);
          return {
            ...plugin,
            category: catalogInfoById.get(plugin.id)?.category,
            description: catalogInfoById.get(plugin.id)?.description,
            displayName: sanitizePluginText(name),
            marketplaceDisplayName: marketplace
              ? (marketplaceDisplayNames.get(marketplace) ??
                sanitizePluginText(marketplace))
              : undefined,
            marketplaceSource: marketplace
              ? marketplaceSources.get(marketplace)
              : undefined,
          };
        })
      );
      setFailedPlugins(failed);
      setPluginWarnings(warnings);
    } catch (err) {
      logException(err, 'Failed to load installed plugins');
      setError(t('common:plugins.failedToLoadPlugins'));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void loadPlugins();
  }, []);

  const menuOptions = useMemo(() => {
    const options: MenuOption[] = [];
    const normalizedSearch = searchQuery.trim().toLowerCase();

    plugins
      .filter(
        (plugin) =>
          !normalizedSearch ||
          plugin.id.toLowerCase().includes(normalizedSearch) ||
          `${plugin.displayName}@${plugin.marketplaceDisplayName ?? ''}`
            .toLowerCase()
            .includes(normalizedSearch) ||
          plugin.description?.toLowerCase().includes(normalizedSearch)
      )
      .sort((a, b) => a.id.localeCompare(b.id))
      .forEach((item) => {
        const warnings = pluginWarnings.get(item.id) ?? [];
        options.push({
          ...item,
          type: 'plugin',
          hasWarnings: warnings.length > 0,
          blocked: warnings.some(({ component }) => component === 'plugin'),
        });
      });

    const filteredFailedPlugins = failedPlugins.filter((failed) => {
      if (!normalizedSearch) return true;
      const displayValues = failedPluginDisplayValues(failed, t);
      return Object.values(displayValues).some((value) =>
        value.toLowerCase().includes(normalizedSearch)
      );
    });

    if (filteredFailedPlugins.length > 0) {
      options.push({
        type: 'header',
        label: t('common:plugins.failedToInstallHeader'),
      });
      filteredFailedPlugins.forEach((failed) => {
        options.push({ type: 'failed', failed });
      });
    }

    return options;
  }, [plugins, failedPlugins, pluginWarnings, searchQuery, t]);
  const hasSelectableOptions = menuOptions.some(
    (option) => option.type !== 'header'
  );

  const firstSelectableOption = menuOptions.find(
    (option) => option.type !== 'header'
  );

  const { selectedIndex } = useMenuListSelection({
    rows: menuOptions,
    isSelectable: (option) => option.type !== 'header',
    rowKey: menuRowKey,
    anchorKey: firstSelectableOption ? menuRowKey(firstSelectableOption) : null,
    onSelect: (selected) => {
      if (selected.type === 'plugin') {
        onSelectPlugin({
          id: selected.id,
          scope: selected.entry.scope,
          active: selected.active,
          category: selected.category,
          description: selected.description,
          managed: selected.managed,
          blockedByPolicyLevel: selected.blockedByPolicyLevel,
          reason: selected.reason,
          version: selected.entry.version,
          installPath: selected.entry.installPath,
          installedAt: selected.entry.installedAt,
          lastUpdated: selected.entry.lastUpdated,
          source: selected.marketplaceSource ?? selected.entry.source,
        });
      } else if (selected.type === 'failed') {
        onSelectFailedPlugin(selected.failed);
      }
    },
    onCancel: onClose,
    isActive: hasSelectableOptions,
    enableCharKeys: false,
  });

  const toggleSelectedPlugin = async (
    option: Extract<MenuOption, { type: 'plugin' }>
  ) => {
    const enabled = !option.active;
    setToggling(true);
    setNotice(null);
    try {
      const result = await backend.setPluginEnabled(
        option.id,
        pluginToggleWriteScope(option.entry.scope),
        enabled
      );
      if (result.success) {
        await loadPlugins({ silent: true });
      } else {
        setNotice(result.error ?? t('common:plugins.unknownError'));
      }
    } catch (err) {
      logException(
        err,
        enabled ? 'Failed to enable plugin' : 'Failed to disable plugin'
      );
      setNotice(
        enabled
          ? t('common:plugins.failedToEnable')
          : t('common:plugins.failedToDisable')
      );
    } finally {
      setToggling(false);
    }
  };

  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      if (char !== ' ') return false;
      const option = menuOptions[selectedIndex];
      if (!toggling && option?.type === 'plugin') {
        if (isPluginManaged(option.managed, option.entry.scope)) {
          setNotice(t('common:plugins.managedToggleNotice'));
        } else {
          void toggleSelectedPlugin(option);
        }
      }
      return true;
    },
    // The Navigation layer runs before the focused search TextInput, so Space
    // toggles the selected row instead of typing into the filter (mirrors the
    // Skills menu).
    { isActive: hasSelectableOptions, layer: KeypressLayer.Navigation }
  );

  if (loading) {
    return (
      <Text color={COLORS.text.muted}>
        {t('common:plugins.loadingInstalledPlugins')}
      </Text>
    );
  }

  if (error) {
    return (
      <Text color={COLORS.error}>
        {t('common:plugins.errorPrefix', { error })}
      </Text>
    );
  }

  if (plugins.length === 0 && failedPlugins.length === 0) {
    return (
      <Box flexDirection="column">
        <Text color={COLORS.text.muted}>
          {t('common:plugins.noPluginsInstalled')}
        </Text>
        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {t('common:plugins.browseHint')}
          </Text>
        </Box>
      </Box>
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

  if (searchQuery.trim().length > 0 && !hasSelectableOptions) {
    return (
      <Text color={COLORS.text.muted}>
        {t('common:plugins.noPluginsMatch', { query: searchQuery })}
      </Text>
    );
  }

  return (
    <Box flexDirection="column">
      {visibleSlice.map((option, index) => {
        const globalIndex = windowStart + index;
        const isSelected = globalIndex === selectedIndex;

        if (option.type === 'header') {
          return (
            <Box key={`header-${index}`} marginTop={1}>
              <Text color={COLORS.text.muted}>{option.label}</Text>
            </Box>
          );
        }

        if (option.type === 'failed') {
          const failedDisplayValues = failedPluginDisplayValues(
            option.failed,
            t
          );
          const failedNameColor = isSelected ? COLORS.primary : COLORS.warning;
          return (
            <Box
              key={`failed-${option.failed.pluginId}:${option.failed.scope}`}
            >
              <Text color={failedNameColor} wrap="truncate-end">
                {isSelected ? '> ' : '  '}
                <Text bold={isSelected} color={failedNameColor}>
                  {failedDisplayValues.id}
                </Text>
                <Text color={COLORS.text.muted}>
                  {`  [${failedDisplayValues.scope}] · ${failedDisplayValues.error}`}
                </Text>
              </Text>
            </Box>
          );
        }

        return (
          <PluginListRow
            key={`${option.id}:${option.entry.scope}`}
            badge={pluginBadge(option, t)}
            description={option.description}
            dimmed={!option.active}
            isSelected={isSelected}
            marketplace={option.marketplaceDisplayName}
            name={option.displayName}
            status={
              option.active
                ? undefined
                : pluginDisabledStatusLabel(
                    t,
                    option.reason,
                    option.managed,
                    option.entry.scope,
                    option.blockedByPolicyLevel
                  )
            }
            warning={
              option.blocked
                ? t('common:plugins.notLoadedByPolicy')
                : option.hasWarnings
                  ? t('common:plugins.partiallyLoaded')
                  : undefined
            }
          />
        );
      })}
      {notice !== null && (
        <Box marginTop={1}>
          <Text color={COLORS.warning}>{notice}</Text>
        </Box>
      )}
    </Box>
  );
}
