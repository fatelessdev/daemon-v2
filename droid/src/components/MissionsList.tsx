import { Box, Text } from 'ink';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { MissionState } from '@factory/droid-sdk-core/protocol/droid';
import { getSessionPathBasename } from '@factory/utils/sessionDisplayPaths';

import { COLORS } from '@/components/chat/themedColors';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import { computeTitlePathColumnWidths } from '@/components/common/listColumnWidths';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { TextInput } from '@/components/common/TextInput';
import {
  DROIDS_LIST_GUTTER_WIDTH,
  DROIDS_LIST_POINTER,
} from '@/components/droids-view/constants';
import {
  getDroidsGroupLabel,
  safeDroidText,
} from '@/components/droids-view/utils';
import { MissionsListStartRow, MissionsListTab } from '@/components/enums';
import { shortenHomePath } from '@/components/plugin/pluginDisplay';
import { Spinner } from '@/components/Spinner';
import { KeypressLayer } from '@/contexts/enums';
import { areMissionsHidden } from '@/feature-flags/service';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { getI18n } from '@/i18n/index';
import { NamedKey } from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isKey } from '@/keyboard/keyEventMatcher';
import {
  MISSIONS_LIST_CHROME_ROWS,
  MISSIONS_LIST_DEFAULTS_ROWS,
  MISSIONS_LIST_RENAME_ROWS,
} from '@/panes/constants';
import { DroidGroup } from '@/services/droids-view/enums';
import { MachineState } from '@/services/machines/enums';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import {
  MissionErrorType,
  MissionV2EntryAvailability,
} from '@/services/mission/enums';
import { MissionMetadata } from '@/services/mission/types';
import type {
  MissionV2LeadSearch,
  MissionV2Opening,
  MissionV2SessionMetadata,
} from '@/services/mission/types';
import { missionComputerPresence } from '@/services/mission-v2/machines';
import { usePacedStore } from '@/utils/changeSignal';
import { displayWidth as getDisplayWidth } from '@/utils/displayWidth';
import { formatRelativeTime } from '@/utils/formatRelativeTime';
import { cleanPastedText } from '@/utils/pasteHandler';

import type { ReactElement } from 'react';

// Fallback visible-row count when the list is rendered outside a pane (no
// height budget threaded in), e.g. in isolation tests.
const VISIBLE_COUNT = 10;
const MIN_MISSIONS_LIST_ROWS = 3;
/** Fixed so the columns don't move as rows load; fits the widest header. */
const COMPUTER_COLUMN_WIDTH = 12;
/** What a lead's Status cell can say while it opens on another computer. */
const OPENING_STATUS_KEYS = [
  'droidsView.machineStateWaking',
  'droidsView.previewConnecting',
  'missions.openingLoading',
] as const;
/** The spinner and the space after it. */
const OPENING_SPINNER_WIDTH = 2;
/**
 * The Status of an idle lead whose agents are still being counted: any of
 * them may be working or waiting on the user, so the lead alone can't say.
 */
const STATUS_COUNTING = '…';
/** Below this, the path column shows only folder names. */
const FULL_PATH_MIN_WIDTH = 40;
/** The narrowest title, gap and folder name that still show a Path column. */
const MIN_FOLDER_PATH_AREA_WIDTH = 26;
/**
 * A home folder on another machine. Its user isn't known here, so any user's
 * home is shortened.
 */
const OTHER_MACHINE_HOME_PATTERN =
  /^(?:\/home\/[^/]+|\/Users\/[^/]+|\/root)(?=\/|$)/;

/** Tab cycles the views in this order; the legacy tab trails. */
const TAB_ORDER = [
  MissionsListTab.Active,
  MissionsListTab.Archived,
  MissionsListTab.Legacy,
] as const;
const TAB_LABEL_KEYS = {
  [MissionsListTab.Active]: 'missions.views.active',
  [MissionsListTab.Archived]: 'missions.views.archived',
  [MissionsListTab.Legacy]: 'missions.views.legacy',
} as const;

type MissionsListMode = 'browse' | 'rename';

/**
 * Row 0 is the new/exit-mission action, then Mission Defaults in the
 * Missions 2.0 tab; the rest are the filtered missions.
 */
type MissionListRow =
  | { kind: 'action' }
  | { kind: 'defaults' }
  | { kind: 'mission-v1'; mission: MissionMetadata }
  | { kind: 'mission-v2'; mission: MissionV2SessionMetadata };
type MissionDataRow = Exclude<
  MissionListRow,
  { kind: 'action' } | { kind: 'defaults' }
>;

/**
 * The confirmation a mission's archive state change waits on, in place of the
 * search field. One prompt covers both directions: an archived mission is
 * restored, a live one is archived, and a live one still running says that
 * archiving stops it. Its color marks the direction: restoring is the
 * affirmative one.
 */
function MissionConfirmPrompt({
  mission,
  workingAgentCount,
}: {
  mission: MissionV2SessionMetadata;
  workingAgentCount: number;
}): ReactElement {
  const { t } = useTranslation('common');
  const restoring = mission.archivedAt !== undefined;
  return (
    <Box flexDirection="column">
      <Text
        bold
        color={restoring ? COLORS.primary : COLORS.highlightDanger}
        wrap="truncate-end"
      >
        {t(
          restoring
            ? 'missions.restoreConfirmPrompt'
            : mission.orchestratorWorking
              ? 'missions.archiveStopConfirmPrompt'
              : 'missions.archiveConfirmPrompt',
          { title: safeDroidText(mission.title) || t('missions.untitled') }
        )}
      </Text>
      {workingAgentCount > 0 && (
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {t('missions.archiveAgentsKeepWorking', { count: workingAgentCount })}
        </Text>
      )}
    </Box>
  );
}

interface MissionsListProps {
  missions: MissionMetadata[];
  missionsV2: MissionV2SessionMetadata[];
  missionsV2Availability: MissionV2EntryAvailability;
  searchingElsewhere?: MissionV2LeadSearch;
  currentMissionId: string | null;
  currentMissionV2Id: string | null;
  /**
   * The remote droid's machine the Missions 1.0 missions are on. Starting,
   * exiting and renaming them need their artifacts, which stay on that
   * machine.
   */
  remoteMachine?: string;
  onSelect: (mission: MissionMetadata) => void;
  onSelectV2: (mission: MissionV2SessionMetadata) => void;
  /** The picked session on another computer while it opens. */
  openingV2?: MissionV2Opening;
  /** Esc stops opening `openingV2` instead of closing the list. */
  onCancelOpenV2: () => void;
  onNewMission: () => void;
  onNewMissionV2: () => void;
  onExitMission?: () => void;
  /**
   * What the Mission Defaults row under New Mission says. Without it (or
   * `onOpenMissionDefaults`) the row is hidden. It opens on a remote
   * droid's machine too: the defaults live on the backend.
   */
  missionDefaultsSummary?: string;
  onOpenMissionDefaults?: () => void;
  onRename?: (missionId: string, newTitle: string) => Promise<void>;
  onRenameV2?: (sessionId: string, newTitle: string) => Promise<void>;
  /** The rename prompt opened or closed; the host sizes the pane to fit it. */
  onRenamingChange?: (renaming: boolean) => void;
  /** Archives a Missions 2.0 mission once confirmed; the host moves its row to Archived. */
  onArchiveV2?: (mission: MissionV2SessionMetadata) => Promise<void>;
  /**
   * Restores an archived Missions 2.0 mission once confirmed; the host moves
   * its row to Active and resolves to whether the lead is live again.
   */
  onRestoreV2?: (mission: MissionV2SessionMetadata) => Promise<boolean>;
  onCancel: () => void;
  /** Effective pane height budget from PaneHost; sizes the visible-row count. */
  paneHeight?: number;
  /**
   * The tab shown first, such as Active after leaving New Mission. Defaults
   * to the tab of the mission on screen.
   */
  initialTab?: MissionsListTab;
  /** The search text shown first, such as the one typed before New Mission. */
  initialSearchQuery?: string;
  onSearchQueryChange?: (query: string) => void;
  /** The row selected first, as it was when its view opened. */
  startOn?: MissionsListStartRow;
  /**
   * The tab picked with Tab when the list was last open. It applies when no
   * mission is on screen.
   */
  pickedTab?: MissionsListTab;
  onTabPicked?: (tab: MissionsListTab) => void;
}

function getMissionStateDisplay(state: MissionState | null): {
  text: string;
} {
  const t = getI18n().t.bind(getI18n());
  if (!state) {
    return { text: t('common:missions.states.awaitingInput') };
  }

  switch (state) {
    case MissionState.Running:
      return { text: t('common:missions.states.running') };
    case MissionState.Paused:
      return { text: t('common:missions.states.paused') };
    case MissionState.Completed:
      return { text: t('common:missions.states.completed') };
    case MissionState.OrchestratorTurn:
      return { text: t('common:missions.states.orchestratorTurn') };
    case MissionState.Planning:
      return { text: t('common:missions.states.planning') };
    case MissionState.AwaitingInput:
      return { text: t('common:missions.states.awaitingInput') };
    case MissionState.Initializing:
      return { text: t('common:missions.states.initializing') };
    default:
      return { text: String(state) };
  }
}

function getDisplayPath(
  workingDirectory: string | null | undefined,
  onThisMachine: boolean
): string {
  if (!workingDirectory) return '';
  const safePath = safeDroidText(workingDirectory);
  return onThisMachine
    ? shortenHomePath(safePath)
    : safePath.replace(OTHER_MACHINE_HOME_PATTERN, '~');
}

function getErrorDisplay(mission: MissionMetadata): {
  indicator: string;
  color: string;
} {
  if (!mission.hasError) {
    return { indicator: '', color: '' };
  }

  switch (mission.errorType) {
    case MissionErrorType.InvalidJson:
      return { indicator: '✗', color: COLORS.error };
    case MissionErrorType.PermissionDenied:
      return { indicator: '⊘', color: COLORS.error };
    case MissionErrorType.MissingTranscript:
      return { indicator: '⚠', color: COLORS.warning };
    case MissionErrorType.ReadError:
    default:
      return { indicator: '⚠', color: COLORS.warning };
  }
}

export function MissionsList({
  missions,
  missionsV2,
  missionsV2Availability,
  searchingElsewhere,
  currentMissionId,
  currentMissionV2Id,
  remoteMachine,
  onSelect,
  onSelectV2,
  openingV2,
  onCancelOpenV2,
  onNewMission,
  onNewMissionV2,
  onExitMission,
  missionDefaultsSummary,
  onOpenMissionDefaults,
  onRename,
  onRenameV2,
  onRenamingChange,
  onArchiveV2,
  onRestoreV2,
  onCancel,
  paneHeight,
  initialTab,
  initialSearchQuery = '',
  onSearchQueryChange,
  startOn,
  pickedTab: previouslyPickedTab,
  onTabPicked,
}: MissionsListProps) {
  const isInMission = currentMissionId !== null && onExitMission !== undefined;
  const isInMissionV2 = currentMissionV2Id !== null;
  const canStartMissionV2 =
    missionsV2Availability === MissionV2EntryAvailability.Allowed;
  // Users left out by Workstream Access get no Workstreams tabs. Users whose
  // org access settings can't be verified still see and open their
  // Workstreams, with the reason in place of New Workstream.
  const canShowMissionV2 =
    canStartMissionV2 ||
    missionsV2Availability === MissionV2EntryAvailability.Unverified;
  const missionsHidden = areMissionsHidden();
  const tabs = TAB_ORDER.filter((view) =>
    view === MissionsListTab.Legacy ? !missionsHidden : canShowMissionV2
  );
  const { t } = useTranslation('common');
  const { width: terminalWidth } = useTerminalDimensions();
  const [pickedTab, setPickedTab] = useState(initialTab);
  // Missions 2.0 is the default when it is allowed, unless a tab was picked.
  const rememberedTab =
    pickedTab ??
    (currentMissionId !== null
      ? MissionsListTab.Legacy
      : isInMissionV2
        ? MissionsListTab.Active
        : (previouslyPickedTab ??
          (canShowMissionV2
            ? MissionsListTab.Active
            : MissionsListTab.Legacy)));
  // The view everything reads, so the header, rows and empty state can't
  // disagree: a remembered Missions 2.0 tab falls back to the legacy view
  // while Missions 2.0 is unavailable.
  const tab = tabs.includes(rememberedTab)
    ? rememberedTab
    : (tabs[0] ?? MissionsListTab.Active);
  const isArchivedView = tab === MissionsListTab.Archived;
  const [mode, setMode] = useState<MissionsListMode>('browse');
  const [searchQuery, setSearchQuery] = useState(initialSearchQuery);
  // Coming back from New Mission keeps its row selected until the search
  // text changes.
  const [searchEdited, setSearchEdited] = useState(false);
  const [renameValue, setRenameValue] = useState('');
  const [renamePlaceholder, setRenamePlaceholder] = useState('');
  const [renameMissionId, setRenameMissionId] = useState<string | null>(null);
  const [isRenaming, setIsRenaming] = useState(false);
  // The mission the archive or restore confirm is about, read from the live
  // list so a refresh shows its current state, and the confirm closes if it
  // leaves.
  const [missionConfirmId, setMissionConfirmId] = useState<string | null>(null);

  const displayMissions = useMemo(() => {
    const query = searchQuery.trim().toLowerCase();
    if (!query) return missions;
    return missions.filter((m) => {
      const title = (m.title ?? '').toLowerCase();
      const dir = (m.workingDirectory ?? '').toLowerCase();
      return title.includes(query) || dir.includes(query);
    });
  }, [missions, searchQuery]);

  const inventory = getMachineInventory();
  const { machines } = usePacedStore(inventory.subscribe, inventory.getState);
  // Read apart from the state, which keeps its object when a failed load
  // leaves the machines as they were.
  const inventoryLoaded = usePacedStore(
    inventory.subscribe,
    inventory.isLoaded
  );
  const machineNames = useMemo(
    () => new Map(machines.map(({ id, name }) => [id, name])),
    [machines]
  );
  // A lead on this machine has no machineId. Until the computer list loads,
  // a remote lead's computer is left blank rather than shown as its ID.
  const getComputerLabel = useCallback(
    ({ machineId }: MissionV2SessionMetadata) =>
      machineId
        ? safeDroidText(
            machineNames.get(machineId) ?? (inventoryLoaded ? machineId : '')
          )
        : t('newMission.local'),
    [machineNames, inventoryLoaded, t]
  );

  const openingStatus = useMemo(() => {
    if (!openingV2) return undefined;
    switch (machines.find(({ id }) => id === openingV2.machineId)?.state) {
      case MachineState.Waking:
        return t('droidsView.machineStateWaking');
      // Once its computer is reachable, the session is loading.
      case MachineState.Connected:
        return t('missions.openingLoading');
      default:
        return t('droidsView.previewConnecting');
    }
  }, [openingV2, machines, t]);

  const displayMissionsV2 = useMemo(() => {
    const inView = missionsV2.filter(
      (mission) => Boolean(mission.archivedAt) === isArchivedView
    );
    const query = searchQuery.trim().toLowerCase();
    if (!query) return inView;
    return inView.filter((mission) => {
      const title = mission.title.toLowerCase();
      const directory = (mission.workingDirectory ?? '').toLowerCase();
      // The Path column shows home as ~, so a search can name it that way.
      const displayPath = getDisplayPath(
        mission.workingDirectory,
        !mission.machineId
      ).toLowerCase();
      const computer = getComputerLabel(mission).toLowerCase();
      return (
        title.includes(query) ||
        directory.includes(query) ||
        displayPath.includes(query) ||
        computer.includes(query)
      );
    });
  }, [missionsV2, searchQuery, getComputerLabel, isArchivedView]);
  // `tab` already fell back to the legacy view while Missions 2.0 can't show.
  const isMissionV2 = tab !== MissionsListTab.Legacy;
  // Missions 2.0 lists every machine's missions, so only the Missions 1.0 tab
  // is on the remote droid's machine.
  const isRemote = remoteMachine !== undefined && !isMissionV2;
  // An archived lead's daemon refuses it, so it is restored before anything else.
  const canRename = isMissionV2
    ? !isArchivedView && onRenameV2 !== undefined
    : onRename !== undefined;
  const canArchive =
    isMissionV2 && !isArchivedView && onArchiveV2 !== undefined;
  const canRestore = isMissionV2 && isArchivedView && onRestoreV2 !== undefined;
  const listCopyKeys = isMissionV2
    ? ({
        title: 'missions.workstreamsTitle',
        searchPlaceholder: 'missions.workstreamsSearchPlaceholder',
        noMatchSearch: 'missions.workstreamsNoMatchSearch',
        emptyState: searchingElsewhere?.[isArchivedView ? 'archived' : 'live']
          ? 'missions.workstreamsSearchingElsewhere'
          : isArchivedView
            ? 'missions.emptyArchived'
            : canStartMissionV2
              ? 'missions.workstreamsEmptyState'
              : 'missions.workstreamsEmptyStateNoStart',
        renameLabel: 'missions.workstreamRenameLabel',
      } as const)
    : ({
        title: 'missions.titleGeneric',
        searchPlaceholder: 'missions.searchPlaceholder',
        noMatchSearch: 'missions.noMatchSearch',
        emptyState: 'missions.emptyState',
        renameLabel: 'missions.renameLabel',
      } as const);
  const missionConfirm = useMemo(
    () =>
      missionConfirmId === null
        ? null
        : (missionsV2.find(({ sessionId }) => sessionId === missionConfirmId) ??
          null),
    [missionConfirmId, missionsV2]
  );
  // Whether archived leads' computers still exist, read for the selected row
  // alone: the list may hold many archived missions, few of which are looked at.
  const computerPresence = usePacedStore(
    missionComputerPresence.subscribe,
    missionComputerPresence.getSnapshot
  );
  // Defaults only shape new workstreams, so they show only to users who can
  // start one; the pane budgets the row on the same condition.
  const showDefaultsRow =
    isMissionV2 &&
    canStartMissionV2 &&
    missionDefaultsSummary !== undefined &&
    onOpenMissionDefaults !== undefined;

  const missionRows = useMemo<MissionDataRow[]>(
    () =>
      isMissionV2
        ? displayMissionsV2.map((mission) => ({
            kind: 'mission-v2',
            mission,
          }))
        : displayMissions.map((mission) => ({
            kind: 'mission-v1',
            mission,
          })),
    [displayMissions, displayMissionsV2, isMissionV2]
  );
  const menuRows = useMemo<MissionListRow[]>(
    () => [
      { kind: 'action' },
      ...(showDefaultsRow ? [{ kind: 'defaults' } as const] : []),
      ...missionRows,
    ],
    [missionRows, showDefaultsRow]
  );

  const getRowKey = (row: MissionListRow) =>
    row.kind === 'action' || row.kind === 'defaults'
      ? row.kind
      : row.kind === 'mission-v2'
        ? `mission-v2:${row.mission.sessionId}`
        : `mission-v1:${row.mission.baseSessionId}`;
  const trimmedQuery = searchQuery.trim();
  const getAnchorKey = (): string | null => {
    const firstMatch = missionRows[0];
    if (searchEdited && trimmedQuery && firstMatch) {
      return getRowKey(firstMatch);
    }
    if (startOn === MissionsListStartRow.NewMission) {
      return 'action';
    }
    if (startOn === MissionsListStartRow.MissionDefaults && showDefaultsRow) {
      return 'defaults';
    }
    const currentId = isMissionV2 ? currentMissionV2Id : currentMissionId;
    if (currentId === null) {
      return null;
    }
    return isMissionV2 ? `mission-v2:${currentId}` : `mission-v1:${currentId}`;
  };

  // Canonical menu-list selection (CLI-2129): keyed by mission id, so the
  // cursor follows the row across async refreshes. Each search edit hands
  // the selection to the first match, or back to the current mission once
  // the search is cleared; the current mission owns it until the user
  // navigates.
  const { selectedIndex, selectedRow, handleArrow } =
    useMenuListSelection<MissionListRow>({
      rows: menuRows,
      rowKey: getRowKey,
      epoch: trimmedQuery,
      anchorKey: getAnchorKey(),
    });

  // Column widths
  const selectorWidth = DROIDS_LIST_GUTTER_WIDTH;
  const stateWidth = 15;
  const featuresWidth = 8;
  const featuresGap = 2;
  // Measured, as other languages' labels run wider than English ones. Each
  // view fits its own labels, so the Active view's path keeps its room.
  const statusWidth = useMemo(
    () =>
      Math.max(
        getDisplayWidth(t('missions.columns.status')),
        ...(isArchivedView
          ? [
              getDisplayWidth(t('missions.status.archived')),
              getDisplayWidth(t('missions.status.computerDeleted')),
            ]
          : [
              ...Object.values(DroidGroup).map((group) =>
                getDisplayWidth(getDroidsGroupLabel(group))
              ),
              ...OPENING_STATUS_KEYS.map(
                (key) => OPENING_SPINNER_WIDTH + getDisplayWidth(t(key))
              ),
            ])
      ) + 2,
    [isArchivedView, t]
  );
  const agentsWidth = useMemo(() => {
    const mostAgents = Math.max(
      10,
      ...missionsV2.map(({ agentCount }) => agentCount ?? 0)
    );
    return (
      Math.max(
        getDisplayWidth(t('missions.columns.agents')),
        getDisplayWidth(t('missions.agentCount', { count: mostAgents }))
      ) + 1
    );
  }, [missionsV2, t]);

  const updatedWidth = useMemo(() => {
    let maxWidth = getDisplayWidth(t('missions.columns.updated'));
    for (const row of missionRows) {
      const timestamp =
        row.kind === 'mission-v2'
          ? (row.mission.archivedAt ?? row.mission.updatedAt)
          : (row.mission.updatedAt ?? row.mission.createdAt);
      const timeStr = formatRelativeTime(timestamp);
      const width = getDisplayWidth(timeStr);
      if (width > maxWidth) maxWidth = width;
    }
    return maxWidth + 1;
  }, [missionRows, t]);

  const fixedColumnsWidth =
    selectorWidth +
    updatedWidth +
    (isMissionV2
      ? statusWidth + agentsWidth + featuresGap
      : stateWidth + featuresWidth + featuresGap);
  const titleAreaWidth = Math.max(terminalWidth - fixedColumnsWidth - 4, 20);

  const rowLocations = useMemo(
    () =>
      missionRows.map((row) => {
        const path =
          row.kind === 'mission-v2'
            ? getDisplayPath(
                row.mission.workingDirectory,
                !row.mission.machineId
              )
            : (row.mission.workingDirectory ?? '');
        return {
          path,
          folderName: getSessionPathBasename(path) ?? path,
          computer:
            row.kind === 'mission-v2' ? getComputerLabel(row.mission) : '',
        };
      }),
    [missionRows, getComputerLabel]
  );

  const titlePathGap = 2;
  // Which columns show depends only on the terminal's width, so headers don't
  // come and go as rows load. Computer gives way before Path does.
  const showComputer =
    isMissionV2 &&
    titleAreaWidth - COMPUTER_COLUMN_WIDTH - titlePathGap >=
      MIN_FOLDER_PATH_AREA_WIDTH;
  const remainingWidth = showComputer
    ? titleAreaWidth - COMPUTER_COLUMN_WIDTH - titlePathGap
    : titleAreaWidth;
  const showFullPaths = remainingWidth > FULL_PATH_MIN_WIDTH;
  // Missions 1.0 rows keep their full paths and drop the column when narrow.
  const showPath =
    showFullPaths ||
    (isMissionV2 && remainingWidth >= MIN_FOLDER_PATH_AREA_WIDTH);

  const maxPathWidth = useMemo(() => {
    let maxW = getDisplayWidth(t('missions.columns.path'));
    for (const { path, folderName } of rowLocations) {
      maxW = Math.max(maxW, getDisplayWidth(showFullPaths ? path : folderName));
    }
    return maxW;
  }, [rowLocations, showFullPaths, t]);

  const { pathWidth, titleWidth } = computeTitlePathColumnWidths({
    remainingWidth,
    maxPathWidth,
    showPath,
    titlePathGap,
  });

  const handleCtrlR = useCallback(() => {
    if (mode !== 'browse' || !canRename) return;
    // Only mission rows can be renamed — not the action rows above them.
    if (
      !selectedRow ||
      selectedRow.kind === 'action' ||
      selectedRow.kind === 'defaults'
    ) {
      return;
    }
    const { mission } = selectedRow;
    // Keep the rename's destination even if a flag refresh hides this tab.
    setPickedTab(tab);
    setRenamePlaceholder(
      safeDroidText(mission.title ?? '') || t('missions.untitled')
    );
    setRenameValue('');
    setRenameMissionId(
      selectedRow.kind === 'mission-v2'
        ? selectedRow.mission.sessionId
        : selectedRow.mission.baseSessionId
    );
    setMode('rename');
    onRenamingChange?.(true);
  }, [mode, canRename, selectedRow, tab, onRenamingChange, t]);

  const exitRenameMode = useCallback(() => {
    setMode('browse');
    setRenameValue('');
    setRenamePlaceholder('');
    setRenameMissionId(null);
    setIsRenaming(false);
    onRenamingChange?.(false);
  }, [onRenamingChange]);

  const handleRenameSubmit = useCallback(async () => {
    const rename = pickedTab === MissionsListTab.Legacy ? onRename : onRenameV2;
    if (!renameMissionId || isRenaming || !rename) {
      exitRenameMode();
      return;
    }
    // The placeholder only shows the current title; submitting nothing keeps it.
    const newTitle = renameValue.trim();
    if (!newTitle) {
      exitRenameMode();
      return;
    }
    setIsRenaming(true);
    try {
      await rename(renameMissionId, newTitle);
    } finally {
      exitRenameMode();
    }
  }, [
    renameMissionId,
    pickedTab,
    onRename,
    onRenameV2,
    isRenaming,
    renameValue,
    exitRenameMode,
  ]);

  const handleCtrlX = useCallback(() => {
    if (
      mode !== 'browse' ||
      selectedRow?.kind !== 'mission-v2' ||
      !(canArchive || canRestore)
    ) {
      return;
    }
    setMissionConfirmId(selectedRow.mission.sessionId);
  }, [mode, selectedRow, canArchive, canRestore]);

  // The selected archived row's computer is looked up once, to say whether
  // the mission can still be restored.
  const selectedArchivedMachineId =
    selectedRow?.kind === 'mission-v2' && selectedRow.mission.archivedAt
      ? selectedRow.mission.machineId
      : undefined;
  useEffect(() => {
    if (selectedArchivedMachineId) {
      missionComputerPresence.ensure(selectedArchivedMachineId);
    }
  }, [selectedArchivedMachineId]);

  useKeypressHandler(
    (event) => {
      if (mode === 'rename') {
        if (matchKeyboardChord(event, 'escape')) {
          exitRenameMode();
          return true;
        }
        return false;
      }

      if (missionConfirm) {
        if (matchKeyboardChord(event, 'escape')) {
          setMissionConfirmId(null);
          return true;
        }
        if (matchKeyboardChord(event, 'enter')) {
          // The row decides: a refresh can move it between views mid-confirm.
          void (missionConfirm.archivedAt ? onRestoreV2 : onArchiveV2)?.(
            missionConfirm
          );
          setMissionConfirmId(null);
          return true;
        }
        return false;
      }

      // Printable characters are left for the always-focused search input on the
      // Input layer, so Escape is the only close chord here.
      if (matchKeyboardChord(event, 'escape')) {
        if (openingV2) onCancelOpenV2();
        else onCancel();
        return true;
      }

      if (isKey(event, NamedKey.Tab) && tabs.length > 1) {
        const next = tabs[(tabs.indexOf(tab) + 1) % tabs.length]!;
        setPickedTab(next);
        onTabPicked?.(next);
        return true;
      }

      if (matchKeyboardChord(event, 'ctrl-r')) {
        handleCtrlR();
        return true;
      }

      if (matchKeyboardChord(event, 'ctrl-x')) {
        handleCtrlX();
        return true;
      }

      if (matchKeyboardChord(event, 'enter')) {
        if (selectedRow?.kind === 'defaults') {
          onOpenMissionDefaults?.();
          return true;
        }
        if (selectedRow?.kind === 'action') {
          if (isRemote) {
            return true;
          }
          if (isMissionV2) {
            if (canStartMissionV2) onNewMissionV2();
          } else if (isInMissionV2) {
            return true;
          } else if (isInMission) {
            onExitMission();
          } else {
            onNewMission();
          }
          return true;
        }

        if (selectedRow?.kind === 'mission-v1') {
          onSelect(selectedRow.mission);
          return true;
        }
        if (selectedRow?.kind === 'mission-v2') {
          onSelectV2(selectedRow.mission);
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

      return false;
    },
    { layer: KeypressLayer.Navigation }
  );

  const workingAgentCount = missionConfirm?.archivedAt
    ? 0
    : (missionConfirm?.workingAgentCount ?? 0);
  // Cap the visible rows to the pane's height budget so the manager scrolls
  // internally instead of overflowing the terminal (falls back to the fixed
  // count when rendered outside a pane). The archive confirm's warning about
  // working agents takes a row from the list rather than growing the pane.
  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows:
      MISSIONS_LIST_CHROME_ROWS +
      (showDefaultsRow ? MISSIONS_LIST_DEFAULTS_ROWS : 0) +
      (mode === 'rename' ? MISSIONS_LIST_RENAME_ROWS : 0) +
      (workingAgentCount > 0 ? 1 : 0),
    fallbackRows: VISIBLE_COUNT,
    minRows: MIN_MISSIONS_LIST_ROWS,
  });

  // Scrolling for mission list only; the action rows are rendered outside the
  // windowed region, so the mission array is windowed past them.
  const missionCount = missionRows.length;
  const missionSelectedIndex =
    selectedIndex - (menuRows.length - missionRows.length);
  const ANCHOR_ROW = 7;
  const missionWindow = getWindowedListSlice({
    items: missionRows,
    selectedIndex: missionSelectedIndex,
    visibleCount,
    anchorRow: ANCHOR_ROW,
  });
  const windowStart = missionWindow.windowStart;
  const visibleMissionsCount = missionWindow.visibleItems.length;
  const windowEnd = windowStart + visibleMissionsCount;

  const rangeText =
    missionCount === 0
      ? t('missions.rangeEmpty')
      : `${windowStart + 1}-${windowEnd} of ${missionCount}`;

  return (
    <MenuContainer
      title={
        isRemote
          ? t('missions.titleRemote', { machine: remoteMachine })
          : t(listCopyKeys.title)
      }
      titleBold={false}
      width={terminalWidth}
      helpText={
        mode === 'rename'
          ? t('missions.helpRename')
          : missionConfirm
            ? t(
                missionConfirm.archivedAt
                  ? 'missions.helpRestoreConfirm'
                  : 'missions.helpArchiveConfirm'
              )
            : openingStatus
              ? t('missions.helpOpening')
              : `${t(selectedRow?.kind === 'defaults' ? 'missions.helpDefaults' : canRestore ? 'missions.helpBrowseRestore' : canArchive && canRename ? 'missions.helpBrowseArchive' : isRemote && !canRename ? 'missions.helpBrowseRemote' : 'missions.helpBrowse')}${canShowMissionV2 ? `  ${t('missions.switchView')}` : ''}`
      }
      helpRight={rangeText}
      showDefaultHelp={false}
    >
      <Box marginBottom={1}>
        {tabs.map((view, index) => {
          const shown =
            view === MissionsListTab.Legacy
              ? !isMissionV2
              : isMissionV2 && view === tab;
          return (
            <Box key={view}>
              {index > 0 && <Text color={COLORS.text.muted}> | </Text>}
              <Text
                bold={shown}
                color={shown ? COLORS.primary : COLORS.text.muted}
              >
                {t(TAB_LABEL_KEYS[view])}
              </Text>
            </Box>
          );
        })}
      </Box>

      {/* Search input */}
      <Box marginBottom={1}>
        {missionConfirm ? (
          <MissionConfirmPrompt
            mission={missionConfirm}
            workingAgentCount={workingAgentCount}
          />
        ) : mode === 'browse' ? (
          <TextInput
            value={searchQuery}
            onChange={(v) => {
              const query = cleanPastedText(v);
              setSearchQuery(query);
              setSearchEdited(true);
              onSearchQueryChange?.(query);
            }}
            placeholder={t(listCopyKeys.searchPlaceholder)}
          />
        ) : (
          <Text color={COLORS.text.muted}>
            {searchQuery || t(listCopyKeys.searchPlaceholder)}
          </Text>
        )}
      </Box>

      {/* Action button. The action rows keep their height when a short pane
          squeezes the frame, so the list and spacing give way first. */}
      <Box marginBottom={showDefaultsRow ? 0 : 1} flexShrink={0}>
        <Box width={selectorWidth}>
          <Text>{selectedIndex === 0 ? DROIDS_LIST_POINTER : '  '}</Text>
        </Box>
        <Text
          color={
            selectedIndex === 0
              ? isRemote
                ? COLORS.text.muted
                : isMissionV2
                  ? canStartMissionV2
                    ? COLORS.success
                    : COLORS.text.muted
                  : isInMission
                    ? COLORS.warning
                    : isInMissionV2
                      ? COLORS.text.muted
                      : COLORS.success
              : COLORS.text.secondary
          }
          bold={selectedIndex === 0}
        >
          {isRemote
            ? t('missions.remoteActionUnavailable', { machine: remoteMachine })
            : isMissionV2
              ? canStartMissionV2
                ? t('missions.newMissionV2')
                : missionsV2Availability ===
                    MissionV2EntryAvailability.Unverified
                  ? t('missions.missionV2Unverified')
                  : t('missions.missionV2Restricted')
              : isInMissionV2
                ? t('missions.missionV2Active')
                : isInMission
                  ? t('missions.exitCurrentMission')
                  : t('missions.newMission')}
        </Text>
      </Box>
      {showDefaultsRow && (
        <Box marginBottom={1} flexShrink={0}>
          <Box width={selectorWidth}>
            <Text>
              {selectedRow?.kind === 'defaults' ? DROIDS_LIST_POINTER : '  '}
            </Text>
          </Box>
          <Text wrap="truncate-end">
            <Text
              bold={selectedRow?.kind === 'defaults'}
              color={
                selectedRow?.kind === 'defaults'
                  ? COLORS.primary
                  : COLORS.text.secondary
              }
            >
              {t('missionDefaults.title')}
            </Text>
            {missionDefaultsSummary ? (
              <Text color={COLORS.text.muted}>
                {'  '}
                {missionDefaultsSummary}
              </Text>
            ) : null}
          </Text>
        </Box>
      )}

      {/* Column headers */}
      <Box marginBottom={1}>
        <Box width={selectorWidth}>
          <Text> </Text>
        </Box>
        {isMissionV2 ? (
          <Box width={statusWidth}>
            <Text color={COLORS.text.muted}>
              {t('missions.columns.status')}
            </Text>
          </Box>
        ) : (
          <Box width={stateWidth}>
            <Text color={COLORS.text.muted}>{t('missions.columns.state')}</Text>
          </Box>
        )}
        <Box width={updatedWidth}>
          <Text color={COLORS.text.muted}>{t('missions.columns.updated')}</Text>
        </Box>
        {isMissionV2 ? (
          <Box width={agentsWidth} marginRight={featuresGap}>
            <Text color={COLORS.text.muted}>
              {t('missions.columns.agents')}
            </Text>
          </Box>
        ) : (
          <Box width={featuresWidth} marginRight={featuresGap}>
            <Text color={COLORS.text.muted}>
              {t('missions.columns.features')}
            </Text>
          </Box>
        )}
        <Box
          width={titleWidth}
          marginRight={showComputer || showPath ? titlePathGap : 0}
        >
          <Text color={COLORS.text.muted}>
            {t('missions.columns.titleDirectory')}
          </Text>
        </Box>
        {showComputer && (
          <Box
            width={COMPUTER_COLUMN_WIDTH}
            marginRight={showPath ? titlePathGap : 0}
          >
            <Text color={COLORS.text.muted} wrap="truncate-end">
              {t('missions.columns.computer')}
            </Text>
          </Box>
        )}
        {showPath && (
          <Box width={pathWidth}>
            <Text color={COLORS.text.muted}>{t('missions.columns.path')}</Text>
          </Box>
        )}
      </Box>

      {/* Mission list */}
      <Box flexDirection="column" height={visibleCount}>
        {missionWindow.visibleItems.map((row, i) => {
          const rowKey =
            row.kind === 'mission-v2'
              ? row.mission.sessionId
              : row.mission.baseSessionId;
          const isCurrent =
            row.kind === 'mission-v2'
              ? row.mission.sessionId === currentMissionV2Id
              : currentMissionId !== null &&
                row.mission.baseSessionId === currentMissionId;
          const { mission } = row;
          const legacyMission =
            row.kind === 'mission-v1' ? row.mission : undefined;
          const missionV2 = row.kind === 'mission-v2' ? row.mission : undefined;
          const isOpening =
            missionV2 !== undefined &&
            missionV2.sessionId === openingV2?.sessionId;
          const globalMissionIdx = windowStart + i;
          const location = rowLocations[globalMissionIdx];
          const pathText =
            !missionV2 ||
            (showFullPaths && getDisplayWidth(location.path) <= pathWidth)
              ? location.path
              : location.folderName;
          const isSelected = globalMissionIdx === missionSelectedIndex;
          const color: string | undefined = isSelected
            ? COLORS.text.primary
            : COLORS.text.muted;
          const stateDisplay = legacyMission
            ? getMissionStateDisplay(legacyMission.state)
            : undefined;
          const errorDisplay = legacyMission
            ? getErrorDisplay(legacyMission)
            : undefined;
          const hasError = legacyMission?.hasError === true;
          let displayText = safeDroidText(mission.title ?? '') || '-';
          if (hasError && errorDisplay) {
            displayText = `${errorDisplay.indicator} ${displayText || t('missions.errors.errorReading')}`;
          }
          const titleColor =
            hasError && !isSelected ? errorDisplay?.color : color;
          const updatedAt =
            row.kind === 'mission-v2'
              ? (row.mission.archivedAt ?? row.mission.updatedAt)
              : (mission.updatedAt ?? mission.createdAt);

          return (
            <Box key={rowKey}>
              <Box width={selectorWidth}>
                {/* The current mission opens selected, so its color is
                    what marks it under the pointer. */}
                <Text color={isCurrent ? COLORS.primary : undefined}>
                  {isSelected ? DROIDS_LIST_POINTER : isCurrent ? '●' : ' '}
                </Text>
              </Box>
              {legacyMission && stateDisplay ? (
                <Box width={stateWidth}>
                  <Text
                    bold={isSelected}
                    color={isSelected ? COLORS.text.primary : COLORS.text.muted}
                  >
                    {stateDisplay.text}
                  </Text>
                </Box>
              ) : null}
              {missionV2 ? (
                <Box width={statusWidth}>
                  {isOpening && openingStatus ? (
                    <Text color={COLORS.primary}>
                      <Spinner /> {openingStatus}
                    </Text>
                  ) : (
                    <Text bold={isSelected} color={color}>
                      {missionV2.archivedAt
                        ? t(
                            missionV2.machineId &&
                              computerPresence.get(missionV2.machineId) ===
                                false
                              ? 'missions.status.computerDeleted'
                              : 'missions.status.archived'
                          )
                        : missionV2.agentCount === undefined &&
                            missionV2.status === DroidGroup.Ready
                          ? STATUS_COUNTING
                          : getDroidsGroupLabel(missionV2.status)}
                    </Text>
                  )}
                </Box>
              ) : null}
              <Box width={updatedWidth}>
                <Text bold={isSelected} color={color}>
                  {formatRelativeTime(updatedAt)}
                </Text>
              </Box>
              {legacyMission ? (
                <Box width={featuresWidth} marginRight={featuresGap}>
                  <Text bold={isSelected} color={color}>
                    {legacyMission.totalFeatures != null
                      ? `${legacyMission.state === MissionState.Completed ? legacyMission.totalFeatures : (legacyMission.completedFeatures ?? 0)}/${legacyMission.totalFeatures}`
                      : '-'}
                  </Text>
                </Box>
              ) : null}
              {missionV2 ? (
                <Box width={agentsWidth} marginRight={featuresGap}>
                  <Text bold={isSelected} color={color}>
                    {missionV2.agentCount === undefined
                      ? ''
                      : t('missions.agentCount', {
                          count: missionV2.agentCount,
                        })}
                  </Text>
                </Box>
              ) : null}
              <Box
                width={titleWidth}
                marginRight={showComputer || showPath ? titlePathGap : 0}
              >
                <Text bold={isSelected} color={titleColor} wrap="truncate-end">
                  {displayText}
                </Text>
              </Box>
              {showComputer && (
                <Box
                  width={COMPUTER_COLUMN_WIDTH}
                  marginRight={showPath ? titlePathGap : 0}
                >
                  <Text bold={isSelected} color={color} wrap="truncate-end">
                    {location.computer}
                  </Text>
                </Box>
              )}
              {showPath && (
                <Box width={pathWidth}>
                  <Text bold={isSelected} color={color} wrap="truncate-end">
                    {pathText}
                  </Text>
                </Box>
              )}
            </Box>
          );
        })}

        {/* Empty states */}
        {missionCount === 0 && searchQuery.trim() && (
          <Box>
            <Text color={COLORS.text.muted}>
              {t(listCopyKeys.noMatchSearch, { query: searchQuery.trim() })}
            </Text>
          </Box>
        )}
        {missionCount === 0 && !searchQuery.trim() && (
          <Box>
            <Text color={COLORS.text.muted}>{t(listCopyKeys.emptyState)}</Text>
          </Box>
        )}

        {/* Pad empty slots to maintain fixed height */}
        {Array.from({
          length: Math.max(0, visibleCount - visibleMissionsCount),
        }).map((_, i) => (
          <Box key={`empty-${i}`} height={1}>
            <Text> </Text>
          </Box>
        ))}
      </Box>
      {/* Rename input */}
      {mode === 'rename' && (
        <Box flexDirection="column" marginTop={1}>
          <Text color={COLORS.text.muted}>
            {isRenaming ? t('missions.saving') : t(listCopyKeys.renameLabel)}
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
    </MenuContainer>
  );
}
