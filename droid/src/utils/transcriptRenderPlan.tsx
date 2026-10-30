import { Box } from 'ink';
import React from 'react';

import { AssociatedHooksSummary } from '@/components/AssociatedHooksSummary';
import { Header } from '@/components/Header';
import {
  getToolHookPlacement,
  shouldHideHookMessageFromChatView,
  shouldHideHookMessageFromUserViews,
} from '@/components/hookDisplayUtils';
import { ProposalDisplay } from '@/components/tools/special/ProposalDisplay';
import {
  HookEventName,
  HookExecutionStatus,
  MessageRole,
  MessageType,
} from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { areSearchToolsRolledIntoExecute } from '@/services/ExecRuntimeConfigService';
import type {
  AssociatedHookExecution,
  AssociatedHooksByPlacement,
  CollapsedToolGroup,
  ToolExecution,
} from '@/types/types';
import {
  isEmptyAssistantMessage,
  isHiddenThinkingMessage,
  renderGroupedItem,
  renderMessageItem,
} from '@/utils/messageRenderers';
import { splitStreamingText } from '@/utils/streamingSegments';
import {
  groupConsecutiveReadTools,
  isCollapsedGroup,
} from '@/utils/toolGrouping';
import {
  isExitSpecModeProposalTool,
  isHiddenScriptLifecycleWrapperItem,
  isLiveHistoryMessageForTranscript,
  isLiveToolExecutionForTranscript,
} from '@/utils/transcriptLiveness';
import type {
  TranscriptCommitState,
  TranscriptHeaderUnit,
  TranscriptItemUnit,
  TranscriptProposalBodyUnit,
  TranscriptRenderContext,
  TranscriptRenderUnit,
} from '@/utils/types';

type ConversationUiItem = HistoryMessage | ToolExecution;

function isToolExecution(item: ConversationUiItem): item is ToolExecution {
  return 'toolName' in item && 'status' in item;
}

function isHiddenHookMessageFromUserViews(item: ConversationUiItem): boolean {
  return (
    !isToolExecution(item) &&
    item.messageType === MessageType.HookExecution &&
    shouldHideHookMessageFromUserViews(item)
  );
}

function isHookForHiddenScriptWrapper(
  item: ConversationUiItem,
  hiddenWrapperIds: ReadonlySet<string>
): boolean {
  return (
    !isToolExecution(item) &&
    item.messageType === MessageType.HookExecution &&
    item.hookToolCallId !== undefined &&
    hiddenWrapperIds.has(item.hookToolCallId)
  );
}

function getHiddenScriptWrapperIds(
  items: ConversationUiItem[]
): ReadonlySet<string> {
  return new Set(
    items.filter(isHiddenScriptLifecycleWrapperItem).map((item) => item.id)
  );
}

function filterTranscriptItems(
  items: ConversationUiItem[],
  isVisible: (item: ConversationUiItem) => boolean
): ConversationUiItem[] {
  const hiddenWrapperIds = getHiddenScriptWrapperIds(items);
  return items.filter(
    (item) =>
      !isHiddenScriptLifecycleWrapperItem(item) &&
      !isHookForHiddenScriptWrapper(item, hiddenWrapperIds) &&
      isVisible(item)
  );
}

/**
 * Drops internal display-only transcript items before building user-facing
 * render units or cache keys.
 */
export function filterUserVisibleTranscriptItems(
  items: ConversationUiItem[]
): ConversationUiItem[] {
  return filterTranscriptItems(
    items,
    (item) => !isHiddenHookMessageFromUserViews(item)
  );
}

function filterChatVisibleTranscriptItems(
  items: ConversationUiItem[],
  showThinking: boolean
): ConversationUiItem[] {
  return filterTranscriptItems(items, (item) => {
    if (isToolExecution(item)) return true;
    if (item.messageType === MessageType.HookExecution) {
      return !shouldHideHookMessageFromChatView(item);
    }
    // Unrendered thinking must not reach grouping, where it would split runs
    // of exploration tools.
    return !isHiddenThinkingMessage(item, showThinking);
  });
}

/**
 * Returns true for hook-execution messages that can be absorbed into
 * the parent tool's render unit. Only hooks with a resolvable parent
 * tool call are absorbed; unassociated hooks continue rendering as
 * standalone rows so their lifecycle is not accidentally tied to a tool unit.
 */
function isToolAssociatedHook(
  item: ConversationUiItem
): item is HistoryMessage {
  if (isToolExecution(item)) {
    return false;
  }
  if (item.messageType !== MessageType.HookExecution) {
    return false;
  }
  if (!item.hookToolCallId) {
    return false;
  }
  if (!item.hookCommands || item.hookCommands.length === 0) {
    return false;
  }
  if (!item.hookStatus) {
    return false;
  }
  return true;
}

/**
 * Build an {@link AssociatedHookExecution} from a HistoryMessage that has
 * already passed {@link isToolAssociatedHook}. Callers MUST narrow
 * via that guard first.
 */
function toAssociatedHook(message: HistoryMessage): AssociatedHookExecution {
  return {
    id: message.id,
    hookEventName: message.hookEventName as HookEventName,
    hookMatcher: message.hookMatcher,
    hookCommands: message.hookCommands ?? [],
    hookStatus: message.hookStatus as HookExecutionStatus,
    hookResults: message.hookResults,
    hookToolCallId: message.hookToolCallId as string,
    hiddenFromUserViews: message.hiddenFromUserViews,
    startTime: message.startTime,
    endTime: message.endTime,
    isParallelExecution: message.isParallelExecution,
    parallelGroupId: message.parallelGroupId,
  };
}

interface AssociatedHookCollection {
  /**
   * Map of parent tool-call id -> associated hook summaries split by their
   * logical placement relative to that parent.
   * Multiple hooks with the same parent can exist when, for example,
   * successive start/complete events produce distinct HistoryMessage rows
   * for the same hook execution.
   */
  byToolId: Map<string, AssociatedHooksByPlacement>;
  /** IDs of the hook HistoryMessages that were absorbed into a parent. */
  absorbedIds: Set<string>;
}

function createAssociatedHooksByPlacement(): AssociatedHooksByPlacement {
  return { before: [], after: [] };
}

function flattenAssociatedHooks(
  hooks: AssociatedHooksByPlacement | undefined
): AssociatedHookExecution[] {
  return hooks ? [...hooks.before, ...hooks.after] : [];
}

function hasAssociatedHooks(
  hooks: AssociatedHooksByPlacement | undefined
): boolean {
  return Boolean(hooks && (hooks.before.length > 0 || hooks.after.length > 0));
}

function filterAssociatedHooks(
  hooks: AssociatedHooksByPlacement | undefined,
  predicate: (hook: AssociatedHookExecution) => boolean
): AssociatedHooksByPlacement | undefined {
  if (!hooks) {
    return undefined;
  }

  const filtered = {
    before: hooks.before.filter(predicate),
    after: hooks.after.filter(predicate),
  };
  return hasAssociatedHooks(filtered) ? filtered : undefined;
}

function buildHookSignature(
  hooks: AssociatedHooksByPlacement | undefined
): string {
  if (!hooks) {
    return '';
  }
  const before = hooks.before.map((hook) => hook.id).join(',');
  const after = hooks.after.map((hook) => hook.id).join(',');
  return `${before ? `|hooks-before:${before}` : ''}${
    after ? `|hooks-after:${after}` : ''
  }`;
}

function getSourceIdsForAssociatedTool(
  toolId: string,
  hooks: AssociatedHooksByPlacement | undefined
): string[] {
  if (!hooks) {
    return [toolId];
  }
  return [
    ...hooks.before.map((hook) => hook.id),
    toolId,
    ...hooks.after.map((hook) => hook.id),
  ];
}

function getHookPlacement(
  hook: HistoryMessage,
  parent: ToolExecution,
  itemOrder: Map<string, number>
): 'before' | 'after' {
  let legacyFallback: 'before' | 'after';
  if (
    typeof hook.endTime === 'number' &&
    typeof parent.startTime === 'number' &&
    hook.endTime <= parent.startTime
  ) {
    legacyFallback = 'before';
  } else if (
    typeof hook.startTime === 'number' &&
    typeof parent.endTime === 'number' &&
    hook.startTime >= parent.endTime
  ) {
    legacyFallback = 'after';
  } else if (
    typeof hook.startTime === 'number' &&
    typeof parent.startTime === 'number'
  ) {
    legacyFallback = hook.startTime <= parent.startTime ? 'before' : 'after';
  } else {
    legacyFallback =
      (itemOrder.get(hook.id) ?? 0) <= (itemOrder.get(parent.id) ?? 0)
        ? 'before'
        : 'after';
  }

  return getToolHookPlacement(hook.hookEventName, legacyFallback);
}

/**
 * Collect hook messages whose `hookToolCallId` matches a tool
 * execution present in `items`. Hooks whose parent is missing fall back
 * to standalone rendering so the user still sees them.
 */
function collectAssociatedHooks(
  items: ConversationUiItem[]
): AssociatedHookCollection {
  const toolsById = new Map<string, ToolExecution>();
  const itemOrder = new Map<string, number>();
  items.forEach((item, index) => {
    itemOrder.set(item.id, index);
    if (isToolExecution(item)) {
      toolsById.set(item.id, item);
    }
  });

  const byToolId = new Map<string, AssociatedHooksByPlacement>();
  const absorbedIds = new Set<string>();

  for (const item of items) {
    if (!isToolAssociatedHook(item)) {
      continue;
    }
    const parentId = item.hookToolCallId as string;
    const parent = toolsById.get(parentId);
    if (!parent) {
      continue;
    }
    const summary = toAssociatedHook(item);
    const bucket = byToolId.get(parentId) ?? createAssociatedHooksByPlacement();
    const placement = getHookPlacement(item, parent, itemOrder);
    bucket[placement].push(summary);
    byToolId.set(parentId, bucket);
    absorbedIds.add(item.id);
  }

  return { byToolId, absorbedIds };
}

function getHooksForTool(
  toolId: string,
  byToolId: Map<string, AssociatedHooksByPlacement>
): AssociatedHooksByPlacement | undefined {
  const hooks = byToolId.get(toolId);
  return hasAssociatedHooks(hooks) ? hooks : undefined;
}

function getHooksForGroup(
  group: CollapsedToolGroup,
  byToolId: Map<string, AssociatedHooksByPlacement>
): AssociatedHooksByPlacement | undefined {
  const grouped = createAssociatedHooksByPlacement();
  for (const tool of group.tools) {
    const hooks = byToolId.get(tool.id);
    if (hooks) {
      grouped.before.push(...hooks.before);
      grouped.after.push(...hooks.after);
    }
  }
  return hasAssociatedHooks(grouped) ? grouped : undefined;
}

function buildAssociatedHooksUnit(
  hooks: AssociatedHookExecution[] | undefined
): TranscriptRenderUnit | undefined {
  if (!hooks || hooks.length === 0) {
    return undefined;
  }

  const sourceIds = hooks.map((hook) => hook.id);
  return {
    kind: 'associated-hooks',
    unitId: `associated-hooks:${sourceIds.join(',')}`,
    sourceIds,
    signature: `associated-hooks:${sourceIds.join(',')}`,
    associatedHooks: hooks,
  };
}

const HEADER_UNIT: TranscriptHeaderUnit = {
  kind: 'header',
  unitId: 'header',
  sourceIds: [],
  signature: 'header',
};

function isRenderableConversationUiItem(item: ConversationUiItem): boolean {
  return isToolExecution(item) || !isEmptyAssistantMessage(item);
}

function buildItemUnit(
  item: ConversationUiItem,
  options?: {
    suppressProposalBody?: boolean;
    associatedHooks?: AssociatedHooksByPlacement;
    unitId?: string;
    sourceIds?: string[];
    signature?: string;
  }
): TranscriptItemUnit | undefined {
  if (!isRenderableConversationUiItem(item)) {
    return undefined;
  }

  const associatedHooks =
    options?.associatedHooks && hasAssociatedHooks(options.associatedHooks)
      ? options.associatedHooks
      : undefined;

  const hookIdSuffix = buildHookSignature(associatedHooks);
  const sourceIds = isToolExecution(item)
    ? getSourceIdsForAssociatedTool(item.id, associatedHooks)
    : [item.id];

  return {
    kind: 'item',
    unitId: options?.unitId ?? `item:${item.id}`,
    sourceIds: options?.sourceIds ?? sourceIds,
    signature: options?.signature ?? `item:${item.id}${hookIdSuffix}`,
    item,
    suppressProposalBody: options?.suppressProposalBody,
    associatedHooks,
  };
}

function buildSegmentMessage(
  source: HistoryMessage,
  text: string,
  segment: 'first' | 'continuation',
  suffix: string,
  isStreaming: boolean
): HistoryMessage {
  // A cut lands after the blank run that separates two blocks. Drop that run:
  // the next row's own top margin supplies the single blank line, so the
  // stacked segments render exactly like the unsegmented block.
  const content = text.replace(/\n+$/, '');
  return {
    ...source,
    id: `${source.id}${suffix}`,
    content,
    streamingSegment: segment,
    isStreaming,
    ...(source.thinkingBlock && {
      thinkingBlock: { ...source.thinkingBlock, thinking: content },
    }),
  };
}

/**
 * Expands a text/thinking row that has streaming cuts into committed segment
 * units (one per cut) plus a unit for the remainder, which is live while the
 * row still streams. Segment units carry their own source ids so the ledger
 * treats each as an independent committed row; the remainder keeps the
 * source row's id so it opens Dynamic while streaming. Cuts are append-only
 * and persist after completion, so a segment already in Static is never
 * re-derived differently and the completed row never re-prints whole.
 */
function buildStreamingSegmentUnits(
  item: HistoryMessage,
  cuts: readonly number[]
): TranscriptItemUnit[] {
  const { segments, remainder } = splitStreamingText(item.content, cuts);
  const units: TranscriptItemUnit[] = [];
  segments.forEach((text, index) => {
    const segmentId = `${item.id}#seg${index}`;
    const unit = buildItemUnit(
      buildSegmentMessage(
        item,
        text,
        index === 0 ? 'first' : 'continuation',
        `#seg${index}`,
        false
      ),
      {
        unitId: `item:${segmentId}`,
        sourceIds: [segmentId],
        signature: `item:${segmentId}`,
      }
    );
    if (unit) {
      units.push(unit);
    }
  });
  const tail = buildItemUnit(
    buildSegmentMessage(
      item,
      remainder,
      segments.length === 0 ? 'first' : 'continuation',
      '#tail',
      item.isStreaming === true
    ),
    {
      unitId: `item:${item.id}#tail`,
      sourceIds: [item.id],
      signature: `item:${item.id}#tail`,
    }
  );
  if (tail) {
    units.push(tail);
  }
  return units;
}

function shouldSplitProposalBody(item: ToolExecution): boolean {
  return (
    item.toolName === 'ProposeMission' &&
    typeof item.toolInput.proposal === 'string' &&
    item.toolInput.proposal.length > 0
  );
}

function buildProposalBodyUnit(
  item: ToolExecution
): TranscriptProposalBodyUnit | undefined {
  if (!shouldSplitProposalBody(item)) {
    return undefined;
  }

  return {
    kind: 'proposal-body',
    unitId: `proposal-body:${item.id}`,
    sourceIds: [`proposal-body:${item.id}`],
    signature: `proposal-body:${item.id}`,
    item,
  };
}

function getStaticPermissionToolUnitOptions(item: ToolExecution): {
  unitId: string;
  sourceIds: string[];
  signature: string;
} {
  return {
    unitId: `permission-item:${item.id}`,
    sourceIds: [`permission:${item.id}`],
    signature: `permission-item:${item.id}`,
  };
}

/**
 * Shape-derived proposal detection for display-order hoisting. Deliberately
 * independent of `staticToolIds`: pin eligibility changes across the
 * permission lifecycle (pending -> sticky) and across resume/hydration, and
 * unit ORDER must stay identical through all of those transitions because the
 * Static ledger is append-only.
 */
function isHoistableProposalTool(item: ToolExecution): boolean {
  return isExitSpecModeProposalTool(item) || shouldSplitProposalBody(item);
}

function isApprovalPinnedProposalTool(
  item: ToolExecution,
  staticToolIds?: ReadonlySet<string>
): boolean {
  if (staticToolIds?.has(item.id) !== true) {
    return false;
  }

  return isHoistableProposalTool(item);
}

function isSameDefinedBatch(
  proposal: ToolExecution,
  candidate: ToolExecution
): boolean {
  // `batchId` is optional; undefined on either side does not prove
  // siblinghood, and hoisting past a non-sibling recreates CLI-1433.
  return (
    proposal.batchId !== undefined && candidate.batchId === proposal.batchId
  );
}

function unitIsSameBatchNonProposalToolRun(
  unit: TranscriptRenderUnit,
  proposal: ToolExecution
): boolean {
  if (unit.kind === 'item') {
    return (
      isToolExecution(unit.item) &&
      !isHoistableProposalTool(unit.item) &&
      isSameDefinedBatch(proposal, unit.item)
    );
  }
  if (unit.kind === 'collapsed-group') {
    // Grouping is by tool type + adjacency, not batch; only a homogeneous
    // same-batch group is provably gated by this proposal's approval.
    return unit.group.tools.every((tool) => isSameDefinedBatch(proposal, tool));
  }
  return false;
}

/**
 * Display-order hoist for approval proposals (ExitSpecMode / ProposeMission):
 * move the proposal's contiguous unit chunk (proposal-body + item) in front of
 * the run of immediately-preceding sibling tool units from the same assistant
 * batch. Approval gates sibling execution, so proposal-first display order is
 * execution order — and it lets the append-only Static ledger commit the
 * (potentially very long) proposal body pre-approval via the contiguous-prefix
 * walk instead of cherry-picking past live siblings (CLI-1433), keeping the
 * per-frame Dynamic region viewport-small.
 */
function hoistProposalUnitsBeforeSameBatchSiblings(
  units: TranscriptRenderUnit[]
): TranscriptRenderUnit[] {
  for (let index = 0; index < units.length; index++) {
    const unit = units[index];
    if (
      unit.kind !== 'item' ||
      !isToolExecution(unit.item) ||
      !isHoistableProposalTool(unit.item)
    ) {
      continue;
    }
    const proposal = unit.item;
    if (proposal.batchId === undefined) {
      continue;
    }

    // The proposal chunk is the item unit plus its immediately-preceding
    // proposal-body unit (ProposeMission); move them atomically.
    const previousUnit = units[index - 1];
    const chunkStart =
      previousUnit?.kind === 'proposal-body' &&
      previousUnit.item.id === proposal.id
        ? index - 1
        : index;

    let destination = chunkStart;
    while (
      destination > 0 &&
      unitIsSameBatchNonProposalToolRun(units[destination - 1], proposal)
    ) {
      destination--;
    }
    if (destination === chunkStart) {
      continue;
    }

    const chunk = units.splice(chunkStart, index - chunkStart + 1);
    units.splice(destination, 0, ...chunk);
    // `index` now points at the last hoisted chunk unit or earlier; the scan
    // continues after the displaced sibling run without revisiting the chunk.
  }
  return units;
}

function buildVisibleTranscriptRenderUnits(
  userVisibleItems: ConversationUiItem[],
  context: TranscriptRenderContext
): TranscriptRenderUnit[] {
  // Absorb tool-scoped hook rows into their parent tool unit before grouping.
  // Removing them up front lets consecutive Reads/Globs/etc. collapse even
  // when interleaved hook notifications would otherwise create boundaries,
  // while unassociated hooks stay in place and still split grouping.
  const associatedHooks = collectAssociatedHooks(userVisibleItems);
  const renderedItems = userVisibleItems.filter(
    (item) =>
      !associatedHooks.absorbedIds.has(item.id) &&
      isRenderableConversationUiItem(item)
  );

  const groupedItems = context.reskin
    ? groupConsecutiveReadTools(renderedItems, false, {
        collapseSingletonGroups: context.reskin,
        normalizeExecuteSearches:
          context.view.kind === 'chat' && areSearchToolsRolledIntoExecute(),
      })
    : renderedItems;
  const units: TranscriptRenderUnit[] = [];

  if (context.includeHeader !== false) {
    units.push(HEADER_UNIT);
  }

  for (const groupedItem of groupedItems) {
    if (isCollapsedGroup(groupedItem)) {
      const toolIds = groupedItem.tools.map((tool) => tool.id);
      const groupHooks = getHooksForGroup(
        groupedItem,
        associatedHooks.byToolId
      );
      const sourceIds = [
        ...(groupHooks?.before.map((hook) => hook.id) ?? []),
        ...toolIds,
        ...(groupHooks?.after.map((hook) => hook.id) ?? []),
      ];
      const groupWithHooks: CollapsedToolGroup = groupHooks
        ? { ...groupedItem, associatedHooks: groupHooks }
        : groupedItem;
      units.push({
        kind: 'collapsed-group',
        unitId: `collapsed-group:${groupedItem.tools[0]?.id ?? groupedItem.id}`,
        sourceIds,
        signature: `collapsed-group:${groupedItem.toolName}:${sourceIds.join(',')}`,
        group: groupWithHooks,
      });
      continue;
    }

    if (isToolExecution(groupedItem)) {
      const pinnedToStatic = isApprovalPinnedProposalTool(
        groupedItem,
        context.staticToolIds
      );
      const proposalBodyUnit = buildProposalBodyUnit(groupedItem);
      if (proposalBodyUnit) {
        units.push(
          pinnedToStatic
            ? { ...proposalBodyUnit, pinnedToStatic: true }
            : proposalBodyUnit
        );
      }
      const staticPermissionToolUnitOptions =
        context.staticToolIds?.has(groupedItem.id) === true &&
        groupedItem.toolName !== 'ExitSpecMode'
          ? getStaticPermissionToolUnitOptions(groupedItem)
          : undefined;
      const toolItemUnit = buildItemUnit(groupedItem, {
        suppressProposalBody: proposalBodyUnit ? true : undefined,
        ...staticPermissionToolUnitOptions,
        associatedHooks: getHooksForTool(
          groupedItem.id,
          associatedHooks.byToolId
        ),
      });
      if (toolItemUnit) {
        units.push(
          pinnedToStatic
            ? { ...toolItemUnit, pinnedToStatic: true }
            : toolItemUnit
        );
      }
      continue;
    }

    const cuts = context.streamingCuts?.get(groupedItem.id);
    if (cuts && cuts.length > 0) {
      units.push(...buildStreamingSegmentUnits(groupedItem, cuts));
      continue;
    }

    const itemUnit = buildItemUnit(groupedItem);
    if (itemUnit) {
      units.push(itemUnit);
    }
  }

  return hoistProposalUnitsBeforeSameBatchSiblings(units);
}

export function buildTranscriptRenderUnits(
  items: ConversationUiItem[],
  context: TranscriptRenderContext
): TranscriptRenderUnit[] {
  const userVisibleItems =
    context.view.kind === 'chat'
      ? filterChatVisibleTranscriptItems(items, context.view.showThinking)
      : filterUserVisibleTranscriptItems(items);
  return buildVisibleTranscriptRenderUnits(userVisibleItems, context);
}

function getUnitMatchKey(unit: TranscriptRenderUnit): string {
  return `${unit.unitId}::${unit.signature}`;
}

function getUnitDisplayFingerprint(
  unit: TranscriptRenderUnit
): string | undefined {
  if (unit.kind === 'header') {
    return 'header';
  }

  if (unit.kind === 'item' && !isToolExecution(unit.item)) {
    return [
      'message',
      unit.item.role,
      unit.item.messageType ?? 'text',
      unit.item.visibility ?? 'both',
      unit.item.imageCount ?? unit.item.images?.length ?? 0,
      unit.item.content,
    ].join(':');
  }

  if (unit.kind === 'proposal-body') {
    return `proposal-body:ProposeMission:${String(unit.item.toolInput.proposal ?? '')}`;
  }

  return undefined;
}

function getCommittedSourceIds(units: TranscriptRenderUnit[]): Set<string> {
  const committedSourceIds = new Set<string>();

  for (const unit of units) {
    for (const sourceId of unit.sourceIds) {
      committedSourceIds.add(sourceId);
    }
  }

  return committedSourceIds;
}

function getFingerprintCounts(
  units: TranscriptRenderUnit[]
): Map<string, number> {
  const counts = new Map<string, number>();

  for (const unit of units) {
    const fingerprint = getUnitDisplayFingerprint(unit);
    if (!fingerprint) {
      continue;
    }

    counts.set(fingerprint, (counts.get(fingerprint) ?? 0) + 1);
  }

  return counts;
}

function consumeFingerprint(
  fingerprintCounts: Map<string, number>,
  unit: TranscriptRenderUnit
): boolean {
  const fingerprint = getUnitDisplayFingerprint(unit);
  if (!fingerprint) {
    return false;
  }

  const count = fingerprintCounts.get(fingerprint) ?? 0;
  if (count <= 0) {
    return false;
  }

  if (count === 1) {
    fingerprintCounts.delete(fingerprint);
  } else {
    fingerprintCounts.set(fingerprint, count - 1);
  }

  return true;
}

function removeCommittedSourceIds(
  unit: TranscriptRenderUnit,
  committedSourceIds: Set<string>
): TranscriptRenderUnit | undefined {
  if (unit.kind === 'header') {
    return unit;
  }

  const remainingSourceIds = unit.sourceIds.filter(
    (sourceId) => !committedSourceIds.has(sourceId)
  );
  if (remainingSourceIds.length === 0) {
    return undefined;
  }

  if (unit.kind === 'proposal-body') {
    return unit;
  }

  if (unit.kind === 'item') {
    const item = unit.item;
    const isTool = 'toolName' in item && 'status' in item;
    // If the primary message/tool id is already committed and only the
    // associated hook ids remain, keep the hooks as their own parent-labeled
    // delta rather than re-printing the committed tool.
    if (committedSourceIds.has(item.id)) {
      if (isTool) {
        const remainingHooks = flattenAssociatedHooks(
          filterAssociatedHooks(
            unit.associatedHooks,
            (hook) => !committedSourceIds.has(hook.id)
          )
        );
        return buildAssociatedHooksUnit(remainingHooks);
      }
      return undefined;
    }
    if (!isTool || !unit.associatedHooks) {
      return unit;
    }
    const remainingHooks = filterAssociatedHooks(
      unit.associatedHooks,
      (hook) => !committedSourceIds.has(hook.id)
    );
    if (
      flattenAssociatedHooks(remainingHooks).length ===
      flattenAssociatedHooks(unit.associatedHooks).length
    ) {
      return unit;
    }
    return {
      ...unit,
      sourceIds: remainingSourceIds,
      associatedHooks: remainingHooks,
      signature:
        remainingHooks && hasAssociatedHooks(remainingHooks)
          ? `item:${item.id}${buildHookSignature(remainingHooks)}`
          : `item:${item.id}`,
    };
  }

  if (unit.kind === 'associated-hooks') {
    const remainingHookIds = new Set(remainingSourceIds);
    const remainingHooks = unit.associatedHooks.filter((hook) =>
      remainingHookIds.has(hook.id)
    );
    return buildAssociatedHooksUnit(remainingHooks);
  }

  const remainingToolIds = new Set(
    remainingSourceIds.filter((id) =>
      unit.group.tools.some((tool) => tool.id === id)
    )
  );
  const remainingTools = unit.group.tools.filter((tool) =>
    remainingToolIds.has(tool.id)
  );
  const remainingHookIds = new Set(
    remainingSourceIds.filter((id) => !remainingToolIds.has(id))
  );
  const remainingHooks = filterAssociatedHooks(
    unit.group.associatedHooks,
    (hook) => remainingHookIds.has(hook.id)
  );

  if (remainingTools.length === 0) {
    return buildAssociatedHooksUnit(flattenAssociatedHooks(remainingHooks));
  }

  const prunedSourceIds = remainingSourceIds;

  return {
    kind: 'collapsed-group',
    unitId: `collapsed-group:${remainingTools[0].id}`,
    sourceIds: prunedSourceIds,
    signature: `collapsed-group:${unit.group.toolName}:${prunedSourceIds.join(',')}`,
    group: {
      ...unit.group,
      id: `tool-group-${remainingTools[0].id}`,
      tools: remainingTools,
      associatedHooks: remainingHooks,
    },
  };
}

function appendNewCommittedUnits(
  previousCommittedUnits: TranscriptRenderUnit[],
  nextCommittedUnits: TranscriptRenderUnit[]
): TranscriptRenderUnit[] {
  const appendedCommittedUnits = [...previousCommittedUnits];
  const seenKeys = new Set(previousCommittedUnits.map(getUnitMatchKey));
  const committedSourceIds = getCommittedSourceIds(previousCommittedUnits);
  const unmatchedCommittedFingerprints = getFingerprintCounts(
    previousCommittedUnits
  );

  for (const nextCommittedUnit of nextCommittedUnits) {
    const nextUnitMatchKey = getUnitMatchKey(nextCommittedUnit);
    if (seenKeys.has(nextUnitMatchKey)) {
      consumeFingerprint(unmatchedCommittedFingerprints, nextCommittedUnit);
      continue;
    }

    const deltaUnit = removeCommittedSourceIds(
      nextCommittedUnit,
      committedSourceIds
    );
    if (!deltaUnit) {
      continue;
    }

    const unitMatchKey = getUnitMatchKey(deltaUnit);
    if (consumeFingerprint(unmatchedCommittedFingerprints, deltaUnit)) {
      seenKeys.add(unitMatchKey);
      for (const sourceId of deltaUnit.sourceIds) {
        committedSourceIds.add(sourceId);
      }
      continue;
    }

    appendedCommittedUnits.push(deltaUnit);
    seenKeys.add(unitMatchKey);

    for (const sourceId of deltaUnit.sourceIds) {
      committedSourceIds.add(sourceId);
    }
  }

  return appendedCommittedUnits;
}

function filterAlreadyCommittedUnits(
  liveUnits: TranscriptRenderUnit[],
  committedUnits: TranscriptRenderUnit[],
  currentUnitMatchKeys: ReadonlySet<string>
): TranscriptRenderUnit[] {
  const committedSourceIds = getCommittedSourceIds(committedUnits);
  const committedMatchKeys = new Set(committedUnits.map(getUnitMatchKey));
  // Display fingerprints are only an alias ledger for transient ID churn:
  // a committed unit can absorb a same-text live unit only if the committed
  // unit no longer exists in the current projection (it was replaced under a
  // new ID). Committed units that are still present must not swallow
  // unrelated live units that merely repeat their visible text.
  const orphanedCommittedUnits = committedUnits.filter(
    (unit) => !currentUnitMatchKeys.has(getUnitMatchKey(unit))
  );
  const unmatchedCommittedFingerprints = getFingerprintCounts(
    orphanedCommittedUnits
  );
  const filteredLiveUnits: TranscriptRenderUnit[] = [];

  for (const liveUnit of liveUnits) {
    if (committedMatchKeys.has(getUnitMatchKey(liveUnit))) {
      consumeFingerprint(unmatchedCommittedFingerprints, liveUnit);
      continue;
    }

    const deltaUnit = removeCommittedSourceIds(liveUnit, committedSourceIds);
    if (!deltaUnit) {
      continue;
    }

    if (committedMatchKeys.has(getUnitMatchKey(deltaUnit))) {
      consumeFingerprint(unmatchedCommittedFingerprints, deltaUnit);
      continue;
    }

    if (consumeFingerprint(unmatchedCommittedFingerprints, deltaUnit)) {
      continue;
    }

    filteredLiveUnits.push(deltaUnit);
  }

  return filteredLiveUnits;
}

function getItemToolId(unit: TranscriptRenderUnit): string | undefined {
  if (unit.kind !== 'item' || !isToolExecution(unit.item)) {
    return undefined;
  }
  return unit.item.id;
}

function unitHasLateBeforeHookForCommittedTool(
  previousUnit: TranscriptRenderUnit | undefined,
  nextUnit: TranscriptRenderUnit
): boolean {
  if (nextUnit.kind !== 'item' || !isToolExecution(nextUnit.item)) {
    return false;
  }
  const nextBeforeHooks = nextUnit.associatedHooks?.before ?? [];
  if (nextBeforeHooks.length === 0) {
    return false;
  }
  if (previousUnit?.kind !== 'item' || !isToolExecution(previousUnit.item)) {
    return false;
  }
  const previousBeforeHookIds = new Set(
    previousUnit.associatedHooks?.before.map((hook) => hook.id) ?? []
  );
  return nextBeforeHooks.some((hook) => !previousBeforeHookIds.has(hook.id));
}

function getStandaloneCommittedHookIds(
  units: TranscriptRenderUnit[]
): Set<string> {
  const hookIds = new Set<string>();
  for (const unit of units) {
    if (
      unit.kind === 'item' &&
      !isToolExecution(unit.item) &&
      unit.item.messageType === MessageType.HookExecution
    ) {
      hookIds.add(unit.item.id);
    }
  }
  return hookIds;
}

function unitAbsorbsPreviouslyStandaloneHook(
  unit: TranscriptRenderUnit,
  standaloneHookIds: ReadonlySet<string>
): boolean {
  if (standaloneHookIds.size === 0) {
    return false;
  }
  if (unit.kind === 'item' && !isToolExecution(unit.item)) {
    return false;
  }
  if (unit.kind === 'header' || unit.kind === 'proposal-body') {
    return false;
  }
  return unit.sourceIds.some((sourceId) => standaloneHookIds.has(sourceId));
}

function shouldResetForLateBeforeHook(
  previousCommittedUnits: TranscriptRenderUnit[],
  nextCommittedUnits: TranscriptRenderUnit[]
): boolean {
  const previousItemsByToolId = new Map<string, TranscriptRenderUnit>();
  const standaloneHookIds = getStandaloneCommittedHookIds(
    previousCommittedUnits
  );
  for (const unit of previousCommittedUnits) {
    const toolId = getItemToolId(unit);
    if (toolId) {
      previousItemsByToolId.set(toolId, unit);
    }
  }

  return nextCommittedUnits.some((unit) => {
    if (unitAbsorbsPreviouslyStandaloneHook(unit, standaloneHookIds)) {
      return true;
    }
    const toolId = getItemToolId(unit);
    return (
      toolId !== undefined &&
      unitHasLateBeforeHookForCommittedTool(
        previousItemsByToolId.get(toolId),
        unit
      )
    );
  });
}

/**
 * Detects candidate committed orders that an append-only ledger cannot
 * represent: a not-yet-committed unit positioned BEFORE an already-committed
 * unit (e.g. streamed assistant text materializing after its batch's proposal
 * already committed), or previously-committed units reordered. Appending would
 * permanently misorder Static (CLI-1433), so the caller must epoch-reset and
 * re-print instead.
 */
function shouldResetForInsertedCommittedUnit(
  previousCommittedUnits: TranscriptRenderUnit[],
  nextCommittedUnits: TranscriptRenderUnit[]
): boolean {
  if (previousCommittedUnits.length === 0) {
    return false;
  }
  // Key by row identity (unitId), not the full match key: a unit's signature
  // mutates for benign reasons (a late associated hook, status text) that the
  // delta path in appendNewCommittedUnits already surfaces without reprinting.
  // Treating a signature change as "new" here would fire a full epoch reset
  // where an append-only delta suffices.
  const previousIndexByUnitId = new Map(
    previousCommittedUnits.map((unit, index) => [unit.unitId, index])
  );
  // unitIds themselves churn when optimistic message IDs are replaced by
  // server IDs (committed streamed-text units are keyed `${msg.id}-text-N`).
  // Mirror appendNewCommittedUnits: a key-miss whose display fingerprint
  // aliases an already-printed unit is ID churn, not an insertion.
  const unmatchedCommittedFingerprints = getFingerprintCounts(
    previousCommittedUnits
  );

  let sawNewUnit = false;
  let lastSeenPreviousIndex = -1;
  for (const unit of nextCommittedUnits) {
    const previousIndex = previousIndexByUnitId.get(unit.unitId);
    if (previousIndex === undefined) {
      if (!consumeFingerprint(unmatchedCommittedFingerprints, unit)) {
        sawNewUnit = true;
      }
      continue;
    }
    consumeFingerprint(unmatchedCommittedFingerprints, unit);
    if (sawNewUnit || previousIndex < lastSeenPreviousIndex) {
      return true;
    }
    lastSeenPreviousIndex = previousIndex;
  }
  return false;
}

/**
 * Streaming segments commit to Static on the assumption that a block is
 * append-only. The one path that breaks it is a retracted assistant message
 * (output-degeneration resample): the message is removed mid-stream and its
 * already-printed segments would otherwise stay in scrollback above the
 * resampled answer. A committed segment whose unit vanished from the
 * projection forces an epoch reset so Static reprints without it.
 */
function shouldResetForRetractedSegment(
  previousCommittedUnits: TranscriptRenderUnit[],
  currentUnitMatchKeys: ReadonlySet<string>
): boolean {
  return previousCommittedUnits.some(
    (unit) =>
      unit.kind === 'item' &&
      !isToolExecution(unit.item) &&
      unit.item.streamingSegment !== undefined &&
      !currentUnitMatchKeys.has(getUnitMatchKey(unit))
  );
}

function hasExecutingAssociatedHook(
  hooks: AssociatedHooksByPlacement | AssociatedHookExecution[] | undefined
): boolean {
  if (!hooks) {
    return false;
  }
  const flattened = Array.isArray(hooks)
    ? hooks
    : flattenAssociatedHooks(hooks);
  return flattened.some(
    (hook) => hook.hookStatus === HookExecutionStatus.Executing
  );
}

// Raw liveness means the rendered shape can still change. It does not open
// Dynamic by itself; `activeItemIds` owns the chronological boundary.
function unitHasLiveState(unit: TranscriptRenderUnit): boolean {
  switch (unit.kind) {
    case 'header':
      return false;

    case 'proposal-body':
      return false;

    case 'item': {
      const item = unit.item;
      if (isToolExecution(item)) {
        if (!unit.sourceIds.includes(item.id)) {
          return false;
        }
        if (isLiveToolExecutionForTranscript(item)) {
          return true;
        }
      } else if (item.messageType === MessageType.HookExecution) {
        if (item.hookStatus === HookExecutionStatus.Executing) {
          return true;
        }
      } else if (isLiveHistoryMessageForTranscript(item)) {
        return true;
      }
      return hasExecutingAssociatedHook(unit.associatedHooks);
    }

    case 'associated-hooks':
      return hasExecutingAssociatedHook(unit.associatedHooks);

    case 'collapsed-group':
      return (
        unit.group.tools.some((tool) =>
          isLiveToolExecutionForTranscript(tool)
        ) || hasExecutingAssociatedHook(unit.group.associatedHooks)
      );

    default:
      return false;
  }
}

/**
 * Hidden streaming text/thinking rows are omitted from the projection until
 * the stream completes and then materialize BEFORE rows the projection flags
 * with `sourceMessageStreaming`: a tool from the same assistant message, or a
 * standalone hook placed after it. Committing such a unit (notably a pinned
 * proposal or a turn-root Notification) would print it ahead of those rows
 * and force an order-violation reset — it waits in Dynamic instead.
 */
function unitAwaitsEarlierRows(unit: TranscriptRenderUnit): boolean {
  return (
    (unit.kind === 'item' || unit.kind === 'proposal-body') &&
    unit.item.sourceMessageStreaming === true
  );
}

function unitHasActiveSource(
  unit: TranscriptRenderUnit,
  activeItemIdSet: Set<string>
): boolean {
  if (unitAwaitsEarlierRows(unit)) {
    return true;
  }

  // An approval-pinned ExitSpecMode proposal is static review content. Keep
  // it Dynamic only when an associated hook, not the proposal tool, is active.
  // Before approval freezes the input, the proposal tool still owns Dynamic.
  if (
    unit.pinnedToStatic === true &&
    unit.kind === 'item' &&
    isToolExecution(unit.item) &&
    isExitSpecModeProposalTool(unit.item)
  ) {
    return unit.sourceIds.some(
      (sourceId) => sourceId !== unit.item.id && activeItemIdSet.has(sourceId)
    );
  }

  return unit.sourceIds.some((sourceId) => activeItemIdSet.has(sourceId));
}

function canCommitPastActiveTail(
  unit: TranscriptRenderUnit,
  activeItemIdSet: Set<string>
): boolean {
  // This is the only bypass around the chronological active tail. Keep it
  // allow-list based because tools, hooks, and groups can still change shape.
  if (unitHasLiveState(unit)) {
    return false;
  }

  if (unit.pinnedToStatic === true) {
    return !unitHasActiveSource(unit, activeItemIdSet);
  }

  if (unit.kind !== 'item') {
    return false;
  }

  if (isToolExecution(unit.item)) {
    return false;
  }

  if (unit.item.messageType === MessageType.HookExecution) {
    return false;
  }

  return unit.item.role === MessageRole.Assistant;
}

/**
 * Dynamic opens at the unit holding the chronologically EARLIEST active item,
 * not the first display-order unit containing any active source. The two
 * diverge when a hook row appended late in the transcript is absorbed into an
 * old (long-committed) tool's render unit: that unit sits near the top of
 * display order, and opening Dynamic there would hold the entire transcript
 * live (CLI-1400, adapted from PR 16849).
 */
function findActiveTailStartIndex(
  units: TranscriptRenderUnit[],
  activeItemIds: string[],
  activeItemIdSet: Set<string>
): number {
  const activeItemOrder = new Map(
    activeItemIds.map((activeItemId, index) => [activeItemId, index])
  );
  let earliestActiveItemOrder = Number.POSITIVE_INFINITY;
  let rankedStartIndex = -1;
  let firstStreamingStartIndex = -1;

  units.forEach((unit, unitIndex) => {
    if (!unitHasActiveSource(unit, activeItemIdSet)) {
      return;
    }
    // A unit awaiting earlier rows is active without any of its sourceIds
    // ranking in `activeItemIds`, so the tail must open at or before it
    // (CLI-1433 — committing a hoisted streaming proposal forces a
    // committed-insert reset later).
    if (unitAwaitsEarlierRows(unit)) {
      if (firstStreamingStartIndex === -1) {
        firstStreamingStartIndex = unitIndex;
      }
      return;
    }
    for (const sourceId of unit.sourceIds) {
      const sourceOrder = activeItemOrder.get(sourceId);
      if (sourceOrder !== undefined && sourceOrder < earliestActiveItemOrder) {
        earliestActiveItemOrder = sourceOrder;
        rankedStartIndex = unitIndex;
      }
    }
  });

  // Both constraints must hold: the tail opens no later than the unit holding
  // the chronologically earliest ranked active item, and no later than any
  // streaming-source unit.
  if (rankedStartIndex === -1) {
    return firstStreamingStartIndex;
  }
  if (firstStreamingStartIndex === -1) {
    return rankedStartIndex;
  }
  return Math.min(rankedStartIndex, firstStreamingStartIndex);
}

/**
 * Splits transcript units into append-only Static history and Dynamic live tail.
 * `activeItemIds` is the complete live boundary from `findLogicalBoundaryIndex`.
 */
export function deriveTranscriptCommitState({
  previousState,
  units,
  activeItemIds,
  baseStaticKey,
}: {
  previousState: TranscriptCommitState | undefined;
  units: TranscriptRenderUnit[];
  activeItemIds: string[];
  baseStaticKey: number | string;
}): TranscriptCommitState {
  const activeItemIdSet = new Set(activeItemIds);
  const currentUnitMatchKeys = new Set(units.map(getUnitMatchKey));
  const activeTailStartIndex = findActiveTailStartIndex(
    units,
    activeItemIds,
    activeItemIdSet
  );
  // `activeItemIds` opens the chronological Dynamic tail. The bypass below is
  // only for completed immutable units that happen to sit after that boundary.
  const committedPrefixUnits =
    activeTailStartIndex >= 0 ? units.slice(0, activeTailStartIndex) : units;
  const liveUnits =
    activeTailStartIndex >= 0 ? units.slice(activeTailStartIndex) : [];
  // Immutable completed units should reach the append-only Static ledger as
  // soon as they are stable, even when a later active source keeps Dynamic
  // open. Only a contiguous prefix of the live tail may bypass: committing a
  // unit past an uncommittable one would append it to Static ahead of older
  // rows that commit later, permanently misordering the ledger (CLI-1433).
  const activeTailBypassUnits: TranscriptRenderUnit[] = [];
  for (const unit of liveUnits) {
    if (!canCommitPastActiveTail(unit, activeItemIdSet)) {
      break;
    }
    activeTailBypassUnits.push(unit);
  }
  const committedUnits =
    activeTailBypassUnits.length > 0
      ? [...committedPrefixUnits, ...activeTailBypassUnits]
      : committedPrefixUnits;

  if (!previousState || previousState.baseStaticKey !== baseStaticKey) {
    const filteredLiveUnits = filterAlreadyCommittedUnits(
      liveUnits,
      committedUnits,
      currentUnitMatchKeys
    );
    return {
      baseStaticKey,
      epoch: 0,
      fullRerenderCount: previousState
        ? previousState.fullRerenderCount + 1
        : 0,
      committedUnits,
      liveUnits: filteredLiveUnits,
      staticRenderKey: `${baseStaticKey}:0`,
      resetReason: previousState ? 'base-key' : 'initial',
    };
  }

  // Ink <Static> is append-only: benign late units (a late after-hook, ID
  // churn) reach it as deltas. A candidate order the ledger cannot express (a
  // retracted segment, a unit landing before an already-printed one) remounts
  // instead of appending out of order; the owner clears the previous
  // transcript and replays on that notification. Rows that can still move
  // wait in Dynamic (see unitAwaitsEarlierRows) so this stays a safety net.
  const epochResetReason = shouldResetForRetractedSegment(
    previousState.committedUnits,
    currentUnitMatchKeys
  )
    ? ('retracted-segment' as const)
    : shouldResetForLateBeforeHook(previousState.committedUnits, committedUnits)
      ? ('late-before-hook' as const)
      : shouldResetForInsertedCommittedUnit(
            previousState.committedUnits,
            committedUnits
          )
        ? ('committed-insert' as const)
        : undefined;
  if (epochResetReason) {
    const nextEpoch = previousState.epoch + 1;
    const filteredLiveUnits = filterAlreadyCommittedUnits(
      liveUnits,
      committedUnits,
      currentUnitMatchKeys
    );
    return {
      ...previousState,
      epoch: nextEpoch,
      fullRerenderCount: previousState.fullRerenderCount + 1,
      committedUnits,
      liveUnits: filteredLiveUnits,
      staticRenderKey: `${baseStaticKey}:${nextEpoch}`,
      resetReason: epochResetReason,
    };
  }

  const nextCommittedUnits = appendNewCommittedUnits(
    previousState.committedUnits,
    committedUnits
  );
  const filteredLiveUnits = filterAlreadyCommittedUnits(
    liveUnits,
    nextCommittedUnits,
    currentUnitMatchKeys
  );

  return {
    ...previousState,
    committedUnits: nextCommittedUnits,
    liveUnits: filteredLiveUnits,
    staticRenderKey: `${baseStaticKey}:${previousState.epoch}`,
    resetReason: undefined,
  };
}

export function renderTranscriptUnit(
  unit: TranscriptRenderUnit,
  {
    contentWidth,
    headerWidth,
    showThinking,
    compact,
    permissionToolIds,
    pendingPermissionToolIds,
    renderRegion,
  }: {
    contentWidth: number;
    headerWidth?: number;
    showThinking?: boolean;
    compact?: boolean;
    permissionToolIds?: ReadonlySet<string>;
    pendingPermissionToolIds?: ReadonlySet<string>;
    renderRegion?: 'static' | 'dynamic';
  }
): React.JSX.Element | null {
  switch (unit.kind) {
    case 'header':
      return (
        <Box key={unit.unitId} flexDirection="column">
          <Header width={headerWidth ?? contentWidth + 6} />
        </Box>
      );

    case 'collapsed-group':
      return renderGroupedItem(unit.group, contentWidth, {
        showThinking,
        compact,
        permissionToolIds,
        pendingPermissionToolIds,
        renderRegion,
      });

    case 'associated-hooks':
      return (
        <AssociatedHooksSummary
          hooks={unit.associatedHooks}
          contentWidth={contentWidth}
        />
      );

    case 'item':
      return renderMessageItem(
        unit.item,
        contentWidth,
        `transcript-${unit.unitId}`,
        showThinking,
        {
          suppressProposalBody: unit.suppressProposalBody,
          associatedHooks: unit.associatedHooks,
          permissionToolIds,
          pendingPermissionToolIds,
          renderRegion,
        }
      );

    case 'proposal-body':
      // Proposal bodies render only via the Static pin. A blocked body waiting
      // in Dynamic (degraded earlier-turn tail, streaming source) must not
      // render there: taller-than-viewport dynamic output makes Ink clear and
      // repaint the whole terminal every frame. The proposal's item unit still
      // renders its header/title row in Dynamic.
      if (renderRegion === 'dynamic') {
        return null;
      }
      return (
        <Box key={unit.unitId} flexDirection="column" marginLeft={3}>
          <ProposalDisplay
            variant="mission"
            toolInput={unit.item.toolInput}
            contentWidth={contentWidth}
          />
        </Box>
      );

    default:
      return null;
  }
}
