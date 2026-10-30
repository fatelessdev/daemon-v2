import { Box, Text } from 'ink';
import {
  Fragment,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { TextInput } from '@/components/common/TextInput';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import {
  SESSIONS_LIST_CHROME_ROWS,
  SESSIONS_LIST_NOTICE_ROWS,
  SESSIONS_LIST_SUBVIEW_ROWS,
} from '@/panes/constants';
import { SessionMetadata } from '@/services/types';
import {
  displayWidth as getDisplayWidth,
  truncateEndByDisplayWidth,
} from '@/utils/displayWidth';
import { formatRelativeTime } from '@/utils/formatRelativeTime';
import { cleanPastedText } from '@/utils/pasteHandler';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

// Fallback visible-row count when the list is rendered outside a pane (no
// height budget threaded in), e.g. in isolation tests.
const VISIBLE_COUNT = 10;
const MIN_SESSION_LIST_ROWS = 3;
const MENU_HORIZONTAL_CHROME_WIDTH = 4;
const ROW_MARKER_COLUMN_WIDTH = 2;
const COLUMN_GAP = 1;
const TITLE_PATH_GAP = 2;
const SIZE_COLUMN_WIDTH = 6;
const MIN_TITLE_COLUMN_WIDTH = 16;
/**
 * Below this many cells for the mission name, an agent's label shows only
 * its "agent" tag so the agent's own title keeps the room.
 */
const MIN_AGENT_MISSION_WIDTH = 10;
const MIN_PATH_COLUMN_WIDTH = 4;
const MAX_PATH_COLUMN_SHARE = 0.4;
// Display width of the confirm panel's accent bar ('▌ ').
const CONFIRM_BAR_WIDTH = 2;
// Marker on the row an open archive/restore confirm is about. Intent-neutral:
// ✓/✗ read as already-done/failed outcomes, not pending intents. The intent
// itself is carried by the marker's color.
const PENDING_CONFIRM_MARKER = '»';

type SessionListMode = 'browse' | 'rename' | 'archive-confirm';
/** What the archive-confirm modal will do on Enter: archive a live session or
 * restore one from the Archived tab. */
type ArchiveIntent = 'archive' | 'restore';

const isLiveCurrentProjectSession = (session: SessionMetadata): boolean =>
  Boolean(session.isCurrentProject) && !session.isExec && !session.archivedAt;
const isArchivedSession = (session: SessionMetadata): boolean =>
  Boolean(session.archivedAt);

/**
 * Single declaration of the picker's tabs: id, header label, row filter, and
 * whether the Path column shows. The per-tab filter, the Tab-key cycle, and
 * the tab header all derive from this list, so the next tab is one row here.
 */
const SESSION_TABS = [
  {
    id: 'currentFolder',
    labelKey: 'sessions.tabs.currentFolder',
    showPath: false,
    filter: isLiveCurrentProjectSession,
  },
  {
    id: 'all',
    labelKey: 'sessions.tabs.all',
    showPath: true,
    filter: (session: SessionMetadata) =>
      !session.isExec && !session.archivedAt,
  },
  {
    id: 'exec',
    labelKey: 'sessions.tabs.exec',
    showPath: true,
    filter: (session: SessionMetadata) =>
      Boolean(session.isExec) && !session.archivedAt,
  },
  {
    id: 'favorites',
    labelKey: 'sessions.tabs.favorites',
    showPath: true,
    filter: (session: SessionMetadata) =>
      Boolean(session.isFavorite) && !session.isExec && !session.archivedAt,
  },
  {
    // One home for everything archived, regardless of project or kind.
    id: 'archived',
    labelKey: 'sessions.tabs.archived',
    showPath: true,
    filter: isArchivedSession,
  },
] as const;

type SessionTab = (typeof SESSION_TABS)[number]['id'];

const getNextTab = (current: SessionTab): SessionTab => {
  const currentIndex = SESSION_TABS.findIndex((tab) => tab.id === current);
  return (
    SESSION_TABS[(currentIndex + 1) % SESSION_TABS.length]?.id ??
    'currentFolder'
  );
};

/**
 * User-controlled strings (session titles, paths) rendered into single-row
 * cells: strip escape sequences (including SGR) so a crafted title cannot
 * inject terminal control sequences, and collapse newlines (which the
 * sanitizer deliberately preserves) so one row stays one row.
 */
const sanitizeCellText = (text: string): string =>
  sanitizeTerminalDisplayText(text, { stripSgr: true }).replaceAll('\n', ' ');

interface SessionListColumnWidthParams {
  terminalWidth: number;
  timeColumnWidth: number;
  showPath: boolean;
  maxPathWidth: number;
}

interface SessionListColumnWidths {
  titleColumnWidth: number;
  pathColumnWidth: number;
}

export function getSessionListColumnWidths({
  terminalWidth,
  timeColumnWidth,
  showPath,
  maxPathWidth,
}: SessionListColumnWidthParams): SessionListColumnWidths {
  const fixedColumnsWidth =
    ROW_MARKER_COLUMN_WIDTH +
    timeColumnWidth +
    COLUMN_GAP +
    timeColumnWidth +
    COLUMN_GAP +
    SIZE_COLUMN_WIDTH +
    COLUMN_GAP;
  const flexibleWidth = Math.max(
    terminalWidth - MENU_HORIZONTAL_CHROME_WIDTH - fixedColumnsWidth,
    MIN_TITLE_COLUMN_WIDTH
  );

  if (!showPath) {
    return { titleColumnWidth: flexibleWidth, pathColumnWidth: 0 };
  }

  const titleAndPathWidth = Math.max(
    flexibleWidth - TITLE_PATH_GAP,
    MIN_TITLE_COLUMN_WIDTH + MIN_PATH_COLUMN_WIDTH
  );
  const pathShareLimit = Math.max(
    MIN_PATH_COLUMN_WIDTH,
    Math.floor(titleAndPathWidth * MAX_PATH_COLUMN_SHARE)
  );
  const pathTitleReserveLimit = Math.max(
    MIN_PATH_COLUMN_WIDTH,
    titleAndPathWidth - MIN_TITLE_COLUMN_WIDTH
  );
  const pathColumnWidth = Math.min(
    Math.max(maxPathWidth, MIN_PATH_COLUMN_WIDTH),
    pathShareLimit,
    pathTitleReserveLimit
  );

  return {
    titleColumnWidth: titleAndPathWidth - pathColumnWidth,
    pathColumnWidth,
  };
}

interface SessionListProps {
  sessions: SessionMetadata[];
  currentSessionId?: string;
  onSelect: (sessionId: string) => void;
  onCancel: () => void;
  onArchive?: (sessionId: string) => Promise<void>;
  /** Restores an archived session (the Archived tab's Ctrl+X action). */
  onRestore?: (sessionId: string) => Promise<void>;
  onRename?: (sessionId: string, newTitle: string) => Promise<void>;
  onModeChange?: (mode: SessionListMode) => void;
  /** Opens the fork-tree view (`/tree`) seeded from the given session. */
  onShowTree?: (sessionId: string) => void;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
  /**
   * Reports the current-tab, search-independent session count up to the host so
   * the pane can content-size to it. Reported (not raw `sessions.length`) so the
   * pane fits the visible tab without blank filler on tall terminals.
   */
  onRowCountChange?: (count: number) => void;
  /** One line above the search box, for a list that may be incomplete. */
  notice?: string;
  /** "agent · <mission>" by session id, for Missions 2.0 agents. */
  agentLabels?: ReadonlyMap<string, string>;
}

export function SessionList({
  sessions,
  currentSessionId,
  onSelect,
  onCancel,
  onArchive,
  onRestore,
  onRename,
  onModeChange,
  onShowTree,
  paneHeight,
  onRowCountChange,
  notice,
  agentLabels,
}: SessionListProps) {
  const { t } = useTranslation('common');
  const { width: terminalWidth } = useTerminalDimensions();
  // Tab chosen explicitly with the Tab key. While unset, the tab is derived
  // from the data: Current Folder, unless that view would be empty while
  // archived sessions exist — then open on Archived (restore is one Ctrl+X
  // away) instead of an empty-looking list. The comparison is scoped to what
  // Current Folder actually shows (this project's live sessions): the picker
  // lists every project, so live sessions elsewhere must not mask an
  // all-archived current project. Deriving rather than initializing state
  // covers the async open too: sessions stream in after mount and the tab
  // follows them.
  const [chosenTab, setChosenTab] = useState<SessionTab | null>(null);
  const selectedTab =
    chosenTab ??
    (!sessions.some(isLiveCurrentProjectSession) &&
    sessions.some(isArchivedSession)
      ? 'archived'
      : 'currentFolder');

  const [searchQuery, setSearchQuery] = useState('');
  const [mode, setMode] = useState<SessionListMode>('browse');
  const [archiveSessionId, setArchiveSessionId] = useState<string | null>(null);
  const [archiveSessionTitle, setArchiveSessionTitle] = useState('');
  const [archiveIntent, setArchiveIntent] = useState<ArchiveIntent>('archive');
  const [isArchiving, setIsArchiving] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renamePlaceholder, setRenamePlaceholder] = useState('');
  const [renameSessionId, setRenameSessionId] = useState<string | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  const hasHandledInitialCatchupRefreshRef = useRef(false);
  const previousSessionsOrderKeyRef = useRef<string | null>(null);
  const hasUserMovedSelectionRef = useRef(false);

  const activeTab =
    SESSION_TABS.find((tab) => tab.id === selectedTab) ?? SESSION_TABS[0];

  // Sessions in the current tab, BEFORE the search filter. This is the
  // search-independent count the pane content-sizes to: including the query
  // would reflow the pane height on every keystroke.
  const tabSessions = useMemo(
    () => sessions.filter(activeTab.filter),
    [sessions, activeTab]
  );

  // Apply the search filter on top of the tab filter for what actually renders.
  const displaySessions = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) {
      return tabSessions;
    }
    return tabSessions.filter((s) => s.title.toLowerCase().includes(query));
  }, [tabSessions, searchQuery]);

  // Report the current-tab count up so the host content-sizes the pane to it.
  useEffect(() => {
    onRowCountChange?.(tabSessions.length);
  }, [tabSessions.length, onRowCountChange]);

  // Calculate column widths for relative time columns.
  // Compute max display width of all relative time strings to handle CJK.
  const timeColumnWidth = useMemo(() => {
    let maxWidth = 8; // minimum column width for 'Modified'/'Created' header
    for (const session of displaySessions) {
      const modWidth = getDisplayWidth(
        formatRelativeTime(session.modifiedTime)
      );
      const creWidth = getDisplayWidth(formatRelativeTime(session.createdTime));
      if (modWidth > maxWidth) maxWidth = modWidth;
      if (creWidth > maxWidth) maxWidth = creWidth;
    }
    // Add 1 for spacing
    return maxWidth + 1;
  }, [displaySessions]);

  // Whether to show the path column (every tab but Current Folder).
  const showPath = activeTab.showPath;

  // Size the path column from the current tab, but reserve most wide-terminal
  // growth for titles so long paths don't starve the title column.
  const maxPathWidth = useMemo(() => {
    let maxW = 4; // minimum for "Path" header
    for (const session of displaySessions) {
      if (session.cwd) {
        const w = getDisplayWidth(session.cwd);
        if (w > maxW) maxW = w;
      }
    }
    return maxW;
  }, [displaySessions]);
  const { titleColumnWidth, pathColumnWidth } = getSessionListColumnWidths({
    terminalWidth,
    timeColumnWidth,
    showPath,
    maxPathWidth,
  });
  // Capped so a long mission title leaves room for the agent's own.
  const agentLabelWidth = Math.floor(titleColumnWidth / 2);
  const agentTag = t('sessions.agentTag');
  const showsAgentMission =
    agentLabelWidth -
      getDisplayWidth(t('sessions.agentLabel', { mission: '' })) >=
    MIN_AGENT_MISSION_WIDTH;

  const sessionsOrderKey = useMemo(
    () => sessions.map((session) => session.id).join('\u0000'),
    [sessions]
  );

  // Canonical menu-list selection (CLI-2129): keyed by session id, so the
  // cursor follows the row across reorders, search edits, and async data
  // refreshes. Switching tabs (epoch) re-anchors to the tab's first row; a
  // selected row that leaves the filtered set falls back to the first row.
  const { selectedIndex, handleArrow, selectKey } =
    useMenuListSelection<SessionMetadata>({
      rows: displaySessions,
      rowKey: (session) => session.id,
      epoch: selectedTab,
    });

  // Initial catch-up refresh: the async session fetch reorders the list once
  // shortly after mount. Until then an untouched selection follows the first
  // row; once that refresh lands, the row it rests on is pinned so later
  // refreshes no longer move it.
  useEffect(() => {
    if (previousSessionsOrderKeyRef.current === null) {
      previousSessionsOrderKeyRef.current = sessionsOrderKey;
      return;
    }

    if (previousSessionsOrderKeyRef.current === sessionsOrderKey) {
      return;
    }

    previousSessionsOrderKeyRef.current = sessionsOrderKey;

    if (hasHandledInitialCatchupRefreshRef.current) {
      return;
    }

    hasHandledInitialCatchupRefreshRef.current = true;

    if (!hasUserMovedSelectionRef.current) {
      selectKey(displaySessions[0]?.id ?? null);
    }
  }, [displaySessions, sessionsOrderKey, selectKey]);

  // Ctrl+R handler - enter rename mode
  const handleCtrlR = useCallback(() => {
    if (mode !== 'browse') return;
    if (displaySessions.length > 0 && displaySessions[selectedIndex]) {
      const session = displaySessions[selectedIndex];
      setRenamePlaceholder(
        session.title ? sanitizeCellText(session.title) : t('sessions.untitled')
      );
      setRenameValue('');
      setRenameSessionId(session.id);
      setMode('rename');
      onModeChange?.('rename');
    }
  }, [mode, displaySessions, selectedIndex, onModeChange]);

  // Ctrl+X handler - enter archive confirmation mode. On the Archived tab the
  // same chord means restore, so the confirm modal gets an intent.
  const handleCtrlX = useCallback(() => {
    if (mode !== 'browse') return;
    if (displaySessions.length > 0 && displaySessions[selectedIndex]) {
      const session = displaySessions[selectedIndex];
      const intent: ArchiveIntent =
        selectedTab === 'archived' ? 'restore' : 'archive';
      if (intent === 'archive' && !onArchive) return;
      if (intent === 'restore' && !onRestore) return;
      setArchiveSessionId(session.id);
      setArchiveSessionTitle(
        session.title ? sanitizeCellText(session.title) : t('sessions.untitled')
      );
      setArchiveIntent(intent);
      setMode('archive-confirm');
      onModeChange?.('archive-confirm');
    }
  }, [
    mode,
    displaySessions,
    selectedIndex,
    selectedTab,
    onArchive,
    onRestore,
    onModeChange,
    t,
  ]);

  // Exit archive confirmation mode
  const exitArchiveMode = useCallback(() => {
    setMode('browse');
    setArchiveSessionId(null);
    setArchiveSessionTitle('');
    setArchiveIntent('archive');
    setIsArchiving(false);
    onModeChange?.('browse');
  }, [onModeChange]);

  // Exit rename mode
  const exitRenameMode = useCallback(() => {
    setMode('browse');
    setRenameValue('');
    setRenamePlaceholder('');
    setRenameSessionId(null);
    setIsRenaming(false);
    onModeChange?.('browse');
  }, [onModeChange]);

  // Submit rename
  const handleRenameSubmit = useCallback(async () => {
    if (!renameSessionId || isRenaming) return;

    // The placeholder only shows the current title; submitting nothing keeps it.
    const newTitle = renameValue.trim();
    if (!newTitle || !onRename) {
      exitRenameMode();
      return;
    }

    setIsRenaming(true);
    try {
      await onRename(renameSessionId, newTitle);
    } finally {
      exitRenameMode();
    }
  }, [renameSessionId, onRename, isRenaming, renameValue, exitRenameMode]);

  // Submit archive/restore. The parent applies the change optimistically, so
  // by the time this resolves the row is usually gone from displaySessions;
  // move the selection to the row that slides into the vacated slot (rather
  // than snapping back to the top) to keep repeat archiving/restoring fast.
  const handleArchiveConfirm = useCallback(async () => {
    const action = archiveIntent === 'restore' ? onRestore : onArchive;
    if (!archiveSessionId || isArchiving || !action) {
      exitArchiveMode();
      return;
    }

    const nextSelection =
      displaySessions[selectedIndex + 1]?.id ??
      displaySessions[selectedIndex - 1]?.id ??
      null;

    setIsArchiving(true);
    try {
      await action(archiveSessionId);
      selectKey(nextSelection);
    } finally {
      exitArchiveMode();
    }
  }, [
    archiveSessionId,
    archiveIntent,
    isArchiving,
    onArchive,
    onRestore,
    displaySessions,
    selectedIndex,
    exitArchiveMode,
    selectKey,
  ]);

  // Handle keyboard navigation via KeypressProvider
  useKeypressHandler(
    (event) => {
      // In rename mode, handle Escape to exit
      if (mode === 'rename') {
        if (matchKeyboardChord(event, 'escape')) {
          exitRenameMode();
          return true;
        }
        // Block all other keys in rename mode - TextInput handles the rest
        return false;
      }

      // In archive-confirm mode, handle Enter/Escape only
      if (mode === 'archive-confirm') {
        if (matchKeyboardChord(event, 'escape')) {
          exitArchiveMode();
          return true;
        }
        if (matchKeyboardChord(event, 'enter')) {
          void handleArchiveConfirm();
          return true;
        }
        return false;
      }

      // Printable characters are left for the always-focused search input on the
      // Input layer, so Escape is the only close chord here.
      if (matchKeyboardChord(event, 'escape')) {
        onCancel();
        return true;
      }

      // Ctrl+X to enter archive confirmation mode
      if (matchKeyboardChord(event, 'ctrl-x')) {
        handleCtrlX();
        return true;
      }

      // Ctrl+R to enter rename mode
      if (matchKeyboardChord(event, 'ctrl-r')) {
        handleCtrlR();
        return true;
      }

      // Ctrl+F to open the fork tree seeded from the selected session
      if (matchKeyboardChord(event, 'ctrl-f')) {
        const session = displaySessions[selectedIndex];
        if (onShowTree && session) {
          onShowTree(session.id);
          return true;
        }
        return false;
      }

      if (matchKeyboardChord(event, 'enter')) {
        if (displaySessions.length > 0 && displaySessions[selectedIndex]) {
          onSelect(displaySessions[selectedIndex].id);
          return true;
        }
        return false;
      }

      if (matchKeyboardChord(event, 'up-arrow')) {
        hasUserMovedSelectionRef.current = true;
        handleArrow(-1);
        return true;
      }

      if (matchKeyboardChord(event, 'down-arrow')) {
        hasUserMovedSelectionRef.current = true;
        handleArrow(1);
        return true;
      }

      if (matchKeyboardChord(event, 'tab')) {
        setChosenTab(getNextTab(selectedTab));
        return true;
      }

      return false;
    },
    { layer: KeypressLayer.Navigation }
  );

  // Handle search input changes
  const handleSearchChange = (value: string) => {
    setSearchQuery(cleanPastedText(value));
  };

  // Cap the visible rows to the pane's height budget so the manager scrolls
  // internally instead of overflowing the terminal (falls back to the fixed
  // count when rendered outside a pane). While a sub-view panel (rename,
  // archive/restore confirm) is open, its rows join the chrome on BOTH sides
  // of the budget (see paneContentRows) — otherwise the window would absorb
  // the pane's growth and the panel's lines would compress into each other.
  // A sub-view panel takes the notice's place, so a short pane never has to
  // fit both.
  const shownNotice = mode === 'browse' ? notice : undefined;
  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows:
      SESSIONS_LIST_CHROME_ROWS +
      (mode === 'browse' ? 0 : SESSIONS_LIST_SUBVIEW_ROWS) +
      (shownNotice === undefined ? 0 : SESSIONS_LIST_NOTICE_ROWS),
    fallbackRows: VISIBLE_COUNT,
    minRows: MIN_SESSION_LIST_ROWS,
  });

  // Anchor selection at the 8th row (index 7) when scrolling down
  const anchorRow = 7;
  const { windowStart, visibleItems: visibleSlice } = getWindowedListSlice({
    items: displaySessions,
    selectedIndex,
    visibleCount,
    anchorRow,
  });
  const end = Math.min(
    windowStart + visibleSlice.length,
    displaySessions.length
  );

  // One derived descriptor per confirm intent: accent color plus the panel and
  // help copy. Every archive/restore branch in the JSX reads this instead of
  // re-branching on the intent.
  const confirmPresentation =
    archiveIntent === 'restore'
      ? {
          color: COLORS.success,
          busyLabel: t('sessions.restoring'),
          prompt: t('sessions.restoreConfirmPrompt', {
            title: archiveSessionTitle,
          }),
          description: t('sessions.restoreDescription'),
          help: t('sessions.helpRestoreConfirm'),
        }
      : {
          color: COLORS.highlightDanger,
          busyLabel: t('sessions.archiving'),
          prompt: t('sessions.archiveConfirmPrompt', {
            title: archiveSessionTitle,
          }),
          description: t('sessions.archiveDescription'),
          help: t('sessions.helpArchiveConfirm'),
        };

  return (
    <MenuContainer
      title={t('sessions.titleGeneric')}
      titleBold={false}
      width={terminalWidth}
      headerRight={
        // One truncating line: SESSIONS_LIST_CHROME_ROWS budgets the tabs a
        // single row, and a wrapped tab pushes the last list row onto the border.
        <Text wrap="truncate-end">
          {SESSION_TABS.map((tab, index) => (
            <Fragment key={tab.id}>
              {index > 0 && <Text color={COLORS.text.muted}> | </Text>}
              <Text
                color={
                  selectedTab === tab.id ? COLORS.primary : COLORS.text.muted
                }
              >
                {selectedTab === tab.id ? '◉' : '○'} {t(tab.labelKey)}
              </Text>
            </Fragment>
          ))}
        </Text>
      }
      helpText={
        mode === 'rename'
          ? t('sessions.helpRename')
          : mode === 'archive-confirm'
            ? confirmPresentation.help
            : selectedTab === 'archived'
              ? t('sessions.helpBrowseArchived')
              : t('sessions.helpBrowseShort')
      }
      helpRight={
        mode === 'browse'
          ? displaySessions.length === 0
            ? t('sessions.rangeEmpty')
            : t('sessions.range', {
                start: windowStart + 1,
                end,
                total: displaySessions.length,
              })
          : undefined
      }
      showDefaultHelp={false}
    >
      {shownNotice !== undefined && (
        <Box marginBottom={1}>
          <Text color={COLORS.warning} wrap="truncate-end">
            {shownNotice}
          </Text>
        </Box>
      )}
      {/* Search input - disabled when in rename/archive-confirm mode */}
      <Box marginBottom={1}>
        {mode === 'browse' ? (
          <TextInput
            value={searchQuery}
            onChange={handleSearchChange}
            placeholder={t('sessions.searchPlaceholder')}
          />
        ) : (
          <Text color={COLORS.text.muted}>
            {searchQuery || t('sessions.searchPlaceholder')}
          </Text>
        )}
      </Box>

      {/* Column headers */}
      <Box marginTop={0} marginBottom={1}>
        <Box width={ROW_MARKER_COLUMN_WIDTH}>
          <Text> </Text>
        </Box>
        <Box width={timeColumnWidth} marginRight={COLUMN_GAP}>
          <Text color={COLORS.text.muted}>
            {t('sessions.columns.modified')}
          </Text>
        </Box>
        <Box width={timeColumnWidth} marginRight={COLUMN_GAP}>
          <Text color={COLORS.text.muted}>{t('sessions.columns.created')}</Text>
        </Box>
        <Box width={SIZE_COLUMN_WIDTH} marginRight={COLUMN_GAP}>
          <Text color={COLORS.text.muted}>{t('sessions.columns.size')}</Text>
        </Box>
        <Box
          width={titleColumnWidth}
          marginRight={showPath ? TITLE_PATH_GAP : 0}
        >
          <Text color={COLORS.text.muted}>{t('sessions.columns.title')}</Text>
        </Box>
        {showPath && (
          <Box width={pathColumnWidth}>
            <Text color={COLORS.text.muted}>{t('sessions.columns.path')}</Text>
          </Box>
        )}
      </Box>

      {/* Session list area (fixed-height) */}
      <Box flexDirection="column" height={visibleCount}>
        {/* Empty state when search yields no results */}
        {displaySessions.length === 0 && searchQuery.trim() && (
          <Box>
            <Text color={COLORS.text.muted}>
              {t('sessions.noMatchSearch', { query: searchQuery.trim() })}
            </Text>
          </Box>
        )}

        {/* Empty state for the Archived tab with no archived sessions */}
        {displaySessions.length === 0 &&
          !searchQuery.trim() &&
          selectedTab === 'archived' && (
            <Box>
              <Text color={COLORS.text.muted}>{t('sessions.noArchived')}</Text>
            </Box>
          )}

        {/* Session list */}
        {visibleSlice.map((session, index) => {
          const globalIndex = windowStart + index;
          const isSelected = globalIndex === selectedIndex;
          // The row the archive/restore confirm is about: keep it loudly
          // marked while the modal is up so the pending action is obvious.
          const isPendingArchive =
            mode === 'archive-confirm' && session.id === archiveSessionId;
          const color: string | undefined = isPendingArchive
            ? confirmPresentation.color
            : isSelected
              ? COLORS.text.primary
              : COLORS.text.muted;

          const isCurrent = session.id === currentSessionId;
          const rawAgentLabel = agentLabels?.get(session.id);
          const agentLabel = !rawAgentLabel
            ? undefined
            : showsAgentMission
              ? truncateEndByDisplayWidth(
                  sanitizeCellText(rawAgentLabel),
                  agentLabelWidth
                )
              : agentTag;

          return (
            <Box key={session.id} flexDirection="row">
              <Box>
                <Box width={ROW_MARKER_COLUMN_WIDTH}>
                  {isPendingArchive ? (
                    <Text bold color={confirmPresentation.color}>
                      {PENDING_CONFIRM_MARKER}
                    </Text>
                  ) : (
                    <Text color={isCurrent ? COLORS.primary : undefined}>
                      {isCurrent ? '●' : ' '}
                    </Text>
                  )}
                </Box>
                <Box width={timeColumnWidth} marginRight={COLUMN_GAP}>
                  <Text bold={isSelected} color={color}>
                    {formatRelativeTime(session.modifiedTime)}
                  </Text>
                </Box>
                <Box width={timeColumnWidth} marginRight={COLUMN_GAP}>
                  <Text bold={isSelected} color={color}>
                    {formatRelativeTime(session.createdTime)}
                  </Text>
                </Box>
                <Box width={SIZE_COLUMN_WIDTH} marginRight={COLUMN_GAP}>
                  <Text bold={isSelected} color={color}>
                    {session.messageCount}
                  </Text>
                </Box>
                <Box
                  width={titleColumnWidth}
                  marginRight={showPath ? TITLE_PATH_GAP : 0}
                >
                  <Text bold={isSelected} color={color} wrap="truncate-end">
                    {agentLabel ? (
                      <Text color={COLORS.text.muted}>{agentLabel} </Text>
                    ) : null}
                    {session.title
                      ? sanitizeCellText(session.title)
                      : t('sessions.untitled')}
                  </Text>
                </Box>
                {showPath && (
                  <Box width={pathColumnWidth}>
                    <Text bold={isSelected} color={color} wrap="truncate-end">
                      {session.cwd ? sanitizeCellText(session.cwd) : ''}
                    </Text>
                  </Box>
                )}
              </Box>
            </Box>
          );
        })}

        {/* Pad empty slots to maintain fixed height */}
        {Array.from({
          length: Math.max(
            0,
            visibleCount -
              visibleSlice.length -
              (displaySessions.length === 0 &&
              (searchQuery.trim() || selectedTab === 'archived')
                ? 1
                : 0)
          ),
        }).map((_, i) => (
          <Box key={`empty-${i}`} height={1}>
            <Text> </Text>
          </Box>
        ))}
      </Box>

      {/* Rename input - shown when in rename mode */}
      {mode === 'rename' && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={COLORS.text.muted}>
            {isRenaming ? t('sessions.saving') : t('sessions.renameLabel')}
          </Text>
          <Box marginTop={0}>
            <TextInput
              value={renameValue}
              onChange={setRenameValue}
              placeholder={renamePlaceholder}
              onSubmit={handleRenameSubmit}
            />
          </Box>
        </Box>
      )}

      {/* Archive/restore confirmation prompt. Deliberately loud: an accented
          left bar and a colored bold prompt naming the session — the pre-fix
          version rendered entirely in muted text and read as if nothing was
          waiting for confirmation. Both lines truncate to one physical row so
          the panel is exactly SESSIONS_LIST_SUBVIEW_ROWS tall by construction
          at every terminal width and locale; letting them wrap would silently
          grow the panel past the height budget and clip the prompt. */}
      {mode === 'archive-confirm' && (
        <Box flexDirection="row" marginTop={1}>
          <Text color={confirmPresentation.color}>{'▌ '}</Text>
          <Box
            flexDirection="column"
            width={Math.max(
              terminalWidth - MENU_HORIZONTAL_CHROME_WIDTH - CONFIRM_BAR_WIDTH,
              MIN_TITLE_COLUMN_WIDTH
            )}
          >
            {isArchiving ? (
              <Text bold color={COLORS.text.primary}>
                {confirmPresentation.busyLabel}
              </Text>
            ) : (
              <>
                <Text
                  bold
                  color={confirmPresentation.color}
                  wrap="truncate-end"
                >
                  {confirmPresentation.prompt}
                </Text>
                <Text color={COLORS.text.muted} wrap="truncate-end">
                  {confirmPresentation.description}
                </Text>
              </>
            )}
          </Box>
        </Box>
      )}
    </MenuContainer>
  );
}
