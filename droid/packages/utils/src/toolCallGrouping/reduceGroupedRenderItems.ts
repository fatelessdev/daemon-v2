import { TOOL_RESULT_PENDING_MARKER } from '@factory/common/session';
import { ToolExecutionRenderStatus } from '@factory/droid-sdk-core/protocol/droid';
import { TOOL_LLM_ID_EXECUTE } from '@factory/droid-sdk-core/protocol/tools';

import { isToolExecutionInProgress } from '../session';
import { PLAN_TOOL_NAMES, TOOL_FAMILY_BY_NAME } from './constants';
import { isConnectorOrMcpToolName } from './parseMcpToolName';
import { isExplorationToolCall } from './reduceToolCallSummaryGroups';
import {
  isStreamingPossibleExecuteSearch,
  resolveExecuteSearchDisplay,
  resolveToolExecutionState,
} from './resolveToolExecutionState';

import type {
  ExplorationGroupingOptions,
  ExplorationThinkingGroup,
  GroupableThinkingBlock,
  GroupableToolCall,
  GroupableToolGroup,
} from './types';

const SKILL_TOOL_NAME = 'Skill';

type GroupingItem = { type: string };
type ToolGroupItem<TItem> = Extract<
  TItem,
  GroupableToolGroup<GroupableToolCall>
>;
type ThinkingItem<TItem> = Extract<TItem, GroupableThinkingBlock>;
type ExplorationThinkingMember<TItem> =
  | ToolGroupItem<TItem>
  | ThinkingItem<TItem>;

function isAnyToolGroup(
  item: GroupingItem
): item is GroupableToolGroup<GroupableToolCall> {
  return item.type === 'tool-group';
}

function isToolGroupItem<TItem extends GroupingItem>(
  item: TItem
): item is ToolGroupItem<TItem> {
  return item.type === 'tool-group';
}

function isThinkingItem<TItem extends GroupingItem>(
  item: TItem
): item is ThinkingItem<TItem> {
  return item.type === 'thinking-block';
}

/**
 * Exploration (including loaded skills) and connector calls collapse with the
 * thinking around them; any other tool ends the collapsed group.
 */
type ToolActivityKind = 'exploration' | 'connector' | 'other';

function hasPlanToolName(name: string): boolean {
  return PLAN_TOOL_NAMES.has(name);
}

function getToolActivityKind(
  toolCall: GroupableToolCall,
  options: ExplorationGroupingOptions = {}
): ToolActivityKind {
  if (
    isExplorationToolCall(toolCall, options) ||
    toolCall.name === SKILL_TOOL_NAME
  ) {
    return 'exploration';
  }
  return isConnectorOrMcpToolName(toolCall.name) ? 'connector' : 'other';
}

function isConnectorToolGroup(item: GroupingItem): boolean {
  return (
    isAnyToolGroup(item) &&
    item.toolCalls.every(
      (toolCall) => getToolActivityKind(toolCall) === 'connector'
    )
  );
}

function appendToolCalls<TGroup extends GroupableToolGroup<GroupableToolCall>>(
  group: TGroup,
  next: TGroup
): TGroup {
  return { ...group, toolCalls: [...group.toolCalls, ...next.toolCalls] };
}

/** Whether `next` starts with a call of the tool family `previous` ends in. */
function continuesToolFamilyRun(
  previous: GroupableToolGroup<GroupableToolCall>,
  next: GroupableToolGroup<GroupableToolCall>
): boolean {
  const lastName = previous.toolCalls.at(-1)?.name;
  const firstName = next.toolCalls[0]?.name;
  if (lastName === undefined || firstName === undefined) return false;
  const family = TOOL_FAMILY_BY_NAME.get(lastName);
  return family !== undefined && TOOL_FAMILY_BY_NAME.get(firstName) === family;
}

function canMergeThinkingBlocks(
  current: GroupableThinkingBlock,
  next: GroupableThinkingBlock
): boolean {
  return !current.isRedacted && !next.isRedacted;
}

function mergeThinkingBlocks<TThinking extends GroupableThinkingBlock>(
  current: TThinking,
  next: GroupableThinkingBlock
): TThinking {
  return {
    ...current,
    sources: [...current.sources, ...next.sources],
    isStreaming: current.isStreaming === true || next.isStreaming === true,
    supportsThinkingDuration:
      current.supportsThinkingDuration === true ||
      next.supportsThinkingDuration === true,
    ...(current.sourceIds === undefined && next.sourceIds === undefined
      ? {}
      : {
          sourceIds: [...(current.sourceIds ?? []), ...(next.sourceIds ?? [])],
        }),
    ...(current.durationMs === undefined && next.durationMs === undefined
      ? {}
      : { durationMs: (current.durationMs ?? 0) + (next.durationMs ?? 0) }),
    // Preserve the earliest startedAtMs so the live timer counts from
    // the first block, not the merged result's mount time.
    ...(current.startedAtMs === undefined && next.startedAtMs === undefined
      ? {}
      : {
          startedAtMs: Math.min(
            ...(current.startedAtMs !== undefined ? [current.startedAtMs] : []),
            ...(next.startedAtMs !== undefined ? [next.startedAtMs] : [])
          ),
        }),
  };
}

/**
 * Signed reasoning arrives with empty text when the provider only displays
 * progress updates. Dropping it keeps an invisible thought from pulling
 * connector calls into a thinking group.
 */
function isEmptyFinishedThinking(item: GroupableThinkingBlock): boolean {
  return (
    !item.isRedacted &&
    item.isStreaming !== true &&
    item.sources.every((source) => source.text.trim().length === 0)
  );
}

function removePlanOnlyToolGroup<TItem extends GroupingItem>(
  item: TItem
): TItem | null {
  if (!isToolGroupItem(item)) {
    return item;
  }

  const toolCalls = item.toolCalls.filter(
    (toolCall) => !hasPlanToolName(toolCall.name)
  );

  if (toolCalls.length === 0) {
    return null;
  }

  if (toolCalls.length === item.toolCalls.length) {
    return item;
  }

  return { ...item, toolCalls };
}

/**
 * Maps a finalized Execute search onto the Grep/Glob/LS calls it stands in
 * for, so it joins exploration groups like the dedicated search tools.
 */
function normalizeExecuteSearch<TCall extends GroupableToolCall>(
  toolCall: TCall,
  { shellSearchDialect }: ExplorationGroupingOptions
): TCall[] {
  if (
    toolCall.name !== TOOL_LLM_ID_EXECUTE ||
    toolCall.result === TOOL_RESULT_PENDING_MARKER ||
    toolCall.isPendingReview
  ) {
    return [toolCall];
  }
  // Hidden input must not split an existing exploration run or create gaps.
  if (
    isStreamingPossibleExecuteSearch({
      toolName: toolCall.name,
      toolInput: toolCall.input,
      executionPhase: toolCall.executionPhase,
      shellSearchDialect,
    })
  ) {
    return [];
  }

  const execution = resolveToolExecutionState({
    toolUseId: toolCall.id,
    toolName: toolCall.name,
    toolInput: toolCall.input,
    result: toolCall.result,
    isError: toolCall.isError,
    status: toolCall.status,
    executionPhase: toolCall.executionPhase,
    progressUpdates: toolCall.progressUpdates,
  });
  const display = resolveExecuteSearchDisplay({
    ...execution,
    executionPhase: toolCall.executionPhase,
    shellSearchDialect,
  });
  if (!display) return [toolCall];

  const singleOp = display.ops.length === 1;
  // A failed chain's output cannot be attributed to its individual searches.
  if (!singleOp && display.isError) return [toolCall];
  const isPending = isToolExecutionInProgress(execution.status);

  return display.ops.map((op, index) => ({
    ...toolCall,
    id: index === 0 ? toolCall.id : `${toolCall.id}:search:${index}`,
    name: op.toolName,
    input: op.input,
    result:
      singleOp && toolCall.result !== undefined ? display.result : undefined,
    isError: display.isError,
    isPending,
    status: isPending
      ? execution.status
      : display.isError
        ? ToolExecutionRenderStatus.Error
        : ToolExecutionRenderStatus.Completed,
    progressUpdates: [],
  }));
}

function splitToolGroupByActivityKind<
  TGroup extends GroupableToolGroup<GroupableToolCall>,
>(
  item: TGroup,
  rollSearchIntoExecute: boolean,
  options: ExplorationGroupingOptions
): { kind: ToolActivityKind; toolGroup: TGroup }[] {
  const result: { kind: ToolActivityKind; toolGroup: TGroup }[] = [];
  let run: TGroup['toolCalls'] = [];
  let runKind: ToolActivityKind | null = null;

  const flushRun = (): void => {
    if (run.length === 0 || runKind === null) {
      return;
    }

    result.push({ kind: runKind, toolGroup: { ...item, toolCalls: run } });
    run = [];
    runKind = null;
  };

  for (const toolCall of item.toolCalls.flatMap((call) =>
    rollSearchIntoExecute ? normalizeExecuteSearch(call, options) : [call]
  )) {
    const kind = getToolActivityKind(toolCall, options);
    if (runKind !== null && runKind !== kind) {
      flushRun();
    }

    runKind = kind;
    run.push(toolCall);
  }

  flushRun();
  return result;
}

/**
 * Collapses exploration, skill and connector calls with the thinking around
 * them into `exploration-thinking-group` items, after dropping plan tools and
 * empty finished thinking. Other items pass through in order. Use it on one
 * message's (or one run's) render items before splitting tool groups with
 * `reduceToolCallSummaryGroups`.
 */
export function reduceGroupedRenderItems<TItem extends GroupingItem>(
  items: readonly TItem[],
  rollSearchIntoExecute: boolean,
  options: ExplorationGroupingOptions = {}
): (
  | TItem
  | ExplorationThinkingGroup<ToolGroupItem<TItem>, ThinkingItem<TItem>>
)[] {
  const result: (
    | TItem
    | ExplorationThinkingGroup<ToolGroupItem<TItem>, ThinkingItem<TItem>>
  )[] = [];
  let pendingExplorationThinkingItems: ExplorationThinkingMember<TItem>[] = [];
  let pendingExplorationToolCount = 0;

  const pushExplorationThinkingGroup = (
    groupItems: ExplorationThinkingMember<TItem>[]
  ): void => {
    if (groupItems.length > 0) {
      result.push({ type: 'exploration-thinking-group', items: groupItems });
    }
  };

  const flushPendingExplorationThinkingItems = (): void => {
    if (pendingExplorationThinkingItems.length === 0) {
      return;
    }

    if (pendingExplorationToolCount === 0) {
      result.push(...pendingExplorationThinkingItems);
    } else if (
      pendingExplorationThinkingItems.some((pendingItem) =>
        isThinkingItem(pendingItem)
      )
    ) {
      pushExplorationThinkingGroup(pendingExplorationThinkingItems);
    } else {
      // Connector calls only join a group to sit with its thoughts. Without
      // one they keep their own provider group (logo and "in <provider>").
      // Back-to-back connector groups, split only by dropped empty thinking,
      // rejoin so the run reads as one provider group.
      let explorationItems: ExplorationThinkingMember<TItem>[] = [];
      let connectorGroup: ToolGroupItem<TItem> | null = null;
      for (const pendingItem of pendingExplorationThinkingItems) {
        if (isToolGroupItem(pendingItem) && isConnectorToolGroup(pendingItem)) {
          pushExplorationThinkingGroup(explorationItems);
          explorationItems = [];
          connectorGroup = connectorGroup
            ? appendToolCalls(connectorGroup, pendingItem)
            : pendingItem;
          continue;
        }
        if (connectorGroup) result.push(connectorGroup);
        connectorGroup = null;
        explorationItems.push(pendingItem);
      }
      if (connectorGroup) result.push(connectorGroup);
      pushExplorationThinkingGroup(explorationItems);
    }

    pendingExplorationThinkingItems = [];
    pendingExplorationToolCount = 0;
  };

  const pushThinkingItem = (thinkingItem: ThinkingItem<TItem>): void => {
    const previousItem =
      pendingExplorationThinkingItems[
        pendingExplorationThinkingItems.length - 1
      ];

    if (
      previousItem !== undefined &&
      isThinkingItem(previousItem) &&
      canMergeThinkingBlocks(previousItem, thinkingItem)
    ) {
      pendingExplorationThinkingItems[
        pendingExplorationThinkingItems.length - 1
      ] = mergeThinkingBlocks(previousItem, thinkingItem);
      return;
    }

    pendingExplorationThinkingItems.push(thinkingItem);
  };

  for (const item of items) {
    const reducedItem = removePlanOnlyToolGroup(item);
    if (!reducedItem) {
      continue;
    }

    if (isThinkingItem(reducedItem)) {
      if (!isEmptyFinishedThinking(reducedItem)) {
        pushThinkingItem(reducedItem);
      }
      continue;
    }

    if (isToolGroupItem(reducedItem)) {
      for (const { kind, toolGroup } of splitToolGroupByActivityKind(
        reducedItem,
        rollSearchIntoExecute,
        options
      )) {
        if (kind !== 'other') {
          pendingExplorationThinkingItems.push(toolGroup);
          pendingExplorationToolCount += toolGroup.toolCalls.length;
          continue;
        }

        flushPendingExplorationThinkingItems();
        // Kept thinking and text land in `result` between tool groups, so
        // two adjacent here were split only by dropped empty thinking.
        const previousItem = result.at(-1);
        if (
          previousItem !== undefined &&
          isToolGroupItem(previousItem) &&
          continuesToolFamilyRun(previousItem, toolGroup)
        ) {
          result[result.length - 1] = appendToolCalls(previousItem, toolGroup);
          continue;
        }
        result.push(toolGroup);
      }
      continue;
    }

    flushPendingExplorationThinkingItems();
    result.push(reducedItem);
  }

  flushPendingExplorationThinkingItems();
  return result;
}
