import { Text } from 'ink';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { type CronRecord } from '@factory/droid-sdk-core/protocol/daemon';
import {
  McpStatus,
  type McpStatusChangedNotification,
} from '@factory/droid-sdk-core/protocol/droid';
import { isDiagnosticIssue } from '@factory/runtime/diagnostics';
import {
  classifyUpdateError,
  UpdateErrorCategory,
  UpdaterState,
  UpdaterStateType,
} from '@factory/updater';
import { formatNextLoopSummary } from '@factory/utils/crons';
import { assertNever } from '@factory/utils/errors';

import { COLORS } from '@/components/chat/themedColors';
import { DROIDS_LIST_SUMMARY_SEPARATOR } from '@/components/droids-view/constants';
import type {
  DroidsFooterHint,
  RemoteDroidLocation,
} from '@/components/droids-view/types';
import {
  fitRemoteDroidLocation,
  getDroidsViewHintKey,
  getRemoteDroidBranchLabel,
} from '@/components/droids-view/utils';
import { FooterNoticeTone } from '@/components/enums';
import type {
  FooterNotice,
  FooterPullRequest,
  TimerPersistentState,
  UpdateNotice,
  UpdateNoticeDisplay,
} from '@/components/types';
import { AgentStatusState } from '@/hooks/enums';
import type { IdeContextState } from '@/hooks/types';
import { useDiagnosticsStatus } from '@/hooks/useDiagnosticsStatus';
import { getI18n } from '@/i18n/index';
import { formatChordLabelForFooter } from '@/keyboard/keyboardChords';
import { describeBtwSideChatTag } from '@/services/btw/BtwManager';
import type { BtwSideChatTag } from '@/services/btw/enums';
import type { DroidPullRequest } from '@/services/droids-view/types';
import { PrStatus } from '@/services/enums';
import { getSandboxService } from '@/services/SandboxService';
import { getSessionService } from '@/services/SessionService';
import { getSettingsService } from '@/services/SettingsService';
import type { PrState } from '@/services/types';
import {
  subscribeToNonBlockingUpdates,
  getNonBlockingUpdateState,
} from '@/services/update/UpdateService';
import { useAnimationTick } from '@/utils/animationClock';
import { SYSTEM_PROMPT_TOKENS } from '@/utils/constants';
import {
  computeContextPercentage,
  contextPercentageFromRatio,
} from '@/utils/contextUsage';
import { detectManagedEnvironment } from '@/utils/detectManagedEnvironment';
import { displayWidth } from '@/utils/displayWidth';
import { ManagedEnvironmentConfidence } from '@/utils/enums';
import { formatDurationCompact } from '@/utils/format';
import { ghosttyProgressIsSupported } from '@/utils/ghosttyProgress';
import { ideDetector } from '@/utils/ide-detector';
import { isWindowsLike } from '@/utils/isWsl';
import { getTerminalInfo } from '@/utils/terminalInfo';
import {
  linkSegment,
  renderTwoSidedTerminalRow,
  segmentsWidth,
  textSegment,
  truncateSegments,
} from '@/utils/terminalSegments';
import type { TerminalSegment } from '@/utils/terminalSegments/types';
import type { TerminalInfo } from '@/utils/types';

import type { MutableRefObject } from 'react';

const ACTIVE_AGENT_STATES = new Set<AgentStatusState>([
  AgentStatusState.Thinking,
  AgentStatusState.Streaming,
  AgentStatusState.Compressing,
  AgentStatusState.ExecutingTool,
]);
const GIT_BRANCH_ICON = '\uF418';
const isWindows = isWindowsLike();

let cachedTerminalInfo: TerminalInfo | null = null;

const STATUS_SEPARATOR = ' | ';
const ROW_GAP = 1;

interface FooterStatusRowProps {
  width: number;
  /**
   * What just happened to the draft, such as Ctrl+S parking it, or the tip
   * that Ctrl+S can park it
   */
  draftNotice?: string | null;
  chatDraftEmpty: boolean;
  timerState: MutableRefObject<TimerPersistentState>;
  statusState: AgentStatusState;
  sessionId: string | null;
  lastTokenUsage?: number | null;
  /** Sizes the context meter when {@link lastTokenUsage} is hidden. */
  contextUsageRatio?: number | null;
  scheduledTasks: CronRecord[];
  /** Queued AskUser sets still waiting on the user. */
  pendingSetCount: number;
  /** Null shows no pull request. */
  pullRequest: FooterPullRequest | null;
  sandboxEnabled: boolean;
  mcpVisible: boolean;
  mcpStatus: McpStatus;
  /** The daemon summary behind `mcpStatus`; null before the first report. */
  mcpSummary?: McpStatusChangedNotification['summary'] | null;
  ideState: IdeContextState;
  getSelectedLineCount: () => number;
  hasSelection: () => boolean;
  /** Muted "Archived" label while the active session carries the archive label. */
  isSessionArchived: boolean;
  updateNoticeDisplay: UpdateNoticeDisplay;
  /** Discovery hint for the Droids view; omitted while the view is off. */
  droidsHint?: DroidsFooterHint;
  /** Where a droid on another machine works; set only for remote sessions. */
  remoteDroidLocation?: RemoteDroidLocation;
  /** What the closed side chat is doing or holds; omitted while it is open. */
  btwTag?: BtwSideChatTag | null;
  /** A short-lived notice, such as where a copy went, shown in place of the whole left side. */
  notice?: FooterNotice;
}

function appendWithSeparator(
  target: TerminalSegment[],
  segments: TerminalSegment[],
  separator: string = STATUS_SEPARATOR
): void {
  if (segments.length === 0) return;
  if (target.length > 0) {
    target.push(textSegment(separator, { color: COLORS.text.muted }));
  }
  target.push(...segments);
}

/**
 * The pointer to the Droids view: the open shortcut followed by how many other
 * droids wait on you and how many are new, or a plain hint when there are none.
 */
function buildDroidsHintSegments(
  { canOpen, attentionCount, unseenCount }: DroidsFooterHint,
  chatDraftEmpty: boolean
): TerminalSegment[] {
  const t = getI18n().t;
  const key = getDroidsViewHintKey(chatDraftEmpty, formatChordLabelForFooter);
  if (attentionCount === 0 && unseenCount === 0) {
    return canOpen
      ? [
          textSegment(t('common:droidsView.footerHint', { key }), {
            color: COLORS.text.muted,
          }),
        ]
      : [];
  }
  const segments: TerminalSegment[] = [];
  if (attentionCount > 0) {
    segments.push(
      textSegment(
        canOpen
          ? t('common:droidsView.footerAttentionShortcut', {
              key,
              count: attentionCount,
            })
          : t('common:droidsView.footerAttention', { count: attentionCount }),
        { color: COLORS.warning }
      )
    );
  }
  if (unseenCount > 0) {
    const newCount = textSegment(
      t('common:droidsView.newCount', { count: unseenCount }),
      { color: COLORS.primary }
    );
    appendWithSeparator(
      segments,
      canOpen && attentionCount === 0
        ? [textSegment(`${key} `, { color: COLORS.primary }), newCount]
        : [newCount],
      DROIDS_LIST_SUMMARY_SEPARATOR
    );
  }
  return segments;
}

/** The side chat's hint, longest form first. */
function buildBtwTagForms(tag: BtwSideChatTag): TerminalSegment[][] {
  const t = getI18n().t;
  return [
    t('common:btw.tag.withKey', { tag: describeBtwSideChatTag(tag) }),
    t('common:btw.tag.short'),
  ].map((text) => [textSegment(text, { color: COLORS.btw })]);
}

function selectUpdateErrorKey(
  error: Error,
  isManagedEnvironment: boolean
): string {
  const category = classifyUpdateError(error);

  switch (category) {
    case UpdateErrorCategory.FileLocked:
      return isManagedEnvironment
        ? 'update.errorFileLockedManaged'
        : 'update.errorFileLocked';
    case UpdateErrorCategory.PermissionDenied:
      return isManagedEnvironment
        ? 'update.errorPermissionManaged'
        : 'update.errorPermission';
    case UpdateErrorCategory.DiskFull:
      return 'update.errorDiskFull';
    case UpdateErrorCategory.Network:
      return 'update.errorNetwork';
    case UpdateErrorCategory.VerificationFailed:
      return 'update.errorVerification';
    case UpdateErrorCategory.Unknown:
    default:
      return 'update.error';
  }
}

type UpdateNoticeAction =
  | { type: 'state-changed'; state: UpdaterState | null }
  | { type: 'draft-edited' };

function classifyUpdateNotice(state: UpdaterState | null): UpdateNotice {
  if (state === null) return { kind: 'hidden' };

  switch (state.type) {
    case UpdaterStateType.Checking:
      return { kind: 'progress', key: 'update.checking' };
    case UpdaterStateType.UpdateAvailable:
      return {
        kind: 'progress',
        key: 'update.available',
        version: state.version,
      };
    case UpdaterStateType.Downloading:
      return { kind: 'progress', key: 'update.downloading' };
    case UpdaterStateType.Verifying:
      return { kind: 'progress', key: 'update.verifying' };
    case UpdaterStateType.Installing:
      return { kind: 'progress', key: 'update.installing' };
    case UpdaterStateType.Complete:
      return state.skipped
        ? { kind: 'hidden' }
        : { kind: 'ready', version: state.version };
    case UpdaterStateType.Error:
      return { kind: 'error', error: state.error };
    case UpdaterStateType.NoUpdate:
      return { kind: 'hidden' };
    default:
      return assertNever(state);
  }
}

function updateNoticeReducer(
  current: UpdateNoticeDisplay,
  action: UpdateNoticeAction
): UpdateNoticeDisplay {
  if (action.type === 'draft-edited') {
    if (current.notice.kind === 'hidden' || current.dismissed) return current;
    return { ...current, dismissed: true };
  }

  const notice = classifyUpdateNotice(action.state);
  return {
    notice,
    dismissed:
      notice.kind === 'progress' &&
      current.notice.kind === 'progress' &&
      current.dismissed,
  };
}

export function useUpdateNoticeDisplay(): {
  display: UpdateNoticeDisplay;
  dismissAfterDraftEdit: () => void;
} {
  const [display, dispatch] = useReducer(
    updateNoticeReducer,
    undefined,
    () => ({
      notice: classifyUpdateNotice(getNonBlockingUpdateState()),
      dismissed: false,
    })
  );

  useEffect(
    () =>
      subscribeToNonBlockingUpdates((state) => {
        dispatch({ type: 'state-changed', state });
      }),
    []
  );

  const dismissAfterDraftEdit = useCallback(() => {
    dispatch({ type: 'draft-edited' });
  }, []);

  return { display, dismissAfterDraftEdit };
}

export function getContextTokenLimit(): number {
  return getSettingsService().getCompactionTokenLimitForModel(
    getSessionService().getModel()
  );
}

function formatContextPercentage(
  lastTokenUsage: number | null,
  contextUsageRatio: number | null
): string | null {
  let percentage: number;
  if (lastTokenUsage !== null && lastTokenUsage > 0) {
    ({ percentage } = computeContextPercentage({
      lastTokenUsage,
      tokenLimit: getContextTokenLimit(),
      systemPromptTokens: SYSTEM_PROMPT_TOKENS,
    }));
  } else if (contextUsageRatio !== null) {
    ({ percentage } = contextPercentageFromRatio(contextUsageRatio));
  } else {
    return null;
  }

  if (percentage === 0) {
    return getI18n().t('common:assistantTimer.lessThanOnePercent');
  }

  return `${percentage}%`;
}

function useAssistantTimerLabel({
  statusState,
  sessionId,
  lastTokenUsage,
  contextUsageRatio,
  timerState,
}: Pick<
  FooterStatusRowProps,
  | 'statusState'
  | 'sessionId'
  | 'lastTokenUsage'
  | 'contextUsageRatio'
  | 'timerState'
>): string | null {
  const { t } = useTranslation('common');
  const ps = timerState.current;
  const [assistantActiveTimeMs, setAssistantActiveTimeMs] = useState(() => {
    if (ps.sessionId !== null && ps.sessionId !== sessionId) {
      ps.activeStart = null;
      ps.accumulatedTimeMs = null;
    }
    ps.sessionId = sessionId;
    return ps.accumulatedTimeMs ?? getSessionService().getAssistantActiveTime();
  });
  const isTimerActive = ACTIVE_AGENT_STATES.has(statusState);
  // 1s is a multiple of the shared animation interval, so the timer label
  // rides an existing clock tick instead of adding renders of its own.
  useAnimationTick(1_000, isTimerActive);
  const lastSessionIdRef = useRef<string | null>(sessionId);
  const assistantActiveTimeMsRef = useRef(assistantActiveTimeMs);
  assistantActiveTimeMsRef.current = assistantActiveTimeMs;

  useEffect(() => {
    const sessionService = getSessionService();
    if (sessionId !== lastSessionIdRef.current) {
      lastSessionIdRef.current = sessionId;
      ps.activeStart = null;
      ps.accumulatedTimeMs = null;
      ps.sessionId = sessionId;
      setAssistantActiveTimeMs(sessionService.getAssistantActiveTime());
    }
  }, [ps, sessionId]);

  useEffect(() => {
    if (isTimerActive) {
      if (ps.activeStart === null) ps.activeStart = Date.now();
    } else if (ps.activeStart !== null) {
      const elapsed = Date.now() - ps.activeStart;
      ps.activeStart = null;
      setAssistantActiveTimeMs((prev) => prev + elapsed);
    }
  }, [isTimerActive, ps, sessionId]);

  useEffect(
    () => () => {
      const base = assistantActiveTimeMsRef.current;
      const inFlight = ps.activeStart ? Date.now() - ps.activeStart : 0;
      ps.accumulatedTimeMs = base + inFlight;
      if (ps.activeStart !== null) ps.activeStart = Date.now();
    },
    [ps]
  );

  const displayAssistantTimeMs = Math.max(
    0,
    assistantActiveTimeMs + (ps.activeStart ? Date.now() - ps.activeStart : 0)
  );
  const assistantTimeLabel = formatDurationCompact(displayAssistantTimeMs);
  const showTimer = assistantTimeLabel !== '0s';
  const contextPercentage = getSettingsService().getShowTokenUsageIndicator()
    ? formatContextPercentage(lastTokenUsage ?? null, contextUsageRatio ?? null)
    : null;

  if (!showTimer && !contextPercentage) return null;

  const parts: string[] = [];
  if (showTimer) parts.push(`⏱ ${assistantTimeLabel}`);
  if (contextPercentage) {
    parts.push(`${t('assistantTimer.contextLabel')}${contextPercentage}`);
  }

  return `[${parts.join(', ')}]`;
}

function useFooterPrimaryLabel({
  chatDraftEmpty,
  updateNoticeDisplay,
  isRemoteSession,
  draftNotice,
}: Pick<
  FooterStatusRowProps,
  'chatDraftEmpty' | 'updateNoticeDisplay' | 'draftNotice'
> & {
  isRemoteSession: boolean;
}): {
  text: string;
  color: string;
  bold?: boolean;
} {
  const { t } = useTranslation('common');
  const { hasIssues, results } = useDiagnosticsStatus();

  // Answers a key the user just pressed, and clears itself in seconds.
  if (draftNotice) {
    return { text: draftNotice, color: COLORS.text.secondary };
  }

  // The issues are this machine's and point at /diagnostics, which a remote
  // session turns off, so they would read as the remote machine's and dead-end.
  if (hasIssues && !isRemoteSession) {
    const issueCount = results.filter(isDiagnosticIssue).length;
    return {
      text: t('footer.configIssueCount', { count: issueCount }),
      color: COLORS.warning,
    };
  }

  const { notice, dismissed } = updateNoticeDisplay;
  if (!dismissed && !(notice.kind === 'progress' && !chatDraftEmpty)) {
    switch (notice.kind) {
      case 'progress':
        return {
          text: t(notice.key, { version: notice.version }),
          color: COLORS.text.muted,
        };
      case 'ready':
        return {
          text: t('update.ready', { version: notice.version }),
          color: COLORS.text.muted,
        };
      case 'error': {
        const isManagedEnv =
          detectManagedEnvironment().confidence ===
          ManagedEnvironmentConfidence.Likely;
        const category = classifyUpdateError(notice.error);
        const errorKey = selectUpdateErrorKey(notice.error, isManagedEnv);
        return {
          text: t(errorKey, { error: notice.error.message }),
          color:
            category === UpdateErrorCategory.Unknown
              ? COLORS.text.muted
              : COLORS.warning,
        };
      }
      case 'hidden':
        break;
      default:
        return assertNever(notice);
    }
  }

  return {
    text: t('footer.showHelp'),
    color: COLORS.text.muted,
  };
}

/**
 * A session on another machine shows the pull request it opened, else the
 * branch checked out there once known: the branch pull request comes from the
 * checkout where this process runs.
 */
export function getFooterPullRequest({
  isRemoteSession,
  prState,
  sessionPullRequest,
  remoteBranch,
}: {
  isRemoteSession: boolean;
  prState: PrState;
  sessionPullRequest: DroidPullRequest | null | undefined;
  /** `null` for a detached HEAD; undefined while unknown. */
  remoteBranch: string | null | undefined;
}): FooterPullRequest | null {
  if (!isRemoteSession) return { kind: 'branch', state: prState };
  if (sessionPullRequest) {
    return { kind: 'session', pullRequest: sessionPullRequest };
  }
  return remoteBranch === undefined
    ? null
    : { kind: 'remoteBranch', label: getRemoteDroidBranchLabel(remoteBranch) };
}

function withBranchIcon(label: TerminalSegment[]): TerminalSegment[] {
  return getSettingsService().getNerdFont()
    ? [
        textSegment(`${GIT_BRANCH_ICON} `, {
          color: COLORS.toolName,
          bold: true,
        }),
        ...label,
      ]
    : label;
}

function buildPrLinkSegments(
  url: string,
  label: TerminalSegment[]
): TerminalSegment[] {
  const segments = withBranchIcon(label);
  const link = linkSegment(url, segments);
  return link ? [link] : segments;
}

function buildPrSegments(
  pullRequest: FooterPullRequest | null
): TerminalSegment[] {
  if (!pullRequest) return [];
  if (pullRequest.kind === 'remoteBranch') {
    return withBranchIcon([
      textSegment(pullRequest.label, { color: COLORS.text.muted }),
    ]);
  }
  if (pullRequest.kind === 'session') {
    return buildPrLinkSegments(pullRequest.pullRequest.url, [
      textSegment(pullRequest.pullRequest.label, {
        color: COLORS.toolName,
        bold: true,
      }),
    ]);
  }

  const { state } = pullRequest;
  if (state.status !== PrStatus.Found || !state.prUrl || !state.prNumber) {
    return [];
  }
  return buildPrLinkSegments(state.prUrl, [
    textSegment(`+${state.additions ?? 0}`, {
      color: COLORS.gitAdditions,
      bold: true,
    }),
    textSegment(' '),
    textSegment(`-${state.deletions ?? 0}`, {
      color: COLORS.gitDeletions,
      bold: true,
    }),
    textSegment(' '),
    textSegment(`#${state.prNumber}`, { color: COLORS.toolName, bold: true }),
  ]);
}

function buildMcpSegments(
  status: McpStatus,
  summary: McpStatusChangedNotification['summary'] | null
): TerminalSegment[] {
  const t = getI18n().t.bind(getI18n());
  switch (status) {
    case McpStatus.Initializing:
      return [
        textSegment(t('common:mcpStatus.connecting'), {
          color: COLORS.warning,
          bold: true,
        }),
      ];
    case McpStatus.Ready:
      return [
        textSegment(t('common:mcpStatus.ready'), {
          color: COLORS.success,
          bold: true,
        }),
      ];
    case McpStatus.Failed:
      // Some servers connected: show how many work instead of a bare failure,
      // using the same enabled-server count the header shows.
      if (summary && !summary.configError && summary.connected > 0) {
        return [
          textSegment(
            t('common:mcpStatus.partial', {
              connected: summary.connected,
              total: summary.total - (summary.disabled ?? 0),
            }),
            { color: COLORS.warning, bold: true }
          ),
        ];
      }
      return [
        textSegment(t('common:mcpStatus.failed'), {
          color: COLORS.disconnected,
          bold: true,
        }),
      ];
    default:
      return [];
  }
}

function buildIdeSegments({
  ideState,
  getSelectedLineCount,
  hasSelection,
  isRemoteSession,
}: Pick<
  FooterStatusRowProps,
  'ideState' | 'getSelectedLineCount' | 'hasSelection'
> & {
  /** Hides the terminal badge, which names this terminal, not the remote machine. */
  isRemoteSession: boolean;
}): TerminalSegment[] {
  const t = getI18n().t.bind(getI18n());
  const { activeFile, connectionStatus } = ideState;
  const isConnected = connectionStatus === 'connected';
  const isConnecting = connectionStatus === 'connecting';
  const isInSupportedIde = ideDetector.isRunningInSupportedIde();
  const ideInfo = isInSupportedIde ? ideDetector.detectIde() : null;

  if (isConnecting && isInSupportedIde && ideInfo) {
    return [
      textSegment(`${ideInfo.displayName} ◌`, { color: COLORS.text.info }),
    ];
  }

  if (isConnected && hasSelection()) {
    const selectedLines = getSelectedLineCount();
    return [
      textSegment(
        `${selectedLines} line${selectedLines === 1 ? '' : 's'} selected`,
        { color: COLORS.text.info }
      ),
    ];
  }

  const fileName =
    activeFile?.fileName.split(/[\\/]/).pop() || activeFile?.fileName || '';
  if (isConnected && activeFile && fileName !== undefined) {
    return [textSegment(fileName, { color: COLORS.text.info })];
  }

  if (isConnected && isInSupportedIde && ideInfo) {
    return [textSegment(ideInfo.displayName, { color: COLORS.text.info })];
  }

  if (isRemoteSession || (isWindows && !(isInSupportedIde && ideInfo))) {
    return [];
  }

  if (!cachedTerminalInfo) cachedTerminalInfo = getTerminalInfo();
  const terminalInfo = cachedTerminalInfo;
  const isGhostty = ghosttyProgressIsSupported();
  const isTmux = Boolean(process.env.TMUX) || terminalInfo.name === 'tmux';
  let terminalIndicator = 'IDE ◌';
  let isKnownTerminal = false;

  if (isInSupportedIde && ideInfo) {
    terminalIndicator = t('common:footer.ideHint', {
      name: ideInfo.displayName,
    });
  } else if (isTmux) {
    terminalIndicator = 'TMUX ⧉';
    isKnownTerminal = true;
  } else if (isGhostty) {
    terminalIndicator = 'GHOSTTY ᗣ';
    isKnownTerminal = true;
  } else if (terminalInfo.name === 'iTerm.app') {
    terminalIndicator = 'iTERM2 ▲';
    isKnownTerminal = true;
  } else if (terminalInfo.name === 'WarpTerminal') {
    terminalIndicator = 'WARP ⚡';
    isKnownTerminal = true;
  } else if (terminalInfo.name === 'Apple_Terminal') {
    terminalIndicator = 'TERMINAL ■';
    isKnownTerminal = true;
  } else if (terminalInfo.name === 'powershell') {
    terminalIndicator = 'POWERSHELL ▶';
    isKnownTerminal = true;
  }

  return [
    textSegment(terminalIndicator, {
      color: isKnownTerminal
        ? COLORS.success
        : isConnected
          ? COLORS.text.info
          : COLORS.disconnected,
    }),
  ];
}

export function FooterStatusRow({
  width,
  chatDraftEmpty,
  timerState,
  statusState,
  sessionId,
  lastTokenUsage,
  contextUsageRatio,
  scheduledTasks,
  pendingSetCount,
  pullRequest,
  sandboxEnabled,
  mcpVisible,
  mcpStatus,
  mcpSummary = null,
  ideState,
  getSelectedLineCount,
  hasSelection,
  isSessionArchived,
  updateNoticeDisplay,
  droidsHint,
  remoteDroidLocation,
  btwTag,
  draftNotice,
  notice,
}: FooterStatusRowProps) {
  const isRemoteSession = remoteDroidLocation !== undefined;
  const timerLabel = useAssistantTimerLabel({
    statusState,
    sessionId,
    lastTokenUsage,
    contextUsageRatio,
    timerState,
  });
  const primary = useFooterPrimaryLabel({
    chatDraftEmpty,
    updateNoticeDisplay,
    isRemoteSession,
    draftNotice,
  });
  const scheduledTaskSegmentText = formatNextLoopSummary(scheduledTasks);
  // Each hint lists its forms, longest first.
  const hintForms: TerminalSegment[][][] = [
    [[textSegment(primary.text, { color: primary.color, bold: primary.bold })]],
    btwTag ? buildBtwTagForms(btwTag) : [],
    droidsHint ? [buildDroidsHintSegments(droidsHint, chatDraftEmpty)] : [],
    scheduledTaskSegmentText
      ? [[textSegment(scheduledTaskSegmentText, { color: COLORS.primary })]]
      : [],
  ].filter((forms) => forms.length > 0 && forms[0].length > 0);
  // From fullest to leanest: the last hint gives up its longer forms, then
  // itself, before the one ahead of it shortens.
  const hintSteps: TerminalSegment[][][] = [hintForms.map((forms) => forms[0])];
  for (let index = hintForms.length - 1; index >= 0; index--) {
    const ahead = hintForms.slice(0, index).map((forms) => forms[0]);
    for (const shorter of hintForms[index].slice(1)) {
      hintSteps.push([...ahead, shorter]);
    }
    hintSteps.push(ahead);
  }
  const buildLeft = (hints: TerminalSegment[][]): TerminalSegment[] => {
    const left: TerminalSegment[] = timerLabel
      ? [textSegment(timerLabel, { color: COLORS.text.muted })]
      : [];
    if (pendingSetCount > 0) {
      appendWithSeparator(
        left,
        [
          textSegment(
            getI18n().t('common:footer.pendingQuestionSets', {
              count: pendingSetCount,
            }),
            { color: COLORS.primary }
          ),
        ],
        ' '
      );
    }
    hints.forEach((hint, index) => {
      appendWithSeparator(
        left,
        hint,
        index === 0 && pendingSetCount === 0 ? ' ' : STATUS_SEPARATOR
      );
    });
    return left;
  };

  const archived = isSessionArchived
    ? [
        textSegment(getI18n().t('common:sessions.archivedIndicator'), {
          color: COLORS.text.muted,
        }),
      ]
    : [];
  const sandbox =
    sandboxEnabled && getSandboxService().isEnabled()
      ? [
          textSegment(getI18n().t('common:sandbox.statusIndicator'), {
            color: COLORS.warning,
          }),
        ]
      : [];
  const mcp = mcpVisible ? buildMcpSegments(mcpStatus, mcpSummary) : [];
  const ide = buildIdeSegments({
    ideState,
    getSelectedLineCount,
    hasSelection,
    isRemoteSession,
  });
  const prSegments = buildPrSegments(pullRequest);
  const statusesWith = (location: string): TerminalSegment[] => {
    const statuses: TerminalSegment[] = [];
    if (isRemoteSession) {
      if (location) {
        statuses.push(textSegment(location, { color: COLORS.text.muted }));
      }
      // The same dot `droidsView.remoteLocation` puts between machine and folder.
      appendWithSeparator(statuses, prSegments, DROIDS_LIST_SUMMARY_SEPARATOR);
      appendWithSeparator(statuses, archived);
    } else {
      appendWithSeparator(statuses, archived);
      appendWithSeparator(statuses, prSegments, ' ');
    }
    appendWithSeparator(statuses, sandbox);
    appendWithSeparator(statuses, mcp);
    appendWithSeparator(statuses, ide);
    return statuses;
  };
  // Windows keeps the statuses on the left after a separator.
  const overflow = (left: TerminalSegment[], statuses: TerminalSegment[]) =>
    segmentsWidth(left) +
    (left.length === 0 ? 0 : isWindows ? STATUS_SEPARATOR.length : ROW_GAP) +
    segmentsWidth(statuses) -
    width;

  // Steps the hints down until the row fits beside `statuses`.
  const leftFitting = (statuses: TerminalSegment[]) => {
    let step = 0;
    let fitted = buildLeft(hintSteps[step]);
    while (step < hintSteps.length - 1 && overflow(fitted, statuses) > 0) {
      fitted = buildLeft(hintSteps[++step]);
    }
    return fitted;
  };

  let left = buildLeft(hintSteps[0]);
  let statuses: TerminalSegment[];
  if (remoteDroidLocation) {
    // The daemon version drops first, then the hints, then the location
    // gives up its folder and is cut. The timer and pending questions stay
    // on the left throughout.
    let location = fitRemoteDroidLocation(remoteDroidLocation, width);
    if (
      remoteDroidLocation.daemonVersion !== undefined &&
      overflow(left, statusesWith(location)) > 0
    ) {
      location = fitRemoteDroidLocation(
        { ...remoteDroidLocation, daemonVersion: undefined },
        width
      );
    }
    statuses = statusesWith(location);
    left = leftFitting(statuses);
    const excess = overflow(left, statuses);
    if (excess > 0) {
      statuses = statusesWith(
        fitRemoteDroidLocation(
          remoteDroidLocation,
          displayWidth(location) - excess
        )
      );
      // The timer and context % outrank a long branch too.
      const remaining = overflow(left, statuses);
      if (remaining > 0) {
        statuses = truncateSegments(
          statuses,
          segmentsWidth(statuses) - remaining
        );
      }
    }
  } else {
    statuses = statusesWith('');
    // A narrow row would otherwise cut the pending count and its command off
    // the end, so hints drop first here too while questions wait, then the
    // statuses give up room the way the remote location does.
    if (pendingSetCount > 0) {
      left = leftFitting(statuses);
      const excess = overflow(left, statuses);
      if (excess > 0) {
        statuses = truncateSegments(
          statuses,
          Math.max(0, segmentsWidth(statuses) - excess)
        );
      }
    } else if (btwTag) {
      // A cut side-chat hint would lose the key that opens it.
      left = leftFitting(statuses);
    }
  }

  const right: TerminalSegment[] = [];
  if (notice !== undefined) {
    // It answers what the user just did and goes in a few seconds, so it
    // takes the whole left side, the timer and context % too.
    left = [
      textSegment(notice.text, {
        color:
          notice.tone === FooterNoticeTone.Warning
            ? COLORS.warning
            : COLORS.text.muted,
      }),
    ];
  } else if (isWindows) {
    appendWithSeparator(left, statuses);
  }
  if (!isWindows) right.push(...statuses);

  return (
    <Text>
      {renderTwoSidedTerminalRow({
        left,
        right,
        width,
        gap: ROW_GAP,
      })}
    </Text>
  );
}
