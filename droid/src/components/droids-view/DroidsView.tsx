import { Box, Text, measureElement, type DOMElement } from 'ink';
import {
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import { LOCAL_MACHINE_ID } from '@factory/droid-sdk-core/protocol/daemon';
import { WorktreeLifecycle } from '@factory/droid-sdk-core/protocol/droid';
import { isMissionV2Lead } from '@factory/droid-sdk-core/protocol/session';
import {
  AutonomyLevel,
  DroidInteractionMode,
} from '@factory/droid-sdk-core/protocol/shared';
import { getNextAutonomyLevelInCycle } from '@factory/utils/autonomy';
import { isSandboxEnvironmentLaunchable } from '@factory/utils/computers';
import { assertNever } from '@factory/utils/errors';

import { extractSlashCommandName } from '@/commands/parseCommandText';
import { getRemoteCommandOffMessage } from '@/commands/visibility';
import { ChatInput } from '@/components/chat/ChatInput';
import { COLORS } from '@/components/chat/themedColors';
import { StyledHelpText } from '@/components/common/StyledHelpText';
import { TextInput } from '@/components/common/TextInput';
import { ConfirmInterruptView } from '@/components/ConfirmInterruptView';
import {
  DROIDS_LIST_POINTER,
  DROIDS_VIEW_AGE_TICK_MS,
  DROIDS_VIEW_FILTER_ROWS,
  DROIDS_VIEW_HIDDEN_COMMANDS,
  DROIDS_VIEW_MIN_HEIGHT,
  DROIDS_VIEW_NOTICE_MAX_LINES,
  DROIDS_VIEW_REBOOT_NAMED_DROIDS,
  DROIDS_VIEW_WORKTREE_OPTIONS,
} from '@/components/droids-view/constants';
import { DroidsHeader } from '@/components/droids-view/DroidsHeader';
import { SelectionBand } from '@/components/droids-view/DroidsList';
import { DroidsListRegion } from '@/components/droids-view/DroidsListRegion';
import {
  FolderPicker,
  getTargetLineChips,
  MachinePicker,
  TargetLine,
  WorktreePicker,
} from '@/components/droids-view/DroidsTargetPicker';
import {
  ArchiveComputerEffect,
  DroidsListGrouping,
  DroidsListItemKind,
  DroidsListKeyActionKind,
  DroidsListLineKind,
  DroidsSearchStatus,
  DroidsTargetChip,
  DroidsViewDialogKind,
  DroidsViewFocus,
  DroidsWorktreeSupport,
  FolderPickerItemKind,
  FolderPickerStatus,
  MachineHeadingAction,
  MachinePickerCreateKind,
  MachinePickerRowKind,
} from '@/components/droids-view/enums';
import type {
  DroidsListItem,
  DroidsListItemOf,
  DroidsListPaging,
  DroidsViewDialog,
  FilteredDroidSections,
  FolderChoice,
  FolderPickerDialog,
  MachinePickerEntry,
  TargetLineWorktree,
} from '@/components/droids-view/types';
import {
  applyDroidsListAction,
  buildDroidsListItems,
  buildDroidsListItemsByMachine,
  buildDroidsListLines,
  buildDroidsSearchItems,
  entersDroidsComposer,
  errorMessage,
  filterDroidSections,
  formatDroidNames,
  getArchiveComputerEffect,
  getArchivedFeedback,
  getDroidComputerName,
  getDroidHints,
  getDroidMachineName,
  getDroidsListLocation,
  getDroidTargetKey,
  getDroidTitle,
  getFoldedGroup,
  getFolderPickerItems,
  getListedDroidNodes,
  getListedDroids,
  hasCrossMachineSubagent,
  getMachineHeadingAction,
  getMachinePickerCreateUrl,
  getMachinePickerEntries,
  getMachinePickerEntryKey,
  getMachineStateLabel,
  getMachineTemplateId,
  getNewDroidHiddenCommands,
  getNewDroidModel,
  getNewDroidStatusLabels,
  isMachineStartable,
  getNewDroidWorktreeLabel,
  getStopConfirmMessage,
  insertDroidsHints,
  isDroidRunning,
  isMachineOnHeading,
  resolveDroidsListKey,
  resolveDroidsListSelection,
  safeDroidText,
  showsDroidLatestMessage,
  toNewDroidModelSettings,
  windowDroidsListLines,
  withArchiveComputerEffect,
  withDroidsEscHint,
  withFilterCleared,
  withoutFolding,
  withGroupingToggled,
} from '@/components/droids-view/utils';
import { InlineModelCyclePicker } from '@/components/InlineModelCyclePicker';
import { shortenHomePath } from '@/components/plugin/pluginDisplay';
import { Spinner, SpinnerPausedContext } from '@/components/Spinner';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import type { DroidsViewController } from '@/hooks/types';
import { useCountdownTick } from '@/hooks/useCountdownTick';
import { useDroidsSearch } from '@/hooks/useDroidsSearch';
import { useMountEffect } from '@/hooks/useMountEffect';
import { useStableDroidRanks } from '@/hooks/useStableDroidRanks';
import { getI18n } from '@/i18n';
import { NamedKey } from '@/keyboard/enums';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { isKey, plainChar } from '@/keyboard/keyEventMatcher';
import type { KeyEvent } from '@/keyboard/types';
import {
  getModelDefaultReasoningEffort,
  getTuiModelConfig,
} from '@/models/config';
import {
  archiveDroid,
  archiveDroidOnDeletedComputer,
  renameDroid,
  stopDroid,
} from '@/services/droids-view/droidActions';
import {
  isActiveDroidGroup,
  isDroidBusy,
} from '@/services/droids-view/droidState';
import { DroidGroup, DroidSource } from '@/services/droids-view/enums';
import type {
  ArchivedComputer,
  DroidComparator,
  DroidNode,
  DroidSwitchPreparation,
} from '@/services/droids-view/types';
import { MachineState } from '@/services/machines/enums';
import type { MachineEntry } from '@/services/machines/types';
import { canForceReboot, isMachineFailed } from '@/services/machines/utils';
import {
  getSettingsService,
  subscribeToEffectiveSettings,
} from '@/services/SettingsService';
import { getAutonomyIndicatorColor } from '@/utils/autonomyIndicatorColor';
import { displayWidth } from '@/utils/displayWidth';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import { calculateNextReasoningEffort } from '@/utils/modelUtils';
import { openBrowser } from '@/utils/openBrowser';
import {
  renderTwoSidedTerminalRow,
  textSegment,
} from '@/utils/terminalSegments';

import type { ReactNode } from 'react';

interface DroidsViewProps {
  view: DroidsViewController;
  width: number;
  height: number;
  /** Models the composer's model picker cycles through. */
  modelIds: string[];
  /** The first Ctrl+C was pressed; the next one exits. */
  exitArmed: boolean;
  /**
   * Opens a droid once `prepare` readies it; resolves false when it didn't
   * open, after `onFailed` when that was a failure.
   */
  onOpenDroid: (
    sessionId: string,
    prepare?: DroidSwitchPreparation,
    onFailed?: (error: unknown) => void
  ) => Promise<boolean>;
  /**
   * As `onOpenDroid`, for a droid opened to answer the question its row
   * names, the AskUser call `toolCallId`.
   */
  onAnswerDroid: (toolCallId: string) => DroidsViewProps['onOpenDroid'];
  /**
   * As `onOpenDroid`, for a switch that stopping or archiving makes rather
   * than a pick, which must not land anywhere a pick would.
   */
  onShowDroid: DroidsViewProps['onOpenDroid'];
  onBack: () => void;
  onQuit: () => Promise<void>;
  onOpenHelp: () => void;
  /**
   * Resolves whether droids may start in a folder on this machine: at once
   * when it needs no trust decision, otherwise once the user answers.
   */
  requestFolderTrust: (cwd: string) => Promise<boolean>;
  /** Runs a slash command the composer does not handle itself. */
  onCommand: DroidsViewController['submit'];
  /**
   * A pane opened from the view, such as help; it takes the place of the
   * view's own controls.
   */
  pane?: ReactNode;
}

const INITIAL_CONTROLS_ROWS = 7;

const FILTER_INDENT = '  ';

const NO_COLLAPSED_GROUPS: ReadonlySet<DroidGroup> = new Set();

const NO_COLLAPSED_MACHINES: ReadonlySet<string> = new Set();

const NO_REVEALED: ReadonlyMap<string, number> = new Map();

interface FilteredItemsOptions {
  byMachine: boolean;
  machines: readonly MachineEntry[];
  expandedDroids: ReadonlySet<string>;
  unseen: ReadonlySet<string>;
  compare: DroidComparator;
}

/**
 * A filter's matches in `matched`, every one listed, folded groups and
 * machines included, so the first match, not its heading, is what Enter
 * opens.
 */
function buildFilteredItems(
  matched: FilteredDroidSections,
  headingOrder: readonly string[],
  { byMachine, machines, expandedDroids, unseen, compare }: FilteredItemsOptions
): DroidsListItem[] {
  const paging: DroidsListPaging = {
    revealed: NO_REVEALED,
    older: undefined,
    unseen,
    filtered: true,
  };
  const expanded = new Set([...expandedDroids, ...matched.expanded]);
  return byMachine
    ? buildDroidsListItemsByMachine(
        matched.sections,
        machines,
        NO_COLLAPSED_MACHINES,
        expanded,
        { paging, headingOrder, compare }
      ).items
    : buildDroidsListItems(
        matched.sections,
        { collapsedGroups: NO_COLLAPSED_GROUPS, expandedDroids: expanded },
        paging
      );
}

function formatFolder(cwd: string): string {
  return safeDroidText(shortenHomePath(cwd));
}

function getArchiveConfirmMessage(
  dialog: Extract<DroidsViewDialog, { kind: DroidsViewDialogKind.Archive }>
): string {
  const t = getI18n().t;
  const { title } = dialog;
  const { machineName, elsewhere } = dialog.placement;
  const on = { title, machine: machineName ?? '' };
  if (elsewhere) {
    return dialog.running
      ? t('common:droidsView.archiveRunningElsewhereConfirm', on)
      : t('common:droidsView.archiveElsewhereConfirm', on);
  }
  if (machineName) {
    return dialog.running
      ? t('common:droidsView.archiveRunningConfirmOn', on)
      : t('common:droidsView.archiveConfirmOn', on);
  }
  return dialog.running
    ? t('common:droidsView.archiveRunningConfirm', { title })
    : t('common:droidsView.archiveConfirm', { title });
}

/**
 * A droid on another machine names it, and one another client started says
 * the action affects everyone using it. Archiving names the template
 * computer it deletes.
 */
function getConfirmMessage(
  dialog: Extract<
    DroidsViewDialog,
    { kind: DroidsViewDialogKind.Stop | DroidsViewDialogKind.Archive }
  >
): string {
  const t = getI18n().t;
  const { title } = dialog;
  const { machineName, elsewhere } = dialog.placement;
  const on = { title, machine: machineName ?? '' };
  if (dialog.kind === DroidsViewDialogKind.Archive) {
    return withArchiveComputerEffect(
      getArchiveConfirmMessage(dialog),
      title,
      dialog.computer
    );
  }
  if (elsewhere) return t('common:droidsView.stopElsewhereConfirm', on);
  return getStopConfirmMessage(title, dialog.isSubagent, machineName);
}

/**
 * The droids a force reboot stops: all counted, the working ones named. One
 * that waits on background work is among them, as the reboot ends that work
 * too.
 */
function getForceRebootDroidsText(nodes: readonly DroidNode[]): string {
  const t = getI18n().t;
  if (nodes.length === 0) return '';
  const working = nodes.filter(
    ({ droid, group }) => isDroidBusy(droid) || isActiveDroidGroup(group)
  );
  const names = formatDroidNames(
    working.map((node) => node.droid),
    { maxNames: DROIDS_VIEW_REBOOT_NAMED_DROIDS }
  );
  if (nodes.length === 1) {
    return working.length === 1
      ? t('common:droidsView.rebootOneWorking', { names })
      : t('common:droidsView.rebootOneDroid');
  }
  if (working.length > 0) {
    return t('common:droidsView.rebootDroidsWorking', {
      total: nodes.length,
      count: working.length,
      names,
    });
  }
  return t('common:droidsView.rebootDroids', { count: nodes.length });
}

/**
 * Force reboot's confirmation: every droid on the machine stops for everyone
 * using it, wherever it was started.
 */
function getForceRebootMessage(
  machineName: string,
  nodes: readonly DroidNode[]
): string {
  const t = getI18n().t;
  return [
    t('common:droidsView.rebootConfirm', { machine: machineName }),
    getForceRebootDroidsText(nodes),
    t('common:droidsView.rebootWarning'),
  ]
    .filter(Boolean)
    .join(' ');
}

/** A filter ignores folds. */
function getMachineHeadingHints(
  machine: MachineEntry | undefined,
  filtering: boolean
): string {
  const t = getI18n().t;
  const extras =
    machine && canForceReboot(machine)
      ? [t('common:droidsView.hintForceReboot')]
      : [];
  const action = getMachineHeadingAction(machine);
  switch (action) {
    case MachineHeadingAction.Wake:
      return insertDroidsHints(
        t('common:droidsView.hintsMachineHeadingWake'),
        extras
      );
    case MachineHeadingAction.Retry:
      return insertDroidsHints(
        t('common:droidsView.hintsMachineHeadingRetry'),
        extras
      );
    case MachineHeadingAction.Fold:
      return insertDroidsHints(
        filtering
          ? t('common:droidsView.hintsLoadingOlder')
          : t('common:droidsView.hintsHeading'),
        extras
      );
    default:
      return assertNever(action);
  }
}

/**
 * Whether R on a droid, or in its Stop dialog, force reboots its machine: a
 * template computer's droids share their template's heading, so its own droid
 * stands in for the machine heading.
 */
function canForceRebootFromDroid(machine: MachineEntry | undefined): boolean {
  return (
    machine !== undefined &&
    getMachineTemplateId(machine.id, machine) !== undefined &&
    canForceReboot(machine)
  );
}

/** Force reboot's key, Shift+R. A pasted R is text. */
function isForceRebootKey(event: KeyEvent): boolean {
  return plainChar(event) === 'R';
}

function withForceRebootHint(
  hints: string,
  machine: MachineEntry | undefined
): string {
  return canForceRebootFromDroid(machine)
    ? insertDroidsHints(hints, [
        getI18n().t('common:droidsView.hintForceReboot'),
      ])
    : hints;
}

/** A heading's hints, with marking all read while it counts new droids. */
function withMarkAllReadHint(hints: string, unseen: number): string {
  return unseen > 0
    ? insertDroidsHints(hints, [
        getI18n().t('common:droidsView.hintMarkAllRead'),
      ])
    : hints;
}

/** The open dialog's keys, which take the footer row while it is open. */
function getDialogHints(
  dialog: DroidsViewDialog | undefined,
  machines: ReadonlyMap<string, MachineEntry>,
  pickerEntry: MachinePickerEntry | undefined
): string | undefined {
  const t = getI18n().t;
  if (!dialog) return undefined;
  switch (dialog.kind) {
    case DroidsViewDialogKind.Stop:
      return withForceRebootHint(
        t('common:droidsView.stopHint'),
        machines.get(dialog.machineId)
      );
    case DroidsViewDialogKind.Archive:
      return t('common:droidsView.archiveHint');
    case DroidsViewDialogKind.ForceReboot:
      // Keys are ignored while preparing, so the dialog shows the progress and
      // the footer row stays empty: '', unlike undefined, keeps the list's
      // hints from taking it.
      return dialog.preparing ? '' : t('common:droidsView.rebootHint');
    case DroidsViewDialogKind.Rename:
      return t('common:droidsView.renameHint');
    case DroidsViewDialogKind.Machine:
      return pickerEntry?.kind === MachinePickerRowKind.Create
        ? t('common:droidsView.machinePickerCreateHint')
        : t('common:droidsView.machinePickerHint');
    case DroidsViewDialogKind.Folder:
      return dialog.typedPath
        ? t('common:droidsView.folderTypeHint')
        : t('common:droidsView.pickerHint');
    case DroidsViewDialogKind.Worktree:
      return t('common:droidsView.pickerHint');
    case DroidsViewDialogKind.Model:
      return undefined;
    default:
      return assertNever(dialog);
  }
}

/** Hints for a droid whose machine can't be reached, when it is known. */
function getUnreachableDroidHints(machine: MachineEntry | undefined): string {
  const t = getI18n().t;
  if (machine?.state === MachineState.Deleted) {
    return insertDroidsHints(t('common:droidsView.hintsSelectBack'), [
      t('common:droidsView.hintArchive'),
    ]);
  }
  return machine &&
    (machine.state === MachineState.Offline || isMachineFailed(machine))
    ? t('common:droidsView.hintsUnreachableRetry')
    : t('common:droidsView.hintsSelectBack');
}

/** The hints of a filter's search row. */
function getSearchOlderHints(
  status: Exclude<DroidsSearchStatus, DroidsSearchStatus.Idle>
): string {
  const t = getI18n().t;
  switch (status) {
    case DroidsSearchStatus.Searching:
      return t('common:droidsView.hintsLoadingOlder');
    case DroidsSearchStatus.Failed:
      return t('common:droidsView.hintsLoadOlderRetry');
    case DroidsSearchStatus.Done:
      return t('common:droidsView.hintsLoadMoreMatches');
    default:
      return assertNever(status);
  }
}

const getMachineFavorites = (): readonly string[] =>
  getSettingsService().getMachineFavorites();

/**
 * The Droids view: every droid this TUI started or opened and the droids
 * other clients started on your machines, grouped by what each needs from
 * the user, above a composer that starts new ones.
 */
export function DroidsView({
  view,
  width,
  height,
  modelIds,
  exitArmed,
  onOpenDroid,
  onAnswerDroid,
  onShowDroid,
  onBack,
  onQuit,
  onOpenHelp,
  requestFolderTrust,
  onCommand,
  pane,
}: DroidsViewProps) {
  const { state, setState, catalogLoad } = view;
  // Rows start in the newest-first order the view's entry used to pick and
  // reveal the focused droid, and are ranked once this visit's first relist
  // answers.
  const { sections, compare: compareDroids } = useStableDroidRanks(
    view.sections,
    catalogLoad.relisted
  );
  const filter = useDroidsSearch(view.searchDroids);
  // Any typed text, spaces too, is the filter's, and Esc clears it. Only
  // `filterText` filters.
  const hasFilterInput = filter.query !== '';
  const filterText = filter.query.trim();
  const filtering = filterText !== '';
  const t = getI18n().t;
  const [dialog, setDialog] = useState<DroidsViewDialog>();
  const [renameValue, setRenameValue] = useState('');
  const [busy, setBusy] = useState(false);
  const [controlsRows, setControlsRows] = useState(INITIAL_CONTROLS_ROWS);
  const [pickerRows, setPickerRows] = useState(0);
  const now = useCountdownTick(DROIDS_VIEW_AGE_TICK_MS);
  // While offline, rows from other machines are as last loaded, so their
  // ages stand still; this machine's droids stay live.
  const staleNowRef = useRef(now);
  if (!view.offline) staleNowRef.current = now;
  const staleNow = view.offline ? staleNowRef.current : undefined;
  const [targetChip, setTargetChip] = useState(DroidsTargetChip.Machine);
  const machineFavoriteKeys = useSyncExternalStore(
    subscribeToEffectiveSettings,
    getMachineFavorites
  );
  const machineFavorites = useMemo(
    () => new Set(machineFavoriteKeys),
    [machineFavoriteKeys]
  );
  const previewRequestRef = useRef('');
  const onScreenMachinesRef = useRef('');
  const controlsRef = useRef<DOMElement | null>(null);
  const pickerRef = useRef<DOMElement | null>(null);
  const selectionFallbackRef = useRef(0);
  // The selection from before a filter was typed, wrapped so an empty one is
  // kept too.
  const preFilterSelectionRef = useRef<
    { selectedId: string | undefined } | undefined
  >(undefined);
  const scrollOffsetRef = useRef(0);
  const headingOrderRef = useRef<readonly string[]>([]);
  // A droid stays listed until its archive finishes; this keeps it from
  // being archived or stopped again meanwhile.
  const archivingRef = useRef(new Set<string>());
  // Reopening the folder picker for the same machine can leave an earlier
  // folder list in flight; only the latest request may update the picker.
  const folderListRef = useRef(0);
  // A worktree choice waits on its folder check with the picker open, and is
  // dropped once the picker closes or a newer choice is made.
  const worktreeChoiceRef = useRef<object | undefined>(undefined);
  if (dialog?.kind !== DroidsViewDialogKind.Worktree) {
    worktreeChoiceRef.current = undefined;
  }
  const provider = useKeypressProvider();

  useMountEffect(view.holdMachineConnections);
  useMountEffect(() => view.discardPreInit);

  // An expanded mission lead holds its mission, so its agents list under it.
  // The next hold is taken before the last is released, so a lead that
  // stays expanded keeps its listing.
  const expandedLeads = view.droids.filter(
    (droid) =>
      isMissionV2Lead(droid.mission) &&
      state.expandedDroids.has(droid.sessionId)
  );
  const expandedLeadsKey = expandedLeads
    .map((lead) => `${lead.sessionId}@${lead.machineId}`)
    .join('\n');
  const missionHoldRef = useRef({ key: '', release: () => {} });
  useLayoutEffect(() => {
    if (missionHoldRef.current.key === expandedLeadsKey) return;
    const release = view.holdMissions(expandedLeads);
    missionHoldRef.current.release();
    missionHoldRef.current = { key: expandedLeadsKey, release };
  });
  useMountEffect(() => () => missionHoldRef.current.release());
  // Every listed lead's agents list from the mission's listing, so a folded
  // lead reads as working or waiting while they do. Following again as a
  // lead folds lists it at once, since its roster stopped listing it.
  const listedLeads = view.droids.filter((droid) =>
    isMissionV2Lead(droid.mission)
  );
  const listedLeadsKey = [
    ...listedLeads.map(
      (lead) => `${lead.sessionId}@${lead.machineId}@${lead.lastActivityAt}`
    ),
    expandedLeadsKey,
  ].join('\n');
  const leadFollowRef = useRef({ key: '', release: () => {} });
  useLayoutEffect(() => {
    if (leadFollowRef.current.key === listedLeadsKey) return;
    const release = view.followMissionLeads(listedLeads);
    leadFollowRef.current.release();
    leadFollowRef.current = { key: listedLeadsKey, release };
  });
  useMountEffect(() => () => leadFollowRef.current.release());
  // Dialogs, menus and a growing composer change the rows below the list;
  // read them from the layout so the list yields and nothing else does.
  useLayoutEffect(() => {
    if (!controlsRef.current) return;
    const rows = measureElement(controlsRef.current).height;
    setControlsRows((previous) => (previous === rows ? previous : rows));
    const picker = pickerRef.current
      ? measureElement(pickerRef.current).height
      : 0;
    setPickerRows((previous) => (previous === picker ? previous : picker));
  });

  const grouping = view.showMachines
    ? state.grouping
    : DroidsListGrouping.Status;
  const byMachine = grouping === DroidsListGrouping.Machine;
  const filterShown = sections.length > 0 || hasFilterInput;
  const offlineRows = view.offline ? 1 : 0;
  // The title, the filter, the blank rows around the list, and a spare last
  // row.
  const getFreeRows = (controls: number, loading: number): number =>
    height -
    4 -
    (filterShown ? DROIDS_VIEW_FILTER_ROWS : 0) -
    controls -
    loading -
    offlineRows;
  // Machines fit the list to the rows it has with no dialog open, so opening
  // one scrolls the list instead of holding more droids back.
  const restingControlsRowsRef = useRef(INITIAL_CONTROLS_ROWS);
  if (dialog === undefined) restingControlsRowsRef.current = controlsRows;
  // A machine grouping always lists headings, so loading takes its line and
  // the blank row above it.
  const machineListRows = getFreeRows(
    restingControlsRowsRef.current,
    catalogLoad.loading ? 2 : 0
  );
  const paging = useMemo(
    () => ({
      revealed: state.revealed,
      older: catalogLoad.older,
      unseen: view.unseenIds,
    }),
    [state.revealed, catalogLoad.older, view.unseenIds]
  );
  const shown = useMemo(
    () =>
      filterDroidSections(
        sections,
        filterText,
        view.machinesById,
        view.templateNames
      ),
    [sections, filterText, view.machinesById, view.templateNames]
  );
  const filteredOptions = useMemo(
    (): FilteredItemsOptions => ({
      byMachine,
      machines: view.machines,
      expandedDroids: state.expandedDroids,
      unseen: view.unseenIds,
      compare: compareDroids,
    }),
    [
      byMachine,
      view.machines,
      state.expandedDroids,
      view.unseenIds,
      compareDroids,
    ]
  );
  const fitted = useMemo(() => {
    if (filtering) {
      return {
        items: buildFilteredItems(
          shown,
          headingOrderRef.current,
          filteredOptions
        ),
        headingOrder: undefined,
      };
    }
    if (!byMachine) {
      return {
        items: buildDroidsListItems(
          sections,
          {
            collapsedGroups: state.collapsedGroups,
            expandedDroids: state.expandedDroids,
          },
          paging
        ),
        headingOrder: undefined,
      };
    }
    return buildDroidsListItemsByMachine(
      sections,
      view.machines,
      state.collapsedMachines,
      state.expandedDroids,
      {
        paging,
        headingOrder: headingOrderRef.current,
        compare: compareDroids,
        rows: machineListRows,
      }
    );
  }, [
    filtering,
    shown,
    filteredOptions,
    byMachine,
    sections,
    compareDroids,
    view.machines,
    view.unseenIds,
    state.collapsedGroups,
    state.collapsedMachines,
    state.expandedDroids,
    paging,
    machineListRows,
  ]);
  // Moving between listed droids keeps the fit; only a selected droid it
  // holds back takes a second fit, which lists it.
  const pinnedId =
    fitted.headingOrder !== undefined &&
    state.selectedId !== undefined &&
    !fitted.items.some((item) => item.id === state.selectedId)
      ? state.selectedId
      : undefined;
  const pinned = useMemo(
    () =>
      pinnedId === undefined
        ? undefined
        : buildDroidsListItemsByMachine(
            sections,
            view.machines,
            state.collapsedMachines,
            state.expandedDroids,
            {
              paging,
              headingOrder: headingOrderRef.current,
              compare: compareDroids,
              rows: machineListRows,
              selectedId: pinnedId,
            }
          ),
    [
      pinnedId,
      sections,
      view.machines,
      state.collapsedMachines,
      state.expandedDroids,
      paging,
      compareDroids,
      machineListRows,
    ]
  );
  const { items: listedItems, headingOrder } = pinned ?? fitted;
  // Machine headings are ranked once this visit's first relist answers and
  // then keep their places, so they don't move under the cursor.
  if (headingOrder && catalogLoad.relisted) {
    headingOrderRef.current = headingOrder;
  }
  // A search read before an archive still holds the archived droid.
  const hiddenMatchIds = useMemo(
    () =>
      new Set([
        ...view.droids.map((droid) => droid.sessionId),
        ...view.archivedIds,
      ]),
    [view.droids, view.archivedIds]
  );
  const searchItems = useMemo(
    () =>
      filtering
        ? buildDroidsSearchItems(
            filter.search,
            hiddenMatchIds,
            view.machines,
            view.matchPreviews
          )
        : [],
    [
      filtering,
      filter.search,
      hiddenMatchIds,
      view.machines,
      view.matchPreviews,
    ]
  );
  const items =
    searchItems.length > 0 ? [...listedItems, ...searchItems] : listedItems;
  const olderMatches = useMemo(
    () =>
      searchItems.flatMap((item) =>
        item.kind === DroidsListItemKind.Droid ? [item.node.droid] : []
      ),
    [searchItems]
  );
  const selectedIndex = resolveDroidsListSelection(
    items,
    shown.sections,
    state.selectedId,
    selectionFallbackRef.current
  );
  selectionFallbackRef.current = Math.max(0, selectedIndex);
  // A filter keeps the list focused, so Esc clears it, while nothing matches.
  // An empty list still takes focus while droids can be grouped by machine,
  // so Tab can switch to that grouping.
  const listFocusable = items.length > 0 || hasFilterInput || view.showMachines;
  const listFocused = state.focus === DroidsViewFocus.List && listFocusable;
  // Machines alone make the list focusable, so Tab can group by them, but
  // leave no row for Esc from the composer to move to.
  const escapeFocusesList = items.length > 0 || hasFilterInput;
  const filterFocused = state.focus === DroidsViewFocus.Filter && filterShown;
  const selected = listFocused ? items[selectedIndex] : undefined;
  // An older session is a match by its search. A droid listed only for a
  // matching subagent, and the subagents listed with a match, are not.
  const isMatch = (item: DroidsListItem) =>
    item.kind === DroidsListItemKind.Droid &&
    (item.olderMatch === true || shown.matched.has(item.id));
  const firstMatchIndex = filtering ? items.findIndex(isMatch) : -1;
  const cursorIndex = listFocused ? selectedIndex : -1;
  // The filter line holds the pointer, but the list keeps the match Enter
  // opens on screen.
  const scrollAnchor = filterFocused ? firstMatchIndex : cursorIndex;
  const location = useMemo(() => {
    const listed = getListedDroids(sections);
    // Machine headings name each droid's machine, except a subagent's that
    // runs elsewhere and an older match's, which keep their column.
    return getDroidsListLocation(
      [...listed, ...olderMatches],
      view.machinesById,
      view.showMachines &&
        (!byMachine ||
          hasCrossMachineSubagent(listed) ||
          olderMatches.length > 0),
      view.templateNames,
      view.templateCatalog.loading
    );
  }, [
    sections,
    olderMatches,
    view.machinesById,
    view.showMachines,
    byMachine,
    view.templateNames,
    view.templateCatalog.loading,
  ]);
  const lines = buildDroidsListLines(items, cursorIndex);
  // The line and the blank row above it, when droids are listed.
  const loadingRows = catalogLoad.loading ? (items.length > 0 ? 2 : 1) : 0;
  const freeRows = getFreeRows(controlsRows, loadingRows);
  const listRows = Math.max(0, freeRows);
  // A picker may take every row the list would have without it.
  const pickerMaxHeight = freeRows + pickerRows;
  const windowed = windowDroidsListLines(
    lines,
    scrollAnchor,
    listRows,
    scrollOffsetRef.current
  );
  scrollOffsetRef.current = windowed.offset;
  // Droids started elsewhere get their latest message only once on screen,
  // and only when their row can show it.
  const visibleDroidIds = windowed.lines.flatMap((line) => {
    if (line.kind !== DroidsListLineKind.Droid) return [];
    const item = items[line.itemIndex];
    if (item?.kind !== DroidsListItemKind.Droid) return [];
    const { machineId } = item.node.droid;
    const machine = view.machinesById.get(machineId);
    return showsDroidLatestMessage(
      item.node,
      machine,
      isMachineOnHeading(machineId, machine, byMachine && !item.olderMatch)
    )
      ? [item.id]
      : [];
  });
  const previewRequest = visibleDroidIds.join('\n');
  useLayoutEffect(() => {
    if (previewRequestRef.current === previewRequest) return;
    previewRequestRef.current = previewRequest;
    view.requestPreviews(visibleDroidIds);
  });
  // Every machine on screen is dialed unless its provider's report already
  // settles its glyph: a droid row's, and a machine heading's even folded. A
  // template heading names no machine. Sorted, so rows trading places don't
  // delay the dial. The selected droid's machine is dialed too unless its
  // provider reports it stopped, so opening it is quick.
  const onScreenMachineIds = [
    ...new Set(
      windowed.lines.flatMap((line) => {
        if (
          line.kind !== DroidsListLineKind.Droid &&
          line.kind !== DroidsListLineKind.Heading
        ) {
          return [];
        }
        const item = items[line.itemIndex];
        if (item?.kind === DroidsListItemKind.Droid) {
          return [item.node.droid.machineId];
        }
        if (
          item?.kind === DroidsListItemKind.MachineHeading &&
          item.templateId === undefined
        ) {
          return [item.machineId];
        }
        return [];
      })
    ),
  ].sort();
  const selectedDroidId =
    selected?.kind === DroidsListItemKind.Droid
      ? selected.node.droid.sessionId
      : undefined;
  const onScreenMachines = [selectedDroidId ?? '', ...onScreenMachineIds].join(
    '\n'
  );
  useLayoutEffect(() => {
    if (onScreenMachinesRef.current === onScreenMachines) return;
    onScreenMachinesRef.current = onScreenMachines;
    view.setMachinesOnScreen(onScreenMachineIds, selectedDroidId);
  });
  // The worktree chip, the model fallback and the composer's skills wait on
  // the target machine's connection, and the target and its connection
  // change in many places.
  useLayoutEffect(() => {
    view.requestWorktreeCheck();
    view.loadTargetModelDefaults();
    view.syncPreInit();
    view.expandLateEntry();
    view.revealIdle();
  });
  const { context } = view;
  const { worktreeSupport } = view;
  // A folder outside git offers no worktree, and a template's folder is
  // unknown until its computer exists.
  const worktreeChipShown =
    worktreeSupport !== undefined &&
    worktreeSupport !== DroidsWorktreeSupport.NotGit;
  const targetChips = getTargetLineChips({
    template: context?.template !== undefined,
    worktree: worktreeChipShown,
  });
  const selectedChip = targetChips.includes(targetChip)
    ? targetChip
    : DroidsTargetChip.Machine;
  // A catalog refresh can reorder or remove rows. A missing target stays
  // unselected until navigation, so Enter never confirms its replacement.
  const pickerEntries = getMachinePickerEntries(
    view.targets,
    machineFavorites,
    view.machinePickerCreates
  );
  const targetPickerIndex =
    dialog?.kind === DroidsViewDialogKind.Machine
      ? pickerEntries.findIndex(
          (entry) => getMachinePickerEntryKey(entry) === dialog.selectedEntryKey
        )
      : -1;
  const pickerEntry = pickerEntries[targetPickerIndex];

  const select = (index: number) => {
    const item = items[index];
    if (!item) return;
    setState((previous) => ({ ...previous, selectedId: item.id }));
  };

  const focusComposer = () => {
    setState((previous) => ({ ...previous, focus: DroidsViewFocus.Composer }));
  };

  /** Keeps the selected chip. */
  const refocusTarget = () => {
    setState((previous) => ({ ...previous, focus: DroidsViewFocus.Target }));
  };

  /**
   * Every picker on the target line opens from here, and a visit counts as
   * moving focus even when it comes back to where entering left it.
   */
  const focusTarget = () => {
    view.releaseEntryFocus();
    setTargetChip(DroidsTargetChip.Machine);
    refocusTarget();
  };

  const focusWorktreeChip = () => {
    setTargetChip(DroidsTargetChip.Worktree);
    refocusTarget();
  };

  const focusList = () => {
    if (!listFocusable) return;
    const last = items.at(-1);
    setState((previous) => ({
      ...previous,
      focus: DroidsViewFocus.List,
      selectedId: last?.id ?? previous.selectedId,
    }));
  };

  const focusFilter = () => {
    setState((previous) => ({ ...previous, focus: DroidsViewFocus.Filter }));
  };

  /** Typing narrows the list without moving its selection. */
  const changeFilter = (query: string) => {
    filter.setQuery(query);
    if (query.trim()) {
      preFilterSelectionRef.current ??= { selectedId: state.selectedId };
      return;
    }
    const saved = preFilterSelectionRef.current;
    if (!saved) return;
    preFilterSelectionRef.current = undefined;
    setState((previous) =>
      withFilterCleared(
        previous,
        saved.selectedId,
        sections,
        view.machinesById,
        compareDroids
      )
    );
  };

  // A filter lists every match, so it reveals nothing that would outlast it.
  const toggleGrouping = () => {
    if (!view.showMachines) return;
    setState((previous) =>
      withGroupingToggled(
        previous,
        filtering ? [] : sections,
        view.machinesById,
        compareDroids
      )
    );
  };

  /**
   * Once confirmed, keys are ignored until the reboot is sent or refused,
   * so one confirmation sends at most one reboot.
   */
  const confirmForceReboot = (
    target: Extract<
      DroidsViewDialog,
      { kind: DroidsViewDialogKind.ForceReboot }
    >
  ) => {
    setDialog({ ...target, preparing: true });
    const close = () =>
      setDialog((previous) =>
        previous?.kind === DroidsViewDialogKind.ForceReboot &&
        previous.machineId === target.machineId
          ? undefined
          : previous
      );
    void view
      .forceRebootMachine(target.machineId, { onSending: close })
      .finally(close);
  };

  const confirmStop = async (
    target: Extract<DroidsViewDialog, { kind: DroidsViewDialogKind.Stop }>
  ) => {
    setDialog(undefined);
    try {
      // A paused droid is listed as running only through its subagents, and
      // stopping it interrupts it first.
      if (!(await view.connectDroidMachine(target.machineId))) return;
      await stopDroid(target, { showSession: onShowDroid });
      if (target.placement.elsewhere) view.refreshElsewhereDroids();
    } catch (error) {
      view.setFeedback(
        t('common:droidsView.stopFailed', {
          title: target.title,
          error: errorMessage(error),
        })
      );
    }
  };

  const confirmArchive = async (
    target: Extract<DroidsViewDialog, { kind: DroidsViewDialogKind.Archive }>
  ) => {
    setDialog(undefined);
    archivingRef.current.add(target.sessionId);
    try {
      let computer: ArchivedComputer;
      if (target.computer.effect === ArchiveComputerEffect.ComputerDeleted) {
        computer = await archiveDroidOnDeletedComputer(target);
      } else {
        if (!(await view.connectDroidMachine(target.machineId))) return;
        // Checked again on confirm, after waking its machine: the droid may
        // have started or stopped working while the dialog was open, and a
        // paused machine lists it idle until it wakes. Read from the stores,
        // since the list draws on the redraw clock and can lag them.
        const node = view.readDroidNode(target.sessionId);
        computer = await archiveDroid(target, {
          running: node !== undefined && isDroidRunning(node),
          showSession: onShowDroid,
        });
      }
      if (target.placement.elsewhere) view.refreshElsewhereDroids();
      view.setFeedback(getArchivedFeedback(target.title, computer));
    } catch (error) {
      view.setFeedback(
        t('common:droidsView.archiveFailed', {
          title: target.title,
          error: errorMessage(error),
        })
      );
    } finally {
      archivingRef.current.delete(target.sessionId);
    }
  };

  const submitRename = async (
    target: Extract<DroidsViewDialog, { kind: DroidsViewDialogKind.Rename }>
  ) => {
    const title = renameValue.trim();
    if (!title) {
      setDialog(undefined);
      return;
    }
    setBusy(true);
    try {
      if (!(await view.connectDroidMachine(target.machineId))) {
        setDialog(undefined);
        return;
      }
      await renameDroid(target, title);
      setDialog(undefined);
    } catch (error) {
      view.setFeedback(
        t('common:droidsView.renameFailed', {
          title: target.title,
          error: errorMessage(error),
        })
      );
    } finally {
      setBusy(false);
    }
  };

  /** Esc stops opening a droid, and leaves the view when none opens. */
  const goBack = () => {
    if (!view.cancelOpen()) onBack();
  };

  /**
   * Esc in the composer or on its target line moves to the list and keeps
   * the draft; with nothing listed to move to, it leaves the view.
   */
  const leaveComposer = () => {
    // Keys the list reads never reach the composer's input, so without this
    // a quick Esc after coming back would count as a double Esc and clear
    // the draft.
    view.inputApiRef.current?.resetEscapeSequence();
    if (escapeFocusesList) focusList();
    else goBack();
  };

  const openForceReboot = (machineId: string) =>
    setDialog({
      kind: DroidsViewDialogKind.ForceReboot,
      machineId,
      preparing: false,
    });

  /** Opens a listed droid, unless it is still starting. */
  const openListedDroid = (
    item: DroidsListItemOf<DroidsListItemKind.Droid>
  ) => {
    const { droid } = item.node;
    if (droid.starting) return;
    const asked = droid.prompt?.toolCallId;
    void view.openDroid(
      droid,
      asked === undefined ? onOpenDroid : onAnswerDroid(asked)
    );
  };

  /**
   * Keys on the filter line; the rest edit the filter. ↓ moves into the
   * list, at the first match while one shows, and Enter opens that match
   * as it would from the list.
   */
  const handleFilterKey = (event: KeyEvent): boolean => {
    if (matchKeyboardChord(event, 'escape')) {
      if (view.cancelOpen()) return true;
      changeFilter('');
      setState((previous) => ({ ...previous, focus: DroidsViewFocus.List }));
      return true;
    }
    if (isKey(event, NamedKey.Tab)) {
      toggleGrouping();
      return true;
    }
    if (isKey(event, NamedKey.UpArrow)) return true;
    if (!isKey(event, NamedKey.DownArrow) && !isKey(event, NamedKey.Return))
      return false;
    if (isKey(event, NamedKey.Return) && filtering && firstMatchIndex < 0)
      return true;
    const item = items[Math.max(0, firstMatchIndex)];
    if (!item) {
      if (isKey(event, NamedKey.DownArrow)) focusTarget();
      return true;
    }
    setState((previous) => ({
      ...previous,
      focus: DroidsViewFocus.List,
      selectedId: item.id,
    }));
    if (isKey(event, NamedKey.Return) && filtering) {
      const action = resolveDroidsListKey(
        event,
        items,
        firstMatchIndex,
        view.showMachines
      );
      if (action.kind === DroidsListKeyActionKind.Open) {
        openListedDroid(action.item);
      }
    }
    return true;
  };

  /**
   * Marks the new droid `item` is, or every new droid under its heading, as
   * read. A droid marked read leaves the new ones above, so the cursor moves
   * to the row after it and repeating walks down the new droids.
   */
  const markRead = (item: DroidsListItem) => {
    const nodes =
      item.kind === DroidsListItemKind.Droid
        ? [item.node]
        : item.kind === DroidsListItemKind.Heading ||
            item.kind === DroidsListItemKind.MachineHeading
          ? item.nodes
          : [];
    const unseen = nodes.filter(({ droid }) =>
      view.unseenIds.has(droid.sessionId)
    );
    for (const { droid } of unseen) {
      view.markSeen(droid.sessionId, droid.lastActivityAt);
    }
    if (item.kind !== DroidsListItemKind.Droid || unseen.length === 0) return;
    select(
      items.findIndex(
        (row, index) =>
          index > selectedIndex &&
          !(row.kind === DroidsListItemKind.Droid && row.depth > item.depth)
      )
    );
  };
  const handleListKey = (event: KeyEvent): boolean => {
    if (matchKeyboardChord(event, 'escape')) {
      if (view.cancelOpen()) return true;
      if (hasFilterInput) changeFilter('');
      else onBack();
      return true;
    }
    if (filterShown && plainChar(event) === '/') {
      focusFilter();
      return true;
    }
    const item = items[selectedIndex];
    if (!item) {
      if (isKey(event, NamedKey.Tab)) {
        toggleGrouping();
        return true;
      }
      if (isKey(event, NamedKey.DownArrow)) {
        focusTarget();
        return true;
      }
      if (isKey(event, NamedKey.UpArrow) && filterShown) {
        focusFilter();
        return true;
      }
      if (entersDroidsComposer(event)) {
        focusComposer();
        view.inputApiRef.current?.focusInput();
      }
      return false;
    }
    if (isForceRebootKey(event)) {
      if (
        item.kind === DroidsListItemKind.MachineHeading &&
        item.machine &&
        canForceReboot(item.machine)
      ) {
        openForceReboot(item.machineId);
        return true;
      }
      if (
        item.kind === DroidsListItemKind.Droid &&
        !item.node.droid.starting &&
        canForceRebootFromDroid(
          view.machinesById.get(item.node.droid.machineId)
        )
      ) {
        openForceReboot(item.node.droid.machineId);
        return true;
      }
    }
    // Typing starts a droid; only the filter line filters.
    if (entersDroidsComposer(event)) {
      focusComposer();
      view.inputApiRef.current?.focusInput();
      return false;
    }
    const resolved = resolveDroidsListKey(
      event,
      items,
      selectedIndex,
      view.showMachines
    );
    const action = filtering ? withoutFolding(resolved) : resolved;
    if (getFoldedGroup(action) === DroidGroup.Ready) view.keepIdleFold();
    const handled = applyDroidsListAction(action, {
      update: setState,
      select,
      toggleGrouping,
      pastEnd: focusTarget,
      pastStart: filterShown ? focusFilter : undefined,
      connectMachine: (heading) => {
        void view.connectMachine(heading.machineId).then((unreachable) => {
          if (unreachable) view.setFeedback(unreachable);
        });
      },
      loadOlder: ({ older }) => {
        if (older.loading) return;
        view.setFeedback(undefined);
        void view.loadOlderDroids();
      },
      searchOlder: filter.more,
      open: openListedDroid,
    });
    if (handled) return true;
    if (
      item.kind === DroidsListItemKind.Droid &&
      item.node.droid.startFailure
    ) {
      // A droid that didn't start has no session: Enter retries it and
      // Ctrl+X puts its task back in the composer.
      if (isKey(event, NamedKey.Return)) {
        if (item.node.droid.startFailure.retryable) {
          view.retryFailedDroid(item.id);
        }
        return true;
      }
      if (matchKeyboardChord(event, 'ctrl-x')) {
        void view.removeFailedDroid(item.id);
        focusComposer();
        return true;
      }
      if (matchKeyboardChord(event, 'ctrl-r')) return true;
      if (isKey(event, NamedKey.LeftArrow) || isKey(event, NamedKey.RightArrow))
        return true;
    }
    if (item.kind === DroidsListItemKind.Droid && item.node.droid.starting)
      return true;
    if (matchKeyboardChord(event, 'ctrl-d')) {
      markRead(item);
      return true;
    }
    const archive = matchKeyboardChord(event, 'ctrl-x');
    const stop = matchKeyboardChord(event, 'ctrl-k');
    const rename = matchKeyboardChord(event, 'ctrl-r');
    if (archive || stop || rename) {
      // An older match is only opened from here.
      if (item.kind !== DroidsListItemKind.Droid || item.olderMatch) {
        return true;
      }
      const { droid } = item.node;
      const { sessionId, machineId } = droid;
      const title = getDroidTitle(droid);
      const machine = view.machinesById.get(machineId);
      if (item.node.group === DroidGroup.Archived) {
        if (stop)
          view.setFeedback(t('common:droidsView.notRunning', { title }));
        return true;
      }
      // Its machine has to connect first, which only Enter does. A deleted
      // computer's droids can still be archived, through the backend.
      if (
        item.node.group === DroidGroup.Unavailable &&
        !(archive && machine?.state === MachineState.Deleted)
      ) {
        if (stop) {
          view.setFeedback(
            droid.startFailure
              ? t('common:droidsView.notRunning', { title })
              : t('common:droidsView.stopUnreachable', {
                  title,
                  machine: getDroidMachineName(
                    machineId,
                    machine,
                    view.templateNames
                  ),
                })
          );
        }
        return true;
      }
      if (rename) {
        setRenameValue(droid.title);
        setDialog({
          kind: DroidsViewDialogKind.Rename,
          sessionId,
          machineId,
          title,
        });
        return true;
      }
      const placement = {
        machineName:
          droid.machineId === LOCAL_MACHINE_ID
            ? undefined
            : getDroidMachineName(
                droid.machineId,
                view.machinesById.get(droid.machineId),
                view.templateNames
              ),
        elsewhere: droid.source === DroidSource.Elsewhere,
      };
      if (archivingRef.current.has(sessionId)) return true;
      const running = isDroidRunning(item.node);
      const isSubagent = droid.parentSessionId !== null;
      if (archive) {
        if (isSubagent) {
          view.setFeedback(t('common:droidsView.archiveSubagent', { title }));
          return true;
        }
        setDialog({
          kind: DroidsViewDialogKind.Archive,
          sessionId,
          machineId,
          title,
          running,
          placement,
          computer: getArchiveComputerEffect(machine),
        });
        return true;
      }
      if (!running) {
        view.setFeedback(t('common:droidsView.notRunning', { title }));
        return true;
      }
      setDialog({
        kind: DroidsViewDialogKind.Stop,
        sessionId,
        machineId,
        title,
        isSubagent,
        placement,
      });
      return true;
    }
    return false;
  };

  /** Choosing a model leaves focus in the composer, where it opened. */
  const openModelPicker = () => {
    view.releaseEntryFocus();
    setDialog({ kind: DroidsViewDialogKind.Model });
  };

  /** Pickers open from the target line, so closing one returns there. */
  const closeTargetPicker = () => {
    setDialog(undefined);
    refocusTarget();
  };

  /** Relists machines and environments, dialing machines whose dial failed. */
  const refreshPicker = () => {
    void view
      .refreshTargets(true)
      .finally(() => view.discoverTargets({ retry: true }));
  };

  /**
   * Opens the web app page that creates a Droid Computer or environment. The
   * picker stays open so the new target can be picked once `r` relists it.
   * The link is shown too: over SSH or without a desktop the browser may not
   * open even when launching it seemed to work.
   */
  const openCreatePage = (create: MachinePickerCreateKind) => {
    const url = getMachinePickerCreateUrl(create);
    view.markTargetsStale();
    void openBrowser(url).then((opened) =>
      view.setFeedback(
        [
          opened
            ? t('common:droidsView.createOpening')
            : t('common:droidsView.createOpenManually'),
          url,
        ].join('\n')
      )
    );
  };

  const updateFolderPicker = (
    machineId: string,
    update: (picker: FolderPickerDialog) => FolderPickerDialog
  ) => {
    setDialog((previous) =>
      previous?.kind === DroidsViewDialogKind.Folder &&
      previous.machineId === machineId
        ? update(previous)
        : previous
    );
  };

  const loadFolders = async (machineId: string, wake: boolean) => {
    folderListRef.current += 1;
    const request = folderListRef.current;
    try {
      const list = await view.loadMachineFolders(machineId, wake);
      if (folderListRef.current !== request) return;
      updateFolderPicker(machineId, (previous) => ({
        ...previous,
        status: FolderPickerStatus.Ready,
        folders: list.folders,
        complete: list.complete,
        selectedIndex: 0,
      }));
    } catch (error) {
      if (folderListRef.current !== request) return;
      updateFolderPicker(machineId, (previous) => ({
        ...previous,
        status: FolderPickerStatus.Failed,
        error: errorMessage(error),
      }));
    }
  };

  const openFolderPicker = (machineId: string, wake = false) => {
    setDialog({
      kind: DroidsViewDialogKind.Folder,
      machineId,
      status: FolderPickerStatus.Loading,
      folders: [],
      complete: false,
      error: undefined,
      selectedIndex: 0,
      typedPath: undefined,
    });
    void loadFolders(machineId, wake);
  };

  const pickFolderOn = (machine: MachineEntry) => {
    if (isMachineStartable(machine)) {
      openFolderPicker(machine.id);
      return;
    }
    view.setFeedback(
      t('common:droidsView.machineCannotStart', {
        machine: safeDroidText(machine.name),
        state: getMachineStateLabel(machine),
      })
    );
  };

  /**
   * Points new droids at a folder on a machine, checking it there first.
   * Only local folders ask for trust, matching Desktop. A choice that
   * settles after the picker closed, another choice or target change, or
   * the view was entered again is dropped. A folder picked on the target
   * line moves on to its worktree chip, the next step of the target, unless
   * the folder is known to be outside git, where focus stays on the target
   * line; one named by `/cd` is announced and leaves focus in the composer.
   */
  const chooseFolder = async (
    machineId: string,
    rawPath: string,
    { fromPicker }: { fromPicker: boolean }
  ): Promise<FolderChoice> => {
    if (!context) return { handled: false };
    if (!fromPicker) view.releaseEntryFocus();
    const isCurrentChoice = view.trackFolderChoice();
    const folder = await view.resolveFolder(context, machineId, rawPath);
    if (!isCurrentChoice()) return { handled: false };
    if (!folder.ok) return { handled: false, error: folder.error };
    if (machineId === LOCAL_MACHINE_ID) {
      const trusted = await requestFolderTrust(folder.cwd);
      if (!isCurrentChoice()) return { handled: false };
      if (!trusted) {
        if (fromPicker) closeTargetPicker();
        return { handled: false };
      }
    }
    const { worktreeRefusal, worktreeSupport: support } = view.setTarget(
      machineId,
      folder.cwd
    );
    const notes = [
      ...(!fromPicker
        ? [
            t('common:droidsView.cwdChanged', {
              folder: formatFolder(folder.cwd),
            }),
          ]
        : []),
      ...(worktreeRefusal ? [worktreeRefusal] : []),
    ];
    if (notes.length > 0) view.setFeedback(notes.join('\n'));
    setDialog(undefined);
    if (!fromPicker) focusComposer();
    else if (support === DroidsWorktreeSupport.NotGit) refocusTarget();
    else focusWorktreeChip();
    return { handled: true };
  };

  const chooseListedFolder = (machineId: string, folder: string) => {
    void chooseFolder(machineId, folder, { fromPicker: true })
      .then(({ error }) => {
        if (error) view.setFeedback(error);
      })
      .catch((error: unknown) => view.setFeedback(errorMessage(error)));
  };

  /** `typed` is the submitted text, which may be ahead of the last render. */
  const submitTypedPath = (picker: FolderPickerDialog, typed: string) => {
    const value = typed.trim();
    if (!value || picker.typedPath?.checking) return;
    const checking = { value, error: undefined, checking: true };
    // Escape can drop this check and a newer one can start before it settles.
    const settle = (error: string | undefined) =>
      updateFolderPicker(picker.machineId, (previous) =>
        previous.typedPath === checking
          ? {
              ...previous,
              typedPath: { ...checking, error, checking: false },
            }
          : previous
      );
    updateFolderPicker(picker.machineId, (previous) => ({
      ...previous,
      typedPath: checking,
    }));
    void chooseFolder(picker.machineId, value, { fromPicker: true }).then(
      ({ error }) => settle(error),
      (error: unknown) => settle(errorMessage(error))
    );
  };

  const setTypedPath = (machineId: string, value: string) => {
    // The error names the path it was about, so it clears once the path changes.
    updateFolderPicker(machineId, (previous) =>
      previous.typedPath
        ? {
            ...previous,
            typedPath: { ...previous.typedPath, value, error: undefined },
          }
        : previous
    );
  };

  const openWorktreePicker = () => {
    if (!context) return;
    if (worktreeSupport === DroidsWorktreeSupport.Unsupported) {
      view.setFeedback(
        t('common:droidsView.worktreeUnsupported', {
          machine: getDroidMachineName(context.machineId, view.targetMachine),
        })
      );
      return;
    }
    setDialog({
      kind: DroidsViewDialogKind.Worktree,
      selectedIndex: Math.max(
        0,
        DROIDS_VIEW_WORKTREE_OPTIONS.indexOf(context.worktree?.lifecycle)
      ),
    });
  };

  /**
   * Starts new droids without a worktree or in a new one, once the target
   * folder is known able to hold one. The picker stays open until then, so a
   * draft can't be sent without the worktree just chosen.
   */
  const chooseWorktree = async (lifecycle: WorktreeLifecycle | undefined) => {
    if (lifecycle === undefined) {
      worktreeChoiceRef.current = undefined;
      closeTargetPicker();
      view.updateContext({ worktree: undefined });
      return;
    }
    const choice = {};
    worktreeChoiceRef.current = choice;
    const check = await view.checkWorktree();
    if (worktreeChoiceRef.current !== choice) return;
    worktreeChoiceRef.current = undefined;
    closeTargetPicker();
    if (!check.ok) {
      view.setFeedback(check.error);
      return;
    }
    view.updateContext({ worktree: { lifecycle } });
  };

  /** Keys for the machine, folder and worktree steps. */
  const handleTargetDialogKey = (event: KeyEvent): boolean => {
    if (dialog?.kind === DroidsViewDialogKind.Worktree) {
      if (isKey(event, NamedKey.UpArrow) || isKey(event, NamedKey.DownArrow)) {
        setDialog({
          ...dialog,
          selectedIndex: Math.min(
            DROIDS_VIEW_WORKTREE_OPTIONS.length - 1,
            Math.max(
              0,
              dialog.selectedIndex + (isKey(event, NamedKey.UpArrow) ? -1 : 1)
            )
          ),
        });
      } else if (isKey(event, NamedKey.Return)) {
        void chooseWorktree(
          DROIDS_VIEW_WORKTREE_OPTIONS[dialog.selectedIndex]
        ).catch((error: unknown) => view.setFeedback(errorMessage(error)));
      }
      return true;
    }
    if (dialog?.kind === DroidsViewDialogKind.Machine) {
      if (plainChar(event) === 'r') {
        refreshPicker();
        return true;
      }
      if (plainChar(event) === 'f') {
        if (pickerEntry?.kind === MachinePickerRowKind.Target) {
          getSettingsService().toggleMachineFavorite(
            getDroidTargetKey(pickerEntry.target)
          );
        }
        return true;
      }
      if (isKey(event, NamedKey.UpArrow) || isKey(event, NamedKey.DownArrow)) {
        const index =
          targetPickerIndex < 0
            ? isKey(event, NamedKey.UpArrow)
              ? pickerEntries.length - 1
              : 0
            : Math.min(
                pickerEntries.length - 1,
                Math.max(
                  0,
                  targetPickerIndex + (isKey(event, NamedKey.UpArrow) ? -1 : 1)
                )
              );
        const entry = pickerEntries[index];
        if (entry) {
          setDialog({
            ...dialog,
            selectedEntryKey: getMachinePickerEntryKey(entry),
          });
        }
      } else if (isKey(event, NamedKey.Return)) {
        if (pickerEntry?.kind === MachinePickerRowKind.Create) {
          openCreatePage(pickerEntry.create);
          return true;
        }
        const target = pickerEntry?.target;
        if (target?.kind === 'template') {
          if (isSandboxEnvironmentLaunchable(target.template)) {
            view.setTemplateTarget(target.template);
            closeTargetPicker();
          } else {
            view.setFeedback(t('common:droidsView.templateNotReady'));
          }
          return true;
        }
        const machine =
          target?.kind === 'machine'
            ? view.machinesById.get(target.machineId)
            : undefined;
        if (machine) pickFolderOn(machine);
      }
      return true;
    }
    if (dialog?.kind === DroidsViewDialogKind.Folder) {
      if (dialog.typedPath) {
        if (matchKeyboardChord(event, 'escape')) {
          if (dialog.typedPath.checking) view.dropFolderChoice();
          setDialog({ ...dialog, typedPath: undefined });
          return true;
        }
        return dialog.typedPath.checking;
      }
      const machine = view.machinesById.get(dialog.machineId);
      const pickerItems = getFolderPickerItems(dialog, machine);
      if (isKey(event, NamedKey.UpArrow) || isKey(event, NamedKey.DownArrow)) {
        setDialog({
          ...dialog,
          selectedIndex: Math.min(
            Math.max(0, pickerItems.length - 1),
            Math.max(
              0,
              dialog.selectedIndex + (isKey(event, NamedKey.UpArrow) ? -1 : 1)
            )
          ),
        });
      } else if (isKey(event, NamedKey.Return)) {
        const item = pickerItems[dialog.selectedIndex];
        if (item?.kind === FolderPickerItemKind.Folder) {
          chooseListedFolder(dialog.machineId, item.folder.path);
        } else if (item?.kind === FolderPickerItemKind.TypePath) {
          setDialog({
            ...dialog,
            typedPath: { value: '', error: undefined, checking: false },
          });
        } else if (item?.kind === FolderPickerItemKind.Wake) {
          openFolderPicker(dialog.machineId, true);
        }
      }
      return true;
    }
    return false;
  };

  const handleTargetKey = (event: KeyEvent): boolean => {
    if (!context) return false;
    if (matchKeyboardChord(event, 'escape')) {
      leaveComposer();
      return true;
    }
    if (isKey(event, NamedKey.UpArrow)) {
      focusList();
      return true;
    }
    if (isKey(event, NamedKey.DownArrow)) {
      focusComposer();
      return true;
    }
    if (
      isKey(event, NamedKey.LeftArrow) ||
      isKey(event, NamedKey.RightArrow) ||
      isKey(event, NamedKey.Tab)
    ) {
      const step =
        isKey(event, NamedKey.LeftArrow) ||
        isKey(event, NamedKey.Tab, { shift: true })
          ? -1
          : 1;
      const index = targetChips.indexOf(selectedChip) + step;
      setTargetChip(
        targetChips.at(index % targetChips.length) ?? DroidsTargetChip.Machine
      );
      return true;
    }
    if (
      isKey(event, NamedKey.Return) &&
      selectedChip === DroidsTargetChip.Worktree
    ) {
      openWorktreePicker();
      return true;
    }
    if (
      isKey(event, NamedKey.Return) &&
      selectedChip === DroidsTargetChip.Folder
    ) {
      const machine = view.machinesById.get(context.machineId);
      if (machine) pickFolderOn(machine);
      else openFolderPicker(context.machineId);
      return true;
    }
    if (isKey(event, NamedKey.Return)) {
      const target = view.targets.find((candidate) =>
        context.template
          ? candidate.kind === 'template' &&
            candidate.template.id === context.template.id
          : candidate.kind === 'machine' &&
            candidate.machineId === context.machineId
      );
      if (view.areTargetsStale()) refreshPicker();
      else view.discoverTargets();
      const first = pickerEntries[0];
      setDialog({
        kind: DroidsViewDialogKind.Machine,
        selectedEntryKey: target
          ? getDroidTargetKey(target)
          : first && getMachinePickerEntryKey(first),
      });
      return true;
    }
    if (entersDroidsComposer(event)) {
      focusComposer();
      view.inputApiRef.current?.focusInput();
      return false;
    }
    return false;
  };

  const handlerRef = useRef<(event: KeyEvent) => boolean>(() => false);
  handlerRef.current = (event) => {
    if (matchKeyboardChord(event, 'ctrl-c')) return false;
    if (state.feedback && !exitArmed) view.setFeedback(undefined);
    if (pane) return false;
    if (height < DROIDS_VIEW_MIN_HEIGHT) {
      if (matchKeyboardChord(event, 'escape')) {
        goBack();
      }
      return true;
    }
    if (dialog) {
      if (busy) return true;
      if (dialog.kind === DroidsViewDialogKind.ForceReboot) {
        if (dialog.preparing) return true;
        if (matchKeyboardChord(event, 'escape')) setDialog(undefined);
        else if (isKey(event, NamedKey.Return)) confirmForceReboot(dialog);
        return true;
      }
      if (
        dialog.kind === DroidsViewDialogKind.Folder &&
        dialog.typedPath !== undefined
      ) {
        return handleTargetDialogKey(event);
      }
      if (matchKeyboardChord(event, 'escape')) {
        if (dialog.kind === DroidsViewDialogKind.Folder) {
          view.dropFolderChoice();
        }
        setDialog(undefined);
        return true;
      }
      if (dialog.kind === DroidsViewDialogKind.Stop) {
        if (isKey(event, NamedKey.Return)) void confirmStop(dialog);
        else if (
          isForceRebootKey(event) &&
          canForceRebootFromDroid(view.machinesById.get(dialog.machineId))
        ) {
          openForceReboot(dialog.machineId);
        }
        return true;
      }
      if (dialog.kind === DroidsViewDialogKind.Archive) {
        if (isKey(event, NamedKey.Return)) void confirmArchive(dialog);
        return true;
      }
      return handleTargetDialogKey(event);
    }
    // Alt/Option+S only opens the Droids view; it never leaves it.
    if (matchKeyboardChord(event, 'droids-view-toggle')) return true;
    if (state.focus === DroidsViewFocus.Target) {
      return handleTargetKey(event);
    }
    if (filterFocused) return handleFilterKey(event);
    if (!listFocused) return false;
    return handleListKey(event);
  };
  useMountEffect(() => {
    const handler = (event: KeyEvent) => handlerRef.current(event);
    provider.subscribe(handler, { layer: KeypressLayer.Overlay });
    return () => provider.unsubscribe(handler);
  });

  if (!context) return null;
  if (height < DROIDS_VIEW_MIN_HEIGHT) {
    return (
      <Box flexDirection="column" width={width}>
        {pane ?? (
          <Text wrap="truncate-end">{t('common:droidsView.resize')}</Text>
        )}
      </Box>
    );
  }

  const { model, reasoning, specMode } = getNewDroidModel(context);
  // The status row shows the model the droid will get on the target machine.
  const statusLabels = getNewDroidStatusLabels(
    view.effectiveContext ?? context
  );
  const targetFocused = state.focus === DroidsViewFocus.Target;
  const composerFocused =
    !listFocused && !filterFocused && !targetFocused && !dialog && !pane;
  const targetMachineName = context.template
    ? safeDroidText(context.template.name)
    : getDroidMachineName(context.machineId, view.targetMachine);
  const hiddenCommands = getNewDroidHiddenCommands(context);

  const handleComposerSubmit = async (
    text: string,
    images?: Parameters<DroidsViewController['submit']>[1],
    options?: Parameters<DroidsViewController['submit']>[2]
  ): Promise<boolean> => {
    const trimmed = text.trim();
    if (!trimmed.startsWith('/')) {
      return view.submit(escapeUserMessageSystemTags(text), images, options);
    }
    const name = extractSlashCommandName(trimmed) ?? '';
    const [, ...args] = trimmed.slice(1).trimStart().split(/\s+/);
    if (DROIDS_VIEW_HIDDEN_COMMANDS.includes(name)) {
      view.setFeedback(
        name === 'rename'
          ? t('common:droidsView.renameUnavailable')
          : t('common:droidsView.commandUnavailable', { command: name })
      );
      return false;
    }
    if (hiddenCommands.includes(name)) {
      view.setFeedback(getRemoteCommandOffMessage(name, targetMachineName));
      return false;
    }
    switch (name) {
      case 'model':
        openModelPicker();
        return true;
      case 'help':
        onOpenHelp();
        return true;
      case 'quit':
      case 'exit':
        await onQuit();
        return true;
      case 'cwd':
      case 'cd': {
        if (context.template) {
          view.setFeedback(t('common:droidsView.templateDefaultFolder'));
          return args.length === 0;
        }
        if (args.length === 0) {
          view.setFeedback(
            t('common:droidsView.cwdChanged', {
              folder: formatFolder(context.cwd),
            })
          );
          return true;
        }
        try {
          const { handled, error } = await chooseFolder(
            context.machineId,
            args.join(' '),
            { fromPicker: false }
          );
          if (error) view.setFeedback(error);
          return handled;
        } catch (error) {
          view.setFeedback(errorMessage(error));
          return false;
        }
      }
      default:
        return onCommand(text, images, options);
    }
  };

  const startFailure =
    selected?.kind === DroidsListItemKind.Droid
      ? selected.node.droid.startFailure
      : null;
  const selectedGroup =
    selected?.kind === DroidsListItemKind.Droid
      ? selected.node.group
      : undefined;
  const selectedMachine =
    selected?.kind === DroidsListItemKind.Droid
      ? view.machinesById.get(selected.node.droid.machineId)
      : undefined;
  const droidHints = (hints: string) =>
    withForceRebootHint(hints, selectedMachine);
  const listHints =
    selected?.kind === DroidsListItemKind.ShowMore
      ? t('common:droidsView.hintsShowMore')
      : selected?.kind === DroidsListItemKind.LoadOlder
        ? selected.older.loading
          ? t('common:droidsView.hintsLoadingOlder')
          : selected.older.failed
            ? t('common:droidsView.hintsLoadOlderRetry')
            : t('common:droidsView.hintsLoadOlder')
        : selected?.kind === DroidsListItemKind.SearchOlder
          ? getSearchOlderHints(selected.status)
          : selected?.kind === DroidsListItemKind.MachineHeading
            ? withMarkAllReadHint(
                getMachineHeadingHints(selected.machine, filtering),
                selected.unseen
              )
            : selected?.kind === DroidsListItemKind.Heading
              ? withMarkAllReadHint(
                  filtering
                    ? t('common:droidsView.hintsLoadingOlder')
                    : t('common:droidsView.hintsHeading'),
                  selected.unseen
                )
              : selected?.kind === DroidsListItemKind.Droid &&
                  selected.olderMatch
                ? t('common:droidsView.hintsOlderMatch')
                : startFailure
                  ? droidHints(
                      t(
                        startFailure.retryable
                          ? 'common:droidsView.hintsUnavailable'
                          : 'common:droidsView.hintsUnavailableNoRetry'
                      )
                    )
                  : selectedGroup === DroidGroup.Archived
                    ? t('common:droidsView.hintsSelectBack')
                    : selectedGroup === DroidGroup.Unavailable
                      ? droidHints(getUnreachableDroidHints(selectedMachine))
                      : selected?.kind === DroidsListItemKind.Droid
                        ? droidHints(
                            getDroidHints(
                              selected.node,
                              view.unseenIds.has(selected.node.droid.sessionId)
                            )
                          )
                        : listFocused && !hasFilterInput
                          ? t('common:droidsView.hintBack')
                          : '';
  const groupingHints = view.showMachines
    ? [
        byMachine
          ? t('common:droidsView.hintGroupByStatus')
          : t('common:droidsView.hintGroupByMachine'),
      ]
    : [];
  const groupedListHints = listHints
    ? insertDroidsHints(listHints, groupingHints)
    : listHints;
  const composerEscHint = escapeFocusesList
    ? t('common:droidsView.hintEscDroids')
    : t('common:droidsView.hintBack');
  const hints =
    getDialogHints(dialog, view.machinesById, pickerEntry) ??
    (targetFocused
      ? context.template
        ? t('common:droidsView.hintsTargetTemplate', { esc: composerEscHint })
        : t('common:droidsView.hintsTarget', { esc: composerEscHint })
      : view.opening && (listFocused || filterFocused)
        ? t('common:droidsView.hintsOpening')
        : filterFocused
          ? insertDroidsHints(
              !filtering
                ? t('common:droidsView.hintsFilter')
                : firstMatchIndex < 0
                  ? t('common:droidsView.hintsFilterNoMatch')
                  : t('common:droidsView.hintsFilterTyped'),
              groupingHints
            )
          : listFocused && hasFilterInput
            ? withDroidsEscHint(groupedListHints)
            : groupedListHints);
  const matchCount = filtering ? items.filter(isMatch).length : 0;
  const matchCountText =
    matchCount > 0
      ? ` ${t('common:droidsView.filterMatches', { count: matchCount })}`
      : '';
  // The target line shows the machine, folder and worktree, so the row under
  // the composer keeps only navigation.
  const footerNav = composerFocused
    ? worktreeChipShown
      ? t('common:droidsView.footerNavTargetWorktree', { esc: composerEscHint })
      : t('common:droidsView.footerNavTarget', { esc: composerEscHint })
    : undefined;
  const worktreeChip: TargetLineWorktree | undefined = worktreeChipShown
    ? {
        label:
          worktreeSupport === DroidsWorktreeSupport.Unsupported
            ? t('common:droidsView.worktreeChipUnavailable')
            : getNewDroidWorktreeLabel(context.worktree),
        checking: worktreeSupport === DroidsWorktreeSupport.Checking,
        unavailable: worktreeSupport === DroidsWorktreeSupport.Unsupported,
        note:
          context.worktree && worktreeSupport === DroidsWorktreeSupport.Unknown
            ? t('common:droidsView.worktreeCheckedOnStart')
            : undefined,
      }
    : undefined;
  const notice = exitArmed
    ? t('common:process.ctrlCToExit').trim()
    : (state.feedback ?? view.modelFallback);
  const noticeLines = notice
    ? notice.split('\n').map(safeDroidText).filter(Boolean)
    : [];
  const shownNoticeLines = noticeLines.slice(0, DROIDS_VIEW_NOTICE_MAX_LINES);
  if (noticeLines.length > shownNoticeLines.length) {
    shownNoticeLines[shownNoticeLines.length - 1] += ' …';
  }
  return (
    // A fixed height lets the list yield to taller controls in the same frame;
    // the measured `listRows` only decides which rows the list windows to. A
    // pane taller than the rows the list yields pushes the view's first rows
    // off screen, so the pane's last rows, which hold its keys, stay on it.
    <Box
      flexDirection="column"
      justifyContent={pane ? 'flex-end' : 'flex-start'}
      width={width}
      height={height - 1}
      overflow="hidden"
    >
      <SpinnerPausedContext.Provider
        value={view.offline && location.shared.machine?.id !== LOCAL_MACHINE_ID}
      >
        <DroidsHeader
          title={t('common:droidsView.title')}
          description={t('common:droidsView.description')}
          shared={location.shared}
          showGrouping={view.showMachines}
          byMachine={byMachine}
          width={width}
        />
      </SpinnerPausedContext.Provider>
      {view.offline ? (
        <Text color={COLORS.warning} wrap="truncate-end">
          {t('common:droidsView.offline')}
        </Text>
      ) : null}
      {filterShown ? (
        <Box flexShrink={0} marginBottom={1}>
          <SelectionBand focused={filterFocused} width={width}>
            <Text>{filterFocused ? DROIDS_LIST_POINTER : FILTER_INDENT}</Text>
            {/* DROIDS_VIEW_FILTER_ROWS budgets the filter and the gap under it. */}
            <TextInput
              width={Math.max(
                1,
                width - FILTER_INDENT.length - displayWidth(matchCountText)
              )}
              maxVisibleRows={1}
              focus={filterFocused && !dialog && !pane}
              value={filter.query}
              onChange={changeFilter}
              placeholder={
                filterFocused
                  ? t('common:droidsView.filterPlaceholder')
                  : t('common:droidsView.filterShortcut')
              }
            />
            {matchCountText ? (
              <Text color={COLORS.text.muted}>{matchCountText}</Text>
            ) : null}
          </SelectionBand>
        </Box>
      ) : null}
      <DroidsListRegion
        items={items}
        lines={windowed.lines}
        focusedIndex={cursorIndex}
        width={width}
        now={now}
        machines={view.machinesById}
        shown={location.shown}
        widest={location.widest}
        byMachine={byMachine}
        templateNames={view.templateNames}
        templateNamesPending={view.templateCatalog.loading}
        opening={view.opening}
        unseenIds={view.unseenIds}
        staleNow={staleNow}
        emptyText={
          filtering
            ? t('common:droidsView.noMatch', { query: filterText })
            : t('common:droidsView.empty')
        }
        loadingText={
          !catalogLoad.loading
            ? undefined
            : view.shownMachineCount > 1
              ? t('common:droidsView.loadingDroidsFromMachines', {
                  count: view.shownMachineCount,
                })
              : t('common:droidsView.loadingDroids')
        }
      />
      <Box
        ref={controlsRef}
        flexDirection="column"
        flexShrink={0}
        marginTop={1}
      >
        {pane ?? (
          <>
            {dialog?.kind === DroidsViewDialogKind.Stop ||
            dialog?.kind === DroidsViewDialogKind.Archive ? (
              <ConfirmInterruptView
                message={getConfirmMessage(dialog)}
                hint={null}
              />
            ) : null}
            {dialog?.kind === DroidsViewDialogKind.ForceReboot ? (
              <ConfirmInterruptView
                message={getForceRebootMessage(
                  getDroidComputerName(
                    dialog.machineId,
                    view.machinesById.get(dialog.machineId),
                    view.templateNames
                  ),
                  getListedDroidNodes(sections).filter(
                    (node) => node.droid.machineId === dialog.machineId
                  )
                )}
                hint={
                  dialog.preparing ? (
                    <Text color={COLORS.text.muted}>
                      <Spinner /> {t('common:droidsView.rebootPreparing')}
                    </Text>
                  ) : null
                }
              />
            ) : null}
            {dialog?.kind === DroidsViewDialogKind.Rename ? (
              <Box
                borderStyle="round"
                borderColor={COLORS.border}
                paddingX={1}
                flexDirection="column"
              >
                <Text>
                  {t('common:droidsView.rename', { title: dialog.title })}
                </Text>
                <TextInput
                  value={renameValue}
                  onChange={setRenameValue}
                  onSubmit={() => {
                    void submitRename(dialog);
                  }}
                  focus={!busy}
                />
              </Box>
            ) : null}
            <Box ref={pickerRef} flexDirection="column">
              {dialog?.kind === DroidsViewDialogKind.Machine ? (
                <MachinePicker
                  machines={view.machinesById}
                  entries={pickerEntries}
                  favoriteKeys={machineFavorites}
                  templateCatalog={view.templateCatalog}
                  templatesEnabled={view.templatesEnabled}
                  selectedIndex={targetPickerIndex}
                  width={width}
                  maxHeight={pickerMaxHeight}
                />
              ) : null}
              {dialog?.kind === DroidsViewDialogKind.Worktree ? (
                <WorktreePicker
                  machineName={targetMachineName}
                  folder={formatFolder(context.cwd)}
                  selectedIndex={dialog.selectedIndex}
                />
              ) : null}
              {dialog?.kind === DroidsViewDialogKind.Folder ? (
                <FolderPicker
                  key={dialog.machineId}
                  dialog={dialog}
                  machine={view.machinesById.get(dialog.machineId)}
                  maxHeight={pickerMaxHeight}
                  onTypedPathChange={(value) =>
                    setTypedPath(dialog.machineId, value)
                  }
                  onTypedPathSubmit={(value) => submitTypedPath(dialog, value)}
                />
              ) : null}
            </Box>
            <Box flexDirection="column" marginBottom={1}>
              <TargetLine
                machineName={targetMachineName}
                template={context.template !== undefined}
                folder={formatFolder(context.cwd)}
                focused={targetFocused}
                selectedChip={selectedChip}
                worktree={worktreeChip}
                changeHint={
                  composerFocused
                    ? t('common:droidsView.targetChangeHint')
                    : undefined
                }
                width={width}
              />
            </Box>
            {dialog?.kind === DroidsViewDialogKind.Model ? (
              <Box justifyContent="flex-end" width={width}>
                <InlineModelCyclePicker
                  availableModels={modelIds}
                  currentModel={model}
                  onSelect={(modelId) => {
                    const effort =
                      reasoning &&
                      getTuiModelConfig(
                        modelId
                      ).supportedReasoningEfforts?.includes(reasoning)
                        ? reasoning
                        : getModelDefaultReasoningEffort(modelId);
                    view.updateContext(
                      toNewDroidModelSettings(context, {
                        modelId,
                        reasoningEffort: effort,
                      })
                    );
                    setDialog(undefined);
                  }}
                  onCancel={() => setDialog(undefined)}
                />
              </Box>
            ) : (
              <Text>
                {renderTwoSidedTerminalRow({
                  left: [
                    textSegment(` ${statusLabels.autonomy}`, {
                      color: composerFocused
                        ? getAutonomyIndicatorColor()
                        : COLORS.text.muted,
                    }),
                  ],
                  right: [
                    textSegment(`${statusLabels.model} `, {
                      color: view.modelFallback
                        ? COLORS.warning
                        : composerFocused
                          ? COLORS.text.primary
                          : COLORS.text.muted,
                    }),
                  ],
                  width,
                })}
              </Text>
            )}
            <ChatInput
              width={width}
              terminalHeight={height}
              placeholder={t('common:droidsView.placeholder')}
              currentModel={model}
              workingDirectory={context.cwd}
              interactionMode={context.interactionMode}
              composerStore={view.composerStore}
              onDraftEdited={view.onDraftEdited}
              onEscape={leaveComposer}
              onUpArrowAtTop={focusTarget}
              // Alt/Option+S never leaves the Droids view.
              navigation={{
                openHelp: onOpenHelp,
                emptyLeft: undefined,
                droidsViewShortcut: undefined,
              }}
              inputApiRef={view.inputApiRef}
              hiddenCommands={hiddenCommands}
              skills={view.targetSlashCommands?.skills}
              customCommands={view.targetSlashCommands?.customCommands}
              commandsNotice={view.targetSlashCommands?.notice}
              searchFiles={view.targetSearchFiles}
              restoreDraftOnRejectedSubmit
              isFocused={composerFocused}
              onWarning={view.setFeedback}
              onModelCycle={openModelPicker}
              onReasoningCycle={() => {
                if (!model || reasoning === undefined) return;
                if (
                  (getTuiModelConfig(model).supportedReasoningEfforts?.length ??
                    0) <= 1
                ) {
                  return;
                }
                const next = calculateNextReasoningEffort(model, reasoning);
                view.updateContext(
                  toNewDroidModelSettings(context, { reasoningEffort: next })
                );
              }}
              onModeToggle={() =>
                view.updateContext({
                  interactionMode: specMode
                    ? DroidInteractionMode.Auto
                    : DroidInteractionMode.Spec,
                })
              }
              onAutonomyLevelCycle={() =>
                view.updateContext({
                  autonomyLevel: getNextAutonomyLevelInCycle(
                    context.autonomyLevel ?? AutonomyLevel.Off,
                    getSettingsService().getMaxAutonomyLevel()
                  ),
                })
              }
              onSubmit={handleComposerSubmit}
            />
            {footerNav ? (
              <Text>
                {renderTwoSidedTerminalRow({
                  left: [],
                  right: [
                    textSegment(`${footerNav} `, { color: COLORS.text.muted }),
                  ],
                  width,
                })}
              </Text>
            ) : null}
            {hints ? (
              <Box paddingLeft={1}>
                <StyledHelpText text={hints} />
              </Box>
            ) : null}
          </>
        )}
        {shownNoticeLines.map((line, index) => (
          <Text key={index} color={COLORS.text.muted} wrap="truncate-end">
            {` ${line}`}
          </Text>
        ))}
      </Box>
    </Box>
  );
}
