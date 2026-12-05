import { Box } from 'ink';
import React from 'react';

import { ToolOutputDisplay } from '@factory/common/cli';
import { ToolExecutionLifecyclePhase } from '@factory/droid-sdk-core/protocol/droid';
import {
  TOOL_LLM_ID_ASK_USER,
  TOOL_LLM_ID_CONNECT_APP,
} from '@factory/droid-sdk-core/protocol/tools';
import { readSavedAskUserQuestions } from '@factory/utils/askUser';
import { getCompactionNoticeKey } from '@factory/utils/messages';
import {
  isConnectableSignInWall,
  USER_FACING_TOOL_NAMES,
} from '@factory/utils/toolCallGrouping';

import {
  AskUserContextMessage,
  claimAskUserContextImages,
} from '@/components/askUser/AskUserContext';
import { AssociatedHooksSummary } from '@/components/AssociatedHooksSummary';
import { Header } from '@/components/Header';
import {
  drawsHookSummary,
  getToolHookPlacement,
  shouldHideHookMessageFromChatView,
  shouldHideHookMessageFromUserViews,
} from '@/components/hookDisplayUtils';
import { ProposalDisplay } from '@/components/tools/special/ProposalDisplay';
import { RunLineRow, ToolSummaryRow } from '@/components/ToolSummaryRow';
import {
  HookEventName,
  HookExecutionStatus,
  MessageRole,
  MessageType,
} from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import {
  areSearchToolsRolledIntoExecute,
  getExecuteShellSearchDialect,
} from '@/services/ExecRuntimeConfigService';
import type {
  AssociatedHookExecution,
  AssociatedHooksByPlacement,
  CollapsedToolGroup,
  ToolExecution,
} from '@/types/types';
import {
  MAX_HELD_GROWING_UNITS,
  TOOL_SUMMARY_RUN_MAX_ITEMS,
} from '@/utils/constants';
import { isScriptOutputImagesMessage } from '@/utils/deriveCliMessages';
import { ToolSummaryMergeClass } from '@/utils/enums';
import { isInlineImagesEnabled } from '@/utils/inlineImageTransport';
import {
  assistantMarkdownText,
  claimMentionedImageKeys,
  mentionedImageKeys,
} from '@/utils/mentionedImages';
import {
  isEmptyAssistantMessage,
  isHiddenThinkingMessage,
  renderGroupedItem,
  renderMessageItem,
  renderTaskLaunchRow,
} from '@/utils/messageRenderers';
import {
  getHistoryMessageSourceId,
  getSystemNoticeKey,
} from '@/utils/messageUtils';
import { splitStreamingText } from '@/utils/streamingSegments';
import {
  groupConsecutiveReadTools,
  isCollapsedGroup,
} from '@/utils/toolGrouping';
import {
  buildToolRunRows,
  buildToolSummaryRows,
  getDisplayedToolRowCallIds,
  isToolSummaryRowEmpty,
  isToolSummaryThinking,
  mergeStepRows,
  ownRows,
  subtractPaidFromToolRow,
  subtractPaidFromToolRunRows,
} from '@/utils/toolOutputGrouping';
import {
  drawsNoTranscriptRow,
  isExitSpecModeProposalTool,
  isHiddenScriptLifecycleWrapperItem,
  isLiveHistoryMessageForTranscript,
  isLiveToolExecutionForTranscript,
  isLiveTranscriptItem,
  isToolExecution,
} from '@/utils/transcriptLiveness';
import type {
  ImageScope,
  MentionClaims,
  TranscriptAskUserContextUnit,
  TranscriptCommitState,
  TranscriptHeaderUnit,
  TranscriptItemUnit,
  TranscriptProposalBodyUnit,
  TranscriptRenderContext,
  TranscriptRenderUnit,
  ToolSummaryMergedRow,
  ToolSummaryRowSource,
} from '@/utils/types';

import type { ShellSearchDialect } from '@factory/utils/shell';

type ConversationUiItem = HistoryMessage | ToolExecution;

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

function filterTranscriptItems<T extends ConversationUiItem>(
  items: T[],
  isVisible: (item: T) => boolean
): T[] {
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
export function filterUserVisibleTranscriptItems<T extends ConversationUiItem>(
  items: T[]
): T[] {
  return filterTranscriptItems(
    items,
    (item) => !isHiddenHookMessageFromUserViews(item)
  );
}

function filterChatVisibleTranscriptItems(
  items: ConversationUiItem[],
  { showThinking, quietHooks }: { showThinking: boolean; quietHooks?: boolean }
): ConversationUiItem[] {
  return filterTranscriptItems(items, (item) => {
    if (isToolExecution(item)) return true;
    if (item.messageType === MessageType.HookExecution) {
      return quietHooks
        ? !shouldHideHookMessageFromUserViews(item)
        : !shouldHideHookMessageFromChatView(item);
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
export function collectAssociatedHooks(
  items: readonly ConversationUiItem[]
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

export function buildAssociatedHooksUnit(
  hooks: AssociatedHookExecution[] | undefined,
  sourceIds?: string[]
): TranscriptRenderUnit | undefined {
  if (!hooks || hooks.length === 0) {
    return undefined;
  }

  const hookIds = hooks.map((hook) => hook.id).join(',');
  return {
    kind: 'associated-hooks',
    unitId: `associated-hooks:${hookIds}`,
    sourceIds: sourceIds ?? hooks.map((hook) => hook.id),
    signature: `associated-hooks:${hookIds}`,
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
  if (isToolExecution(item)) return true;
  if (isScriptOutputImagesMessage(item)) return isInlineImagesEnabled();
  return !isEmptyAssistantMessage(item);
}

/** A remote image `claims` holds has not settled. */
export function awaitsMentionedImages(
  claims: MentionClaims | undefined
): boolean {
  if (!claims || claims.scope.kind !== 'remote') return false;
  const { scope } = claims;
  return claims.keys.some((key) => scope.read(key) === undefined);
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
    ...(awaitsMentionedImages(
      isToolExecution(item) ? undefined : item.mentionClaims
    ) && { awaitsImages: true }),
  };
}

/**
 * The contexts of an AskUser call's questions, one unit per question that has
 * one, in question order, as Droid's message right above the call's row; the
 * first opens it. Nothing prints while the input streams, so no question
 * still arriving is missed.
 */
export function buildAskUserContextUnits(
  call: ToolExecution,
  images: ImageScope | undefined
): TranscriptAskUserContextUnit[] {
  if (
    call.toolName !== TOOL_LLM_ID_ASK_USER ||
    call.executionPhase === ToolExecutionLifecyclePhase.StreamingInput
  ) {
    return [];
  }
  const questions = readSavedAskUserQuestions(call.toolInput);
  const opening = questions.findIndex((question) => question.context);
  // An image draws under the first question of its call that names it.
  const claimed = new Set<string>();
  return questions.flatMap((question, questionIndex) => {
    const unitId = `ask-user-context:${call.id}:${questionIndex}`;
    const mentionClaims = claimAskUserContextImages(
      question,
      images,
      claimed,
      unitId
    );
    if (!question.context) return [];
    return {
      kind: 'ask-user-context',
      unitId,
      sourceIds: [unitId],
      signature: unitId,
      item: call,
      question,
      opensMessage: questionIndex === opening,
      ...(mentionClaims && { mentionClaims }),
      ...(awaitsMentionedImages(mentionClaims) && { awaitsImages: true }),
    };
  });
}

/** Image keys already claimed, by the message whose rows share them. */
type MentionLedger = Map<string, Set<string>>;

/**
 * Stamps the image keys this row draws: those its text names that no earlier
 * row of the same message named, so a path named in several streamed
 * segments, or in text rows split by tool calls, draws once.
 */
function claimMentionedImages(
  ledger: MentionLedger,
  scope: ImageScope,
  owner: string,
  message: HistoryMessage
): HistoryMessage {
  const text = assistantMarkdownText(message);
  if (text === undefined) return message;
  const named = mentionedImageKeys(text, message.isStreaming === true, scope);
  if (named.length === 0) return message;
  const claimed = ledger.get(owner) ?? new Set<string>();
  ledger.set(owner, claimed);
  const mentionClaims = claimMentionedImageKeys(named, claimed, scope, owner);
  return mentionClaims ? { ...message, mentionClaims } : message;
}

/** The images `unit` draws from the files its text names. */
export function getUnitMentionClaims(
  unit: TranscriptRenderUnit
): MentionClaims | undefined {
  return unit.kind === 'ask-user-context'
    ? unit.mentionClaims
    : unit.kind === 'item' && !isToolExecution(unit.item)
      ? unit.item.mentionClaims
      : undefined;
}

/** Starts reading the remote images that `claims` hold. */
export function requestMentionedImages(
  claims: readonly (MentionClaims | undefined)[]
): void {
  for (const claim of claims) {
    if (claim?.scope.kind === 'remote') claim.scope.request(claim.keys);
  }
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
  cuts: readonly number[],
  claim: (message: HistoryMessage) => HistoryMessage
): TranscriptItemUnit[] {
  const { segments, remainder } = splitStreamingText(item.content, cuts);
  const units: TranscriptItemUnit[] = [];
  segments.forEach((text, index) => {
    const segmentId = `${item.id}#seg${index}`;
    const unit = buildItemUnit(
      claim(
        buildSegmentMessage(
          item,
          text,
          index === 0 ? 'first' : 'continuation',
          `#seg${index}`,
          false
        )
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
    claim(
      buildSegmentMessage(
        item,
        remainder,
        segments.length === 0 ? 'first' : 'continuation',
        '#tail',
        item.isStreaming === true
      )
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
  // A context is drawn above its own call's row, so it moves with the call.
  if (unit.kind === 'ask-user-context') {
    return isSameDefinedBatch(proposal, unit.item);
  }
  if (unit.kind === 'collapsed-group') {
    // Grouping is by tool type + adjacency, not batch; only a homogeneous
    // same-batch group is provably gated by this proposal's approval.
    return unit.group.tools.every((tool) => isSameDefinedBatch(proposal, tool));
  }
  if (unit.kind === 'summary-group' || unit.kind === 'run-line') {
    return unit.items.every(
      (item) => isToolExecution(item) && isSameDefinedBatch(proposal, item)
    );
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

/**
 * A ConnectApp call with no `app` only lists connectable apps. Its full row
 * names none of them, so it folds to a row that opens to the listing.
 */
function isConnectAppListing(tool: ToolExecution): boolean {
  const { app } = tool.toolInput;
  return (
    tool.toolName === TOOL_LLM_ID_CONNECT_APP &&
    (typeof app !== 'string' || app.trim() === '')
  );
}

/**
 * Calls the user acts on or receives output from keep their full rows in
 * every tool output mode, as on desktop.
 */
export function keepsFullTranscriptRow(tool: ToolExecution): boolean {
  return (
    (USER_FACING_TOOL_NAMES.has(tool.toolName) && !isConnectAppListing(tool)) ||
    isConnectableSignInWall({
      name: tool.toolName,
      isError: tool.isError,
      result: tool.result,
    })
  );
}

/**
 * Whether an item folds into Concise or Minimal tool rows. Tools pinned for
 * approval keep their full rows too, as {@link keepsFullTranscriptRow} do.
 */
function isSummaryRunItem(
  item: ConversationUiItem,
  staticToolIds: ReadonlySet<string> | undefined
): boolean {
  if (!isToolExecution(item)) {
    return isToolSummaryThinking(item);
  }
  return !keepsFullTranscriptRow(item) && staticToolIds?.has(item.id) !== true;
}

function buildGrowingRowStateKey(
  items: readonly ConversationUiItem[],
  hooks: readonly AssociatedHookExecution[]
): string {
  const states = items.map((item) =>
    isToolExecution(item)
      ? `${item.id}=${item.status}${item.isError ? ':error' : ''}`
      : item.id
  );
  const hookIds = hooks.map((hook) => hook.id).join(',');
  return `${states.join(',')}${hookIds ? `|hooks:${hookIds}` : ''}`;
}

/** The ids, hooks and state a growing row is matched and committed by. */
function collectGrowingRowSources(
  items: readonly ConversationUiItem[],
  hooksByToolId: Map<string, AssociatedHooksByPlacement>
): {
  sourceIds: string[];
  hooks: AssociatedHookExecution[];
  stateKey: string;
} {
  const sourceIds: string[] = [];
  const hooks: AssociatedHookExecution[] = [];
  for (const item of items) {
    if (!isToolExecution(item)) {
      sourceIds.push(item.id);
      continue;
    }
    const itemHooks = getHooksForTool(item.id, hooksByToolId);
    sourceIds.push(...getSourceIdsForAssociatedTool(item.id, itemHooks));
    // Like the full view, a failed call that draws no row shows no hooks.
    if (!item.isError || !drawsNoTranscriptRow(item.toolName)) {
      hooks.push(...flattenAssociatedHooks(itemHooks));
    }
  }
  return {
    sourceIds,
    hooks,
    stateKey: buildGrowingRowStateKey(items, hooks),
  };
}

/** The id of the row the folds by kind make of the items `first` leads. */
const summaryUnitId = (first: { id: string }) => `summary:${first.id}`;

function buildSummaryGroupUnit(
  source: ToolSummaryRowSource,
  hooksByToolId: Map<string, AssociatedHooksByPlacement>,
  previousUnit: TranscriptRenderUnit | undefined
): TranscriptRenderUnit | undefined {
  const firstItem = source.items[0];
  if (!firstItem) {
    return undefined;
  }
  const { sourceIds, hooks, stateKey } = collectGrowingRowSources(
    source.items,
    hooksByToolId
  );
  const joinsPreviousRow =
    previousUnit?.kind === 'summary-group' &&
    !isToolSummaryRowEmpty(previousUnit.row);
  return {
    kind: 'summary-group',
    unitId: summaryUnitId(firstItem),
    sourceIds,
    signature: `summary-group:${source.row.kind}${
      joinsPreviousRow ? ':joined' : ''
    }:${stateKey}`,
    items: source.items,
    associatedHooks: hooks,
    mergedRows: source.mergedRows,
    row: source.row,
    ...(joinsPreviousRow && { joinsPreviousRow: true }),
  };
}

/**
 * Whether a growing row waits with the one after it: a later call can still
 * fold across their boundary when every row the second stands for is of the
 * class the first ends with.
 */
function waitsWithNextRow(
  mergedRows: readonly ToolSummaryMergedRow[],
  nextMergedRows: readonly ToolSummaryMergedRow[]
): boolean {
  const boundaryClass = mergedRows.at(-1)?.mergeClass;
  return nextMergedRows.every(({ mergeClass }) => mergeClass === boundaryClass);
}

/**
 * The hook summaries of Concise run calls that draw no row (TodoWrite), keyed
 * by where the row each goes before starts, or by undefined in a run that
 * draws no row. The rows are those `sources` stand for, before any Script
 * step merges them. A summary goes before the latest that starts at or
 * before its call and before those of its class above it, so it never
 * splits rows that are held live together. A call a hook ran on has a place
 * whether or not chat draws that hook.
 */
function placeRowlessCallHooks(
  run: readonly ConversationUiItem[],
  sources: readonly ToolSummaryRowSource[],
  hookedToolIds: ReadonlySet<string>,
  hooksByToolId: Map<string, AssociatedHooksByPlacement>
): Map<string | undefined, TranscriptRenderUnit[]> {
  const placed = new Map<string | undefined, TranscriptRenderUnit[]>();
  if (
    !run.some(
      (item) => isToolExecution(item) && drawsNoTranscriptRow(item.toolName)
    )
  ) {
    return placed;
  }
  const runIndexById = new Map(run.map((item, index) => [item.id, index]));
  const rows = sources.flatMap((source) =>
    source.mergedRows.map(({ mergeClass, startId }) => ({
      mergeClass,
      startId,
      start: runIndexById.get(startId) ?? 0,
    }))
  );
  const rowItemIds = new Set(
    sources.flatMap((source) => source.items.map((item) => item.id))
  );
  run.forEach((item, index) => {
    if (
      !isToolExecution(item) ||
      rowItemIds.has(item.id) ||
      !drawsNoTranscriptRow(item.toolName)
    ) {
      return;
    }
    if (!hookedToolIds.has(item.id)) {
      return;
    }
    let row = Math.max(
      0,
      rows.findLastIndex(({ start }) => start <= index)
    );
    while (row > 0 && rows[row - 1]!.mergeClass === rows[row]!.mergeClass) {
      row -= 1;
    }
    const startId = rows[row]?.startId;
    const atRow = placed.get(startId) ?? [];
    placed.set(startId, atRow);
    // Like the full view, a failed call shows no hooks. It keeps its place:
    // the rows around it may have printed apart while it ran.
    if (item.isError) {
      return;
    }
    const itemHooks = getHooksForTool(item.id, hooksByToolId);
    // The call is a source too: its failure drops this unit, so the unit must
    // not commit while the call runs (a PreToolUse row settles first).
    const unit = buildAssociatedHooksUnit(
      flattenAssociatedHooks(itemHooks),
      getSourceIdsForAssociatedTool(item.id, itemHooks)
    );
    if (unit) {
      atRow.push(unit);
    }
  });
  return placed;
}

/** One Minimal line for a run of tool calls (and shown thinking). */
function buildRunLineUnit(
  run: ConversationUiItem[],
  hooksByToolId: Map<string, AssociatedHooksByPlacement>,
  searchToolsInExecute: boolean,
  shellSearchDialect: ShellSearchDialect
): TranscriptRenderUnit | undefined {
  const firstItem = run[0];
  if (!firstItem) {
    return undefined;
  }
  const { sourceIds, hooks, stateKey } = collectGrowingRowSources(
    run,
    hooksByToolId
  );
  return {
    kind: 'run-line',
    unitId: `run:${firstItem.id}`,
    sourceIds,
    signature: `run-line:${stateKey}`,
    items: run,
    associatedHooks: hooks,
    mergedRows: [
      { mergeClass: ToolSummaryMergeClass.Run, startId: firstItem.id },
    ],
    runRows: buildToolRunRows(run, searchToolsInExecute, shellSearchDialect),
  };
}

/** The hook rows a unit draws. */
function getDrawnHookIds(unit: TranscriptRenderUnit): string[] {
  switch (unit.kind) {
    case 'item':
      if (isToolExecution(unit.item)) {
        return flattenAssociatedHooks(unit.associatedHooks).map(
          (hook) => hook.id
        );
      }
      return unit.item.messageType === MessageType.HookExecution
        ? [unit.item.id]
        : [];
    case 'collapsed-group':
      return flattenAssociatedHooks(unit.group.associatedHooks).map(
        (hook) => hook.id
      );
    case 'associated-hooks':
    case 'summary-group':
    case 'run-line':
      return unit.associatedHooks.map((hook) => hook.id);
    default:
      return [];
  }
}

/** Leaves out each notice that repeats the error of a hook row the plan draws. */
function withoutHookErrorRepeats(
  units: TranscriptRenderUnit[]
): TranscriptRenderUnit[] {
  const linkedHookRowId = (unit: TranscriptRenderUnit) =>
    unit.kind === 'item' && !isToolExecution(unit.item)
      ? unit.item.hookRowId
      : undefined;
  if (!units.some((unit) => linkedHookRowId(unit) !== undefined)) {
    return units;
  }
  const drawnIds = new Set(units.flatMap(getDrawnHookIds));
  return units.filter((unit) => {
    const hookRowId = linkedHookRowId(unit);
    return hookRowId === undefined || !drawnIds.has(hookRowId);
  });
}

function getVisibleTranscriptItems(
  items: ConversationUiItem[],
  view: TranscriptRenderContext['view']
): ConversationUiItem[] {
  return view.kind === 'chat'
    ? filterChatVisibleTranscriptItems(items, view)
    : filterUserVisibleTranscriptItems(items);
}

function buildMessageRenderUnits(
  message: HistoryMessage,
  context: Pick<TranscriptRenderContext, 'images' | 'streamingCuts'>,
  mentionLedger?: MentionLedger
): TranscriptRenderUnit[] {
  // Taken before the streaming split: segments get ids of their own.
  const owner = getHistoryMessageSourceId(message);
  const claim = (claimed: HistoryMessage) =>
    context.images && mentionLedger
      ? claimMentionedImages(mentionLedger, context.images, owner, claimed)
      : claimed;
  const cuts = context.streamingCuts?.get(message.id);
  if (cuts && cuts.length > 0) {
    return buildStreamingSegmentUnits(message, cuts, claim);
  }
  const itemUnit = buildItemUnit(claim(message));
  return itemUnit ? [itemUnit] : [];
}

function buildVisibleTranscriptRenderUnits(
  userVisibleItems: ConversationUiItem[],
  hookedToolIds: ReadonlySet<string>,
  context: TranscriptRenderContext & { shellSearchDialect: ShellSearchDialect },
  printedUnits: readonly TranscriptRenderUnit[]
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

  const concise =
    context.toolOutputMode === ToolOutputDisplay.Concise &&
    context.view.kind === 'chat';
  const minimal =
    context.toolOutputMode === ToolOutputDisplay.Minimal &&
    context.view.kind === 'chat';
  const scriptRows = context.scriptRows !== false;
  // What mergeStepRows keeps apart; only Concise with Script rows runs it.
  const apartToolIds =
    concise && scriptRows
      ? new Set([
          ...hookedToolIds,
          ...printedUnits.flatMap((unit) => unit.sourceIds),
        ])
      : undefined;
  const searchToolsInExecute =
    context.view.kind === 'chat' &&
    (concise || minimal || context.reskin) &&
    areSearchToolsRolledIntoExecute();
  const groupedItems =
    concise || minimal
      ? renderedItems
      : context.reskin
        ? groupConsecutiveReadTools(renderedItems, false, {
            collapseSingletonGroups: context.reskin,
            normalizeExecuteSearches: searchToolsInExecute,
            shellSearchDialect: context.shellSearchDialect,
          })
        : renderedItems;
  const units: TranscriptRenderUnit[] = [];
  const mentionLedger: MentionLedger = new Map();

  if (context.includeHeader !== false) {
    units.push(HEADER_UNIT);
  }

  const pushMessageUnits = (message: HistoryMessage): void => {
    units.push(...buildMessageRenderUnits(message, context, mentionLedger));
  };

  let summaryRun: ConversationUiItem[] = [];
  const pushSummaryRun = (run: ConversationUiItem[]): void => {
    if (minimal) {
      const unit = buildRunLineUnit(
        run,
        associatedHooks.byToolId,
        searchToolsInExecute,
        context.shellSearchDialect
      );
      if (unit) {
        units.push(unit);
      }
      return;
    }
    const rows = buildToolSummaryRows(run, searchToolsInExecute, {
      scriptSites: scriptRows,
      shellSearchDialect: context.shellSearchDialect,
    });
    const rowlessCallHooks = placeRowlessCallHooks(
      run,
      rows,
      hookedToolIds,
      associatedHooks.byToolId
    );
    for (const source of apartToolIds
      ? mergeStepRows(rows, apartToolIds, rowlessCallHooks)
      : rows) {
      for (const { startId } of source.mergedRows) {
        units.push(...(rowlessCallHooks.get(startId) ?? []));
      }
      if (source.row.kind === 'thinking') {
        source.row.messages.forEach(pushMessageUnits);
        continue;
      }
      const unit = buildSummaryGroupUnit(
        source,
        associatedHooks.byToolId,
        units.at(-1)
      );
      if (unit) {
        units.push(unit);
      }
    }
    units.push(...(rowlessCallHooks.get(undefined) ?? []));
  };
  const flushSummaryRun = (): void => {
    for (
      let start = 0;
      start < summaryRun.length;
      start += TOOL_SUMMARY_RUN_MAX_ITEMS
    ) {
      pushSummaryRun(
        summaryRun.slice(start, start + TOOL_SUMMARY_RUN_MAX_ITEMS)
      );
    }
    summaryRun = [];
  };

  for (const groupedItem of groupedItems) {
    if (
      (concise || minimal) &&
      !isCollapsedGroup(groupedItem) &&
      isSummaryRunItem(groupedItem, context.staticToolIds)
    ) {
      summaryRun.push(groupedItem);
      continue;
    }
    flushSummaryRun();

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
      units.push(...buildAskUserContextUnits(groupedItem, context.images));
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
        // Like the summary views, a failed call that draws no chat row shows
        // none of its hooks; the detailed view draws every call.
        associatedHooks:
          context.view.kind === 'chat' &&
          groupedItem.isError &&
          drawsNoTranscriptRow(groupedItem.toolName)
            ? undefined
            : getHooksForTool(groupedItem.id, associatedHooks.byToolId),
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

    pushMessageUnits(groupedItem);
  }
  flushSummaryRun();

  const planned = hoistProposalUnitsBeforeSameBatchSiblings(units);
  return context.hookRowsShown ? withoutHookErrorRepeats(planned) : planned;
}

/**
 * The rows `items` draw. `printedUnits` are the rows the screen this plan is
 * drawn on holds: a call in one joins no step's or call site's row, so the
 * rows drawn after it leave it as it printed.
 */
export function buildTranscriptRenderUnits(
  items: ConversationUiItem[],
  context: TranscriptRenderContext,
  printedUnits: readonly TranscriptRenderUnit[] = []
): TranscriptRenderUnit[] {
  const userVisibleItems = getVisibleTranscriptItems(items, context.view);
  // Read before the chat view hides a hook that suppressed its output: a
  // call a hook ran on is one from that hook's start, whatever it draws.
  const hookedToolIds = new Set(
    items
      .filter(isToolAssociatedHook)
      .map((hook) => hook.hookToolCallId as string)
  );
  return buildVisibleTranscriptRenderUnits(
    userVisibleItems,
    hookedToolIds,
    {
      ...context,
      shellSearchDialect:
        context.shellSearchDialect ?? getExecuteShellSearchDialect(),
    },
    printedUnits
  );
}

function getUnitMatchKey(unit: TranscriptRenderUnit): string {
  return `${unit.unitId}::${unit.signature}`;
}

function getUnitCompactionKey(unit: TranscriptRenderUnit): string | undefined {
  // Read from the message: every row of a notice marks its one compaction.
  return unit.kind === 'item' && !isToolExecution(unit.item)
    ? getCompactionNoticeKey(getHistoryMessageSourceId(unit.item))
    : undefined;
}

function getUnitDisplayFingerprint(
  unit: TranscriptRenderUnit
): string | undefined {
  if (unit.kind === 'header') {
    return 'header';
  }

  if (unit.kind === 'item' && !isToolExecution(unit.item)) {
    // Every compaction notice has the same text, so only its compaction tells
    // one apart from an earlier notice the cutoff has since hidden.
    const compactionNoticeKey = getUnitCompactionKey(unit);
    if (compactionNoticeKey) {
      return `compaction:${compactionNoticeKey}`;
    }
    // A notice is told apart by its kind, so a later one whose wording
    // matches one that left the transcript still shows.
    const systemNoticeKey = getSystemNoticeKey(
      getHistoryMessageSourceId(unit.item)
    );
    if (systemNoticeKey) {
      return `notice:${systemNoticeKey}`;
    }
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

export function isGrowingGroupUnit(
  unit: TranscriptRenderUnit
): unit is Extract<
  TranscriptRenderUnit,
  { kind: 'summary-group' | 'run-line' }
> {
  return unit.kind === 'summary-group' || unit.kind === 'run-line';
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

  if (
    unit.kind === 'proposal-body' ||
    unit.kind === 'ask-user-context' ||
    unit.kind === 'task-launch'
  ) {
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

  if (isGrowingGroupUnit(unit)) {
    if (remainingSourceIds.length === unit.sourceIds.length) {
      return unit;
    }
    // Hooks that arrive after the whole row printed (a background Task's
    // SubagentStop) print on their own, as an item's late hooks do.
    if (unit.items.every((item) => committedSourceIds.has(item.id))) {
      return buildAssociatedHooksUnit(
        unit.associatedHooks.filter((hook) => !committedSourceIds.has(hook.id))
      );
    }
    // A growing row prints whole or not at all: printing only its new calls
    // would split one row in two. A committed row that grew replays instead
    // (see shouldResetForGrownGroup).
    return undefined;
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

/**
 * Reduces a partly-committed growing unit to its unpaid calls and hooks after
 * full-plan grouping, adjacency, proposal hoisting, and hook-error
 * deduplication have already been decided.
 */
function trimCommittedGrowingUnit(
  unit: TranscriptRenderUnit,
  committedSourceIds: ReadonlySet<string>,
  context: TranscriptRenderContext
): TranscriptRenderUnit[] {
  if (
    !isGrowingGroupUnit(unit) ||
    !unit.sourceIds.some((sourceId) => committedSourceIds.has(sourceId))
  ) {
    return [unit];
  }

  const remainingHooks = unit.associatedHooks.filter(
    (hook) => !committedSourceIds.has(hook.id)
  );

  if (unit.kind === 'run-line') {
    const remainingRunRows = subtractPaidFromToolRunRows(
      unit.runRows,
      committedSourceIds
    );
    const drawsRun = remainingRunRows.some(
      (row) => row.kind !== 'thinking' && !isToolSummaryRowEmpty(row)
    );
    if (!drawsRun) {
      const hooksUnit = drawsHookSummary(remainingHooks, context.hookRowsShown)
        ? buildAssociatedHooksUnit(remainingHooks)
        : undefined;
      return hooksUnit ? [hooksUnit] : [];
    }
    const remainingItems = unit.items.filter(
      (item) => !committedSourceIds.has(item.id)
    );
    const firstItem = remainingItems[0];
    if (!firstItem) {
      return [];
    }
    return [
      {
        kind: 'run-line',
        unitId: `run:${firstItem.id}`,
        sourceIds: [
          ...remainingItems.map((item) => item.id),
          ...remainingHooks.map((hook) => hook.id),
        ],
        signature: `run-line:${buildGrowingRowStateKey(remainingItems, remainingHooks)}`,
        items: remainingItems,
        associatedHooks: remainingHooks,
        mergedRows: [
          { mergeClass: ToolSummaryMergeClass.Run, startId: firstItem.id },
        ],
        runRows: remainingRunRows,
      },
    ];
  }

  const residualSources = subtractPaidFromToolRow(
    unit.row,
    unit.items,
    committedSourceIds
  );
  const ownerByToolId = new Map<string, number>();
  let firstSummaryIndex = -1;
  residualSources.forEach((source, index) => {
    if (source.row.kind === 'thinking') {
      return;
    }
    if (firstSummaryIndex < 0) {
      firstSummaryIndex = index;
    }
    for (const item of source.items) {
      if (isToolExecution(item)) {
        ownerByToolId.set(item.id, index);
      }
    }
  });

  const hooksByRow = new Map<number, AssociatedHookExecution[]>();
  const standaloneHooks: AssociatedHookExecution[] = [];
  for (const hook of remainingHooks) {
    const target = ownerByToolId.get(hook.hookToolCallId) ?? firstSummaryIndex;
    if (target >= 0) {
      const list = hooksByRow.get(target) ?? [];
      list.push(hook);
      hooksByRow.set(target, list);
    } else {
      standaloneHooks.push(hook);
    }
  }

  const residualUnits: TranscriptRenderUnit[] = [];
  if (drawsHookSummary(standaloneHooks, context.hookRowsShown)) {
    const hooksUnit = buildAssociatedHooksUnit(standaloneHooks);
    if (hooksUnit) {
      residualUnits.push(hooksUnit);
    }
  }

  residualSources.forEach((source, index) => {
    if (source.row.kind === 'thinking') {
      for (const message of source.row.messages) {
        residualUnits.push(...buildMessageRenderUnits(message, context));
      }
      return;
    }
    const rowHooks = hooksByRow.get(index) ?? [];
    if (
      isToolSummaryRowEmpty(source.row) &&
      !drawsHookSummary(rowHooks, context.hookRowsShown)
    ) {
      return;
    }
    const firstItem = source.items[0];
    if (!firstItem) {
      return;
    }
    const previous = residualUnits.at(-1);
    const joinsPreviousRow =
      previous === undefined
        ? unit.joinsPreviousRow === true
        : previous.kind === 'summary-group' &&
          !isToolSummaryRowEmpty(previous.row);
    residualUnits.push({
      kind: 'summary-group',
      unitId: summaryUnitId(firstItem),
      sourceIds: [
        ...source.items.map((item) => item.id),
        ...rowHooks.map((hook) => hook.id),
      ],
      signature: `summary-group:${source.row.kind}${
        joinsPreviousRow ? ':joined' : ''
      }:${buildGrowingRowStateKey(source.items, rowHooks)}`,
      items: source.items,
      associatedHooks: rowHooks,
      mergedRows: source.mergedRows,
      row: source.row,
      ...(joinsPreviousRow && { joinsPreviousRow: true }),
    });
  });

  return residualUnits;
}

/**
 * The rows of `items` a transcript that `committed` rows to the main screen
 * doesn't hold there yet, planned through the full builder first (so spacing,
 * proposal hoisting, and hook-error deduplication see the complete history),
 * then reduced to unprinted calls and hooks for partly-committed growing rows.
 */
export function buildUncommittedTranscriptRenderUnits(
  items: ConversationUiItem[],
  context: TranscriptRenderContext,
  committed: readonly TranscriptRenderUnit[]
): TranscriptRenderUnit[] {
  const fullUnits = buildTranscriptRenderUnits(items, context);
  if (committed.length === 0) {
    return fullUnits;
  }
  const visibleItems = getVisibleTranscriptItems(items, context.view);
  const committedSourceIds = getCommittedSourceIds([...committed]);
  const paidSourceIds = new Set(committedSourceIds);
  if (context.streamingCuts && context.streamingCuts.size > 0) {
    for (const item of visibleItems) {
      if (
        !isToolExecution(item) &&
        !paidSourceIds.has(item.id) &&
        (context.streamingCuts.get(item.id)?.length ?? 0) > 0
      ) {
        const messageUnits = buildMessageRenderUnits(item, context);
        if (
          messageUnits.length > 0 &&
          messageUnits.every(
            (unit) =>
              unit.sourceIds.length > 0 &&
              unit.sourceIds.every((id) => committedSourceIds.has(id))
          )
        ) {
          paidSourceIds.add(item.id);
        }
      }
    }
  }
  const units = fullUnits.flatMap((unit) =>
    trimCommittedGrowingUnit(unit, paidSourceIds, context)
  );

  const currentUnitMatchKeys = new Set(fullUnits.map(getUnitMatchKey));
  const presentSourceIds = new Set([
    ...visibleItems.map((item) => item.id),
    ...fullUnits.flatMap((unit) => unit.sourceIds),
  ]);
  const isSourceIdStillPresent = (id: string): boolean => {
    if (presentSourceIds.has(id)) {
      return true;
    }
    const match = /^(.+)#(seg(\d+)|tail)$/.exec(id);
    if (!match) {
      return false;
    }
    const baseId = match[1]!;
    const cutCount = context.streamingCuts?.get(baseId)?.length ?? 0;
    const segIndex = match[3] !== undefined ? Number(match[3]) : 0;
    return presentSourceIds.has(baseId) && cutCount > segIndex;
  };
  // A held unit whose source items are still present in the current transcript
  // (e.g. a thought printed in Expanded and folded into a Concise run, or a
  // streamed segment whose cut still survives) did not undergo ID churn and
  // must not alias a later identical unit.
  for (const unit of committed) {
    if (
      unit.sourceIds.length > 0 &&
      unit.sourceIds.every(isSourceIdStillPresent)
    ) {
      currentUnitMatchKeys.add(getUnitMatchKey(unit));
    }
  }
  // Held rows that left the units changed IDs, unless a compaction since
  // took them away; then a row repeating one's text is new, so none of them
  // stands in for a current row.
  const heldCompactions = new Set(committed.map(getUnitCompactionKey));
  if (
    fullUnits.some((unit) => {
      const key = getUnitCompactionKey(unit);
      return key !== undefined && !heldCompactions.has(key);
    })
  ) {
    for (const unit of committed) {
      currentUnitMatchKeys.add(getUnitMatchKey(unit));
    }
  }

  return filterAlreadyCommittedUnits(
    units,
    [...committed],
    currentUnitMatchKeys
  );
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

/** The id of the row sealed at the call of a Script Task the conversation has passed. */
function getTaskLaunchId(taskId: string): string {
  return `task-launch:${taskId}`;
}

/**
 * The rows a unit stands for, as the units the folds by kind make
 * of them: each one's id and the ids of its items. A step's or call site's
 * row stands for the rows it merged; any other growing row for itself.
 */
function getStoodForRows(unit: TranscriptRenderUnit): [string, string[]][] {
  if (!isGrowingGroupUnit(unit)) {
    return [];
  }
  const own = unit.kind === 'summary-group' ? ownRows(unit.row) : [];
  if (own.length === 0) {
    return [[unit.unitId, unit.items.map((item) => item.id)]];
  }
  return own.map(({ items }) => [
    summaryUnitId(items[0]!),
    items.map((item) => item.id),
  ]);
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
  // where an append-only delta suffices. A printed step's or call site's row
  // also answers, in their order, for the rows it merged: its calls draw as
  // those rows now.
  const previousIndexByUnitId = new Map(
    previousCommittedUnits
      .flatMap((unit) => [
        unit.unitId,
        ...getStoodForRows(unit).map(([rowId]) => rowId),
      ])
      .map((id, index) => [id, index] as const)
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
    // A sealed Task's card lands where the ledger ends, and the ledger is
    // the only record of that place: the plan keeps the card at its call,
    // where a redraw draws it. Its launch row in the ledger says it was sealed.
    if (
      previousIndex !== undefined &&
      unit.kind === 'item' &&
      previousIndexByUnitId.has(getTaskLaunchId(unit.item.id))
    ) {
      continue;
    }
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
 * A tool call that has not printed above an item in a growing row that has
 * (whether committed or held live). Appending would print the call under the
 * other or, where the two fold into one growing row, drop it altogether, so
 * the ledger replays instead.
 */
function shouldResetForCallAbovePrintedCall(
  previousCommittedUnits: TranscriptRenderUnit[],
  settledUnits: readonly TranscriptRenderUnit[],
  hookRowsShown: boolean
): boolean {
  const printedIds = getCommittedSourceIds(previousCommittedUnits);
  let sawUnprinted = false;
  for (const unit of settledUnits) {
    if (!isGrowingGroupUnit(unit)) {
      continue;
    }
    const displayedToolIds = new Set(
      unit.kind === 'run-line'
        ? unit.runRows.flatMap(getDisplayedToolRowCallIds)
        : getDisplayedToolRowCallIds(unit.row)
    );
    const unprintedHooksByToolId = new Map<string, AssociatedHookExecution[]>();
    for (const hook of unit.associatedHooks) {
      if (!printedIds.has(hook.id)) {
        const list = unprintedHooksByToolId.get(hook.hookToolCallId) ?? [];
        list.push(hook);
        unprintedHooksByToolId.set(hook.hookToolCallId, list);
      }
    }
    for (const item of unit.items) {
      if (printedIds.has(item.id)) {
        if (sawUnprinted) {
          return true;
        }
      } else if (
        isToolExecution(item) &&
        (displayedToolIds.has(item.id) ||
          drawsHookSummary(unprintedHooksByToolId.get(item.id), hookRowsShown))
      ) {
        sawUnprinted = true;
      }
    }
  }
  return false;
}

/**
 * A growing row commits only once it cannot grow, so a committed one that
 * gains a call means the commit rule missed a case. Static rows never
 * re-render, and printing only the new calls would split the row, so the
 * ledger replays with the whole row instead. The live tail is checked too: a row the hold cap committed can regroup into the held row (a
 * thinking block joining two groups), which then must not stay hidden until
 * it commits.
 */
function shouldResetForGrownGroup(
  previousCommittedUnits: TranscriptRenderUnit[],
  nextCommittedUnits: readonly TranscriptRenderUnit[],
  nextLiveUnits: readonly TranscriptRenderUnit[]
): boolean {
  const printedItemIds = new Map(
    previousCommittedUnits
      .flatMap(getStoodForRows)
      .map(([rowId, itemIds]) => [rowId, new Set(itemIds)] as const)
  );
  if (printedItemIds.size === 0) {
    return false;
  }
  const hasGrown = (unit: TranscriptRenderUnit): boolean =>
    getStoodForRows(unit).some(([rowId, itemIds]) => {
      const printed = printedItemIds.get(rowId);
      return printed !== undefined && itemIds.some((id) => !printed.has(id));
    });
  return nextCommittedUnits.some(hasGrown) || nextLiveUnits.some(hasGrown);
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

function getHiddenThroughMessageId(
  unit: TranscriptRenderUnit | undefined
): string | undefined {
  return unit?.kind === 'item' && !isToolExecution(unit.item)
    ? unit.item.hiddenThroughMessageId
    : undefined;
}

/**
 * The hidden-history row stands for everything above its session's boundary
 * and reads the same wherever that boundary is. The ledger shows the incoming
 * transcript only while it holds that row at the transcript's index and for
 * the transcript's boundary. At another index, the rows printed above it are
 * not the transcript's (a first row appended under the turn it hides); for
 * another boundary, the rows printed below it are not, even while a pending
 * call holds every later row in Dynamic. Static can remove neither.
 * `appendedUnits` is the ledger as appending would leave it. Both rows are
 * one session's (see `deriveTranscriptCommitState`).
 */
function shouldResetForHiddenBoundary(
  appendedUnits: TranscriptRenderUnit[],
  nextCommittedUnits: TranscriptRenderUnit[]
): boolean {
  const index = nextCommittedUnits.findIndex(
    (unit) => getHiddenThroughMessageId(unit) !== undefined
  );
  return (
    index !== -1 &&
    getHiddenThroughMessageId(appendedUnits[index]) !==
      getHiddenThroughMessageId(nextCommittedUnits[index])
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
    case 'ask-user-context':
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

    case 'summary-group':
    case 'run-line':
      return (
        unit.items.some(isLiveTranscriptItem) ||
        hasExecutingAssociatedHook(unit.associatedHooks)
      );

    case 'task-launch':
      return false;

    default: {
      const _exhaustive: never = unit;
      return false;
    }
  }
}

function unitAwaitsImages(unit: TranscriptRenderUnit): boolean {
  return (
    (unit.kind === 'item' || unit.kind === 'ask-user-context') &&
    unit.awaitsImages === true
  );
}

/**
 * Seals the Script Tasks `sealedToolIds` names (see
 * `findSealedScriptTaskIds`): a launch row stands at the Task's call and
 * commits like any settled row, and the Task's card is withheld from the
 * transcript, drawn nowhere, until the frame it has settled, when it lands
 * where scrollback ends (see `deriveTranscriptCommitState`). A card
 * `printed` holds is never withheld; one it does not hold is withheld once
 * `printed` holds its launch row, or while its Task runs past the live
 * boundary (its id is not among `activeItemIds`): a boundary at or before
 * the card lets no row after it commit, so it stays at its call. With no
 * `printed`, as on a redraw or a reset, only the card of a Task that runs
 * past the boundary is withheld: any other draws at its call.
 *
 * The hook rows the card draws above its call stay at the call: the launch
 * row draws them, and the card lands without them. A Task is not sealed
 * while one of them executes (see `findSealedScriptTaskIds`), so none does
 * when its launch row first prints. A hook that comes after the launch row
 * printed stays with the card, as the hooks that run when the Task ends
 * do: scrollback cannot repaint the launch row.
 */
function sealTaskCards(
  units: TranscriptRenderUnit[],
  sealedToolIds: ReadonlySet<string> | undefined,
  printed: readonly TranscriptRenderUnit[] | undefined,
  activeItemIds: ReadonlySet<string>
): { units: TranscriptRenderUnit[]; cards: TranscriptRenderUnit[] } {
  if (!sealedToolIds?.size) {
    return { units, cards: [] };
  }
  const printedIds = new Set(printed?.flatMap((unit) => unit.sourceIds));
  const printedLaunches = new Map(
    printed?.flatMap((unit) =>
      unit.kind === 'task-launch' ? [[unit.task.id, unit] as const] : []
    )
  );
  const kept: TranscriptRenderUnit[] = [];
  const cards: TranscriptRenderUnit[] = [];
  for (const unit of units) {
    if (
      unit.kind !== 'item' ||
      !isToolExecution(unit.item) ||
      !sealedToolIds.has(unit.item.id)
    ) {
      kept.push(unit);
      continue;
    }
    const task = unit.item;
    const printedLaunch = printedLaunches.get(task.id);
    const landed = printedIds.has(task.id);
    if (
      !printedLaunch &&
      (landed ||
        !isLiveToolExecutionForTranscript(task) ||
        activeItemIds.has(task.id))
    ) {
      kept.push(unit);
      continue;
    }
    const launchId = getTaskLaunchId(task.id);
    const startHooks = unit.associatedHooks?.before ?? [];
    const hooksAtCall =
      startHooks.length > 0 ? { before: startHooks, after: [] } : undefined;
    const launch: TranscriptRenderUnit = printedLaunch ?? {
      kind: 'task-launch',
      unitId: launchId,
      sourceIds: getSourceIdsForAssociatedTool(launchId, hooksAtCall),
      signature: `task-launch${buildHookSignature(hooksAtCall)}`,
      task,
      associatedHooks: hooksAtCall,
    };
    const card =
      removeCommittedSourceIds(unit, new Set(launch.sourceIds)) ?? unit;
    if (landed) {
      kept.push(card);
      continue;
    }
    cards.push(card);
    kept.push(launch);
  }
  return { units: kept, cards };
}

/**
 * Rows the projection flags with `awaitsEarlierRows` still have rows to
 * materialize BEFORE them: hidden streaming text/thinking ahead of a tool from
 * the same assistant message or a standalone hook placed after it, or the
 * rows the daemon saves before echoing a prompt. Committing such a unit
 * (notably a pinned proposal or a turn-root Notification) would print it
 * ahead of those rows and force an order-violation reset — it waits in
 * Dynamic instead. So does a row whose remote images have not settled, which
 * would grow once printed.
 */
function unitAwaitsEarlierRows(unit: TranscriptRenderUnit): boolean {
  return (
    unitAwaitsImages(unit) ||
    ((unit.kind === 'item' ||
      unit.kind === 'proposal-body' ||
      unit.kind === 'ask-user-context') &&
      unit.item.awaitsEarlierRows === true)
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

  if (unitAwaitsImages(unit)) {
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
    // committed-insert reset later). A rowless call's hooks (the only
    // standalone associated-hooks unit here, see placeRowlessCallHooks) are
    // hoisted ahead of rows that started earlier, so their rank would open
    // the tail after them and print a hook that is still running.
    if (unitAwaitsEarlierRows(unit) || unit.kind === 'associated-hooks') {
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
 * While the turn runs, the last growing row can still take the next call,
 * so the tail opens at it even when every call in it has finished. Any unit
 * after it (assistant text, a row of another kind) ends it, and so does the
 * end of the turn. Because the tail opens there, nothing after the row can
 * commit ahead of it.
 */
function holdTrailingGrowingGroup(
  units: TranscriptRenderUnit[],
  activeTailStartIndex: number,
  turnActive: boolean
): number {
  const lastIndex = units.length - 1;
  const last = units[lastIndex];
  if (!turnActive || !last || !isGrowingGroupUnit(last)) {
    return activeTailStartIndex;
  }
  // Rows of the merge class the last row has can still fold into it (single
  // commands into a repeated-command row), so they wait with it. The cap
  // counts the rows each unit stands for, and a unit waits whole.
  let start = lastIndex;
  let held = last;
  let heldRows = last.mergedRows.length;
  while (start > 0 && heldRows < MAX_HELD_GROWING_UNITS) {
    const previous = units[start - 1];
    if (
      !isGrowingGroupUnit(previous) ||
      !waitsWithNextRow(previous.mergedRows, held.mergedRows)
    ) {
      break;
    }
    held = previous;
    start -= 1;
    heldRows += previous.mergedRows.length;
  }
  return activeTailStartIndex === -1
    ? start
    : Math.min(activeTailStartIndex, start);
}

/**
 * The live row the turn is adding calls to: it reads in the present tense
 * even when every call in it has finished. A turn that is compacting adds no
 * calls, so its last row reads as finished, though a failed compaction lets
 * the turn add to it again.
 */
export function getGrowingUnitId(
  liveUnits: readonly TranscriptRenderUnit[],
  addingCalls: boolean
): string | undefined {
  const last = liveUnits.at(-1);
  return addingCalls && last && isGrowingGroupUnit(last)
    ? last.unitId
    : undefined;
}

/**
 * Whether the input area is held, by a prompt or by a call waiting on the
 * user's answer, so no row carries the Ctrl+O hint.
 */
export function isLiveHintHeld(
  promptActive: boolean,
  waitingToolIds: Pick<ReadonlySet<string>, 'size'> | undefined
): boolean {
  return promptActive || (waitingToolIds?.size ?? 0) > 0;
}

/**
 * The live collapsed row that carries the Ctrl+O hint: the last Concise group
 * or Minimal line in the live tail. A single Concise call already reads in
 * full, so it never carries it.
 */
export function getLiveHintUnitId(
  liveUnits: readonly TranscriptRenderUnit[]
): string | undefined {
  return liveUnits.findLast(
    (unit) =>
      unit.kind === 'run-line' ||
      (unit.kind === 'summary-group' &&
        !isToolSummaryRowEmpty(unit.row) &&
        unit.row.kind !== 'call' &&
        unit.row.kind !== 'thinking')
  )?.unitId;
}

/**
 * Splits transcript units into append-only Static history and Dynamic live tail.
 * `activeItemIds` is the complete live boundary from `findLogicalBoundaryIndex`.
 * `turnActive` says the agent may still add calls to the last growing row.
 * `baseStaticKey` names one session's ledger: a caller that supplies another
 * session's rows must change it, or the switch reads as a hidden-history
 * boundary that moved. `sealedToolIds` names the Script Tasks
 * `sealTaskCards` may seal: a withheld card that has settled lands
 * after every other row the frame commits.
 */
export function deriveTranscriptCommitState({
  previousState,
  units: transcriptUnits,
  activeItemIds,
  baseStaticKey,
  turnActive = false,
  hookRowsShown = true,
  sealedToolIds,
}: {
  previousState: TranscriptCommitState | undefined;
  units: TranscriptRenderUnit[];
  activeItemIds: string[];
  baseStaticKey: number | string;
  turnActive?: boolean;
  hookRowsShown?: boolean;
  sealedToolIds?: ReadonlySet<string>;
}): TranscriptCommitState {
  const activeItemIdSet = new Set(activeItemIds);
  // This session's ledger as of the frame before says which launch rows and
  // cards printed; a redraw starts with none.
  const { units, cards } = sealTaskCards(
    transcriptUnits,
    sealedToolIds,
    previousState?.baseStaticKey === baseStaticKey
      ? previousState.committedUnits
      : undefined,
    activeItemIdSet
  );
  const currentUnitMatchKeys = new Set(units.map(getUnitMatchKey));
  const rawActiveTailStartIndex = findActiveTailStartIndex(
    units,
    activeItemIds,
    activeItemIdSet
  );
  const activeTailStartIndex = holdTrailingGrowingGroup(
    units,
    rawActiveTailStartIndex,
    turnActive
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
  // A withheld card lands in the frame its Task has settled, after every
  // row that frame commits; one that is still live stays out.
  const landedUnits = cards.filter((unit) => !unitHasLiveState(unit));
  const committedUnits =
    activeTailBypassUnits.length > 0 || landedUnits.length > 0
      ? [...committedPrefixUnits, ...activeTailBypassUnits, ...landedUnits]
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

  const appendedUnits = appendNewCommittedUnits(
    previousState.committedUnits,
    committedUnits
  );

  // Ink <Static> is append-only: benign late units (a late after-hook, ID
  // churn) reach it as deltas. A candidate the ledger cannot reach by
  // appending (a retracted segment, a unit landing before an already-printed
  // one, a hidden-history row at another index or boundary) remounts
  // instead; the owner clears the previous transcript and replays on that
  // notification. Rows that can still move wait in Dynamic (see
  // unitAwaitsEarlierRows), so the order cases stay a safety net.
  const epochResetReason = shouldResetForRetractedSegment(
    previousState.committedUnits,
    currentUnitMatchKeys
  )
    ? ('retracted-segment' as const)
    : shouldResetForLateBeforeHook(previousState.committedUnits, committedUnits)
      ? ('late-before-hook' as const)
      : shouldResetForGrownGroup(
            previousState.committedUnits,
            committedUnits,
            liveUnits
          )
        ? ('grown-group' as const)
        : shouldResetForInsertedCommittedUnit(
              previousState.committedUnits,
              committedUnits
            ) ||
            shouldResetForCallAbovePrintedCall(
              previousState.committedUnits,
              rawActiveTailStartIndex >= 0
                ? units.slice(0, rawActiveTailStartIndex)
                : units,
              hookRowsShown
            )
          ? ('committed-insert' as const)
          : shouldResetForHiddenBoundary(appendedUnits, committedUnits)
            ? ('hidden-boundary' as const)
            : undefined;
  if (epochResetReason) {
    const nextEpoch = previousState.epoch + 1;
    // A reset replaces the ledger, so its frame is planned as a redraw's is:
    // with no ledger to say what printed.
    const redrawn = deriveTranscriptCommitState({
      previousState: undefined,
      units: transcriptUnits,
      activeItemIds,
      baseStaticKey,
      turnActive,
      hookRowsShown,
      sealedToolIds,
    });
    return {
      ...previousState,
      epoch: nextEpoch,
      fullRerenderCount: previousState.fullRerenderCount + 1,
      committedUnits: redrawn.committedUnits,
      liveUnits: redrawn.liveUnits,
      staticRenderKey: `${baseStaticKey}:${nextEpoch}`,
      resetReason: epochResetReason,
    };
  }

  const filteredLiveUnits = filterAlreadyCommittedUnits(
    liveUnits,
    appendedUnits,
    currentUnitMatchKeys
  );

  return {
    ...previousState,
    committedUnits: appendedUnits,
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
    drawProposalBodies = false,
    growingUnitId,
    liveHintUnitId,
    printed = renderRegion !== 'dynamic',
  }: {
    contentWidth: number;
    headerWidth?: number;
    showThinking?: boolean;
    compact?: boolean;
    permissionToolIds?: ReadonlySet<string>;
    pendingPermissionToolIds?: ReadonlySet<string>;
    renderRegion?: 'static' | 'dynamic';
    /**
     * Draws proposal bodies in the dynamic region too: a display that clips
     * the region to its viewport can't trip the repaint scrollback avoids.
     */
    drawProposalBodies?: boolean;
    /** See getGrowingUnitId. */
    growingUnitId?: string;
    /** See getLiveHintUnitId; drawn in the live region only. */
    liveHintUnitId?: string;
    /**
     * The units are in scrollback or redrawn from it. Only a dynamic region
     * that repaints printed rows (the history panel) has to say so.
     */
    printed?: boolean;
  }
): React.JSX.Element | null {
  const liveHint = renderRegion === 'dynamic' && unit.unitId === liveHintUnitId;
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
        lane: unit.lane,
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
          drawProposalBody: drawProposalBodies,
          lane: unit.lane,
        }
      );

    case 'summary-group':
      return (
        <ToolSummaryRow
          key={unit.unitId}
          row={unit.row}
          items={unit.items}
          associatedHooks={unit.associatedHooks}
          contentWidth={contentWidth}
          live={renderRegion === 'dynamic'}
          printed={printed}
          growing={unit.unitId === growingUnitId}
          joinsPreviousRow={unit.joinsPreviousRow}
          pendingPermissionToolIds={pendingPermissionToolIds}
          liveHint={liveHint}
        />
      );

    case 'run-line':
      return (
        <RunLineRow
          key={unit.unitId}
          rows={unit.runRows}
          items={unit.items}
          associatedHooks={unit.associatedHooks}
          contentWidth={contentWidth}
          live={renderRegion === 'dynamic'}
          growing={unit.unitId === growingUnitId}
          pendingPermissionToolIds={pendingPermissionToolIds}
          liveHint={liveHint}
        />
      );

    case 'ask-user-context':
      return (
        <Box key={unit.unitId} marginTop={1}>
          <AskUserContextMessage
            question={unit.question}
            opensMessage={unit.opensMessage}
            contentWidth={contentWidth}
            claims={unit.mentionClaims}
          />
        </Box>
      );

    case 'task-launch':
      return renderTaskLaunchRow(
        unit.task,
        contentWidth,
        unit.unitId,
        unit.lane,
        unit.associatedHooks
      );

    case 'proposal-body':
      // Proposal bodies render only via the Static pin. A blocked body waiting
      // in Dynamic (degraded earlier-turn tail, streaming source) must not
      // render there: taller-than-viewport dynamic output makes Ink clear and
      // repaint the whole terminal every frame. The proposal's item unit still
      // renders its header/title row in Dynamic.
      if (renderRegion === 'dynamic' && !drawProposalBodies) {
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

    default: {
      const _exhaustive: never = unit;
      return null;
    }
  }
}
