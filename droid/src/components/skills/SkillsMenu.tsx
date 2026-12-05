import { Box, Text } from 'ink';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException } from '@factory/logging';
import { assertNever } from '@factory/utils/errors';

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
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { TabHeader } from '@/components/common/TabHeader';
import { SKILLS_CONTENT_HEIGHT } from '@/components/skills/constants';
import { ImportSkillsTab } from '@/components/skills/ImportSkillsTab';
import {
  disabledByLabel,
  invalidReasonLabel,
  ledgerSourcesLabel,
  skillDiagnosticText,
  SkillDetailView,
} from '@/components/skills/SkillDetailView';
import { KeypressLayer } from '@/contexts/enums';
import { MessageType, SkillTab } from '@/hooks/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { NamedKey } from '@/keyboard/enums';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import {
  SKILLS_EFFECTIVE_DESCRIPTION_ROWS,
  SKILLS_LIST_CHROME_ROWS,
  SKILLS_MENU_NOTICE_ROWS,
  SKILLS_MENU_OUTER_CHROME_ROWS,
} from '@/panes/constants';
import { getSkillsManager } from '@/services/RemoteSkillsManager';
import { getToggleEligibility } from '@/services/SkillsManagerService';
import type {
  EditableSkillsScope,
  SkillsManagerScope,
  SkillToggleEligibility,
} from '@/services/types';
import { SkillStatus } from '@/skills/enums';
import type { ResolvedSkillRecord } from '@/skills/types';
import { cleanPastedText } from '@/utils/pasteHandler';
import { skillMatchesQuery } from '@/utils/skillMatchesQuery';

const BASE_TABS: SkillTab[] = [
  SkillTab.Effective,
  SkillTab.User,
  SkillTab.Project,
  SkillTab.Plugins,
  SkillTab.Builtin,
  SkillTab.Import,
];

// The Automation tab only appears when the session actually has
// automation-level skills (an owning automation scaffold with a skills/
// directory), so the menu stays noise-free everywhere else.
const TABS_WITH_AUTOMATION: SkillTab[] = [
  SkillTab.Effective,
  SkillTab.User,
  SkillTab.Project,
  SkillTab.Plugins,
  SkillTab.Builtin,
  SkillTab.Automation,
  SkillTab.Import,
];

const TAB_TO_SCOPE: Record<
  Exclude<SkillTab, SkillTab.Import>,
  SkillsManagerScope
> = {
  [SkillTab.Effective]: 'effective',
  [SkillTab.User]: SettingsLevel.User,
  [SkillTab.Project]: SettingsLevel.Project,
  [SkillTab.Plugins]: 'plugins',
  [SkillTab.Builtin]: 'builtin',
  [SkillTab.Automation]: 'automation',
};

const SECTION_ORDER: SkillStatus[] = [
  SkillStatus.Enabled,
  SkillStatus.Disabled,
  SkillStatus.Shadowed,
  SkillStatus.Invalid,
];

// The MenuContainer/search/notice/effective-description chrome rows are
// single-sourced in @/panes/constants so the content-height resolver and this
// menu's visible-row windowing can never disagree (no blank intra-box padding).
const MIN_SKILLS_MENU_ROWS = 3;

type MenuEntry =
  | { kind: 'header'; id: string; label: string }
  | { kind: 'record'; id: string; record: ResolvedSkillRecord };

// Selection identity: kind-prefixed so a section header id can never collide
// with a record id.
function menuEntryKey(entry: MenuEntry): string {
  return entry.kind === 'header' ? `header:${entry.id}` : `record:${entry.id}`;
}

interface SkillsMenuProps {
  activeTab: SkillTab;
  onTabChange: (tab: SkillTab) => void;
  onClose: () => void;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
  /**
   * Reports the current tab's search-independent rendered-row count (records +
   * effective-tab section headers) up to the controller so the host can
   * content-size the pane. Reports `undefined` while loading / on the import tab
   * / on error, so the pane keeps preference sizing until real rows exist.
   */
  onRowCountChange?: (count: number | undefined) => void;
  /**
   * Ephemeral system-message sink threaded from the pane wiring. Used to drop a
   * user-only "takes effect next turn" safe-apply receipt when a skill is
   * enabled/disabled in-manager.
   */
  addEphemeralSystemMessage?: (
    content: string,
    options?: { messageType?: MessageType; visibility?: MessageVisibility }
  ) => void;
  /**
   * Set when the on-screen session is a remote droid: skills are listed and
   * toggled on that machine, and local-only features (Import) are hidden.
   */
  remoteSessionId?: string;
  /**
   * Called after a skill on a remote droid's machine is enabled or disabled,
   * so slash-command discovery for that droid can pick up the change.
   */
  onRemoteSkillsChanged?: (remoteSessionId: string) => void;
}

function recordId(record: ResolvedSkillRecord): string {
  return `${record.bucket}:${record.sourceLabel}:${record.skill.metadata.name}`;
}

function byName(a: ResolvedSkillRecord, b: ResolvedSkillRecord): number {
  return a.skill.metadata.name.localeCompare(b.skill.metadata.name);
}

export function SkillsMenu({
  activeTab: requestedTab,
  onTabChange,
  onClose,
  paneHeight,
  onRowCountChange,
  addEphemeralSystemMessage,
  remoteSessionId,
  onRemoteSkillsChanged,
}: SkillsMenuProps) {
  const { t } = useTranslation();
  const { width: terminalWidth } = useTerminalDimensions();
  const [records, setRecords] = useState<ResolvedSkillRecord[]>([]);
  const [projectAvailable, setProjectAvailable] = useState(true);
  const [automationAvailable, setAutomationAvailable] = useState(false);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [selectedRecord, setSelectedRecord] =
    useState<ResolvedSkillRecord | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);

  const isRemote = remoteSessionId !== undefined;
  const skillsManager = useMemo(
    () => getSkillsManager(remoteSessionId),
    [remoteSessionId]
  );
  // The Import tab reads this machine's Claude Code skill dirs and writes local
  // files, so it has no meaning for a remote droid. The controller keeps the
  // last tab across opens, so a tab left on Import falls back to Effective.
  const activeTab =
    isRemote && requestedTab === SkillTab.Import
      ? SkillTab.Effective
      : requestedTab;
  const isImportTab = activeTab === SkillTab.Import;
  const isEffectiveTab = activeTab === SkillTab.Effective;

  const tabIds = useMemo(() => {
    const ids =
      automationAvailable || activeTab === SkillTab.Automation
        ? TABS_WITH_AUTOMATION
        : BASE_TABS;
    return isRemote ? ids.filter((tab) => tab !== SkillTab.Import) : ids;
  }, [automationAvailable, activeTab, isRemote]);

  const tabs = useMemo(
    () =>
      tabIds.map((tab) => ({
        id: tab,
        label: t(`common:skills.tab.${tab}`),
      })),
    [tabIds, t]
  );

  useEffect(() => {
    if (isImportTab) return;
    let disposed = false;
    setLoading(true);
    setError(null);
    setSelectedRecord(null);
    void skillsManager
      .loadScope(TAB_TO_SCOPE[activeTab])
      .then((data) => {
        if (disposed) return;
        setRecords(data.records);
        setProjectAvailable(data.projectAvailable);
        setAutomationAvailable(data.automationAvailable);
      })
      .catch((loadError: unknown) => {
        logException(loadError, 'Failed to load skills manager scope');
        if (!disposed) setError(t('common:skills.failedToLoad'));
      })
      .finally(() => {
        if (!disposed) setLoading(false);
      });
    return () => {
      disposed = true;
    };
  }, [activeTab, isImportTab, refreshKey, skillsManager, t]);

  const menuEntries = useMemo(() => {
    const query = searchQuery.trim();
    const matching = records.filter(
      (record) =>
        !query ||
        skillMatchesQuery(
          query,
          record.skill.metadata.name,
          record.skill.metadata.description
        ) ||
        record.sourceLabel.toLowerCase().includes(query.toLowerCase())
    );

    if (!isEffectiveTab) {
      return [...matching].sort(byName).map((record): MenuEntry => ({
        kind: 'record',
        id: recordId(record),
        record,
      }));
    }

    const entries: MenuEntry[] = [];
    for (const status of SECTION_ORDER) {
      const section = matching.filter((r) => r.status === status).sort(byName);
      if (section.length === 0) continue;
      entries.push({
        kind: 'header',
        id: `header-${status}`,
        label: t(`common:skills.section.${status}`, {
          count: section.length,
        }),
      });
      entries.push(
        ...section.map((record): MenuEntry => ({
          kind: 'record',
          id: recordId(record),
          record,
        }))
      );
    }
    return entries;
  }, [records, searchQuery, isEffectiveTab, t]);

  // Rendered rows for the current tab EXCLUDING the search filter: every record,
  // plus one section header per non-empty status on the effective tab. This is
  // the count the host content-sizes to -- excluding the query keeps the pane
  // height stable across search keystrokes (it only reflows on a tab switch).
  const tabRowCount = useMemo(() => {
    if (!isEffectiveTab) {
      return records.length;
    }
    const sectionCount = SECTION_ORDER.filter((status) =>
      records.some((record) => record.status === status)
    ).length;
    return records.length + sectionCount;
  }, [records, isEffectiveTab]);

  // Keep the pane on preference sizing (not the list-count content path) unless
  // real list rows exist for this tab: the import tab is not a list, a pending
  // load still holds the previous tab's records, the error/empty states render a
  // single line, and the full-pane detail view (SkillDetailView) sizes itself
  // from the pane height, so it must keep the taller preference-path budget
  // rather than the list count.
  useEffect(() => {
    onRowCountChange?.(
      isImportTab || loading || error !== null || selectedRecord !== null
        ? undefined
        : tabRowCount
    );
  }, [
    isImportTab,
    loading,
    error,
    selectedRecord,
    tabRowCount,
    onRowCountChange,
  ]);

  const editScope: EditableSkillsScope =
    activeTab === SkillTab.Project ? SettingsLevel.Project : SettingsLevel.User;

  const noticeForRefusal = (
    refusal: Exclude<SkillToggleEligibility, { kind: 'ok' }>
  ): string => {
    switch (refusal.kind) {
      case 'shadowed':
        return t('common:skills.notice.shadowed', {
          source: refusal.shadowedBy,
        });
      case 'invalid':
        return t('common:skills.notice.invalid', {
          path: skillDiagnosticText(refusal.filePath),
        });
      case 'no-project':
        return t('common:skills.noProjectScope');
      case 'frontmatter-disabled':
        return t('common:skills.notice.frontmatterDisabled', {
          path: skillDiagnosticText(refusal.filePath),
        });
      case 'disabled-elsewhere':
        return t('common:skills.notice.disabledElsewhere', {
          source: ledgerSourcesLabel(refusal.sources),
        });
      default:
        return assertNever(refusal);
    }
  };

  const toggleRecord = async (record: ResolvedSkillRecord) => {
    const eligibility = getToggleEligibility(
      record,
      editScope,
      projectAvailable
    );

    if (eligibility.kind !== 'ok') {
      setNotice(noticeForRefusal(eligibility));
      return;
    }

    try {
      setSaving(true);
      setNotice(null);
      await skillsManager.setSkillDisabled(
        editScope,
        record.skill.metadata.name,
        eligibility.disable
      );
      setRefreshKey((key) => key + 1);
      if (remoteSessionId !== undefined) {
        onRemoteSkillsChanged?.(remoteSessionId);
      }
      addEphemeralSystemMessage?.(
        t(
          eligibility.disable
            ? 'common:skills.toggledSkillDisabled'
            : 'common:skills.toggledSkillEnabled',
          { name: record.skill.metadata.name }
        ),
        {
          messageType: MessageType.SystemNotification,
          visibility: MessageVisibility.UserOnly,
        }
      );
    } catch (saveError) {
      logException(saveError, 'Failed to toggle skill');
      setNotice(t('common:skills.failedToSave'));
    } finally {
      setSaving(false);
    }
  };

  // No anchorKey: with the selection unpinned the hook already falls back to
  // the first selectable row, which is what `initialIndex: 0` resolved to.
  // `epoch: activeTab` re-anchors the selection on every tab switch (the old
  // `setSelectedIndex(0)` call in the Tab handler).
  const { selectedIndex } = useMenuListSelection<MenuEntry>({
    rows: menuEntries,
    isSelectable: (entry) => entry.kind === 'record',
    rowKey: menuEntryKey,
    epoch: activeTab,
    onSelect: (entry) => {
      if (entry.kind === 'record') setSelectedRecord(entry.record);
    },
    onCancel: onClose,
    enableCharKeys: false,
    isActive: !isImportTab && !loading && !error && !saving && !selectedRecord,
  });

  useKeypressHandler(
    (event) => {
      const char = plainChar(event);
      if (selectedRecord) {
        if (isKey(event, NamedKey.Escape)) {
          setSelectedRecord(null);
          return true;
        }
        return false;
      }

      if (isKey(event, NamedKey.Tab) && !searchQuery.trim()) {
        setNotice(null);
        onTabChange(tabIds[(tabIds.indexOf(activeTab) + 1) % tabIds.length]);
        return true;
      }

      if (isImportTab) {
        if (isKey(event, NamedKey.Escape)) {
          onClose();
          return true;
        }
        return false;
      }

      // useMenuListSelection is inactive in these states, so Esc must close here.
      if (
        isKey(event, NamedKey.Escape) &&
        (loading || error !== null || saving)
      ) {
        onClose();
        return true;
      }

      if (char === ' ' && !saving && !loading && !error) {
        const entry = menuEntries[selectedIndex];
        if (entry?.kind === 'record') {
          void toggleRecord(entry.record);
        }
        return true;
      }

      return false;
    },
    // The Navigation layer runs before the focused search TextInput, which
    // consumes ignored inputs (like Space) instead of passing them through.
    { isActive: true, layer: KeypressLayer.Navigation }
  );

  const descriptionRows = isEffectiveTab
    ? SKILLS_EFFECTIVE_DESCRIPTION_ROWS
    : 0;
  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    // Single-sourced with the content-height resolver (SKILLS_LIST_CHROME_ROWS =
    // OUTER + SEARCH + NOTICE) plus the effective tab's description row.
    chromeRows: SKILLS_LIST_CHROME_ROWS + descriptionRows,
    fallbackRows: STANDARD_MENU_VISIBLE_ROW_COUNT,
    minRows: MIN_SKILLS_MENU_ROWS,
  });
  const budgetedContentHeight =
    paneHeight !== undefined
      ? Math.max(
          MIN_SKILLS_MENU_ROWS,
          paneHeight - SKILLS_MENU_OUTER_CHROME_ROWS
        )
      : undefined;
  // The list view floors its content box to search + list rows (+ description on
  // the effective tab): subtract the NOTICE reserve too so a content-sized pane
  // leaves no blank filler row while the transient notice is absent (the box
  // grows by NOTICE when a notice shows). The import tab has no notice, so it
  // keeps the full budgeted height.
  const contentMinHeight =
    paneHeight !== undefined
      ? Math.max(
          MIN_SKILLS_MENU_ROWS,
          paneHeight - SKILLS_MENU_OUTER_CHROME_ROWS - SKILLS_MENU_NOTICE_ROWS
        )
      : STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT;
  const importContentHeight = budgetedContentHeight ?? SKILLS_CONTENT_HEIGHT;

  if (isImportTab) {
    return (
      <MenuContainer
        title={t('common:skills.title')}
        titleBold={false}
        width={terminalWidth}
        headerTabs={<TabHeader tabs={tabs} activeTab={activeTab} />}
        helpText={t('common:skills.helpImport')}
        showDefaultHelp={false}
      >
        <Box flexDirection="column" height={importContentHeight}>
          <ImportSkillsTab onComplete={() => onTabChange(SkillTab.Effective)} />
        </Box>
      </MenuContainer>
    );
  }

  if (selectedRecord) {
    return (
      <SkillDetailView
        key={recordId(selectedRecord)}
        record={selectedRecord}
        paneHeight={paneHeight}
      />
    );
  }

  const { windowStart, visibleItems, padCount } = getWindowedListSlice({
    items: menuEntries,
    selectedIndex,
    visibleCount,
    anchorRow:
      selectedIndex < visibleCount
        ? selectedIndex
        : Math.floor(visibleCount / 2),
  });

  const renderRecordRow = (record: ResolvedSkillRecord, selected: boolean) => {
    const dimmed =
      record.status === SkillStatus.Shadowed ||
      record.status === SkillStatus.Disabled ||
      record.status === SkillStatus.Invalid;
    const nameColor = selected
      ? COLORS.primary
      : dimmed
        ? COLORS.text.muted
        : COLORS.text.primary;

    const description = (record.skill.metadata.description ?? '')
      .replace(/\s+/g, ' ')
      .trim();

    // Non-enabled rows swap the description for the status attribution so
    // the important part survives narrow-terminal truncation.
    const suffixParts: string[] = [];
    if (record.status === SkillStatus.Enabled && description) {
      suffixParts.push(description);
    }
    if (isEffectiveTab || activeTab === SkillTab.Plugins) {
      suffixParts.push(record.sourceLabel);
    }
    if (record.status === SkillStatus.Disabled) {
      suffixParts.push(
        t('common:skills.rowDisabled', {
          source: disabledByLabel(record, t('common:skills.frontmatterSource')),
        })
      );
    } else if (record.status === SkillStatus.Shadowed) {
      suffixParts.push(
        t('common:skills.rowShadowed', {
          source: record.shadowedBy?.sourceLabel ?? '',
        })
      );
    } else if (record.status === SkillStatus.Invalid) {
      const reason = invalidReasonLabel(record, t);
      suffixParts.push(
        reason
          ? t('common:skills.rowInvalidWithReason', { reason })
          : t('common:skills.rowInvalid')
      );
    }

    return (
      <Text key={recordId(record)} color={nameColor} wrap="truncate-end">
        {selected ? '> ' : '  '}
        {record.skill.metadata.name}
        <Text color={COLORS.text.muted}>
          {suffixParts.length > 0 ? `  ${suffixParts.join(' · ')}` : ''}
        </Text>
      </Text>
    );
  };

  return (
    <FilterableMenuContainer<SkillTab>
      title={t('common:skills.title')}
      width={terminalWidth}
      tabs={tabs}
      activeTab={activeTab}
      hideHeaderWhenSearching
      searchValue={searchQuery}
      onSearchChange={(value) => setSearchQuery(cleanPastedText(value))}
      searchPlaceholder={t('common:skills.searchPlaceholder')}
      shouldIgnoreSearchInput={(event) => event.char === ' '}
      helpText={t('common:skills.helpBrowse')}
      minContentHeight={contentMinHeight}
      description={
        isEffectiveTab ? t('common:skills.effectiveDescription') : undefined
      }
    >
      {notice && (
        <Box marginBottom={1}>
          <Text color={COLORS.warning} wrap="truncate-end">
            {notice}
          </Text>
        </Box>
      )}
      {loading ? (
        <Text color={COLORS.text.muted}>
          {t('common:skills.loadingSkills')}
        </Text>
      ) : error ? (
        <Text color={COLORS.error}>{error}</Text>
      ) : activeTab === SkillTab.Project && !projectAvailable ? (
        <Text color={COLORS.text.muted}>
          {t('common:skills.noProjectScope')}
        </Text>
      ) : menuEntries.length === 0 ? (
        <Text color={COLORS.text.muted}>
          {searchQuery.trim()
            ? t('common:skills.noSkillsMatch', { query: searchQuery })
            : t('common:skills.emptyState')}
        </Text>
      ) : (
        <Box flexDirection="column" height={visibleCount}>
          {visibleItems.map((entry, index) => {
            const absoluteIndex = windowStart + index;
            const selected = absoluteIndex === selectedIndex;
            if (entry.kind === 'header') {
              return (
                <Text key={entry.id} color={COLORS.text.muted} bold>
                  {entry.label}
                </Text>
              );
            }
            return renderRecordRow(entry.record, selected);
          })}
          {Array.from({ length: padCount }).map((_, index) => (
            <Text key={`pad-${index}`}> </Text>
          ))}
        </Box>
      )}
    </FilterableMenuContainer>
  );
}
