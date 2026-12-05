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

import { byRecency } from '@factory/runtime/session-index';

import { COLORS } from '@/components/chat/themedColors';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import { MenuContainer } from '@/components/common/MenuContainer';
import {
  findNextSelectableIndex,
  useMenuListSelection,
} from '@/components/common/menuListSelection';
import { TextInput } from '@/components/common/TextInput';
import { DROIDS_VIEW_AGE_TICK_MS } from '@/components/droids-view/constants';
import {
  getDroidMachineName,
  getMachineDaemonVersionLabel,
} from '@/components/droids-view/utils';
import { KeypressLayer } from '@/contexts/enums';
import { useCountdownTick } from '@/hooks/useCountdownTick';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import {
  SESSIONS_LIST_CHROME_ROWS,
  SESSIONS_LIST_NOTICE_ROWS,
  SESSIONS_LIST_SUBVIEW_ROWS,
} from '@/panes/constants';
import type { MachineEntry } from '@/services/machines/types';
import { groupSessionsByForkFamily } from '@/services/session-tree/groupSessionsByForkFamily';
import {
  archiveRoot,
  branchSessionIds,
  callerChain,
  findCallersOfMatches,
  flattenSubagentRows,
  isArchived,
  listedRowIndex,
  placeSubagents,
  treeRowPrefix,
} from '@/services/session-tree/treeRows';
import type {
  SubagentPlacement,
  SubagentRow,
  TreeRowBranch,
} from '@/services/session-tree/types';
import type { SelectorSession, SessionMetadata } from '@/services/types';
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
// Scrolling down keeps the selection on the window's 8th row.
const WINDOW_ANCHOR_ROW = 7;
const MIN_SESSION_LIST_ROWS = 3;
const MENU_HORIZONTAL_CHROME_WIDTH = 4;
const ROW_MARKER_COLUMN_WIDTH = 2;
const COLUMN_GAP = 1;
const TITLE_PATH_GAP = 2;
const SIZE_COLUMN_WIDTH = 6;
const TIME_COLUMN_PADDING = 1;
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
const NO_MACHINES: readonly MachineEntry[] = [];
const NO_SESSION_IDS: ReadonlySet<string> = new Set();
const ANY_TAB = (): boolean => true;
// Marker on the row an open archive/restore confirm is about. Intent-neutral:
// ✓/✗ read as already-done/failed outcomes, not pending intents. The intent
// itself is carried by the marker's color.
const PENDING_CONFIRM_MARKER = '»';

type SessionListMode = 'browse' | 'rename' | 'archive-confirm';
/** What the archive-confirm modal will do on Enter: archive a live session or
 * restore one from the Archived tab. */
type ArchiveIntent = 'archive' | 'restore';

/**
 * Single declaration of the picker's tabs: id, header label, row filter, and
 * whether the Path column shows. The per-tab filter, the Tab-key cycle, and
 * the tab header all derive from this list, so the next tab is one row here.
 * A filter reads kind and folder from the session's run (see
 * `placeSubagents`), and pins and archiving from the session itself.
 * Favorites lists what the user pinned except an exec run itself: a Task
 * pinned out of any run lists there on its own, whatever its own tags.
 */
const SESSION_TABS = [
  {
    id: 'currentFolder',
    labelKey: 'sessions.tabs.currentFolder',
    showPath: false,
    filter: (session: SessionMetadata, run: SessionMetadata) =>
      Boolean(run.isCurrentProject) && !run.isExec && !isArchived(session),
  },
  {
    id: 'all',
    labelKey: 'sessions.tabs.all',
    showPath: true,
    filter: (session: SessionMetadata, run: SessionMetadata) =>
      !run.isExec && !isArchived(session),
  },
  {
    id: 'exec',
    labelKey: 'sessions.tabs.exec',
    showPath: true,
    filter: (session: SessionMetadata, run: SessionMetadata) =>
      Boolean(run.isExec) && !isArchived(session),
  },
  {
    id: 'favorites',
    labelKey: 'sessions.tabs.favorites',
    showPath: true,
    filter: (session: SessionMetadata, run: SessionMetadata) =>
      Boolean(session.isFavorite) &&
      (session.id !== run.id || !run.isExec) &&
      !isArchived(session),
  },
  {
    // One home for everything archived, regardless of project or kind.
    id: 'archived',
    labelKey: 'sessions.tabs.archived',
    showPath: true,
    filter: isArchived,
  },
] as const;

type SessionTab = (typeof SESSION_TABS)[number]['id'];

const tabById = (id: SessionTab) =>
  SESSION_TABS.find((tab) => tab.id === id) ?? SESSION_TABS[0];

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

const opensInBranch = ({ visibleItems }: { visibleItems: TreeRowBranch[] }) =>
  (visibleItems[0]?.indent ?? 0) > 0;

/**
 * The window of rows around the selection. One that opens inside a branch
 * gives its first row to the listed row the branch hangs from, pinned above
 * the rest, so a subagent never shows without the run it belongs to; one
 * that opens on a branch's last rows starts at the listed row after them.
 */
function windowRows<Row extends TreeRowBranch>(
  rows: Row[],
  selectedIndex: number,
  visibleCount: number
): { windowStart: number; visibleItems: Row[]; pinnedRow?: Row } {
  const full = getWindowedListSlice({
    items: rows,
    selectedIndex,
    visibleCount,
    anchorRow: WINDOW_ANCHOR_ROW,
  });
  if (visibleCount < 2 || !opensInBranch(full)) return full;
  const belowPin = getWindowedListSlice({
    items: rows,
    selectedIndex,
    visibleCount: visibleCount - 1,
    anchorRow: WINDOW_ANCHOR_ROW - 1,
  });
  const { windowStart } = belowPin;
  return opensInBranch(belowPin)
    ? { ...belowPin, pinnedRow: rows[listedRowIndex(rows, windowStart)] }
    : {
        windowStart,
        visibleItems: rows.slice(windowStart, windowStart + visibleCount),
      };
}

interface SessionListColumnWidthParams {
  terminalWidth: number;
  /** Widest relative time; the time columns never shrink below it. */
  timeValueWidth: number;
  /** Widest time header; it truncates rather than squeeze the title. */
  timeLabelWidth: number;
  showPath: boolean;
  maxPathWidth: number;
}

interface SessionListColumnWidths {
  timeColumnWidth: number;
  titleColumnWidth: number;
  pathColumnWidth: number;
}

export function getSessionListColumnWidths({
  terminalWidth,
  timeValueWidth,
  timeLabelWidth,
  showPath,
  maxPathWidth,
}: SessionListColumnWidthParams): SessionListColumnWidths {
  const minFlexibleWidth = showPath
    ? MIN_TITLE_COLUMN_WIDTH + TITLE_PATH_GAP + MIN_PATH_COLUMN_WIDTH
    : MIN_TITLE_COLUMN_WIDTH;
  const timeAndFlexibleWidth =
    terminalWidth -
    MENU_HORIZONTAL_CHROME_WIDTH -
    ROW_MARKER_COLUMN_WIDTH -
    SIZE_COLUMN_WIDTH -
    3 * COLUMN_GAP;
  const timeColumnWidth =
    TIME_COLUMN_PADDING +
    Math.max(
      timeValueWidth,
      Math.min(
        timeLabelWidth,
        Math.floor((timeAndFlexibleWidth - minFlexibleWidth) / 2) -
          TIME_COLUMN_PADDING
      )
    );
  const flexibleWidth = Math.max(
    timeAndFlexibleWidth - 2 * timeColumnWidth,
    minFlexibleWidth
  );

  if (!showPath) {
    return {
      timeColumnWidth,
      titleColumnWidth: flexibleWidth,
      pathColumnWidth: 0,
    };
  }

  const titleAndPathWidth = flexibleWidth - TITLE_PATH_GAP;
  const pathShareLimit = Math.max(
    MIN_PATH_COLUMN_WIDTH,
    Math.floor(titleAndPathWidth * MAX_PATH_COLUMN_SHARE)
  );
  const pathTitleReserveLimit = titleAndPathWidth - MIN_TITLE_COLUMN_WIDTH;
  const pathColumnWidth = Math.min(
    Math.max(maxPathWidth, MIN_PATH_COLUMN_WIDTH),
    pathShareLimit,
    pathTitleReserveLimit
  );

  return {
    timeColumnWidth,
    titleColumnWidth: titleAndPathWidth - pathColumnWidth,
    pathColumnWidth,
  };
}

interface SessionListProps {
  sessions: SelectorSession[];
  currentSessionId?: string;
  onSelect: (sessionId: string) => void;
  onCancel: () => void;
  /** Archives sessions together: one and the subagents folded below it. */
  onArchive?: (sessionIds: readonly string[]) => Promise<void>;
  /** Restores archived sessions together (the Archived tab's Ctrl+X action). */
  onRestore?: (sessionIds: readonly string[]) => Promise<void>;
  onRename?: (sessionId: string, newTitle: string) => Promise<void>;
  onModeChange?: (mode: SessionListMode) => void;
  /** Opens the fork-tree view (`/tree`) seeded from the given session. */
  onShowTree?: (sessionId: string) => void;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
  /**
   * Reports the current tab's row count up to the host so the pane can
   * content-size to it. Reported (not raw `sessions.length`) so the pane fits
   * the visible tab without blank filler on tall terminals.
   */
  onRowCountChange?: (count: number) => void;
  /** One line above the search box, for a list that may be incomplete. */
  notice?: string;
  /** "agent · <mission>" by session id, for Missions 2.0 agents. */
  agentLabels?: ReadonlyMap<string, string>;
  /** The machines sessions elsewhere run on, which name them. */
  machines?: readonly MachineEntry[];
  /** Sessions on other machines are still being looked for. */
  searchingElsewhere?: boolean;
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
  machines = NO_MACHINES,
  searchingElsewhere = false,
}: SessionListProps) {
  const { t } = useTranslation('common');
  const { width: terminalWidth } = useTerminalDimensions();
  // Tab chosen explicitly with the Tab key. While unset, the tab is derived
  // from the data: Current Folder, unless that view would be empty — then
  // Archived when archived sessions exist (restore is one Ctrl+X away), else
  // All, which holds sessions in other folders and on other machines. The
  // comparison is scoped to what Current Folder actually shows (this
  // project's live sessions): the picker lists every project, so live
  // sessions elsewhere must not mask an all-archived current project. Only
  // sessions a tab lists in their own right count, as only they fill it: a
  // subagent shows under its caller's row. Deriving rather than initializing
  // state covers the async open too: sessions stream in after mount and the
  // tab follows them.
  const [chosenTab, setChosenTab] = useState<SessionTab | null>(null);
  // Each tab's placement is built at most once per session list, and only
  // for the tab shown and the ones the default consults.
  const placementOf = useMemo(() => {
    const byTab = new Map<SessionTab, SubagentPlacement<SelectorSession>>();
    return (id: SessionTab): SubagentPlacement<SelectorSession> => {
      let placement = byTab.get(id);
      if (!placement) {
        placement = placeSubagents(sessions, tabById(id).filter);
        byTab.set(id, placement);
      }
      return placement;
    };
  }, [sessions]);
  const listsAny = (id: SessionTab) => placementOf(id).listed.length > 0;
  const selectedTab: SessionTab =
    chosenTab ??
    (listsAny('currentFolder')
      ? 'currentFolder'
      : listsAny('archived')
        ? 'archived'
        : 'all');

  const [searchQuery, setSearchQuery] = useState('');
  const [mode, setMode] = useState<SessionListMode>('browse');
  const [archiveSessionId, setArchiveSessionId] = useState<string | null>(null);
  // The row Ctrl+X was pressed on, which the confirm may not name: a Task
  // pinned apart from its run confirms for its unlisted caller.
  const [archiveOriginId, setArchiveOriginId] = useState<string | null>(null);
  const [archiveSessionTitle, setArchiveSessionTitle] = useState('');
  const [archiveIntent, setArchiveIntent] = useState<ArchiveIntent>('archive');
  const [isArchiving, setIsArchiving] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renamePlaceholder, setRenamePlaceholder] = useState('');
  const [renameSessionId, setRenameSessionId] = useState<string | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  // Sessions whose subagents the user unfolded, kept across tabs and
  // searches. Until the user folds or unfolds any, the current session's
  // callers are unfolded, so its row shows once it loads.
  const [chosenExpandedIds, setChosenExpandedIds] =
    useState<ReadonlySet<string> | null>(null);
  const currentCallers = useMemo(
    () => callerChain(currentSessionId, sessions),
    [currentSessionId, sessions]
  );
  const expandedIds = useMemo(
    () => chosenExpandedIds ?? new Set(currentCallers),
    [chosenExpandedIds, currentCallers]
  );
  const editExpandedIds = (edit: (ids: Set<string>) => void) =>
    setChosenExpandedIds((previous) => {
      const next = new Set(previous ?? currentCallers);
      edit(next);
      return next;
    });
  const hasHandledInitialCatchupRefreshRef = useRef(false);
  const previousSessionsOrderKeyRef = useRef<string | null>(null);
  // Where the catch-up refresh left an untouched selection. It anchors the
  // selection rather than picking a row, so a search still starts on its
  // newest match and the list returns to this row once the search clears.
  const [refreshPinId, setRefreshPinId] = useState<string | null>(null);

  const activeTab = tabById(selectedTab);

  // Sessions in the current tab, BEFORE the search filter.
  const placement = placementOf(selectedTab);
  const { listed: tabSessions, subagentsByCaller } = placement;

  // A session whose subagent matches the search stays listed, unfolded down
  // to the match, so the search still reaches every session. Such a caller
  // is only the match's context, so the selection skips it. Every other
  // subagent stays hidden, so the rows between a match and its listed
  // session are all its callers.
  const query = searchQuery.trim().toLowerCase();
  const matchesQuery = useCallback(
    (session: SelectorSession): boolean =>
      !query || session.title.toLowerCase().includes(query),
    [query]
  );
  const isSelectableRow = useCallback(
    ({ session }: SubagentRow<SelectorSession>): boolean =>
      matchesQuery(session),
    [matchesQuery]
  );
  const callersOfMatches = useMemo(
    () =>
      query
        ? findCallersOfMatches(tabSessions, subagentsByCaller, matchesQuery)
        : NO_SESSION_IDS,
    [tabSessions, subagentsByCaller, query, matchesQuery]
  );
  const shownBySearch = useCallback(
    (session: SelectorSession): boolean =>
      matchesQuery(session) || callersOfMatches.has(session.id),
    [matchesQuery, callersOfMatches]
  );

  // Apply the search filter on top of the tab filter for what actually renders.
  const filteredSessions = useMemo(
    () => tabSessions.filter(shownBySearch),
    [tabSessions, shownBySearch]
  );

  // Group fork families adjacently, resolving ancestry through every loaded
  // session so a filter never cuts a fork off from a visible ancestor, then
  // unfold expanded sessions' subagents beneath them. Selection, windowing,
  // and row counts operate on the resulting rows unchanged.
  const { sessions: familySessions, forkIndentById } = useMemo(
    () => groupSessionsByForkFamily(filteredSessions, sessions),
    [filteredSessions, sessions]
  );
  const displayRows = useMemo(
    () =>
      flattenSubagentRows(familySessions, placement, (sessionId, subagents) =>
        expandedIds.has(sessionId) || callersOfMatches.has(sessionId)
          ? subagents.filter(shownBySearch)
          : []
      ),
    [familySessions, placement, expandedIds, callersOfMatches, shownBySearch]
  );
  const displaySessions = useMemo(
    () => displayRows.map(({ session }) => session),
    [displayRows]
  );
  // Where an untouched selection rests: during a search on the newest match;
  // otherwise on the current session when it is a subagent shown here, which
  // the picker opens unfolded down to; else on the session the catch-up
  // refresh pinned while it is still listed, else the newest listed session.
  // The grouping moves a fork under its older parent, and a search shows a
  // matching Task under its caller, so the newest is not always row 0.
  const anchorSessionId = useMemo(() => {
    if (query) {
      return (
        displaySessions.filter(matchesQuery).sort(byRecency)[0]?.id ?? null
      );
    }
    const nestedCurrent =
      currentCallers.length > 0
        ? displaySessions.find(({ id }) => id === currentSessionId)
        : undefined;
    return (
      (
        nestedCurrent ??
        filteredSessions.find(({ id }) => id === refreshPinId) ??
        filteredSessions[0]
      )?.id ?? null
    );
  }, [
    query,
    displaySessions,
    matchesQuery,
    currentCallers,
    currentSessionId,
    filteredSessions,
    refreshPinId,
  ]);

  // Report the current tab's rows up so the host content-sizes the pane to
  // them: the rows it shows without a search, with the subagents the user
  // unfolds, so an unfold grows the pane rather than scrolling a short one.
  // A search that filters only shrinks the list, so it never resizes the
  // pane, but one that unfolds callers to their matches can show more rows
  // than the tab does; the pane grows to fit them, as for an unfold, so each
  // match shows below its callers, and settles back when the search clears.
  // Without a search the rows shown are the tab's. An empty tab still draws
  // the line saying so.
  const tabRowCount = useMemo(
    () =>
      Math.max(
        query
          ? flattenSubagentRows(
              tabSessions,
              placement,
              (sessionId, subagents) =>
                expandedIds.has(sessionId) ? subagents : []
            ).length
          : 0,
        displayRows.length,
        1
      ),
    [query, tabSessions, placement, expandedIds, displayRows]
  );
  useEffect(() => {
    onRowCountChange?.(tabRowCount);
  }, [tabRowCount, onRowCountChange]);

  // Ages advance on the tick; rows render these same strings so the width
  // measured from them always fits (`7d ago` becoming `Nov 10` is wider).
  const now = useCountdownTick(DROIDS_VIEW_AGE_TICK_MS);
  const relativeTimes = useMemo(
    () =>
      new Map(
        displaySessions.map((session) => [
          session.id,
          {
            modified: formatRelativeTime(session.modifiedTime, now),
            created: formatRelativeTime(session.createdTime, now),
          },
        ])
      ),
    // `t` re-formats on a language switch: formatRelativeTime translates
    // through the global i18n instance.
    [displaySessions, t, now]
  );
  // Display widths, for CJK.
  const timeValueWidth = useMemo(() => {
    let maxWidth = 0;
    for (const { modified, created } of relativeTimes.values()) {
      maxWidth = Math.max(
        maxWidth,
        getDisplayWidth(modified),
        getDisplayWidth(created)
      );
    }
    return maxWidth;
  }, [relativeTimes]);
  const timeLabelWidth = Math.max(
    getDisplayWidth(t('sessions.columns.modified')),
    getDisplayWidth(t('sessions.columns.created'))
  );

  // Whether to show the path column (every tab but Current Folder).
  const showPath = activeTab.showPath;

  const machineNameOf = useCallback(
    (machineId: string): string =>
      getDroidMachineName(
        machineId,
        machines.find(({ id }) => id === machineId)
      ),
    [machines]
  );
  // A session elsewhere is at its folder on its machine.
  const locationOf = useCallback(
    (session: SelectorSession): string => {
      if (!session.elsewhere) return session.cwd ?? '';
      const machine = machineNameOf(session.elsewhere.machineId);
      return session.cwd ? `${machine}:${session.cwd}` : machine;
    },
    [machineNameOf]
  );

  const pathOf = useCallback(
    (session: SelectorSession): string => sanitizeCellText(locationOf(session)),
    [locationOf]
  );
  // The daemon version of a session's machine elsewhere, shown muted after
  // the machine's name while the path column has room for it.
  const versionOf = useCallback(
    (session: SelectorSession): string | undefined => {
      const machineId = session.elsewhere?.machineId;
      return machineId === undefined
        ? undefined
        : getMachineDaemonVersionLabel(
            machines.find(({ id }) => id === machineId)?.daemonVersion
          );
    },
    [machines]
  );
  // Size the path column from the current tab, but reserve most wide-terminal
  // growth for titles so long paths don't starve the title column.
  const { maxPathWidth, maxVersionedPathWidth } = useMemo(() => {
    let plain = getDisplayWidth(t('sessions.columns.path'));
    let versioned = plain;
    for (const { session } of displayRows) {
      const version = versionOf(session);
      const pathWidth = getDisplayWidth(pathOf(session));
      plain = Math.max(plain, pathWidth);
      versioned = Math.max(
        versioned,
        pathWidth + (version ? 1 + getDisplayWidth(version) : 0)
      );
    }
    return { maxPathWidth: plain, maxVersionedPathWidth: versioned };
  }, [displayRows, pathOf, versionOf, t]);
  // A caller's subagent summary in full: the fold arrow and the count, or how
  // many show when only some do.
  const fullSubagentSummaryOf = useCallback(
    ({
      subagentCount: count,
      shownSubagentCount: shown,
    }: SubagentRow<SelectorSession>): string =>
      `${shown > 0 ? '▾' : '▸'} ${
        shown > 0 && shown < count
          ? t('sessions.subagentShownCount', { shown, total: count })
          : t('droidsView.subagentCount', { count })
      }`,
    [t]
  );
  // The widest title cell at its fullest: an uncapped fork indent, the whole
  // agent label, which a title column under twice its width would cut, and
  // the full subagent summary, so a version never costs a title the room it
  // would have had without one.
  const maxTitleWidth = useMemo(() => {
    let widest = 0;
    let listedPrefixWidth = 0;
    for (const row of displayRows) {
      const { session } = row;
      let prefixWidth: number;
      if (row.indent > 0) {
        prefixWidth = listedPrefixWidth + getDisplayWidth(treeRowPrefix(row));
      } else {
        const forkIndent = forkIndentById.get(session.id) ?? 0;
        prefixWidth = forkIndent > 0 ? 2 * Math.max(forkIndent - 1, 0) + 2 : 0;
        listedPrefixWidth = prefixWidth;
      }
      const agentLabel = agentLabels?.get(session.id);
      const agentLabelCells = agentLabel
        ? getDisplayWidth(sanitizeCellText(agentLabel))
        : 0;
      widest = Math.max(
        widest,
        2 * agentLabelCells,
        prefixWidth +
          (agentLabel ? agentLabelCells + 1 : 0) +
          getDisplayWidth(
            session.title
              ? sanitizeCellText(session.title)
              : t('sessions.untitled')
          ) +
          (row.subagentCount > 0
            ? COLUMN_GAP + getDisplayWidth(fullSubagentSummaryOf(row))
            : 0)
      );
    }
    return widest;
  }, [agentLabels, displayRows, forkIndentById, fullSubagentSummaryOf, t]);
  const columnWidthParams = {
    terminalWidth,
    timeValueWidth,
    timeLabelWidth,
    showPath,
  };
  const plainColumnWidths = getSessionListColumnWidths({
    ...columnWidthParams,
    maxPathWidth,
  });
  const versionedColumnWidths = getSessionListColumnWidths({
    ...columnWidthParams,
    maxPathWidth: maxVersionedPathWidth,
  });
  // Versions widen the path column only when they all fit in it and no title
  // loses a cell it would have had without them; otherwise they give way.
  const { timeColumnWidth, titleColumnWidth, pathColumnWidth } =
    versionedColumnWidths.pathColumnWidth >= maxVersionedPathWidth &&
    (versionedColumnWidths.titleColumnWidth >= maxTitleWidth ||
      versionedColumnWidths.titleColumnWidth >=
        plainColumnWidths.titleColumnWidth)
      ? versionedColumnWidths
      : plainColumnWidths;
  // Capped so a long mission title leaves room for the agent's own.
  const agentLabelWidth = Math.floor(titleColumnWidth / 2);
  const agentTag = t('sessions.agentTag');
  const showsAgentMission =
    agentLabelWidth -
      getDisplayWidth(t('sessions.agentLabel', { mission: '' })) >=
    MIN_AGENT_MISSION_WIDTH;

  // One title prefix per row. A fork carries ↳ and indents only below a
  // nested branch point; a step is two cells and the marker two more, so the
  // pairing is capped at a quarter of the title column: this column is
  // fixed-width and truncates rather than growing, so a deeper indent would
  // spend the title the column exists to show. A subagent hangs from its
  // caller's title on the session tree's branches instead, which stay muted
  // when the row is selected, as they do in the tree.
  const { forkPrefixById, branchPrefixById } = useMemo(() => {
    const forkPrefixes = new Map<string, string>();
    const branchPrefixes = new Map<string, string>();
    // Subagent rows follow their listed session, so its prefix is the latest.
    let listedPrefixWidth = 0;
    for (const row of displayRows) {
      if (row.indent > 0) {
        branchPrefixes.set(
          row.session.id,
          `${' '.repeat(listedPrefixWidth)}${treeRowPrefix(row)}`
        );
        continue;
      }
      const forkIndent = forkIndentById.get(row.session.id) ?? 0;
      const forkIndentSteps = Math.min(
        Math.max(forkIndent - 1, 0),
        Math.floor(titleColumnWidth / 4)
      );
      const prefix = forkIndent > 0 ? `${'  '.repeat(forkIndentSteps)}↳ ` : '';
      forkPrefixes.set(row.session.id, prefix);
      listedPrefixWidth = getDisplayWidth(prefix);
    }
    return { forkPrefixById: forkPrefixes, branchPrefixById: branchPrefixes };
  }, [displayRows, forkIndentById, titleColumnWidth]);
  // What a caller's row says about its subagents: the fold arrow and their
  // count, and how many of them show when only some do, down to the numbers
  // alone where the title would lose its room.
  const subagentSummaryOf = (row: SubagentRow<SelectorSession>): string => {
    const { subagentCount: count, shownSubagentCount: shown } = row;
    const arrow = shown > 0 ? '▾' : '▸';
    const partial = shown > 0 && shown < count;
    const full = fullSubagentSummaryOf(row);
    return titleColumnWidth - getDisplayWidth(full) - COLUMN_GAP >=
      MIN_TITLE_COLUMN_WIDTH
      ? full
      : `${arrow} ${partial ? `${shown}/${count}` : count}`;
  };

  const sessionsOrderKey = useMemo(
    () => sessions.map((session) => session.id).join('\u0000'),
    [sessions]
  );

  // Canonical menu-list selection (CLI-2129): keyed by session id, so the
  // cursor follows the row across reorders, search edits, and async data
  // refreshes. Switching tabs (epoch) re-anchors to the tab's newest session;
  // a selected row that leaves the filtered set falls back to the first row.
  const { selectedIndex, selectedKey, handleArrow, selectKey } =
    useMenuListSelection<SubagentRow<SelectorSession>>({
      rows: displayRows,
      isSelectable: isSelectableRow,
      rowKey: ({ session }) => session.id,
      epoch: selectedTab,
      anchorKey: anchorSessionId,
    });

  // Initial catch-up refresh: the async session fetch reorders the list once
  // shortly after mount. Until then an untouched selection follows the newest
  // session; once that refresh lands, the newest listed session is pinned so
  // later refreshes no longer move the selection. The pin comes from the
  // unsearched tab, since it is where the list returns once a search clears.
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

    if (selectedKey === null) {
      setRefreshPinId(tabSessions[0]?.id ?? null);
    }
  }, [tabSessions, sessionsOrderKey, selectedKey]);

  // An open confirm holds the cursor on the row it opened from while that
  // row is listed, whatever a refresh does to the selection, which stays as
  // it was for a cancel to return to.
  const originIndex = displayRows.findIndex(
    ({ session }) => session.id === archiveOriginId
  );
  const cursorIndex = originIndex === -1 ? selectedIndex : originIndex;
  const selectedRow = displayRows[cursorIndex];
  const selectedSession = selectedRow?.session;
  // Row actions act on this machine's index, so a session elsewhere has none.
  const actionSession = selectedSession?.elsewhere
    ? undefined
    : selectedSession;

  // Ctrl+R handler - enter rename mode
  const handleCtrlR = useCallback(() => {
    if (mode !== 'browse') return;
    if (actionSession) {
      const session = actionSession;
      setRenamePlaceholder(
        session.title ? sanitizeCellText(session.title) : t('sessions.untitled')
      );
      setRenameValue('');
      setRenameSessionId(session.id);
      setMode('rename');
      onModeChange?.('rename');
    }
  }, [mode, actionSession, onModeChange]);

  // Ctrl+X handler - enter archive confirmation mode. On the Archived tab the
  // same chord means restore, so the confirm modal gets an intent. A subagent
  // archives and restores with its highest caller in the same archive state
  // (see `archiveRoot`): normally the run, which this tab may not list (a
  // pinned Task lists in Favorites on its own), or the Task itself when it
  // was archived apart. The confirm names that session, which must be this
  // machine's to act on.
  const handleCtrlX = useCallback(() => {
    if (mode !== 'browse' || !selectedSession) return;
    const intent: ArchiveIntent =
      selectedTab === 'archived' ? 'restore' : 'archive';
    if (!(intent === 'restore' ? onRestore : onArchive)) return;
    const rootId = archiveRoot(selectedSession.id, sessions);
    const root = sessions.find(({ id }) => id === rootId);
    if (!root || root.elsewhere) return;
    setArchiveOriginId(selectedSession.id);
    setArchiveSessionId(root.id);
    setArchiveSessionTitle(
      root.title ? sanitizeCellText(root.title) : t('sessions.untitled')
    );
    setArchiveIntent(intent);
    setMode('archive-confirm');
    onModeChange?.('archive-confirm');
  }, [
    mode,
    selectedSession,
    selectedTab,
    onArchive,
    onRestore,
    sessions,
    onModeChange,
    t,
  ]);

  // Exit archive confirmation mode
  const exitArchiveMode = useCallback(() => {
    setMode('browse');
    setArchiveOriginId(null);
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

  // A session archives and restores with the subagents folded below it, so
  // none is left behind on the other tab, listed in its own right. The branch
  // is empty once a refresh leaves the session gone, elsewhere, or already in
  // the state the confirm would put it in, so Enter then writes nothing.
  const archiveBranch = useMemo((): ReadonlySet<string> => {
    const root = sessions.find(({ id }) => id === archiveSessionId);
    return root &&
      !root.elsewhere &&
      isArchived(root) === (archiveIntent === 'restore')
      ? new Set(
          branchSessionIds(
            root.id,
            placeSubagents(sessions, ANY_TAB).subagentsByCaller
          )
        )
      : NO_SESSION_IDS;
  }, [archiveSessionId, archiveIntent, sessions]);
  const isPendingRow = useCallback(
    ({ session }: SubagentRow<SelectorSession>): boolean =>
      archiveBranch.has(session.id),
    [archiveBranch]
  );

  // Submit archive/restore. The parent applies the change optimistically, so
  // by the time this resolves the branch is usually gone from displayRows;
  // move the selection to the next row below it that stays, else the one
  // above (rather than snapping back to the top), to keep repeat
  // archiving/restoring fast. A run's Tasks pinned apart in Favorites leave
  // other favorites between them, so the scan starts at the selection.
  const handleArchiveConfirm = useCallback(async () => {
    const action = archiveIntent === 'restore' ? onRestore : onArchive;
    if (archiveBranch.size === 0 || isArchiving || !action) {
      exitArchiveMode();
      return;
    }

    const stays = (row: SubagentRow<SelectorSession>) =>
      isSelectableRow(row) && !isPendingRow(row);
    const after = findNextSelectableIndex(displayRows, stays, cursorIndex, 1);
    const before = findNextSelectableIndex(displayRows, stays, cursorIndex, -1);
    const nextIndex =
      after !== cursorIndex
        ? after
        : before !== cursorIndex
          ? before
          : undefined;
    const nextSelection =
      nextIndex === undefined
        ? null
        : (displayRows[nextIndex]?.session.id ?? null);

    setIsArchiving(true);
    try {
      await action([...archiveBranch]);
      selectKey(nextSelection);
    } finally {
      exitArchiveMode();
    }
  }, [
    archiveBranch,
    archiveIntent,
    isArchiving,
    onArchive,
    onRestore,
    displayRows,
    cursorIndex,
    isPendingRow,
    isSelectableRow,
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
        if (onShowTree && actionSession) {
          onShowTree(actionSession.id);
          return true;
        }
        return false;
      }

      if (matchKeyboardChord(event, 'enter')) {
        if (selectedSession) {
          onSelect(selectedSession.id);
          return true;
        }
        return false;
      }

      if (matchKeyboardChord(event, 'up-arrow')) {
        handleArrow(-1);
        return true;
      }

      if (matchKeyboardChord(event, 'down-arrow')) {
        handleArrow(1);
        return true;
      }

      if (matchKeyboardChord(event, 'tab')) {
        // The new tab anchors on its own newest session, as the epoch does.
        setRefreshPinId(null);
        setChosenTab(getNextTab(selectedTab));
        return true;
      }

      // → unfolds a session's subagents and ← folds them, or from a subagent
      // steps up to its caller, as in the Droids view. While anything is
      // typed in the search, a lone space included, both keys stay with its
      // input's cursor, as does any → or ← that has nothing to fold here.
      if (searchQuery || !selectedRow) return false;

      if (matchKeyboardChord(event, 'right-arrow')) {
        if (
          selectedRow.subagentCount === 0 ||
          selectedRow.shownSubagentCount > 0
        ) {
          return false;
        }
        const { id } = selectedRow.session;
        editExpandedIds((ids) => ids.add(id));
        return true;
      }

      if (matchKeyboardChord(event, 'left-arrow')) {
        const { id, callingSessionId } = selectedRow.session;
        if (selectedRow.shownSubagentCount > 0) {
          editExpandedIds((ids) => ids.delete(id));
          return true;
        }
        if (selectedRow.indent > 0 && callingSessionId) {
          selectKey(callingSessionId);
          return true;
        }
        return false;
      }

      return false;
    },
    { layer: KeypressLayer.Navigation }
  );

  // Handle search input changes. A subagent the user chose stays listed, and
  // so selected, once the search clears, even where a later query hid it:
  // its callers stay unfolded. An untouched selection returns to the list's
  // anchor instead.
  const handleSearchChange = (value: string) => {
    const nextQuery = cleanPastedText(value);
    if (query && !nextQuery.trim() && selectedKey !== null) {
      const callers = callerChain(selectedKey, sessions);
      if (callers.length > 0) {
        editExpandedIds((ids) => callers.forEach((id) => ids.add(id)));
      }
    }
    setSearchQuery(nextQuery);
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

  // A confirm keeps the selection's window when it already shows the run the
  // confirm names, as a listed row or the pin, or when that run is not listed
  // in this tab; only a pane too short to pin moves the window up to it.
  const selectionWindow = windowRows(displayRows, cursorIndex, visibleCount);
  const confirmRowIndex =
    mode === 'archive-confirm'
      ? displayRows.findIndex(({ session }) => session.id === archiveSessionId)
      : -1;
  const confirmRowShown =
    confirmRowIndex === -1 ||
    selectionWindow.pinnedRow === displayRows[confirmRowIndex] ||
    selectionWindow.visibleItems.includes(displayRows[confirmRowIndex]);
  const {
    windowStart,
    visibleItems: visibleSlice,
    pinnedRow,
  } = confirmRowShown
    ? selectionWindow
    : windowRows(displayRows, confirmRowIndex, visibleCount);
  const shownRows = pinnedRow ? [pinnedRow, ...visibleSlice] : visibleSlice;
  // A search's range counts its matches, not the callers shown as their
  // context; the window always holds one, the selected row.
  const matchesBefore = (end: number): number => {
    if (!query) return end;
    let count = 0;
    for (let index = 0; index < end; index++) {
      if (isSelectableRow(displayRows[index])) count++;
    }
    return count;
  };
  // Each shown row's path cell. A subagent in the folder of the row it hangs
  // from on screen leaves the cell blank, so the column names a folder only
  // where it changes.
  const pathCellById = new Map<string, string>();
  const pathAtIndent: string[] = [];
  for (const { session, indent } of shownRows) {
    const path = pathOf(session);
    pathCellById.set(
      session.id,
      indent > 0 && path === pathAtIndent[indent - 1] ? '' : path
    );
    pathAtIndent[indent] = path;
  }

  // One footer per tab, so it holds still under the cursor: it teaches the
  // fold keys wherever the tab lists a caller, except while a search has them.
  const foldsSubagents = !searchQuery && subagentsByCaller.size > 0;

  const trimmedQuery = searchQuery.trim();
  const emptyText =
    displaySessions.length > 0
      ? undefined
      : trimmedQuery
        ? t('sessions.noMatchSearch', { query: trimmedQuery })
        : selectedTab === 'archived'
          ? t('sessions.noArchived')
          : searchingElsewhere && sessions.length === 0
            ? t('sessions.searchingElsewhere')
            : t('sessions.empty');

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
          description:
            archiveBranch.size > 1
              ? t('sessions.restoreBranchDescription', {
                  count: archiveBranch.size - 1,
                })
              : t('sessions.restoreDescription'),
          help: t('sessions.helpRestoreConfirm'),
        }
      : {
          color: COLORS.highlightDanger,
          busyLabel: t('sessions.archiving'),
          prompt: t('sessions.archiveConfirmPrompt', {
            title: archiveSessionTitle,
          }),
          description:
            archiveBranch.size > 1
              ? t('sessions.archiveBranchDescription', {
                  count: archiveBranch.size - 1,
                })
              : t('sessions.archiveDescription'),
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
            : selectedSession?.elsewhere
              ? t('sessions.helpBrowseElsewhere', {
                  machine: machineNameOf(selectedSession.elsewhere.machineId),
                })
              : t(
                  selectedTab === 'archived'
                    ? foldsSubagents
                      ? 'sessions.helpBrowseArchivedSubagents'
                      : 'sessions.helpBrowseArchived'
                    : foldsSubagents
                      ? 'sessions.helpBrowseSubagents'
                      : 'sessions.helpBrowseShort'
                )
      }
      helpRight={
        mode === 'browse'
          ? displaySessions.length === 0
            ? t('sessions.rangeEmpty')
            : t('sessions.range', {
                start: matchesBefore(windowStart) + 1,
                end: matchesBefore(windowStart + visibleSlice.length),
                total: matchesBefore(displayRows.length),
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

      {/* Column headers: one truncating line, which SESSIONS_LIST_CHROME_ROWS
          budgets, even when a squeezed column is narrower than its label. */}
      <Box marginTop={0} marginBottom={1}>
        <Box width={ROW_MARKER_COLUMN_WIDTH}>
          <Text> </Text>
        </Box>
        <Box width={timeColumnWidth} marginRight={COLUMN_GAP}>
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {t('sessions.columns.modified')}
          </Text>
        </Box>
        <Box width={timeColumnWidth} marginRight={COLUMN_GAP}>
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {t('sessions.columns.created')}
          </Text>
        </Box>
        <Box width={SIZE_COLUMN_WIDTH} marginRight={COLUMN_GAP}>
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {t('sessions.columns.size')}
          </Text>
        </Box>
        <Box
          width={titleColumnWidth}
          marginRight={showPath ? TITLE_PATH_GAP : 0}
        >
          <Text color={COLORS.text.muted} wrap="truncate-end">
            {t('sessions.columns.title')}
          </Text>
        </Box>
        {showPath && (
          <Box width={pathColumnWidth}>
            <Text color={COLORS.text.muted} wrap="truncate-end">
              {t('sessions.columns.path')}
            </Text>
          </Box>
        )}
      </Box>

      {/* Session list area (fixed-height) */}
      <Box flexDirection="column" height={visibleCount}>
        {emptyText !== undefined && (
          <Box>
            <Text color={COLORS.text.muted}>{emptyText}</Text>
          </Box>
        )}

        {/* Session list, below the pinned row of a branch it opens inside */}
        {shownRows.map((row) => {
          const { session } = row;
          const isSelected = row === selectedRow;
          // Rows the cursor cannot reach sit a tone below the rows it can: a
          // search's context rows, and the pinned row, which ↑ does not step
          // onto. Faint is no way to mark them: on the muted tone it is
          // unreadable.
          const isReachable = row !== pinnedRow && isSelectableRow(row);
          // The row the archive/restore confirm is about: keep it loudly
          // marked while the modal is up so the pending action is obvious.
          const isPendingArchive =
            mode === 'archive-confirm' && isPendingRow(row);
          const cellStyle = {
            bold: isSelected,
            color: isPendingArchive
              ? confirmPresentation.color
              : isSelected
                ? COLORS.text.primary
                : isReachable
                  ? COLORS.text.secondary
                  : COLORS.text.muted,
          };
          const pathCell = pathCellById.get(session.id) ?? '';
          const pathMachine = session.elsewhere
            ? sanitizeCellText(machineNameOf(session.elsewhere.machineId))
            : '';
          const pathVersion = pathCell ? versionOf(session) : undefined;
          const showsPathVersion =
            pathVersion !== undefined &&
            pathCell.startsWith(pathMachine) &&
            getDisplayWidth(pathCell) + 1 + getDisplayWidth(pathVersion) <=
              pathColumnWidth;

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
                  <Text color={COLORS.primary}>{isCurrent ? '●' : ''}</Text>
                  <Text bold color={confirmPresentation.color}>
                    {isPendingArchive ? PENDING_CONFIRM_MARKER : ''}
                  </Text>
                </Box>
                <Box width={timeColumnWidth} marginRight={COLUMN_GAP}>
                  <Text {...cellStyle}>
                    {relativeTimes.get(session.id)?.modified}
                  </Text>
                </Box>
                <Box width={timeColumnWidth} marginRight={COLUMN_GAP}>
                  <Text {...cellStyle}>
                    {relativeTimes.get(session.id)?.created}
                  </Text>
                </Box>
                <Box width={SIZE_COLUMN_WIDTH} marginRight={COLUMN_GAP}>
                  <Text {...cellStyle}>{session.messageCount}</Text>
                </Box>
                <Box
                  width={titleColumnWidth}
                  marginRight={showPath ? TITLE_PATH_GAP : 0}
                >
                  <Box flexGrow={1} flexShrink={1}>
                    {branchPrefixById.has(session.id) && (
                      <Box flexShrink={0}>
                        <Text color={COLORS.text.muted}>
                          {branchPrefixById.get(session.id)}
                        </Text>
                      </Box>
                    )}
                    <Text {...cellStyle} wrap="truncate-end">
                      {forkPrefixById.get(session.id)}
                      {agentLabel ? (
                        <Text color={COLORS.text.muted}>{agentLabel} </Text>
                      ) : null}
                      {session.title
                        ? sanitizeCellText(session.title)
                        : t('sessions.untitled')}
                    </Text>
                  </Box>
                  {row.subagentCount > 0 && (
                    <Box flexShrink={0} marginLeft={COLUMN_GAP}>
                      <Text color={COLORS.text.muted}>
                        {subagentSummaryOf(row)}
                      </Text>
                    </Box>
                  )}
                </Box>
                {showPath && (
                  <Box width={pathColumnWidth}>
                    <Text {...cellStyle} wrap="truncate-middle">
                      {showsPathVersion ? (
                        <>
                          {pathMachine}
                          <Text color={COLORS.text.muted}>
                            {` ${pathVersion}`}
                          </Text>
                          {pathCell.slice(pathMachine.length)}
                        </>
                      ) : (
                        pathCell
                      )}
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
            visibleCount - shownRows.length - (emptyText === undefined ? 0 : 1)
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
