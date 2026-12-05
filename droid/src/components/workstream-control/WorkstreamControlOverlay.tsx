import { Box, Text } from 'ink';
import {
  forwardRef,
  useCallback,
  useContext,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from 'react';

import {
  JsonRpcRequestError,
  RequestFailureKind,
  classifyRequestFailure,
  isReviewableQueuedMessageKind,
} from '@factory/daemon-sdk';
import { useSessionIsIdle } from '@factory/daemon-sdk/messages';
import { toTurnState } from '@factory/droid-sdk-core/protocol/droid';
import { logException, logWarn } from '@factory/logging';
import { assertNever } from '@factory/utils/errors';

import { hasExpandableDiff } from '@/agent/tool-confirmation';
import { compactionFailureNotice } from '@/commands/compact';
import { COLORS } from '@/components/chat/themedColors';
import { getComposerFrameInset } from '@/components/chat/viewportBudget';
import {
  createMouseTargetHoverTracker,
  getPressableMouseTargetHit,
  pressMouseTarget,
} from '@/components/common/useMouseTarget';
import {
  DroidsListGrouping,
  DroidsListItemKind,
  DroidsListLineKind,
} from '@/components/droids-view/enums';
import type { DroidsListActionHandlers } from '@/components/droids-view/types';
import {
  applyDroidsListAction,
  buildDroidsListLines,
  getDroidComputerName,
  getDroidsListEnterAction,
  getDroidsViewHintKey,
  getDroidTemplateName,
  getDroidTitle,
  getListedDroids,
  getMachineDaemonVersionLabel,
  resolveDroidsListKey,
  resolveDroidsListSelection,
  safeDroidText,
  withGroupCollapsed,
} from '@/components/droids-view/utils';
import type { LeadChatToolRowCache } from '@/components/fullscreen-chat/types';
import {
  createLeadChatToolRowCache,
  finishLeadChatToolRowBuild,
  getMainChatToolGrouping,
} from '@/components/fullscreen-chat/utils';
import { applyPendingPermissionToolInputs } from '@/components/MessageList';
import { MC_COLORS } from '@/components/mission-control/constants';
import { FrameContentRow } from '@/components/mission-control/FrameContentRow';
import { FramedState } from '@/components/mission-control/FramedState';
import { HLine } from '@/components/mission-control/HLine';
import { MissionControlFooterHints } from '@/components/mission-control/MissionControlFooterHints';
import type { CompactTranscriptRowCache } from '@/components/mission-control/types';
import { buildCompactTranscriptRows } from '@/components/mission-control/views/CompactTranscriptEntries';
import { ComposerNavigationAction } from '@/components/mission-roster/enums';
import { MissionRosterDialogView } from '@/components/mission-roster/MissionRosterDialogView';
import type {
  MissionLeadSettings,
  MissionRosterDialog,
} from '@/components/mission-roster/types';
import {
  buildMissionRosterAgentItems,
  countFittedMissionRosterDialogRows,
  getChatInputNavigation,
  getComposerNavigation,
  getMissionRosterDialogHint,
  handleMissionRosterDialogKey,
  isRosterRoot,
  nextOrchestratorModelSettings,
  showsMissionRosterMachines,
} from '@/components/mission-roster/utils';
import { MouseSelectionAreaKind } from '@/components/mouse/enums';
import type {
  MouseFrame,
  MouseHover,
  MouseHoverCell,
  MouseHoverTarget,
  MouseSelectionArea,
  MouseSelectionAreas,
  MouseWheel,
} from '@/components/mouse/types';
import { MenuWheelPassThroughContext } from '@/components/mouse/useMenuWheel';
import { useMouseClick } from '@/components/mouse/useMouseClick';
import {
  MousePointerHover,
  useMouseHover,
} from '@/components/mouse/useMouseHover';
import {
  copyMouseSelection,
  MouseSelectionRedraw,
  useMouseCopyNotice,
  useMouseSelection,
} from '@/components/mouse/useMouseSelection';
import {
  createMouseHover,
  findFrameText,
  getFrameLinkAt,
  getFramePullRequestReferenceAt,
  getWheelRows,
} from '@/components/mouse/utils';
import { ManagerPanesContext } from '@/components/panes/ManagerPanesContext';
import { ModelSelectorPaneContext } from '@/components/panes/ModelSelectorPane';
import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import type { ModelSelectorPaneWiring } from '@/components/panes/types';
import {
  countShownPullRequests,
  groupShownPullRequestRows,
} from '@/components/pull-requests/utils';
import {
  getMissionAgentToolSummary,
  MissionToolsMissionContext,
} from '@/components/tools/implementations/MissionAgentTools';
import type { MissionToolsMission } from '@/components/tools/implementations/types';
import {
  LeadChatMode,
  LeadChatSourceKind,
} from '@/components/transcript-rows/enums';
import type {
  LeadChatAskedQuestion,
  LeadChatDrawnRowsHandler,
  LeadChatMeasureCache,
  TranscriptFolds,
} from '@/components/transcript-rows/types';
import {
  handleTranscriptKey,
  useTranscriptViewport,
} from '@/components/transcript-rows/useTranscriptViewport';
import {
  buildLeadChatUnits,
  ctrlOOpensLevel,
  cycleTranscriptFolds,
  findLeadChatUserMessage,
  getCachedToolRows,
  getLeadChatNewerLabel,
  getLeadChatRowCopy,
  getOpenTranscriptFolds,
  getTranscriptOpenIds,
} from '@/components/transcript-rows/utils';
import {
  WORKSTREAM_CONTROL_AGENT_DETAILS_ROWS,
  WORKSTREAM_CONTROL_BANNER_ROWS,
  WORKSTREAM_CONTROL_COMPOSER_ROWS,
  WORKSTREAM_CONTROL_HEADER_ROW,
  WORKSTREAM_CONTROL_HINT_TAB_NAME_WIDTH,
  WORKSTREAM_CONTROL_MIN_HEIGHT,
  WORKSTREAM_CONTROL_MIN_WIDTH,
  WORKSTREAM_CONTROL_PULL_REQUEST_FIELDS,
  WORKSTREAM_CONTROL_SECTION_HEADING_ROWS,
  WORKSTREAM_CONTROL_TAB_BAR_ROWS,
  WORKSTREAM_CONTROL_TOP_ROWS,
} from '@/components/workstream-control/constants';
import {
  AnswerCardHostedKind,
  AnswerCardKind,
  LeadComposerEscape,
  LeftTabCloseResult,
  WorkstreamAgentsMouseActionKind,
  WorkstreamBorder,
  WorkstreamClickKind,
  WorkstreamFocus,
  WorkstreamLayoutKind,
  WorkstreamMouseTarget,
  WorkstreamPullRequestClickKind,
  WorkstreamPullRequestDetailActionKind,
  WorkstreamPullRequestReadGroup,
  WorkstreamPullRequestSection,
  WorkstreamSidebarTab,
  WorkstreamTabHitKind,
} from '@/components/workstream-control/enums';
import {
  getPullRequestDetailsFingerprint,
  getPullRequestFilesRevision,
  layoutWorkstreamPullRequestDetails,
  resolvePullRequestDetailsClick,
  sameDetailsRow,
} from '@/components/workstream-control/pullRequestDetails';
import {
  PullRequestDetailsPane,
  PullRequestDetailsReader,
  usePullRequestDetails,
} from '@/components/workstream-control/PullRequestDetailsPane';
import type {
  LeadChatBanner,
  LeadComposerCommands,
  LeadComposerOrchestrator,
  WorkstreamAgentsScroll,
  WorkstreamClick,
  WorkstreamControlOverlayProps,
  WorkstreamControlOverlayRef,
  WorkstreamFooterHint,
  WorkstreamMouseHit,
  WorkstreamPaneTarget,
  WorkstreamPullRequestRow,
  WorkstreamPullRequestsScroll,
} from '@/components/workstream-control/types';
import { useAnswerCard } from '@/components/workstream-control/useAnswerCard';
import { useWorkstreamLeftTabs } from '@/components/workstream-control/useWorkstreamLeftTabs';
import { useWorkstreamPaneSizes } from '@/components/workstream-control/useWorkstreamPaneSizes';
import { useWorkstreamTranscripts } from '@/components/workstream-control/useWorkstreamSession';
import {
  clampListOffset,
  computeWorkstreamLayout,
  doesWorkstreamClickAct,
  findNextLiveAgentId,
  fitFooterHints,
  getAnswerCardAskedQuestion,
  getLeadChatRowKeys,
  getLeadMachineName,
  getRosterAgentNamesKey,
  getWorkstreamAgentsColumns,
  getWorkstreamChatItems,
  getWorkstreamControlChord,
  getWorkstreamEnterHint,
  getWorkstreamFooterNotice,
  getWorkstreamPullRequestOwners,
  getWorkstreamPullRequestTabRows,
  getWorkstreamRunState,
  getWorkstreamSidebarRows,
  getWorkstreamTranscriptStatusText,
  hitTestPaneTabs,
  hitTestWorkstreamBorder,
  hitTestWorkstreamOverview,
  isQueuedAskUserRequest,
  isWorkstreamSidebarTarget,
  layoutPaneTabs,
  leadChatViewportPolicy,
  leadTranscriptViewportPolicy,
  resolveLeadComposerEscape,
  resolveWorkstreamAgentsMouse,
  resolveWorkstreamPullRequestClick,
  resolveWorkstreamPullRequestSelection,
  windowWorkstreamAgents,
  windowWorkstreamPullRequests,
  withIdleSectionsMerged,
} from '@/components/workstream-control/utils';
import {
  AgentsTable,
  AgentTabDetails,
  LeadChatPane,
  PaneTabBar,
  PullRequestsPane,
  VerticalRule,
  WorkstreamHeader,
} from '@/components/workstream-control/WorkstreamPanes';
import {
  WorkstreamOlderLiveReader,
  WorkstreamSessionLoader,
  WorkstreamSyncedReader,
} from '@/components/workstream-control/WorkstreamSessionLoader';
import { KeypressLayer } from '@/contexts/enums';
import {
  KeypressContext,
  useKeypressProvider,
  usePromptInputFresh,
  useTextFieldWatch,
} from '@/contexts/KeypressProvider';
import type { KeypressHandlerResult } from '@/contexts/types';
import { AgentStatusState } from '@/hooks/enums';
import {
  useKeypressHandler,
  useMouseHandler,
} from '@/hooks/useKeypressHandler';
import { useMountEffect } from '@/hooks/useMountEffect';
import { usePermissionTranscriptSnapshots } from '@/hooks/usePermissionTranscriptSnapshots';
import { usePullRequestRows } from '@/hooks/usePullRequestRows';
import { useSessionQueuedMessages } from '@/hooks/useSessionQueuedMessages';
import {
  useLoadedSessionSettings,
  useSessionAvailableModels,
} from '@/hooks/useSessionSettings';
import { mapWorkingState } from '@/hooks/useSessionWorkingState';
import { useStableDroidRanks } from '@/hooks/useStableDroidRanks';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { getI18n } from '@/i18n';
import {
  KeyEventKind,
  MouseAction,
  MouseButton,
  NamedKey,
} from '@/keyboard/enums';
import {
  formatChordLabelForKeyHint,
  getKeyboardChords,
  matchKeyboardChord,
} from '@/keyboard/keyboardChords';
import {
  isCtrlLetter,
  isKey,
  isPasteKeyEvent,
  plainChar,
} from '@/keyboard/keyEventMatcher';
import type { KeyEvent, MouseEvent } from '@/keyboard/types';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { stopDroid } from '@/services/droids-view/droidActions';
import {
  getPendingDroidPrompts,
  getRemoteDaemonMachineId,
  isDroidInTurn,
} from '@/services/droids-view/droidState';
import { DroidGroup } from '@/services/droids-view/enums';
import type { DroidNode } from '@/services/droids-view/types';
import { getHistoryService } from '@/services/HistoryService';
import {
  getSettingsService,
  subscribeToSettingsAndFlags,
} from '@/services/SettingsService';
import { TuiCopySurface } from '@/telemetry/enums';
import { hasChatDraftAttachments } from '@/utils/chatDraftAttachments';
import { LOCAL_SESSION_MODELS } from '@/utils/constants';
import { truncateEndByDisplayWidth } from '@/utils/displayWidth';
import { PointerShape } from '@/utils/enums';
import {
  canUseMouseReporting,
  holdMouseReporting,
} from '@/utils/interactiveTerminalState';
import { getRemoteSessionModelSource } from '@/utils/modelUtils';
import { openBrowser } from '@/utils/openBrowser';
import { getStatusBannerHint } from '@/utils/statusBannerHint';
import { canViewTokenUsage } from '@/utils/tokenUsageVisibility';
import {
  TranscriptShellSearchDialectContext,
  TranscriptWorkingDirectoryContext,
} from '@/utils/transcriptView';
import { resolveTuiSpinnerStatusBanner } from '@/utils/tuiSpinner/status';

import type { TokenUsage } from '@factory/common/session/settings';

const chords = getKeyboardChords();
const COMPOSER_FRAME_INSET = getComposerFrameInset();

const SIDEBAR_TABS = Object.values(WorkstreamSidebarTab);

/** The PRs tab's key that folds or opens each section of its details. */
const PULL_REQUEST_FOLD_KEYS = new Map([
  ['c', WorkstreamPullRequestSection.Checks],
  ['r', WorkstreamPullRequestSection.Reviews],
  ['f', WorkstreamPullRequestSection.Files],
]);

/**
 * Workstream Control's Overview: on the left the user's chat with the
 * orchestrator and a tab for each agent they opened, each with a composer
 * messaging its session; on the right a sidebar whose Overview tab lists the
 * roster's agents by what they need from the user over their pull requests,
 * and whose Agents tab lists the agents alone, to group, stop, rename and
 * archive them. It shows on the alternate screen Ctrl+T (Ctrl+Q on Windows)
 * opens from any workstream session. Tab walks the tabs of both panes.
 * Narrower than two columns, the side that has the keys fills the frame.
 */
/**
 * Changes an agent's settings on its machine; feedback says why when it
 * fails, as the orchestrator's do through the roster.
 */
async function saveAgentSettings(
  sessionId: string,
  change: MissionLeadSettings,
  setFeedback: (feedback: string | undefined) => void
): Promise<void> {
  setFeedback(undefined);
  try {
    await getTuiDaemonAdapter().updateSessionSettings({ sessionId, ...change });
  } catch (error) {
    // A daemon rejection says why, such as the organization's model policy.
    const reason =
      error instanceof JsonRpcRequestError ? error.error.message.trim() : '';
    setFeedback(reason || getI18n().t('common:missionSettings.saveFailed'));
  }
}

export const WorkstreamControlOverlay = forwardRef<
  WorkstreamControlOverlayRef,
  WorkstreamControlOverlayProps
>(function WorkstreamControlOverlay(
  {
    roster,
    width,
    exitArmed,
    pane,
    onPreemptPane,
    onSessionCommand,
    onChatCommand,
    onOpenDroidsView,
    initialTabSessionId,
    onOpenHelp,
    covered = false,
    onScreenPrompts,
    confirmationDraftFor,
    routeHandBack,
    keepHandedBackDraft,
    keepTabDraft,
    heldTabs,
    keptTabsRef,
  },
  ref
) {
  const t = getI18n().t;
  const { model, list, updateList } = roster;
  const { height } = useTerminalDimensions();
  const leadId = model.roster.lead.droid.sessionId;
  const {
    paneSizes,
    draggedBorder,
    dragStartSizes,
    handleBorderMouse,
    endDrag,
    forgetPress,
  } = useWorkstreamPaneSizes(leadId);
  const layout = computeWorkstreamLayout(width, height, paneSizes.sidebarWidth);
  const wide = layout.kind === WorkstreamLayoutKind.Wide;
  const tooSmall = layout.kind === WorkstreamLayoutKind.TooSmall;
  // Too small, the panes take no mouse reports, so a drag's release would
  // never arrive: the drag ends where the pointer last left its border.
  if (tooSmall && draggedBorder) {
    endDrag();
  }

  useMountEffect(model.holdMachines);
  // The roster shows a dialog left open here once Workstream Control closes.
  const { setDialog } = roster;
  useMountEffect(() => () => setDialog(undefined));
  useMountEffect(model.holdPreviews);
  useMountEffect(model.holdPullRequests);
  const pullRequests = usePullRequestRows(
    model.pullRequestStatus,
    model.roster.pullRequestSessions,
    { includeSettled: true, fields: WORKSTREAM_CONTROL_PULL_REQUEST_FIELDS }
  );
  const shownPullRequests = useMemo(
    (): WorkstreamPullRequestRow[] =>
      groupShownPullRequestRows(pullRequests.rows).flatMap((group) =>
        group.pullRequests.map((row) => ({ ...row, groupKind: group.kind }))
      ),
    [pullRequests.rows]
  );
  // A click highlights a pull request apart from the agent selection, while
  // its row is in the list.
  const [clickedPullRequestUrl, setHighlightedPullRequestUrl] =
    useState<string>();
  const highlightedPullRequestUrl = shownPullRequests.some(
    (row) => row.pullRequest.url === clickedPullRequestUrl
  )
    ? clickedPullRequestUrl
    : undefined;
  const [sidebarTab, setSidebarTab] = useState(WorkstreamSidebarTab.Overview);
  const agentsTab = sidebarTab === WorkstreamSidebarTab.Agents;
  const pullRequestsTab = sidebarTab === WorkstreamSidebarTab.PullRequests;
  // The PRs tab selects a pull request by URL: the one picked, else the one
  // it showed selected last, before any was picked or once the picked one
  // leaves the list, so a read that reorders the list under it keeps it;
  // else the one now in its place. Until the tab shows, that is the first.
  const [pickedPullRequestUrl, setPickedPullRequestUrl] = useState<string>();
  const pullRequestFallbackRef = useRef(0);
  const shownPullRequestUrlRef = useRef<string | undefined>(undefined);
  // Each read of the roster makes new rows; the selected one stays the same
  // object while what its details read of it does, so they don't lay out
  // again.
  const selectedPullRequestRef = useRef<WorkstreamPullRequestRow | undefined>(
    undefined
  );
  const selectedPullRequestIndex = resolveWorkstreamPullRequestSelection(
    shownPullRequests,
    [pickedPullRequestUrl, shownPullRequestUrlRef.current],
    pullRequestFallbackRef.current
  );
  pullRequestFallbackRef.current = Math.max(0, selectedPullRequestIndex);
  const shownSelectedPullRequest = shownPullRequests[selectedPullRequestIndex];
  const selectedPullRequest =
    shownSelectedPullRequest &&
    selectedPullRequestRef.current &&
    sameDetailsRow(selectedPullRequestRef.current, shownSelectedPullRequest)
      ? selectedPullRequestRef.current
      : shownSelectedPullRequest;
  selectedPullRequestRef.current = selectedPullRequest;
  const selectedPullRequestUrl = selectedPullRequest?.pullRequest.url;
  shownPullRequestUrlRef.current = pullRequestsTab
    ? selectedPullRequestUrl
    : undefined;

  const { sections: rosterSections, compare: compareDroids } =
    useStableDroidRanks(model.roster.sections, model.loaded);
  const sections = useMemo(
    () => withIdleSectionsMerged(rosterSections),
    [rosterSections]
  );
  const [machineGrouping, setMachineGrouping] = useState(false);
  const showMachines = useMemo(
    () => showsMissionRosterMachines({ roster: model.roster }),
    [model.roster]
  );
  const byMachine = agentsTab && machineGrouping && showMachines;
  const headingOrderRef = useRef<readonly string[]>([]);
  const items = useMemo(() => {
    // The roster shares this list, so the grouping here, by status unless the
    // Agents tab groups by machine, never changes the roster's.
    const grouped = {
      ...list,
      grouping: byMachine
        ? DroidsListGrouping.Machine
        : DroidsListGrouping.Status,
    };
    const built = buildMissionRosterAgentItems(model, sections, grouped, {
      headingOrder: headingOrderRef.current,
      compare: compareDroids,
    });
    headingOrderRef.current = built.headingOrder;
    return built.items;
  }, [model, sections, list, compareDroids, byMachine]);

  const lead = model.roster.lead;
  // The roster selects the lead when it opens; the lead has no row here, so
  // until the user picks an agent the one whose tab first shows is selected,
  // else the first one listed: the first waiting on them, else the first
  // working, else the first.
  const initialSessionId = initialTabSessionId ?? roster.currentSessionId;
  const pickedId =
    list.selectedId !== leadId
      ? list.selectedId
      : (
          items.find(
            (item) =>
              item.kind === DroidsListItemKind.Droid &&
              item.node.droid.sessionId === initialSessionId
          ) ?? items.find((item) => item.kind === DroidsListItemKind.Droid)
        )?.id;
  const selectionFallbackRef = useRef(0);
  const selectedIndex = resolveDroidsListSelection(
    items,
    sections,
    pickedId,
    selectionFallbackRef.current
  );
  selectionFallbackRef.current = Math.max(0, selectedIndex);
  // A selected heading focuses the first agent under it; a "Show more" row
  // ending the list, the agent above it.
  const focusedItem =
    items
      .slice(Math.max(0, selectedIndex))
      .find((item) => item.kind === DroidsListItemKind.Droid) ??
    items
      .slice(0, Math.max(0, selectedIndex))
      .findLast((item) => item.kind === DroidsListItemKind.Droid);
  const focusedNode =
    focusedItem?.kind === DroidsListItemKind.Droid
      ? focusedItem.node
      : undefined;
  const selectedItem = items[selectedIndex];
  // The agent the Agents tab's actions take: the selected row's, never one
  // under a selected heading, nor a Task subagent nested under an agent.
  const selectedAgent =
    selectedItem?.kind === DroidsListItemKind.Droid &&
    isRosterRoot(selectedItem.node)
      ? selectedItem.node
      : undefined;

  const [focus, setFocus] = useState(WorkstreamFocus.Composer);
  // An open pane takes the keys and the orchestrator's side, over the
  // detailed transcript too, which comes back when it closes.
  const paneOpen = pane !== undefined;
  // An open command pane acts on the orchestrator, so a prompt the
  // orchestrator blocks on takes its place as it arrives; one opened while
  // a prompt waits stays, and agents' prompts leave it open.
  const preemptRef = useRef({ leadId, onPreemptPane });
  preemptRef.current = { leadId, onPreemptPane };
  useMountEffect(() => {
    const ssm = getTuiDaemonAdapter().getSessionStateManager();
    // A permission is announced again as more sessions may answer it, and as
    // a reload restores it, so the prompts already waiting count as seen.
    const announced = new Set(
      getPendingDroidPrompts(ssm, preemptRef.current.leadId).map(
        ({ request }) => request.requestId
      )
    );
    const arrived = ({ requestId }: { requestId: string }) => {
      const current = preemptRef.current;
      if (
        announced.has(requestId) ||
        !getPendingDroidPrompts(ssm, current.leadId).some(
          ({ request }) => request.requestId === requestId
        )
      ) {
        return;
      }
      announced.add(requestId);
      current.onPreemptPane();
    };
    return ssm.subscribeToPromptEvents({
      onPermissionRequested: arrived,
      // A queued question set doesn't block the orchestrator.
      onAskUserRequested: (request) => {
        if (!isQueuedAskUserRequest(request)) arrived(request);
      },
      onPickOptionsRequested: arrived,
    });
  });
  // The detailed transcript, open on the card's question when it opened,
  // which it keeps as the card moves on.
  const [transcriptOn, setTranscript] = useState<{
    asked: LeadChatAskedQuestion | undefined;
  }>();
  const transcript = transcriptOn !== undefined && !paneOpen;
  const composerFocused = focus === WorkstreamFocus.Composer;
  // Narrow, the side with the keys fills the frame. A roster dialog, drawn
  // under the agents, has them while it's open, even one a tab's command
  // opened from the composer.
  const sidebarHasKeys =
    !paneOpen && (!composerFocused || roster.dialog !== undefined);
  const showsLead = wide || !sidebarHasKeys;
  const showsSidebar = wide || sidebarHasKeys;
  // The composer's rows as its layout measures them, its banner, status row
  // and queue included, and the tab whose composer they measure.
  const [composerMeasure, setComposerMeasure] = useState<{
    rows: number;
    tabKey: string | undefined;
  }>({ rows: WORKSTREAM_CONTROL_COMPOSER_ROWS + 1, tabKey: undefined });
  const composerRows = composerMeasure.rows;

  // Only this full-screen surface takes the mouse; everywhere else the
  // terminal keeps native selection and scrollback. Hovering a target tints
  // what a click on it acts on, and where the terminal shows pointer shapes,
  // the shape says what a click or drag does there.
  const [mouseOn] = useState(canUseMouseReporting);
  // The last frame's cells, which the pull request numbers a click or hover
  // finds are read from.
  const frameRef = useRef<MouseFrame>(undefined);
  useMountEffect(() => {
    if (!mouseOn) return undefined;
    return holdMouseReporting();
  });
  const [pullRequestOffset, setPullRequestOffset] = useState(0);
  const pullRequestsTabOffsetRef = useRef(0);
  const [pullRequestsScroll, setPullRequestsScroll] =
    useState<WorkstreamPullRequestsScroll | null>(null);
  // The PRs tab's details as scrolled, while the pull request they were
  // scrolled on stays selected.
  const [detailsScroll, setDetailsScroll] = useState<{
    url: string | undefined;
    rows: number;
  }>({ url: undefined, rows: 0 });
  // The details' sections the user folded or opened, by section.
  const [pullRequestFolds, setPullRequestFolds] = useState<
    Partial<Record<WorkstreamPullRequestSection, boolean>>
  >({});
  const agentsOffsetRef = useRef(0);
  const [agentsScroll, setAgentsScroll] =
    useState<WorkstreamAgentsScroll | null>(null);
  // Selecting brings the selection back into view, even an agent the wheel
  // scrolled away from and back to.
  const select = (index: number) => {
    setAgentsScroll(null);
    const item = items[index];
    if (item) {
      updateList((previous) => ({ ...previous, selectedId: item.id }));
    }
  };

  // A tab that shows leaves the detailed transcript, and the sidebar
  // selects its agent. Opened from an agent's chat, the agent's tab shows.
  const leftTabs = useWorkstreamLeftTabs({
    model,
    heldTabs,
    initialSessionId,
    chatSessionId: roster.currentSessionId,
    routeHandBack,
    keepHandedBackDraft,
    keepTabDraft,
    keptTabsRef,
    onShow: (key) => {
      setTranscript(undefined);
      const index = items.findIndex(
        (item) =>
          item.kind === DroidsListItemKind.Droid &&
          item.node.droid.sessionId === key
      );
      if (index >= 0) select(index);
    },
  });
  const {
    node: tabNode,
    item: shownItem,
    activeKey: activeTabKey,
    chatView: tabChatView,
    setChatView: setTabChatView,
    draft,
    draftEmpty,
    draftUntouched,
    unsentDraft,
    hasUnsentDraft,
    clearDraft,
    composerApiRef,
  } = leftTabs;
  const chatShown = showsLead && !shownItem;
  const composerShown = chatShown && !transcript;
  const composerActive = composerFocused && composerShown;
  // The Droids view can leave the workstream, which ends every tab's draft, so
  // it opens only while none has one.
  const canOpenDroidsView = !unsentDraft && onOpenDroidsView !== undefined;
  // As from the chat, without its roster pane or background tasks to reach.
  const composerNavigation = getComposerNavigation({
    canOpenRoster: false,
    droidsViewEnabled: canOpenDroidsView,
    canOpenDroidsView,
  });
  const tabDroid = (tabNode ?? lead).droid;
  // The tab's agent can run in another folder than this TUI.
  const tabWorkingDirectory = tabDroid.cwd ?? undefined;
  const tabNote = transcript
    ? t('common:workstreamControl.transcript')
    : undefined;

  const transcripts = useWorkstreamTranscripts({
    model,
    focusedNode: tabNode,
    selectedSessionId: focusedNode?.droid.sessionId,
    // An agent's live session loads once there is something to send it.
    composerSessionId:
      composerActive && (!tabNode || !draftEmpty) ? tabDroid.sessionId : null,
    keptTabsRef,
  });
  const leadView = transcripts.lead;
  const chatView = tabNode ? transcripts.focused : leadView;
  // Desktop totals the lead, every agent and the archived ones.
  const participantUsage = useMemo(() => {
    const listed = new Map<string, Partial<TokenUsage> | null | undefined>([
      [
        leadId,
        // The lead's record carries credits alone, never token counts.
        model.listedLeadCredits === undefined
          ? undefined
          : { factoryCredits: model.listedLeadCredits },
      ],
    ]);
    // Root rows only: the Task subagents nested under them aren't agents.
    for (const { nodes } of model.roster.sections) {
      for (const { droid } of nodes) listed.set(droid.sessionId, undefined);
    }
    for (const [sessionId, agent] of model.listedAgents) {
      listed.set(sessionId, agent.usage);
    }
    return listed;
  }, [
    leadId,
    model.roster.sections,
    model.listedAgents,
    model.listedLeadCredits,
  ]);

  const contentWidth =
    layout.kind === WorkstreamLayoutKind.TooSmall ? 0 : layout.contentWidth;
  const paneRows =
    layout.kind === WorkstreamLayoutKind.TooSmall ? 0 : layout.paneRows;
  const leadWidth = wide ? layout.leftWidth : contentWidth;
  const sidebarWidth = wide ? layout.sidebarWidth : contentWidth;
  const leftTabLayout = useMemo(
    () =>
      layoutPaneTabs({
        width: leadWidth,
        tabs: leftTabs.tabs,
        activeKey: activeTabKey,
        note: tabNote,
      }),
    [leadWidth, leftTabs.tabs, activeTabKey, tabNote]
  );
  // Archived agents are done, so the Agents tab counts the others.
  const agentCount =
    model.counts.needsYou + model.counts.working + model.counts.ready;
  const agentsWaiting = model.counts.needsYou > 0;
  // Uncounted until the first read places the open ones.
  const pullRequestBadgeCount = useMemo(
    () => countShownPullRequests(pullRequests.rows),
    [pullRequests.rows]
  );
  const sidebarTabLayout = useMemo(
    () =>
      layoutPaneTabs({
        width: sidebarWidth,
        tabs: [
          {
            key: WorkstreamSidebarTab.Overview,
            label: t('common:workstreamControl.tabOverview'),
          },
          {
            key: WorkstreamSidebarTab.Agents,
            label: t('common:workstreamControl.tabAgents'),
            count: { value: agentCount, waiting: agentsWaiting },
          },
          {
            key: WorkstreamSidebarTab.PullRequests,
            label: t('common:workstreamControl.tabPullRequests'),
            count:
              pullRequestBadgeCount === undefined
                ? undefined
                : { value: pullRequestBadgeCount, waiting: false },
          },
        ],
        activeKey: sidebarTab,
      }),
    [
      sidebarWidth,
      t,
      sidebarTab,
      agentCount,
      agentsWaiting,
      pullRequestBadgeCount,
    ]
  );
  const agentsLines = useMemo(
    () => buildDroidsListLines(items, selectedIndex, { dense: true }),
    [items, selectedIndex]
  );
  const sidebarContent = {
    agentRows: agentsLines.length,
    errorRows: model.error !== null ? 1 : 0,
    // The Agents tab lists the agents alone, and the PRs tab the pull
    // requests alone.
    pullRequestCount:
      agentsTab || pullRequestsTab ? null : shownPullRequests.length,
    pullRequestTabCount: pullRequestsTab ? shownPullRequests.length : undefined,
  };
  const sidebarRows = getWorkstreamSidebarRows(
    paneRows,
    sidebarContent,
    paneSizes
  );
  // An open pane draws the roster's dialogs itself. Otherwise a dialog, which
  // opens on the Agents tab alone, shows under the agents in rows they give
  // up, or in all of theirs while too few would be left for the table's
  // header, a row and a failed listing's error.
  const sidebarDialog = paneOpen ? undefined : roster.dialog;
  const fullDialogRows = countFittedMissionRosterDialogRows(
    sidebarDialog,
    sidebarWidth
  );
  const dialogRows =
    fullDialogRows <=
    sidebarRows.agentsRows -
      WORKSTREAM_CONTROL_SECTION_HEADING_ROWS -
      sidebarContent.errorRows -
      1
      ? fullDialogRows
      : sidebarRows.agentsRows;
  const sidebar = {
    ...sidebarRows,
    agentsRows: sidebarRows.agentsRows - dialogRows,
  };

  const leadStatus = mapWorkingState(toTurnState(lead.droid.workingState));
  const tabStatus = mapWorkingState(toTurnState(tabDroid.workingState));
  const awaitingApproval = tabStatus === AgentStatusState.ToolConfirmation;
  const tabCompacting = tabStatus === AgentStatusState.Compressing;
  const bannerConfig = resolveTuiSpinnerStatusBanner({
    isRewindProcessing: false,
    isCancelling: lead.droid.stopping,
    isStartingNewSession: false,
    sessionStatus: leadStatus,
    isPendingSpecEditConfirmation: false,
    isInvokingTools: false,
    isReviewingSpecChanges: false,
  });
  const banner: LeadChatBanner | undefined = tabNode
    ? undefined
    : bannerConfig && {
        ...bannerConfig,
        // Esc doesn't answer a tool call waiting on the user.
        hint: awaitingApproval
          ? ''
          : getStatusBannerHint({
              isRewindProcessing: false,
              isInterruptPending: lead.droid.stopping,
              isStartingNewSession: false,
            }),
      };

  const chatTop =
    WORKSTREAM_CONTROL_TAB_BAR_ROWS +
    (tabNode ? WORKSTREAM_CONTROL_AGENT_DETAILS_ROWS : 0);
  // The prompt the tab waits on is answered in the composer's place, taking
  // the chat's rows down to its last, and has the keys while the composer
  // would. Queued questions take a line over the composer.
  const cardRoom = composerShown && !paneOpen && !tooSmall;
  const cardMaxRows = Math.max(1, paneRows - chatTop - 1 - 1);
  // While the tab's session has queued messages, Ctrl+X clears them, so the
  // line leaves skipping its sets to Enter's form.
  const queueTakesCtrlX = useSessionQueuedMessages(tabDroid.sessionId).some(
    ({ kind }) => isReviewableQueuedMessageKind(kind)
  );
  const card = useAnswerCard({
    node: tabNode ?? lead,
    maxRows: cardMaxRows,
    onScreen:
      tabDroid.sessionId === roster.currentSessionId
        ? onScreenPrompts
        : undefined,
    confirmationDraftFor,
    queueTakesCtrlX,
  });
  const keypressProvider = useKeypressProvider();
  const isPromptInputFresh = usePromptInputFresh();
  const [promptHover] = useState(() =>
    createMouseTargetHoverTracker(
      card.mouseTargets,
      keypressProvider.getArrival
    )
  );
  const promptView =
    card.view?.kind === AnswerCardKind.Prompt ? card.view : undefined;
  // The question the card shows, which the detailed transcript ends on.
  const cardHosted = promptView?.hosted;
  const askedQuestion = useMemo(
    () => cardHosted && getAnswerCardAskedQuestion(cardHosted),
    [cardHosted]
  );
  const queuedView =
    card.view?.kind === AnswerCardKind.Queued ? card.view : undefined;
  const answerable = promptView !== undefined;
  const cardShown = cardRoom && card.view !== undefined;
  const cardCovers = cardShown && answerable;
  // A modal over the overlay has the keys, so the card does not.
  const cardFocused = composerFocused && cardCovers && !covered;
  // The composer reviewing its session's queue owns the keys, as the chat's
  // review does, until Esc or Ctrl+R closes it.
  const [queuedReviewSessionId, setQueuedReviewSessionId] = useState<string>();
  const queuedReviewing =
    composerActive &&
    !cardCovers &&
    queuedReviewSessionId === tabDroid.sessionId;
  // The lead works on under a question that doesn't block it, so its banner
  // stays over the card, as over the main chat's queued form, while it fits.
  const cardBanner =
    cardShown &&
    promptView &&
    (promptView.hosted.kind === AnswerCardHostedKind.QueuedSets ||
      promptView.hosted.kind === AnswerCardHostedKind.QueuedAskUser) &&
    promptView.rows + WORKSTREAM_CONTROL_BANNER_ROWS <= cardMaxRows
      ? banner
      : undefined;
  // Enter with nothing drafted shows the queued form the line counts.
  const enterAnswers =
    composerFocused && cardShown && queuedView !== undefined && draftEmpty;
  const lineSkips = enterAnswers && !queueTakesCtrlX;
  // A confirmation's diffs take Ctrl+O to expand them, as in the main chat.
  const promptTakesCtrlO =
    cardFocused &&
    promptView?.hosted.kind === AnswerCardHostedKind.Confirmation &&
    hasExpandableDiff(promptView.hosted.details.tools);
  const reportComposerRows = useCallback(
    (rows: number) => {
      setComposerMeasure((current) =>
        current.rows === rows && current.tabKey === activeTabKey
          ? current
          : { rows, tabKey: activeTabKey }
      );
    },
    [activeTabKey]
  );
  // A tab shown again has the last tab's composer rows until its own
  // composer reports, which can fit a chat that its own leaves scrolled.
  const composerMeasured =
    !composerShown || composerMeasure.tabKey === activeTabKey;
  // The rows under the row under the chat, which is blank until it is
  // scrolled back. The detailed transcript has no such row.
  const belowChatRows = !cardShown
    ? composerRows
    : promptView
      ? promptView.rows + (cardBanner ? WORKSTREAM_CONTROL_BANNER_ROWS : 0)
      : (card.view?.rows ?? 0) + composerRows;
  const paneChatRows = Math.max(
    1,
    transcript ? paneRows - chatTop : paneRows - chatTop - 1 - belowChatRows
  );
  // Laying the whole chat out again for each column the split moves costs
  // more than a frame, so it keeps the width the drag started from until
  // the release.
  const chatLayout =
    draggedBorder === WorkstreamBorder.Split && dragStartSizes
      ? computeWorkstreamLayout(width, height, dragStartSizes.sidebarWidth)
      : layout;
  const chatWidth = Math.max(
    1,
    (chatLayout.kind === WorkstreamLayoutKind.Wide
      ? chatLayout.leftWidth
      : contentWidth) - 2
  );
  const chatMode = transcript
    ? LeadChatMode.Detailed
    : mouseOn
      ? LeadChatMode.Folded
      : LeadChatMode.Chat;
  // Only the detailed transcript draws it, so an answer in the form doesn't
  // build the chat again.
  const transcriptAsked = transcript ? transcriptOn?.asked : undefined;
  const leadSettings = useLoadedSessionSettings(leadId);
  // The chat draws the lead's agent tool calls with its roster's names and
  // its machines, whichever of its sessions this opened over.
  const agentNames = getRosterAgentNamesKey(model.listedAgents);
  const toolsMission = useMemo(
    (): MissionToolsMission => ({
      missionId: leadId,
      leadTags: leadSettings.tags,
    }),
    // Rows read the roster's names as they draw, so a new context value on
    // a rename redraws the ones the chat keeps.
    [leadId, leadSettings.tags, agentNames]
  );
  const [toolRowCache] = useState<CompactTranscriptRowCache>(() => new Map());
  const [measureCache] = useState<LeadChatMeasureCache>(() => new Map());
  const hookRowsShown = useSyncExternalStore(subscribeToSettingsAndFlags, () =>
    getSettingsService().getShowHookOutput()
  );
  const thinkingShown = useSyncExternalStore(subscribeToSettingsAndFlags, () =>
    getSettingsService().getShowThinkingInMainView()
  );
  const toolOutputMode = useSyncExternalStore(subscribeToSettingsAndFlags, () =>
    getSettingsService().getToolOutputDisplay()
  );
  const [described] = useState<LeadChatToolRowCache>(
    createLeadChatToolRowCache
  );
  // The tab's session can run on another machine, in that machine's shell.
  const shellSearchDialect = getTuiDaemonAdapter().getShellSearchDialect(
    tabDroid.sessionId
  );
  // The roster's status can trail the session, so a live tab reads its own
  // session's, as the main chat does; a call a prompt holds is still running.
  // A stored copy has no status to trust, so its last call is never taken for
  // one an idle turn left behind. Settling only asks whether the turn is live,
  // so the turn's own steps don't rebuild the rows.
  const liveTabIdle = useSessionIsIdle(
    getTuiDaemonAdapter().getSessionStateManager(),
    chatView.synced ? null : tabDroid.sessionId
  );
  const tabTurnActive =
    chatView.synced || card.waitingToolIds.size > 0 || !liveTabIdle;
  // A stored copy still keeps its last call open, but its last group reads as
  // running only while the roster has the agent in a turn.
  const tabToolGroupsGrowing = chatView.synced
    ? card.waitingToolIds.size > 0 || isDroidInTurn(tabDroid)
    : tabTurnActive;
  // A stored copy has no store to say which rows its load settled.
  const settledHydrationFloorMessageId = chatView.synced
    ? undefined
    : getTuiDaemonAdapter()
        .getSessionStateManager()
        .getSessionManager(tabDroid.sessionId)
        ?.getStore()
        .getSettledHydrationFloorMessageId();
  // A call awaiting approval shows the input its confirmation carries, such
  // as a proposal's body, as in the main chat.
  const { toolInputOverridesById } = usePermissionTranscriptSnapshots(
    tabDroid.sessionId,
    cardHosted?.kind === AnswerCardHostedKind.Confirmation
      ? cardHosted.details
      : null
  );
  const tabItems = useMemo(
    () =>
      chatShown
        ? applyPendingPermissionToolInputs(
            getWorkstreamChatItems(chatView.messages, {
              sessionStatus: tabTurnActive
                ? AgentStatusState.ExecutingTool
                : AgentStatusState.Idle,
              settledHydrationFloorMessageId,
            }),
            toolInputOverridesById
          )
        : [],
    [
      chatShown,
      chatView.messages,
      tabTurnActive,
      settledHydrationFloorMessageId,
      toolInputOverridesById,
    ]
  );
  const buildUnits = useCallback(
    (folds: TranscriptFolds) => {
      if (!chatShown) return [];
      const folded = new Set<string>();
      // The detailed transcript opens every group and each call with a body,
      // as scrollback's Ctrl+O view does at its Detailed level; Ctrl+O there
      // closes it rather than opening a level.
      const transcriptOpen = chatMode === LeadChatMode.Detailed;
      const shownFolds = transcriptOpen
        ? getOpenTranscriptFolds(toolOutputMode)
        : folds;
      const units = buildLeadChatUnits({
        source: {
          kind: LeadChatSourceKind.Main,
          items: tabItems,
          toolOutputMode,
          groupTools: getMainChatToolGrouping(toolOutputMode, {
            addingCalls: tabToolGroupsGrowing && !tabCompacting,
            callsLive: !chatView.synced || tabToolGroupsGrowing,
            // An agent call names the roster's agent as the tab's mission has it.
            ownsRow: (call) =>
              getMissionAgentToolSummary(call, toolsMission) !== undefined,
            waitingToolIds: card.waitingToolIds,
            promptActive: answerable,
            folds: shownFolds,
            printed: transcriptOpen,
            described,
          }),
          header: false,
        },
        mode: chatMode,
        width: chatWidth,
        expandedIds: getTranscriptOpenIds(shownFolds, toolOutputMode),
        getToolRows: (tool, uncut) => {
          const options = {
            width: uncut ? Number.POSITIVE_INFINITY : chatWidth,
            // A synced copy can end on a tool call that never finished.
            animateRunningTools: !chatView.synced,
            waitingToolIds: card.waitingToolIds,
            mission: toolsMission,
            shellSearchDialect,
            workingDirectory: tabWorkingDirectory,
          };
          // The cache keeps one set of rows per call: the folded ones.
          if (uncut) {
            return buildCompactTranscriptRows(
              [{ kind: 'tool', data: tool }],
              options
            );
          }
          folded.add(tool.id);
          return getCachedToolRows(tool, options, toolRowCache);
        },
        measureCache,
        asked: transcriptAsked,
        hookRowsShown,
        shellSearchDialect,
      });
      for (const id of toolRowCache.keys()) {
        if (!folded.has(id)) toolRowCache.delete(id);
      }
      finishLeadChatToolRowBuild(described);
      return units;
    },
    [
      showsLead,
      tabItems,
      toolOutputMode,
      tabToolGroupsGrowing,
      tabCompacting,
      described,
      chatView.synced,
      card.waitingToolIds,
      answerable,
      toolsMission,
      chatMode,
      chatWidth,
      toolRowCache,
      measureCache,
      transcriptAsked,
      hookRowsShown,
      // The units read Show thinking as they are built.
      thinkingShown,
      shellSearchDialect,
      tabWorkingDirectory,
    ]
  );
  // Until the chat's rows draw at a new width they count their estimates,
  // which can fit a chat that its drawn rows leave scrolled back. The chat
  // a pane shows over the detailed transcript draws in another mode, whose
  // rows say nothing of the transcript's.
  const [drawnChat, setDrawnChat] = useState<{
    width: number;
    mode: LeadChatMode;
  }>();
  const chatViewport = useTranscriptViewport({
    view: tabChatView,
    setView: setTabChatView,
    policy: transcript ? leadTranscriptViewportPolicy : leadChatViewportPolicy,
    buildUnits,
    width: chatWidth,
    rows: paneChatRows,
    // A pane over the detailed transcript shows the chat in its place, whose
    // rows the transcript's scroll is not among until the pane closes.
    settled:
      chatShown &&
      !(transcriptOn && paneOpen) &&
      composerMeasured &&
      drawnChat?.width === chatWidth &&
      drawnChat.mode === chatMode,
    source: chatView.messages,
  });
  const {
    reportDrawnRows,
    rowSources,
    getIndex,
    scroll: scrollChat,
    followNewest,
  } = chatViewport;
  const reportChatDrawnRows = useCallback<LeadChatDrawnRowsHandler>(
    (unit, drawnWidth, rows) => {
      setDrawnChat((drawn) =>
        drawn?.width === drawnWidth && drawn.mode === chatMode
          ? drawn
          : { width: drawnWidth, mode: chatMode }
      );
      reportDrawnRows(unit, drawnWidth, rows);
    },
    [reportDrawnRows, chatMode]
  );
  const chatItems = chatViewport.rows;
  const chatRows = chatViewport.lines;
  const chatRowsBelow = chatViewport.newer;
  const getChatIndex = () => getIndex(tabChatView.folds);
  const jumpChatUserMessage = (down: boolean) => {
    chatViewport.jumpTo((index, top) =>
      findLeadChatUserMessage(index.rows(), top, down)
    );
  };
  // The newer-lines notice is a target of its own, so a click on the chat's
  // rows acts on a fold or nothing.
  const getChatFoldLines = (line: number) => {
    const lines = chatViewport.getClickLines(line);
    return lines === 'newer' ? [] : lines;
  };
  // The card's question can wait over a tab with no messages; its entry is
  // the transcript then.
  const hasTranscript = chatView.messages.length > 0 || Boolean(askedQuestion);
  const toggleTranscript = () => {
    if (!transcript && !hasTranscript) return;
    setTranscript(transcript ? undefined : { asked: askedQuestion });
    followNewest();
    setFocus(WorkstreamFocus.Composer);
  };
  // With the mouse, Ctrl+O opens a level more of the tab's folds, then folds
  // all, as in the fullscreen chat. Without it, the detailed transcript shows
  // what the folds hide, as in the main chat. A waiting AskUser form is read
  // in full there either way, its review step included, since the chat
  // leaves it to the card.
  const askUserWaiting =
    cardHosted?.kind === AnswerCardHostedKind.AskUser ||
    cardHosted?.kind === AnswerCardHostedKind.QueuedSets ||
    cardHosted?.kind === AnswerCardHostedKind.QueuedAskUser;
  const ctrlOCyclesFolds = mouseOn && !transcript && !askUserWaiting;
  const ctrlOUnfolds = ctrlOOpensLevel(tabChatView.folds.level, toolOutputMode);
  const cycleChatFolds = () => {
    if (!hasTranscript) return;
    chatViewport.refold((folds) => cycleTranscriptFolds(folds, toolOutputMode));
    setFocus(WorkstreamFocus.Composer);
  };
  const chatInputNavigation = getChatInputNavigation(
    composerNavigation,
    {
      [ComposerNavigationAction.None]: undefined,
      [ComposerNavigationAction.OpenDroidsView]: () => {
        // Keys batched with the shortcut reach a draft before this redraws.
        if (!hasUnsentDraft()) onOpenDroidsView?.();
      },
    },
    onOpenHelp && (() => onOpenHelp(ctrlOCyclesFolds))
  );

  // A hidden pane has no rows, so it would read on until the whole history
  // was in.
  const chatAtTop = chatShown && chatViewport.atOldest;
  const olderReads = transcripts.getOlderReads({
    lead: chatAtTop && !tabNode,
    focused: chatAtTop && tabNode !== undefined,
  });

  const pullRequestListRows = Math.max(
    0,
    sidebar.pullRequestRows - WORKSTREAM_CONTROL_SECTION_HEADING_ROWS
  );
  const pullRequestsShownFrom = clampListOffset(
    pullRequestOffset,
    shownPullRequests.length,
    pullRequestListRows
  );
  // A failed listing's error takes the list's last row.
  const agentsListRows = Math.max(
    1,
    sidebar.agentsRows -
      WORKSTREAM_CONTROL_SECTION_HEADING_ROWS -
      sidebarContent.errorRows
  );
  const agentsWindow = windowWorkstreamAgents(
    agentsLines,
    items,
    selectedIndex,
    agentsListRows,
    agentsOffsetRef.current,
    agentsScroll
  );
  agentsOffsetRef.current = agentsWindow.offset;
  // The machine column shows while the agents run on more than one machine
  // and aren't grouped by it; credits while the user may see usage.
  const agentsColumns = getWorkstreamAgentsColumns(model, sidebarWidth, {
    machine: showMachines && !byMachine,
    credits: canViewTokenUsage(),
  });

  const pullRequestTabRows = pullRequestsTab
    ? getWorkstreamPullRequestTabRows(
        paneRows,
        shownPullRequests.length,
        paneSizes
      )
    : undefined;
  const pullRequestTabListRows = Math.max(
    0,
    (pullRequestTabRows?.listRows ?? 0) -
      WORKSTREAM_CONTROL_SECTION_HEADING_ROWS
  );
  const pullRequestDetailRows = pullRequestTabRows?.detailRows ?? 0;
  const pullRequestsTabOffset = windowWorkstreamPullRequests({
    count: shownPullRequests.length,
    selectedIndex: selectedPullRequestIndex,
    selectedUrl: selectedPullRequestUrl,
    rows: pullRequestTabListRows,
    previousOffset: pullRequestsTabOffsetRef.current,
    scroll: pullRequestsScroll,
  });
  pullRequestsTabOffsetRef.current = pullRequestsTabOffset;
  const pullRequestDetails = usePullRequestDetails();
  const selectedDetails =
    selectedPullRequestUrl === undefined
      ? undefined
      : pullRequestDetails.get(selectedPullRequestUrl);
  // Check times count minutes: the first render after one passes lays the
  // details out again.
  const detailsMinute = Math.floor(Date.now() / 60_000) * 60_000;
  const detailsWidth = Math.max(1, sidebarWidth - 2);
  const detailsLayout = useMemo(
    () =>
      pullRequestsTab && selectedPullRequest && pullRequestDetailRows > 0
        ? layoutWorkstreamPullRequestDetails({
            row: selectedPullRequest,
            details: selectedDetails,
            width: detailsWidth,
            rows: pullRequestDetailRows,
            folds: pullRequestFolds,
            now: detailsMinute,
          })
        : undefined,
    [
      pullRequestsTab,
      selectedPullRequest,
      selectedDetails,
      detailsWidth,
      pullRequestDetailRows,
      pullRequestFolds,
      detailsMinute,
    ]
  );
  const detailsScrollRows = detailsLayout
    ? clampListOffset(
        detailsScroll.url === selectedPullRequestUrl ? detailsScroll.rows : 0,
        detailsLayout.rows.length,
        detailsLayout.bodyRows
      )
    : 0;
  const detailsOverflow =
    detailsLayout !== undefined &&
    detailsLayout.rows.length > detailsLayout.bodyRows;
  const pullRequestOwners = useMemo(
    () =>
      pullRequestsTab
        ? getWorkstreamPullRequestOwners(model.roster)
        : new Map<string, string>(),
    [pullRequestsTab, model.roster]
  );
  const pullRequestOwnerId =
    selectedPullRequestUrl === undefined
      ? undefined
      : pullRequestOwners.get(selectedPullRequestUrl);
  // usePullRequestRows redraws on each change to the store, so this is the
  // read the list's rows came from.
  const selectedMetadata =
    selectedPullRequestUrl === undefined
      ? undefined
      : model.pullRequestStatus
          ?.getSnapshot()
          .metadataByUrl.get(selectedPullRequestUrl);
  const detailsFingerprint = getPullRequestDetailsFingerprint(selectedMetadata);
  const detailsRevision = getPullRequestFilesRevision(selectedMetadata);

  const hoverShown = mouseOn && !tooSmall && !paneOpen && !covered;

  // Opening the tab already shown leaves its detailed transcript too.
  const openAgentTab = (sessionId: string) => {
    leftTabs.open(sessionId);
    setTranscript(undefined);
    setFocus(WorkstreamFocus.Composer);
  };
  const closeLeftTab = (key: string) => {
    if (leftTabs.close(key) === LeftTabCloseResult.Pinned) {
      roster.setFeedback(t('common:workstreamControl.leadTabStaysOpen'));
    }
  };
  // A sidebar tab that shows has the keys, its selection in view.
  const showSidebarTab = (tab: WorkstreamSidebarTab) => {
    setSidebarTab(tab);
    setAgentsScroll(null);
    setPullRequestsScroll(null);
    setFocus(WorkstreamFocus.Sidebar);
  };
  // Tab walks one loop: the left pane's tabs, then the sidebar's.
  const stepLoop = (delta: 1 | -1) => {
    const keys = leftTabs.tabs.map((tab) => tab.key);
    const count = keys.length + SIDEBAR_TABS.length;
    const index = composerFocused
      ? keys.indexOf(activeTabKey)
      : keys.length + SIDEBAR_TABS.indexOf(sidebarTab);
    const next = (index + delta + count) % count;
    const key = keys[next];
    if (key === undefined) {
      showSidebarTab(SIDEBAR_TABS[next - keys.length] ?? sidebarTab);
      return;
    }
    leftTabs.show(key);
    setTranscript(undefined);
    setFocus(WorkstreamFocus.Composer);
  };
  // The header counts what waits on the user, the orchestrator included, and
  // each click on the count shows the next of their tabs.
  const needsYou =
    model.counts.needsYou + (lead.group === DroidGroup.NeedsAttention ? 1 : 0);
  const notice =
    needsYou > 0
      ? wide
        ? `! ${t('common:workstreamControl.waitingOnYou', { count: needsYou })}`
        : `! ${needsYou}`
      : undefined;
  const getWaitingSessionIds = () => [
    ...(
      sections.find((section) => section.group === DroidGroup.NeedsAttention)
        ?.nodes ?? []
    ).map((node) => node.droid.sessionId),
    ...(lead.group === DroidGroup.NeedsAttention ? [leadId] : []),
  ];
  /**
   * Gives the keys to the shown tab's prompt, answered in the composer's
   * place, which the detailed transcript hides.
   */
  const focusPrompt = () => {
    setTranscript(undefined);
    setFocus(WorkstreamFocus.Composer);
  };
  /** Shows a tab that waits, its prompt having the keys. */
  const showWaiting = (sessionId: string) => {
    // The waiting group may be folded, hiding the agent from the list.
    if (sessionId !== leadId) {
      setAgentsScroll(null);
      updateList((previous) => ({
        ...withGroupCollapsed(previous, DroidGroup.NeedsAttention, false),
        selectedId: sessionId,
      }));
    }
    openAgentTab(sessionId);
    setTranscript(undefined);
  };
  const showNextWaiting = () => {
    const waiting = getWaitingSessionIds();
    const next = waiting[(waiting.indexOf(activeTabKey) + 1) % waiting.length];
    if (next !== undefined) showWaiting(next);
  };
  /**
   * Shows the tab of `sessionId`, the orchestrator's or an agent's, while
   * it waits on the user, else gives the keys to the shown tab's
   * prompt, else shows the next tab that waits; the prompt shown has the
   * keys. False when nothing waits.
   */
  const answerWaiting = (sessionId?: string): boolean => {
    const waiting = getWaitingSessionIds();
    if (sessionId !== undefined && waiting.includes(sessionId)) {
      showWaiting(sessionId);
      return true;
    }
    if (answerable) {
      focusPrompt();
      return true;
    }
    if (waiting.length === 0) return false;
    showNextWaiting();
    return true;
  };

  const listHandlers: DroidsListActionHandlers<typeof list> = {
    update: updateList,
    select,
    toggleGrouping: () => {},
    pastEnd: () => {},
    connectMachine: (heading) => {
      void roster
        .connectMachine(heading.machineId, heading.machine)
        .then((unreachable) => {
          if (unreachable) roster.setFeedback(unreachable);
        });
    },
    open: (item) => openAgentTab(item.node.droid.sessionId),
  };

  // The session the last command typed in a tab ran against. The pane it
  // opens, drawn in the composer's place, acts on that session whichever
  // tab shows by then; with none, panes act on the orchestrator.
  const [commandTarget, setCommandTarget] = useState<WorkstreamPaneTarget>();
  const paneTarget = commandTarget ?? {
    sessionId: leadId,
    machineId: lead.droid.machineId,
    compact: undefined,
  };
  const paneIsLead = paneTarget.sessionId === leadId;
  const paneRemote =
    getRemoteDaemonMachineId(paneTarget.machineId) !== undefined;
  // /model acts on the pane's session, as the chat's acts on its own: its
  // model and machine's models. The orchestrator's save through the roster;
  // workstream sessions have no spec mode, so no spec model to pick.
  const chatModelWiring = useContext(ModelSelectorPaneContext);
  const paneSettings = useLoadedSessionSettings(paneTarget.sessionId);
  // Only a remote session's daemon knows its machine's custom models.
  const paneModels = useSessionAvailableModels(
    paneRemote ? paneTarget.sessionId : null
  );
  const paneModelSource = useMemo(
    () =>
      paneRemote
        ? getRemoteSessionModelSource(paneModels)
        : LOCAL_SESSION_MODELS,
    [paneRemote, paneModels]
  );
  const paneModelWiring = useMemo((): ModelSelectorPaneWiring | null => {
    if (!chatModelWiring) return null;
    const save = async (change: MissionLeadSettings) => {
      await (paneIsLead
        ? roster.changeSettings(change)
        : saveAgentSettings(paneTarget.sessionId, change, roster.setFeedback));
    };
    return {
      ...chatModelWiring,
      mainModel: paneSettings.modelId ?? null,
      mainReasoningEffort: paneSettings.reasoningEffort ?? null,
      specModeModel: undefined,
      specReasoningEffort: null,
      interactionMode: null,
      isMissionMode: false,
      modelSource: paneModelSource,
      hideTabs: true,
      applyMainModel: (modelId, effort) =>
        save(
          effort
            ? { modelId, reasoningEffort: effort }
            : nextOrchestratorModelSettings({
                modelId,
                currentEffort: paneSettings.reasoningEffort,
                modelSource: paneModelSource,
              })
        ),
    };
  }, [
    chatModelWiring,
    paneIsLead,
    paneTarget.sessionId,
    paneSettings.modelId,
    paneSettings.reasoningEffort,
    paneModelSource,
    roster,
  ]);
  // /mcp manages the pane's session's servers, and the compaction /compact
  // asks to confirm compacts it, rather than the main chat's session.
  const managerPanes = useContext(ManagerPanesContext);
  const pickerPanes = useContext(PickerPanesContext);
  const paneManagerWiring = useMemo(
    () =>
      managerPanes && { ...managerPanes, mcpSessionId: paneTarget.sessionId },
    [managerPanes, paneTarget.sessionId]
  );
  const compactSession = async (
    sessionId: string,
    instructions: string | undefined
  ) => {
    roster.setFeedback(t('common:compaction.compacting'));
    try {
      await getTuiDaemonAdapter().compactSession(sessionId, instructions);
      // The session's transcript shows its compaction notice.
      roster.setFeedback(undefined);
    } catch (error) {
      const failure = classifyRequestFailure(error);
      if (failure.kind === RequestFailureKind.Failed) {
        logException(error, '[WorkstreamControl] Compaction failed');
      }
      roster.setFeedback(compactionFailureNotice(failure));
    }
  };
  const compactPaneSession = async () => {
    const { sessionId, compact } = paneTarget;
    setCommandTarget(
      (current) => current && { ...current, compact: undefined }
    );
    onPreemptPane();
    if (compact) await compactSession(sessionId, compact.instructions);
  };
  const panePickerWiring = pickerPanes && {
    ...pickerPanes,
    onCompactConfirm: compactPaneSession,
    onCompactCancel: () => {
      setCommandTarget(
        (current) => current && { ...current, compact: undefined }
      );
      onPreemptPane();
    },
  };
  const leadPane =
    pane &&
    ((paneWidth: number, rows: number) => (
      <ModelSelectorPaneContext.Provider value={paneModelWiring}>
        <ManagerPanesContext.Provider value={paneManagerWiring}>
          <PickerPanesContext.Provider
            value={paneTarget.compact ? panePickerWiring : pickerPanes}
          >
            {pane(paneWidth, rows)}
          </PickerPanesContext.Provider>
        </ManagerPanesContext.Provider>
      </ModelSelectorPaneContext.Provider>
    ));

  /** What the slash commands typed in `droid`'s tab run against. */
  const getTabCommands = (
    droid: DroidNode['droid'],
    node: DroidNode | undefined
  ): LeadComposerCommands => {
    const remoteMachineId = getRemoteDaemonMachineId(droid.machineId);
    const onScreen = roster.currentSessionId === droid.sessionId;
    return {
      remote: remoteMachineId !== undefined,
      run: (text, composer) => {
        const { sessionId, machineId } = droid;
        const cwd = droid.cwd ?? undefined;
        // This computer's git commands run in the main chat's folder, which
        // only the session it shows is sure to share.
        const review =
          remoteMachineId === undefined &&
          (onScreen || cwd === getAgentWorkingDirectory())
            ? undefined
            : { sessionId, machineId, cwd };
        setCommandTarget({ sessionId, machineId, compact: undefined });
        const machine = model.machinesById.get(machineId);
        return onSessionCommand(text, {
          ...composer,
          session: { sessionId, machineId: remoteMachineId },
          title: getDroidTitle(droid),
          remote:
            remoteMachineId === undefined
              ? undefined
              : {
                  machineId,
                  machine:
                    getLeadMachineName(
                      machineId,
                      machine,
                      roster.templateNames
                    ) || machineId,
                  computerName: machine
                    ? getDroidComputerName(
                        machineId,
                        machine,
                        roster.templateNames
                      )
                    : machineId,
                  templateName: machine
                    ? getDroidTemplateName(
                        machineId,
                        machine,
                        roster.templateNames
                      )
                    : undefined,
                  cwd: droid.cwd,
                  connect: () => roster.connectMachine(machineId, machine),
                },
          review,
          archive: () => roster.openArchive(node ?? lead),
          answer: () => answerWaiting(sessionId),
          prepareCompact: (instructions) =>
            setCommandTarget((current) =>
              current?.sessionId === sessionId
                ? { ...current, compact: { instructions } }
                : current
            ),
          compact: (instructions) => {
            void compactSession(sessionId, instructions);
          },
          stop: () => stopDroid(droid, { showSession: roster.showSession }),
          hasUnsentDraft: () => hasUnsentDraft(sessionId),
        });
      },
      hasUnsentDraft,
    };
  };

  const leadOrchestrator: LeadComposerOrchestrator | undefined = tabNode
    ? undefined
    : {
        onSettingsChange: roster.changeSettings,
        onAutonomyCycle: roster.cycleAutonomy,
      };

  // An agent's tab has no banner offering to stop its turn.
  const composerEscape = tabNode
    ? draftEmpty
      ? LeadComposerEscape.FocusSidebar
      : LeadComposerEscape.None
    : resolveLeadComposerEscape(lead.droid, draftEmpty);
  const escapeComposer = () => {
    if (composerEscape === LeadComposerEscape.StopTurn) {
      void stopDroid(lead.droid, {
        showSession: roster.showSession,
        handsBackQueue: true,
      }).catch((error: unknown) => {
        logWarn('[WorkstreamControl] Could not stop the orchestrator', {
          sessionId: leadId,
          cause: error,
        });
      });
    } else if (composerEscape === LeadComposerEscape.FocusSidebar) {
      setFocus(WorkstreamFocus.Sidebar);
    }
  };

  const halfOf = (rows: number) => Math.max(1, Math.floor(rows / 2));
  // The newer-lines notice sits on the border under the chat, so a page
  // keeps the line it ended on as the chat's last line. The detailed
  // transcript draws the notice in its own last row while scrolled back, so
  // a page there leaves that row out whether or not the notice shows yet,
  // and PgDn undoes PgUp.
  const chatPage = Math.max(1, paneChatRows - (transcript ? 2 : 1));
  // Text fields in this pane, such as the card's, whose Ctrl+Home and End
  // the chat's keys leave to them, and End too while they hold text.
  const leadFields = useTextFieldWatch();
  // The chat's keys, ahead of the composer's and the card's.
  const handleChatKey = (event: KeyEvent): boolean => {
    // The composer keeps Ctrl+Home/End, End and Shift+↓ while it holds a draft.
    const composerHoldsDraft = () =>
      composerShown && draft.store.getState().active.text !== '';
    const transcriptKey = handleTranscriptKey(
      event,
      {
        scroll: scrollChat,
        scrollToOldest: chatViewport.scrollToOldest,
        followNewest,
        jumpUserMessage: jumpChatUserMessage,
      },
      {
        page: chatPage,
        scrolledBack: chatViewport.isScrolled,
        ctrlHomeEndTaken: () =>
          cardFocused ? leadFields.textFieldFocused() : composerHoldsDraft(),
        endTaken: () =>
          cardFocused ? leadFields.textFieldHoldsText() : composerHoldsDraft(),
        // A card moves between its options on ↓, with Shift or without. A
        // composer whose recalled prompt was erased looks empty, but its ↓
        // still steps back toward the draft the recall replaced.
        shiftDownTaken: () =>
          cardFocused ||
          composerHoldsDraft() ||
          (composerShown && getHistoryService().getSavedDraft() !== null),
      }
    );
    if (transcriptKey) return true;
    if (!transcript) return false;
    if (isKey(event, NamedKey.UpArrow, { ctrl: false })) {
      scrollChat(1);
      return true;
    }
    if (isKey(event, NamedKey.DownArrow, { ctrl: false })) {
      scrollChat(-1);
      return true;
    }
    return false;
  };
  // The keys scroll the agents list as the wheel does, leaving the
  // selection where it is.
  const scrollAgents = (delta: number) => {
    const offset = clampListOffset(
      agentsOffsetRef.current + delta,
      agentsLines.length,
      agentsListRows
    );
    agentsOffsetRef.current = offset;
    setAgentsScroll({ offset, selectedId: items[selectedIndex]?.id });
  };
  // Once a stop or an archive lands, the selection moves on to the next live
  // agent, or the one before when it was the last, unless the user moved it.
  const moveOnAfter = async (
    { target }: MissionRosterDialog,
    action: Promise<boolean>
  ): Promise<boolean> => {
    const { selectedId } = list;
    const nextId = findNextLiveAgentId(items, target.sessionId);
    const done = await action;
    if (done && nextId !== undefined) {
      setAgentsScroll(null);
      updateList((previous) =>
        previous.selectedId === selectedId
          ? { ...previous, selectedId: nextId }
          : previous
      );
    }
    return done;
  };
  // Ctrl+G groups the agents by machine or status while they run on more
  // than one; Ctrl+K, Ctrl+R and Ctrl+X stop, rename and archive the
  // selected agent after asking under the agents.
  const handleAgentsTabKey = (event: KeyEvent): boolean => {
    if (showMachines && matchKeyboardChord(event, chords.ctrlG)) {
      setMachineGrouping(!byMachine);
      setAgentsScroll(null);
      return true;
    }
    if (matchKeyboardChord(event, chords.ctrlK)) {
      if (selectedAgent) roster.openStop(selectedAgent);
      return true;
    }
    if (matchKeyboardChord(event, chords.ctrlR)) {
      if (selectedAgent) roster.openRename(selectedAgent);
      return true;
    }
    if (matchKeyboardChord(event, chords.ctrlX)) {
      if (selectedAgent) roster.openArchive(selectedAgent);
      return true;
    }
    return false;
  };
  // Picking a pull request brings it back into view.
  const pickPullRequest = (url: string) => {
    setPullRequestsScroll(null);
    setPickedPullRequestUrl(url);
  };
  const selectPullRequest = (index: number) => {
    const row =
      shownPullRequests[
        Math.min(Math.max(0, index), shownPullRequests.length - 1)
      ];
    if (row) pickPullRequest(row.pullRequest.url);
  };
  // Scrolls the PRs tab's list, leaving the selection where it is.
  const scrollPullRequestList = (delta: number) => {
    const offset = clampListOffset(
      pullRequestsTabOffsetRef.current + delta,
      shownPullRequests.length,
      pullRequestTabListRows
    );
    if (offset === pullRequestsTabOffsetRef.current) return;
    pullRequestsTabOffsetRef.current = offset;
    setPullRequestsScroll({ offset, selectedUrl: selectedPullRequestUrl });
  };
  // The details scroll while they overflow; otherwise the list does.
  const scrollPullRequestsTab = (delta: number) => {
    if (!detailsLayout || !detailsOverflow) {
      scrollPullRequestList(delta);
      return;
    }
    setDetailsScroll((previous) => ({
      url: selectedPullRequestUrl,
      rows: clampListOffset(
        (previous.url === selectedPullRequestUrl ? previous.rows : 0) + delta,
        detailsLayout.rows.length,
        detailsLayout.bodyRows
      ),
    }));
  };
  const toggleDetailsSection = (section: WorkstreamPullRequestSection) => {
    const folds = detailsLayout?.folds;
    if (!folds) return;
    setPullRequestFolds((previous) => ({
      ...previous,
      [section]: !folds[section],
    }));
  };
  // ↑↓ select, Enter opens the pull request in the browser, `a` messages
  // the session that opened it, and c, r and f fold the details' sections.
  const handlePullRequestsTabKey = (event: KeyEvent): boolean => {
    const char = plainChar(event);
    const scrollRows = detailsOverflow
      ? halfOf(detailsLayout?.bodyRows ?? 1)
      : halfOf(pullRequestTabListRows);
    if (isKey(event, NamedKey.UpArrow, { altFamily: true })) {
      scrollPullRequestsTab(-1);
      return true;
    }
    if (isKey(event, NamedKey.DownArrow, { altFamily: true })) {
      scrollPullRequestsTab(1);
      return true;
    }
    if (isKey(event, NamedKey.PageUp)) {
      scrollPullRequestsTab(-scrollRows);
      return true;
    }
    if (isKey(event, NamedKey.PageDown)) {
      scrollPullRequestsTab(scrollRows);
      return true;
    }
    if (isKey(event, NamedKey.UpArrow) || char === 'k') {
      selectPullRequest(selectedPullRequestIndex - 1);
      return true;
    }
    if (isKey(event, NamedKey.DownArrow) || char === 'j') {
      selectPullRequest(selectedPullRequestIndex + 1);
      return true;
    }
    if (isKey(event, NamedKey.Home)) {
      selectPullRequest(0);
      return true;
    }
    if (isKey(event, NamedKey.End)) {
      selectPullRequest(shownPullRequests.length - 1);
      return true;
    }
    if (isKey(event, NamedKey.Return, { ctrl: false, altFamily: false })) {
      if (selectedPullRequestUrl !== undefined) {
        void openBrowser(selectedPullRequestUrl);
      }
      return true;
    }
    if (char === 'a') {
      if (pullRequestOwnerId !== undefined) openAgentTab(pullRequestOwnerId);
      return true;
    }
    const foldSection =
      char === undefined ? undefined : PULL_REQUEST_FOLD_KEYS.get(char);
    if (foldSection !== undefined) {
      toggleDetailsSection(foldSection);
      return true;
    }
    // Space answers what waits, as a click on the header's count does.
    if (char === ' ' && answerWaiting()) return true;
    return false;
  };
  const handleSidebarKey = (event: KeyEvent): boolean => {
    if (plainChar(event) === 'i') {
      setFocus(WorkstreamFocus.Composer);
      return true;
    }
    if (pullRequestsTab) return handlePullRequestsTabKey(event);
    if (isKey(event, NamedKey.UpArrow, { altFamily: true })) {
      scrollAgents(-1);
      return true;
    }
    if (isKey(event, NamedKey.DownArrow, { altFamily: true })) {
      scrollAgents(1);
      return true;
    }
    if (isKey(event, NamedKey.PageUp)) {
      scrollAgents(-halfOf(agentsListRows));
      return true;
    }
    if (isKey(event, NamedKey.PageDown)) {
      scrollAgents(halfOf(agentsListRows));
      return true;
    }
    if (isKey(event, NamedKey.Home)) {
      scrollAgents(-agentsLines.length);
      return true;
    }
    if (isKey(event, NamedKey.End)) {
      scrollAgents(agentsLines.length);
      return true;
    }
    const char = plainChar(event);
    if (char === 'j' || char === 'k') {
      select(selectedIndex + (char === 'j' ? 1 : -1));
      return true;
    }
    if (agentsTab && handleAgentsTabKey(event)) return true;
    // Space answers what waits: the selected agent, else the shown tab's
    // prompt, else the next that waits, as a click on the header's count does.
    if (char === ' ' && answerWaiting(selectedAgent?.droid.sessionId)) {
      return true;
    }
    return applyDroidsListAction(
      resolveDroidsListKey(event, items, selectedIndex, false),
      listHandlers
    );
  };
  const toggleFocus = () => {
    setFocus(
      composerFocused ? WorkstreamFocus.Sidebar : WorkstreamFocus.Composer
    );
  };
  // A paste goes to the composer, as the chat's always-focused composer
  // takes it: it focuses the composer, which stays mounted while hidden and
  // then gets the same event. A prompt in the composer's place gets the
  // keys instead, and the paste once it has them; the hidden composer gets
  // none. useKeypressHandler never delivers pastes, so this subscribes
  // directly.
  // An open rename dialog's editor takes the paste instead. On an item's
  // tab, the paste shows the orchestrator's tab, whose composer it holds.
  const pasteFocusesComposer =
    !composerActive && !paneOpen && roster.dialog === undefined;
  const itemTabShown = shownItem !== undefined;
  const leftTabsRef = useRef(leftTabs);
  leftTabsRef.current = leftTabs;
  const promptId = promptView?.requestId;
  const { holdPaste } = card;
  useLayoutEffect(() => {
    if (!pasteFocusesComposer) return undefined;
    const handler = (event: KeyEvent) => {
      if (!isPasteKeyEvent(event)) return false;
      // A middle click leaves the detailed transcript open, as a left press
      // held there may be selecting it. The composer it hides takes nothing.
      if (transcript && event.kind === KeyEventKind.Paste && event.selection) {
        return true;
      }
      setFocus(WorkstreamFocus.Composer);
      if (itemTabShown) leftTabsRef.current.show(leadId);
      if (transcript) {
        setTranscript(undefined);
        followNewest();
      }
      if (promptId === undefined) {
        composerApiRef.current?.focusInput();
      } else {
        holdPaste(promptId, event);
      }
      return false;
    };
    keypressProvider.subscribe(handler, { layer: KeypressLayer.Navigation });
    return () => keypressProvider.unsubscribe(handler);
  }, [
    keypressProvider,
    pasteFocusesComposer,
    itemTabShown,
    leadId,
    promptId,
    holdPaste,
    transcript,
    followNewest,
  ]);

  // A click gives its side the keys. On the sidebar it selects a row and
  // does what Enter does there; a click on a pull request's number opens
  // it: while mouse reporting is on, terminals send clicks to the app
  // instead of following the number's OSC 8 link (Ghostty, kitty and
  // WezTerm only follow it with Shift held), and a click elsewhere on the
  // row only highlights it. On the left pane's tab row a click shows or
  // closes a tab. In the chat a click opens a link the same way, and opens
  // or folds a tool call. The wheel scrolls the pane under it without
  // moving the selection. A burst of reports is handled in one turn, so
  // what changes within it is read from refs or updated in place.
  const wheelRef = useRef<MouseWheel>(undefined);
  const hitTest = (column: number, row: number): WorkstreamMouseHit => {
    const hit = hitTestWorkstreamOverview(
      layout,
      {
        focus,
        sidebar,
        chatTop,
        chatRows,
        composerRows: composerShown ? belowChatRows : 0,
        pullRequestTab: pullRequestTabRows,
      },
      column,
      row
    );
    // An item's tab draws no chat under its tab row.
    return shownItem &&
      (hit.target === WorkstreamMouseTarget.LeadChat ||
        hit.target === WorkstreamMouseTarget.LeadChatNewer)
      ? { ...hit, target: WorkstreamMouseTarget.Orchestrator }
      : hit;
  };
  // The sidebar's panels scroll under the wheel even while the composer's
  // menu or a pane in the orchestrator's place has it everywhere else.
  // Narrower, an open pane fills the frame.
  const scrollsSidebarAt = (column: number, row: number) =>
    !tooSmall &&
    !covered &&
    (!paneOpen || wide) &&
    isWorkstreamSidebarTarget(hitTest(column, row).target);
  const scrollsSidebarAtRef = useRef(scrollsSidebarAt);
  scrollsSidebarAtRef.current = scrollsSidebarAt;
  const [menuWheelPassThrough] = useState(
    () => (column: number, row: number) =>
      scrollsSidebarAtRef.current(column, row)
  );
  // Where a drag selects text, by the geometry the hit-test uses: a list's
  // rows under its heading, and the chat's lines by key, so a selection
  // follows them as the chat scrolls.
  const getSelectionArea = (
    kind: MouseSelectionAreaKind
  ): MouseSelectionArea | undefined => {
    const fixedArea = (
      left: number,
      top: number,
      areaWidth: number,
      rows: number,
      rejoins = false
    ): MouseSelectionArea | undefined => {
      if (rows <= 0 || areaWidth <= 0) return undefined;
      const rowKeys = Array.from({ length: rows }, (_, row) => String(row));
      return {
        kind,
        left,
        top,
        width: areaWidth,
        rows,
        rowKeys,
        keys: rowKeys,
        rejoins,
      };
    };
    const paneTop = WORKSTREAM_CONTROL_TOP_ROWS;
    const sidebarLeft = wide ? layout.splitColumn + 2 : 2;
    const sectionTop = paneTop + WORKSTREAM_CONTROL_TAB_BAR_ROWS;
    switch (kind) {
      case MouseSelectionAreaKind.Header:
        return fixedArea(1, WORKSTREAM_CONTROL_HEADER_ROW, contentWidth, 1);
      case MouseSelectionAreaKind.Details:
        return tabNode
          ? fixedArea(
              2,
              sectionTop,
              leadWidth - 2,
              chatTop - WORKSTREAM_CONTROL_TAB_BAR_ROWS,
              true
            )
          : undefined;
      case MouseSelectionAreaKind.Chat:
        return {
          kind,
          left: 2,
          top: paneTop + chatTop,
          width: leadWidth - 2,
          rows: chatRows,
          rowKeys: getLeadChatRowKeys(
            chatItems.map((item) => item.key),
            chatRows
          ),
          // Every row, since a held drag's anchor can leave the rows built
          // to follow the tail. Read only once a selection asks: a click's
          // link lookup needs the drawn rows alone, and building every row
          // on each hover would cost a long transcript's whole layout.
          get keys() {
            return getChatIndex().keys();
          },
          scroll: scrollChat,
          rejoins: true,
          // Only the rows a lookup reads, as a hover's link lookup reads a
          // few on each move.
          rowCopy: getLeadChatRowCopy(
            (key) => getChatIndex().unitRows(key),
            chatWidth,
            rowSources
          ),
          // The newer-lines notice sits on the border, past the last row.
          clippedAt: chatRowsBelow > 0 ? chatRows : undefined,
        };
      case MouseSelectionAreaKind.Composer: {
        const area = composerShown
          ? fixedArea(
              2,
              paneTop + paneRows - composerRows,
              leadWidth - 2,
              composerRows,
              true
            )
          : undefined;
        return area && { ...area, frame: COMPOSER_FRAME_INSET };
      }
      case MouseSelectionAreaKind.Agents:
        return fixedArea(
          sidebarLeft,
          sectionTop + WORKSTREAM_CONTROL_SECTION_HEADING_ROWS,
          sidebarWidth - 2,
          sidebar.agentsRows - WORKSTREAM_CONTROL_SECTION_HEADING_ROWS
        );
      case MouseSelectionAreaKind.PullRequests:
        return pullRequestTabRows
          ? fixedArea(
              sidebarLeft,
              sectionTop + WORKSTREAM_CONTROL_SECTION_HEADING_ROWS,
              sidebarWidth - 2,
              pullRequestTabRows.listRows -
                WORKSTREAM_CONTROL_SECTION_HEADING_ROWS
            )
          : fixedArea(
              sidebarLeft,
              sectionTop +
                sidebar.agentsRows +
                1 +
                WORKSTREAM_CONTROL_SECTION_HEADING_ROWS,
              sidebarWidth - 2,
              sidebar.pullRequestRows - WORKSTREAM_CONTROL_SECTION_HEADING_ROWS
            );
      default:
        return assertNever(kind);
    }
  };
  // A frame paints, and a drag reports, through the same render's areas.
  const selectionAreaCache = new Map<
    MouseSelectionAreaKind,
    MouseSelectionArea | undefined
  >();
  const selectionAreas: MouseSelectionAreas = {
    at: (column, row) => {
      if (row === WORKSTREAM_CONTROL_HEADER_ROW) {
        return MouseSelectionAreaKind.Header;
      }
      switch (hitTest(column, row).target) {
        case WorkstreamMouseTarget.LeadChat:
          return MouseSelectionAreaKind.Chat;
        case WorkstreamMouseTarget.Composer:
          return MouseSelectionAreaKind.Composer;
        case WorkstreamMouseTarget.Agents:
          return MouseSelectionAreaKind.Agents;
        case WorkstreamMouseTarget.PullRequests:
          return MouseSelectionAreaKind.PullRequests;
        case WorkstreamMouseTarget.Orchestrator:
          return tabNode && row - WORKSTREAM_CONTROL_TOP_ROWS < chatTop
            ? MouseSelectionAreaKind.Details
            : undefined;
        default:
          return undefined;
      }
    },
    get: (kind) => {
      if (!selectionAreaCache.has(kind)) {
        selectionAreaCache.set(kind, getSelectionArea(kind));
      }
      return selectionAreaCache.get(kind);
    },
  };
  // A pull request's number the last frame draws at a cell, opening the
  // request the workstream's own pull requests give the URL of.
  const getReferenceClick = (
    column: number,
    row: number
  ): WorkstreamClick | undefined => {
    const frame = frameRef.current;
    if (!frame) return undefined;
    const reference = getFramePullRequestReferenceAt(frame, column, row, () => [
      ...shownPullRequests.map((shown) => shown.pullRequest.url),
      ...[lead.droid, ...getListedDroids(model.roster.sections)].flatMap(
        (droid) => (droid.pullRequest ? [droid.pullRequest.url] : [])
      ),
    ]);
    if (!reference) return undefined;
    return {
      kind: WorkstreamClickKind.PullRequestReference,
      url: reference.url,
      text: reference.text,
      columns: { start: reference.start, end: reference.end },
    };
  };
  // Whether the card's options under the pointer take it: a click there
  // presses one, and a move highlights one. An open dialog keeps the keys.
  const cardTakesPointer = (target: WorkstreamMouseTarget) =>
    target === WorkstreamMouseTarget.Composer &&
    cardCovers &&
    roster.dialog === undefined;
  // What a left click does, for the click and for what a hover shows before
  // it: the pointer's shape and the tint.
  const resolveClick = (
    hit: WorkstreamMouseHit,
    column: number,
    row: number
  ): WorkstreamClick => {
    // An open dialog keeps the keys, so no click moves them elsewhere.
    if (roster.dialog) return { kind: WorkstreamClickKind.None };
    if (row === WORKSTREAM_CONTROL_HEADER_ROW) {
      const frame = frameRef.current;
      const span =
        frame && notice !== undefined
          ? findFrameText(frame.cells[frame.y + row], notice, frame.x)
          : undefined;
      const cell = (frame?.x ?? 0) + column;
      return {
        kind:
          span && cell >= span.start && cell <= span.end
            ? WorkstreamClickKind.ShowWaiting
            : WorkstreamClickKind.None,
      };
    }
    switch (hit.target) {
      case WorkstreamMouseTarget.Agents: {
        const action = resolveWorkstreamAgentsMouse({
          wheel: 0,
          click: true,
          row: hit.row,
          window: {
            offset: agentsOffsetRef.current,
            lines: agentsWindow.lines,
          },
          lineCount: agentsLines.length,
          rows: agentsListRows,
          items,
          selectedIndex,
          column: hit.column ?? 0,
          columns: agentsColumns,
        });
        const rowStart = hit.origin?.column ?? 0;
        if (action.kind === WorkstreamAgentsMouseActionKind.OpenPullRequest) {
          return {
            kind: WorkstreamClickKind.AgentPullRequest,
            index: action.index,
            url: action.url,
            columns: {
              start: rowStart + action.columns.start,
              end: rowStart + action.columns.end,
            },
          };
        }
        const reference =
          action.kind === WorkstreamAgentsMouseActionKind.Activate
            ? getReferenceClick(column, row)
            : undefined;
        if (reference) return reference;
        const item =
          action.kind === WorkstreamAgentsMouseActionKind.Activate
            ? items[action.index]
            : undefined;
        if (action.kind !== WorkstreamAgentsMouseActionKind.Activate || !item) {
          return { kind: WorkstreamClickKind.None };
        }
        return {
          kind: WorkstreamClickKind.Agent,
          index: action.index,
          action: getDroidsListEnterAction(item),
        };
      }
      case WorkstreamMouseTarget.PullRequests: {
        // On the PRs tab's list a click selects a pull request, opening it
        // on its number.
        const action = resolveWorkstreamPullRequestClick(
          pullRequestsTab
            ? {
                row: hit.row,
                column: hit.column ?? 0,
                pullRequests: shownPullRequests,
                offset: pullRequestsTabOffsetRef.current,
                listRows: pullRequestTabListRows,
              }
            : {
                row: hit.row,
                column: hit.column ?? 0,
                pullRequests: shownPullRequests,
                offset: pullRequestsShownFrom,
                listRows: pullRequestListRows,
              }
        );
        if (action.kind === WorkstreamPullRequestClickKind.None) {
          return { kind: WorkstreamClickKind.None };
        }
        // Past the row's own number, its title can cite another request.
        const reference =
          action.kind === WorkstreamPullRequestClickKind.Open
            ? undefined
            : getReferenceClick(column, row);
        if (reference) return reference;
        return {
          kind: pullRequestsTab
            ? WorkstreamClickKind.PullRequestsTabRow
            : WorkstreamClickKind.PullRequest,
          url: action.url,
          open: action.kind === WorkstreamPullRequestClickKind.Open,
        };
      }
      case WorkstreamMouseTarget.PullRequestDetails: {
        if (!detailsLayout || selectedPullRequestUrl === undefined) {
          return { kind: WorkstreamClickKind.None };
        }
        const action = resolvePullRequestDetailsClick(
          detailsLayout,
          detailsScrollRows,
          {
            row: hit.row,
            column: hit.column ?? 0,
            url: selectedPullRequestUrl,
          }
        );
        return action
          ? { kind: WorkstreamClickKind.PullRequestDetail, action }
          : { kind: WorkstreamClickKind.None };
      }
      case WorkstreamMouseTarget.LeftTabs: {
        const tabHit = hitTestPaneTabs(leftTabLayout, hit.column ?? 0);
        switch (tabHit.kind) {
          case WorkstreamTabHitKind.None:
            return { kind: WorkstreamClickKind.None };
          case WorkstreamTabHitKind.Show:
          case WorkstreamTabHitKind.Close: {
            const barStart = hit.origin?.column ?? 0;
            return {
              kind: WorkstreamClickKind.Tab,
              key: tabHit.key,
              close: tabHit.kind === WorkstreamTabHitKind.Close,
              shown: tabHit.key === activeTabKey,
              columns: {
                start: barStart + tabHit.columns.start,
                end: barStart + tabHit.columns.end,
              },
            };
          }
          default:
            return assertNever(tabHit);
        }
      }
      case WorkstreamMouseTarget.SidebarTabs: {
        const tabHit = hitTestPaneTabs(sidebarTabLayout, hit.column ?? 0);
        const tab =
          tabHit.kind === WorkstreamTabHitKind.None
            ? undefined
            : SIDEBAR_TABS.find((key) => key === tabHit.key);
        if (!tab || tabHit.kind === WorkstreamTabHitKind.None) {
          return { kind: WorkstreamClickKind.None };
        }
        const barStart = hit.origin?.column ?? 0;
        return {
          kind: WorkstreamClickKind.SidebarTab,
          tab,
          shown: tab === sidebarTab,
          columns: {
            start: barStart + tabHit.columns.start,
            end: barStart + tabHit.columns.end,
          },
        };
      }
      case WorkstreamMouseTarget.LeadChat: {
        // A drawn link, else a `#N` reference, in fullscreen's order: on an
        // open call's call rows a link takes the click, on any other row
        // that folds the fold does, and a link takes it everywhere else.
        const getLink = (): WorkstreamClick | undefined => {
          const frame = frameRef.current;
          const chatArea = selectionAreas.get(MouseSelectionAreaKind.Chat);
          const link =
            frame && chatArea
              ? getFrameLinkAt(frame, chatArea, column, row)
              : undefined;
          return link
            ? {
                kind: WorkstreamClickKind.Link,
                url: link.url,
                spans: link.spans,
              }
            : getReferenceClick(column, row);
        };
        const linkFirst = chatViewport.linksWinAt(hit.row) && getLink();
        if (linkFirst) return linkFirst;
        const id = chatViewport.getClickId(hit.row);
        if (id !== undefined) {
          return { kind: WorkstreamClickKind.Fold, line: hit.row, id };
        }
        return getLink() ?? { kind: WorkstreamClickKind.None };
      }
      // The card's options and buttons, in the composer's place.
      case WorkstreamMouseTarget.Composer: {
        const promptHit = cardTakesPointer(hit.target)
          ? getPressableMouseTargetHit(card.mouseTargets, { column, row })
          : undefined;
        return promptHit
          ? { kind: WorkstreamClickKind.Prompt, column, row, ...promptHit }
          : { kind: WorkstreamClickKind.None };
      }
      case WorkstreamMouseTarget.LeadChatNewer:
        return {
          kind:
            chatRowsBelow > 0
              ? WorkstreamClickKind.JumpNewest
              : WorkstreamClickKind.None,
        };
      // An agent tab's details row, or a banner over the chat.
      case WorkstreamMouseTarget.Orchestrator:
        return (
          getReferenceClick(column, row) ?? { kind: WorkstreamClickKind.None }
        );
      default:
        return { kind: WorkstreamClickKind.None };
    }
  };
  // The cells a hovering pointer tints: those of what a click there acts
  // on, a row across its pane or the text it clicks.
  const getClickHover = (
    click: WorkstreamClick,
    hit: WorkstreamMouseHit,
    row: number
  ): MouseHover | undefined => {
    if (!doesWorkstreamClickAct(click)) return undefined;
    const frame = frameRef.current;
    // Text the last frame draws on a row, from the column `from` on.
    const findDrawn = (frameRow: number, text: string, from: number) => {
      const span =
        frame &&
        findFrameText(frame.cells[frame.y + frameRow], text, frame.x + from);
      return (
        span &&
        createMouseHover(
          [
            {
              row: frameRow,
              start: span.start - frame.x,
              end: span.end - frame.x,
            },
          ],
          { text }
        )
      );
    };
    const { origin, width: textWidth = 0 } = hit;
    // A row of the list or chat hit, `listRow` rows from its first, across its text.
    const acrossRow = (listRow: number) =>
      origin && {
        row: origin.row + listRow,
        start: origin.column,
        end: origin.column + textWidth - 1,
      };
    switch (click.kind) {
      case WorkstreamClickKind.None:
        return undefined;
      case WorkstreamClickKind.ShowWaiting:
        return notice === undefined
          ? undefined
          : findDrawn(WORKSTREAM_CONTROL_HEADER_ROW, notice, 0);
      case WorkstreamClickKind.Agent:
        return createMouseHover(
          agentsWindow.lines.flatMap((line, index) => {
            const span =
              line.kind !== DroidsListLineKind.Gap &&
              line.itemIndex === click.index
                ? acrossRow(index)
                : undefined;
            return span ? [span] : [];
          })
        );
      case WorkstreamClickKind.AgentPullRequest:
        return createMouseHover([{ row, ...click.columns }]);
      case WorkstreamClickKind.Link:
      case WorkstreamClickKind.Prompt:
        return createMouseHover(click.spans);
      case WorkstreamClickKind.PullRequestReference:
        return createMouseHover([{ row, ...click.columns }], {
          text: click.text,
        });
      case WorkstreamClickKind.PullRequest:
      case WorkstreamClickKind.PullRequestsTabRow:
      case WorkstreamClickKind.PullRequestDetail: {
        const span = acrossRow(hit.row);
        return span && createMouseHover([span]);
      }
      case WorkstreamClickKind.SidebarTab:
        return createMouseHover([{ row, ...click.columns }]);
      case WorkstreamClickKind.Tab:
        return createMouseHover([{ row, ...click.columns }], {
          contrastGlyph: click.close,
        });
      case WorkstreamClickKind.Fold:
        return createMouseHover(
          getChatFoldLines(click.line).flatMap((chatRow) => {
            const span = acrossRow(chatRow);
            return span ? [span] : [];
          })
        );
      case WorkstreamClickKind.JumpNewest:
        return origin
          ? findDrawn(
              origin.row,
              getLeadChatNewerLabel(chatRowsBelow),
              origin.column
            )
          : undefined;
      default:
        return assertNever(click);
    }
  };
  const runClick = (click: WorkstreamClick) => {
    switch (click.kind) {
      case WorkstreamClickKind.None:
        break;
      case WorkstreamClickKind.ShowWaiting:
        showNextWaiting();
        break;
      case WorkstreamClickKind.Agent:
        select(click.index);
        applyDroidsListAction(click.action, listHandlers);
        break;
      case WorkstreamClickKind.AgentPullRequest:
        select(click.index);
        void openBrowser(click.url);
        break;
      case WorkstreamClickKind.PullRequest:
        setHighlightedPullRequestUrl(click.url);
        if (click.open) void openBrowser(click.url);
        break;
      case WorkstreamClickKind.PullRequestsTabRow:
        pickPullRequest(click.url);
        if (click.open) void openBrowser(click.url);
        break;
      case WorkstreamClickKind.PullRequestDetail:
        switch (click.action.kind) {
          case WorkstreamPullRequestDetailActionKind.Fold:
            toggleDetailsSection(click.action.section);
            break;
          case WorkstreamPullRequestDetailActionKind.Open:
            void openBrowser(click.action.url);
            break;
          default:
            assertNever(click.action);
        }
        break;
      case WorkstreamClickKind.Tab:
        if (click.close) closeLeftTab(click.key);
        else leftTabs.show(click.key);
        break;
      case WorkstreamClickKind.SidebarTab:
        showSidebarTab(click.tab);
        break;
      case WorkstreamClickKind.Link:
        void openBrowser(click.url, { sensitive: true });
        break;
      case WorkstreamClickKind.PullRequestReference:
        void openBrowser(click.url);
        break;
      case WorkstreamClickKind.Fold:
        chatViewport.click(click.line);
        break;
      case WorkstreamClickKind.JumpNewest:
        followNewest();
        break;
      case WorkstreamClickKind.Prompt:
        pressMouseTarget(card.mouseTargets, click.column, click.row);
        break;
      default:
        assertNever(click);
    }
  };
  // The shape under a hovering pointer and the target tinted there, by the
  // same hit-tests a click uses.
  const resolveHover = (
    { column, row }: MouseHoverCell,
    tint: boolean
  ): MouseHoverTarget => {
    if (tooSmall || paneOpen) {
      return { shape: PointerShape.Default, hover: undefined };
    }
    switch (
      hitTestWorkstreamBorder(
        paneSizes,
        { focus, frame: { width, height, content: sidebarContent } },
        column,
        row
      )
    ) {
      case WorkstreamBorder.Split:
        return { shape: PointerShape.ColumnResize, hover: undefined };
      case WorkstreamBorder.Agents:
        return { shape: PointerShape.RowResize, hover: undefined };
      default:
        break;
    }
    const hit = hitTest(column, row);
    const click = resolveClick(hit, column, row);
    return {
      shape: doesWorkstreamClickAct(click)
        ? PointerShape.Pointer
        : PointerShape.Default,
      hover: tint ? getClickHover(click, hit, row) : undefined,
    };
  };
  const hover = useMouseHover({
    mouseOn,
    shown: hoverShown,
    frameRef,
    resolve: resolveHover,
  });
  const showCopyNotice = useMouseCopyNotice(
    roster.setFeedback,
    (copyNotice) => copyNotice.text
  );
  const selection = useMouseSelection({
    frameRef,
    areas: selectionAreas,
    active: hoverShown,
    onCopy: (text, gesture) => {
      copyMouseSelection(
        text,
        gesture,
        TuiCopySurface.Workstream,
        showCopyNotice
      );
    },
  });
  // A click acts on what its release finds under its press, so it reads the
  // panes as last drawn.
  const resolveClickAt = (column: number, row: number) =>
    resolveClick(hitTest(column, row), column, row);
  const click = useMouseClick({
    selection,
    // By value: a chat or list that moved under the held button leaves
    // another click there, which the release must not run. An agent's
    // click is its row's droid, since a preview update rebuilds its action.
    // A prompt's is the prompt's round where the card lays it out, since
    // the next one, or a resize, draws other boxes over the same cells. A
    // press on the card from the sidebar gives it the keys, which draws its
    // options before the release finds the one pressed; it must still have
    // arrived after the card was drawn.
    getTarget: (column, row) => {
      const clicked = resolveClickAt(column, row);
      const hit = hitTest(column, row);
      if (
        promptView &&
        (clicked.kind === WorkstreamClickKind.Prompt ||
          (cardCovers &&
            !cardFocused &&
            hit.target === WorkstreamMouseTarget.Composer &&
            isPromptInputFresh(
              card.place,
              promptView.round ?? promptView.requestId
            )))
      ) {
        return JSON.stringify({
          kind: WorkstreamClickKind.Prompt,
          request: promptView.requestId,
          round: promptView.round,
          rows: promptView.rows,
          origin: hit.origin,
          width: hit.width,
        });
      }
      return JSON.stringify(
        clicked.kind === WorkstreamClickKind.Agent
          ? { kind: clicked.kind, id: items[clicked.index]?.id }
          : clicked
      );
    },
    onClick: ({ column, row }) => {
      const clicked = resolveClickAt(column, row);
      runClick(clicked);
      return doesWorkstreamClickAct(clicked);
    },
    showNotice: showCopyNotice,
    onPressTaken: forgetPress,
    isActive: hoverShown,
  });
  // An item's tab has no draft to keep, so Ctrl+W closes it at once, and no
  // composer: `i` shows the orchestrator's, and the chords that would act on
  // its hidden chat or composer do nothing.
  const handleItemTabKey = (event: KeyEvent): boolean => {
    if (isCtrlLetter(event, 'w')) {
      closeLeftTab(activeTabKey);
      return true;
    }
    if (plainChar(event) === 'i') {
      leftTabs.show(leadId);
      return true;
    }
    return [chords.ctrlS, chords.autonomyCycle, chords.ctrlO].some((chord) =>
      matchKeyboardChord(event, chord)
    );
  };
  // The draft as typed, since a burst of keys runs before a redraw.
  const isDraftEmptyNow = () => {
    const { text, attachments } = draft.store.getState().active;
    return text.trim() === '' && !hasChatDraftAttachments(attachments);
  };
  const handleKey = (event: KeyEvent): boolean => {
    // Terminals can drop a release outside the window, and only another
    // mouse report would end the drag; a key press ends it too.
    endDrag();
    selection.cancel();
    click.cancel();
    if (roster.feedback !== undefined) roster.setFeedback(undefined);
    if (roster.dialog) {
      return handleMissionRosterDialogKey(event, roster.dialog, {
        ...roster,
        stop: (dialog) => moveOnAfter(dialog, roster.stop(dialog)),
        archive: (dialog) => moveOnAfter(dialog, roster.archive(dialog)),
      });
    }
    if (queuedReviewing) return false;
    if (matchKeyboardChord(event, chords.workstreamSidebarToggle)) {
      toggleFocus();
      return true;
    }
    // The composer takes Tab for its suggestions and hands the rest back
    // through onTab; a prompt in its place leaves Tab here.
    if ((!composerActive || cardFocused) && isKey(event, NamedKey.Tab)) {
      stepLoop(event.modifiers.shift ? -1 : 1);
      return true;
    }
    if (composerFocused && shownItem) return handleItemTabKey(event);
    // Ctrl+W deletes a word while the draft has text, as in a shell, and
    // closes the tab only once nothing is drafted, attachments and parked
    // drafts included. A prompt in the composer's place may be typing an
    // answer, so it gets the key.
    if (composerFocused && isCtrlLetter(event, 'w')) {
      if (
        cardFocused ||
        !isDraftEmptyNow() ||
        draft.store.getState().shelf.length > 0
      ) {
        return false;
      }
      closeLeftTab(activeTabKey);
      return true;
    }
    if (!promptTakesCtrlO && matchKeyboardChord(event, chords.ctrlO)) {
      if (ctrlOCyclesFolds) cycleChatFolds();
      else toggleTranscript();
      return true;
    }
    // While nothing is drafted to send, Enter shows the queued form the
    // user hid and Ctrl+X skips the set it would show first.
    if (composerFocused && cardShown && queuedView) {
      const enter = isKey(event, NamedKey.Return, {
        ctrl: false,
        shift: false,
        altFamily: false,
      });
      const skip =
        !enter && !queueTakesCtrlX && matchKeyboardChord(event, chords.ctrlX);
      if ((enter || skip) && isDraftEmptyNow()) {
        if (enter) queuedView.onOpen();
        else queuedView.onSkip();
        return true;
      }
    }
    return composerFocused ? handleChatKey(event) : handleSidebarKey(event);
  };
  // A prompt in the composer's place takes the keys left over, so its
  // handler runs after this one, which keeps the pane's own keys.
  useKeypressHandler(handleKey, {
    layer: cardFocused ? KeypressLayer.Overlay : KeypressLayer.Navigation,
    isActive: !tooSmall && !paneOpen && !covered,
  });
  useImperativeHandle(
    ref,
    () => ({
      handleEsc: () => {
        // Too small, an open pane isn't drawn, so it can't take the Esc,
        // and Workstream Control stays open until the frame grows back.
        if (tooSmall) return true;
        // The open pane closes on Esc itself.
        if (paneOpen) return false;
        // A rename being saved keeps its dialog until it lands.
        if (roster.dialog) {
          if (!roster.saving) roster.setDialog(undefined);
          return true;
        }
        // The review closed on the key already; nothing else takes it.
        if (queuedReviewing) return true;
        if (selection.clear()) return true;
        if (focus === WorkstreamFocus.Sidebar) {
          setFocus(WorkstreamFocus.Composer);
          return true;
        }
        if (itemTabShown) {
          setFocus(WorkstreamFocus.Sidebar);
          return true;
        }
        if (transcript) {
          setTranscript(undefined);
          followNewest();
          return true;
        }
        // The composer's own Esc closes its menus first, and a prompt in its
        // place takes it as in the main chat.
        return false;
      },
      clearDraft,
      getShownSessionId: () => tabDroid.sessionId,
    }),
    [
      tooSmall,
      paneOpen,
      queuedReviewing,
      selection,
      focus,
      itemTabShown,
      transcript,
      followNewest,
      clearDraft,
      tabDroid.sessionId,
    ]
  );
  const handleMouse = (event: MouseEvent): KeypressHandlerResult => {
    if (event.action === MouseAction.Move) return false;
    // An open pane takes every report but the sidebar's wheel.
    if (
      paneOpen &&
      !(
        (event.action === MouseAction.WheelUp ||
          event.action === MouseAction.WheelDown) &&
        scrollsSidebarAt(event.column, event.row)
      )
    ) {
      return false;
    }
    if (event.action === MouseAction.Press && roster.feedback !== undefined) {
      roster.setFeedback(undefined);
    }
    // A click's and a selection's drag and release come ahead of the
    // borders, which take every drag report.
    const followed = click.follow(event) || selection.follow(event);
    if (followed) {
      if (event.action === MouseAction.Release) {
        hover.point({ column: event.column, row: event.row });
      } else {
        hover.forget();
      }
      return followed;
    }
    if (
      handleBorderMouse(event, {
        focus,
        frame: { width, height, content: sidebarContent },
      })
    ) {
      // A dragged border leaves the cell it was pressed in, but every release
      // (a click's too) comes from the cell the pointer rests in.
      if (event.action === MouseAction.Release) {
        hover.point({ column: event.column, row: event.row });
      } else {
        hover.forget();
      }
      return true;
    }
    hover.point({ column: event.column, row: event.row });
    const direction =
      event.action === MouseAction.WheelUp
        ? 1
        : event.action === MouseAction.WheelDown
          ? -1
          : 0;
    const leftPress =
      event.action === MouseAction.Press && event.button === MouseButton.Left;
    if (direction === 0 && !leftPress) return true;
    // An open dialog keeps the keys, so no click moves them elsewhere.
    if (leftPress && roster.dialog) return true;
    const hit = hitTest(event.column, event.row);

    if (leftPress) {
      const target =
        event.row === WORKSTREAM_CONTROL_HEADER_ROW ? undefined : hit.target;
      if (target !== undefined && isWorkstreamSidebarTarget(target)) {
        setFocus(WorkstreamFocus.Sidebar);
      } else {
        switch (target) {
          case WorkstreamMouseTarget.Orchestrator:
          case WorkstreamMouseTarget.LeftTabs:
          case WorkstreamMouseTarget.LeadChat:
          case WorkstreamMouseTarget.LeadChatNewer:
          case WorkstreamMouseTarget.Composer:
            setFocus(WorkstreamFocus.Composer);
            break;
          default:
            break;
        }
      }
      selection.press(event);
      click.press(event);
      // A press on the card from the sidebar gives it the keys, which its
      // release must find drawn with them even when it came in the same read.
      return hit.target === WorkstreamMouseTarget.Composer &&
        cardCovers &&
        !cardFocused
        ? 'commit'
        : true;
    }
    const next = getWheelRows(wheelRef.current, performance.now());
    wheelRef.current = next.wheel;
    const wheel = direction * next.rows;
    if (wheel === 0) return true;
    // What the pointer rests on scrolls away under it.
    hover.hideTint();
    switch (hit.target) {
      case WorkstreamMouseTarget.Agents: {
        const action = resolveWorkstreamAgentsMouse({
          wheel,
          click: false,
          row: hit.row,
          window: {
            offset: agentsOffsetRef.current,
            lines: agentsWindow.lines,
          },
          lineCount: agentsLines.length,
          rows: agentsListRows,
          items,
          selectedIndex,
          column: hit.column ?? 0,
          columns: agentsColumns,
        });
        if (action.kind === WorkstreamAgentsMouseActionKind.Scroll) {
          agentsOffsetRef.current = action.scroll.offset;
          setAgentsScroll(action.scroll);
        }
        return true;
      }
      case WorkstreamMouseTarget.PullRequests:
        if (pullRequestsTab) {
          scrollPullRequestList(-wheel);
          return true;
        }
        setPullRequestOffset((offset) =>
          clampListOffset(
            clampListOffset(
              offset,
              shownPullRequests.length,
              pullRequestListRows
            ) - wheel,
            shownPullRequests.length,
            pullRequestListRows
          )
        );
        return true;
      case WorkstreamMouseTarget.PullRequestDetails:
        scrollPullRequestsTab(-wheel);
        return true;
      case WorkstreamMouseTarget.LeadChat:
      case WorkstreamMouseTarget.LeadChatNewer:
        scrollChat(wheel);
        return true;
      default:
        return true;
    }
  };
  useMouseHandler(handleMouse, {
    layer: KeypressLayer.Navigation,
    isActive: mouseOn && !tooSmall && !covered,
    renderBetweenEvents: false,
  });

  useMouseHandler(
    (event) => {
      if (event.action !== MouseAction.Move) return false;
      // No button is held, so a drag whose release went missing is over.
      endDrag();
      selection.cancel();
      click.cancel();
      const cell = { column: event.column, row: event.row };
      hover.move(cell);
      // Only the card holds targets, so a move elsewhere is off them all
      // without looking.
      if (
        card.mouseTargets.size > 0 &&
        cardTakesPointer(hitTest(cell.column, cell.row).target)
      ) {
        // A highlight the move changed must draw before a key acts on it.
        return promptHover.move(cell) ? 'commit' : true;
      }
      promptHover.leave();
      return true;
    },
    {
      layer: KeypressLayer.Navigation,
      isActive: hoverShown,
      renderBetweenEvents: false,
    }
  );
  // Any key hides the tint, ahead of whatever takes the key.
  useKeypressHandler(
    () => {
      hover.hideTint();
      return false;
    },
    { layer: KeypressLayer.System, isActive: hoverShown }
  );

  const title = safeDroidText(model.missionTitle);
  const frameWidth = Math.max(3, width);

  const scrollKey = process.platform === 'darwin' ? 'Option+↑↓' : 'PgUp/PgDn';
  const closeHint = {
    key: getWorkstreamControlChord().label,
    label: t('common:workstreamControl.hintClose'),
  };
  const selectTextHint: WorkstreamFooterHint[] = mouseOn
    ? [
        {
          key: t('common:workstreamControl.hintSelectTextKey'),
          label: t('common:workstreamControl.hintSelectText'),
          dropRank: 0.5,
        },
      ]
    : [];
  const followHint: WorkstreamFooterHint[] = chatViewport.scrolled
    ? [
        {
          key: formatChordLabelForKeyHint(chords.transcriptJumpNewest.label),
          label: t('common:workstreamControl.hintFollow'),
          dropRank: 4,
        },
      ]
    : [];
  const sidebarHint = {
    key: formatChordLabelForKeyHint(chords.workstreamSidebarToggle.label),
    label: t('common:workstreamControl.hintSidebar'),
  };
  const nextTabHint = {
    key: 'Tab',
    label: t('common:workstreamControl.hintNextTab'),
  };
  // A prompt in the composer's place keeps Ctrl+W, and says its own keys.
  const closeTabHint: WorkstreamFooterHint[] =
    (tabNode || shownItem) && !cardFocused
      ? [
          {
            key: 'Ctrl+W',
            label: t('common:workstreamControl.hintCloseTab'),
            dropRank: 4.5,
          },
        ]
      : [];
  // With spaces, every tab's draft is still empty, so only ← is text.
  const droidsViewHintKey =
    (draftUntouched
      ? chatInputNavigation.emptyLeft
      : chatInputNavigation.droidsViewShortcut) &&
    getDroidsViewHintKey(draftUntouched, formatChordLabelForKeyHint);
  const droidsViewHint: WorkstreamFooterHint[] =
    droidsViewHintKey && !cardFocused
      ? [
          {
            key: droidsViewHintKey,
            label: t('common:workstreamControl.breadcrumbDroids'),
            dropRank: 2.5,
          },
        ]
      : [];
  // As `?` opens help only from an empty composer.
  const helpHint: WorkstreamFooterHint[] =
    chatInputNavigation.openHelp && draftUntouched && !cardFocused
      ? [
          {
            key: '?',
            label: t('common:workstreamControl.hintHelp'),
            dropRank: 1.5,
          },
        ]
      : [];
  const getComposerHints = (
    toSidebar: WorkstreamFooterHint
  ): WorkstreamFooterHint[] => [
    ...(cardFocused
      ? []
      : [
          {
            key: 'Enter',
            label: enterAnswers
              ? t('common:workstreamControl.answerCard.hintAnswer')
              : t('common:workstreamControl.hintSend'),
          },
        ]),
    { ...nextTabHint, dropRank: 5 },
    ...closeTabHint,
    toSidebar,
    ...droidsViewHint,
    ...helpHint,
    {
      key: scrollKey,
      label: t('common:workstreamControl.hintScroll'),
      dropRank: 3,
    },
    ...followHint,
    ...(hasTranscript && !promptTakesCtrlO
      ? [
          {
            key: chords.ctrlO.label,
            label: ctrlOCyclesFolds
              ? ctrlOUnfolds
                ? t('common:workstreamControl.hintUnfold')
                : t('common:workstreamControl.hintFold')
              : t('common:workstreamControl.hintTranscript'),
            dropRank: mouseOn ? 0.8 : 3.5,
          },
        ]
      : []),
    closeHint,
    ...selectTextHint,
  ];
  // The Agents tab's keys give way first: Archive, Rename, Stop, then the
  // grouping.
  const agentsTabHints: WorkstreamFooterHint[] = agentsTab
    ? [
        ...(showMachines
          ? [
              {
                key: chords.ctrlG.label,
                label: byMachine
                  ? t('common:workstreamControlAgents.hintByStatus')
                  : t('common:workstreamControlAgents.hintByMachine'),
                dropRank: 4,
              },
            ]
          : []),
        ...(selectedAgent
          ? [
              {
                key: chords.ctrlK.label,
                label: t('common:workstreamControlAgents.hintStop'),
                dropRank: 3,
              },
              {
                key: chords.ctrlR.label,
                label: t('common:workstreamControlAgents.hintRename'),
                dropRank: 2,
              },
              {
                key: chords.ctrlX.label,
                label: t('common:workstreamControlAgents.hintArchive'),
                dropRank: 1,
              },
            ]
          : []),
      ]
    : [];
  const enterHint = getWorkstreamEnterHint(selectedItem);
  const sidebarEscapeHint = {
    key: 'Esc',
    label: wide
      ? t('common:workstreamControl.hintComposer')
      : tabNode
        ? truncateEndByDisplayWidth(
            getDroidTitle(tabNode.droid),
            WORKSTREAM_CONTROL_HINT_TAB_NAME_WIDTH
          )
        : t('common:workstreamControl.orchestrator'),
  };
  // Next tab gives way first, then scrolling the details, folding and
  // messaging the pull request's session.
  const pullRequestsTabHints: WorkstreamFooterHint[] = [
    { ...nextTabHint, dropRank: 1 },
    ...(selectedPullRequest
      ? [
          { key: '↑↓', label: t('common:workstreamControl.hintSelect') },
          {
            key: 'Enter',
            label: t('common:workstreamControlPullRequests.hintOpenInBrowser'),
          },
        ]
      : []),
    ...(pullRequestOwnerId === undefined
      ? []
      : [
          {
            key: 'a',
            label:
              pullRequestOwnerId === leadId
                ? t(
                    'common:workstreamControlPullRequests.hintMessageOrchestrator'
                  )
                : t('common:workstreamControlPullRequests.hintMessageAgent'),
            dropRank: 3,
          },
        ]),
    ...(detailsLayout?.folds
      ? [
          {
            key: 'c/r/f',
            label: t('common:workstreamControlPullRequests.hintFold'),
            dropRank: 2.5,
          },
        ]
      : []),
    ...(detailsOverflow
      ? [
          {
            key: scrollKey,
            label: t('common:workstreamControlPullRequests.hintScrollDetails'),
            dropRank: 2,
          },
        ]
      : []),
    sidebarEscapeHint,
    closeHint,
    ...selectTextHint,
  ];
  // An open pane says its own keys.
  const hints: WorkstreamFooterHint[] = paneOpen
    ? []
    : pullRequestsTab && !composerFocused
      ? pullRequestsTabHints
      : !composerFocused
        ? [
            nextTabHint,
            ...(items.length > 0
              ? [
                  {
                    key: '↑↓',
                    label: t('common:workstreamControl.hintSelect'),
                  },
                  ...(enterHint ? [{ key: 'Enter', label: enterHint }] : []),
                ]
              : []),
            ...(needsYou > 0 || answerable
              ? [
                  {
                    key: 'Space',
                    label: t('common:workstreamControl.answerCard.hintAnswer'),
                    dropRank: 7,
                  },
                ]
              : []),
            ...agentsTabHints,
            {
              key: scrollKey,
              label: t('common:workstreamControl.hintScroll'),
              dropRank: 6,
            },
            sidebarEscapeHint,
            closeHint,
            ...selectTextHint,
          ]
        : transcript
          ? [
              {
                key: `${chords.ctrlO.label}/Esc`,
                label: t('common:workstreamControl.hintBackToChat'),
              },
              {
                key: scrollKey,
                label: t('common:workstreamControl.hintScroll'),
                dropRank: 3,
              },
              { ...nextTabHint, dropRank: 5 },
              ...closeTabHint,
              ...(process.platform === 'darwin'
                ? [
                    {
                      key: 'PgUp/PgDn',
                      label: t('common:workstreamControl.hintPage'),
                      dropRank: 1,
                    },
                  ]
                : []),
              ...followHint,
              sidebarHint,
              closeHint,
              ...selectTextHint,
            ]
          : shownItem
            ? [
                { key: 'Esc', label: sidebarHint.label },
                ...closeTabHint,
                {
                  key: 'i',
                  label: t('common:workstreamControl.orchestrator'),
                  dropRank: 1.2,
                },
                { ...nextTabHint, dropRank: 1 },
                closeHint,
                ...selectTextHint,
              ]
            : getComposerHints(sidebarHint);
  const footerWidth = contentWidth - 2;
  const fittedHints = fitFooterHints(hints, footerWidth);
  // Esc reaches the sidebar from an empty composer; the hint says so only
  // when the longer key costs no other hint.
  const escapeHints =
    composerFocused &&
    !cardFocused &&
    !transcript &&
    !shownItem &&
    !paneOpen &&
    composerEscape === LeadComposerEscape.FocusSidebar
      ? fitFooterHints(
          getComposerHints({
            ...sidebarHint,
            key: `${formatChordLabelForKeyHint(chords.workstreamSidebarToggle.label)}/Esc`,
          }),
          footerWidth
        )
      : undefined;
  const footerHints =
    escapeHints?.length === fittedHints.length ? escapeHints : fittedHints;
  const footerNotice = getWorkstreamFooterNotice(exitArmed, roster.feedback);

  // Where the tab bars' rule, and the one over the pull requests or the PRs
  // tab's details, meet the borders and the split.
  const getJunctions = (tabRule: string, pullRequestsRule?: string) => {
    const junctions = new Map([[WORKSTREAM_CONTROL_TAB_BAR_ROWS - 1, tabRule]]);
    if (pullRequestsRule === undefined) return junctions;
    if (sidebar.pullRequestRows > 0) {
      junctions.set(
        WORKSTREAM_CONTROL_TAB_BAR_ROWS + sidebar.agentsRows,
        pullRequestsRule
      );
    }
    if (pullRequestTabRows && pullRequestTabRows.detailRows > 0) {
      junctions.set(
        WORKSTREAM_CONTROL_TAB_BAR_ROWS + pullRequestTabRows.listRows,
        pullRequestsRule
      );
    }
    return junctions;
  };
  const borderColor = (border: WorkstreamBorder) =>
    draggedBorder === border ? MC_COLORS.active : MC_COLORS.border;
  const tabListing =
    tabNode === undefined
      ? undefined
      : model.listedAgents.get(tabNode.droid.sessionId);

  return (
    <Box
      width={width}
      height={height}
      flexDirection="column"
      paintCells={
        hoverShown
          ? (cells, box) => {
              hover.paintCells?.(cells, box);
              selection.paint(cells, box, selectionAreas);
            }
          : undefined
      }
    >
      {transcripts.loads.map((load) => (
        <WorkstreamSessionLoader
          key={load.sessionId}
          load={load}
          onStart={transcripts.onLoadStart}
          onSettled={transcripts.onLoadSettled}
        />
      ))}
      {transcripts.syncedReads.map(
        ({ sessionId, machineId, delayMs, local, key }) => (
          <WorkstreamSyncedReader
            key={key}
            sessionId={sessionId}
            machineId={machineId}
            delayMs={delayMs}
            local={local}
            onRead={transcripts.onSyncedRead}
          />
        )
      )}
      {hoverShown ? <MousePointerHover hover={hover} /> : null}
      {hoverShown ? <MouseSelectionRedraw selection={selection} /> : null}
      {olderReads.map(({ sessionId, machineId, cursor, local, live }) =>
        live ? (
          <WorkstreamOlderLiveReader
            key={`live:${sessionId}:${cursor}`}
            sessionId={sessionId}
            cursor={cursor}
          />
        ) : (
          <WorkstreamSyncedReader
            key={`${sessionId}:${cursor}`}
            sessionId={sessionId}
            machineId={machineId}
            cursor={cursor}
            local={local}
            onRead={transcripts.onOlderSyncedRead}
          />
        )
      )}
      {showsSidebar && detailsLayout && selectedPullRequestUrl !== undefined ? (
        <>
          <PullRequestDetailsReader
            key={`${WorkstreamPullRequestReadGroup.Activity}\u0000${selectedPullRequestUrl}\u0000${detailsFingerprint}`}
            url={selectedPullRequestUrl}
            group={WorkstreamPullRequestReadGroup.Activity}
            version={detailsFingerprint}
          />
          <PullRequestDetailsReader
            key={`${WorkstreamPullRequestReadGroup.Files}\u0000${selectedPullRequestUrl}\u0000${detailsRevision}`}
            url={selectedPullRequestUrl}
            group={WorkstreamPullRequestReadGroup.Files}
            version={detailsRevision}
          />
        </>
      ) : null}
      {tooSmall ? (
        <FramedState frameWidth={frameWidth} frameHeight={height} title={title}>
          {[
            {
              line: t('common:workstreamControl.tooSmall'),
              color: MC_COLORS.active,
            },
            // What waits on the user stays in sight while no pane can show it.
            ...(needsYou > 0 || answerable
              ? [
                  {
                    line: `! ${t('common:workstreamControl.waitingOnYou', {
                      count: Math.max(needsYou, 1),
                    })}`,
                    color: COLORS.warning,
                  },
                ]
              : []),
            {
              line: t('common:workstreamControl.tooSmallHint', {
                width: WORKSTREAM_CONTROL_MIN_WIDTH,
                height: WORKSTREAM_CONTROL_MIN_HEIGHT,
              }),
              color: MC_COLORS.tertiary,
            },
            // Esc and q keep it open, so the frame names the way out.
            {
              line: `${closeHint.key} ${closeHint.label}`,
              color: MC_COLORS.tertiary,
            },
          ].map(({ line, color }) => (
            <FrameContentRow key={line} width={frameWidth - 2}>
              <Text color={color} wrap="truncate-end">
                {` ${line}`}
              </Text>
            </FrameContentRow>
          ))}
        </FramedState>
      ) : (
        <>
          <HLine width={width} left="┌" right="┐" />
          <FrameContentRow width={contentWidth}>
            <WorkstreamHeader
              title={title}
              machine={getLeadMachineName(
                lead.droid.machineId,
                model.machinesById.get(lead.droid.machineId),
                roster.templateNames
              )}
              machineVersion={getMachineDaemonVersionLabel(
                model.machinesById.get(lead.droid.machineId)?.daemonVersion
              )}
              workingDirectory={lead.droid.cwd}
              // The listing dates the lead; its transcript only once read whole.
              startedAt={model.listedLeadCreatedAt ?? leadView.startedAt}
              participantUsage={participantUsage}
              notice={notice}
              runState={getWorkstreamRunState(model)}
              width={contentWidth}
            />
          </FrameContentRow>
          {wide ? (
            <HLine width={width} mid="┬" midPos={layout.splitColumn} />
          ) : (
            <HLine width={width} />
          )}
        </>
      )}
      {/* A frame too small for the panes keeps the orchestrator's mounted,
          drawing nothing, so a send in flight can still hand back its draft. */}
      <Box height={paneRows} display={tooSmall ? 'none' : 'flex'}>
        {tooSmall ? null : (
          <VerticalRule
            height={paneRows}
            junctions={getJunctions(
              '├',
              wide || !showsSidebar ? undefined : '├'
            )}
          />
        )}
        <KeypressContext.Provider value={leadFields.keypress}>
          <MissionToolsMissionContext.Provider value={toolsMission}>
            <TranscriptShellSearchDialectContext.Provider
              value={shellSearchDialect}
            >
              <TranscriptWorkingDirectoryContext.Provider
                value={tabWorkingDirectory}
              >
                <MenuWheelPassThroughContext.Provider
                  value={menuWheelPassThrough}
                >
                  <LeadChatPane
                    hidden={!showsLead || tooSmall}
                    tabLayout={leftTabLayout}
                    activeTabKey={activeTabKey}
                    tabNote={tabNote}
                    itemPane={shownItem ? <Box flexGrow={1} /> : undefined}
                    details={
                      tabNode ? (
                        <AgentTabDetails
                          node={tabNode}
                          machine={model.machinesById.get(
                            tabNode.droid.machineId
                          )}
                          templateNames={roster.templateNames}
                          // The listing dates the agent; its transcript only once read whole.
                          startedAt={
                            tabListing?.createdAt ?? chatView.startedAt
                          }
                          listedUsage={tabListing?.usage}
                          width={chatWidth}
                        />
                      ) : undefined
                    }
                    items={chatItems}
                    width={tooSmall ? frameWidth : leadWidth}
                    chatWidth={chatWidth}
                    height={paneRows}
                    chatRows={chatRows}
                    focused={composerFocused}
                    transcript={transcript}
                    newCount={chatRowsBelow}
                    banner={banner}
                    card={card}
                    cardShown={cardShown}
                    cardBanner={cardBanner}
                    cardFocused={cardFocused}
                    enterAnswers={enterAnswers}
                    lineSkips={lineSkips}
                    awaitingApproval={awaitingApproval}
                    emptyText={
                      tabNode
                        ? getWorkstreamTranscriptStatusText(chatView.status)
                        : t('common:workstreamControl.leadChatEmpty')
                    }
                    sessionId={tabDroid.sessionId}
                    tab={{
                      cwd: tabDroid.cwd,
                      busy: isDroidInTurn(tabDroid),
                      compacting: tabCompacting,
                      placeholder: tabNode
                        ? t('common:workstreamControl.agentPlaceholder', {
                            name: getDroidTitle(tabNode.droid),
                          })
                        : t('common:workstreamControl.composerPlaceholder'),
                      orchestrator: leadOrchestrator,
                      commands: getTabCommands(tabDroid, tabNode),
                    }}
                    draft={draft}
                    draftOf={leftTabs.draftOf}
                    pane={leadPane}
                    onComposerRowsChange={reportComposerRows}
                    onComposerEscape={escapeComposer}
                    composerNavigation={chatInputNavigation}
                    onTab={stepLoop}
                    onChatCommand={onChatCommand}
                    // Snap back to the latest message, so a send from a scrolled pane shows.
                    onSend={followNewest}
                    composerApiRef={composerApiRef}
                    onDrawnRows={reportChatDrawnRows}
                    rowSources={rowSources}
                    queuedReviewSessionId={queuedReviewSessionId}
                    onQueuedReviewSessionIdChange={setQueuedReviewSessionId}
                    covered={covered}
                  />
                </MenuWheelPassThroughContext.Provider>
              </TranscriptWorkingDirectoryContext.Provider>
            </TranscriptShellSearchDialectContext.Provider>
          </MissionToolsMissionContext.Provider>
        </KeypressContext.Provider>
        {wide ? (
          <VerticalRule
            height={paneRows}
            junctions={getJunctions('┼', '├')}
            color={borderColor(WorkstreamBorder.Split)}
          />
        ) : null}
        {showsSidebar && !tooSmall ? (
          <Box width={sidebarWidth} height={paneRows} flexDirection="column">
            <PaneTabBar
              width={sidebarWidth}
              layout={sidebarTabLayout}
              activeKey={sidebarTab}
              focused={!composerFocused}
            />
            {pullRequestTabRows ? (
              <>
                <PullRequestsPane
                  pullRequests={shownPullRequests}
                  offset={pullRequestsTabOffset}
                  // The selection shows while the sidebar has the keys.
                  highlightedUrl={
                    composerFocused ? undefined : selectedPullRequestUrl
                  }
                  width={sidebarWidth}
                  rows={pullRequestTabRows.listRows}
                />
                {selectedPullRequest && detailsLayout ? (
                  <>
                    <Box height={1}>
                      <Text
                        color={borderColor(WorkstreamBorder.PullRequestList)}
                      >
                        {'─'.repeat(sidebarWidth)}
                      </Text>
                    </Box>
                    <PullRequestDetailsPane
                      row={selectedPullRequest}
                      layout={detailsLayout}
                      scroll={detailsScrollRows}
                      width={sidebarWidth}
                      rows={pullRequestTabRows.detailRows}
                    />
                  </>
                ) : null}
              </>
            ) : sidebar.agentsRows > 0 ? (
              <AgentsTable
                roster={roster}
                items={items}
                lines={agentsWindow.lines}
                // The selection shows while the sidebar has the keys.
                focusedIndex={composerFocused ? -1 : selectedIndex}
                width={sidebarWidth}
                rows={sidebar.agentsRows}
                columns={agentsColumns}
                byMachine={byMachine}
              />
            ) : null}
            {sidebarDialog ? (
              <MissionRosterDialogView
                roster={roster}
                dialog={sidebarDialog}
                width={sidebarWidth}
                rows={dialogRows}
              />
            ) : null}
            {sidebar.pullRequestRows > 0 ? (
              <>
                <Box height={1}>
                  <Text color={borderColor(WorkstreamBorder.Agents)}>
                    {'─'.repeat(sidebarWidth)}
                  </Text>
                </Box>
                <PullRequestsPane
                  pullRequests={shownPullRequests}
                  offset={pullRequestsShownFrom}
                  highlightedUrl={highlightedPullRequestUrl}
                  width={sidebarWidth}
                  rows={sidebar.pullRequestRows}
                />
              </>
            ) : null}
          </Box>
        ) : null}
        {tooSmall ? null : (
          <VerticalRule
            height={paneRows}
            junctions={getJunctions('┤', showsSidebar ? '┤' : undefined)}
          />
        )}
      </Box>
      {tooSmall ? null : (
        <>
          {wide ? (
            <HLine width={width} mid="┴" midPos={layout.splitColumn} />
          ) : (
            <HLine width={width} />
          )}
          {footerNotice !== undefined ? (
            <FrameContentRow width={contentWidth}>
              <Text color={COLORS.warning} wrap="truncate-end">
                {` ${footerNotice}`}
              </Text>
            </FrameContentRow>
          ) : sidebarDialog ? (
            <FrameContentRow width={contentWidth}>
              <Text color={MC_COLORS.tertiary} wrap="truncate-end">
                {` ${getMissionRosterDialogHint(sidebarDialog)}`}
              </Text>
            </FrameContentRow>
          ) : (
            <MissionControlFooterHints
              parts={footerHints}
              contentWidth={contentWidth}
            />
          )}
          <HLine width={width} left="└" right="┘" />
        </>
      )}
    </Box>
  );
});
