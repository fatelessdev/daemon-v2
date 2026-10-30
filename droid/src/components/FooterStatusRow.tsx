import { Text } from 'ink';
import { useCallback, useEffect, useReducer, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { type CronRecord } from '@factory/droid-sdk-core/protocol/daemon';
import { McpStatus } from '@factory/droid-sdk-core/protocol/droid';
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
  getRemoteDroidBranchLabel,
} from '@/components/droids-view/utils';
import type {
  FooterPullRequest,
  TimerPersistentState,
  UpdateNotice,
  UpdateNoticeDisplay,
} from '@/components/types';
import { AgentStatusState } from '@/hooks/enums';
import type { IdeContextState } from '@/hooks/types';
import { useDiagnosticsStatus } from '@/hooks/useDiagnosticsStatus';
import { getI18n } from '@/i18n/index';
import {
  formatChordLabelForFooter,
  getKeyboardChords,
} from '@/keyboard/keyboardChords';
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
import { computeContextPercentage } from '@/utils/contextUsage';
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

/** ← opens the view only from an empty prompt; Alt/Option+S works with a draft. */
const DROIDS_VIEW_EMPTY_DRAFT_KEY = '←';

interface FooterStatusRowProps {
  width: number;
  chatDraftEmpty: boolean;
  timerState: MutableRefObject<TimerPersistentState>;
  statusState: AgentStatusState;
  sessionId: string | null;
  lastTokenUsage?: number | null;
  scheduledTasks: CronRecord[];
  /** Null shows no pull request. */
  pullRequest: FooterPullRequest | null;
  sandboxEnabled: boolean;
  mcpVisible: boolean;
  mcpStatus: McpStatus;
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
  const key = chatDraftEmpty
    ? DROIDS_VIEW_EMPTY_DRAFT_KEY
    : formatChordLabelForFooter(getKeyboardChords().droidsViewToggle.label);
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
    case UpdaterStateType.PendingInstall:
      return { kind: 'ready', version: state.version };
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

function formatContextPercentage(lastTokenUsage: number | null): string | null {
  if (lastTokenUsage === null || lastTokenUsage === 0) return null;

  const currentModel = getSessionService().getModel();
  const tokenLimit =
    getSettingsService().getCompactionTokenLimitForModel(currentModel);
  const { percentage } = computeContextPercentage({
    lastTokenUsage,
    tokenLimit,
    systemPromptTokens: SYSTEM_PROMPT_TOKENS,
  });

  if (percentage === 0) {
    return getI18n().t('common:assistantTimer.lessThanOnePercent');
  }

  return `${percentage}%`;
}

function useAssistantTimerLabel({
  statusState,
  sessionId,
  lastTokenUsage,
  timerState,
}: Pick<
  FooterStatusRowProps,
  'statusState' | 'sessionId' | 'lastTokenUsage' | 'timerState'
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
  const showTokenUsage =
    getSettingsService().getShowTokenUsageIndicator() &&
    lastTokenUsage !== null &&
    lastTokenUsage !== undefined &&
    lastTokenUsage > 0;
  const contextPercentage = showTokenUsage
    ? formatContextPercentage(lastTokenUsage ?? null)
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
}: Pick<FooterStatusRowProps, 'chatDraftEmpty' | 'updateNoticeDisplay'>): {
  text: string;
  color: string;
  bold?: boolean;
} {
  const { t } = useTranslation('common');
  const { hasIssues, results } = useDiagnosticsStatus();

  if (hasIssues) {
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

function buildMcpSegments(status: McpStatus): TerminalSegment[] {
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
  scheduledTasks,
  pullRequest,
  sandboxEnabled,
  mcpVisible,
  mcpStatus,
  ideState,
  getSelectedLineCount,
  hasSelection,
  isSessionArchived,
  updateNoticeDisplay,
  droidsHint,
  remoteDroidLocation,
}: FooterStatusRowProps) {
  const timerLabel = useAssistantTimerLabel({
    statusState,
    sessionId,
    lastTokenUsage,
    timerState,
  });
  const primary = useFooterPrimaryLabel({
    chatDraftEmpty,
    updateNoticeDisplay,
  });
  const scheduledTaskSegmentText = formatNextLoopSummary(scheduledTasks);
  const hints = [
    [textSegment(primary.text, { color: primary.color, bold: primary.bold })],
    droidsHint ? buildDroidsHintSegments(droidsHint, chatDraftEmpty) : [],
    scheduledTaskSegmentText
      ? [textSegment(scheduledTaskSegmentText, { color: COLORS.primary })]
      : [],
  ].filter((hint) => hint.length > 0);
  const buildLeft = (hintCount: number): TerminalSegment[] => {
    const left: TerminalSegment[] = timerLabel
      ? [textSegment(timerLabel, { color: COLORS.text.muted })]
      : [];
    hints.slice(0, hintCount).forEach((hint, index) => {
      appendWithSeparator(left, hint, index === 0 ? ' ' : STATUS_SEPARATOR);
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
  const mcp = mcpVisible ? buildMcpSegments(mcpStatus) : [];
  const isRemoteSession = remoteDroidLocation !== undefined;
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

  let left = buildLeft(hints.length);
  let statuses: TerminalSegment[];
  if (remoteDroidLocation) {
    // A remote session's location and pull request outrank the hints: whole
    // hints drop first, then the location gives up its folder and is cut.
    const location = fitRemoteDroidLocation(remoteDroidLocation, width);
    statuses = statusesWith(location);
    let hintCount = hints.length;
    while (hintCount > 0 && overflow(left, statuses) > 0) {
      left = buildLeft(--hintCount);
    }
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
  }

  const right: TerminalSegment[] = [];
  if (isWindows) {
    appendWithSeparator(left, statuses);
  } else {
    right.push(...statuses);
  }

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
