import { Box, Text } from 'ink';
import {
  useEffect,
  useMemo,
  useState,
  type Dispatch,
  type SetStateAction,
} from 'react';
import { useTranslation } from 'react-i18next';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException } from '@factory/logging';
import { describeHookCommand } from '@factory/utils/settings';

import { COLORS } from '@/components/chat/themedColors';
import {
  STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT,
  STANDARD_MENU_VISIBLE_ROW_COUNT,
} from '@/components/common/constants';
import { FilterableMenuContainer } from '@/components/common/FilterableMenuContainer';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { sanitizeHookDisplayText } from '@/components/hooks/sanitizeHookDisplayText';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import { HookAvailability } from '@/services/enums';
import {
  describeHooksSaveError,
  getHooksManagerService,
} from '@/services/HooksManagerService';
import type {
  EditableHooksScope,
  HookCommandRecord,
  HooksManagerScope,
  HooksScopeData,
} from '@/services/types';
import { cleanPastedText } from '@/utils/pasteHandler';

const AVAILABILITY_LABELS = {
  [HookAvailability.Enabled]: 'common:settings.on',
  [HookAvailability.Disabled]: 'common:settings.off',
  [HookAvailability.OrganizationOnly]:
    'common:hooksManager.organizationHooksOnly',
} as const satisfies Record<HookAvailability, string>;

interface HooksManagerMenuProps {
  activeScope: HooksManagerScope;
  onScopeChange: Dispatch<SetStateAction<HooksManagerScope>>;
  onSelectHook: (record: HookCommandRecord) => void;
  onAddHook: (scope: EditableHooksScope) => void;
  /** Receipts of the last save, shown above the list. */
  notices?: readonly string[];
  onClose: () => void;
  refreshKey: number;
  onRefresh: () => void;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
}

// Rows the MenuContainer frame consumes outside the content box (margin +
// border, title/tabs header, help line). Used to derive how tall the content
// box may grow within the pane's height budget.
const HOOKS_MENU_OUTER_CHROME_ROWS = 8;
// Rows inside the content box that sit above the list (search input).
const HOOKS_MENU_SEARCH_ROWS = 2;
const MIN_HOOKS_MENU_ROWS = 3;

type MenuEntry =
  | { kind: 'add'; id: string; disabled?: boolean }
  | { kind: 'toggleEnabled'; id: string }
  | { kind: 'toggleOutput'; id: string }
  | { kind: 'record'; id: string; record: HookCommandRecord };

// Selection identity: action rows get an `action:` prefix so their ids can
// never collide with a hook record id.
function menuEntryKey(entry: MenuEntry): string {
  return entry.kind === 'record' ? `record:${entry.id}` : `action:${entry.id}`;
}

const SCOPES: HooksManagerScope[] = [
  SettingsLevel.User,
  SettingsLevel.Project,
  'plugins',
  'effective',
];

function isEditableScope(
  scope: HooksManagerScope
): scope is EditableHooksScope {
  return scope === SettingsLevel.User || scope === SettingsLevel.Project;
}

function summarizeCommand(command: string): string {
  const singleLine = sanitizeHookDisplayText(command)
    .replace(/\s+/g, ' ')
    .trim();
  return singleLine.length > 54 ? `${singleLine.slice(0, 53)}…` : singleLine;
}

function matcherSummary(record: HookCommandRecord): string {
  const matcher = sanitizeHookDisplayText(record.matcher || '*');
  if (record.commandRegex) {
    return `${matcher} / ${sanitizeHookDisplayText(record.commandRegex)}`;
  }
  return matcher;
}

export function HooksManagerMenu({
  activeScope,
  onScopeChange,
  onSelectHook,
  onAddHook,
  notices = [],
  onClose,
  refreshKey,
  onRefresh,
  paneHeight,
}: HooksManagerMenuProps) {
  const { t } = useTranslation();
  const { width } = useTerminalDimensions();
  const [data, setData] = useState<HooksScopeData | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [savingPreference, setSavingPreference] = useState(false);
  const activeData = data?.scope === activeScope ? data : null;

  useEffect(() => {
    let disposed = false;
    setData(null);
    setLoading(true);
    setError(null);
    void getHooksManagerService()
      .loadScope(activeScope)
      .then((nextData) => {
        if (!disposed) setData(nextData);
      })
      .catch((loadError: unknown) => {
        logException(loadError, 'Failed to load hooks manager scope');
        if (!disposed) setError(t('common:hooksManager.failedToLoad'));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [activeScope, refreshKey, t]);

  const menuEntries = useMemo(() => {
    const entries: MenuEntry[] = [];
    if (isEditableScope(activeScope)) {
      entries.push({
        kind: 'add',
        id: 'add',
        disabled:
          activeScope === SettingsLevel.Project &&
          !activeData?.projectAvailable,
      });
      if (activeScope === SettingsLevel.User) {
        entries.push({ kind: 'toggleEnabled', id: 'toggle-enabled' });
        entries.push({ kind: 'toggleOutput', id: 'toggle-output' });
      }
    }
    entries.push(
      ...(activeData?.records.map((record) => ({
        kind: 'record' as const,
        id: record.id,
        record,
      })) ?? [])
    );

    const query = searchQuery.trim().toLowerCase();
    if (!query) return entries;
    return entries.filter((entry) => {
      if (entry.kind === 'add') {
        return t('common:hooksManager.addHook').toLowerCase().includes(query);
      }
      if (entry.kind === 'toggleEnabled') {
        return t('common:hooksManager.hooksEnabled')
          .toLowerCase()
          .includes(query);
      }
      if (entry.kind === 'toggleOutput') {
        return t('common:hooksManager.showOutput')
          .toLowerCase()
          .includes(query);
      }
      return [
        entry.record.eventName,
        entry.record.matcher,
        entry.record.commandRegex,
        entry.record.command,
        ...(entry.record.args ?? []),
        describeHookCommand(entry.record),
        entry.record.sourceLabel,
        entry.record.settingsFile,
      ]
        .filter(Boolean)
        .some((value) => value!.toLowerCase().includes(query));
    });
  }, [activeScope, activeData, searchQuery, t]);

  const updatePreference = async (updates: {
    hooksDisabled?: boolean;
    showHookOutput?: boolean;
  }) => {
    try {
      setSavingPreference(true);
      await getHooksManagerService().setPreferences(updates);
      onRefresh();
    } catch (saveError) {
      setError(
        describeHooksSaveError(saveError, t, 'Failed to update hook preference')
      );
    } finally {
      setSavingPreference(false);
    }
  };

  const { selectedIndex } = useMenuListSelection<MenuEntry>({
    rows: menuEntries,
    isSelectable: (entry) => entry.kind !== 'add' || !entry.disabled,
    rowKey: menuEntryKey,
    anchorKey:
      menuEntries[0] === undefined ? null : menuEntryKey(menuEntries[0]),
    onSelect: (entry) => {
      if (entry.kind === 'add' && isEditableScope(activeScope)) {
        onAddHook(activeScope);
      } else if (entry.kind === 'record') {
        onSelectHook(entry.record);
      } else if (entry.kind === 'toggleEnabled' && activeData?.preferences) {
        void updatePreference({
          hooksDisabled:
            activeData.preferences.availability !== HookAvailability.Disabled,
        });
      } else if (entry.kind === 'toggleOutput' && activeData?.preferences) {
        void updatePreference({
          showHookOutput: !activeData.preferences.showHookOutput,
        });
      }
    },
    onCancel: onClose,
    enableCharKeys: false,
    isActive: !loading && !error && !savingPreference,
  });

  // The `effective` and `plugins` scopes render a muted description row; the
  // `effective` scope additionally renders a two-line preferences summary above
  // the list. Account for both so the list stays within the height budget.
  const descriptionRows =
    activeScope === 'effective' || activeScope === 'plugins' ? 2 : 0;
  const preferencesRows = activeScope === 'effective' ? 3 : 0;
  const noticeRows = notices.length > 0 ? notices.length + 1 : 0;
  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows:
      HOOKS_MENU_OUTER_CHROME_ROWS +
      HOOKS_MENU_SEARCH_ROWS +
      descriptionRows +
      preferencesRows +
      noticeRows,
    fallbackRows: STANDARD_MENU_VISIBLE_ROW_COUNT,
    minRows: MIN_HOOKS_MENU_ROWS,
  });
  const contentMinHeight =
    paneHeight !== undefined
      ? Math.max(MIN_HOOKS_MENU_ROWS, paneHeight - HOOKS_MENU_OUTER_CHROME_ROWS)
      : STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT;

  const { windowStart, visibleItems, padCount } = getWindowedListSlice({
    items: menuEntries,
    selectedIndex,
    visibleCount,
    anchorRow:
      selectedIndex < visibleCount
        ? selectedIndex
        : Math.floor(visibleCount / 2),
  });

  useKeypressHandler(
    (event) => {
      if (isKey(event, NamedKey.Tab) && !searchQuery.trim()) {
        onScopeChange((scope) => {
          const index = SCOPES.indexOf(scope);
          return SCOPES[(index + 1) % SCOPES.length];
        });
      }
    },
    { isActive: !savingPreference }
  );

  const tabs: Array<{ id: HooksManagerScope; label: string }> = [
    { id: SettingsLevel.User, label: t('common:hooksManager.tabUser') },
    { id: SettingsLevel.Project, label: t('common:hooksManager.tabProject') },
    { id: 'plugins', label: t('common:hooksManager.tabPlugins') },
    { id: 'effective', label: t('common:hooksManager.tabEffective') },
  ];

  return (
    <FilterableMenuContainer<HooksManagerScope>
      title={t('common:hooksManager.title')}
      width={width}
      tabs={tabs}
      activeTab={activeScope}
      hideHeaderWhenSearching
      searchValue={searchQuery}
      onSearchChange={(value) => setSearchQuery(cleanPastedText(value))}
      searchPlaceholder={t('common:hooksManager.searchPlaceholder')}
      helpText={t('common:hooksManager.helpBrowse')}
      minContentHeight={contentMinHeight}
      description={
        activeScope === 'effective'
          ? t('common:hooksManager.effectiveDescription')
          : activeScope === 'plugins'
            ? t('common:hooksManager.pluginsDescription')
            : undefined
      }
    >
      {activeScope === 'effective' &&
        !loading &&
        !error &&
        activeData?.preferences && (
          <Box marginBottom={1} flexDirection="column">
            <Text color={COLORS.text.muted}>
              {t('common:hooksManager.hooksEnabled')}:{' '}
              {t(AVAILABILITY_LABELS[activeData.preferences.availability])}
              {activeData.preferences.hooksDisabledSourceLabel
                ? ` · ${sanitizeHookDisplayText(activeData.preferences.hooksDisabledSourceLabel)}`
                : ''}
            </Text>
            <Text color={COLORS.text.muted}>
              {t('common:hooksManager.showOutput')}:{' '}
              {activeData.preferences.showHookOutput
                ? t('common:settings.on')
                : t('common:settings.off')}
              {activeData.preferences.showHookOutputSourceLabel
                ? ` · ${sanitizeHookDisplayText(activeData.preferences.showHookOutputSourceLabel)}`
                : ''}
            </Text>
          </Box>
        )}
      {notices.length > 0 && (
        <Box marginBottom={1} flexDirection="column">
          {notices.map((notice) => (
            <Text key={notice} color={COLORS.text.muted}>
              {notice}
            </Text>
          ))}
        </Box>
      )}
      {loading ? (
        <Text color={COLORS.text.muted}>
          {t('common:hooksManager.loading')}
        </Text>
      ) : error ? (
        <Text color={COLORS.error}>{error}</Text>
      ) : activeScope === SettingsLevel.Project &&
        !activeData?.projectAvailable ? (
        <Text color={COLORS.text.muted}>
          {t('common:hooksManager.noProjectScope')}
        </Text>
      ) : menuEntries.length === 0 ? (
        <Text color={COLORS.text.muted}>
          {searchQuery.trim()
            ? t('common:hooksManager.noMatches', { query: searchQuery })
            : t('common:hooksManager.emptyState')}
        </Text>
      ) : (
        <Box flexDirection="column" height={visibleCount}>
          {visibleItems.map((entry, index) => {
            const absoluteIndex = windowStart + index;
            const selected = absoluteIndex === selectedIndex;
            const color = selected ? COLORS.primary : COLORS.text.primary;
            if (entry.kind === 'add') {
              return (
                <Text
                  key={entry.id}
                  color={entry.disabled ? COLORS.text.muted : color}
                >
                  {selected && !entry.disabled ? '> ' : '  '}
                  {t('common:hooksManager.addHook')}
                </Text>
              );
            }
            if (entry.kind === 'toggleEnabled') {
              const enabled =
                activeData?.preferences?.availability !==
                HookAvailability.Disabled;
              return (
                <Text key={entry.id} color={color}>
                  {selected ? '> ' : '  '}
                  {t('common:hooksManager.hooksEnabled')}:{' '}
                  {enabled ? t('common:settings.on') : t('common:settings.off')}
                </Text>
              );
            }
            if (entry.kind === 'toggleOutput') {
              const shown = activeData?.preferences?.showHookOutput ?? true;
              return (
                <Text key={entry.id} color={color}>
                  {selected ? '> ' : '  '}
                  {t('common:hooksManager.showOutput')}:{' '}
                  {shown ? t('common:settings.on') : t('common:settings.off')}
                </Text>
              );
            }
            const { record } = entry;
            return (
              <Text key={entry.id} color={color}>
                {selected ? '> ' : '  '}
                {record.eventName} · {matcherSummary(record)} ·{' '}
                <Text color={COLORS.text.muted}>
                  {summarizeCommand(describeHookCommand(record))}
                  {record.timeout !== undefined ? ` · ${record.timeout}s` : ''}
                  {activeScope === 'effective' || activeScope === 'plugins'
                    ? ` · ${sanitizeHookDisplayText(record.sourceLabel)}`
                    : ''}
                  {record.settingsFile
                    ? ` · ${sanitizeHookDisplayText(record.settingsFile)}`
                    : ''}
                  {record.readOnly && record.shadowed
                    ? ` · ${t('common:hooksManager.notRunning')}`
                    : ''}
                </Text>
              </Text>
            );
          })}
          {Array.from({ length: padCount }).map((_, index) => (
            <Text key={`pad-${index}`}> </Text>
          ))}
        </Box>
      )}
    </FilterableMenuContainer>
  );
}
