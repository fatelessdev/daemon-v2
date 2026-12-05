import { Box, Text, useIsScreenReaderEnabled } from 'ink';
import React from 'react';

import { ToolOutputDisplay } from '@factory/common/cli';
import { RelayCloseCode, WebSocketCloseCode } from '@factory/common/shared';
import { ConnectionFailureError } from '@factory/daemon-sdk/session';
import { logWarn } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import { getMachineDaemonVersionLabel } from '@/components/droids-view/utils';
import { DynamicMessageList } from '@/components/DynamicMessageList';
import {
  ImageCellsProvider,
  mentionedImageScope,
  useImageScopeVersion,
} from '@/components/InlineImages';
import { StaticMessageList } from '@/components/StaticMessageList';
import { getEnv } from '@/environment';
import type { HistoryMessage } from '@/hooks/types';
import { useCountdownTick } from '@/hooks/useCountdownTick';
import { ProfiledRegion } from '@/profiling/ProfiledRegion';
import { ComputerConnectionPhase } from '@/services/daemon/enums';
import { getRemoteComputerDaemonService } from '@/services/daemon/RemoteComputerDaemonService';
import type {
  ComputerConnectionStatus,
  RemoteLinkHealth,
} from '@/services/daemon/types';
import { getMachineInventory } from '@/services/machines/MachineInventory';
import {
  getSettingsService,
  subscribeToSettingsAndFlags,
} from '@/services/SettingsService';
import type { ToolExecution } from '@/types/types';
import { displayWidth, truncateEndByDisplayWidth } from '@/utils/displayWidth';
import {
  assignScriptLanes,
  findSealedScriptTaskIds,
} from '@/utils/scriptLanes';
import { advanceStreamingCutMap } from '@/utils/streamingSegments';
import {
  isExitSpecModeProposalTool,
  isStaticApprovalProposalTool,
} from '@/utils/transcriptLiveness';
import {
  buildTranscriptRenderUnits,
  deriveTranscriptCommitState,
  getGrowingUnitId,
  getLiveHintUnitId,
  getUnitMentionClaims,
  isGrowingGroupUnit,
  isLiveHintHeld,
  requestMentionedImages,
} from '@/utils/transcriptRenderPlan';
import { useTranscriptShellSearchDialect } from '@/utils/transcriptView';
import type {
  RemoteImageScope,
  TranscriptCommitState,
  TranscriptRenderUnit,
  TranscriptReplayReason,
} from '@/utils/types';
import { findLogicalBoundaryIndex } from '@/utils/uiProjection';

const TUI_DEBUG_RENDER_WINDOW_MS = 1_000;

function getDebugLineText({
  candidates,
  width,
}: {
  candidates: string[];
  width: number;
}): string {
  if (width <= 0) {
    return '';
  }

  const contentWidth = Math.max(0, width - 4);
  const text =
    candidates.find((candidate) => displayWidth(candidate) <= contentWidth) ??
    truncateEndByDisplayWidth(candidates.at(-1) ?? '', contentWidth);
  const paddedText = width >= 2 ? ` ${text} ` : text;
  const paddingWidth = Math.max(0, width - displayWidth(paddedText));
  const leftPaddingWidth = Math.floor(paddingWidth / 2);
  return `${'─'.repeat(leftPaddingWidth)}${paddedText}${'─'.repeat(
    paddingWidth - leftPaddingWidth
  )}`;
}

function compactDebugId(id: string | undefined): string {
  return id ? id.slice(-6) : '<none>';
}

function MessageListDebugLine({
  candidates,
  width,
  backgroundColor = COLORS.toolBadgeBg,
}: {
  candidates: string[];
  width: number;
  backgroundColor?: string;
}) {
  return (
    <Box width={width}>
      <Text
        backgroundColor={backgroundColor}
        color={COLORS.toolBadgeFg}
        bold
        wrap="truncate-end"
      >
        {getDebugLineText({ candidates, width })}
      </Text>
    </Box>
  );
}

const REMOTE_PHASE_GLYPH: Record<ComputerConnectionPhase, string> = {
  [ComputerConnectionPhase.Connected]: '●',
  [ComputerConnectionPhase.Connecting]: '◌',
  [ComputerConnectionPhase.Waking]: '◌',
  [ComputerConnectionPhase.Reconnecting]: '◍',
  [ComputerConnectionPhase.Failed]: '✕',
  [ComputerConnectionPhase.None]: '○',
};

/**
 * Requests waiting this long with nothing received show as `no reply`.
 * Without a heartbeat it is the only sign of a half-open socket.
 */
const REMOTE_NO_REPLY_MS = 2_000;

function formatDebugAge(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m${seconds % 60}s`;
  return `${Math.floor(minutes / 60)}h${minutes % 60}m`;
}

/** `computer pong timeout (4007)`, or the bare code when it has no name. */
function describeCloseCode(code: number): string {
  const name: string | undefined =
    RelayCloseCode[code] ?? WebSocketCloseCode[code];
  if (!name) return String(code);
  const words = name
    .replace(/_/g, ' ')
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .toLowerCase();
  return `${words} (${code})`;
}

function describeRemotePhase(status: ComputerConnectionStatus): string {
  if (status.phase === ComputerConnectionPhase.None) return 'not connected';
  if (status.phase !== ComputerConnectionPhase.Failed) return status.phase;
  return status.error instanceof ConnectionFailureError
    ? `failed ${status.error.reason}`
    : 'failed';
}

/**
 * The remote debug line, longest first: the machine, its daemon version, its
 * phase, and what the link shows. Narrower candidates drop the version, then
 * the machine, so the phase stays visible on any width.
 */
export function getRemoteDebugCandidates({
  machineId,
  machineName,
  status,
  health,
  now,
}: {
  machineId: string;
  machineName: string | undefined;
  status: ComputerConnectionStatus;
  health: RemoteLinkHealth | undefined;
  now: number;
}): string[] {
  const glyph = REMOTE_PHASE_GLYPH[status.phase];
  const phase = `${glyph} ${describeRemotePhase(status)}`;
  const connected = status.phase === ComputerConnectionPhase.Connected;
  const rtt =
    connected && health?.lastRttMs !== undefined
      ? ` ${health.lastRttMs}ms`
      : '';
  const parts = [`${phase}${rtt}`];
  if (connected) {
    if (
      health?.silentSince !== undefined &&
      now - health.silentSince >= REMOTE_NO_REPLY_MS
    ) {
      parts.push(`no reply ${formatDebugAge(now - health.silentSince)}`);
    }
  } else if (health?.lastClose) {
    // A close from before the current connection is history; show it only
    // while the link is down.
    const { code, at } = health.lastClose;
    parts.push(
      `closed ${describeCloseCode(code)} ${formatDebugAge(now - at)} ago`
    );
  }
  const state = parts.join(' · ');
  const machine = machineName ?? compactDebugId(machineId);
  const version = getMachineDaemonVersionLabel(health?.version);
  return [
    ...(version ? [`REMOTE ${machine} ${version} ${state}`] : []),
    `REMOTE ${machine} ${state}`,
    `REMOTE ${state}`,
    `REMOTE ${phase}`,
    `REMOTE ${glyph}`,
  ];
}

/**
 * The connection of the remote machine this session runs on, under the
 * render debug line. It ticks on its own, so its refreshes never re-render
 * the transcript or count toward the render line's hz.
 */
function RemoteDebugLine({
  machineId,
  machineName,
  width,
}: {
  machineId: string;
  machineName: string | undefined;
  width: number;
}) {
  const now = useCountdownTick();
  const candidates = getRemoteDebugCandidates({
    machineId,
    machineName,
    status: getMachineInventory().connectionStatus(machineId),
    health: getRemoteComputerDaemonService().getLinkHealth(machineId),
    now,
  });
  return (
    <MessageListDebugLine
      candidates={candidates}
      width={width}
      backgroundColor={COLORS.btw}
    />
  );
}

interface MessageListProps {
  groupedMessages: Array<HistoryMessage | ToolExecution>;
  contentWidth: number;
  headerWidth?: number;
  staticKey: number | string;
  /**
   * The session the messages belong to; none for a list outside a session.
   * A host that changes it from one session to another under one `staticKey`
   * must clear and replay: the list remounts Static with the new session's
   * rows and does not call `onStaticEpochReset`.
   */
  sessionId?: string;
  isConversationEmpty: boolean;
  incrementalRenderingEnabled?: boolean;
  showThinking?: boolean;
  permissionToolIds?: ReadonlySet<string>;
  staticToolIds?: ReadonlySet<string>;
  pendingPermissionToolIds?: ReadonlySet<string>;
  toolInputOverridesById?: ReadonlyMap<string, Record<string, unknown>>;
  /**
   * When set, caps the live (dynamic) transcript tail to this many rows. Passed
   * while a pane is open so the tail can never exceed its height-budget reserve
   * ({@link STREAMING_TAIL_RESERVE_ROWS}), and while assistant text or thinking
   * streams progressively in the normal chat view (viewport-derived), so the
   * tail + frame chrome never reaches the terminal height, which would trip
   * Ink's scrollback-erasing clearTerminal path.
   */
  liveTailMaxRows?: number;
  /**
   * Called when the commit ledger epoch-resets under an unchanged base
   * static key (a retracted streaming segment). The `<Static>` remount
   * reprints the full committed ledger below whatever is already on screen,
   * so the owner must clear the previous transcript and replay (CLI-1457).
   * A base-key change does not call it: the owner redraws when it changes
   * `staticKey`, and must when it changes `sessionId` under one.
   */
  onStaticEpochReset?: (reason: TranscriptReplayReason) => void;
  /** Called after each commit with the units printed to the terminal so far, and where the streaming rows among them were cut. */
  onCommit?: (
    committedUnits: readonly TranscriptRenderUnit[],
    streamingCuts: ReadonlyMap<string, readonly number[]>
  ) => void;
  /** The remote machine running the droid shown, which the remote debug line describes. */
  activeMachineId?: string;
  /** Its display name, already sanitized for the terminal. */
  activeMachineName?: string;
  /** Where the images replies name are read, for a remote transcript. */
  remoteImageScope?: RemoteImageScope;
  /**
   * The agent's turn is running, so the last tool group may still grow and
   * stays in the live tail, also while the turn compacts.
   */
  isAgentActive?: boolean;
  /** The turn is adding calls to its last tool group; see getGrowingUnitId. */
  addingCalls?: boolean;
  /** An approval or AskUser prompt holds the input area; the Ctrl+O hint yields to it. */
  isSessionPromptActive?: boolean;
}

export function applyPendingPermissionToolInputs(
  messages: Array<HistoryMessage | ToolExecution>,
  pendingPermissionToolInputsById?: ReadonlyMap<string, Record<string, unknown>>
): Array<HistoryMessage | ToolExecution> {
  if (!pendingPermissionToolInputsById?.size) {
    return messages;
  }

  let changed = false;
  const nextMessages = messages.map((item) => {
    if (!('toolName' in item && 'status' in item)) {
      return item;
    }

    const pendingInput = pendingPermissionToolInputsById.get(item.id);
    if (!pendingInput || item.toolInput === pendingInput) {
      return item;
    }

    changed = true;
    return {
      ...item,
      toolInput: pendingInput,
    };
  });

  return changed ? nextMessages : messages;
}

export const MessageList = React.memo(
  ({
    groupedMessages,
    contentWidth,
    headerWidth,
    staticKey,
    sessionId,
    isConversationEmpty: _isConversationEmpty,
    incrementalRenderingEnabled = false,
    showThinking = false,
    permissionToolIds,
    staticToolIds,
    pendingPermissionToolIds,
    toolInputOverridesById,
    liveTailMaxRows,
    onStaticEpochReset,
    onCommit,
    activeMachineId,
    activeMachineName,
    remoteImageScope,
    isAgentActive = false,
    addingCalls = false,
    isSessionPromptActive = false,
  }: MessageListProps) => {
    const renderedMessages = React.useMemo(
      () =>
        applyPendingPermissionToolInputs(
          groupedMessages,
          toolInputOverridesById
        ),
      [groupedMessages, toolInputOverridesById]
    );
    const effectiveStaticToolIds = React.useMemo(() => {
      const toolById = new Map(
        renderedMessages
          .filter(
            (message): message is ToolExecution =>
              'toolName' in message && 'status' in message
          )
          .map((tool) => [tool.id, tool])
      );
      const nextStaticToolIds = new Set<string>();
      const canCommitStaticTool = (
        toolId: string,
        source: 'explicit' | 'pending'
      ) => {
        const tool = toolById.get(toolId);
        if (!tool) {
          return true;
        }

        if (source === 'pending') {
          return isStaticApprovalProposalTool(tool);
        }

        return (
          tool.toolName !== 'ExitSpecMode' || isExitSpecModeProposalTool(tool)
        );
      };

      for (const toolId of staticToolIds ?? []) {
        if (canCommitStaticTool(toolId, 'explicit')) {
          nextStaticToolIds.add(toolId);
        }
      }

      for (const toolId of pendingPermissionToolIds ?? []) {
        if (canCommitStaticTool(toolId, 'pending')) {
          nextStaticToolIds.add(toolId);
        }
      }

      return nextStaticToolIds.size > 0 ? nextStaticToolIds : undefined;
    }, [pendingPermissionToolIds, renderedMessages, staticToolIds]);
    const toolOutputMode = React.useSyncExternalStore(
      subscribeToSettingsAndFlags,
      () => getSettingsService().getToolOutputDisplay()
    );
    const hookRowsShown = React.useSyncExternalStore(
      subscribeToSettingsAndFlags,
      () => getSettingsService().getShowHookOutput()
    );
    const compact = toolOutputMode !== ToolOutputDisplay.Expanded;
    // What the last commit drew: the ledger, the streaming cuts its rows were
    // planned with, and the session its `staticKey` was drawn for. Written
    // at commit only: a render React throws away prints nothing.
    const committedRef = React.useRef<
      | {
          state: TranscriptCommitState;
          cuts: ReadonlyMap<string, readonly number[]>;
          staticKey: number | string;
          drawnSessionId: string | undefined;
        }
      | undefined
    >(undefined);
    // The commit ledger holds one session's rows. The owner changes
    // `staticKey` when it replays for the session it shows; rows of another
    // session under an unchanged `staticKey` get a key of their own, which
    // replaces the ledger as a new `staticKey` does. A list drawn for no
    // session takes the first to bind, so a fresh TUI does not print its
    // header again.
    const drawnSessionId =
      committedRef.current?.staticKey === staticKey
        ? (committedRef.current.drawnSessionId ?? sessionId)
        : sessionId;
    const baseStaticKey =
      sessionId === undefined || sessionId === drawnSessionId
        ? staticKey
        : `${staticKey}@${sessionId}`;
    // This session's ledger as of the last commit says which Tasks are
    // sealed already.
    const sealedToolIds = React.useMemo(
      () =>
        findSealedScriptTaskIds(
          renderedMessages,
          { view: { kind: 'chat', showThinking }, toolOutputMode },
          committedRef.current?.state.baseStaticKey === baseStaticKey
            ? committedRef.current.state.committedUnits
            : undefined
        ),
      [baseStaticKey, renderedMessages, showThinking, toolOutputMode]
    );
    const logicalBoundaryIndex = React.useMemo(
      () =>
        findLogicalBoundaryIndex(renderedMessages, {
          staticToolIds: effectiveStaticToolIds,
          sealedToolIds,
        }),
      [effectiveStaticToolIds, renderedMessages, sealedToolIds]
    );
    const activeItems = React.useMemo(
      () => renderedMessages.slice(logicalBoundaryIndex),
      [renderedMessages, logicalBoundaryIndex]
    );
    const activeItemIds = React.useMemo(
      () => activeItems.map((item) => item.id),
      [activeItems]
    );
    // Cut offsets for streaming rows, advanced once per derivation and kept
    // for the life of the row so segments already printed to Static keep
    // their shape. They start over with the ledger, so a row is never cut
    // where a row of another ledger was.
    const streamingCuts = React.useMemo(
      () =>
        advanceStreamingCutMap(
          committedRef.current?.state.baseStaticKey === baseStaticKey
            ? committedRef.current.cuts
            : new Map(),
          renderedMessages.filter(
            (message): message is HistoryMessage =>
              !('toolName' in message && 'status' in message)
          )
        ),
      [renderedMessages, baseStaticKey]
    );
    const images = mentionedImageScope(
      useIsScreenReaderEnabled(),
      remoteImageScope
    );
    const imagesVersion = useImageScopeVersion(images);
    const shellSearchDialect = useTranscriptShellSearchDialect();
    const renderUnits = React.useMemo(
      () =>
        buildTranscriptRenderUnits(
          renderedMessages,
          {
            includeHeader: true,
            reskin: true,
            staticToolIds: effectiveStaticToolIds,
            view: { kind: 'chat', showThinking },
            images,
            streamingCuts,
            toolOutputMode,
            hookRowsShown,
            shellSearchDialect,
          },
          // A redraw under a new key prints every row again.
          committedRef.current?.state.baseStaticKey === baseStaticKey
            ? committedRef.current.state.committedUnits
            : undefined
        ),
      [
        baseStaticKey,
        effectiveStaticToolIds,
        hookRowsShown,
        images,
        imagesVersion,
        renderedMessages,
        shellSearchDialect,
        showThinking,
        streamingCuts,
        toolOutputMode,
      ]
    );
    // Reads start after commit so rendering stays pure; rows they hold
    // already wait in Dynamic from the derivation that named them.
    React.useEffect(() => {
      requestMentionedImages(renderUnits.map(getUnitMentionClaims));
    }, [renderUnits]);
    const warnedBoundaryItemIdRef = React.useRef<string | undefined>(undefined);
    const debugRenderTimestampsRef = React.useRef<number[]>([]);
    // Only a trailing growing row reads the turn state, so a turn starting or
    // ending without one does not re-run the derivation.
    const lastRenderUnit = renderUnits.at(-1);
    const holdsGrowingRow =
      isAgentActive &&
      lastRenderUnit !== undefined &&
      isGrowingGroupUnit(lastRenderUnit);
    const transcriptCommitState = React.useMemo(
      () =>
        deriveTranscriptCommitState({
          previousState: committedRef.current?.state,
          units: renderUnits,
          activeItemIds,
          baseStaticKey,
          turnActive: holdsGrowingRow,
          hookRowsShown,
          sealedToolIds,
        }),
      [
        activeItemIds,
        baseStaticKey,
        holdsGrowingRow,
        hookRowsShown,
        renderUnits,
        sealedToolIds,
      ]
    );
    React.useLayoutEffect(() => {
      const previous = committedRef.current?.state;
      committedRef.current = {
        state: transcriptCommitState,
        cuts: streamingCuts,
        staticKey,
        drawnSessionId,
      };
      // Ink has already re-emitted the committed ledger below the previous
      // paint by the time this effect runs (Static flushes in
      // resetAfterCommit). Notify the owner so it clears and replays; a
      // base-key change resets epoch to 0 and is excluded: the owner redrew
      // for a new `staticKey`, and redraws for a session changed under one.
      if (
        previous?.baseStaticKey === transcriptCommitState.baseStaticKey &&
        transcriptCommitState.epoch > previous.epoch
      ) {
        const { resetReason } = transcriptCommitState;
        // An epoch only advances with a reason of its own; base-key stands in
        // for one the ledger did not name.
        onStaticEpochReset?.(
          resetReason === undefined || resetReason === 'initial'
            ? 'base-key'
            : resetReason
        );
      }
      onCommit?.(transcriptCommitState.committedUnits, streamingCuts);
    }, [
      transcriptCommitState,
      streamingCuts,
      onStaticEpochReset,
      onCommit,
      staticKey,
      drawnSessionId,
    ]);
    const staticRenderKey = transcriptCommitState.staticRenderKey;
    // A Script step's title and its bar are drawn on printed rows. The
    // ledger only appends, so a printed unit's form is read from itself and
    // the printed unit above it, and a unit still live draws as it does in
    // no step.
    const { committedUnits } = transcriptCommitState;
    const printedUnits = React.useMemo(
      () =>
        assignScriptLanes(committedUnits, {
          view: { kind: 'chat', showThinking },
          toolOutputMode,
          hookRowsShown,
        }),
      [committedUnits, hookRowsShown, showThinking, toolOutputMode]
    );

    // Sized by the units Dynamic receives, not the logical range: the planner
    // absorbs hook rows into their tool, collapses groupable batches and drops
    // sources already committed to Static, so a pending first sibling or a
    // late hook can hold 60 source items live while Dynamic draws one unit.
    // One line per distinct boundary item (not per render) names the carrier
    // that pinned the boundary.
    const liveUnitCount = transcriptCommitState.liveUnits.length;
    const boundaryItem = liveUnitCount > 50 ? activeItems[0] : undefined;
    if (boundaryItem && warnedBoundaryItemIdRef.current !== boundaryItem.id) {
      warnedBoundaryItemIdRef.current = boundaryItem.id;
      const boundaryIdentity =
        'toolName' in boundaryItem && 'status' in boundaryItem
          ? {
              messageId: boundaryItem.id,
              value: `tool:${boundaryItem.toolName}`,
              state: boundaryItem.status,
            }
          : {
              messageId: boundaryItem.id,
              value:
                boundaryItem.hookEventName !== undefined
                  ? `hook:${boundaryItem.hookEventName}`
                  : `message:${boundaryItem.role}:${boundaryItem.messageType ?? 'text'}`,
              state:
                boundaryItem.hookStatus ??
                boundaryItem.toolCallStatus ??
                'none',
            };
      logWarn('High active message count - potential rendering degradation', {
        index: logicalBoundaryIndex,
        count: liveUnitCount,
        totalCount: activeItems.length,
        ...boundaryIdentity,
      });
    }

    const tuiDebug = getEnv().extras.tuiDebug;
    let tuiDebugMarkerCandidates: string[] | undefined;
    if (tuiDebug) {
      const now = Date.now();
      const timestamps = debugRenderTimestampsRef.current;
      timestamps.push(now);
      while (
        timestamps.length > 0 &&
        timestamps[0]! <= now - TUI_DEBUG_RENDER_WINDOW_MS
      ) {
        timestamps.shift();
      }

      const staticEndItem = transcriptCommitState.committedUnits
        .at(-1)
        ?.sourceIds.at(-1);
      const dynamicStartItem = transcriptCommitState.liveUnits
        .at(0)
        ?.sourceIds.at(0);
      const renderIdentity = `f=${transcriptCommitState.fullRerenderCount} sk=${transcriptCommitState.staticRenderKey} i=${incrementalRenderingEnabled ? 1 : 0}`;
      const metadata = `hz=${timestamps.length} ${renderIdentity}`;
      const counts = `S(${transcriptCommitState.committedUnits.length}) ↑/↓ D(${transcriptCommitState.liveUnits.length})`;
      const boundaries = `S(${transcriptCommitState.committedUnits.length})=${compactDebugId(staticEndItem)} ↑/↓ D(${transcriptCommitState.liveUnits.length})=${compactDebugId(dynamicStartItem)}`;
      tuiDebugMarkerCandidates = [`${boundaries} · ${metadata}`, counts];
    }

    return (
      <ImageCellsProvider scope={images}>
        <Box flexDirection="column" width="100%">
          <ProfiledRegion id="StaticMessageList">
            <StaticMessageList
              units={printedUnits}
              contentWidth={contentWidth}
              headerWidth={headerWidth}
              staticKey={staticRenderKey}
              compact={compact}
              showThinking={showThinking}
              permissionToolIds={permissionToolIds}
              pendingPermissionToolIds={pendingPermissionToolIds}
            />
          </ProfiledRegion>
          {tuiDebugMarkerCandidates ? (
            <>
              <MessageListDebugLine
                candidates={tuiDebugMarkerCandidates}
                width={Math.max(1, headerWidth ?? contentWidth + 6)}
              />
              {activeMachineId ? (
                <RemoteDebugLine
                  machineId={activeMachineId}
                  machineName={activeMachineName}
                  width={Math.max(1, headerWidth ?? contentWidth + 6)}
                />
              ) : null}
            </>
          ) : null}
          <ProfiledRegion id="DynamicMessageList">
            <DynamicMessageList
              units={transcriptCommitState.liveUnits}
              contentWidth={contentWidth}
              compact={compact}
              showThinking={showThinking}
              permissionToolIds={permissionToolIds}
              pendingPermissionToolIds={pendingPermissionToolIds}
              growingUnitId={getGrowingUnitId(
                transcriptCommitState.liveUnits,
                addingCalls
              )}
              liveHintUnitId={
                isLiveHintHeld(
                  isSessionPromptActive === true,
                  pendingPermissionToolIds
                )
                  ? undefined
                  : getLiveHintUnitId(transcriptCommitState.liveUnits)
              }
              maxRows={liveTailMaxRows}
            />
          </ProfiledRegion>
        </Box>
      </ImageCellsProvider>
    );
  }
);

MessageList.displayName = 'MessageList';
