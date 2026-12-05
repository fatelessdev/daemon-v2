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
import { getMenuContentWidth } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { usePluginBackend } from '@/components/plugin/pluginBackend';
import {
  buildMarketplaceDisplayNames,
  getPluginSearchTabChromeRows,
  isPluginManaged,
  pluginDisabledStatusLabel,
  pluginToggleWriteScope,
  sanitizePluginText,
  scopeShortLabel,
} from '@/components/plugin/pluginDisplay';
import {
  fitTextToRows,
  getPluginTabTextRows,
  PluginListRow,
  PluginTabMessage,
} from '@/components/plugin/PluginListRow';
import type {
  InstalledPluginStatus,
  PluginLoadWarningInfo,
} from '@/components/plugin/types';
import { KeypressLayer } from '@/contexts/enums';
import type { InstalledPluginInfo } from '@/hooks/types';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { plainChar } from '@/keyboard/keyEventMatcher';

import type { FailedPluginInstall } from '@factory/runtime/plugins';
import type { TFunction } from 'i18next';

// Fallback visible-row count when rendered outside a pane (no height budget).
const VISIBLE_COUNT = STANDARD_MENU_VISIBLE_ROW_COUNT;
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
  // The blank row above a header, windowed like any row so the visible-row
  // budget counts it only while it is on screen.
  | { type: 'spacer'; label: string }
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
    case 'spacer':
      return `${option.type}:${option.label}`;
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

function isSelectableOption(option: MenuOption): boolean {
  return option.type !== 'header' && option.type !== 'spacer';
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
  const { width: terminalWidth } = useTerminalDimensions();
  // Cap the visible rows to the pane's height budget so the list scrolls
  // internally instead of overflowing the terminal.
  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    // Header spacing is a windowed spacer row, so it needs no slack here.
    chromeRows: getPluginSearchTabChromeRows(paneHeight),
    fallbackRows: VISIBLE_COUNT,
    minRows: MIN_INSTALLED_TAB_ROWS,
  });
  const [plugins, setPlugins] = useState<InstalledPluginListItem[]>([]);
  const [failedPlugins, setFailedPlugins] = useState<FailedPluginInstall[]>([]);
  const [pluginWarnings, setPluginWarnings] = useState<
    Map<string, PluginLoadWarningInfo[]>
  >(new Map());
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  // A notice belongs to the row and filter it was raised on and is dropped
  // once either changes.
  const [raisedNotice, setRaisedNotice] = useState<{
    text: string;
    rowKey: string;
    searchQuery: string;
  } | null>(null);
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
      const label = t('common:plugins.failedToInstallHeader');
      options.push({ type: 'spacer', label }, { type: 'header', label });
      filteredFailedPlugins.forEach((failed) => {
        options.push({ type: 'failed', failed });
      });
    }

    return options;
  }, [plugins, failedPlugins, pluginWarnings, searchQuery, t]);
  const hasSelectableOptions = menuOptions.some(isSelectableOption);

  const firstSelectableOption = menuOptions.find(isSelectableOption);

  const { selectedIndex } = useMenuListSelection({
    rows: menuOptions,
    isSelectable: isSelectableOption,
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

  const raiseNotice = (option: MenuOption, text: string) =>
    setRaisedNotice({ text, rowKey: menuRowKey(option), searchQuery });

  const toggleSelectedPlugin = async (
    option: Extract<MenuOption, { type: 'plugin' }>
  ) => {
    const enabled = !option.active;
    setToggling(true);
    setRaisedNotice(null);
    try {
      const result = await backend.setPluginEnabled(
        option.id,
        pluginToggleWriteScope(option.entry.scope),
        enabled
      );
      if (result.success) {
        await loadPlugins({ silent: true });
      } else {
        raiseNotice(option, result.error ?? t('common:plugins.unknownError'));
      }
    } catch (err) {
      logException(
        err,
        enabled ? 'Failed to enable plugin' : 'Failed to disable plugin'
      );
      raiseNotice(
        option,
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
          raiseNotice(option, t('common:plugins.managedToggleNotice'));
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

  const selectedOption = menuOptions[selectedIndex];
  const noticeIsCurrent =
    raisedNotice !== null &&
    selectedOption !== undefined &&
    raisedNotice.rowKey === menuRowKey(selectedOption) &&
    raisedNotice.searchQuery === searchQuery;
  if (raisedNotice !== null && !noticeIsCurrent) setRaisedNotice(null);
  const notice = noticeIsCurrent ? raisedNotice.text : null;
  const bodyRows = paneHeight === undefined ? undefined : visibleCount;

  if (loading) {
    return (
      <PluginTabMessage
        message={t('common:plugins.loadingInstalledPlugins')}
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

  if (plugins.length === 0 && failedPlugins.length === 0) {
    return (
      <PluginTabMessage
        message={t('common:plugins.noPluginsInstalled')}
        hint={t('common:plugins.browseHint')}
        rows={bodyRows}
      />
    );
  }

  // The notice takes every list row but one, and the gap above it goes first
  // when the pane cannot spare a row for it.
  const noticeRows =
    notice === null
      ? 0
      : paneHeight === undefined
        ? getPluginTabTextRows(notice, terminalWidth)
        : Math.min(
            Math.max(0, visibleCount - 1),
            getPluginTabTextRows(notice, terminalWidth)
          );
  const listRowBudget =
    paneHeight === undefined ? visibleCount : visibleCount - noticeRows;
  const showNoticeGap =
    noticeRows > 0 && (paneHeight === undefined || listRowBudget >= 2);
  const listRows = showNoticeGap ? listRowBudget - 1 : listRowBudget;
  const { windowStart, visibleItems: visibleSlice } = getWindowedListSlice({
    items: menuOptions,
    selectedIndex,
    visibleCount: listRows,
    anchorRow:
      selectedIndex < listRows ? selectedIndex : Math.floor(listRows / 2),
  });

  if (searchQuery.trim().length > 0 && !hasSelectableOptions) {
    return (
      <PluginTabMessage
        message={t('common:plugins.noPluginsMatch', { query: searchQuery })}
        rows={bodyRows}
      />
    );
  }

  return (
    <Box flexDirection="column">
      {visibleSlice.map((option, index) => {
        const globalIndex = windowStart + index;
        const isSelected = globalIndex === selectedIndex;

        if (option.type === 'spacer') {
          return <Text key={`spacer-${index}`}> </Text>;
        }

        if (option.type === 'header') {
          return (
            <Box key={`header-${index}`}>
              <Text color={COLORS.text.muted} wrap="truncate-end">
                {option.label}
              </Text>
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
      {notice !== null && noticeRows > 0 && (
        <Box marginTop={showNoticeGap ? 1 : 0}>
          <Text color={COLORS.warning}>
            {paneHeight === undefined
              ? notice
              : fitTextToRows({
                  prefix: '',
                  text: notice,
                  width: getMenuContentWidth(terminalWidth),
                  maxRows: noticeRows,
                })}
          </Text>
        </Box>
      )}
    </Box>
  );
}
