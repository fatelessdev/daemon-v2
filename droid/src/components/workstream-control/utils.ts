import { SlashCommandName } from '@factory/common/slash-commands';
import { DroidWorkingState } from '@factory/droid-sdk-core/protocol/droid';
import { assertNever } from '@factory/utils/errors';

import { REMOTE_DROID_HIDDEN_COMMANDS } from '@/commands/constants';
import { SlashBusyDispatch, SlashCommandSessionScope } from '@/commands/enums';
import { extractSlashCommandName } from '@/commands/parseCommandText';
import { commandRegistry } from '@/commands/registry';
import type {
  CommandContext,
  SlashCommandPresentation,
} from '@/commands/types';
import {
  DroidsListItemKind,
  DroidsListKeyActionKind,
  DroidsListLineKind,
  MachineHeadingAction,
} from '@/components/droids-view/enums';
import type {
  DroidsListItem,
  DroidsListLine,
  DroidsListTableColumns,
} from '@/components/droids-view/types';
import {
  errorMessage,
  getDroidMachineName,
  getDroidsListEnterAction,
  getDroidsListTableColumns,
  getDroidsListTablePullRequestAt,
  getListedDroids,
  getMachineDaemonVersionLabel,
  getMachineHeadingAction,
  safeDroidText,
  windowDroidsListLines,
} from '@/components/droids-view/utils';
import { getFooterHintsText } from '@/components/mission-control/MissionControlFooterHints';
import { dropLowestRanked } from '@/components/mission-control/utils/text';
import { MOUSE_DOUBLE_CLICK_MS } from '@/components/mouse/constants';
import { getPinnedTodoRows } from '@/components/PinnedTodoDisplay';
import type {
  LeadChatAskedQuestion,
  TranscriptKeys,
  TranscriptViewportPolicy,
  TranscriptWindow,
} from '@/components/transcript-rows/types';
import { findTranscriptRow } from '@/components/transcript-rows/utils';
import { buildUiMessages } from '@/components/useUiMessages';
import {
  WORKSTREAM_CONTROL_BANNER_ROWS,
  WORKSTREAM_CONTROL_COMPOSER_ROWS,
  WORKSTREAM_CONTROL_DRAGGED_MIN_LEAD_WIDTH,
  WORKSTREAM_CONTROL_DRAGGED_MIN_ROWS,
  WORKSTREAM_CONTROL_DRAGGED_MIN_SIDEBAR_WIDTH,
  WORKSTREAM_CONTROL_FOOTER_ROWS,
  WORKSTREAM_CONTROL_MIN_AGENTS_ROWS,
  WORKSTREAM_CONTROL_MIN_HEIGHT,
  WORKSTREAM_CONTROL_MIN_PULL_REQUEST_ROWS,
  WORKSTREAM_CONTROL_MIN_WIDTH,
  WORKSTREAM_CONTROL_PR_COLUMN_GAP,
  WORKSTREAM_CONTROL_PR_DETAILS_MIN_ROWS,
  WORKSTREAM_CONTROL_PR_MIN_TITLE_WIDTH,
  WORKSTREAM_CONTROL_PR_REFERENCE_COLUMN,
  WORKSTREAM_CONTROL_PR_TAB_MIN_LIST_ROWS,
  WORKSTREAM_CONTROL_PULL_REQUEST_ROWS,
  WORKSTREAM_CONTROL_PULL_REQUESTS_MIN_SIDEBAR_ROWS,
  WORKSTREAM_CONTROL_SECTION_HEADING_ROWS,
  WORKSTREAM_CONTROL_SESSION_LOAD_DELAY_MS,
  WORKSTREAM_CONTROL_SIDEBAR_MAX_WIDTH,
  WORKSTREAM_CONTROL_SIDEBAR_MIN_WIDTH,
  WORKSTREAM_CONTROL_SPLIT_RATIO,
  WORKSTREAM_CONTROL_TAB_BAR_ROWS,
  WORKSTREAM_CONTROL_TAB_LABEL_WIDTHS,
  WORKSTREAM_CONTROL_TOP_ROWS,
  WORKSTREAM_CONTROL_TWO_COLUMN_MIN_WIDTH,
} from '@/components/workstream-control/constants';
import {
  AnswerCardHostedKind,
  LeadComposerEscape,
  LeadQueueFitKind,
  LeadSlashCommandRoute,
  WorkstreamAgentsMouseActionKind,
  WorkstreamBorder,
  WorkstreamClickKind,
  WorkstreamControlKeyAction,
  WorkstreamFocus,
  WorkstreamLayoutKind,
  WorkstreamLeftItemKind,
  WorkstreamMouseTarget,
  WorkstreamPullRequestClickKind,
  WorkstreamRunState,
  WorkstreamSessionStatus,
  WorkstreamTabHitKind,
} from '@/components/workstream-control/enums';
import type {
  AnswerCardHosted,
  LeadQueueFit,
  PaneTabBarLayout,
  PaneTabPlacement,
  TranscriptScroll,
  WorkstreamAgentsMouseAction,
  WorkstreamAgentsScroll,
  WorkstreamBorderDrag,
  WorkstreamBorderFrame,
  WorkstreamBorderPress,
  WorkstreamBorderTarget,
  WorkstreamClick,
  WorkstreamCommandTarget,
  WorkstreamFooterHint,
  WorkstreamLayout,
  WorkstreamLeftItem,
  WorkstreamMouseHit,
  WorkstreamPaneSizes,
  WorkstreamPaneTab,
  WorkstreamParticipant,
  WorkstreamPullRequestClick,
  WorkstreamPullRequestColumns,
  WorkstreamPullRequestRow,
  WorkstreamPullRequestsScroll,
  WorkstreamPullRequestTabRows,
  WorkstreamSessionLoad,
  WorkstreamSidebarContent,
  WorkstreamSidebarRows,
  WorkstreamTabHit,
} from '@/components/workstream-control/types';
import type {
  ConfirmInterruptController,
  HistoryMessage,
  MissionRosterModel,
} from '@/hooks/types';
import { getI18n } from '@/i18n';
import {
  getKeyboardChords,
  matchKeyboardChord,
} from '@/keyboard/keyboardChords';
import type { KeyEvent } from '@/keyboard/types';
import { QUEUED_MESSAGES_RESERVE_CAP } from '@/panes/constants';
import { computeQueuedMessagesReservedRows } from '@/panes/heightBudget';
import { DROID_GROUP_ORDER } from '@/services/droids-view/constants';
import {
  collectSessionPullRequests,
  getRemoteDaemonMachineId,
  isDroidBusy,
  isDroidInTurn,
} from '@/services/droids-view/droidState';
import { DroidGroup } from '@/services/droids-view/enums';
import type { Droid, DroidGroupSection } from '@/services/droids-view/types';
import { MachineState } from '@/services/machines/enums';
import type { MachineEntry } from '@/services/machines/types';
import { MISSION_PRELOAD_LIMIT } from '@/services/mission-v2/constants';
import type { MissionRoster } from '@/services/mission-v2/types';
import type { ToolExecution } from '@/types/types';
import { displayWidth, truncateEndByDisplayWidth } from '@/utils/displayWidth';
import { isWindowsLike } from '@/utils/isWsl';
import {
  buildBusyConfirmInterruptPrompt,
  decideSlashBusyDispatch,
} from '@/utils/slashBusyPolicy';
import type { TranscriptLivenessContext } from '@/utils/types';
import { reconcileTranscriptLiveness } from '@/utils/uiProjection';

import type { TodoWriteToolInput } from '@factory/droid-core/tools/definitions/todo';

/**
 * A tab's messages as the main chat holds them, each tool call paired with
 * its result, and a call or hook its status says can no longer run settled.
 * The row that says older history is hidden is left out: its Alt+↑ hint
 * scrolls a line here.
 */
export function getWorkstreamChatItems(
  messages: readonly HistoryMessage[],
  liveness: TranscriptLivenessContext
): Array<HistoryMessage | ToolExecution> {
  return reconcileTranscriptLiveness(
    buildUiMessages(
      messages.filter((message) => message.hiddenThroughMessageId === undefined)
    ),
    liveness
  ).items;
}

/**
 * The chord that opens and closes Workstream Control in every workstream
 * session. On Windows and WSL, Ctrl+T stays the Auto/Spec mode toggle
 * (Shift+Tab is unreliable in conhost), so Ctrl+Q takes its place:
 * unbound elsewhere in the TUI, delivered as a plain control byte by conhost
 * and Windows Terminal, and free of XON/XOFF once stdin is in raw mode.
 */
export function getWorkstreamControlChord(windowsLike = isWindowsLike()) {
  const chords = getKeyboardChords();
  return windowsLike ? chords.ctrlQ : chords.ctrlT;
}

/**
 * What a key does in a workstream session: the chord toggles Workstream
 * Control, and on Windows Ctrl+T toggles the mode.
 */
export function resolveWorkstreamControlKey(
  event: KeyEvent,
  windowsLike: boolean
): WorkstreamControlKeyAction {
  if (matchKeyboardChord(event, getWorkstreamControlChord(windowsLike))) {
    return WorkstreamControlKeyAction.Toggle;
  }
  return windowsLike && matchKeyboardChord(event, 'ctrl-t')
    ? WorkstreamControlKeyAction.ModeToggle
    : WorkstreamControlKeyAction.None;
}

/**
 * Whether a participant's transcript can show, live or as a stored copy.
 * One on a computer loads live only while the computer is connected, so
 * until then, without a stored copy, the computer's state says why it
 * doesn't; a load that failed says so instead of loading forever. An
 * archived one never loads live, so without a stored copy it shows nothing.
 */
export function getWorkstreamSessionStatus({
  loaded,
  synced,
  syncing,
  failed,
  remote,
  machineState,
  archived,
}: {
  loaded: boolean;
  /** A stored copy was read. */
  synced: boolean;
  /** A stored copy is being read. */
  syncing: boolean;
  failed: boolean;
  remote: boolean;
  /** Its computer's state; undefined while the inventory doesn't list it. */
  machineState: MachineState | undefined;
  archived: boolean;
}): WorkstreamSessionStatus {
  if (loaded || synced) return WorkstreamSessionStatus.Ready;
  if (syncing) return WorkstreamSessionStatus.Loading;
  if (archived) return WorkstreamSessionStatus.Archived;
  if (remote && machineState !== MachineState.Connected) {
    switch (machineState) {
      case MachineState.Paused:
        return WorkstreamSessionStatus.Asleep;
      case MachineState.Offline:
      case MachineState.Unavailable:
      case MachineState.Deleted:
        return WorkstreamSessionStatus.Unreachable;
      default:
        return WorkstreamSessionStatus.Connecting;
    }
  }
  return failed
    ? WorkstreamSessionStatus.Failed
    : WorkstreamSessionStatus.Loading;
}

function compareLiveLoadPriority(
  left: WorkstreamParticipant,
  right: WorkstreamParticipant
): number {
  return (
    Number(right.active) - Number(left.active) ||
    right.lastActivityAt - left.lastActivityAt
  );
}

/**
 * The live loads to start now, at most `slots`. A participant loads live
 * when it works or waits, or when its computer's daemon has it opened, if
 * it is among the {@link MISSION_PRELOAD_LIMIT} latest such participants
 * (active ones first) or focused; and when it is on screen and Cloud Sync's
 * copy can't show it (`fallsBackToLive`; idle ones wait
 * {@link WORKSTREAM_CONTROL_SESSION_LOAD_DELAY_MS} first). Only on this
 * machine or a connected computer, so no load wakes one, and never one
 * already loaded, loading or failed (`isSettled`). The focused participant
 * goes first, then the active ones, latest activity first.
 */
export function planWorkstreamLiveLoads({
  participants,
  focusedId,
  slots,
  fallsBackToLive,
  isSettled,
  isConnected,
  isOpened,
}: {
  participants: readonly WorkstreamParticipant[];
  focusedId: string | null;
  slots: number;
  fallsBackToLive: (sessionId: string) => boolean;
  isSettled: (sessionId: string) => boolean;
  isConnected: (machineId: string) => boolean;
  isOpened: (sessionId: string, machineId: string) => boolean;
}): WorkstreamSessionLoad[] {
  if (slots <= 0) return [];
  const isOpenedHere = (participant: WorkstreamParticipant) => {
    const remoteMachineId = getRemoteDaemonMachineId(participant.machineId);
    return (
      remoteMachineId !== undefined &&
      isOpened(participant.sessionId, remoteMachineId)
    );
  };
  // Ranked before anything is settled, so the loads already run count too
  // and a large workstream never loads every agent in the background.
  const preloaded = new Set(
    participants
      .filter((participant) => participant.active || isOpenedHere(participant))
      .sort(compareLiveLoadPriority)
      .slice(0, MISSION_PRELOAD_LIMIT)
      .map(({ sessionId }) => sessionId)
  );
  const loads: (WorkstreamSessionLoad & WorkstreamParticipant)[] = [];
  for (const participant of participants) {
    const { sessionId, active } = participant;
    const remoteMachineId = getRemoteDaemonMachineId(participant.machineId);
    if (remoteMachineId !== undefined && !isConnected(remoteMachineId)) {
      continue;
    }
    if (isSettled(sessionId)) continue;
    const fallback = !active && fallsBackToLive(sessionId);
    const opened = isOpenedHere(participant);
    const background =
      (active || opened) &&
      (preloaded.has(sessionId) || sessionId === focusedId);
    if (!background && !fallback) continue;
    loads.push({
      ...participant,
      remoteMachineId,
      delayMs:
        fallback && !opened ? WORKSTREAM_CONTROL_SESSION_LOAD_DELAY_MS : 0,
    });
  }
  return loads
    .sort(
      (left, right) =>
        Number(right.sessionId === focusedId) -
          Number(left.sessionId === focusedId) ||
        compareLiveLoadPriority(left, right)
    )
    .slice(0, slots)
    .map(({ sessionId, remoteMachineId, delayMs }) => ({
      sessionId,
      remoteMachineId,
      delayMs,
    }));
}

/**
 * Splits the frame under the header. In two-column mode the orchestrator
 * pane takes the left of the split and the sidebar the rest: what the left
 * {@link WORKSTREAM_CONTROL_SPLIT_RATIO} of the width leaves, kept between
 * {@link WORKSTREAM_CONTROL_SIDEBAR_MIN_WIDTH} and
 * {@link WORKSTREAM_CONTROL_SIDEBAR_MAX_WIDTH} columns, or the
 * `draggedSidebarWidth` the user dragged the split to, leaving the orchestrator
 * pane {@link WORKSTREAM_CONTROL_DRAGGED_MIN_LEAD_WIDTH} and the sidebar
 * {@link WORKSTREAM_CONTROL_DRAGGED_MIN_SIDEBAR_WIDTH}. Narrower, one side
 * shows at a time, by which has the keys.
 */
export function computeWorkstreamLayout(
  width: number,
  height: number,
  draggedSidebarWidth?: number
): WorkstreamLayout {
  if (
    width < WORKSTREAM_CONTROL_MIN_WIDTH ||
    height < WORKSTREAM_CONTROL_MIN_HEIGHT
  ) {
    return { kind: WorkstreamLayoutKind.TooSmall };
  }
  const contentWidth = width - 2;
  const paneRows =
    height - WORKSTREAM_CONTROL_TOP_ROWS - WORKSTREAM_CONTROL_FOOTER_ROWS;
  if (width < WORKSTREAM_CONTROL_TWO_COLUMN_MIN_WIDTH) {
    return { kind: WorkstreamLayoutKind.Narrow, contentWidth, paneRows };
  }
  const sidebarWidth =
    draggedSidebarWidth === undefined
      ? Math.max(
          WORKSTREAM_CONTROL_SIDEBAR_MIN_WIDTH,
          Math.min(
            WORKSTREAM_CONTROL_SIDEBAR_MAX_WIDTH,
            width - Math.floor(width * WORKSTREAM_CONTROL_SPLIT_RATIO) - 2
          )
        )
      : Math.max(
          WORKSTREAM_CONTROL_DRAGGED_MIN_SIDEBAR_WIDTH,
          Math.min(
            draggedSidebarWidth,
            // The split's own column sits between the two panes.
            contentWidth - 1 - WORKSTREAM_CONTROL_DRAGGED_MIN_LEAD_WIDTH
          )
        );
  const splitColumn = width - sidebarWidth - 2;
  return {
    kind: WorkstreamLayoutKind.Wide,
    contentWidth,
    paneRows,
    splitColumn,
    leftWidth: splitColumn - 1,
    sidebarWidth,
  };
}

/**
 * The Overview's split of the sidebar's `paneRows` under its tab bar, top
 * to bottom: the agents, then, in a sidebar of at least
 * {@link WORKSTREAM_CONTROL_PULL_REQUESTS_MIN_SIDEBAR_ROWS} rows under its
 * tab bar, a rule and the pull requests. With none, the pull requests keep
 * their heading row only; otherwise they fit their `pullRequestCount` up to
 * {@link WORKSTREAM_CONTROL_PULL_REQUEST_ROWS} rows, or more while the
 * agents still fit their `agentRows`, and the agents take the rest and
 * scroll. Agents short of
 * {@link WORKSTREAM_CONTROL_MIN_AGENTS_ROWS} take rows from the pull requests.
 * While there are pull requests, the `agentsRows` the user dragged the rule
 * to hold instead, leaving each section
 * {@link WORKSTREAM_CONTROL_DRAGGED_MIN_ROWS} and the agents their
 * `errorRows` too. A tab without pull requests gives the agents every row.
 */
export function getWorkstreamSidebarRows(
  paneRows: number,
  {
    agentRows: listRows,
    errorRows,
    pullRequestCount,
  }: WorkstreamSidebarContent,
  dragged: WorkstreamPaneSizes = {}
): WorkstreamSidebarRows {
  const agentRows = listRows + errorRows;
  const contentRows = Math.max(0, paneRows - WORKSTREAM_CONTROL_TAB_BAR_ROWS);
  if (
    pullRequestCount === null ||
    contentRows < WORKSTREAM_CONTROL_PULL_REQUESTS_MIN_SIDEBAR_ROWS
  ) {
    return { agentsRows: contentRows, pullRequestRows: 0 };
  }
  const available = contentRows - 1;
  if (dragged.agentsRows !== undefined && pullRequestCount > 0) {
    const agentsRows = Math.max(
      WORKSTREAM_CONTROL_DRAGGED_MIN_ROWS + errorRows,
      Math.min(
        dragged.agentsRows,
        available - WORKSTREAM_CONTROL_DRAGGED_MIN_ROWS
      )
    );
    return { agentsRows, pullRequestRows: available - agentsRows };
  }
  let pullRequestRows =
    pullRequestCount === 0
      ? 1
      : Math.min(
          WORKSTREAM_CONTROL_SECTION_HEADING_ROWS + pullRequestCount,
          Math.max(
            WORKSTREAM_CONTROL_PULL_REQUEST_ROWS,
            available - WORKSTREAM_CONTROL_SECTION_HEADING_ROWS - agentRows
          )
        );
  let agentsRows = available - pullRequestRows;
  if (agentsRows < WORKSTREAM_CONTROL_MIN_AGENTS_ROWS) {
    const taken = Math.min(
      WORKSTREAM_CONTROL_MIN_AGENTS_ROWS - agentsRows,
      Math.max(0, pullRequestRows - WORKSTREAM_CONTROL_MIN_PULL_REQUEST_ROWS)
    );
    agentsRows += taken;
    pullRequestRows -= taken;
  }
  return { agentsRows, pullRequestRows };
}

/**
 * The PRs tab's split of the sidebar's `paneRows` under its tab bar: the
 * list fits its `count` pull requests while the details under a rule keep
 * {@link WORKSTREAM_CONTROL_PR_DETAILS_MIN_ROWS}, and keeps
 * {@link WORKSTREAM_CONTROL_PR_TAB_MIN_LIST_ROWS} of them in any case, so a
 * short sidebar folds the details before the list scrolls. The
 * `pullRequestListRows` the user dragged the rule to hold instead, leaving
 * each side {@link WORKSTREAM_CONTROL_DRAGGED_MIN_ROWS}. Without pull
 * requests, or room for details, the list takes every row.
 */
export function getWorkstreamPullRequestTabRows(
  paneRows: number,
  count: number,
  dragged: WorkstreamPaneSizes = {}
): WorkstreamPullRequestTabRows {
  const contentRows = Math.max(0, paneRows - WORKSTREAM_CONTROL_TAB_BAR_ROWS);
  const available = contentRows - 1;
  const listRows =
    dragged.pullRequestListRows === undefined
      ? Math.min(
          WORKSTREAM_CONTROL_SECTION_HEADING_ROWS + count,
          Math.max(
            WORKSTREAM_CONTROL_SECTION_HEADING_ROWS +
              WORKSTREAM_CONTROL_PR_TAB_MIN_LIST_ROWS,
            available - WORKSTREAM_CONTROL_PR_DETAILS_MIN_ROWS
          )
        )
      : Math.max(
          WORKSTREAM_CONTROL_DRAGGED_MIN_ROWS,
          Math.min(
            dragged.pullRequestListRows,
            available - WORKSTREAM_CONTROL_DRAGGED_MIN_ROWS
          )
        );
  return count === 0 || available - listRows <= 0
    ? { listRows: contentRows, detailRows: 0 }
    : { listRows, detailRows: available - listRows };
}

/**
 * The pane row of the rule between the Overview's agents and pull
 * requests, which drags only while there are pull requests to give rows to.
 */
function getDraggableSidebarRuleRow(
  sidebar: WorkstreamSidebarRows,
  pullRequestCount: number | null
): number | undefined {
  return sidebar.pullRequestRows > 0 &&
    pullRequestCount !== null &&
    pullRequestCount > 0
    ? WORKSTREAM_CONTROL_TAB_BAR_ROWS + sidebar.agentsRows
    : undefined;
}

/**
 * The border a press at a zero-based cell grabs at `sizes`: the split
 * anywhere along its column, its junctions with the header and footer
 * dividers included, else the rule between the Overview's agents and pull
 * requests, its junctions with the frame included, while the sidebar shows.
 */
export function hitTestWorkstreamBorder(
  sizes: WorkstreamPaneSizes,
  { focus, frame: { width, height, content } }: WorkstreamBorderTarget,
  column: number,
  row: number
): WorkstreamBorder | undefined {
  const layout = computeWorkstreamLayout(width, height, sizes.sidebarWidth);
  if (layout.kind === WorkstreamLayoutKind.TooSmall) return undefined;
  const paneRow = row - WORKSTREAM_CONTROL_TOP_ROWS;
  const wide = layout.kind === WorkstreamLayoutKind.Wide;
  if (
    wide &&
    column === layout.splitColumn &&
    paneRow >= -1 &&
    paneRow <= layout.paneRows
  ) {
    return WorkstreamBorder.Split;
  }
  const sidebarLeft = wide
    ? layout.splitColumn + 1
    : focus === WorkstreamFocus.Sidebar
      ? 0
      : undefined;
  if (
    sidebarLeft === undefined ||
    column < sidebarLeft ||
    column > layout.contentWidth + 1
  ) {
    return undefined;
  }
  if (content.pullRequestTabCount !== undefined) {
    const tab = getWorkstreamPullRequestTabRows(
      layout.paneRows,
      content.pullRequestTabCount,
      sizes
    );
    return tab.detailRows > 0 &&
      paneRow === WORKSTREAM_CONTROL_TAB_BAR_ROWS + tab.listRows
      ? WorkstreamBorder.PullRequestList
      : undefined;
  }
  const sidebar = getWorkstreamSidebarRows(layout.paneRows, content, sizes);
  return paneRow ===
    getDraggableSidebarRuleRow(sidebar, content.pullRequestCount)
    ? WorkstreamBorder.Agents
    : undefined;
}

/**
 * `sizes` with `border` dragged to a zero-based cell, kept within the
 * limits the layout draws, so a size remembered past a limit doesn't stick
 * to it. Unchanged sizes come back as the same object.
 */
export function dragWorkstreamBorder(
  sizes: WorkstreamPaneSizes,
  { width, height, content }: WorkstreamBorderFrame,
  { border, column, row }: WorkstreamBorderDrag
): WorkstreamPaneSizes {
  switch (border) {
    case WorkstreamBorder.Split: {
      // The sidebar width that puts the split at `column`.
      const layout = computeWorkstreamLayout(width, height, width - 2 - column);
      return layout.kind !== WorkstreamLayoutKind.Wide ||
        layout.sidebarWidth === sizes.sidebarWidth
        ? sizes
        : { ...sizes, sidebarWidth: layout.sidebarWidth };
    }
    case WorkstreamBorder.Agents: {
      const layout = computeWorkstreamLayout(width, height, sizes.sidebarWidth);
      if (layout.kind === WorkstreamLayoutKind.TooSmall) return sizes;
      const sidebar = getWorkstreamSidebarRows(layout.paneRows, content, {
        ...sizes,
        agentsRows:
          row - WORKSTREAM_CONTROL_TOP_ROWS - WORKSTREAM_CONTROL_TAB_BAR_ROWS,
      });
      return getDraggableSidebarRuleRow(sidebar, content.pullRequestCount) ===
        undefined || sidebar.agentsRows === sizes.agentsRows
        ? sizes
        : { ...sizes, agentsRows: sidebar.agentsRows };
    }
    case WorkstreamBorder.PullRequestList: {
      const layout = computeWorkstreamLayout(width, height, sizes.sidebarWidth);
      if (
        layout.kind === WorkstreamLayoutKind.TooSmall ||
        content.pullRequestTabCount === undefined
      ) {
        return sizes;
      }
      const tab = getWorkstreamPullRequestTabRows(
        layout.paneRows,
        content.pullRequestTabCount,
        {
          ...sizes,
          pullRequestListRows:
            row - WORKSTREAM_CONTROL_TOP_ROWS - WORKSTREAM_CONTROL_TAB_BAR_ROWS,
        }
      );
      return tab.detailRows === 0 || tab.listRows === sizes.pullRequestListRows
        ? sizes
        : { ...sizes, pullRequestListRows: tab.listRows };
    }
    default:
      return assertNever(border);
  }
}

/** The size each border drags. */
const WORKSTREAM_BORDER_SIZES = {
  [WorkstreamBorder.Split]: 'sidebarWidth',
  [WorkstreamBorder.Agents]: 'agentsRows',
  [WorkstreamBorder.PullRequestList]: 'pullRequestListRows',
} as const satisfies Record<WorkstreamBorder, keyof WorkstreamPaneSizes>;

/** `sizes` with what `border` sizes back to automatic. */
export function resetWorkstreamBorder(
  sizes: WorkstreamPaneSizes,
  border: WorkstreamBorder
): WorkstreamPaneSizes {
  const field = WORKSTREAM_BORDER_SIZES[border];
  if (sizes[field] === undefined) return sizes;
  const { [field]: _reset, ...rest } = sizes;
  return rest;
}

/**
 * The press on `border` at `at` ms that the next press pairs with, or
 * undefined when it is the second of a double-click, which sizes the border
 * automatically again and pairs with nothing, so a third press drags.
 */
export function pressWorkstreamBorder(
  last: WorkstreamBorderPress | undefined,
  border: WorkstreamBorder,
  at: number
): WorkstreamBorderPress | undefined {
  return last?.border === border && at - last.at < MOUSE_DOUBLE_CLICK_MS
    ? undefined
    : { border, at };
}

function getOverviewGroup(group: DroidGroup): DroidGroup {
  switch (group) {
    case DroidGroup.Unavailable:
      return DroidGroup.Ready;
    case DroidGroup.NeedsAttention:
    case DroidGroup.Working:
    case DroidGroup.Ready:
    case DroidGroup.Archived:
      return group;
    default:
      return assertNever(group);
  }
}

/**
 * Whether Workstream Control would open on `sessionId`'s own tab: the
 * orchestrator's, or an agent's the roster lists. A loaded roster that
 * leaves the agent out opens it on the orchestrator's tab instead.
 */
export function isListedInRoster(
  model: Pick<MissionRosterModel, 'roster'> | null,
  sessionId: string | null
): boolean {
  if (!model || sessionId === null) return false;
  return (
    model.roster.lead.droid.sessionId === sessionId ||
    getListedDroids(model.roster.sections).some(
      (droid) => droid.sessionId === sessionId
    )
  );
}

/**
 * The workstream waits while the orchestrator needs the user, even with its
 * turn open; otherwise it runs while anyone works, and waits while an agent
 * needs the user. The terminal row prioritizes worker attention too, since it
 * has no separate waiting count.
 */
export function getWorkstreamRunState(
  model: Pick<MissionRosterModel, 'roster' | 'counts'>,
  { prioritizeWorkerAttention = false } = {}
): WorkstreamRunState {
  const { lead } = model.roster;
  if (
    lead.group === DroidGroup.NeedsAttention ||
    (prioritizeWorkerAttention && model.counts.needsYou > 0)
  ) {
    return WorkstreamRunState.Waiting;
  }
  if (model.counts.working > 0 || isDroidBusy(lead.droid)) {
    return WorkstreamRunState.Running;
  }
  return model.counts.needsYou > 0
    ? WorkstreamRunState.Waiting
    : WorkstreamRunState.Idle;
}

/**
 * What the footer says in place of its hints: an armed exit's next step,
 * which outranks the roster's feedback, as the main chat's does.
 */
export function getWorkstreamFooterNotice(
  exitArmed: boolean,
  feedback: string | undefined
): string | undefined {
  if (exitArmed) return getI18n().t('common:process.ctrlCToExit').trim();
  return feedback === undefined ? undefined : safeDroidText(feedback);
}

/**
 * What the footer says Enter does on the sidebar's selected row, if it does
 * anything: an agent that didn't start or is archived stays unopened.
 */
export function getWorkstreamEnterHint(
  item: DroidsListItem | undefined
): string | undefined {
  if (!item) return undefined;
  const t = getI18n().t;
  const action = getDroidsListEnterAction(item);
  switch (action.kind) {
    case DroidsListKeyActionKind.Open:
      return t('common:workstreamControl.hintOpen');
    case DroidsListKeyActionKind.RevealMore:
      return t('common:workstreamControl.showMore');
    case DroidsListKeyActionKind.Activate: {
      const heading = action.item;
      const headingAction =
        heading.kind === DroidsListItemKind.MachineHeading
          ? getMachineHeadingAction(heading.machine)
          : MachineHeadingAction.Fold;
      switch (headingAction) {
        case MachineHeadingAction.Wake:
          return t('common:workstreamControl.hintWake');
        case MachineHeadingAction.Retry:
          return t('common:workstreamControl.hintRetry');
        case MachineHeadingAction.Fold:
          return heading.collapsed
            ? t('common:workstreamControl.hintUnfold')
            : t('common:workstreamControl.hintFold');
        default:
          return assertNever(headingAction);
      }
    }
    default:
      return undefined;
  }
}

/**
 * The roster's sections with unreachable agents listed among the idle ones,
 * so the Overview groups agents as waiting, working, idle and archived only.
 */
export function withIdleSectionsMerged(
  sections: readonly DroidGroupSection[]
): DroidGroupSection[] {
  return DROID_GROUP_ORDER.map((group) => ({
    group,
    nodes: sections
      .filter((section) => getOverviewGroup(section.group) === group)
      .flatMap((section) => section.nodes),
  })).filter((section) => section.nodes.length > 0);
}

/**
 * The live top-level agent listed after agent `id` in `items`, else the
 * last before it: the one the selection moves on to from `id`.
 */
export function findNextLiveAgentId(
  items: readonly DroidsListItem[],
  id: string
): string | undefined {
  const at = items.findIndex((item) => item.id === id);
  const isLive = (item: DroidsListItem) =>
    item.kind === DroidsListItemKind.Droid &&
    item.depth === 0 &&
    !item.node.droid.archived &&
    item.id !== id;
  return (
    items.find((item, index) => index > at && isLive(item)) ??
    items.findLast((item, index) => index < at && isLive(item))
  )?.id;
}

/** Counts a status heading's agents, as the Overview names them. */
export function getAgentCountLabel(count: number): string {
  return getI18n().t('common:workstreamControl.agentCount', { count });
}

/** What an agent's tab says while its transcript shows no messages, and why. */
export function getWorkstreamTranscriptStatusText(
  status: WorkstreamSessionStatus
): string {
  const t = getI18n().t;
  switch (status) {
    case WorkstreamSessionStatus.Ready:
      return t('common:workstreamControl.transcriptEmpty');
    case WorkstreamSessionStatus.Loading:
      return t('common:workstreamControl.transcriptLoading');
    case WorkstreamSessionStatus.Connecting:
      return t('common:workstreamControl.transcriptConnecting');
    case WorkstreamSessionStatus.Asleep:
      return t('common:workstreamControl.transcriptAsleep');
    case WorkstreamSessionStatus.Unreachable:
      return t('common:workstreamControl.transcriptUnreachable');
    case WorkstreamSessionStatus.Failed:
      return t('common:workstreamControl.transcriptFailed');
    case WorkstreamSessionStatus.Archived:
      return t('common:workstreamControl.transcriptArchived');
    default:
      return assertNever(status);
  }
}

/**
 * Scrolls a transcript pane so the row `key` sits on its `paneRow`, such as
 * a message's first new row under the click that expanded it; following
 * the tail when that would scroll past it.
 */
export function scrollTranscriptToRow(
  keys: TranscriptKeys,
  rows: number,
  key: string,
  paneRow: number,
  scroll: TranscriptScroll | null
): TranscriptScroll | null {
  const index = findTranscriptRow(keys, key);
  if (index < 0) return scroll;
  const bottom = Math.max(
    Math.min(rows, keys.length) - 1,
    index + rows - 1 - paneRow
  );
  const bottomKey = keys.at(bottom);
  if (bottom >= keys.length - 1 || bottomKey === undefined) return null;
  return { bottomKey };
}

/** The key of the line on each of the orchestrator chat's rows, of the `keys` shown; a short chat sits at its bottom. */
export function getLeadChatRowKeys(
  keys: readonly string[],
  chatRows: number
): (string | undefined)[] {
  const top = Math.max(0, chatRows - keys.length);
  return Array.from({ length: chatRows }, (_, row) =>
    row < top ? undefined : keys[row - top]
  );
}

/**
 * Where a slash command typed to a tab's session from the composer goes,
 * by the scope the command declares (`SlashCommandSessionScope`): the
 * session's skills and prompt commands to it as typed, since it expands
 * them itself; commands acting on a session or this app run here through
 * the chat's handlers, against the tab's session, unless a `remote`
 * session doesn't take them; /help to Workstream Control's own Help;
 * commands replacing the chat's conversation to this TUI's chat; commands
 * only the main chat runs refused; names no command here knows to it as a
 * plain message.
 * `commandText` leaves out the slash, as the command registry takes it.
 */
export function getLeadSlashCommandRoute(
  commandText: string,
  skills: readonly SlashCommandPresentation[] | undefined,
  remote: boolean
): LeadSlashCommandRoute {
  const name = extractSlashCommandName(commandText);
  if (!name) return LeadSlashCommandRoute.Text;
  if (skills?.some((skill) => skill.name.toLowerCase() === name)) {
    return LeadSlashCommandRoute.Expand;
  }
  if (remote && REMOTE_DROID_HIDDEN_COMMANDS.includes(name)) {
    return LeadSlashCommandRoute.Unavailable;
  }
  if (commandRegistry.hasDeferredPromptResolver(commandText)) {
    return LeadSlashCommandRoute.Expand;
  }
  const command = commandRegistry.getCommand(name)?.command;
  if (command === undefined) return LeadSlashCommandRoute.Text;
  switch (command.sessionScope) {
    case SlashCommandSessionScope.Session:
      return LeadSlashCommandRoute.Session;
    case SlashCommandSessionScope.App:
      // The chat's command list would close Workstream Control and its tabs,
      // and lists commands tabs refuse.
      return command.name === SlashCommandName.Help
        ? LeadSlashCommandRoute.Help
        : LeadSlashCommandRoute.Session;
    case SlashCommandSessionScope.Conversation:
      return LeadSlashCommandRoute.Chat;
    case SlashCommandSessionScope.MainChat:
      return LeadSlashCommandRoute.Unavailable;
    case SlashCommandSessionScope.Prompt:
    case undefined:
      return LeadSlashCommandRoute.Expand;
    default:
      return assertNever(command.sessionScope);
  }
}

/**
 * Commands that leave Workstream Control for another screen, or open a
 * picker or form that leaves it once done, as a /tree branch and the skill
 * /create-skill starts open in the main chat.
 */
const WORKSTREAM_LEAVING_COMMANDS: readonly string[] = [
  SlashCommandName.CreateSkill,
  SlashCommandName.Missions,
  SlashCommandName.Resume,
  SlashCommandName.Sessions,
  SlashCommandName.Tree,
  SlashCommandName.Workstreams,
];

/**
 * Whether a command `route` sends on closes Workstream Control where the
 * chat may leave the workstream, which ends every tab's draft: those it hands
 * to the chat, and the ones that open another screen or a picker that
 * leaves for one.
 */
export function leavesWorkstreamControl(
  commandText: string,
  route: LeadSlashCommandRoute
): boolean {
  if (route === LeadSlashCommandRoute.Chat) return true;
  if (route !== LeadSlashCommandRoute.Session) return false;
  const name = commandRegistry.getCommand(
    extractSlashCommandName(commandText) ?? ''
  )?.command.name;
  return name !== undefined && WORKSTREAM_LEAVING_COMMANDS.includes(name);
}

/**
 * Why the composer refuses a command `getLeadSlashCommandRoute` leaves
 * unavailable. `commandText` leaves out the slash.
 */
export function getLeadCommandUnavailableNotice(
  commandText: string,
  remote: boolean
): string {
  const name = extractSlashCommandName(commandText) ?? '';
  const { t } = getI18n();
  if (
    name === SlashCommandName.RewindConversation &&
    !(remote && REMOTE_DROID_HIDDEN_COMMANDS.includes(name))
  ) {
    return t('common:workstreamControl.rewindUnavailable', { command: name });
  }
  if (name === SlashCommandName.Handoff) {
    return t('common:workstreamControl.handoffUnavailable');
  }
  return t('common:workstreamControl.commandUnavailable', { command: name });
}

/**
 * How a command acting on a tab's session dispatches while the session
 * works, by the chat's busy policy. /archive is exempt: its own
 * confirmation offers to stop the session first. `commandText` leaves out
 * the slash.
 */
export function getLeadSessionCommandDispatch(
  commandText: string,
  session: { busy: boolean; compacting: boolean }
): SlashBusyDispatch {
  const command = commandRegistry.getCommand(commandText)?.command;
  if (command?.name === SlashCommandName.Archive) {
    return SlashBusyDispatch.RunNow;
  }
  return decideSlashBusyDispatch({
    command,
    hasArgs: /\S\s+\S/.test(commandText.trim()),
    isAgentRunning: session.busy || session.compacting,
    isCompacting: session.compacting,
  });
}

/**
 * Runs a command acting on a tab's session. One the chat's busy policy has
 * stop the session first waits behind the chat's confirmation, whose accept
 * stops the tab's session rather than the chat's, and tells `run` the user
 * agreed to stop it. A decline, or a stop that fails, hands the draft back.
 * `run` resolves false when the command refused.
 */
export async function runLeadSessionCommand(
  text: string,
  target: Pick<
    WorkstreamCommandTarget,
    'confirmInterrupt' | 'setInput' | 'notice' | 'stop' | 'title'
  >,
  confirmInterrupt: Pick<ConfirmInterruptController, 'request'>,
  run: (busyInterruptConfirmed?: boolean) => Promise<boolean>
): Promise<boolean> {
  if (!target.confirmInterrupt) return await run();
  const trimmedText = text.trim();
  const command = commandRegistry.getCommand(trimmedText.slice(1))?.command;
  let stopped = false;
  confirmInterrupt.request(
    async () => {
      if (stopped) await run(true);
    },
    {
      prompt: command && buildBusyConfirmInterruptPrompt(command),
      onDecline: () => target.setInput(trimmedText),
      canInterrupt: target.confirmInterrupt.canInterrupt,
      interrupt: async () => {
        try {
          await target.stop();
          stopped = true;
        } catch (error) {
          // The notice stays on the draft it finds, so the draft goes first.
          target.setInput(trimmedText);
          target.notice(
            getI18n().t('common:droidsView.stopFailed', {
              title: target.title,
              error: errorMessage(error),
            })
          );
        }
      },
    }
  );
  return true;
}

/**
 * /compact's confirmation on a tab's session: compacts now once the user
 * agreed to stop the session for it, else asks in `openPane`'s pane.
 */
export function getLeadCompactConfirmation(
  target: Pick<WorkstreamCommandTarget, 'compact' | 'prepareCompact'>,
  openPane: (instructions: string | undefined) => void
): NonNullable<CommandContext['showCompactConfirmation']> {
  return (instructions, options) => {
    if (options?.skipConfirm) {
      target.compact(instructions);
      return;
    }
    target.prepareCompact(instructions);
    openPane(instructions);
  };
}

/** The commands the composer's menu leaves out: those it can't run. */
export function getLeadHiddenCommands(
  skills: readonly SlashCommandPresentation[] | undefined,
  remote: boolean
): string[] {
  return commandRegistry
    .getCommands()
    .map(({ command }) => command.name)
    .filter(
      (name) =>
        getLeadSlashCommandRoute(name, skills, remote) ===
        LeadSlashCommandRoute.Unavailable
    );
}

/**
 * An item's left tab key, `task:TASK-34` or `file:docs/plan.md`, which no
 * session id, the key of a chat's tab, takes the form of.
 */
export function getLeftItemKey({ kind, id }: WorkstreamLeftItem): string {
  return `${kind}:${id}`;
}

/** The item a left tab key names; undefined for a chat's tab. */
export function parseLeftItemKey(key: string): WorkstreamLeftItem | undefined {
  const kind = Object.values(WorkstreamLeftItemKind).find((candidate) =>
    key.startsWith(`${candidate}:`)
  );
  return kind ? { kind, id: key.slice(kind.length + 1) } : undefined;
}

/** An item's tab label: a task's id, or a file's name after ≡. */
export function describeLeftItem({
  kind,
  id,
}: WorkstreamLeftItem): Pick<WorkstreamPaneTab, 'icon' | 'label'> {
  switch (kind) {
    case WorkstreamLeftItemKind.Task:
      return { label: id };
    case WorkstreamLeftItemKind.File:
      return { icon: '≡', label: id.slice(id.lastIndexOf('/') + 1) };
    default:
      return assertNever(kind);
  }
}

/** A tab's columns with `label` in place of its own, a column of padding either side. */
function getPaneTabWidth(tab: WorkstreamPaneTab, label: string): number {
  return (
    2 +
    (tab.icon ? displayWidth(tab.icon) + 1 : 0) +
    displayWidth(label) +
    (tab.count ? 1 + displayWidth(String(tab.count.value)) : 0) +
    (tab.dot ? 2 : 0) +
    (tab.closable ? 2 : 0)
  );
}

/**
 * Where a tab bar `width` columns wide draws its tabs, a column apart, from
 * the column after its first, with `note` at its right. The first tab stays
 * pinned at the left. The rest shorten their labels to
 * {@link WORKSTREAM_CONTROL_TAB_LABEL_WIDTHS} in turn until they fit, then
 * scroll to keep the active tab shown, a ‹ after the pinned tab and a › at
 * the right edge standing for those hidden either side, each stepping to
 * the hidden tab next to it. Where even the active tab beside the pinned
 * one overruns, their labels shorten further. Columns count from the first
 * tab's.
 */
export function layoutPaneTabs({
  width,
  tabs,
  activeKey,
  note,
}: {
  width: number;
  tabs: readonly WorkstreamPaneTab[];
  activeKey: string;
  note?: string;
}): PaneTabBarLayout {
  const pinned = tabs[0];
  if (!pinned) return { tabs: [] };
  const room = width - 2 - (note ? displayWidth(note) + 2 : 0);
  const last = tabs.length - 1;
  let labelWidth = Number.POSITIVE_INFINITY;
  // Columns a label gives up beyond `labelWidth`, by tab index.
  const cuts = new Map<number, number>();
  const labelOf = (index: number) => {
    const label = tabs[index]?.label ?? '';
    const capped =
      index === 0 ? label : truncateEndByDisplayWidth(label, labelWidth);
    const cut = cuts.get(index);
    return cut === undefined
      ? capped
      : truncateEndByDisplayWidth(
          capped,
          Math.max(1, displayWidth(capped) - cut)
        );
  };
  const widthOf = (index: number) => {
    const tab = tabs[index];
    return tab ? getPaneTabWidth(tab, labelOf(index)) : 0;
  };
  const span = (start: number, end: number) => {
    let columns = widthOf(0);
    for (let index = start; index <= end; index++)
      columns += 1 + widthOf(index);
    return columns + (start > 1 ? 2 : 0) + (end < last ? 2 : 0);
  };
  for (const cap of [
    Number.POSITIVE_INFINITY,
    ...WORKSTREAM_CONTROL_TAB_LABEL_WIDTHS,
  ]) {
    labelWidth = cap;
    if (span(1, last) <= room) break;
  }
  let start = 1;
  let end = last;
  if (last > 0 && span(start, end) > room) {
    const active = Math.max(
      1,
      tabs.findIndex((tab) => tab.key === activeKey)
    );
    while (start < active && span(start, active) > room) start++;
    end = active;
  }
  // Beside the pinned tab alone, the active tab can still overrun a narrow
  // bar: its label gives up the difference, then the pinned tab's.
  for (const index of end > 0 ? [end, 0] : [0]) {
    const overrun = span(start, end) - room;
    if (overrun <= 0) break;
    cuts.set(index, overrun);
  }
  while (end < last && span(start, end + 1) <= room) end++;
  const placed: PaneTabPlacement[] = [
    { tab: pinned, label: labelOf(0), column: 0, width: widthOf(0) },
  ];
  let column = widthOf(0);
  const previousTab = start > 1 ? tabs[start - 1] : undefined;
  const previous = previousTab && { column: column + 1, key: previousTab.key };
  if (previous) column += 2;
  for (let index = start; index <= end; index++) {
    const tab = tabs[index];
    if (!tab) continue;
    column += 1;
    placed.push({ tab, label: labelOf(index), column, width: widthOf(index) });
    column += widthOf(index);
  }
  const nextTab = end < last ? tabs[end + 1] : undefined;
  return {
    tabs: placed,
    previous,
    next: nextTab && { column: room - 1, key: nextTab.key },
  };
}

/**
 * What a click at `column` of a tab row laid out as `layout` does: the ×
 * and the space before it close a closable tab, the rest of a tab shows it,
 * and ‹ and › show the hidden tab next to them.
 */
export function hitTestPaneTabs(
  layout: PaneTabBarLayout,
  column: number
): WorkstreamTabHit {
  const step = [layout.previous, layout.next].find(
    (marker) => marker?.column === column
  );
  if (step) {
    return {
      kind: WorkstreamTabHitKind.Show,
      key: step.key,
      columns: { start: column, end: column },
    };
  }
  const placed = layout.tabs.find(
    (candidate) =>
      column >= candidate.column && column < candidate.column + candidate.width
  );
  if (!placed) return { kind: WorkstreamTabHitKind.None };
  const closeColumn = placed.column + placed.width - 2;
  const closes =
    placed.tab.closable && column >= closeColumn - 1 && column <= closeColumn;
  return closes
    ? {
        kind: WorkstreamTabHitKind.Close,
        key: placed.tab.key,
        columns: { start: closeColumn - 1, end: closeColumn },
      }
    : {
        kind: WorkstreamTabHitKind.Show,
        key: placed.tab.key,
        columns: {
          start: placed.column,
          end: placed.column + placed.width - 1,
        },
      };
}

/** A question set the agent goes on without, rather than waiting on it. */
export function isQueuedAskUserRequest(request: {
  blocking?: boolean;
}): boolean {
  return request.blocking === false;
}

/**
 * The question a hosted AskUser form shows, and the call that asked it;
 * none on its review step.
 */
export function getAnswerCardAskedQuestion(
  hosted: AnswerCardHosted
): LeadChatAskedQuestion | undefined {
  const asked =
    hosted.kind === AnswerCardHostedKind.AskUser
      ? { call: hosted.request, state: hosted.state }
      : hosted.kind === AnswerCardHostedKind.QueuedSets ||
          hosted.kind === AnswerCardHostedKind.QueuedAskUser
        ? { call: hosted.set, state: hosted.state }
        : undefined;
  const question = asked?.call.questions.at(asked.state.questionIndex);
  return asked && question && { toolCallId: asked.call.toolCallId, question };
}

/**
 * Which pane a mouse report at a zero-based cell lands on, by the same
 * geometry {@link computeWorkstreamLayout} draws: the orchestrator pane left
 * of the split, its chat under its tab bar, the row under the chat that
 * counts newer rows, and its composer at the bottom; the sidebar right of
 * it, its tabs, then under their rule the agents, then a rule and the pull requests. Narrower,
 * the side `focus` names fills the frame. The PRs tab has its list, then a
 * rule and the details. `row` counts from a list's or the details' first
 * row, and `column` from the pane's text, which pads one column. The left
 * pane's chat starts `chatTop` rows down, under an agent's details.
 */
export function hitTestWorkstreamOverview(
  layout: WorkstreamLayout,
  {
    focus,
    sidebar,
    chatTop,
    chatRows,
    composerRows,
    pullRequestTab,
  }: {
    focus: WorkstreamFocus;
    sidebar: WorkstreamSidebarRows;
    chatTop: number;
    chatRows: number;
    composerRows: number;
    /** On the PRs tab, its split, which replaces `sidebar`'s. */
    pullRequestTab?: WorkstreamPullRequestTabRows;
  },
  column: number,
  row: number
): WorkstreamMouseHit {
  const none = { target: WorkstreamMouseTarget.None, row: 0 };
  if (layout.kind === WorkstreamLayoutKind.TooSmall) return none;
  if (column < 1 || column > layout.contentWidth) return none;
  const paneRow = row - WORKSTREAM_CONTROL_TOP_ROWS;
  if (paneRow < 0 || paneRow >= layout.paneRows) return none;
  const wide = layout.kind === WorkstreamLayoutKind.Wide;
  if (wide && column === layout.splitColumn) return none;
  const onLeft = wide
    ? column < layout.splitColumn
    : focus === WorkstreamFocus.Composer;
  if (onLeft) {
    const width = (wide ? layout.leftWidth : layout.contentWidth) - 2;
    // Rows of the pane from `top`, whose text starts after the pad column.
    const paneHit = (target: WorkstreamMouseTarget, top: number) => ({
      target,
      row: paneRow - top,
      column: column - 2,
      origin: { column: 2, row: WORKSTREAM_CONTROL_TOP_ROWS + top },
      width,
    });
    const composerTop = layout.paneRows - composerRows;
    if (paneRow >= composerTop) {
      return paneHit(WorkstreamMouseTarget.Composer, composerTop);
    }
    if (paneRow === 0) return paneHit(WorkstreamMouseTarget.LeftTabs, 0);
    const chatRow = paneRow - chatTop;
    // The row under the chat, which counts the rows below a scrolled chat.
    if (chatRow === chatRows) {
      return paneHit(WorkstreamMouseTarget.LeadChatNewer, paneRow);
    }
    return chatRow >= 0 && chatRow < chatRows
      ? paneHit(WorkstreamMouseTarget.LeadChat, chatTop)
      : { target: WorkstreamMouseTarget.Orchestrator, row: 0 };
  }
  const sidebarStart = wide ? layout.splitColumn + 2 : 2;
  const sidebarWidth = (wide ? layout.sidebarWidth : layout.contentWidth) - 2;
  // Rows of the sidebar from `top`, whose text starts after the pad column.
  const sidebarPaneHit = (target: WorkstreamMouseTarget, top: number) => ({
    target,
    row: paneRow - top,
    column: column - sidebarStart,
    origin: { column: sidebarStart, row: WORKSTREAM_CONTROL_TOP_ROWS + top },
    width: sidebarWidth,
  });
  if (paneRow === 0)
    return sidebarPaneHit(WorkstreamMouseTarget.SidebarTabs, 0);
  const sidebarHit = { target: WorkstreamMouseTarget.Sidebar, row: 0 };
  const listHit = (target: WorkstreamMouseTarget, top: number, rows: number) =>
    paneRow >= top && paneRow < top + rows
      ? {
          target,
          row: paneRow - top - WORKSTREAM_CONTROL_SECTION_HEADING_ROWS,
          column: column - sidebarStart,
          origin: {
            column: sidebarStart,
            row:
              WORKSTREAM_CONTROL_TOP_ROWS +
              top +
              WORKSTREAM_CONTROL_SECTION_HEADING_ROWS,
          },
          width: sidebarWidth,
        }
      : undefined;
  const agentsTop = WORKSTREAM_CONTROL_TAB_BAR_ROWS;
  if (pullRequestTab) {
    const detailsTop = agentsTop + pullRequestTab.listRows + 1;
    return (
      listHit(
        WorkstreamMouseTarget.PullRequests,
        agentsTop,
        pullRequestTab.listRows
      ) ??
      (paneRow >= detailsTop && paneRow < detailsTop + pullRequestTab.detailRows
        ? sidebarPaneHit(WorkstreamMouseTarget.PullRequestDetails, detailsTop)
        : sidebarHit)
    );
  }
  return (
    listHit(WorkstreamMouseTarget.Agents, agentsTop, sidebar.agentsRows) ??
    (sidebar.pullRequestRows > 0
      ? listHit(
          WorkstreamMouseTarget.PullRequests,
          agentsTop + sidebar.agentsRows + 1,
          sidebar.pullRequestRows
        )
      : undefined) ??
    sidebarHit
  );
}

/** Whether a hit lands on the sidebar's panels, which scroll under the wheel. */
export function isWorkstreamSidebarTarget(
  target: WorkstreamMouseTarget
): boolean {
  switch (target) {
    case WorkstreamMouseTarget.Sidebar:
    case WorkstreamMouseTarget.SidebarTabs:
    case WorkstreamMouseTarget.Agents:
    case WorkstreamMouseTarget.PullRequests:
    case WorkstreamMouseTarget.PullRequestDetails:
      return true;
    default:
      return false;
  }
}

/**
 * What Esc does in the orchestrator's composer. It stops only a running
 * turn, as its banner offers: a tool call waiting on the user is answered
 * instead, and a stop already under way needs no second one. Otherwise an
 * empty draft hands the keys to the sidebar.
 */
export function resolveLeadComposerEscape(
  droid: Droid,
  draftEmpty: boolean
): LeadComposerEscape {
  if (
    isDroidInTurn(droid) &&
    !droid.stopping &&
    droid.workingState !== DroidWorkingState.WaitingForToolConfirmation
  ) {
    return LeadComposerEscape.StopTurn;
  }
  return draftEmpty ? LeadComposerEscape.FocusSidebar : LeadComposerEscape.None;
}

/**
 * How many todos the orchestrator's composer pins in `rows`, up to `cap`,
 * sharing them with an input that keeps its frame and a line, and the rows
 * that plan takes: none while it doesn't fit or has nothing left to do.
 */
function fitLeadComposerPlan(
  rows: number,
  todos: TodoWriteToolInput,
  cap: number
): { maxVisibleRows: number; rows: number } {
  const available = rows - WORKSTREAM_CONTROL_COMPOSER_ROWS;
  for (let shown = cap; shown > 0; shown--) {
    const planRows = getPinnedTodoRows(todos, shown);
    if (planRows <= available) return { maxVisibleRows: shown, rows: planRows };
  }
  return { maxVisibleRows: 0, rows: 0 };
}

/**
 * How the orchestrator's composer shows its queue in `rows`, sharing them
 * with an input that keeps its frame and a line: each group's entries, as
 * many as fit up to {@link QUEUED_MESSAGES_RESERVE_CAP}, else one row
 * counting them, else nothing. Under review, as many as fit up to every
 * entry, the list windowing them around the selection.
 */
export function fitLeadComposerQueue(
  rows: number,
  counts: { steeringCount: number; queuedCount: number },
  reviewing = false
): LeadQueueFit {
  if (counts.steeringCount + counts.queuedCount === 0) {
    return { kind: LeadQueueFitKind.Hidden, rows: 0 };
  }
  const available = rows - WORKSTREAM_CONTROL_COMPOSER_ROWS;
  const largestCap = reviewing
    ? Math.max(counts.steeringCount, counts.queuedCount)
    : QUEUED_MESSAGES_RESERVE_CAP;
  for (let cap = largestCap; cap > 0; cap--) {
    const listRows = computeQueuedMessagesReservedRows({
      ...counts,
      maxVisibleRows: cap,
    });
    if (listRows <= available) {
      return {
        kind: LeadQueueFitKind.List,
        maxVisibleItems: cap,
        rows: listRows,
      };
    }
  }
  return available >= 1
    ? { kind: LeadQueueFitKind.Summary, rows: 1 }
    : { kind: LeadQueueFitKind.Hidden, rows: 0 };
}

/**
 * How the orchestrator's composer shares `rows` between its banner, its
 * queue, a plan and an input that keeps its frame and a line, after
 * `fixedRows` for a notice and the status row. The plan draws first but
 * comes last in the budget: the banner and the queue, at its full item cap,
 * take their rows as they would with no plan, and the plan takes only what
 * is left, so neither ever shows less for it. The banner gives way first,
 * to keep the input whole.
 */
export function fitLeadComposerRows(
  rows: number,
  parts: {
    fixedRows: number;
    banner: boolean;
    queueCounts: { steeringCount: number; queuedCount: number };
    reviewing: boolean;
    plan?: { todos: TodoWriteToolInput; cap: number };
  }
): {
  bannerRows: number;
  queue: LeadQueueFit;
  plan: { maxVisibleRows: number; rows: number };
} {
  const free = rows - parts.fixedRows;
  const bannerRows =
    parts.banner &&
    free - WORKSTREAM_CONTROL_BANNER_ROWS >= WORKSTREAM_CONTROL_COMPOSER_ROWS
      ? WORKSTREAM_CONTROL_BANNER_ROWS
      : 0;
  const queue = fitLeadComposerQueue(
    free - bannerRows,
    parts.queueCounts,
    parts.reviewing
  );
  const plan = parts.plan
    ? fitLeadComposerPlan(
        free - bannerRows - queue.rows,
        parts.plan.todos,
        parts.plan.cap
      )
    : { maxVisibleRows: 0, rows: 0 };
  return { bannerRows, queue, plan };
}

/**
 * A pull request row's title, state and diff column widths in `width`, after
 * its state glyph and number, with a gap before each column. Short of room
 * for {@link WORKSTREAM_CONTROL_PR_MIN_TITLE_WIDTH} title columns, the diff
 * counts go first, then the state.
 */
export function fitWorkstreamPullRequestColumns(
  width: number,
  widths: Omit<WorkstreamPullRequestColumns, 'title'> & { reference: number }
): WorkstreamPullRequestColumns {
  const gapped = (columns: number) =>
    columns > 0 ? WORKSTREAM_CONTROL_PR_COLUMN_GAP + columns : 0;
  const diff =
    widths.additions > 0 ? widths.additions + 1 + widths.deletions : 0;
  const titleWidth = (status: number, shownDiff: number) =>
    width -
    WORKSTREAM_CONTROL_PR_REFERENCE_COLUMN -
    widths.reference -
    WORKSTREAM_CONTROL_PR_COLUMN_GAP -
    gapped(status) -
    gapped(shownDiff);
  const keepsDiff =
    titleWidth(widths.status, diff) >= WORKSTREAM_CONTROL_PR_MIN_TITLE_WIDTH;
  const status =
    keepsDiff ||
    titleWidth(widths.status, 0) >= WORKSTREAM_CONTROL_PR_MIN_TITLE_WIDTH
      ? widths.status
      : 0;
  return {
    title: Math.max(1, titleWidth(status, keepsDiff ? diff : 0)),
    status,
    additions: keepsDiff ? widths.additions : 0,
    deletions: keepsDiff ? widths.deletions : 0,
  };
}

/**
 * The footer hints that fit `width` columns as the footer draws them,
 * after a leading space and between separators.
 */
export function fitFooterHints(
  hints: readonly WorkstreamFooterHint[],
  width: number
): WorkstreamFooterHint[] {
  return dropLowestRanked(
    hints,
    (kept) => displayWidth(getFooterHintsText(kept)) <= width
  );
}

/**
 * The lead's machine as the header names it, on every workstream, local
 * ones included. Empty until the machine inventory lists it, rather than its
 * raw id or a placeholder.
 */
export function getLeadMachineName(
  machineId: string,
  machine: MachineEntry | undefined,
  templateNames: ReadonlyMap<string, string> | undefined
): string {
  return machine ? getDroidMachineName(machineId, machine, templateNames) : '';
}

/** The roster's agent names as one string, which a rename changes. */
export function getRosterAgentNamesKey(
  agents: MissionRosterModel['listedAgents']
): string {
  return [...agents]
    .map(([sessionId, agent]) => `${sessionId}\u0000${agent.title ?? ''}`)
    .join('\u0001');
}

/** The item under a click on the `row`th of `shownRows` shown from `offset`. */
function getClickedListItem<T>(
  items: readonly T[],
  offset: number,
  shownRows: number,
  row: number
): T | undefined {
  return row >= 0 && row < shownRows ? items[offset + row] : undefined;
}

/**
 * What a click on the pull request list does: on a row's number it opens
 * the pull request, elsewhere on the row it only highlights it.
 */
export function resolveWorkstreamPullRequestClick({
  row,
  column,
  pullRequests,
  offset,
  listRows,
}: {
  /** The click's row under the section heading. */
  row: number;
  /** The click's column within the rows. */
  column: number;
  pullRequests: readonly WorkstreamPullRequestRow[];
  offset: number;
  listRows: number;
}): WorkstreamPullRequestClick {
  const clicked = getClickedListItem(pullRequests, offset, listRows, row);
  if (!clicked) return { kind: WorkstreamPullRequestClickKind.None };
  const onNumber =
    column >= WORKSTREAM_CONTROL_PR_REFERENCE_COLUMN &&
    column <
      WORKSTREAM_CONTROL_PR_REFERENCE_COLUMN + displayWidth(clicked.reference);
  return {
    kind: onNumber
      ? WorkstreamPullRequestClickKind.Open
      : WorkstreamPullRequestClickKind.Highlight,
    url: clicked.pullRequest.url,
  };
}

/**
 * The PRs tab's selected row: the one at the first of `selectedUrls` still
 * in the list, else the one now at `fallbackIndex`.
 */
export function resolveWorkstreamPullRequestSelection(
  pullRequests: readonly WorkstreamPullRequestRow[],
  selectedUrls: readonly (string | undefined)[],
  fallbackIndex: number
): number {
  for (const url of selectedUrls) {
    if (url === undefined) continue;
    const index = pullRequests.findIndex((row) => row.pullRequest.url === url);
    if (index >= 0) return index;
  }
  return Math.min(Math.max(0, fallbackIndex), pullRequests.length - 1);
}

/**
 * The session each pull request shows under, by URL, as
 * {@link collectSessionPullRequests} places it: the agent or the
 * orchestrator whose tab the PRs tab's `a` opens. A session the roster no
 * longer lists, or lists as archived, owns none.
 */
export function getWorkstreamPullRequestOwners(
  roster: Pick<MissionRoster, 'lead' | 'sections' | 'pullRequestSessions'>
): Map<string, string> {
  const listed = new Set([
    roster.lead.droid.sessionId,
    ...getListedDroids(roster.sections)
      .filter((droid) => !droid.archived)
      .map((droid) => droid.sessionId),
  ]);
  const owners = new Map<string, string>();
  for (const { pullRequest, session } of collectSessionPullRequests(
    roster.pullRequestSessions
  )) {
    if (listed.has(session.sessionId)) {
      owners.set(pullRequest.url, session.sessionId);
    }
  }
  return owners;
}

/**
 * Whether a click does more than move the focus, select an agent or
 * highlight a pull request: where it does, hovering shows a pointing hand.
 */
export function doesWorkstreamClickAct(click: WorkstreamClick): boolean {
  switch (click.kind) {
    case WorkstreamClickKind.None:
      return false;
    case WorkstreamClickKind.Agent:
      return click.action.kind !== DroidsListKeyActionKind.Unhandled;
    case WorkstreamClickKind.PullRequest:
    case WorkstreamClickKind.PullRequestsTabRow:
      return click.open;
    case WorkstreamClickKind.Tab:
      return click.close || !click.shown;
    case WorkstreamClickKind.SidebarTab:
      return !click.shown;
    case WorkstreamClickKind.PullRequestDetail:
    case WorkstreamClickKind.ShowWaiting:
    case WorkstreamClickKind.AgentPullRequest:
    case WorkstreamClickKind.Link:
    case WorkstreamClickKind.PullRequestReference:
    case WorkstreamClickKind.Fold:
    case WorkstreamClickKind.JumpNewest:
    case WorkstreamClickKind.Prompt:
      return true;
    default:
      return assertNever(click);
  }
}

/** A list's first shown row, kept where `rows` of `length` still fill the pane. */
export function clampListOffset(
  offset: number,
  length: number,
  rows: number
): number {
  return Math.min(Math.max(0, offset), Math.max(0, length - rows));
}

/**
 * The PRs tab's first shown row: where the wheel or a page key left it
 * while the pull request selected then stays selected, else the one that
 * keeps the selection in view, moved as little as it takes from
 * `previousOffset`.
 */
export function windowWorkstreamPullRequests({
  count,
  selectedIndex,
  selectedUrl,
  rows,
  previousOffset,
  scroll,
}: {
  count: number;
  selectedIndex: number;
  selectedUrl: string | undefined;
  /** The rows the list shows at once. */
  rows: number;
  previousOffset: number;
  scroll: WorkstreamPullRequestsScroll | null;
}): number {
  if (scroll !== null && scroll.selectedUrl === selectedUrl) {
    return clampListOffset(scroll.offset, count, rows);
  }
  const offset = clampListOffset(previousOffset, count, rows);
  if (selectedIndex < 0) return offset;
  if (selectedIndex < offset) return selectedIndex;
  if (selectedIndex >= offset + rows) {
    return clampListOffset(selectedIndex - rows + 1, count, rows);
  }
  return offset;
}

/**
 * The agents list rows shown: where the wheel left them while the agent
 * selected then stays selected, else the window that keeps the selection in
 * view, moved as little as it takes.
 */
export function windowWorkstreamAgents(
  lines: readonly DroidsListLine[],
  items: readonly DroidsListItem[],
  selectedIndex: number,
  rows: number,
  previousOffset: number,
  scroll: WorkstreamAgentsScroll | null
): { offset: number; lines: DroidsListLine[] } {
  if (scroll === null || scroll.selectedId !== items[selectedIndex]?.id) {
    return windowDroidsListLines(lines, selectedIndex, rows, previousOffset);
  }
  const offset = clampListOffset(scroll.offset, lines.length, rows);
  return { offset, lines: lines.slice(offset, offset + rows) };
}

/**
 * The agents table's columns in a sidebar `width` wide, its pull request
 * column as wide as the widest label an agent shows.
 */
export function getWorkstreamAgentsColumns(
  model: MissionRosterModel,
  width: number,
  shown: { machine: boolean; credits: boolean }
): DroidsListTableColumns {
  const droids = getListedDroids(model.roster.sections);
  return getDroidsListTableColumns(
    Math.max(1, width - 2),
    shown,
    droids.reduce(
      (widest, droid) =>
        Math.max(widest, displayWidth(droid.pullRequest?.label ?? '')),
      0
    ),
    droids.reduce(
      (widest, droid) =>
        Math.max(
          widest,
          displayWidth(
            getMachineDaemonVersionLabel(
              model.machinesById.get(droid.machineId)?.daemonVersion
            ) ?? ''
          )
        ),
      0
    )
  );
}

/**
 * What a mouse report on the agents list does. The wheel only scrolls the
 * list, so the selection stays put even once the selected row scrolls out
 * of view. A click selects a row and does what Enter does there, or on an
 * agent's pull request opens it instead.
 */
export function resolveWorkstreamAgentsMouse({
  wheel,
  click,
  row,
  column,
  window,
  lineCount,
  rows,
  items,
  selectedIndex,
  columns,
}: {
  /** Rows the wheel moves the list up (negative: down). */
  wheel: number;
  click: boolean;
  /** The report's row under the section heading. */
  row: number;
  /** The report's column within the rows. */
  column: number;
  window: { offset: number; lines: readonly DroidsListLine[] };
  lineCount: number;
  rows: number;
  items: readonly DroidsListItem[];
  selectedIndex: number;
  columns: DroidsListTableColumns;
}): WorkstreamAgentsMouseAction {
  if (wheel !== 0) {
    return {
      kind: WorkstreamAgentsMouseActionKind.Scroll,
      scroll: {
        offset: clampListOffset(window.offset - wheel, lineCount, rows),
        selectedId: items[selectedIndex]?.id,
      },
    };
  }
  const line = click ? window.lines[row] : undefined;
  if (!line || line.kind === DroidsListLineKind.Gap) {
    return { kind: WorkstreamAgentsMouseActionKind.None };
  }
  const hit =
    line.kind === DroidsListLineKind.Droid
      ? getDroidsListTablePullRequestAt(items[line.itemIndex], columns, column)
      : null;
  return hit
    ? {
        kind: WorkstreamAgentsMouseActionKind.OpenPullRequest,
        index: line.itemIndex,
        url: hit.pullRequest.url,
        columns: hit.columns,
      }
    : { kind: WorkstreamAgentsMouseActionKind.Activate, index: line.itemIndex };
}

/**
 * The rows a transcript pane shows: the last `rows` while it follows the
 * tail, else the `rows` ending at the row it was scrolled back to. One whose
 * row is gone (the pane rewrapped) follows the tail again.
 */
export function windowTranscript(
  keys: TranscriptKeys,
  rows: number,
  scroll: TranscriptScroll | null
): TranscriptWindow {
  const bottom =
    scroll === null ? -1 : findTranscriptRow(keys, scroll.bottomKey);
  if (bottom < 0) {
    return { start: Math.max(0, keys.length - rows), end: keys.length };
  }
  const end = Math.max(bottom + 1, Math.min(rows, keys.length));
  return { start: Math.max(0, end - rows), end };
}

/**
 * The rows the orchestrator chat draws in, of the `rows` its pane has for
 * it. The detailed transcript has no row under the chat, so while it is
 * scrolled back with rows below that `rows` would not reach, it gives its
 * last row to the count of them.
 */
export function getLeadChatWindowRows(
  keys: TranscriptKeys,
  rows: number,
  scroll: TranscriptScroll | null,
  transcript: boolean
): number {
  if (!transcript || scroll === null || rows <= 1) return rows;
  return windowTranscript(keys, rows, scroll).end < keys.length
    ? rows - 1
    : rows;
}

/**
 * Places a scroll of the orchestrator chat, which `place` works out for a
 * window of some rows, for the window it will draw in: one that leaves the
 * tail of the detailed transcript has a row fewer (see
 * {@link getLeadChatWindowRows}).
 */
export function placeLeadChatScroll(
  place: (windowRows: number) => TranscriptScroll | null,
  rows: number,
  transcript: boolean
): TranscriptScroll | null {
  const scroll = place(rows);
  return scroll === null || !transcript || rows <= 1 ? scroll : place(rows - 1);
}

/**
 * Moves a transcript pane `delta` rows back (negative: forward). Reaching the
 * tail follows it again; the top stops at the oldest row.
 */
export function scrollTranscript(
  keys: TranscriptKeys,
  rows: number,
  scroll: TranscriptScroll | null,
  delta: number
): TranscriptScroll | null {
  const { end } = windowTranscript(keys, rows, scroll);
  const next = Math.max(Math.min(rows, keys.length), end - delta);
  const bottomKey = keys.at(next - 1);
  if (next >= keys.length || bottomKey === undefined) return null;
  // The same scroll back, held at the top, renders nothing new.
  return scroll?.bottomKey === bottomKey ? scroll : { bottomKey };
}

/**
 * How a Workstream Control chat scrolls: by the row on its bottom line, in
 * the window {@link getLeadChatWindowRows} gives the chat, or with
 * `transcript` the detailed transcript.
 */
function createLeadChatViewportPolicy(
  transcript: boolean
): TranscriptViewportPolicy<TranscriptScroll> {
  return {
    getWindow: (keys, rows, scroll) => {
      const lines = getLeadChatWindowRows(keys, rows, scroll, transcript);
      return { ...windowTranscript(keys, lines, scroll), lines };
    },
    scroll: (keys, rows, scroll, delta) =>
      placeLeadChatScroll(
        (lines) => scrollTranscript(keys, lines, scroll, delta),
        rows,
        transcript
      ),
    scrollToRow: (keys, rows, key, line, scroll) =>
      placeLeadChatScroll(
        (lines) => scrollTranscriptToRow(keys, lines, key, line, scroll),
        rows,
        transcript
      ),
    keyOf: (scroll) => scroll.bottomKey,
  };
}

export const leadChatViewportPolicy = createLeadChatViewportPolicy(false);
export const leadTranscriptViewportPolicy = createLeadChatViewportPolicy(true);
