import { HOOK_DEFAULT_TIMEOUT_SECONDS } from '@factory/common/settings';
import { settleToolExecutionLifecyclePhase } from '@factory/droid-sdk-core/protocol/droid';
import { MessageVisibility } from '@factory/droid-sdk-core/protocol/sessionV2';
import { TOOL_LLM_ID_TASK } from '@factory/droid-sdk-core/protocol/tools';

import { UNANSWERED_TOOL_RESULT } from '@/constants/constants';
import {
  AgentStatusState,
  HookExecutionStatus,
  MessageRole,
  MessageType,
  ToolCallStatus,
} from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import type { ToolExecution } from '@/types/types';
import {
  isHiddenScriptLifecycleWrapperItem,
  isLiveHistoryMessageForTranscript,
  isLiveToolExecutionForTranscript,
  isToolExecution,
} from '@/utils/transcriptLiveness';
import type {
  HealedLiveItem,
  ReconciledTranscriptLiveness,
  TranscriptLivenessContext,
} from '@/utils/types';

type ConversationUiItem = HistoryMessage | ToolExecution;

const HOOK_LEASE_GRACE_MS = 30_000;

interface LogicalBoundaryOptions {
  staticToolIds?: ReadonlySet<string>;
  /**
   * Script Tasks sealed at their calls: those the conversation has passed
   * (see {@link findPassedScriptTaskIds}) and those whose launch row has
   * printed. The boundary never opens at one; a running one still marks
   * where the scan starts, so a hook executing behind the newest prompt is
   * held.
   */
  sealedToolIds?: ReadonlySet<string>;
}

interface BoundaryEntry {
  turnId: string;
  anchorId: string;
  isLive: boolean;
}

function itemHasLiveState(
  item: ConversationUiItem,
  options?: LogicalBoundaryOptions
): boolean {
  // A hidden Script wrapper never renders; holding the boundary here would
  // keep every Script-owned row after it out of Static until it settles.
  if (isHiddenScriptLifecycleWrapperItem(item)) {
    return false;
  }
  if (isToolExecution(item)) {
    return isLiveToolExecutionForTranscript(item, options);
  }

  return (
    isLiveHistoryMessageForTranscript(item) ||
    item.hookStatus === HookExecutionStatus.Executing
  );
}

function getItemTurnId(item: ConversationUiItem): string {
  if (isToolExecution(item)) {
    return item.turnId || item.batchId || item.id;
  }

  if (item.turnId) {
    return item.turnId;
  }

  if (item.role === MessageRole.User) {
    return item.id;
  }

  return item.sourceMessageId || item.id;
}

function getItemAnchorId(item: ConversationUiItem): string {
  if (isToolExecution(item)) {
    return item.id;
  }

  // Hook messages share their tool's anchor so Dynamic includes the hook row
  // when the associated tool is live.
  if (item.hookToolCallId) {
    return item.hookToolCallId;
  }

  return item.id;
}

function itemMatchesSourceMessageId(
  item: ConversationUiItem,
  sourceMessageId: string
): boolean {
  return (
    item.id === sourceMessageId ||
    item.id.startsWith(`${sourceMessageId}-`) ||
    item.sourceMessageId === sourceMessageId
  );
}

function findSourceMessageIndex(
  items: ConversationUiItem[],
  sourceMessageId: string | undefined
): number {
  if (!sourceMessageId) {
    return -1;
  }

  for (let index = items.length - 1; index >= 0; index--) {
    if (itemMatchesSourceMessageId(items[index]!, sourceMessageId)) {
      return index;
    }
  }
  return -1;
}

function toBoundaryEntry(
  item: ConversationUiItem,
  options?: LogicalBoundaryOptions
): BoundaryEntry {
  return {
    turnId: getItemTurnId(item),
    anchorId: getItemAnchorId(item),
    isLive: itemHasLiveState(item, options),
  };
}

function expandBoundaryToAnchorStart(
  entries: BoundaryEntry[],
  boundaryIndex: number
): number {
  if (boundaryIndex <= 0 || boundaryIndex >= entries.length) {
    return boundaryIndex;
  }

  let anchorBoundaryIndex = boundaryIndex;
  const { anchorId, turnId } = entries[boundaryIndex]!;

  for (let index = boundaryIndex - 1; index >= 0; index--) {
    const entry = entries[index]!;
    if (entry.turnId !== turnId) {
      break;
    }

    if (entry.anchorId === anchorId) {
      anchorBoundaryIndex = index;
    }
  }

  return anchorBoundaryIndex;
}

/**
 * A message the user sent, which opens a turn: not a tool, an LLM-only notice
 * or a hook row.
 */
export function isUserTurnStart(item: ConversationUiItem): boolean {
  return (
    !isToolExecution(item) &&
    item.role === MessageRole.User &&
    item.visibility !== MessageVisibility.LLMOnly &&
    item.messageType !== MessageType.HookExecution
  );
}

/**
 * Returns the index of the last committed real user message, or -1 if none.
 * Excludes tool executions, non-user roles, LLM-only notices, hook rows, and
 * user rows still linked to a live tool or executing hook. Anything at or
 * before this index is safe to render into Static on resume.
 */
export function findLastUserMessageWatermark(
  items: ConversationUiItem[]
): number {
  for (let index = items.length - 1; index >= 0; index--) {
    const item = items[index]!;
    if (isToolExecution(item) || !isUserTurnStart(item)) {
      continue;
    }
    if (
      item.toolCallStatus === ToolCallStatus.Pending ||
      item.toolCallStatus === ToolCallStatus.Executing ||
      item.hookStatus === HookExecutionStatus.Executing
    ) {
      continue;
    }
    return index;
  }
  return -1;
}

/**
 * Script-owned tools run detached from the turn that started them, so one can
 * still be executing after a later user message; the watermark trust model
 * (see {@link reconcileTranscriptLiveness}) does not apply to them and Dynamic
 * must reach back to the earliest such row.
 */
function findEarliestLiveScriptOwnedIndex(
  items: ConversationUiItem[],
  entries: BoundaryEntry[],
  end: number
): number {
  for (let index = 0; index < end; index++) {
    const item = items[index]!;
    if (
      isToolExecution(item) &&
      item.scriptExecution !== undefined &&
      entries[index]!.isLive
    ) {
      return index;
    }
  }
  return -1;
}

/**
 * Returns the first transcript item that belongs in Dynamic rendering.
 * The last real user message acts as a watermark: everything at or before it
 * always stays in Static so resumed sessions do not re-flow the whole scrollback.
 * The liveness scan (and its anchor-back expansion) is then re-run against the
 * post-watermark slice, so completed tools that happen to sit between the
 * watermark and the actual live item stay committed to Static.
 */
export function findLogicalBoundaryIndex(
  items: ConversationUiItem[],
  options?: LogicalBoundaryOptions
): number {
  const watermark = findLastUserMessageWatermark(items);
  const entries = items.map((item) => toBoundaryEntry(item, options));
  const liveScriptOwnedIndex = findEarliestLiveScriptOwnedIndex(
    items,
    entries,
    watermark + 1
  );
  const searchStart =
    liveScriptOwnedIndex >= 0 ? liveScriptOwnedIndex : watermark + 1;

  let boundaryIndex = -1;
  for (let index = searchStart; index < entries.length; index++) {
    if (
      entries[index]!.isLive &&
      !options?.sealedToolIds?.has(items[index]!.id)
    ) {
      boundaryIndex = index;
      break;
    }
  }

  if (boundaryIndex < 0) {
    return items.length;
  }

  const expanded = expandBoundaryToAnchorStart(entries, boundaryIndex);
  return Math.max(expanded, searchStart);
}

/**
 * The Script-owned Tasks the conversation has passed: a row of the user's
 * or of the model's own follows the Task. That row is a prompt or a Bash
 * command, once the daemon echoes it, a reply, thinking, or a call that no
 * Script owns. The model gets the turn back only when every call of its
 * message has returned, so a row of its own after a Task means the Task's
 * Script has returned. A Task that still runs then runs in the background:
 * held live at its call, it would hold every row after it. Hook rows,
 * notices and the calls a Script owns pass nothing, and neither does a
 * prompt the daemon has not echoed. The list can drop the row that passed
 * a Task, as it drops a withdrawn reply or an unfinished call, so this
 * says which Tasks may be sealed: the launch row scrollback holds keeps
 * the seal (see `findSealedScriptTaskIds`).
 */
export function findPassedScriptTaskIds(
  items: readonly ConversationUiItem[]
): ReadonlySet<string> {
  const passed = new Set<string>();
  let launched: string[] = [];
  for (const item of items) {
    if (isToolExecution(item) && item.scriptExecution !== undefined) {
      if (item.toolName === TOOL_LLM_ID_TASK) {
        launched.push(item.id);
      }
    } else if (
      isToolExecution(item) ||
      (isUserTurnStart(item)
        ? !item.awaitsEarlierRows
        : item.role === MessageRole.Assistant)
    ) {
      for (const id of launched) passed.add(id);
      launched = [];
    }
  }
  return passed;
}

function getHookLeaseMs(item: HistoryMessage): number {
  const timeoutSeconds = Math.max(
    HOOK_DEFAULT_TIMEOUT_SECONDS,
    ...(item.hookCommands ?? []).map(
      (command) => command.timeout ?? HOOK_DEFAULT_TIMEOUT_SECONDS
    )
  );
  return timeoutSeconds * 1000 + HOOK_LEASE_GRACE_MS;
}

function isCorroboratedHookRow(
  item: HistoryMessage,
  turnCorroborated: boolean,
  now: number
): boolean {
  // Hooks bound themselves: HookService enforces a per-command timeout, so a
  // row older than timeout+grace cannot still be executing regardless of turn
  // state. Rows without a start time fall back to turn-state corroboration
  // (bounded by the user-message watermark, like tools).
  if (typeof item.startTime !== 'number') {
    return turnCorroborated;
  }
  return now - item.startTime < getHookLeaseMs(item);
}

function healToolExecution(tool: ToolExecution): ToolExecution {
  return {
    ...tool,
    status: ToolCallStatus.Error,
    isError: true,
    executionPhase: settleToolExecutionLifecyclePhase(tool.executionPhase),
    result: UNANSWERED_TOOL_RESULT,
  };
}

/**
 * Heals live-claims that can no longer be true. Tools and pending tool-call
 * rows only execute inside a turn, so an idle session corroborates none of
 * them; hook rows are corroborated by their own timeout lease. While a turn
 * is active, the last real user message bounds the current turn's work:
 * queued/steered user messages only join the transcript between turns, so a
 * live claim at or before that watermark belongs to a completed turn and is
 * healed even mid-turn (the same trust model
 * {@link findLogicalBoundaryIndex} already applies when clamping the
 * boundary). Healing runs before {@link findLogicalBoundaryIndex} so a stale
 * claim cannot pin the static/dynamic boundary, and rewrites the item so
 * every transcript surface renders the same terminal state.
 */
export function reconcileTranscriptLiveness(
  items: ConversationUiItem[],
  context: TranscriptLivenessContext
): ReconciledTranscriptLiveness {
  const now = context.now ?? Date.now();
  const turnActive = context.sessionStatus !== AgentStatusState.Idle;
  const watermark = turnActive ? findLastUserMessageWatermark(items) : -1;
  const settledHydrationFloor = turnActive
    ? findSourceMessageIndex(items, context.settledHydrationFloorMessageId)
    : -1;
  const settledBoundary = Math.max(watermark, settledHydrationFloor);
  const healed: HealedLiveItem[] = [];
  let changed = false;

  const nextItems = items.map((item, index): ConversationUiItem => {
    const isSettledHydratedItem = index <= settledHydrationFloor;
    const turnCorroborated = turnActive && index > settledBoundary;
    if (isToolExecution(item)) {
      if (
        item.scriptExecution !== undefined ||
        turnCorroborated ||
        !isLiveToolExecutionForTranscript(item)
      ) {
        return item;
      }
      healed.push({
        itemId: item.id,
        kind: `tool:${item.toolName}`,
        claimedStatus: item.status,
      });
      changed = true;
      return healToolExecution(item);
    }

    if (item.hookStatus === HookExecutionStatus.Executing) {
      if (
        !isSettledHydratedItem &&
        isCorroboratedHookRow(item, turnCorroborated, now)
      ) {
        return item;
      }
      healed.push({
        itemId: item.id,
        kind: `hook:${item.hookEventName ?? 'unknown'}`,
        claimedStatus: item.hookStatus,
        ageMs:
          typeof item.startTime === 'number' ? now - item.startTime : undefined,
      });
      changed = true;
      return { ...item, hookStatus: HookExecutionStatus.Completed };
    }

    if (
      !turnCorroborated &&
      (item.toolCallStatus === ToolCallStatus.Pending ||
        item.toolCallStatus === ToolCallStatus.Executing)
    ) {
      healed.push({
        itemId: item.id,
        kind: `message:${item.role}`,
        claimedStatus: item.toolCallStatus,
      });
      changed = true;
      return { ...item, toolCallStatus: ToolCallStatus.Error };
    }

    // A streaming row that is no longer inside the active turn cannot still be
    // receiving deltas; clear the claim so the row can commit instead of
    // holding the Static boundary open forever.
    if (!turnCorroborated && item.isStreaming === true) {
      healed.push({
        itemId: item.id,
        kind: `streaming:${item.role}`,
        claimedStatus: 'streaming',
      });
      changed = true;
      return { ...item, isStreaming: false };
    }

    return item;
  });

  return changed ? { items: nextItems, healed } : { items, healed };
}

/**
 * Healed claims not in `previousHealedIds`, with the ids to remember for the
 * next reconciliation. Remembering only the ids healed right now bounds the
 * set by the live transcript: a row that settles, scrolls out, or belongs to
 * a session no longer shown is forgotten, and is reported again if it heals
 * again.
 */
export function selectNewlyHealedLiveItems(
  healed: readonly HealedLiveItem[],
  previousHealedIds: ReadonlySet<string>
): { newlyHealed: HealedLiveItem[]; healedIds: ReadonlySet<string> } {
  return {
    newlyHealed: healed.filter((item) => !previousHealedIds.has(item.itemId)),
    healedIds: new Set(healed.map((item) => item.itemId)),
  };
}
