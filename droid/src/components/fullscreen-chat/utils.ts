import { ToolOutputDisplay } from '@factory/common/cli';
import { findSupportedPullRequestUrls } from '@factory/utils/git';

import { FULLSCREEN_MIN_TRANSCRIPT_ROWS } from '@/components/fullscreen-chat/constants';
import type {
  FullscreenScroll,
  LeadChatToolGroups,
  LeadChatToolRowCache,
  LeadChatToolRowMemo,
} from '@/components/fullscreen-chat/types';
import { drawsHookSummary } from '@/components/hookDisplayUtils';
import { LeadChatUnitKind } from '@/components/transcript-rows/enums';
import type {
  LeadChatGrowingUnit,
  LeadChatToolGrouping,
  LeadChatUnit,
  TranscriptFolds,
  TranscriptKeys,
  TranscriptViewportPolicy,
  TranscriptViewportWindow,
} from '@/components/transcript-rows/types';
import {
  estimateToolResultRows,
  findTranscriptRow,
  getCutOutputLines,
  getHooksSignature,
  getToolContentSignature,
  getToolUnitKey,
  ctrlOOpensLevel,
} from '@/components/transcript-rows/utils';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { areSearchToolsRolledIntoExecute } from '@/services/ExecRuntimeConfigService';
import type { AssociatedHookExecution, ToolExecution } from '@/types/types';
import { TOOL_SUMMARY_ITEM_REASON_INDENT } from '@/utils/constants';
import {
  buildToolSummaryRows,
  describeFailureReasonLine,
  describeListedFailureReasonLine,
  describeMoreFailedLine,
  describeToolRun,
  describeToolSummaryHeader,
  describeToolSummaryItemRows,
  getListedSearches,
  getCallTitle,
  getToolSummaryRowFailedMembers,
  getToolSummaryRowMembers,
  getToolSummaryRowPreview,
  isOpenableCall,
  isToolSummaryRowActive,
} from '@/utils/toolOutputGrouping';
import { isToolExecution } from '@/utils/transcriptLiveness';
import {
  getGrowingUnitId,
  getLiveHintUnitId,
  isLiveHintHeld,
} from '@/utils/transcriptRenderPlan';
import type {
  ToolRowSegment,
  ToolSummaryRowContext,
  ToolSummaryRowModel,
} from '@/utils/types';

import type { ShellSearchDialect } from '@factory/utils/shell';

/**
 * The rows a fullscreen terminal `height` rows tall leaves the pinned
 * region.
 */
export function getFullscreenPinnedRows(height: number): number {
  return Math.max(1, height - FULLSCREEN_MIN_TRANSCRIPT_ROWS);
}

/**
 * The index of the row on the top line of a transcript of `rows` rows
 * scrolled to `scroll`; undefined while it shows its newest rows. A row that
 * is gone, or one too close to the end to fill the rows below it, shows the
 * newest rows.
 */
export function getFullscreenTop(
  keys: TranscriptKeys,
  rows: number,
  scroll: FullscreenScroll | null
): number | undefined {
  if (scroll === null) return undefined;
  const top = findTranscriptRow(keys, scroll.topKey);
  return top < 0 || top + rows >= keys.length ? undefined : top;
}

/** The scroll that puts row `top` on the top line, or null where that shows the newest rows. */
function scrollToTop(
  keys: TranscriptKeys,
  rows: number,
  top: number
): FullscreenScroll | null {
  const topKey = keys.at(top);
  return top + rows >= keys.length || topKey === undefined ? null : { topKey };
}

/**
 * Moves the transcript `delta` rows back (negative: forward). Reaching the
 * newest rows follows them again; the top stops at the oldest row. A
 * `delta` of 0 settles the scroll on the rows `keys` now hold, such as a
 * unit's last row after it folded.
 */
export function scrollFullscreenTranscript(
  keys: TranscriptKeys,
  rows: number,
  scroll: FullscreenScroll | null,
  delta: number
): FullscreenScroll | null {
  const top =
    getFullscreenTop(keys, rows, scroll) ?? Math.max(0, keys.length - rows);
  const next = scrollToTop(keys, rows, Math.max(0, top - delta));
  // The same scroll, held at the top, renders nothing new.
  return next?.topKey === scroll?.topKey ? scroll : next;
}

/** Scrolls the transcript to its oldest row. */
export function scrollFullscreenTranscriptToOldest(
  keys: TranscriptKeys,
  rows: number
): FullscreenScroll | null {
  return scrollToTop(keys, rows, 0);
}

/**
 * Scrolls the transcript so row `key` sits on line `line`, such as a tool
 * call's first row under the click that opened it.
 */
export function scrollFullscreenTranscriptToRow(
  keys: TranscriptKeys,
  rows: number,
  key: string,
  line: number
): FullscreenScroll | null {
  const index = findTranscriptRow(keys, key);
  return index < 0 ? null : scrollToTop(keys, rows, Math.max(0, index - line));
}

/**
 * The rows a transcript of `rows` rows scrolled to `scroll` shows: the
 * newest, or scrolled back the `rows - 1` from its top line, over the
 * newer-lines notice.
 */
function getFullscreenWindow(
  keys: TranscriptKeys,
  rows: number,
  scroll: FullscreenScroll | null
): TranscriptViewportWindow {
  const top = getFullscreenTop(keys, rows, scroll);
  if (top === undefined) {
    const lines = Math.min(rows, keys.length);
    return { start: keys.length - lines, end: keys.length, lines };
  }
  return { start: top, end: top + rows - 1, lines: rows - 1 };
}

/** How the fullscreen chat scrolls: by the row on its top line. */
export const fullscreenViewportPolicy: TranscriptViewportPolicy<FullscreenScroll> =
  {
    getWindow: getFullscreenWindow,
    scroll: scrollFullscreenTranscript,
    scrollToRow: scrollFullscreenTranscriptToRow,
    keyOf: (scroll) => scroll.topKey,
  };

/** The pull requests a transcript's messages and tool results link to. */
export function getTranscriptPullRequestUrls(
  items: readonly (HistoryMessage | ToolExecution)[]
): string[] {
  const urls = new Set<string>();
  for (const item of items) {
    const text = 'content' in item ? item.content : item.result;
    if (!text) continue;
    for (const url of findSupportedPullRequestUrls(text)) urls.add(url);
  }
  return [...urls];
}

/** What a fullscreen chat's tool group rows are built from. */
interface LeadChatToolGroupContext {
  units: LeadChatUnit[];
  groups: LeadChatToolGroups;
  expandedIds: Pick<ReadonlySet<string>, 'has'>;
  /** The row that can still take the agent's next call; see getGrowingUnitId. */
  growingUnitId: string | undefined;
  /** The row that ends with the Ctrl+O hint while it runs; see getLiveHintUnitId. */
  liveHintUnitId: string | undefined;
  searchToolsInExecute: boolean;
  shellSearchDialect: ShellSearchDialect;
  /** Draws messages as the main chat does, `indent` columns in. */
  pushChatUnits: (messages: readonly HistoryMessage[], indent: number) => void;
  /** Draws a call as the surface folds it, for the calls `ownsRow` claims. */
  pushToolUnit?: (tool: ToolExecution) => void;
  hookRowsShown: boolean | undefined;
}

// An open Minimal run line draws its Concise rows this far in.
const MINIMAL_OPEN_RUN_INDENT = 2;
// A group's call draws its output this far in from the group's rows.
const GROUP_ITEM_DETAIL_INDENT = 2;

function getToolRowSegmentsSignature(
  segments: readonly ToolRowSegment[]
): string {
  return segments
    .map(
      (segment) =>
        `${segment.tone}${segment.bold ? 'b' : ''}${segment.shimmer ? '*' : ''}${segment.text}`
    )
    .join('\u0001');
}

// A description an earlier build kept is the same object, so its signature
// is kept with it.
const descriptionSignatures = new WeakMap<object, string>();

function getDescriptionSignature<T extends object>(
  description: T,
  sign: (value: T) => string
): string {
  let signature = descriptionSignatures.get(description);
  if (signature === undefined) {
    signature = sign(description);
    descriptionSignatures.set(description, signature);
  }
  return signature;
}

/** Whether `a` and `b` hold the same values in the same fields, as a call rebuilt unchanged does. */
function isSameItem(
  a: HistoryMessage | ToolExecution,
  b: HistoryMessage | ToolExecution | undefined
): boolean {
  if (a === b) return true;
  if (!b) return false;
  const fields = Object.keys(a);
  return (
    fields.length === Object.keys(b).length &&
    fields.every((field) =>
      Object.is(Reflect.get(a, field), Reflect.get(b, field))
    )
  );
}

function isSameRowContext(
  a: ToolSummaryRowContext,
  b: ToolSummaryRowContext
): boolean {
  const waiting = a.pendingPermissionToolIds ?? new Set<string>();
  const others = b.pendingPermissionToolIds ?? new Set<string>();
  return (
    a.live === b.live &&
    a.active === b.active &&
    waiting.size === others.size &&
    [...waiting].every((id) => others.has(id))
  );
}

/**
 * Row `key`'s description of `items`: the one an earlier build kept while
 * the items, the context, the search setting and the shell are the same,
 * else `describe`'s, which it keeps.
 */
function describeLeadChatToolRow<T>(
  groups: LeadChatToolGroups,
  memos: Map<string, LeadChatToolRowMemo<T>> | undefined,
  key: string,
  {
    items,
    context,
    searchToolsInExecute,
    shellSearchDialect,
  }: Pick<
    LeadChatToolRowMemo<T>,
    'items' | 'context' | 'searchToolsInExecute' | 'shellSearchDialect'
  >,
  describe: () => T
): T {
  const build = groups.described?.build ?? 0;
  const { language: locale } = getI18n();
  const memo = memos?.get(key);
  if (
    memo &&
    memo.locale === locale &&
    memo.searchToolsInExecute === searchToolsInExecute &&
    memo.shellSearchDialect === shellSearchDialect &&
    isSameRowContext(memo.context, context) &&
    memo.items.length === items.length &&
    memo.items.every((item, index) => isSameItem(item, items[index]))
  ) {
    memo.build = build;
    return memo.value;
  }
  const value = describe();
  memos?.set(key, {
    items,
    context,
    searchToolsInExecute,
    shellSearchDialect,
    locale,
    value,
    build,
  });
  return value;
}

/** Whether a click left group `id` open, else whether Ctrl+O opened it, which it does from `level`. */
function isLeadChatGroupOpen(
  groups: LeadChatToolGroups,
  id: string,
  level: number
): boolean {
  return groups.clicked.get(id) ?? groups.openLevel >= level;
}

/**
 * A call opened under its Concise row, which stays its call row; its input
 * shows above its output when that row doesn't name it, as a command its
 * group lists as its search never does. `nested` in a group.
 */
function pushLeadChatGroupDetail(
  context: LeadChatToolGroupContext,
  tool: ToolExecution,
  indent: number,
  nested: boolean,
  listedAsSearch = false
): void {
  const showInput = listedAsSearch || !getCallTitle(tool, nested).namesInput;
  const cutOutputLines = getCutOutputLines(
    tool,
    context.expandedIds,
    context.shellSearchDialect
  );
  context.units.push({
    kind: LeadChatUnitKind.ToolDetail,
    key: getToolUnitKey(tool),
    signature: `${getToolContentSignature(tool)}\u0000${indent}\u0000${showInput ? 'input' : ''}\u0000${cutOutputLines ?? ''}`,
    gapBefore: false,
    estimatedRows:
      estimateToolResultRows(tool, cutOutputLines) + (showInput ? 1 : 0),
    tool,
    mainChat: true,
    indent,
    ...(showInput ? { showInput } : {}),
    ...(cutOutputLines === undefined ? {} : { cutOutputLines }),
  });
}

/**
 * Whether a Concise row that joins the row above stacks under `above`, the
 * units drawn before it: only under a folded row and the calls it lists.
 * Under an open row or a call's output it would read as part of what is
 * above.
 */
export function stacksUnderUnitsAbove(above: readonly LeadChatUnit[]): boolean {
  const last = above.findLast(
    (drawn) => drawn.kind !== LeadChatUnitKind.ToolGroupItem
  );
  return (
    last?.kind === LeadChatUnitKind.ToolGroup && last.indent === 0 && !last.open
  );
}

/**
 * The calls and thoughts a group lists under its header, each call with a
 * body opening to it, and a failed call folded with why it failed. With
 * `ownTitles`, each call is titled as its own row titles it.
 */
function pushLeadChatGroupItems(
  context: LeadChatToolGroupContext,
  items: readonly (HistoryMessage | ToolExecution)[],
  indent: number,
  rowContext: ToolSummaryRowContext,
  searches: ReadonlyMap<string, ToolExecution>,
  ownTitles: boolean
): void {
  describeToolSummaryItemRows(items, rowContext, searches, ownTitles).forEach(
    (line, index) => {
      const item = items[index];
      if (!item) return;
      const call = isToolExecution(item) ? item : undefined;
      const foldId = call && isOpenableCall(call) ? call.id : undefined;
      const open = foldId !== undefined && context.expandedIds.has(foldId);
      // An opened call shows its whole error in place of the reason.
      const reason =
        call && !open ? describeListedFailureReasonLine(call) : undefined;
      context.units.push({
        kind: LeadChatUnitKind.ToolGroupItem,
        key: `group-item:${item.id}`,
        signature: [
          getToolRowSegmentsSignature(line.segments),
          reason ? getToolRowSegmentsSignature(reason.segments) : '',
          foldId ?? '',
          open ? 'open' : '',
          indent,
        ].join('\u0000'),
        gapBefore: false,
        estimatedRows: reason ? 2 : 1,
        line,
        ...(reason ? { reason } : {}),
        ...(foldId === undefined ? {} : { foldId }),
        open,
        indent,
      });
      if (call && open) {
        pushLeadChatGroupDetail(
          context,
          call,
          indent + GROUP_ITEM_DETAIL_INDENT,
          true,
          searches.has(call.id)
        );
      }
    }
  );
}

/**
 * One Concise row: a lone call, which opens to its output if it has a body,
 * or a group, which opens to its calls and, while it runs, lists its latest
 * ones. False where the row draws nothing, like a command without a title
 * yet.
 */
function pushLeadChatToolRow(
  context: LeadChatToolGroupContext,
  {
    row,
    items,
    hooks,
    groupId,
    gapBefore,
    indent,
    rowContext,
    liveHint,
  }: {
    row: ToolSummaryRowModel;
    items: readonly (HistoryMessage | ToolExecution)[];
    hooks: readonly AssociatedHookExecution[];
    groupId: string;
    gapBefore: boolean;
    indent: number;
    rowContext: ToolSummaryRowContext;
    liveHint: boolean;
  }
): boolean {
  if (row.kind === 'thinking') return false;
  const { units, groups, pushToolUnit } = context;
  if (
    row.kind === 'call' &&
    indent === 0 &&
    pushToolUnit &&
    groups.ownsRow?.(row.call)
  ) {
    pushToolUnit(row.call);
    if (drawsHookSummary(hooks, context.hookRowsShown)) {
      units.push({
        kind: LeadChatUnitKind.ToolGroup,
        key: `group:${groupId}`,
        signature: getHooksSignature(hooks),
        gapBefore: false,
        estimatedRows: hooks.length,
        open: false,
        header: { lines: [] },
        hooks,
        liveHint: false,
        indent: 0,
      });
    }
    return true;
  }
  const rowId = row.kind === 'call' ? row.call.id : groupId;
  const foldId =
    row.kind !== 'call' || isOpenableCall(row.call) ? rowId : undefined;
  const lines = describeLeadChatToolRow(
    groups,
    groups.described?.headers,
    rowId,
    {
      items: row.kind === 'call' ? [row.call] : items,
      context: rowContext,
      searchToolsInExecute: context.searchToolsInExecute,
      shellSearchDialect: context.shellSearchDialect,
    },
    () => describeToolSummaryHeader(row, rowContext)
  );
  if (lines.length === 0) return false;
  const open =
    foldId !== undefined &&
    (row.kind === 'call'
      ? context.expandedIds.has(foldId)
      : isLeadChatGroupOpen(
          groups,
          groupId,
          groups.mode === ToolOutputDisplay.Concise ? 1 : 2
        ));
  // An opened call shows its whole error in place of the reason.
  const reason =
    row.kind === 'call' && !open
      ? describeFailureReasonLine(row.call)
      : undefined;
  const headerLines = reason ? [...lines, reason] : lines;
  const hint = liveHint && rowContext.active && row.kind !== 'call' && !open;
  units.push({
    kind: LeadChatUnitKind.ToolGroup,
    key: `group:${rowId}`,
    signature: [
      getDescriptionSignature(headerLines, (header) =>
        header
          .map((line) => getToolRowSegmentsSignature(line.segments))
          .join('\u0000')
      ),
      getHooksSignature(hooks),
      foldId ?? '',
      open ? 'open' : '',
      hint ? 'hint' : '',
      indent,
    ].join('\u0000'),
    gapBefore,
    estimatedRows: headerLines.length + hooks.length,
    ...(foldId === undefined ? {} : { foldId }),
    open,
    header: { lines: headerLines },
    hooks,
    liveHint: hint,
    indent,
  });
  if (row.kind === 'call') {
    if (open) pushLeadChatGroupDetail(context, row.call, indent, false);
    return true;
  }
  // A running group lists its latest calls and folds back once done, unless
  // a click opened or folded it; folded, it still names its first failed
  // calls, and a click on how many more failed opens it.
  if (open || (rowContext.active && !groups.clicked.has(groupId))) {
    const shown = open
      ? getToolSummaryRowMembers(row, items)
      : getToolSummaryRowPreview(row, items);
    pushLeadChatGroupItems(
      context,
      shown,
      indent,
      rowContext,
      getListedSearches(row, shown),
      false
    );
    return true;
  }
  // As scrollback's folded group, each failed call is titled as its own row.
  const { listed, more } = getToolSummaryRowFailedMembers(row, items);
  pushLeadChatGroupItems(context, listed, indent, rowContext, new Map(), true);
  if (more > 0) {
    const line = describeMoreFailedLine(more, TOOL_SUMMARY_ITEM_REASON_INDENT);
    units.push({
      kind: LeadChatUnitKind.ToolGroupItem,
      key: `group-more-failed:${groupId}`,
      signature: `${getToolRowSegmentsSignature(line.segments)}\u0000${indent}`,
      gapBefore: false,
      estimatedRows: 1,
      line,
      foldId: groupId,
      open: false,
      indent,
    });
  }
  return true;
}

/**
 * A main chat's Concise group or Minimal run line in the fullscreen chat,
 * drawn as the main chat draws it, and what it lists once open.
 */
function pushLeadChatToolGroup(
  context: LeadChatToolGroupContext,
  unit: LeadChatGrowingUnit,
  isFirst: boolean
): void {
  const { units, groups } = context;
  const growing = unit.unitId === context.growingUnitId;
  const rowContext = (
    items: readonly (HistoryMessage | ToolExecution)[],
    rowGrowing: boolean
  ): ToolSummaryRowContext => ({
    live: groups.callsLive ?? true,
    active: isToolSummaryRowActive(items, groups.callsLive ?? true, rowGrowing),
    pendingPermissionToolIds: groups.waitingToolIds,
  });
  if (unit.kind === 'summary-group') {
    const joins = unit.joinsPreviousRow && stacksUnderUnitsAbove(units);
    pushLeadChatToolRow(context, {
      row: unit.row,
      items: unit.items,
      hooks: unit.associatedHooks,
      groupId: unit.unitId,
      gapBefore: !isFirst && !joins,
      indent: 0,
      rowContext: rowContext(unit.items, growing),
      liveHint: unit.unitId === context.liveHintUnitId,
    });
    return;
  }
  const runContext = rowContext(unit.items, growing);
  const runLine = describeLeadChatToolRow(
    groups,
    groups.described?.runs,
    unit.unitId,
    {
      items: unit.items,
      context: runContext,
      searchToolsInExecute: context.searchToolsInExecute,
      shellSearchDialect: context.shellSearchDialect,
    },
    () => describeToolRun(unit.runRows, runContext)
  );
  if (!runLine) {
    // A run of calls that draw no row (TodoWrite) still shows their hooks,
    // with nothing for a click to open; a run of thoughts alone draws
    // nothing in Minimal.
    if (drawsHookSummary(unit.associatedHooks, context.hookRowsShown)) {
      units.push({
        kind: LeadChatUnitKind.ToolGroup,
        key: `group:${unit.unitId}`,
        signature: getHooksSignature(unit.associatedHooks),
        gapBefore: false,
        estimatedRows: unit.associatedHooks.length,
        open: false,
        header: { lines: [] },
        hooks: unit.associatedHooks,
        liveHint: false,
        indent: 0,
      });
    }
    return;
  }
  const open = isLeadChatGroupOpen(groups, unit.unitId, 1);
  const hint =
    unit.unitId === context.liveHintUnitId && runContext.active && !open;
  units.push({
    kind: LeadChatUnitKind.ToolGroup,
    key: `group:${unit.unitId}`,
    signature: [
      getDescriptionSignature(runLine, (line) =>
        getToolRowSegmentsSignature([...line.clauses, ...line.chips])
      ),
      getHooksSignature(unit.associatedHooks),
      open ? 'open' : '',
      hint ? 'hint' : '',
    ].join('\u0000'),
    gapBefore: !isFirst,
    estimatedRows: 1 + unit.associatedHooks.length,
    foldId: unit.unitId,
    open,
    header: { runLine },
    hooks: unit.associatedHooks,
    liveHint: hint,
    indent: 0,
  });
  if (!open) return;
  const sources = buildToolSummaryRows(
    unit.items,
    context.searchToolsInExecute,
    { shellSearchDialect: context.shellSearchDialect }
  );
  // Its first row sits right under the run line.
  let joined = true;
  sources.forEach((source, index) => {
    if (source.row.kind === 'thinking') {
      context.pushChatUnits(source.row.messages, MINIMAL_OPEN_RUN_INDENT);
      joined = false;
      return;
    }
    const firstId = source.items[0]?.id ?? String(index);
    const pushed = pushLeadChatToolRow(context, {
      row: source.row,
      items: source.items,
      hooks: [],
      groupId: `summary:${firstId}`,
      gapBefore: !joined,
      indent: MINIMAL_OPEN_RUN_INDENT,
      rowContext: rowContext(
        source.items,
        growing && index === sources.length - 1
      ),
      liveHint: false,
    });
    if (pushed) joined = true;
  });
}

/**
 * Draws the main chat's Concise groups and Minimal run lines as it draws
 * them, each where the main chat's units hold it.
 */
export function getLeadChatToolGrouping(
  groups: LeadChatToolGroups
): LeadChatToolGrouping {
  return (
    chatUnits,
    {
      units,
      expandedIds,
      pushChatUnits,
      pushToolUnit,
      hookRowsShown,
      shellSearchDialect,
    }
  ) => {
    const context: LeadChatToolGroupContext = {
      units,
      groups,
      expandedIds,
      growingUnitId: getGrowingUnitId(chatUnits, groups.addingCalls),
      // As in scrollback, a prompt waiting on the user hides the hint, and so
      // does the last level, where Ctrl+O folds every row.
      liveHintUnitId:
        groups.printed ||
        !ctrlOOpensLevel(groups.openLevel, groups.mode) ||
        isLiveHintHeld(groups.promptActive, groups.waitingToolIds)
          ? undefined
          : getLiveHintUnitId(chatUnits),
      searchToolsInExecute: areSearchToolsRolledIntoExecute(),
      shellSearchDialect,
      pushChatUnits,
      pushToolUnit,
      hookRowsShown,
    };
    return (unit, isFirst) => pushLeadChatToolGroup(context, unit, isFirst);
  };
}

/**
 * The main chat's tool grouping under `mode`, with `folds` open: Concise
 * groups and Minimal run lines; under any other mode none, so each call
 * draws by itself.
 */
export function getMainChatToolGrouping(
  mode: ToolOutputDisplay,
  {
    folds,
    ...groups
  }: Omit<LeadChatToolGroups, 'mode' | 'openLevel' | 'clicked'> & {
    folds: TranscriptFolds;
  }
): LeadChatToolGrouping | undefined {
  return mode === ToolOutputDisplay.Concise ||
    mode === ToolOutputDisplay.Minimal
    ? getLeadChatToolGrouping({
        mode,
        openLevel: folds.level,
        clicked: folds.clicked,
        ...groups,
      })
    : undefined;
}

export function createLeadChatToolRowCache(): LeadChatToolRowCache {
  return { build: 0, headers: new Map(), runs: new Map() };
}

/**
 * Ends a build of `described`: drops the group rows it didn't read, and
 * counts the next build.
 */
export function finishLeadChatToolRowBuild(
  described: LeadChatToolRowCache
): void {
  for (const memos of [described.headers, described.runs]) {
    for (const [key, memo] of memos) {
      if (memo.build !== described.build) memos.delete(key);
    }
  }
  described.build++;
}
