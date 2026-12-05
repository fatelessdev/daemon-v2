import { Box, type DOMElement, Text } from 'ink';
import {
  type Dispatch,
  memo,
  type ReactNode,
  type RefObject,
  type SetStateAction,
  useCallback,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import { v4 as uuidv4 } from 'uuid';

import { PullRequestCheckStatus } from '@factory/common/api/pull-requests';
import {
  getQueuedUserMessageDisplayGroup,
  QueuedUserMessageDisplayGroup,
} from '@factory/daemon-sdk';
import { SessionLoadState } from '@factory/droid-sdk-core/protocol/daemon';
import { SessionNotificationType } from '@factory/droid-sdk-core/protocol/droid';
import { SessionOrigin } from '@factory/droid-sdk-core/protocol/session';
import { assertNever } from '@factory/utils/errors';
import {
  formatMissionElapsedTime,
  formatMissionFactoryStandardCredits,
  MissionV2PullRequestGroupKind,
} from '@factory/utils/mission';
import {
  createEmptyTokenUsage,
  pickMissionSessionUsage,
} from '@factory/utils/session';

import { ensureSlashCommandExecutionReady } from '@/commands/commandCatalog';
import { SlashBusyDispatch } from '@/commands/enums';
import { isSlashCommandInput } from '@/commands/parseCommandText';
import type { SlashCommandPresentation } from '@/commands/types';
import { ChatInput } from '@/components/chat/ChatInput';
import { COLORS } from '@/components/chat/themedColors';
import type {
  ChatFileSearch,
  ChatInputApi,
  ChatInputNavigation,
} from '@/components/chat/types';
import { resolvePinnedTodoMaxRows } from '@/components/chat/viewportBudget';
import { ReportRows } from '@/components/common/ReportRows';
import {
  DROIDS_LIST_GLYPH_WIDTH,
  DROIDS_LIST_GUTTER_WIDTH,
  DROIDS_LIST_TABLE_GAP,
  DROIDS_VIEW_AGE_TICK_MS,
} from '@/components/droids-view/constants';
import {
  MachineGlyph,
  SelectionBand,
  StatusGlyph,
} from '@/components/droids-view/DroidsList';
import { DroidsListRegion } from '@/components/droids-view/DroidsListRegion';
import type {
  DroidsListColumnsShown,
  DroidsListColumnsWidest,
  DroidsListItem,
  DroidsListLine,
  DroidsListTableColumns,
} from '@/components/droids-view/types';
import {
  formatDroidAge,
  getDroidBranch,
  getDroidMachineName,
  getMachineDaemonVersionLabel,
  getDroidsGroupLabel,
  getNewDroidStatusLabels,
  safeDroidText,
  safeErrorText,
  splitAutonomyLabel,
} from '@/components/droids-view/utils';
import { InlineModelCyclePicker } from '@/components/InlineModelCyclePicker';
import { ObserveOnboardingContext } from '@/components/MessageItem';
import { MC_COLORS } from '@/components/mission-control/constants';
import { MissionControlHeader } from '@/components/mission-control/MissionControlHeader';
import { nextOrchestratorModelSettings } from '@/components/mission-roster/utils';
import { MouseRowSourcesContext } from '@/components/mouse/MouseRowSources';
import type { MouseRowSources } from '@/components/mouse/types';
import { PendingMessagesList } from '@/components/PendingMessagesList';
import { PinnedTodoDisplay } from '@/components/PinnedTodoDisplay';
import {
  getPullRequestCheck,
  getPullRequestStateCheck,
} from '@/components/pull-requests/utils';
import { Spinner } from '@/components/Spinner';
import {
  LeadChatSegmentRows,
  NewerLinesNotice,
} from '@/components/transcript-rows/LeadChatSegmentRows';
import type {
  LeadChatDrawnRowsHandler,
  LeadChatRow,
} from '@/components/transcript-rows/types';
import { groupLeadChatRows } from '@/components/transcript-rows/utils';
import { AnswerCard } from '@/components/workstream-control/AnswerCard';
import {
  WORKSTREAM_CONTROL_AGENT_DETAILS_ROWS,
  WORKSTREAM_CONTROL_COMPOSER_ROWS,
  WORKSTREAM_CONTROL_NOTICE_MAX_ROWS,
  WORKSTREAM_CONTROL_PR_COLUMN_GAP,
  WORKSTREAM_CONTROL_PR_REFERENCE_COLUMN,
  WORKSTREAM_CONTROL_SECTION_HEADING_ROWS,
  WORKSTREAM_CONTROL_TAB_BAR_ROWS,
} from '@/components/workstream-control/constants';
import {
  AnswerCardKind,
  LeadQueueFitKind,
  LeadSlashCommandRoute,
  PaneTabDot,
  WorkstreamRunState,
} from '@/components/workstream-control/enums';
import type {
  AnswerCardController,
  LeadChatBanner,
  LeadComposerCommands,
  LeadComposerDraftState,
  LeadComposerOrchestrator,
  LeadComposerTab,
  PaneTabBarLayout,
  PaneTabPlacement,
  WorkstreamControlOverlayProps,
  WorkstreamPullRequestRow,
} from '@/components/workstream-control/types';
import {
  fitLeadComposerRows,
  fitWorkstreamPullRequestColumns,
  getAgentCountLabel,
  getLeadHiddenCommands,
  getLeadSessionCommandDispatch,
  getLeadCommandUnavailableNotice,
  getLeadSlashCommandRoute,
  leavesWorkstreamControl,
} from '@/components/workstream-control/utils';
import { useKeypressProvider } from '@/contexts/KeypressProvider';
import { MessageSubmissionOutcome } from '@/hooks/enums';
import type {
  ComposerPort,
  MissionRosterController,
  MissionRosterModel,
  NoticePort,
  RestorablePrompt,
} from '@/hooks/types';
import { useCountdownTick } from '@/hooks/useCountdownTick';
import { useMountEffect } from '@/hooks/useMountEffect';
import { usePromptStash } from '@/hooks/usePromptStash';
import { useQueuedMessageReview } from '@/hooks/useQueuedMessageReview';
import { useRemoteSkillCommands } from '@/hooks/useRemoteSkillCommands';
import { useRepaintOnThemeChange } from '@/hooks/useRepaintOnThemeChange';
import { useSessionQueuedMessages } from '@/hooks/useSessionQueuedMessages';
import {
  useLoadedSessionSettings,
  useSessionAvailableModels,
} from '@/hooks/useSessionSettings';
import { useSessionTodos } from '@/hooks/useSessionTodos';
import { TerminalDimensionsOverrideContext } from '@/hooks/useTerminalDimensions';
import { getI18n } from '@/i18n';
import { useAvailableModels } from '@/models/availability';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { isDroidBusy, sameItems } from '@/services/droids-view/droidState';
import { DroidGroup } from '@/services/droids-view/enums';
import type { DroidNode } from '@/services/droids-view/types';
import type { MachineEntry } from '@/services/machines/types';
import { getSettingsService } from '@/services/SettingsService';
import type { ChatSubmitOptions, ImageAttachment } from '@/types/types';
import { useAnimationClockValue } from '@/utils/animationClock';
import { getAutonomyIndicatorColor } from '@/utils/autonomyIndicatorColor';
import { prependPromptToComposerStore } from '@/utils/chatDraftAttachments';
import { LOCAL_SESSION_MODELS } from '@/utils/constants';
import {
  displayWidth,
  getWrappedTextRowCount,
  padEndByDisplayWidth,
  truncateEndByDisplayWidth,
} from '@/utils/displayWidth';
import { escapeUserMessageSystemTags } from '@/utils/escapeUserMessageSystemTags';
import { makeHyperlink } from '@/utils/hyperlinks';
import { resolveQueuePlacement } from '@/utils/messageUtils';
import { getRemoteSessionModelSource } from '@/utils/modelUtils';
import {
  renderTwoSidedTerminalRow,
  textSegment,
} from '@/utils/terminalSegments';
import { canViewTokenUsage } from '@/utils/tokenUsageVisibility';

import type { TokenUsage } from '@factory/common/session/settings';

/** One row with text on the left and right, padded to exactly `width`. */
function SplitRow({
  width,
  left,
  right,
  rightWidth,
}: {
  width: number;
  left: ReactNode;
  right?: ReactNode;
  rightWidth: number;
}) {
  return (
    <Box width={width} height={1} overflow="hidden">
      <Box width={Math.max(0, width - rightWidth)} height={1} overflow="hidden">
        {left}
      </Box>
      {right ? <Box width={rightWidth}>{right}</Box> : null}
    </Box>
  );
}

function BlankRows({ count, width }: { count: number; width: number }) {
  if (count <= 0) return null;
  return (
    <>
      {Array.from({ length: count }, (_, index) => (
        <Box key={`blank-${index}`} width={width} height={1} />
      ))}
    </>
  );
}

function getPaneTabDotColor(dot: PaneTabDot): string {
  switch (dot) {
    case PaneTabDot.Activity:
      return COLORS.primary;
    case PaneTabDot.Waiting:
      return COLORS.warning;
    default:
      return assertNever(dot);
  }
}

/**
 * A tab as its pane's tab bar places it, padded a column either side: its
 * label cut to fit, then its count, its dot and its ×.
 */
function PaneTab({
  placement: { tab, label },
  active,
  focused,
}: {
  placement: PaneTabPlacement;
  active: boolean;
  focused: boolean;
}) {
  const inverted = active && focused;
  // The terminal's own background is unknown, so an active tab whose pane
  // lacks the keys takes the selection band rather than a dimmed highlight.
  const backgroundColor = active
    ? focused
      ? MC_COLORS.hlBg
      : COLORS.text.selectionBg
    : COLORS.text.userBg;
  const labelColor = inverted
    ? MC_COLORS.hlFg
    : active
      ? MC_COLORS.emphasis
      : MC_COLORS.secondary;
  return (
    <Text backgroundColor={backgroundColor}>
      {' '}
      {tab.icon ? (
        <Text color={inverted ? MC_COLORS.hlFg : COLORS.primary} bold>
          {`${tab.icon} `}
        </Text>
      ) : null}
      <Text color={labelColor} bold={active}>
        {label}
      </Text>
      {tab.count ? (
        <Text
          color={tab.count.waiting && !inverted ? COLORS.warning : labelColor}
          bold={active}
        >
          {` ${tab.count.value}`}
        </Text>
      ) : null}
      {tab.dot ? (
        <Text color={inverted ? MC_COLORS.hlFg : getPaneTabDotColor(tab.dot)}>
          {' ●'}
        </Text>
      ) : null}
      {tab.closable ? (
        <Text
          color={
            inverted
              ? MC_COLORS.hlFg
              : active
                ? MC_COLORS.secondary
                : MC_COLORS.tertiary
          }
        >
          {' ×'}
        </Text>
      ) : null}{' '}
    </Text>
  );
}

/**
 * A pane's tab row and the rule under it, both as wide as the pane: the
 * tabs from its second column, where `layout` (see {@link layoutPaneTabs})
 * places them, the active one inverted while its pane has the keys and open
 * onto the rows below through a gap in the rule. `note` sits at the right
 * of the tab row.
 */
export const PaneTabBar = memo(function PaneTabBar({
  width,
  layout,
  activeKey,
  focused,
  note,
}: {
  width: number;
  layout: PaneTabBarLayout;
  activeKey: string;
  /** The pane has the keys. */
  focused: boolean;
  note?: string;
}) {
  useRepaintOnThemeChange();
  const active = layout.tabs.find(({ tab }) => tab.key === activeKey);
  // The bar's columns count from its first tab, a column in from the pane's.
  const gapStart = active ? active.column + 1 : 0;
  const gapWidth = active
    ? Math.min(active.width, Math.max(0, width - gapStart))
    : 0;
  const afterGap = Math.max(0, width - gapStart - gapWidth);
  const tabPiece = (placement: PaneTabPlacement) => ({
    column: placement.column,
    width: placement.width,
    node: (
      <PaneTab
        key={placement.tab.key}
        placement={placement}
        active={placement.tab.key === activeKey}
        focused={focused}
      />
    ),
  });
  const markerPiece = (column: number, glyph: string) => ({
    column,
    width: 1,
    node: (
      <Text key={glyph} color={MC_COLORS.secondary} bold>
        {glyph}
      </Text>
    ),
  });
  // The ‹ follows the pinned first tab; the › ends the row.
  const pieces = [
    ...layout.tabs.slice(0, 1).map(tabPiece),
    ...(layout.previous ? [markerPiece(layout.previous.column, '‹')] : []),
    ...layout.tabs.slice(1).map(tabPiece),
    ...(layout.next ? [markerPiece(layout.next.column, '›')] : []),
  ];
  let drawnTo = 0;
  const row: ReactNode[] = [];
  for (const piece of pieces) {
    if (piece.column > drawnTo) row.push(' '.repeat(piece.column - drawnTo));
    row.push(piece.node);
    drawnTo = piece.column + piece.width;
  }
  return (
    <>
      <Box width={width} height={1} overflow="hidden">
        <Box flexGrow={1} flexShrink={1} height={1} overflow="hidden">
          <Text wrap="truncate-end"> {row}</Text>
        </Box>
        {note ? (
          <Box flexShrink={0} height={1} marginLeft={2} marginRight={1}>
            <Text color={MC_COLORS.tertiary}>{note}</Text>
          </Box>
        ) : null}
      </Box>
      <Box width={width} height={1} overflow="hidden">
        <Text wrap="truncate-end">
          <Text color={MC_COLORS.border}>{'─'.repeat(gapStart)}</Text>
          {' '.repeat(gapWidth)}
          <Text color={MC_COLORS.border}>{'─'.repeat(afterGap)}</Text>
        </Text>
      </Box>
    </>
  );
});

/** A column of `│`, with a junction glyph on each row of `junctions`, where rules meet it. */
export const VerticalRule = memo(function VerticalRule({
  height,
  junctions,
  color,
}: {
  height: number;
  junctions?: ReadonlyMap<number, string>;
  /** The border color unless given, as for a border being dragged. */
  color?: string;
}) {
  useRepaintOnThemeChange();
  const glyphs = Array.from(
    { length: height },
    (_, row) => junctions?.get(row) ?? '│'
  );
  return (
    <Box width={1} height={height} flexDirection="column">
      <Text color={color ?? MC_COLORS.border}>{glyphs.join('\n')}</Text>
    </Box>
  );
});

/**
 * A participant's usage as desktop's workstream settings count it: a loaded
 * session's own figure, else the last one its store heard reconciled with
 * the backend's listing. Undefined while neither has one.
 */
function readParticipantUsage(
  sessionId: string,
  listed: Partial<TokenUsage> | null | undefined
): Partial<TokenUsage> | undefined {
  const ssm = getTuiDaemonAdapter().getSessionStateManager();
  return pickMissionSessionUsage({
    // Only credits are totaled here, and the viewer projection leaves them
    // alone; the backend listing already projects its own token counts.
    canViewManagedTokenCounts: true,
    isLoaded: ssm.getSessionLoadState(sessionId) === SessionLoadState.Loaded,
    live:
      ssm.getSessionManager(sessionId)?.getStore().getInclusiveTokenUsage() ??
      undefined,
    listed,
  });
}

const RUN_STATE_LABEL_KEYS = {
  [WorkstreamRunState.Running]: 'common:workstreamControl.stateRunning',
  [WorkstreamRunState.Waiting]: 'common:workstreamControl.stateWaiting',
  [WorkstreamRunState.Idle]: 'common:workstreamControl.stateIdle',
} as const;

/** Read on each render, since the theme can change the colors. */
function getRunStateColor(runState: WorkstreamRunState): string {
  const colors: Record<WorkstreamRunState, string> = {
    [WorkstreamRunState.Running]: MC_COLORS.progress,
    [WorkstreamRunState.Waiting]: COLORS.warning,
    [WorkstreamRunState.Idle]: MC_COLORS.tertiary,
  };
  return colors[runState];
}

/**
 * Mission Control's header row under the workstream's title, with the
 * lead's machine and its full working directory: elapsed time
 * since the lead's first message, and the workstream's credits, totaled over
 * `participantUsage` (each participant's listed usage) as desktop totals
 * them, read again on each tick. One that reports none adds nothing.
 */
export const WorkstreamHeader = memo(function WorkstreamHeader({
  title,
  machine,
  machineVersion,
  workingDirectory,
  startedAt,
  participantUsage,
  notice,
  runState,
  width,
}: {
  title: string;
  /** The lead's machine; empty to leave it out. */
  machine: string;
  /** The daemon version label of the lead's machine, muted after it. */
  machineVersion?: string;
  workingDirectory: string;
  startedAt: number | undefined;
  participantUsage: ReadonlyMap<string, Partial<TokenUsage> | null | undefined>;
  /** Before the time, such as how many agents wait on the user. */
  notice?: string;
  runState: WorkstreamRunState;
  width: number;
}) {
  useRepaintOnThemeChange();
  const elapsedTime = useAnimationClockValue(
    (nowMs) => formatMissionElapsedTime(nowMs - (startedAt ?? nowMs)),
    startedAt !== undefined
  );
  // Read on its own clock: the elapsed time can go a minute between redraws,
  // and a participant's usage changes without a prop changing.
  const factoryCredits =
    useAnimationClockValue(() => {
      let total = 0;
      for (const [sessionId, listed] of participantUsage) {
        total += readParticipantUsage(sessionId, listed)?.factoryCredits ?? 0;
      }
      return total;
    }) ?? 0;
  const tokenUsage = { ...createEmptyTokenUsage(), factoryCredits };
  return (
    <MissionControlHeader
      title={truncateEndByDisplayWidth(
        title,
        Math.max(8, Math.floor(width / 2))
      )}
      machine={machine || undefined}
      machineVersion={machineVersion}
      workingDirectory={workingDirectory}
      fullPath
      tokenUsage={tokenUsage}
      // Missions 2.0 reports no rate-limit window to show instead of credits.
      rateLimitUsage={null}
      width={width}
      parentTitle={getI18n().t('common:workstreamControl.breadcrumbDroids')}
      notice={notice}
      status={{
        label: getI18n().t(RUN_STATE_LABEL_KEYS[runState]),
        color: getRunStateColor(runState),
      }}
      elapsedTime={elapsedTime}
    />
  );
});

/** The rows the window shows, sitting at the bottom like a chat while short. */
function LeadChatMessages({
  items,
  chatRows,
  width,
  emptyText,
  awaitingApproval,
  onDrawnRows,
}: {
  items: readonly LeadChatRow[];
  chatRows: number;
  width: number;
  emptyText: string;
  awaitingApproval: boolean;
  onDrawnRows: LeadChatDrawnRowsHandler;
}) {
  if (items.length === 0) {
    return (
      <Box width={width} height={chatRows} flexDirection="column">
        <Box width={width} height={1}>
          <Text color={MC_COLORS.tertiary} wrap="truncate-end">
            {emptyText}
          </Text>
        </Box>
      </Box>
    );
  }
  return (
    // The composer can grow a frame before these rows are rebuilt for it;
    // until then the oldest rows give way, as they will once rebuilt.
    <Box
      width={width}
      height={chatRows}
      flexDirection="column"
      justifyContent="flex-end"
      overflow="hidden"
    >
      <BlankRows count={chatRows - items.length} width={width} />
      {/* The orchestrator's messages aren't this TUI's onboarding. */}
      <ObserveOnboardingContext.Provider value={false}>
        {groupLeadChatRows(items).map((segment) => (
          // Keyed by unit and kind, so scrolling keeps each unit mounted.
          <LeadChatSegmentRows
            key={`${segment.unit.key}:${segment.kind}`}
            segment={segment}
            width={width}
            awaitingApproval={awaitingApproval}
            onDrawnRows={onDrawnRows}
          />
        ))}
      </ObserveOnboardingContext.Provider>
    </Box>
  );
}

const NO_SESSION_SKILLS: readonly SlashCommandPresentation[] = [];

/** The model picker lists the selection with a model on either side. */
const INLINE_MODEL_PICKER_ROWS = 3;

/**
 * The skills of the session the composer messages, when it runs on
 * `remoteMachineId`; this machine's skills are not its skills. Only a
 * connected computer lists them, so a paused or connecting one lists them
 * once it connects, which can come after the composer mounts.
 */
function useRemoteSessionSkills(
  sessionId: string,
  remoteMachineId: string | undefined
): readonly SlashCommandPresentation[] | undefined {
  const { listed, list } = useRemoteSkillCommands();
  const connected =
    remoteMachineId !== undefined &&
    getTuiDaemonAdapter().isMachineConnected(remoteMachineId);
  const listedForSession = listed?.sessionId === sessionId;
  useLayoutEffect(() => {
    if (connected && !listedForSession) list(sessionId);
  }, [sessionId, connected, listedForSession, list]);
  if (remoteMachineId === undefined) return undefined;
  return listedForSession ? listed.commands : NO_SESSION_SKILLS;
}

/** The lead's banner while it works, and the blank row under it. */
function LeadBanner({
  banner,
  width,
}: {
  banner: LeadChatBanner;
  width: number;
}) {
  return (
    <>
      <Box width={width} height={1} overflow="hidden">
        <Text color={COLORS.primary}>
          <Spinner preset={banner.preset} intervalMs={banner.intervalMs} />
        </Text>
        <Text wrap="truncate-end">
          <Text color={COLORS.primary}>{banner.text}</Text>
          <Text color={COLORS.text.muted}>{banner.hint}</Text>
        </Text>
      </Box>
      <Box width={width} height={1} />
    </>
  );
}

/**
 * The main chat's composer, messaging the session of the left pane's tab:
 * the orchestrator, or an agent. Slash commands route by the scope they
 * declare (`getLeadSlashCommandRoute`): those acting on a session run
 * against the tab's through `commands`, those for this app or its
 * conversation in this TUI's chat, and those on the main chat's own
 * transcript say they aren't available here. Messages sent
 * while it works wait in the queue above the composer, which reviews them
 * as the chat's does while `queuedReviewSessionId` names its session. The
 * draft lives in `draft`, so it outlasts the composer, which a frame too
 * small to draw it and showing another tab drop. The session's plan sits
 * above it. Reports the rows it takes, plan, banner
 * and queue included.
 */
function LeadComposer({
  width,
  maxHeight,
  sessionId,
  cwd,
  busy,
  compacting,
  focused,
  hidden,
  banner,
  placeholder,
  draft,
  onEscape,
  navigation,
  onTab,
  orchestrator,
  commands,
  onChatCommand,
  onSubmitStart,
  onSubmitSettled,
  onSend,
  onRowsChange,
  inputApiRef,
  queuedReviewSessionId,
  onQueuedReviewSessionIdChange,
  covered,
}: {
  width: number;
  /** The most rows the composer may grow to. */
  maxHeight: number;
  sessionId: string;
  cwd: string;
  busy: boolean;
  compacting: boolean;
  focused: boolean;
  /** Mounted but not drawn, so it has no rows to report. */
  hidden: boolean;
  /** Drawn above it, out of `maxHeight`, unless that leaves the input short. */
  banner: LeadChatBanner | undefined;
  placeholder: string;
  draft: LeadComposerDraftState;
  onEscape: () => void;
  navigation: ChatInputNavigation;
  /** Tab (1) or Shift+Tab (-1) with no suggestion to accept: the next tab. */
  onTab: (delta: 1 | -1) => void;
  /** Without it, the model and autonomy chords are inert. */
  orchestrator: LeadComposerOrchestrator | undefined;
  commands: LeadComposerCommands;
  onChatCommand: WorkstreamControlOverlayProps['onChatCommand'];
  /** A submission started; it may still go nowhere, as a refused command. */
  onSubmitStart: () => void;
  /** The submission `onSubmitStart` announced went through or failed. */
  onSubmitSettled: () => void;
  /** A message is on its way to the session. */
  onSend: () => void;
  onRowsChange: (rows: number) => void;
  inputApiRef: RefObject<ChatInputApi | null> | undefined;
  /** The session whose queue is under review, at most one at a time. */
  queuedReviewSessionId: string | undefined;
  onQueuedReviewSessionIdChange: Dispatch<SetStateAction<string | undefined>>;
  /** A modal over Workstream Control has the keys. */
  covered: boolean;
}) {
  const t = getI18n().t;
  const [notice, setNotice] = useState<string>();
  // The draft a refusal notice is about. The composer hands a refused draft
  // back, which reports it as typed; only an edit to it clears the notice.
  const noticeDraftRef = useRef<string>(undefined);
  // Read again as the user accepts a stop, which may come a while later.
  const compactingRef = useRef(compacting);
  compactingRef.current = compacting;
  const queued = useSessionQueuedMessages(sessionId);
  const todos = useSessionTodos(sessionId);
  const adapter = getTuiDaemonAdapter();
  const remoteMachineId = adapter.getRemoteDroidMachineId(sessionId);
  const remote = remoteMachineId !== undefined;
  const skills = useRemoteSessionSkills(sessionId, remoteMachineId);
  const searchFiles = useMemo<ChatFileSearch | undefined>(
    () =>
      remote ? (options) => adapter.searchFiles(sessionId, options) : undefined,
    [adapter, remote, sessionId]
  );
  const hiddenCommands = useMemo(
    () => getLeadHiddenCommands(skills, commands.remote),
    [skills, commands.remote]
  );
  // A composer that has unmounted can't take a failed send back.
  const mountedRef = useRef(true);
  useMountEffect(() => () => {
    mountedRef.current = false;
  });
  // Only the session's own settings: until it loads here, the pending and
  // default ones would be this TUI's, not its.
  const settings = useLoadedSessionSettings(sessionId);
  const settingsLoaded =
    settings.modelId !== undefined || settings.autonomyLevel !== undefined;
  const status = settingsLoaded
    ? getNewDroidStatusLabels(settings)
    : { autonomy: '', model: '' };
  // The autonomy's description gives way first, then its label truncates.
  const autonomy =
    displayWidth(status.autonomy) + 3 + displayWidth(status.model) > width - 2
      ? splitAutonomyLabel(status.autonomy).label
      : status.autonomy;
  // Only a remote session's daemon knows its machine's custom models.
  const sessionModels = useSessionAvailableModels(remote ? sessionId : null);
  const availableModels = useAvailableModels();
  const cycleModelIds = getSettingsService().getModelCycleCandidates(
    availableModels,
    sessionModels?.filter((model) => model.isCustom).map((model) => model.id)
  ).modelIds;
  // A remote orchestrator's candidates passed its machine's access rules;
  // this machine's would drop the custom models only that machine knows.
  const isCycleModelAllowed = sessionModels
    ? (modelId: string) =>
        getSettingsService().validateRemoteSessionModelAccess(modelId).allowed
    : undefined;
  const [pickingModel, setPickingModel] = useState(false);
  // The picker's keys stay live while it is mounted, so a composer that
  // loses the keys or stops being drawn closes it rather than hiding it.
  if (pickingModel && !focused) setPickingModel(false);
  // As in the chat, the chord does nothing with no other model to pick.
  const openModelPicker = () => {
    if (
      !orchestrator ||
      settings.modelId === undefined ||
      cycleModelIds.length === 0 ||
      (cycleModelIds.length === 1 && cycleModelIds[0] === settings.modelId)
    ) {
      return;
    }
    setPickingModel(true);
  };
  const pickModel = (modelId: string) => {
    setPickingModel(false);
    if (modelId === settings.modelId) return;
    orchestrator?.onSettingsChange(
      nextOrchestratorModelSettings({
        modelId,
        currentEffort: settings.reasoningEffort,
        modelSource: remote
          ? getRemoteSessionModelSource(sessionModels)
          : LOCAL_SESSION_MODELS,
      })
    );
  };
  const shownAutonomy = settings.autonomyLevel;
  const cycleAutonomy =
    orchestrator && shownAutonomy !== undefined
      ? () => orchestrator.onAutonomyCycle(shownAutonomy)
      : undefined;
  const [commandMenuVisible, setCommandMenuVisible] = useState(false);
  const [menuVisible, setMenuVisible] = useState(false);
  // Another composer's session leaves this one's review shut, and closing
  // this one's leaves another's open.
  const setQueuedReviewActive = useCallback(
    (action: SetStateAction<boolean>) => {
      onQueuedReviewSessionIdChange((current) => {
        const wasActive = current === sessionId;
        const active =
          typeof action === 'function' ? action(wasActive) : action;
        if (active) return sessionId;
        return wasActive ? undefined : current;
      });
    },
    [onQueuedReviewSessionIdChange, sessionId]
  );
  // A tab shown again opens with its queue closed: its composer went when
  // another tab showed, before losing the keys could close the review.
  useMountEffect(() => () => setQueuedReviewActive(false));
  const getSessionQueueManager = useCallback(
    (id: string) => adapter.getSessionStateManager().getSessionManager(id),
    [adapter]
  );
  const { promptStash, notice: stashNotice } = usePromptStash({
    composerStore: draft.store,
  });
  useLayoutEffect(() => {
    const { announceParked } = draft;
    announceParked.current = promptStash.announceParked;
    return () => {
      if (announceParked.current === promptStash.announceParked) {
        announceParked.current = undefined;
      }
    };
  }, [draft, promptStash]);
  const composerPort = useMemo<ComposerPort>(
    () => ({
      store: draft.store,
      stash: promptStash,
      restoreDraft: (prompt: RestorablePrompt) =>
        prependPromptToComposerStore(draft.store, prompt),
    }),
    [draft.store, promptStash]
  );
  const notices = useMemo<NoticePort>(
    () => ({
      notify: (message) => {
        // A failed pull rolls the draft back first, which the composer then
        // reports as typed; only an edit to that draft clears the notice.
        noticeDraftRef.current = draft.store.getState().active.text;
        setNotice(message);
      },
    }),
    [draft.store]
  );
  // The latest send of a queued message, so the review's keys stay
  // subscribed across renders.
  const sendRef =
    useRef<
      (
        text: string,
        images?: ImageAttachment[],
        options?: ChatSubmitOptions
      ) => Promise<boolean>
    >(undefined);
  const sendQueuedMessage = useCallback(
    async (
      text: string,
      images?: ImageAttachment[],
      options?: ChatSubmitOptions
    ) =>
      (await sendRef.current?.(text, images, options))
        ? MessageSubmissionOutcome.Accepted
        : MessageSubmissionOutcome.RejectedWithNotice,
    []
  );
  const inputBlocked = !focused || pickingModel || covered;
  const keypressProvider = useKeypressProvider();
  const {
    queuedReviewModeActive,
    selectedQueuedReviewMessage,
    handleOpenQueuedMessageReview,
    handlePullTopQueuedMessageIntoInput,
  } = useQueuedMessageReview({
    queue: {
      sessionId,
      messages: queued,
      getManager: getSessionQueueManager,
      runNow: sendQueuedMessage,
    },
    restoreDraft: composerPort.restoreDraft,
    notices,
    ui: {
      active: queuedReviewSessionId === sessionId,
      setActive: setQueuedReviewActive,
      inputBlocked,
      clearBlocked: inputBlocked || commandMenuVisible,
    },
    keypressProvider,
  });
  // The input sizes itself to the rows it is given, so the banner, the
  // queue, a notice and the status row, or the picker in its place, come
  // out of them. The banner gives way first, to keep the input whole.
  const queuedCount = queued.filter(
    (item) =>
      getQueuedUserMessageDisplayGroup(item.kind) ===
      QueuedUserMessageDisplayGroup.Queued
  ).length;
  // A failed send's hand-back can park the draft typed meanwhile, so the
  // stash's notice leads, where the row cap cannot cut it.
  const shownNotice =
    [stashNotice, notice].filter(Boolean).join(' · ') || undefined;
  // A long notice, such as one ending in a URL, takes up to half the rows
  // the pane gives the composer, since the tab has no transcript row for it.
  const noticeRows =
    shownNotice === undefined
      ? 0
      : Math.min(
          Math.max(
            WORKSTREAM_CONTROL_NOTICE_MAX_ROWS,
            Math.floor(maxHeight / 2)
          ),
          getWrappedTextRowCount(shownNotice, width)
        );
  const statusRows = pickingModel
    ? Math.min(INLINE_MODEL_PICKER_ROWS, cycleModelIds.length)
    : 1;
  // The plan takes only the rows the rest leaves, and none while the input
  // draws any menu in its rows. It keeps to the main chat's share
  // for a working session even when idle: the tab's chat shares the pane
  // and has no scrollback to fall back on.
  const fit = fitLeadComposerRows(maxHeight, {
    fixedRows: noticeRows + statusRows,
    banner: banner !== undefined && !hidden,
    queueCounts: { steeringCount: queued.length - queuedCount, queuedCount },
    reviewing: queuedReviewModeActive,
    plan:
      todos && !hidden && !menuVisible
        ? {
            todos,
            cap: resolvePinnedTodoMaxRows({
              terminalHeight: maxHeight,
              isAgentActive: true,
              renderedInputRegion: { rows: WORKSTREAM_CONTROL_COMPOSER_ROWS },
            }),
          }
        : undefined,
  });
  const { plan, queue: queueFit } = fit;
  const bannerShown = banner !== undefined && fit.bannerRows > 0;
  const inputRows = Math.max(
    1,
    maxHeight -
      plan.rows -
      fit.bannerRows -
      queueFit.rows -
      noticeRows -
      statusRows
  );
  const ref = useRef<DOMElement>(null);

  /**
   * Whether the message went, or with `handBack`, whether the composer can
   * let go of it: a failed send then hands it back to the draft. Without, a
   * failed send stays the caller's to put back. `onPromptTaken` runs once
   * the session has the prompt, including one a command sends.
   */
  const submit = async (
    text: string,
    trimmed: string,
    images: ImageAttachment[] | undefined,
    options: ChatSubmitOptions | undefined,
    handBack: boolean,
    onPromptTaken: (() => void) | undefined,
    routeCommands = true
  ): Promise<boolean> => {
    const files = options?.files;
    const draftId = draft.store.getState().active.id;
    let route = LeadSlashCommandRoute.Text;
    if (routeCommands && isSlashCommandInput(trimmed)) {
      await ensureSlashCommandExecutionReady(trimmed.slice(1));
      route = getLeadSlashCommandRoute(
        trimmed.slice(1),
        skills,
        commands.remote
      );
      const refuse = (content: string) => {
        noticeDraftRef.current = text;
        setNotice(content);
        return false;
      };
      const commandName = trimmed.split(/\s+/)[0];
      if (
        leavesWorkstreamControl(trimmed.slice(1), route) &&
        commands.hasUnsentDraft(sessionId)
      ) {
        return refuse(
          t('common:workstreamControl.leaveDropsDrafts', {
            command: commandName,
          })
        );
      }
      if (route === LeadSlashCommandRoute.Session) {
        const decide = () =>
          getLeadSessionCommandDispatch(trimmed.slice(1), {
            busy,
            compacting: compactingRef.current,
          });
        const dispatch = decide();
        switch (dispatch) {
          case SlashBusyDispatch.RunNow:
          case SlashBusyDispatch.Interrupt:
          case SlashBusyDispatch.SteerOrQueue:
          case SlashBusyDispatch.ConfirmInterrupt:
            break;
          case SlashBusyDispatch.AlreadyCompressing:
            return refuse(t('common:compaction.alreadyRunning'));
          case SlashBusyDispatch.RejectBusy:
            return refuse(
              t('commands:slashMessages.idleOnlyCommand', {
                command: commandName,
              })
            );
          case SlashBusyDispatch.ErrorUnknown:
            return refuse(
              t('commands:slashMessages.unknownCommand', {
                command: commandName,
              })
            );
          default:
            return assertNever(dispatch);
        }
        // The draft the composer leaves once the command settles, cleared or
        // handed back, keeps the command's notice up, as does one the
        // command hands back itself before its notice.
        const ran = await commands.run(trimmed, {
          notice: (content) => {
            noticeDraftRef.current = draft.store.getState().active.text;
            setNotice(content);
          },
          setInput: (input) => inputApiRef?.current?.setInput(input),
          // Goes as a message even when it reads as a slash command, such as
          // one whose arguments didn't parse: routing it would run it again.
          submit: (prompt) =>
            submit(
              prompt,
              prompt,
              undefined,
              undefined,
              false,
              onPromptTaken,
              false
            ),
          ...(dispatch === SlashBusyDispatch.ConfirmInterrupt && {
            confirmInterrupt: {
              // A compaction that started while the confirmation waited
              // would be cancelled by the stop.
              canInterrupt: () =>
                decide() !== SlashBusyDispatch.AlreadyCompressing ||
                refuse(t('common:compaction.alreadyRunning')),
            },
          }),
        });
        if (!ran && noticeDraftRef.current === '') {
          noticeDraftRef.current = text;
        }
        return ran;
      }
      if (route === LeadSlashCommandRoute.Help && navigation.openHelp) {
        navigation.openHelp();
        return true;
      }
      if (
        route === LeadSlashCommandRoute.Chat ||
        route === LeadSlashCommandRoute.Help
      ) {
        return await onChatCommand(trimmed, images, options);
      }
      if (route === LeadSlashCommandRoute.Unavailable) {
        noticeDraftRef.current = text;
        setNotice(
          getLeadCommandUnavailableNotice(trimmed.slice(1), commands.remote)
        );
        return false;
      }
    }
    // An unchanged resend of a send that went unconfirmed reuses its IDs, so
    // the daemon can drop it if it took the first. The draft keeps them for a
    // composer that has remounted since; another draft with the same text is
    // a new message. The composer renews the draft's id as it submits, so a
    // record follows its draft to the id it goes by now.
    const kept = handBack
      ? draft.unsentRef.current.findLast(
          (send) =>
            draft.store.liveIdOf(send.draftId) === draftId &&
            send.text === text &&
            sameItems(
              send.attachments.images,
              images ?? [],
              (one, other) => one.id === other.id
            ) &&
            sameItems(send.attachments.files, files ?? [], Object.is)
        )
      : undefined;
    const unsent = options?.draft?.unsentIds ?? kept?.ids;
    const ids =
      unsent?.sessionId === sessionId
        ? unsent
        : {
            sessionId,
            messageId: uuidv4(),
            requestId: uuidv4(),
          };
    // A transcript reloaded since a failed send can already hold it.
    const isAlreadyDelivered = () =>
      adapter
        .getSessionStateManager()
        .getSessionManager(sessionId)
        ?.getMessage(ids.messageId) !== undefined;
    // Only this message's own record goes once it is through: another
    // send's, restored while this one was in flight, still needs its IDs.
    const dropUnsent = () => {
      draft.unsentRef.current = draft.unsentRef.current.filter(
        (send) => send.ids.messageId !== ids.messageId
      );
    };
    const taken = () => {
      dropUnsent();
      onPromptTaken?.();
    };
    if (isAlreadyDelivered()) {
      taken();
      return true;
    }
    let confirmed = false;
    const stopWatchingConfirmation = adapter.subscribeToSessionNotifications(
      sessionId,
      (notification) => {
        if (
          notification.type === SessionNotificationType.CREATE_MESSAGE &&
          notification.requestId === ids.requestId
        ) {
          confirmed = true;
        }
      }
    );
    // A hook that refuses the prompt hands it back by request id; it comes
    // back to this draft, not the main chat's showing the same session.
    draft.routeHandBack(ids.requestId);
    onSend();
    try {
      await adapter.sendTuiMessage({
        sessionId,
        messageId: ids.messageId,
        requestId: ids.requestId,
        // The session expands its own slash commands.
        text:
          route === LeadSlashCommandRoute.Expand
            ? trimmed
            : escapeUserMessageSystemTags(trimmed),
        images,
        files,
        queuePlacement: resolveQueuePlacement(options?.queuePlacement),
        // A sent message names its source so the adapter first wakes or
        // reconnects the session's computer, as the main composer does.
        userMessageSource: SessionOrigin.CliTui,
        beforeDispatch: () => !isAlreadyDelivered(),
      });
      taken();
    } catch (error) {
      // Handing back a message the daemon took would invite a duplicate.
      if (confirmed || isAlreadyDelivered()) {
        taken();
        return true;
      }
      const failure = t('common:workstreamControl.sendFailed', {
        error: safeErrorText(error),
      });
      if (!handBack) {
        setNotice(failure);
        return false;
      }
      const restored = mountedRef.current && options?.draft?.restore(ids);
      // Gone, or typed over since, the composer keeps the text alone, unless
      // a draft typed while the send was in flight wins over it. A tab that
      // closed and reopened since takes the text, and the record, into its
      // new draft.
      const keptBy = restored
        ? draft
        : draft.store.getState().active.text.trim() === ''
          ? draft.restoreText(text)
          : undefined;
      // After the restore, which reports the text back as typed. A draft
      // the restore parked keeps its own record.
      if (keptBy) {
        dropUnsent();
        keptBy.unsentRef.current = [
          ...keptBy.unsentRef.current,
          {
            draftId: keptBy.store.getState().active.id,
            text,
            attachments: { images: images ?? [], files: files ?? [] },
            ids,
          },
        ];
      }
      // The composer reports the restored draft as typed; only an edit to
      // it clears the failure.
      noticeDraftRef.current = draft.store.getState().active.text;
      setNotice(failure);
    } finally {
      stopWatchingConfirmation();
    }
    return true;
  };

  const deliver = async (
    text: string,
    images: ImageAttachment[] | undefined,
    options: ChatSubmitOptions | undefined,
    handBack: boolean,
    onPromptTaken?: () => void
  ): Promise<boolean> => {
    const trimmed = text.trim();
    if (!trimmed && !images?.length && !options?.files?.length) return true;
    setNotice(undefined);
    // From before its first wait, so the composer is still mounted to take
    // the whole draft back if the send fails, whichever tab shows by then.
    onSubmitStart();
    const endSend = draft.beginSend();
    try {
      return await submit(
        text,
        trimmed,
        images,
        options,
        handBack,
        onPromptTaken
      );
    } finally {
      endSend();
      onSubmitSettled();
    }
  };
  const send = (
    text: string,
    images?: ImageAttachment[],
    options?: ChatSubmitOptions
  ) => deliver(text, images, options, true, promptStash.startSend());
  // The review puts a queued message that fails back in the queue itself.
  sendRef.current = (text, images, options) =>
    deliver(text, images, options, false);

  return (
    <Box
      ref={ref}
      width={width}
      flexDirection="column"
      flexShrink={0}
      display={hidden ? 'none' : 'flex'}
    >
      {/* The slash menu, a wrapped draft and the queue change the composer's
          rows, mostly from state inside ChatInput that never redraws this
          component; the layout reports them so the chat above gives them up. */}
      {hidden ? null : <ReportRows target={ref} onRows={onRowsChange} />}
      {todos && plan.rows > 0 ? (
        <PinnedTodoDisplay
          todos={todos}
          width={width}
          maxVisibleRows={plan.maxVisibleRows}
          // Alt/Option+P belongs to the main chat, not to this tab's plan.
          viewAllShortcut={false}
        />
      ) : null}
      {bannerShown ? <LeadBanner banner={banner} width={width} /> : null}
      {queueFit.kind === LeadQueueFitKind.List ? (
        <PendingMessagesList
          items={queued}
          width={width}
          reviewActive={queuedReviewModeActive}
          selectedItemId={selectedQueuedReviewMessage?.id}
          maxVisibleItems={queueFit.maxVisibleItems}
          windowReview
          fitReviewHint
          // Its keys are the sidebar's while it has them.
          hideReviewHint={!focused}
        />
      ) : queueFit.kind === LeadQueueFitKind.Summary ? (
        <Box width={width} height={1} overflow="hidden">
          <Text color={COLORS.text.queuedText} wrap="truncate-end">
            {t('common:workstreamControl.queuedCount', {
              count: queued.length,
            })}
          </Text>
        </Box>
      ) : null}
      {shownNotice !== undefined ? (
        <Box width={width} height={noticeRows} overflow="hidden">
          <Text
            color={
              notice !== undefined ? COLORS.warning : COLORS.text.secondary
            }
            wrap="wrap"
          >
            {shownNotice}
          </Text>
        </Box>
      ) : null}
      {pickingModel && settings.modelId !== undefined ? (
        <Box justifyContent="flex-end" width={width}>
          <InlineModelCyclePicker
            availableModels={cycleModelIds}
            isAllowed={isCycleModelAllowed}
            currentModel={settings.modelId}
            onSelect={pickModel}
            onCancel={() => setPickingModel(false)}
          />
        </Box>
      ) : (
        <Text>
          {renderTwoSidedTerminalRow({
            left: [
              textSegment(autonomy, {
                color: focused
                  ? getAutonomyIndicatorColor()
                  : COLORS.text.muted,
              }),
            ],
            right: [
              textSegment(status.model, {
                color: focused ? COLORS.text.primary : COLORS.text.muted,
              }),
            ],
            width,
            gap: 3,
          })}
        </Text>
      )}
      <ChatInput
        // Image support is checked against this machine's models, which may
        // not include a remote session's custom one.
        currentModel={remote ? undefined : settings.modelId}
        width={width}
        terminalHeight={inputRows}
        placeholder={placeholder}
        // A modal over Workstream Control has the keys and the wheel.
        isFocused={
          focused && !covered && !pickingModel && !queuedReviewModeActive
        }
        isMissionV2
        isSessionRunning={busy}
        composerStore={composerPort.store}
        promptStash={composerPort.stash}
        onInputChange={(value) => {
          if (value === noticeDraftRef.current) return;
          noticeDraftRef.current = undefined;
          setNotice(undefined);
        }}
        restoreDraftOnRejectedSubmit
        onSubmit={send}
        onEscape={onEscape}
        navigation={navigation}
        // Tab and Shift+Tab reach these only with no suggestion to accept.
        onReasoningCycle={() => onTab(1)}
        onModeToggle={() => onTab(-1)}
        onModelCycle={openModelPicker}
        onAutonomyLevelCycle={cycleAutonomy}
        hiddenCommands={hiddenCommands}
        // Its directory, which this TUI's open agent may not share.
        workingDirectory={cwd || undefined}
        searchFiles={searchFiles}
        skills={skills}
        onWarning={setNotice}
        inputApiRef={inputApiRef}
        onQueuedMessagesReviewShortcut={handleOpenQueuedMessageReview}
        onPullQueuedMessageShortcut={handlePullTopQueuedMessageIntoInput}
        onCommandMenuVisibilityChange={setCommandMenuVisible}
        onMenuVisibilityChange={setMenuVisible}
      />
    </Box>
  );
}

/**
 * Draws an open pane at `width` by `rows`, sized to them as it would be to
 * the terminal, and reports the rows it takes.
 */
function LeadPaneSlot({
  width,
  rows,
  pane,
  onRowsChange,
}: {
  width: number;
  rows: number;
  pane: NonNullable<WorkstreamControlOverlayProps['pane']>;
  onRowsChange: (drawn: number) => void;
}) {
  const ref = useRef<DOMElement>(null);
  const bounds = useMemo(() => ({ width, height: rows }), [width, rows]);
  return (
    <Box ref={ref} width={width} flexDirection="column" flexShrink={0}>
      <ReportRows target={ref} onRows={onRowsChange} />
      <TerminalDimensionsOverrideContext.Provider value={bounds}>
        {pane(width, rows)}
      </TerminalDimensionsOverrideContext.Provider>
    </Box>
  );
}

/**
 * The row under an agent's tab: where it runs at the left, its machine,
 * branch and pull request, and at the right how it does, how long it has
 * run and, where the user may see usage, its credits. The machine's daemon
 * version follows its name. Short of room the version gives way first, then
 * the credits, then the duration, then the branch, then the pull request. An idle agent's duration stops at the end of its last turn,
 * and is left out while nothing dates its start; credits nothing reports
 * say so, as desktop does.
 */
export function AgentTabDetails({
  node,
  machine,
  templateNames,
  startedAt,
  listedUsage,
  width,
}: {
  node: DroidNode;
  machine: MachineEntry | undefined;
  templateNames: ReadonlyMap<string, string>;
  startedAt: number | undefined;
  listedUsage: Partial<TokenUsage> | null | undefined;
  width: number;
}) {
  const t = getI18n().t;
  const { droid, group } = node;
  const endedAt =
    isDroidBusy(droid) || droid.lastActivityAt <= 0
      ? undefined
      : droid.lastActivityAt;
  const ageNow = useCountdownTick(DROIDS_VIEW_AGE_TICK_MS);
  const liveDuration = useAnimationClockValue(
    (nowMs) =>
      formatMissionElapsedTime(Math.max(0, nowMs - (startedAt ?? nowMs))),
    startedAt !== undefined && endedAt === undefined
  );
  const age = formatDroidAge(droid, ageNow, { ago: false });
  const groupLabel = getDroidsGroupLabel(group);
  const stateText =
    group === DroidGroup.Working || !age
      ? groupLabel
      : `${groupLabel} · ${age}`;
  const stateWidth = 2 + displayWidth(stateText);
  const durationLabel = t('common:workersView.columnDuration');
  const duration =
    startedAt === undefined || endedAt === undefined
      ? liveDuration
      : formatMissionElapsedTime(Math.max(0, endedAt - startedAt));
  const durationWidth =
    duration === undefined
      ? 0
      : 3 + displayWidth(durationLabel) + 1 + displayWidth(duration);
  const showsCredits = canViewTokenUsage();
  const creditsLabel = t('common:missionControlHeader.creditsShort');
  const factoryCredits = showsCredits
    ? readParticipantUsage(droid.sessionId, listedUsage)?.factoryCredits
    : undefined;
  const credits =
    factoryCredits === undefined
      ? undefined
      : formatMissionFactoryStandardCredits({ factoryCredits });
  const creditsText =
    credits ?? t('common:workstreamControl.creditsNotReported');
  const creditsWidth = showsCredits
    ? 3 + displayWidth(creditsLabel) + 1 + displayWidth(creditsText)
    : 0;

  const machineName = getDroidMachineName(
    droid.machineId,
    machine,
    templateNames
  );
  const machineWidth = 2 + displayWidth(machineName);
  const versionLabel = getMachineDaemonVersionLabel(machine?.daemonVersion);
  const fitsBesideMachine = (columns: number) =>
    machineWidth + 2 + columns <= width;
  const fitsCredits = fitsBesideMachine(
    stateWidth + durationWidth + creditsWidth
  );
  const showsDuration =
    fitsCredits || fitsBesideMachine(stateWidth + durationWidth);
  // The right side opens with two blank columns, which keep a truncated
  // machine name off its glyph.
  const rightWidth = Math.min(
    width,
    2 +
      stateWidth +
      (showsDuration ? durationWidth : 0) +
      (fitsCredits ? creditsWidth : 0)
  );
  const room = width - rightWidth;
  const branch = getDroidBranch(droid);
  const pullRequest = droid.pullRequest?.label;
  const leftWidth = (withBranch: boolean, withPullRequest: boolean) =>
    machineWidth +
    (withBranch && branch ? 3 + displayWidth(branch) : 0) +
    (withPullRequest && pullRequest ? 3 + displayWidth(pullRequest) : 0);
  const showsBranch = leftWidth(true, true) <= room;
  const showsPullRequest = leftWidth(showsBranch, true) <= room;
  const showsVersion =
    versionLabel !== undefined &&
    leftWidth(showsBranch, showsPullRequest) + 1 + displayWidth(versionLabel) <=
      room;
  const separator = <Text color={MC_COLORS.ghost}> · </Text>;
  return (
    <SplitRow
      width={width}
      rightWidth={rightWidth}
      left={
        <Text wrap="truncate-end">
          <MachineGlyph machineId={droid.machineId} machine={machine} />
          <Text color={MC_COLORS.secondary}>{` ${machineName}`}</Text>
          {showsVersion ? (
            <Text color={COLORS.text.muted}>{` ${versionLabel}`}</Text>
          ) : null}
          {showsBranch && branch ? (
            <>
              {separator}
              <Text color={MC_COLORS.tertiary}>{branch}</Text>
            </>
          ) : null}
          {showsPullRequest && pullRequest ? (
            <>
              {separator}
              <Text color={MC_COLORS.ref}>{pullRequest}</Text>
            </>
          ) : null}
        </Text>
      }
      right={
        <Text wrap="truncate-end">
          {'  '}
          <StatusGlyph group={group} />{' '}
          <Text
            color={
              group === DroidGroup.NeedsAttention
                ? COLORS.warning
                : MC_COLORS.secondary
            }
          >
            {stateText}
          </Text>
          {showsDuration && duration !== undefined ? (
            <>
              {separator}
              <Text color={MC_COLORS.tertiary}>{`${durationLabel} `}</Text>
              <Text color={MC_COLORS.dataValue}>{duration}</Text>
            </>
          ) : null}
          {fitsCredits && showsCredits ? (
            <>
              {separator}
              <Text color={MC_COLORS.tertiary}>{`${creditsLabel} `}</Text>
              <Text
                color={
                  credits === undefined
                    ? MC_COLORS.tertiary
                    : MC_COLORS.dataValue
                }
              >
                {creditsText}
              </Text>
            </>
          ) : null}
        </Text>
      }
    />
  );
}

/**
 * The left pane: its tab bar, the orchestrator's tab first and then one for
 * each agent the user opened, and the active tab's chat. Under the chat, on
 * the orchestrator's tab the lead's banner while it works; then the
 * composer messaging the tab's session, or an open pane in their place. A
 * prompt the tab waits on is answered in the composer's place, under the
 * banner while the lead works on, and queued questions or a prompt still
 * loading take a line over it. An agent's tab has a row of its details
 * between the tab bar and the chat.
 * In the detailed transcript (Ctrl+O) the chat takes the rest of the pane.
 * Scrolled back, a rule on the row under the chat counts the rows below, as
 * in the main chat. A tab
 * shown away from mid-send keeps its composer mounted, drawing nothing,
 * until the send settles.
 */
export function LeadChatPane({
  hidden,
  tabLayout,
  activeTabKey,
  tabNote,
  itemPane,
  details,
  items,
  width,
  chatWidth,
  height,
  chatRows,
  focused,
  transcript,
  newCount,
  banner,
  card,
  cardShown,
  cardBanner,
  cardFocused,
  enterAnswers,
  lineSkips,
  awaitingApproval,
  emptyText,
  sessionId,
  tab: shownTab,
  draft,
  draftOf,
  pane,
  onComposerRowsChange,
  onComposerEscape,
  composerNavigation,
  onTab,
  onChatCommand,
  onSend,
  composerApiRef,
  onDrawnRows,
  rowSources,
  queuedReviewSessionId,
  onQueuedReviewSessionIdChange,
  covered,
}: {
  /**
   * A narrow frame's sidebar has the keys, or the frame is too small for the
   * panes. The pane stays mounted, drawing nothing, so its composer keeps a
   * send in flight and takes a paste. An open pane in it closes.
   */
  hidden: boolean;
  tabLayout: PaneTabBarLayout;
  activeTabKey: string;
  /** At the right of the tab row. */
  tabNote: string | undefined;
  /**
   * An item's tab's content, in place of the chat and the composer, which
   * stays mounted, hidden.
   */
  itemPane: ReactNode | undefined;
  /** An agent's tab's row of details, drawn over its chat. */
  details: ReactNode | undefined;
  /** The rows to show, already windowed to the pane. */
  items: readonly LeadChatRow[];
  width: number;
  /** The width `items` are laid out to, which the pane clips or pads. */
  chatWidth: number;
  height: number;
  /** Rows the chat gets between the tab bar and what is under it. */
  chatRows: number;
  /** The composer has the keys. */
  focused: boolean;
  /** Draws the detailed transcript, with no composer. */
  transcript: boolean;
  /** Rows below the window while it is scrolled back. */
  newCount: number;
  banner: LeadChatBanner | undefined;
  /** What the tab waits on. */
  card: AnswerCardController;
  /** The composer shows, with the card in its place or over it. */
  cardShown: boolean;
  /** Over a prompt the lead works on under, out of the card's rows. */
  cardBanner: LeadChatBanner | undefined;
  /** The prompt in the composer's place has the keys. */
  cardFocused: boolean;
  /** Enter shows the queued form the line over the composer counts. */
  enterAnswers: boolean;
  /** Ctrl+X skips the set Enter would show first. */
  lineSkips: boolean;
  /** The tab's session waits for the user to approve a tool call. */
  awaitingApproval: boolean;
  /** Shown in place of a chat with no messages. */
  emptyText: string;
  /** The active tab's session, which keys its tab and its composer. */
  sessionId: string;
  /** What the active tab's composer messages its session with. */
  tab: LeadComposerTab;
  draft: LeadComposerDraftState;
  /** Another tab's draft, for its composer while a send from it is in flight. */
  draftOf: (key: string) => LeadComposerDraftState | undefined;
  pane: WorkstreamControlOverlayProps['pane'];
  /** The rows the composer, or the pane in its place, takes. */
  onComposerRowsChange: (rows: number) => void;
  onComposerEscape: () => void;
  /** What the composer's navigation keys open. */
  composerNavigation: ChatInputNavigation;
  onTab: (delta: 1 | -1) => void;
  onChatCommand: WorkstreamControlOverlayProps['onChatCommand'];
  /** A message is on its way to the tab's session. */
  onSend: () => void;
  composerApiRef: RefObject<ChatInputApi | null>;
  /** The rows a shown unit lays out to at the pane's inner width. */
  onDrawnRows: LeadChatDrawnRowsHandler;
  /** Where the chat's units record the lines they last drew. */
  rowSources: MouseRowSources;
  /** The session whose queue its composer reviews. */
  queuedReviewSessionId: string | undefined;
  onQueuedReviewSessionIdChange: Dispatch<SetStateAction<string | undefined>>;
  /** A modal over Workstream Control has the keys. */
  covered: boolean;
}) {
  const inner = Math.max(1, width - 2);
  const detailsRows = details ? WORKSTREAM_CONTROL_AGENT_DETAILS_ROWS : 0;
  // A failed send hands its draft back, attachments included, only to the
  // composer it went from while that composer is mounted. So the composer
  // stays mounted under the detailed transcript, an open pane and an item's
  // tab, and a tab shown away from keeps its composer until its submissions
  // settle. An open pane, which has the keys, shows over an item's tab.
  const itemShown = itemPane !== undefined && !pane;
  const composerShown = !hidden && !transcript && !pane && !itemShown;
  const cardRows = cardShown ? (card.view?.rows ?? 0) : 0;
  // A prompt shows in the composer's place. The composer stays mounted
  // under it, keeping a failed send's draft.
  const cardCovers = cardShown && card.view?.kind === AnswerCardKind.Prompt;
  const [sending, setSending] = useState<
    ReadonlyMap<string, { sends: number; tab: LeadComposerTab }>
  >(() => new Map());
  const startSend = (id: string, tab: LeadComposerTab) => {
    setSending((current) =>
      new Map(current).set(id, {
        sends: (current.get(id)?.sends ?? 0) + 1,
        tab,
      })
    );
  };
  const settleSend = (id: string) => {
    setSending((current) => {
      const known = current.get(id);
      if (!known) return current;
      const next = new Map(current);
      if (known.sends > 1) next.set(id, { ...known, sends: known.sends - 1 });
      else next.delete(id);
      return next;
    });
  };
  const composerIds = [
    sessionId,
    ...[...sending.keys()].filter((id) => id !== sessionId),
  ];
  return (
    <Box
      width={width}
      height={height}
      flexDirection="column"
      overflow="hidden"
      display={hidden ? 'none' : 'flex'}
    >
      <PaneTabBar
        width={width}
        layout={tabLayout}
        activeKey={activeTabKey}
        focused={focused}
        note={tabNote}
      />
      <Box
        width={width}
        flexDirection="column"
        flexGrow={1}
        paddingX={1}
        overflow="hidden"
      >
        {hidden ? null : itemShown ? (
          itemPane
        ) : (
          <>
            {details ? (
              <>
                {details}
                <Box width={inner} height={1} />
              </>
            ) : null}
            <MouseRowSourcesContext.Provider value={rowSources}>
              <LeadChatMessages
                items={items}
                chatRows={chatRows}
                width={chatWidth}
                emptyText={emptyText}
                awaitingApproval={awaitingApproval}
                onDrawnRows={onDrawnRows}
              />
            </MouseRowSourcesContext.Provider>
            {/* The row under the chat, blank until it is scrolled back. */}
            {!transcript || newCount > 0 ? (
              <Box width={inner} height={1}>
                {newCount > 0 ? (
                  <NewerLinesNotice width={inner} count={newCount} />
                ) : null}
              </Box>
            ) : null}
          </>
        )}
        {pane && !transcript && !hidden ? (
          <LeadPaneSlot
            width={inner}
            rows={Math.max(
              0,
              height - WORKSTREAM_CONTROL_TAB_BAR_ROWS - detailsRows - 1
            )}
            pane={pane}
            onRowsChange={onComposerRowsChange}
          />
        ) : null}
        <Box
          width={inner}
          flexDirection="column"
          display={composerShown ? 'flex' : 'none'}
        >
          {cardCovers && cardBanner ? (
            <LeadBanner banner={cardBanner} width={inner} />
          ) : null}
          <AnswerCard
            card={card}
            width={inner}
            shown={cardShown}
            focused={cardFocused}
            enterAnswers={enterAnswers}
            lineSkips={lineSkips}
          />
          {composerIds.map((id) => {
            const shown = id === sessionId;
            const tab = shown ? shownTab : sending.get(id)?.tab;
            const tabDraft = shown ? draft : draftOf(id);
            if (!tab || !tabDraft) return null;
            return (
              <LeadComposer
                // A tab's draft and its menus belong to its session, and a
                // tab closed and reopened in one batch has a new draft.
                key={`${id}:${tabDraft.id}`}
                width={inner}
                // The chat keeps a row above it.
                maxHeight={Math.max(
                  1,
                  height -
                    WORKSTREAM_CONTROL_TAB_BAR_ROWS -
                    detailsRows -
                    1 -
                    (shown ? cardRows : 0) -
                    1
                )}
                sessionId={id}
                cwd={tab.cwd}
                busy={tab.busy}
                compacting={tab.compacting}
                focused={focused && shown && composerShown && !cardCovers}
                hidden={!shown || !composerShown || cardCovers}
                banner={shown ? banner : undefined}
                placeholder={tab.placeholder}
                draft={tabDraft}
                onEscape={onComposerEscape}
                navigation={composerNavigation}
                onTab={onTab}
                orchestrator={tab.orchestrator}
                commands={tab.commands}
                onChatCommand={onChatCommand}
                onSubmitStart={() => startSend(id, tab)}
                onSubmitSettled={() => settleSend(id)}
                onSend={onSend}
                onRowsChange={onComposerRowsChange}
                inputApiRef={shown ? composerApiRef : undefined}
                queuedReviewSessionId={queuedReviewSessionId}
                onQueuedReviewSessionIdChange={onQueuedReviewSessionIdChange}
                covered={covered}
              />
            );
          })}
        </Box>
      </Box>
    </Box>
  );
}

/** Shown in an agent's credits cell while no usage is known for it. */
const NO_CREDITS = '—';

/** The table's columns take the place of the list's location columns. */
const NO_LOCATION_COLUMNS: DroidsListColumnsShown = {
  folder: false,
  branch: false,
  machine: false,
};

const NO_LOCATION_WIDEST: DroidsListColumnsWidest = {
  folder: 0,
  branch: 0,
  branchWithoutPr: 0,
  pr: 0,
};

/** The table's column labels, each cut to its column, over its rule. */
function AgentsTableHeader({
  columns,
  width,
}: {
  columns: DroidsListTableColumns;
  width: number;
}) {
  const t = getI18n().t;
  const gap = ' '.repeat(DROIDS_LIST_TABLE_GAP);
  const left = (label: string, columnWidth: number) =>
    columnWidth > 0
      ? `${gap}${padEndByDisplayWidth(truncateEndByDisplayWidth(label, columnWidth), columnWidth)}`
      : '';
  const right = (label: string, columnWidth: number) => {
    if (columnWidth <= 0) return '';
    const shown = truncateEndByDisplayWidth(label, columnWidth);
    return `${gap}${' '.repeat(columnWidth - displayWidth(shown))}${shown}`;
  };
  const titleWidth = Math.max(1, columns.title - DROIDS_LIST_GLYPH_WIDTH);
  const header = [
    ' '.repeat(DROIDS_LIST_GUTTER_WIDTH + DROIDS_LIST_GLYPH_WIDTH),
    padEndByDisplayWidth(
      truncateEndByDisplayWidth(
        t('common:workstreamControlAgents.columnAgent'),
        titleWidth
      ),
      titleWidth
    ),
    left(t('common:workstreamControlAgents.columnMachine'), columns.machine),
    left('', columns.machineVersion),
    left(t('common:pullRequestList.columnPullRequest'), columns.pullRequest),
    right(t('common:workstreamControlAgents.columnCredits'), columns.credits),
    right(t('common:workstreamControlAgents.columnAge'), columns.age),
  ].join('');
  return (
    <>
      <Box width={width} height={1}>
        <Text color={MC_COLORS.tertiary} wrap="truncate-end">
          {header}
        </Text>
      </Box>
      <Box width={width} height={1}>
        <Text color={MC_COLORS.border}>{'─'.repeat(width)}</Text>
      </Box>
    </>
  );
}

/**
 * Every agent, by status or by machine, as a table of their machine, pull
 * request, credits and age under a header row and a rule, and a failed
 * listing's error on its last row. It ticks the ages itself, so the rest of
 * the frame doesn't redraw for them.
 */
export function AgentsTable({
  roster,
  items,
  lines,
  focusedIndex,
  width,
  rows,
  columns,
  byMachine,
}: {
  roster: MissionRosterController & { model: MissionRosterModel };
  items: readonly DroidsListItem[];
  /** The list's lines already windowed to the table. */
  lines: DroidsListLine[];
  focusedIndex: number;
  width: number;
  rows: number;
  /** The table's columns, fitted to `width`. */
  columns: DroidsListTableColumns;
  byMachine: boolean;
}) {
  const t = getI18n().t;
  const now = useCountdownTick(DROIDS_VIEW_AGE_TICK_MS);
  const { model } = roster;
  const inner = Math.max(1, width - 2);
  const credits = (sessionId: string) => {
    const factoryCredits = readParticipantUsage(
      sessionId,
      model.listedAgents.get(sessionId)?.usage
    )?.factoryCredits;
    return factoryCredits === undefined
      ? NO_CREDITS
      : formatMissionFactoryStandardCredits({ factoryCredits });
  };
  return (
    <Box width={width} height={rows} flexDirection="column" paddingX={1}>
      <AgentsTableHeader columns={columns} width={inner} />
      <Box
        width={inner}
        height={Math.max(1, rows - WORKSTREAM_CONTROL_SECTION_HEADING_ROWS)}
        flexDirection="column"
      >
        <DroidsListRegion
          items={items}
          lines={lines}
          focusedIndex={focusedIndex}
          width={inner}
          now={now}
          machines={model.machinesById}
          shown={NO_LOCATION_COLUMNS}
          widest={NO_LOCATION_WIDEST}
          byMachine={byMachine}
          templateNames={roster.templateNames}
          onScreenSessionId={roster.currentSessionId}
          opening={roster.opening}
          countLabel={getAgentCountLabel}
          shortAges
          plainPreviews
          table={{ columns, credits }}
          emptyText={t('common:missionRoster.empty')}
          loadingText={
            !model.loaded && model.error === null
              ? t('common:missionRoster.lineListing')
              : undefined
          }
        />
        {model.error !== null ? (
          <Box flexShrink={0}>
            <Text color={COLORS.warning} wrap="truncate-end">
              {safeDroidText(model.error)}
            </Text>
          </Box>
        ) : null}
      </Box>
    </Box>
  );
}

const PULL_REQUEST_GROUP_LABEL_KEYS = {
  [MissionV2PullRequestGroupKind.Open]: 'common:workstreamControl.prOpen',
  [MissionV2PullRequestGroupKind.Draft]: 'common:workstreamControl.prDraft',
  [MissionV2PullRequestGroupKind.Merged]: 'common:workstreamControl.prMerged',
  [MissionV2PullRequestGroupKind.Closed]: 'common:workstreamControl.prClosed',
} as const;

const PULL_REQUEST_GROUP_COUNT_KEYS = {
  [MissionV2PullRequestGroupKind.Open]:
    'common:workstreamControl.pullRequestsOpen',
  [MissionV2PullRequestGroupKind.Draft]:
    'common:workstreamControl.pullRequestsDraft',
  [MissionV2PullRequestGroupKind.Merged]:
    'common:workstreamControl.pullRequestsMerged',
  [MissionV2PullRequestGroupKind.Closed]:
    'common:workstreamControl.pullRequestsClosed',
} as const;

const PULL_REQUEST_COLUMN_GAP = ' '.repeat(WORKSTREAM_CONTROL_PR_COLUMN_GAP);

/**
 * What a pull request row's Status column says: while open, its checks'
 * verdict (`✗ N failed`, else `● N running`, else a bare `✓`), else its
 * state. The row leaves exact counts to the details pane: the provider's
 * counts include runs a re-run replaced and skipped runs, and leave out
 * required checks that have not reported, so they never match its list.
 */
function getPullRequestStatusCell(row: WorkstreamPullRequestRow): {
  checks: { text: string; color: string } | undefined;
  label: string;
} {
  const t = getI18n().t;
  const counts =
    row.groupKind === MissionV2PullRequestGroupKind.Open
      ? row.checkCounts
      : undefined;
  if (counts === undefined || counts.total <= 0) {
    return {
      checks: undefined,
      label: t(PULL_REQUEST_GROUP_LABEL_KEYS[row.groupKind]),
    };
  }
  let checkStatus = PullRequestCheckStatus.Success;
  let verdict = '';
  if (counts.failed > 0) {
    checkStatus = PullRequestCheckStatus.Failure;
    verdict = t('common:workstreamControlPullRequests.checksFailedCount', {
      count: counts.failed,
    });
  } else if (counts.pending > 0) {
    checkStatus = PullRequestCheckStatus.Pending;
    verdict = t('common:workstreamControlPullRequests.checksRunning', {
      count: counts.pending,
    });
  }
  const check = getPullRequestCheck({ read: row.read, checkStatus });
  const glyph = check?.glyph ?? '·';
  return {
    checks: {
      text: verdict === '' ? glyph : `${glyph} ${verdict}`,
      color: check?.color ?? MC_COLORS.ghost,
    },
    label: '',
  };
}

function formatPullRequestDiff(
  row: WorkstreamPullRequestRow
): { additions: string; deletions: string } | undefined {
  if (row.additions === undefined && row.deletions === undefined) {
    return undefined;
  }
  const additions = `+${row.additions ?? 0}`;
  const deletions = `-${row.deletions ?? 0}`;
  return { additions, deletions };
}

/**
 * The pull requests' heading: their title, and at the right how many there
 * are by state, or in all where that doesn't fit. With none, and no rows
 * under it to say so, it says so itself.
 */
function PullRequestsHeading({
  width,
  pullRequests,
  inlineEmpty,
}: {
  width: number;
  pullRequests: readonly WorkstreamPullRequestRow[];
  inlineEmpty: boolean;
}) {
  const t = getI18n().t;
  const title = t('common:workstreamControl.pullRequests');
  const titleText = (
    <Text color={MC_COLORS.emphasis} bold>
      {title}
    </Text>
  );
  if (pullRequests.length === 0) {
    return (
      <Box width={width} height={1} overflow="hidden">
        <Text wrap="truncate-end">
          {titleText}
          {inlineEmpty ? (
            <Text color={MC_COLORS.tertiary}>
              {`  ${t('common:workstreamControl.noPullRequests')}`}
            </Text>
          ) : null}
        </Text>
      </Box>
    );
  }
  const groupCounts = new Map<MissionV2PullRequestGroupKind, number>();
  for (const row of pullRequests) {
    groupCounts.set(row.groupKind, (groupCounts.get(row.groupKind) ?? 0) + 1);
  }
  const parts = [...groupCounts].map(([kind, count]) =>
    t(PULL_REQUEST_GROUP_COUNT_KEYS[kind], { count })
  );
  const separator = ' · ';
  const byState = parts.join(separator);
  const fits = displayWidth(title) + 2 + displayWidth(byState) <= width;
  const summary = fits
    ? parts
    : [
        t('common:workstreamControl.pullRequestCount', {
          count: pullRequests.length,
        }),
      ];
  return (
    <SplitRow
      width={width}
      rightWidth={Math.min(
        Math.max(0, width - displayWidth(title) - 2),
        displayWidth(summary.join(separator))
      )}
      left={titleText}
      right={
        <Text wrap="truncate-end">
          {summary.map((part, index) => (
            <Text key={part}>
              {index > 0 ? (
                <Text color={MC_COLORS.ghost}>{separator}</Text>
              ) : null}
              <Text color={MC_COLORS.tertiary}>{part}</Text>
            </Text>
          ))}
        </Text>
      }
    />
  );
}

/**
 * The Overview's pull requests under their heading and a blank row. With
 * none, a single row says so beside the heading.
 */
export const PullRequestsPane = memo(function PullRequestsPane({
  pullRequests,
  offset,
  highlightedUrl,
  width,
  rows,
}: {
  pullRequests: readonly WorkstreamPullRequestRow[];
  /** The first row shown, as the wheel scrolled the list. */
  offset: number;
  /** The row a click highlighted, apart from the agent selection. */
  highlightedUrl?: string;
  width: number;
  rows: number;
}) {
  useRepaintOnThemeChange();
  const t = getI18n().t;
  const inner = Math.max(1, width - 2);
  const listRows = Math.max(0, rows - WORKSTREAM_CONTROL_SECTION_HEADING_ROWS);
  const visible = pullRequests.slice(offset, offset + listRows);
  // Each column lines up across the visible rows and under its title: the
  // title fills, the status starts at one column, and the diff counts end at
  // one column each.
  const cells = visible.map((row) => ({
    row,
    status: getPullRequestStatusCell(row),
    diff: formatPullRequestDiff(row),
  }));
  const titles = {
    reference: t('common:pullRequestList.columnPullRequest'),
    title: t('common:pullRequestList.columnTitle'),
    status: t('common:workstreamControl.columnStatus'),
    changes: t('common:workstreamControl.columnChanges'),
  };
  const referenceWidth = Math.max(
    displayWidth(titles.reference),
    ...cells.map(({ row }) => displayWidth(row.reference))
  );
  const deletionsWidth = Math.max(
    0,
    ...cells.map(({ diff }) => diff?.deletions.length ?? 0)
  );
  const additionsWidth = Math.max(
    0,
    ...cells.map(({ diff }) => diff?.additions.length ?? 0)
  );
  const columns = fitWorkstreamPullRequestColumns(inner, {
    reference: referenceWidth,
    status: Math.max(
      displayWidth(titles.status),
      ...cells.map(({ status }) =>
        displayWidth(status.checks?.text ?? status.label)
      )
    ),
    additions:
      additionsWidth > 0
        ? Math.max(
            additionsWidth,
            displayWidth(titles.changes) - 1 - deletionsWidth
          )
        : 0,
    deletions: deletionsWidth,
  });
  const header = [
    ' '.repeat(WORKSTREAM_CONTROL_PR_REFERENCE_COLUMN),
    padEndByDisplayWidth(titles.reference, referenceWidth),
    PULL_REQUEST_COLUMN_GAP,
    padEndByDisplayWidth(
      truncateEndByDisplayWidth(titles.title, columns.title),
      columns.title
    ),
    columns.status > 0
      ? `${PULL_REQUEST_COLUMN_GAP}${padEndByDisplayWidth(titles.status, columns.status)}`
      : '',
    columns.additions > 0
      ? `${PULL_REQUEST_COLUMN_GAP}${' '.repeat(
          Math.max(
            0,
            columns.additions +
              1 +
              columns.deletions -
              displayWidth(titles.changes)
          )
        )}${titles.changes}`
      : '',
  ].join('');
  return (
    <Box width={width} height={rows} flexDirection="column" paddingX={1}>
      <PullRequestsHeading
        width={inner}
        pullRequests={pullRequests}
        inlineEmpty={listRows === 0}
      />
      {listRows === 0 ? null : visible.length === 0 ? (
        <Box width={inner} height={1} />
      ) : (
        <Box width={inner} height={1}>
          <Text color={MC_COLORS.tertiary} wrap="truncate-end">
            {header}
          </Text>
        </Box>
      )}
      {listRows === 0 ? null : visible.length === 0 ? (
        <>
          <Box width={inner} height={1}>
            <Text color={MC_COLORS.tertiary} wrap="truncate-end">
              {t('common:workstreamControl.noPullRequests')}
            </Text>
          </Box>
          <BlankRows count={listRows - 1} width={inner} />
        </>
      ) : (
        <>
          {cells.map(({ row, status, diff }) => {
            const check = getPullRequestStateCheck(row);
            return (
              <SelectionBand
                key={row.pullRequest.url}
                focused={row.pullRequest.url === highlightedUrl}
                width={inner}
              >
                <Box width={inner} height={1}>
                  <Text wrap="truncate-end">
                    <Text color={check?.color ?? MC_COLORS.ghost}>
                      {`${check?.glyph ?? '·'} `}
                    </Text>
                    <Text color={MC_COLORS.ref} underline>
                      {makeHyperlink(row.reference, row.pullRequest.url)}
                    </Text>
                    <Text>
                      {' '.repeat(referenceWidth - displayWidth(row.reference))}
                    </Text>
                    <Text color={COLORS.text.primary}>
                      {`${PULL_REQUEST_COLUMN_GAP}${padEndByDisplayWidth(
                        truncateEndByDisplayWidth(row.title, columns.title),
                        columns.title
                      )}`}
                    </Text>
                    {columns.status > 0 && status.checks !== undefined ? (
                      <Text>
                        {PULL_REQUEST_COLUMN_GAP}
                        <Text color={status.checks.color}>
                          {padEndByDisplayWidth(
                            status.checks.text,
                            columns.status
                          )}
                        </Text>
                      </Text>
                    ) : columns.status > 0 ? (
                      <Text>
                        {PULL_REQUEST_COLUMN_GAP}
                        <Text color={COLORS.text.primary}>
                          {padEndByDisplayWidth(status.label, columns.status)}
                        </Text>
                      </Text>
                    ) : null}
                    {columns.additions > 0 ? (
                      <Text>
                        {PULL_REQUEST_COLUMN_GAP}
                        <Text color={MC_COLORS.done}>
                          {(diff?.additions ?? '').padStart(columns.additions)}
                        </Text>
                        <Text color={MC_COLORS.fail}>
                          {` ${(diff?.deletions ?? '').padStart(columns.deletions)}`}
                        </Text>
                      </Text>
                    ) : null}
                  </Text>
                </Box>
              </SelectionBand>
            );
          })}
          <BlankRows count={listRows - visible.length} width={inner} />
        </>
      )}
    </Box>
  );
});
