import { basename } from 'path';

import {
  DROID_TOOL_NAMES,
  TOOL_LLM_ID_APPLY_PATCH,
  TOOL_LLM_ID_ASK_USER,
  TOOL_LLM_ID_CREATE,
  TOOL_LLM_ID_EDIT,
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_EXIT_SPEC_MODE,
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_GLOB,
  TOOL_LLM_ID_GREP,
  TOOL_LLM_ID_LS,
  TOOL_LLM_ID_READ,
  TOOL_LLM_ID_TASK,
  TOOL_LLM_ID_WEB_SEARCH,
} from '@factory/droid-sdk-core/protocol/tools';
import { assertNever } from '@factory/utils/errors';
import { formatList } from '@factory/utils/format';
import { tryParseJson } from '@factory/utils/json';
import { toolResultDisplayText } from '@factory/utils/messages';
import { isExplorationToolName } from '@factory/utils/session';
import {
  getExecuteExitCode,
  stripExecuteFailedLine,
} from '@factory/utils/shell';
import {
  countSubagentTypes,
  describeExecuteLoop,
  describeProviderRun,
  describeToolSummaryGroup,
  FILE_EDIT_TOOL_NAMES,
  isConnectorOrMcpToolName,
  reduceGroupedRenderItems,
  reduceToolCallSummaryGroups,
  renderToolSummaryLabel,
  renderToolSummaryPhrases,
  scriptOriginOf,
  scriptStepOf,
  stripErrorEnvelope,
  ToolCallState,
  ToolSummaryKey,
} from '@factory/utils/toolCallGrouping';

import { CallStopKind } from '@/components/enums';
import { getCallStop, getHookStopText } from '@/components/toolHeaderState';
import {
  getFileChangeDiffStats,
  getFileChangePresentation,
} from '@/components/tools/file-change/utils';
import type { CallStop } from '@/components/types';
import { MessageType, ToolCallStatus } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getI18n } from '@/i18n';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import type { ToolExecution } from '@/types/types';
import {
  TOOL_NAMESPACE_ARROW,
  TOOL_RESULT_INDENT,
  TOOL_SUMMARY_ITEM_MARK,
  TOOL_SUMMARY_ITEM_REASON_INDENT,
  TOOL_SUMMARY_PREVIEW_ROWS,
  TOOL_SUMMARY_PREVIEW_TAG_WIDTH,
  TOOL_SUMMARY_ROW_INDENT,
} from '@/utils/constants';
import { displayWidth, padEndByDisplayWidth } from '@/utils/displayWidth';
import {
  ScriptLaneGlyph,
  ToolCallOutcome,
  ToolRowTone,
  ToolRunClauseKind,
  ToolRunClauseTense,
  ToolSummaryMergeClass,
} from '@/utils/enums';
import {
  findLine,
  getCommandErrorLine,
  getExecuteFailedLabel,
  isExecuteMissingRiskParamsRejection,
} from '@/utils/executeOutputDisplay';
import {
  describeExplorationOutcome,
  SEARCH_TOOL_NAMES,
} from '@/utils/explorationResults';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import {
  getBuiltInNetworkToolInputPreview,
  getNamespacedToolName,
} from '@/utils/tool-display';
import { asSearchExecution } from '@/utils/toolGrouping';
import {
  getCallState,
  isLiveToolExecutionForTranscript,
  isLiveTranscriptItem,
  isToolExecution,
} from '@/utils/transcriptLiveness';
import { truncateFilePath } from '@/utils/truncate';
import type {
  ToolKindRowModel,
  ToolRowLine,
  ToolRowSegment,
  ToolRunLine,
  ToolSummaryGroupableCall,
  ToolSummaryMergeKey,
  ToolSummaryRowContext,
  ToolSummaryRowModel,
  ToolSummaryRowSource,
  ToolSummaryThinkingBlock,
} from '@/utils/types';

import type { ScriptStep } from '@factory/droid-sdk-core/protocol/sessionV2';
import type { ShellSearchDialect } from '@factory/utils/shell';
import type {
  GroupableToolGroup,
  ToolCallSummaryGroup,
  ToolSummaryDescriptor,
} from '@factory/utils/toolCallGrouping';

type TranscriptItem = HistoryMessage | ToolExecution;
type GroupingItem =
  | GroupableToolGroup<ToolSummaryGroupableCall>
  | ToolSummaryThinkingBlock;
type KindItem = ReturnType<
  typeof reduceGroupedRenderItems<GroupingItem>
>[number];
type SiteRowModel = Extract<ToolSummaryRowModel, { kind: 'site' }>;

/** A row and its source items in transcript order. */
interface RowOf<TRow> {
  row: TRow;
  items: TranscriptItem[];
}
type KindRow = RowOf<ToolKindRowModel>;

/** Minimal folds a run's calls by kind alone. */
const KIND_FOLDS = {
  groupFileEdits: true,
  groupTaskOutput: true,
  groupTasks: true,
} as const;

const TASK_OUTPUT_TOOL_NAME = 'TaskOutput';
const SKILL_TOOL_NAME = 'Skill';

/** Thinking takes part in Concise grouping; any other message ends a run. */
export function isToolSummaryThinking(item: TranscriptItem): boolean {
  return !isToolExecution(item) && item.messageType === MessageType.Thinking;
}

function toGroupableCall(execution: ToolExecution): ToolSummaryGroupableCall {
  return {
    id: execution.id,
    name: execution.toolName,
    input: execution.toolInput ?? {},
    result: execution.result,
    isError: execution.isError,
    isPending: isLiveToolExecutionForTranscript(execution),
    executionPhase: execution.executionPhase,
    scriptExecution: execution.scriptExecution,
    execution,
  };
}

function toThinkingBlock(message: HistoryMessage): ToolSummaryThinkingBlock {
  return {
    type: 'thinking-block',
    sources: [
      { text: message.thinkingBlock?.thinking ?? message.content ?? '' },
    ],
    isRedacted: message.thinkingBlock?.type === 'redacted_thinking',
    isStreaming: message.isStreaming === true,
    durationMs: message.thinkingBlock?.durationMs,
    sourceIds: [message.id],
  };
}

function uniqueExecutions(
  calls: readonly ToolSummaryGroupableCall[]
): ToolExecution[] {
  const seen = new Set<string>();
  const executions: ToolExecution[] = [];
  for (const { execution } of calls) {
    if (seen.has(execution.id)) continue;
    seen.add(execution.id);
    executions.push(execution);
  }
  return executions;
}

function getMergeClass(row: ToolKindRowModel): ToolSummaryMergeKey {
  switch (row.kind) {
    case 'thinking':
    case 'exploration':
    case 'provider':
      return ToolSummaryMergeClass.Explore;
    case 'edits':
      return ToolSummaryMergeClass.Edit;
    case 'loop':
      return ToolSummaryMergeClass.Command;
    case 'tasks':
      return ToolSummaryMergeClass.Task;
    case 'task-checks':
      return ToolSummaryMergeClass.TaskCheck;
    case 'call': {
      const { toolName, id } = row.call;
      if (FILE_EDIT_TOOL_NAMES.has(toolName)) return ToolSummaryMergeClass.Edit;
      if (toolName === TOOL_LLM_ID_EXECUTE) {
        return ToolSummaryMergeClass.Command;
      }
      if (toolName === TOOL_LLM_ID_TASK) return ToolSummaryMergeClass.Task;
      if (toolName === TASK_OUTPUT_TOOL_NAME) {
        return ToolSummaryMergeClass.TaskCheck;
      }
      return `call:${id}`;
    }
    default:
      return assertNever(row);
  }
}

function toRowSource(
  row: ToolKindRowModel | SiteRowModel,
  items: TranscriptItem[]
): ToolSummaryRowSource {
  const first = items[0];
  return {
    row,
    items,
    mergedRows:
      row.kind === 'site'
        ? row.calls.map((call) => ({
            mergeClass: getMergeClass({ kind: 'call', call }),
            startId: call.id,
          }))
        : first
          ? [{ mergeClass: getMergeClass(row), startId: first.id }]
          : [],
  };
}

function callRow(call: ToolExecution): KindRow {
  return { row: { kind: 'call', call }, items: [call] };
}

/** The rows of one group the folds by kind made. */
function rowsForKindGroup(
  group: ToolCallSummaryGroup<ToolSummaryGroupableCall>
): KindRow[] {
  switch (group.type) {
    case 'tool-call':
      return [callRow(group.toolCall.execution)];
    case 'provider-group': {
      const executions = uniqueExecutions(group.toolCalls);
      return [
        {
          row: {
            kind: 'provider',
            calls: executions,
            providers: group.providers,
          },
          items: executions,
        },
      ];
    }
    case 'summary-group': {
      const executions = uniqueExecutions(group.toolCalls);
      return [
        {
          row: {
            kind: 'exploration',
            calls: executions,
            labelCalls: [...group.toolCalls],
            thinkingGroups: [],
          },
          items: executions,
        },
      ];
    }
    case 'execute-group': {
      const executions = uniqueExecutions(group.toolCalls);
      const { summaries, times } = describeExecuteLoop(group);
      return [
        {
          row: { kind: 'loop', calls: executions, summaries, times },
          items: executions,
        },
      ];
    }
    case 'task-group': {
      const executions = uniqueExecutions(group.toolCalls);
      return [{ row: { kind: 'tasks', calls: executions }, items: executions }];
    }
    case 'task-output-group': {
      const latest = uniqueExecutions(group.toolCalls);
      return [
        {
          row:
            latest.length === 1
              ? { kind: 'call', call: latest[0]! }
              : { kind: 'task-checks', calls: latest },
          items: uniqueExecutions(group.allToolCalls),
        },
      ];
    }
    case 'edit-group': {
      const executions = uniqueExecutions(group.toolCalls);
      return [{ row: { kind: 'edits', calls: executions }, items: executions }];
    }
    case 'worktree-setup-group':
    case 'mission-agent-group':
    case 'tool-family-group':
      return uniqueExecutions(group.toolCalls).map(callRow);
    default:
      return assertNever(group);
  }
}

/** The rows of a run's calls by kind alone. */
function kindRowsForToolCalls(
  calls: readonly ToolSummaryGroupableCall[]
): KindRow[] {
  return reduceToolCallSummaryGroups(calls, KIND_FOLDS).flatMap(
    rowsForKindGroup
  );
}

/**
 * Whether two calls fold as one Script call site's. Tasks never do: their
 * fold by kind alone decides whether a run of them is a group or a card each.
 */
function sharesScriptSite(
  call: ToolSummaryGroupableCall,
  next: ToolSummaryGroupableCall
): boolean {
  const origin = scriptOriginOf(call);
  const nextOrigin = scriptOriginOf(next);
  return (
    origin?.site !== undefined &&
    origin.run === nextOrigin?.run &&
    origin.site === nextOrigin.site &&
    call.name === next.name &&
    call.name !== TOOL_LLM_ID_TASK
  );
}

/**
 * The Concise rows of a run's calls: by kind, and two or more back-to-back
 * calls one Script made from one call site with one tool, which no fold by
 * kind took, as that site's row.
 */
function conciseRowsForToolCalls(
  calls: readonly ToolSummaryGroupableCall[]
): RowOf<ToolKindRowModel | SiteRowModel>[] {
  const rows: RowOf<ToolKindRowModel | SiteRowModel>[] = [];
  let siteCalls: ToolSummaryGroupableCall[] = [];
  const endSite = (): void => {
    if (siteCalls.length > 1) {
      const executions = uniqueExecutions(siteCalls);
      rows.push({
        row: { kind: 'site', calls: executions },
        items: executions,
      });
    } else if (siteCalls[0]) {
      rows.push(callRow(siteCalls[0].execution));
    }
    siteCalls = [];
  };
  for (const group of reduceToolCallSummaryGroups(calls, KIND_FOLDS)) {
    if (group.type !== 'tool-call') {
      endSite();
      rows.push(...rowsForKindGroup(group));
      continue;
    }
    const previous = siteCalls.at(-1);
    if (previous && !sharesScriptSite(previous, group.toolCall)) endSite();
    siteCalls.push(group.toolCall);
  }
  endSite();
  return rows;
}

/** One run's calls and thoughts as the shared grouping reads them. */
function toGroupingItems(run: readonly TranscriptItem[]): {
  groupingItems: GroupingItem[];
  messagesOf: (block: ToolSummaryThinkingBlock) => HistoryMessage[];
} {
  const messagesById = new Map<string, HistoryMessage>();
  const groupingItems: GroupingItem[] = [];
  for (const item of run) {
    if (isToolExecution(item)) {
      const previous = groupingItems.at(-1);
      if (previous?.type === 'tool-group') {
        previous.toolCalls.push(toGroupableCall(item));
      } else {
        groupingItems.push({
          type: 'tool-group',
          toolCalls: [toGroupableCall(item)],
        });
      }
      continue;
    }
    messagesById.set(item.id, item);
    groupingItems.push(toThinkingBlock(item));
  }
  return {
    groupingItems,
    messagesOf: (block) =>
      block.sourceIds.flatMap((id) => {
        const message = messagesById.get(id);
        return message ? [message] : [];
      }),
  };
}

/**
 * The rows of one reduced item: its thoughts and explorations, and its other
 * calls as `rowsForToolCalls` groups them.
 */
function kindRows<TRow>(
  reduced: KindItem,
  messagesOf: (block: ToolSummaryThinkingBlock) => HistoryMessage[],
  peelOpeningThinking: boolean,
  rowsForToolCalls: (
    calls: readonly ToolSummaryGroupableCall[]
  ) => RowOf<TRow>[]
): RowOf<TRow | ToolKindRowModel>[] {
  if (reduced.type === 'thinking-block') {
    const messages = messagesOf(reduced);
    return [{ row: { kind: 'thinking', messages }, items: messages }];
  }
  if (reduced.type !== 'exploration-thinking-group') {
    return rowsForToolCalls(reduced.toolCalls);
  }
  // Thinking that opens a group keeps its own row. A thought draws in full
  // before the call after it exists, and folding it into the group later
  // would take back a row that may already be in scrollback.
  const rows: KindRow[] = [];
  let start = 0;
  for (const member of reduced.items) {
    if (!peelOpeningThinking || member.type !== 'thinking-block') break;
    const messages = messagesOf(member);
    rows.push({ row: { kind: 'thinking', messages }, items: messages });
    start += 1;
  }
  const items: TranscriptItem[] = [];
  const calls: ToolExecution[] = [];
  const labelCalls: ToolSummaryGroupableCall[] = [];
  const thinkingGroups: HistoryMessage[][] = [];
  for (const member of reduced.items.slice(start)) {
    if (member.type === 'thinking-block') {
      const messages = messagesOf(member);
      thinkingGroups.push(messages);
      items.push(...messages);
      continue;
    }
    const executions = uniqueExecutions(member.toolCalls);
    calls.push(...executions);
    labelCalls.push(...member.toolCalls);
    items.push(...executions);
  }
  rows.push({
    row: { kind: 'exploration', calls, labelCalls, thinkingGroups },
    items,
  });
  return rows;
}

const BIDI_CONTROLS = /\p{Bidi_Control}/gu;

/**
 * The title a Script step draws: its `//` text as one line that draws as it
 * reads, or undefined when that line takes no cell, so the step draws
 * nothing and its calls read as calls in no step. Unlike a tool's own
 * fields, it drops styling and reordering marks: the model wrote it, and it
 * heads every call under it.
 */
export function getScriptStepTitle(step: ScriptStep): string | undefined {
  const title = sanitizeTerminalDisplayText(step.text, { stripSgr: true })
    .replace(BIDI_CONTROLS, '')
    .replace(/\s+/g, ' ')
    .trim();
  return displayWidth(title) > 0 ? title : undefined;
}

/**
 * A call site's calls as rows: each call of `apartToolIds` its own, and a
 * new row at each call of `hookRowStarts`.
 */
function siteRows(
  calls: readonly ToolExecution[],
  apartToolIds: Pick<ReadonlySet<string>, 'has'>,
  hookRowStarts: Pick<ReadonlySet<string>, 'has'>
): ToolSummaryRowSource[] {
  const runs: ToolExecution[][] = [];
  for (const call of calls) {
    const run = runs.at(-1);
    if (
      run &&
      !hookRowStarts.has(call.id) &&
      !apartToolIds.has(call.id) &&
      !apartToolIds.has(run[0]!.id)
    ) {
      run.push(call);
    } else {
      runs.push([call]);
    }
  }
  return runs.map((run) =>
    toRowSource(
      run.length === 1 ? callRow(run[0]!).row : { kind: 'site', calls: run },
      run
    )
  );
}

/**
 * Merges back-to-back rows whose calls a Script all made under one `//` step
 * into that step's row, when they hold two or more calls and the step draws
 * a title. The step's row stands for each row it merges, so the rows around
 * it wait as they would around those rows. A step's row and a call site's
 * row end in two ways. A row that holds a call of `apartToolIds`, the calls
 * a hook ran on and the calls that already printed, stays the row the folds
 * by kind made: its hooks draw when that row does, and a printed call's row
 * stays as it printed. A row that starts at one of
 * `hookRowStarts` has the hook row of a call that draws no row before it:
 * the row above ends there, and this one folds with the rows after it.
 * A row of Tasks is no step's either: a Task's stop hook can start long
 * after its row printed.
 */
export function mergeStepRows(
  sources: readonly ToolSummaryRowSource[],
  apartToolIds: Pick<ReadonlySet<string>, 'has'>,
  hookRowStarts: Pick<ReadonlySet<string>, 'has'>
): ToolSummaryRowSource[] {
  const rows = sources.flatMap((source) =>
    source.row.kind === 'site'
      ? siteRows(source.row.calls, apartToolIds, hookRowStarts)
      : [source]
  );
  const stepOf = ({ items, mergedRows }: ToolSummaryRowSource) =>
    mergedRows[0]?.mergeClass === ToolSummaryMergeClass.Task ||
    items.some(({ id }) => apartToolIds.has(id))
      ? undefined
      : scriptStepOf(items.filter(isToolExecution).map(toGroupableCall));
  const isBelowHookRow = ({ mergedRows }: ToolSummaryRowSource) =>
    mergedRows.some(({ startId }) => hookRowStarts.has(startId));
  const merged: ToolSummaryRowSource[] = [];
  let start = 0;
  while (start < rows.length) {
    const step = stepOf(rows[start]!);
    if (!step) {
      merged.push(rows[start]!);
      start += 1;
      continue;
    }
    let end = start + 1;
    while (
      end < rows.length &&
      stepOf(rows[end]!)?.key === step.key &&
      !isBelowHookRow(rows[end]!)
    ) {
      end += 1;
    }
    const run = rows.slice(start, end);
    const items = run.flatMap((source) => source.items);
    const title =
      items.filter(isToolExecution).length > 1
        ? getScriptStepTitle(step.step)
        : undefined;
    if (title === undefined) {
      merged.push(...run);
    } else {
      merged.push({
        row: {
          kind: 'block',
          title,
          rows: run.flatMap<RowOf<ToolSummaryRowModel>>((own) =>
            own.row.kind === 'site' ? own.row.calls.map(callRow) : [own]
          ),
        },
        items,
        mergedRows: run.flatMap((source) => source.mergedRows),
      });
    }
    start = end;
  }
  return merged;
}

/**
 * Folds one run of tool calls (and the thinking the view draws) between two
 * messages into rows: the rows the grouping desktop uses makes. With
 * `scriptSites`, the calls a Script made from one call site fold too, and
 * Concise draws the rows once `mergeStepRows` has merged each `//` step's.
 */
export function buildToolSummaryRows(
  run: readonly TranscriptItem[],
  rollSearchIntoExecute: boolean,
  {
    scriptSites = false,
    shellSearchDialect,
  }: {
    scriptSites?: boolean;
    /** The shell the Execute calls ran in, which can be another machine's. */
    shellSearchDialect: ShellSearchDialect;
  }
): ToolSummaryRowSource[] {
  const { groupingItems, messagesOf } = toGroupingItems(run);
  return reduceGroupedRenderItems(groupingItems, rollSearchIntoExecute, {
    shellSearchDialect,
  }).flatMap((reduced) =>
    (scriptSites
      ? kindRows(reduced, messagesOf, true, conciseRowsForToolCalls)
      : kindRows(reduced, messagesOf, true, kindRowsForToolCalls)
    ).map(({ row, items }) => toRowSource(row, items))
  );
}

/**
 * The rows one Minimal line tallies: by kind alone, never by Script step.
 * Minimal never draws thinking, so a group keeps its opening thoughts in its
 * count.
 */
export function buildToolRunRows(
  run: readonly TranscriptItem[],
  rollSearchIntoExecute: boolean,
  shellSearchDialect: ShellSearchDialect
): ToolKindRowModel[] {
  const { groupingItems, messagesOf } = toGroupingItems(run);
  return reduceGroupedRenderItems(groupingItems, rollSearchIntoExecute, {
    shellSearchDialect,
  }).flatMap((reduced) =>
    kindRows(reduced, messagesOf, false, kindRowsForToolCalls).map(
      ({ row }) => row
    )
  );
}

// ---------- labels ----------

function t(key: string, options?: Record<string, unknown>): string {
  return getI18n().t(key, options);
}

function translateSummary(
  key: ToolSummaryKey,
  options?: { count: number }
): string {
  return t(`common:toolSummary.${key}`, options);
}

function getLocale(): string {
  return getI18n().language;
}

function capitalize(text: string): string {
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function cleanText(text: string): string {
  return sanitizeTerminalDisplayText(text).replace(/\s+/g, ' ').trim();
}

/** `text` with each path under the working directory written from it. */
function relativizeFilePaths(text: string): string {
  const cwd = getAgentWorkingDirectory().replace(/[\\/]+$/, '');
  if (!cwd) return text;
  // Either separator stands for the other, as Windows reads them, throughout
  // the prefix.
  const escaped = cwd
    .split(/[\\/]+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
    .join('[\\\\/]+');
  // Only where a path starts, so a cwd of `/app` leaves `/usr/src/app/x` whole.
  return text.replace(
    new RegExp(`(^|[\\s'"\`(=:,[])${escaped}[\\\\/]`, 'g'),
    '$1'
  );
}

function getStringInput(
  input: Record<string, unknown> | undefined,
  key: string
): string | undefined {
  const value = input?.[key];
  return typeof value === 'string' && value.trim().length > 0
    ? value
    : undefined;
}

function isCallInterrupted(call: ToolExecution): boolean {
  return getCallState(call) === ToolCallState.Interrupted;
}

function isCallFailed(call: ToolExecution): boolean {
  return getCallState(call) === ToolCallState.Failed;
}

function completedWithoutError(
  call: ToolExecution,
  state: ToolCallState
): boolean {
  return (
    call.status === ToolCallStatus.Completed &&
    call.isError !== true &&
    state !== ToolCallState.Interrupted
  );
}

/**
 * Whether a call opens under its fullscreen Concise row: a Read has nothing
 * to show past the extent its row names unless it failed, and a Grep, Glob
 * or LS opens to what it found once done, since in fullscreen Ctrl+O folds
 * rows rather than opening the Detailed transcript.
 */
export function isOpenableCall(call: ToolExecution): boolean {
  const state = getCallState(call);
  if (call.toolName === TOOL_LLM_ID_READ) return state === ToolCallState.Failed;
  if (SEARCH_TOOL_NAMES.has(call.toolName)) {
    return state === ToolCallState.Failed || state === ToolCallState.Done;
  }
  return true;
}

function getSubagentType(call: ToolExecution): string {
  return (
    getStringInput(call.toolInput, 'subagent_type')?.trim().toLowerCase() ??
    'subagent'
  );
}

/** English plural of a subagent type, which is an identifier on every locale. */
function pluralizeSubagentType(type: string, count: number): string {
  if (count === 1) return type;
  if (/[^aeiou]y$/.test(type)) return `${type.slice(0, -1)}ies`;
  if (/(s|x|z|ch|sh)$/.test(type)) return `${type}es`;
  return `${type}s`;
}

/** "2 workers", "1 explorer": one clause per subagent type. */
function describeSubagentTypes(calls: readonly ToolExecution[]): string[] {
  return countSubagentTypes(calls.map(getSubagentType)).map(({ type, count }) =>
    t('common:toolSummary.subagentCount', {
      count,
      type: pluralizeSubagentType(type, count),
    })
  );
}

function getCallTag(call: ToolExecution): string {
  if (call.toolName === TOOL_LLM_ID_TASK) {
    return capitalize(getSubagentType(call));
  }
  return getNamespacedToolName(call.toolName)?.namespace ?? call.toolName;
}

/** An Execute call's summary as its title reads it, where it gave one. */
function getExecuteSummary(call: ToolExecution): string | undefined {
  const summary = call.toolInput?.summary;
  return typeof summary === 'string' && summary.trim().length > 0
    ? cleanText(summary)
    : undefined;
}

/**
 * An Execute call that settled without giving a summary, titled "Run
 * command": it ran, or it never ran and so draws its row with no answer.
 */
function isUnsummarizedExecuteDone(call: ToolExecution): boolean {
  return (
    call.toolInput?.summary === undefined &&
    !isLiveToolExecutionForTranscript(call) &&
    (call.result !== undefined || getCallStop(call) !== undefined)
  );
}

function getExecuteTitle(call: ToolExecution): string {
  const summary = getExecuteSummary(call);
  if (summary !== undefined) return capitalize(summary);
  return isUnsummarizedExecuteDone(call)
    ? t('common:toolSummary.runCommand')
    : '';
}

interface FileChangeEntry {
  /** The file, or a key unique in its call when the change names none. */
  path: string;
  /** The change names its file, so `path` is one to show. */
  named: boolean;
  created: boolean;
  /** The patch did not apply to this file. */
  failed: boolean;
  /** Why the patch did not apply to this file, where it says. */
  error?: string;
  additions: number;
  deletions: number;
}

function buildFileChangeEntries(call: ToolExecution): FileChangeEntry[] {
  const changes = getFileChangePresentation({
    toolName: call.toolName,
    input: call.toolInput ?? {},
    result: call.result,
    isError: call.isError,
  });
  if (!changes || changes.length === 0) {
    const path = getStringInput(call.toolInput, 'file_path');
    return [
      {
        path: path ?? call.id,
        named: path !== undefined,
        created: call.toolName === TOOL_LLM_ID_CREATE,
        failed: false,
        additions: 0,
        deletions: 0,
      },
    ];
  }
  return changes.map((change, index) => {
    const created = change.operation === 'create';
    // Same count as the Expanded row's summary, so "+N" agrees across modes.
    const stats = getFileChangeDiffStats(change) ?? {
      additions: 0,
      deletions: 0,
    };
    return {
      path: change.filePath ?? `${call.id}:${index}`,
      named: change.filePath !== undefined,
      created,
      failed: change.outcome === 'failed',
      ...(change.error ? { error: change.error } : {}),
      additions: stats.additions,
      deletions: stats.deletions,
    };
  });
}

interface CachedFileChangeEntries {
  toolInput: ToolExecution['toolInput'];
  result: ToolExecution['result'];
  isError: ToolExecution['isError'];
  entries: FileChangeEntry[];
}

// A live row rebuilds its label on every render and reads each edit call's
// entries several times; parsing the result (and an ApplyPatch diff) each time
// dominates. Executions can be updated in place, so a hit also checks the
// fields the entries derive from.
const fileChangeEntriesCache = new WeakMap<
  ToolExecution,
  CachedFileChangeEntries
>();

function getFileChangeEntries(call: ToolExecution): FileChangeEntry[] {
  const cached = fileChangeEntriesCache.get(call);
  if (
    cached &&
    cached.toolInput === call.toolInput &&
    cached.result === call.result &&
    cached.isError === call.isError
  ) {
    return cached.entries;
  }
  const entries = buildFileChangeEntries(call);
  fileChangeEntriesCache.set(call, {
    toolInput: call.toolInput,
    result: call.result,
    isError: call.isError,
    entries,
  });
  return entries;
}

/**
 * A call's Concise title, `nested` as in a group, and whether it names
 * every input the call was given, so its opened output needs no input line
 * above it.
 */
export function getCallTitle(
  call: ToolExecution,
  nested: boolean
): { title: string; namesInput: boolean } {
  const input = call.toolInput;
  const showsAll = (shown: readonly string[]) =>
    Object.entries(input ?? {}).every(
      ([key, value]) => value === undefined || shown.includes(key)
    );
  switch (call.toolName) {
    case TOOL_LLM_ID_READ:
    case TOOL_LLM_ID_LS: {
      const path =
        getStringInput(input, 'file_path') ??
        getStringInput(input, 'directory_path');
      return {
        title: path ? cleanText(truncateFilePath(path)) : '',
        namesInput: true,
      };
    }
    case TOOL_LLM_ID_GREP: {
      const namesInput = showsAll(['pattern', 'path', 'folder']);
      const pattern = getStringInput(input, 'pattern');
      if (!pattern) return { title: '', namesInput };
      const where =
        getStringInput(input, 'path') ?? getStringInput(input, 'folder');
      const quoted = `"${cleanText(pattern)}"`;
      // The working directory shortens to nothing, as if no folder was given.
      const folder = where ? cleanText(truncateFilePath(where)) : '';
      return {
        title: folder
          ? t('common:toolSummary.patternInPath', {
              pattern: quoted,
              path: folder,
            })
          : quoted,
        namesInput,
      };
    }
    case TOOL_LLM_ID_GLOB: {
      const patterns = input?.patterns;
      const namesInput = showsAll(['patterns']);
      if (typeof patterns === 'string') {
        return { title: cleanText(patterns), namesInput };
      }
      return {
        title: Array.isArray(patterns)
          ? cleanText(
              patterns
                .filter((p): p is string => typeof p === 'string')
                .join(', ')
            )
          : '',
        namesInput,
      };
    }
    case TOOL_LLM_ID_WEB_SEARCH: {
      const query = getBuiltInNetworkToolInputPreview(
        call.toolName,
        input ?? {}
      );
      return { title: query ? `"${cleanText(query)}"` : '', namesInput: true };
    }
    case TOOL_LLM_ID_FETCH_URL:
      return { title: t('common:toolSummary.fetchContent'), namesInput: false };
    case SKILL_TOOL_NAME: {
      const skill = getStringInput(input, 'skill');
      return { title: skill ? `"${cleanText(skill)}"` : '', namesInput: true };
    }
    case TOOL_LLM_ID_EXECUTE: {
      // A grouped command names its command: the header carries the summary.
      const command = getStringInput(input, 'command');
      return {
        title: nested && command ? cleanText(command) : getExecuteTitle(call),
        // The title is the command's one row: a heredoc's later lines are cut.
        namesInput: nested && !command?.includes('\n'),
      };
    }
    case TOOL_LLM_ID_EDIT:
    case TOOL_LLM_ID_CREATE:
    case TOOL_LLM_ID_APPLY_PATCH:
      return {
        title: cleanText(
          [
            ...new Set(
              getFileChangeEntries(call)
                .filter((entry) => entry.named)
                .map((entry) => basename(entry.path))
            ),
          ].join(', ')
        ),
        namesInput: false,
      };
    case TOOL_LLM_ID_TASK:
      return {
        title: cleanText(getStringInput(input, 'description') ?? ''),
        namesInput: true,
      };
    default: {
      const namespaced = getNamespacedToolName(call.toolName);
      if (namespaced) {
        return {
          title: `${TOOL_NAMESPACE_ARROW} ${namespaced.capability}`,
          namesInput: false,
        };
      }
      return {
        title: cleanText(
          getStringInput(input, '__summary') ??
            getStringInput(input, 'summary') ??
            getStringInput(input, 'description') ??
            ''
        ),
        namesInput: false,
      };
    }
  }
}

function diffStatSegments(
  additions: number,
  deletions: number
): ToolRowSegment[] {
  return [
    ...(additions > 0
      ? [{ text: ` +${additions}`, tone: ToolRowTone.Added }]
      : []),
    ...(deletions > 0
      ? [{ text: ` -${deletions}`, tone: ToolRowTone.Removed }]
      : []),
  ];
}

/** What a call waiting on a review says it waits for. */
export function getWaitingTail(call: ToolExecution): string {
  if (isConnectorOrMcpToolName(call.toolName)) {
    return t('common:toolSummary.approvalRequired');
  }
  return call.toolName === TOOL_LLM_ID_FETCH_URL ||
    call.toolName === TOOL_LLM_ID_EXIT_SPEC_MODE
    ? t('common:toolSummary.awaitingReview')
    : t('common:toolSummary.pendingReview');
}

/** AskUser waits on its own form, not on a review. */
export function isAwaitingReview(
  call: ToolExecution,
  pendingPermissionToolIds: ReadonlySet<string> | undefined
): boolean {
  return (
    pendingPermissionToolIds?.has(call.id) === true &&
    call.toolName !== TOOL_LLM_ID_ASK_USER
  );
}

/** A group with a call waiting for approval says so after its header. */
function groupReviewTail(
  calls: readonly ToolExecution[],
  pendingPermissionToolIds: ReadonlySet<string> | undefined
): ToolRowSegment[] {
  const waiting = calls.find((call) =>
    isAwaitingReview(call, pendingPermissionToolIds)
  );
  return waiting
    ? [{ text: `  ${getWaitingTail(waiting)}`, tone: ToolRowTone.Warning }]
    : [];
}

/**
 * A file change's tag and file name, as its row and a Minimal line give
 * them; a change that names no file is the call's, under its own tag.
 */
function fileChangeLabel(
  call: ToolExecution,
  entry: FileChangeEntry
): {
  tag: string;
  name: string;
} {
  if (!entry.named) return { tag: getCallTag(call), name: '' };
  return {
    tag: entry.created ? TOOL_LLM_ID_CREATE : TOOL_LLM_ID_EDIT,
    name: cleanText(basename(entry.path)),
  };
}

/** A file change's result record, which a version that cannot read it gives raw. */
function isJsonRecord(text: string): boolean {
  if (!text.trimStart().startsWith('{')) return false;
  const record = tryParseJson(text);
  return typeof record === 'object' && record !== null;
}

/**
 * The first line of an error, or the first after it when it is a heading
 * over the details: `Failed to apply patch to all files:`.
 */
function findErrorLine(text: string): string | undefined {
  const first = findLine(text);
  if (!first?.endsWith(':')) return first;
  return findLine(text.slice(text.indexOf(first) + first.length)) ?? first;
}

/** The file a change of more than one file missed first, which its reason names. */
interface MissedFile {
  name: string;
  /** Its row is the call's last, which the reason sits under. */
  last: boolean;
}

/** Why a file change failed: the error of the first file it missed. */
function getFileChangeError(
  call: ToolExecution,
  text: string
): { line: string | undefined; file?: MissedFile } {
  const entries = getFileChangeEntries(call);
  const missed = entries.find((entry) => entry.failed && entry.error);
  const error = missed?.error ?? text;
  if (isJsonRecord(error)) return { line: undefined };
  const line = findErrorLine(stripErrorEnvelope(error));
  return missed?.named && entries.length > 1
    ? {
        line,
        file: {
          name: fileChangeLabel(call, missed).name,
          last: missed === entries.at(-1),
        },
      }
    : { line };
}

/** The longest reason kept: a row is never wider, and output can be one long line. */
const FAILURE_REASON_MAX_LENGTH = 512;

/** What a failed call's result says, read without the display language or working directory. */
interface CallFailure {
  /** A command's exit code, where its result gives one. */
  code: number | null;
  /** The first line of its error. */
  line: string | undefined;
  /** A command denied for missing risk parameters, whose reason is worded in the display language. */
  riskDenied: boolean;
  file?: MissedFile;
}

function readCallFailure(call: ToolExecution): CallFailure {
  const text = toolResultDisplayText(call.result);
  const execute = call.toolName === TOOL_LLM_ID_EXECUTE;
  const code = execute ? getExecuteExitCode(text) : null;
  // A call that never ran gives its reason in its tail.
  if (!isCallFailed(call) || getCallStop(call) !== undefined) {
    return { code, line: undefined, riskDenied: false };
  }
  if (execute && isExecuteMissingRiskParamsRejection(text)) {
    return { code, line: undefined, riskDenied: true };
  }
  let line: string | undefined;
  let file: MissedFile | undefined;
  if (execute) {
    line = getCommandErrorLine(text);
  } else if (FILE_EDIT_TOOL_NAMES.has(call.toolName)) {
    ({ line, file } = getFileChangeError(call, text));
  } else {
    line = findLine(stripExecuteFailedLine(stripErrorEnvelope(text)));
  }
  return {
    code,
    line: line?.slice(0, FAILURE_REASON_MAX_LENGTH),
    riskDenied: false,
    ...(file ? { file } : {}),
  };
}

interface CachedCallFailure {
  toolInput: ToolExecution['toolInput'];
  result: ToolExecution['result'];
  isError: ToolExecution['isError'];
  status: ToolExecution['status'];
  failure: CallFailure;
}

// Every build of a failed call's row reads why it failed, and a command's
// output can run to megabytes, so each result is read once. Executions can be
// updated in place, so a hit also checks the fields the failure derives from.
const callFailureCache = new WeakMap<ToolExecution, CachedCallFailure>();

function getCallFailure(call: ToolExecution): CallFailure {
  const cached = callFailureCache.get(call);
  if (
    cached &&
    cached.toolInput === call.toolInput &&
    cached.result === call.result &&
    cached.isError === call.isError &&
    cached.status === call.status
  ) {
    return cached.failure;
  }
  const failure = readCallFailure(call);
  callFailureCache.set(call, {
    toolInput: call.toolInput,
    result: call.result,
    isError: call.isError,
    status: call.status,
    failure,
  });
  return failure;
}

/** The exit code a failed command's label gives, if any. */
function getFailedExitCode(call: ToolExecution): number | undefined {
  if (call.toolName !== TOOL_LLM_ID_EXECUTE) return undefined;
  const { code } = getCallFailure(call);
  // A command that exited 0 failed by policy, as a sandbox denial, which its
  // reason gives; the code explains nothing.
  return code === null || code === 0 ? undefined : code;
}

/** What a failed call's row ends with: a command's exit code, where it gave one. */
export function getFailedTail(call: ToolExecution): string {
  if (call.toolName === TOOL_LLM_ID_EXECUTE) {
    return getExecuteFailedLabel(getFailedExitCode(call) ?? null);
  }
  return FILE_EDIT_TOOL_NAMES.has(call.toolName)
    ? t('common:toolSummary.errorEditingFile')
    : t('common:toolSummary.error');
}

/**
 * The muted line that says why a call failed, at `indent`. It names the file
 * a patch missed unless `rowPerFile`, the call's row for each file, end
 * with that file's.
 */
function describeReasonLine(
  call: ToolExecution,
  indent: number,
  rowPerFile: boolean
): ToolRowLine | undefined {
  const { line, riskDenied, file } = getCallFailure(call);
  const reason = riskDenied
    ? t('errors:execute.missingRiskParams')
    : line && cleanText(relativizeFilePaths(line));
  if (!reason) return undefined;
  return {
    indent,
    segments: [
      {
        text:
          file && !(rowPerFile && file.last)
            ? `${file.name}: ${reason}`
            : reason,
        tone: ToolRowTone.Muted,
        fit: true,
      },
    ],
  };
}

/** The muted line under a failed call's own rows that says why it failed. */
export function describeFailureReasonLine(
  call: ToolExecution
): ToolRowLine | undefined {
  return describeReasonLine(call, TOOL_RESULT_INDENT, true);
}

/** The muted line under a failed call a group lists in one row that says why it failed. */
export function describeListedFailureReasonLine(
  call: ToolExecution
): ToolRowLine | undefined {
  return describeReasonLine(call, TOOL_SUMMARY_ITEM_REASON_INDENT, false);
}

/**
 * What a call that never ran says in its tail: the first line of the reason
 * it holds, or a command denied for missing risk parameters as Expanded
 * words it.
 */
function describeNeverRunReason(call: ToolExecution, reason: string): string {
  if (
    call.toolName === TOOL_LLM_ID_EXECUTE &&
    isExecuteMissingRiskParamsRejection(reason)
  ) {
    return t('errors:execute.missingRiskParams');
  }
  const line = findLine(reason);
  return line ? cleanText(line) : '';
}

/** The state a call ends its row with: failure, interruption or a review wait. */
function callStateTail(
  call: ToolExecution,
  state: ToolCallState,
  pendingPermissionToolIds: ReadonlySet<string> | undefined
): ToolRowSegment[] {
  const stop = getCallStop(call);
  // A hook's stop is no failure, in whatever state the call settled.
  if (stop?.kind === CallStopKind.HookStop) {
    return [
      {
        text: `  ${getHookStopText(stop.reason, 'tail')}`,
        tone: ToolRowTone.Muted,
      },
    ];
  }
  switch (state) {
    case ToolCallState.Failed: {
      // A call that never ran is no failure: it gives the reason it holds.
      const reason =
        stop?.kind === CallStopKind.Rejected
          ? describeNeverRunReason(call, stop.reason)
          : '';
      const code = reason ? undefined : getFailedExitCode(call);
      return [
        {
          text: `  ${reason || getFailedTail(call)}`,
          tone: ToolRowTone.Error,
          keep: true,
          ...(code === undefined
            ? {}
            : {
                short: `  ${t('common:missionControl.compactOutcome.exitCode', { code })}`,
              }),
        },
      ];
    }
    case ToolCallState.Interrupted:
      return [
        {
          text: `  ${t('common:toolSummary.interruptedTail')}`,
          tone: ToolRowTone.Muted,
        },
      ];
    default:
      return isAwaitingReview(call, pendingPermissionToolIds)
        ? [{ text: `  ${getWaitingTail(call)}`, tone: ToolRowTone.Warning }]
        : [];
  }
}

/** The URL a FetchUrl call names, which its row draws after its title. */
function getFetchedUrl(call: ToolExecution): string | undefined {
  return call.toolName === TOOL_LLM_ID_FETCH_URL
    ? getBuiltInNetworkToolInputPreview(call.toolName, call.toolInput ?? {})
    : undefined;
}

/** The summed ` +a -d` of the file edits among `calls` that applied. */
function editsDiffStat(calls: readonly ToolExecution[]): ToolRowSegment[] {
  const entries = calls
    .filter(
      (call) =>
        FILE_EDIT_TOOL_NAMES.has(call.toolName) &&
        completedWithoutError(call, getCallState(call))
    )
    .flatMap(getFileChangeEntries);
  return diffStatSegments(
    entries.reduce((sum, entry) => sum + entry.additions, 0),
    entries.reduce((sum, entry) => sum + entry.deletions, 0)
  );
}

/** A call's rows: one, or one for each file of a patch. */
/**
 * A command's summary is the model's; a failed one also shows what ran,
 * unless the summary already is the command.
 */
function failedCommandDetail(call: ToolExecution): string {
  if (call.toolName !== TOOL_LLM_ID_EXECUTE || !isCallFailed(call)) return '';
  const command = cleanText(getStringInput(call.toolInput, 'command') ?? '');
  return command === getExecuteSummary(call) ? '' : command;
}

function describeCallRows(
  call: ToolExecution,
  context: ToolSummaryRowContext
): ToolRowLine[] {
  const { title } = getCallTitle(call, false);
  if (call.toolName === TOOL_LLM_ID_EXECUTE && title.length === 0) {
    return [];
  }
  const waiting = context.pendingPermissionToolIds?.has(call.id) === true;
  const state = getCallState(call);
  const tail = callStateTail(call, state, context.pendingPermissionToolIds);
  const shimmer =
    context.live && isLiveToolExecutionForTranscript(call) && !waiting;

  // Desktop prints one file-change row per file of an ApplyPatch call.
  if (call.toolName === TOOL_LLM_ID_APPLY_PATCH) {
    const completed = completedWithoutError(call, state);
    const entries = getFileChangeEntries(call);
    // The failed record may be one this version cannot read and so draws no
    // row at all.
    const failedByRecords = completed && state === ToolCallState.Failed;
    const outcome = (entry: FileChangeEntry): ToolRowSegment[] => {
      const stat = diffStatSegments(entry.additions, entry.deletions);
      if (failedByRecords) return entry.failed ? tail : stat;
      return [...(completed ? stat : []), ...tail];
    };
    return entries.map((entry) => {
      const { tag, name } = fileChangeLabel(call, entry);
      return {
        indent: TOOL_SUMMARY_ROW_INDENT,
        segments: [
          { text: tag, tone: ToolRowTone.Action, bold: true, shimmer },
          ...(name
            ? [
                { text: ' ', tone: ToolRowTone.Text },
                { text: name, tone: ToolRowTone.Text, fit: true },
              ]
            : []),
          ...outcome(entry),
        ],
      };
    });
  }

  const url = getFetchedUrl(call);
  const detail = url === undefined ? failedCommandDetail(call) : cleanText(url);
  const segments: ToolRowSegment[] = [
    { text: getCallTag(call), tone: ToolRowTone.Action, bold: true, shimmer },
    ...(title
      ? [
          { text: ' ', tone: ToolRowTone.Text },
          { text: title, tone: ToolRowTone.Text, fit: url === undefined },
        ]
      : []),
    ...(detail
      ? [
          {
            text: `  ${detail}`,
            tone: ToolRowTone.Muted,
            fit: true,
            // A command is extra to the call's title; a URL is what it names.
            ...(url === undefined ? { short: '' } : {}),
          },
        ]
      : []),
    ...editsDiffStat([call]),
    ...tail,
  ];
  return [{ indent: TOOL_SUMMARY_ROW_INDENT, segments }];
}

/** The rows a step's row merged, or a call site's calls, each its own row. */
export function ownRows(
  row: ToolSummaryRowModel
): RowOf<ToolSummaryRowModel>[] {
  if (row.kind === 'block') return row.rows;
  return row.kind === 'site' ? row.calls.map(callRow) : [];
}

/**
 * Of the calls in `items`, a group's settled commands that each ran one
 * search, by id, as the Grep, Glob or LS call the grouping read it as, the
 * way scrollback's Expanded rows draw it. A command that ran several searches
 * stays the command, as does one its search reads apart from: the header
 * counts the command's outcome, and an older search that found nothing failed
 * as a command.
 */
export function getListedSearches(
  row: ToolSummaryRowModel,
  items: readonly TranscriptItem[]
): ReadonlyMap<string, ToolExecution> {
  const searches = new Map<string, ToolExecution>();
  // A running group previews only its newest calls, so only those are read.
  const shown = new Set<string>();
  for (const item of items) {
    if (isToolExecution(item)) shown.add(item.id);
  }
  if (shown.size === 0) return searches;
  const labelCalls =
    row.kind === 'exploration'
      ? row.labelCalls
      : ownRows(row).flatMap(({ row: own }) =>
          own.kind === 'exploration' ? own.labelCalls : []
        );
  const callsPerExecution = new Map<string, number>();
  for (const { execution } of labelCalls) {
    if (!shown.has(execution.id)) continue;
    callsPerExecution.set(
      execution.id,
      (callsPerExecution.get(execution.id) ?? 0) + 1
    );
  }
  for (const call of labelCalls) {
    const { execution } = call;
    if (
      call.name === execution.toolName ||
      callsPerExecution.get(execution.id) !== 1 ||
      isLiveToolExecutionForTranscript(execution) ||
      (call.isError === true) !== (execution.isError === true)
    ) {
      continue;
    }
    searches.set(
      execution.id,
      asSearchExecution(execution, {
        toolName: call.name,
        input: call.input,
        result:
          typeof call.result === 'string' ? call.result : execution.result,
        isError: call.isError === true,
      })
    );
  }
  return searches;
}

/**
 * A group's calls and thoughts in `items`, one muted row each, each command
 * in `searches` as its search. A failed search keeps its command's
 * tail, which gives the exit code. With `ownTitles`, each call is titled as
 * its own row titles it, as a folded group names its failed calls.
 */
export function describeToolSummaryItemRows(
  items: readonly TranscriptItem[],
  context: ToolSummaryRowContext,
  searches: ReadonlyMap<string, ToolExecution>,
  ownTitles: boolean
): ToolRowLine[] {
  return items.map((item, index) => {
    let tag: string;
    let title: string;
    let detail = '';
    let running: boolean;
    let tail: ToolRowSegment[] = [];
    if (isToolExecution(item)) {
      const listed = searches.get(item.id) ?? item;
      tag = getCallTag(listed);
      ({ title } = getCallTitle(listed, !ownTitles));
      if (ownTitles) detail = failedCommandDetail(listed);
      running = isLiveToolExecutionForTranscript(listed);
      const state = getCallState(listed);
      // A shell search's output doesn't say whether it lists files or
      // matching lines, so its search gets no count.
      const found =
        listed === item && completedWithoutError(listed, state)
          ? describeExplorationOutcome(listed)
          : undefined;
      tail = [
        ...editsDiffStat([listed]),
        ...(found ? [{ text: `  ${found}`, tone: ToolRowTone.Muted }] : []),
        ...callStateTail(
          state === ToolCallState.Failed ? item : listed,
          state,
          context.pendingPermissionToolIds
        ),
      ];
    } else {
      running = item.isStreaming === true;
      tag = running
        ? t('common:toolSummary.thinkingTag')
        : t('common:toolSummary.thoughtTag');
      const durationMs = item.thinkingBlock?.durationMs;
      title =
        !running && durationMs !== undefined
          ? t('common:toolSummary.thoughtFor', {
              duration: `${Math.max(1, Math.round(durationMs / 1000))}s`,
            })
          : '';
    }
    const padded = padEndByDisplayWidth(tag, TOOL_SUMMARY_PREVIEW_TAG_WIDTH);
    return {
      indent: TOOL_RESULT_INDENT,
      segments: [
        {
          text:
            index === 0
              ? TOOL_SUMMARY_ITEM_MARK
              : ' '.repeat(
                  TOOL_SUMMARY_ITEM_REASON_INDENT - TOOL_RESULT_INDENT
                ),
          tone: ToolRowTone.Muted,
        },
        {
          text: tag,
          tone: ToolRowTone.Muted,
          shimmer: context.live && running,
        },
        {
          text: padded === tag ? ' ' : padded.slice(tag.length),
          tone: ToolRowTone.Muted,
        },
        { text: title, tone: ToolRowTone.Muted, fit: true },
        ...(detail
          ? [
              {
                text: `  ${detail}`,
                tone: ToolRowTone.Muted,
                fit: true,
                short: '',
              },
            ]
          : []),
        ...tail,
      ],
    };
  });
}

type ChipState = ToolCallState | ToolCallOutcome;
type OutcomeState = ChipState;

const STATE_CHIPS: Record<ChipState, { key: string; tone: ToolRowTone }> = {
  [ToolCallState.Failed]: {
    key: 'common:toolDisplay.countFailed',
    tone: ToolRowTone.Error,
  },
  [ToolCallState.Interrupted]: {
    key: 'common:toolSummary.interrupted',
    tone: ToolRowTone.Muted,
  },
  [ToolCallState.Running]: {
    key: 'common:toolSummary.countRunning',
    tone: ToolRowTone.Text,
  },
  [ToolCallState.Waiting]: {
    key: 'common:toolSummary.countWaiting',
    tone: ToolRowTone.Text,
  },
  [ToolCallState.Done]: {
    key: 'common:toolSummary.countDone',
    tone: ToolRowTone.Muted,
  },
  [ToolCallOutcome.HookStopped]: {
    key: 'common:toolSummary.stoppedByHook',
    tone: ToolRowTone.Muted,
  },
  [ToolCallOutcome.Rejected]: {
    key: 'common:toolSummary.rejected',
    tone: ToolRowTone.Muted,
  },
};

/**
 * How a call ended, when not as asked: what a kind row counts, and the calls
 * a step or call-site row lists.
 */
const OUTCOME_STATES: readonly ChipState[] = [
  ToolCallState.Failed,
  ToolCallState.Interrupted,
  ToolCallOutcome.HookStopped,
  ToolCallOutcome.Rejected,
];

/** A step row counts every state, so its header reads as its progress. */
const STEP_STATES: readonly ChipState[] = [
  ...Object.values(ToolCallState),
  ToolCallOutcome.HookStopped,
  ToolCallOutcome.Rejected,
];

/**
 * The outcome a call in `state` counts toward, in every view's counts: one
 * a hook stopped, or one rejected before it ran with a reason of its own,
 * neither of which is a failure.
 */
export function getOutcomeState(
  state: ToolCallState,
  stop: CallStop | undefined
): OutcomeState {
  switch (stop?.kind) {
    case CallStopKind.HookStop:
      return ToolCallOutcome.HookStopped;
    case CallStopKind.Rejected:
      return ToolCallOutcome.Rejected;
    default:
      return state;
  }
}

function getCallOutcome(call: ToolExecution): OutcomeState {
  return getOutcomeState(getCallState(call), getCallStop(call));
}

/**
 * The count of each outcome in `named`, the ones a call can end badly in
 * unless given, worded in the active language.
 */
export function stateCounts(
  states: readonly OutcomeState[],
  named: readonly ChipState[] = OUTCOME_STATES
): { state: ChipState; count: number; text: string; tone: ToolRowTone }[] {
  return STEP_STATES.flatMap((chip) => {
    const count = named.includes(chip)
      ? states.filter((state) => state === chip).length
      : 0;
    return count === 0
      ? []
      : [
          {
            state: chip,
            count,
            text: t(STATE_CHIPS[chip].key, { count }),
            tone: STATE_CHIPS[chip].tone,
          },
        ];
  });
}

/** The state counts a header ends with; `states` is the ones it names. */
function stateChips(
  calls: readonly ToolExecution[],
  states: readonly ChipState[]
): ToolRowSegment[] {
  return stateCounts(
    calls.map((call) => getOutcomeState(getCallState(call), getCallStop(call))),
    states
  ).map(({ text, tone }) => ({ text: `  ${text}`, tone }));
}

function actionSegment(text: string, active: boolean): ToolRowSegment {
  return { text, tone: ToolRowTone.Action, bold: true, shimmer: active };
}

/** Joins clauses with the locale's list separators ("A and B", "A, B, and C"). */
function joinClauses(
  clauses: readonly ToolRowSegment[][],
  locale: string
): ToolRowSegment[] {
  if (clauses.length <= 1) return clauses[0] ?? [];
  const marks = clauses.map((_, index) => `\u0001${index}\u0001`);
  let rest = formatList(marks, locale);
  const segments: ToolRowSegment[] = [];
  marks.forEach((mark, index) => {
    const at = rest.indexOf(mark);
    if (at > 0)
      segments.push({ text: rest.slice(0, at), tone: ToolRowTone.Text });
    segments.push(...clauses[index]!);
    rest = rest.slice(at + mark.length);
  });
  if (rest) segments.push({ text: rest, tone: ToolRowTone.Text });
  return segments;
}

type ClauseTenseOf = (
  kind: ToolRunClauseKind,
  clauseCalls: readonly ToolExecution[]
) => ToolRunClauseTense;

/**
 * Adds a clause led by a verb: capitalized and bold when it leads the label,
 * lower case after another clause, and animated while it is the live one.
 * An unrun clause has no verb, so `rest` drops the space it leads with.
 */
function pushVerbClause(
  clauses: ToolRowSegment[][],
  verbs: { past: string; present: string },
  tense: ToolRunClauseTense,
  [lead, ...more]: [ToolRowSegment, ...ToolRowSegment[]]
): void {
  switch (tense) {
    case ToolRunClauseTense.Unrun:
      clauses.push([{ ...lead, text: lead.text.trimStart() }, ...more]);
      return;
    case ToolRunClauseTense.Past:
    case ToolRunClauseTense.Present: {
      const present = tense === ToolRunClauseTense.Present;
      const first = clauses.length === 0;
      const verb = t(
        `common:toolSummary.${first ? '' : 'extra.'}${present ? verbs.present : verbs.past}`
      );
      clauses.push([
        first || present
          ? actionSegment(verb, present)
          : { text: verb, tone: ToolRowTone.Text },
        lead,
        ...more,
      ]);
      return;
    }
    default:
      assertNever(tense);
  }
}

/** Counts a group's skills without the verb that says they loaded. */
function withUnrunSkills(
  descriptor: ToolSummaryDescriptor
): ToolSummaryDescriptor {
  return {
    ...descriptor,
    extras: descriptor.extras.map((phrase) =>
      phrase.key === ToolSummaryKey.ExtraLoadedSkills ||
      phrase.key === ToolSummaryKey.ExtraLoadingSkills
        ? { key: ToolSummaryKey.Skills, count: phrase.count }
        : phrase
    ),
  };
}

/** The lead of a Minimal exploration or connector clause in its tense. */
function describeExplorationLead(
  descriptor: ToolSummaryDescriptor,
  { action, lead }: { action: string; lead: string },
  tense: ToolRunClauseTense
): ToolRowSegment[] {
  switch (tense) {
    case ToolRunClauseTense.Unrun:
      // A provider's count lives in its verb, so an unrun one keeps it.
      return [
        {
          text:
            'providers' in descriptor.lead
              ? `${t('common:toolSummary.actionsIn', { count: descriptor.action.count ?? 0 })} ${lead}`
              : lead,
          tone: ToolRowTone.Text,
        },
      ];
    case ToolRunClauseTense.Past:
    case ToolRunClauseTense.Present:
      return [
        actionSegment(action, tense === ToolRunClauseTense.Present),
        { text: ` ${lead}`, tone: ToolRowTone.Text },
      ];
    default:
      return assertNever(tense);
  }
}

function getFileChangeClauseKind(
  calls: readonly ToolExecution[]
): ToolRunClauseKind {
  const lastEntry = calls.flatMap(getFileChangeEntries).at(-1);
  return lastEntry?.created === true
    ? ToolRunClauseKind.Create
    : ToolRunClauseKind.Edit;
}

/**
 * "Edited 3 files +6 -3" and "created 1 file +20", edits first. A file no
 * edit applied to is left out of the count: "Edited 3 of 4 files".
 */
function pushFileChangeClauses(
  clauses: ToolRowSegment[][],
  calls: readonly ToolExecution[],
  tenseOf: ClauseTenseOf
): void {
  const edited = new Map<string, FileChangeEntry[]>();
  const created = new Map<string, FileChangeEntry[]>();
  const appliedEdits = new Set<string>();
  const appliedCreates = new Set<string>();
  // A patch can both edit and create, so each clause has its own calls.
  const editCalls = new Set<ToolExecution>();
  const createCalls = new Set<ToolExecution>();
  for (const call of calls) {
    const state = getCallState(call);
    const completed = completedWithoutError(call, state);
    for (const entry of getFileChangeEntries(call)) {
      (entry.created ? createCalls : editCalls).add(call);
      const bucket = entry.created ? created : edited;
      const entries = bucket.get(entry.path) ?? [];
      // A patch marks each file it missed; a running edit counts as applying,
      // as its clause reads in the present tense.
      if (completed ? !entry.failed : !OUTCOME_STATES.includes(state)) {
        (entry.created ? appliedCreates : appliedEdits).add(entry.path);
      }
      entries.push(
        completed ? entry : { ...entry, additions: 0, deletions: 0 }
      );
      bucket.set(entry.path, entries);
    }
  }

  const pushBucket = (
    bucket: Map<string, FileChangeEntry[]>,
    applied: ReadonlySet<string>,
    bucketCalls: ReadonlySet<ToolExecution>,
    kind: ToolRunClauseKind,
    verbs: { past: string; present: string }
  ) => {
    if (bucket.size === 0) return;
    const entries = [...bucket.values()].flat();
    const done = applied.size;
    pushVerbClause(clauses, verbs, tenseOf(kind, [...bucketCalls]), [
      {
        text: ` ${
          done === bucket.size
            ? translateSummary(ToolSummaryKey.Files, { count: bucket.size })
            : t('common:toolSummary.filesOf', { count: bucket.size, done })
        }`,
        tone: ToolRowTone.Text,
      },
      ...diffStatSegments(
        entries.reduce((sum, entry) => sum + entry.additions, 0),
        entries.reduce((sum, entry) => sum + entry.deletions, 0)
      ),
    ]);
  };
  pushBucket(edited, appliedEdits, editCalls, ToolRunClauseKind.Edit, {
    past: 'edited',
    present: 'editing',
  });
  pushBucket(created, appliedCreates, createCalls, ToolRunClauseKind.Create, {
    past: 'created',
    present: 'creating',
  });
}

function describeEditHeader(
  calls: readonly ToolExecution[],
  active: boolean
): ToolRowSegment[] {
  const clauses: ToolRowSegment[][] = [];
  const activeKind = active ? getFileChangeClauseKind(calls) : undefined;
  pushFileChangeClauses(clauses, calls, (kind) =>
    kind === activeKind ? ToolRunClauseTense.Present : ToolRunClauseTense.Past
  );
  return joinClauses(clauses, getLocale());
}

function describeTaskChecksHeader(
  calls: readonly ToolExecution[],
  active: boolean
): ToolRowSegment[] {
  const running = calls.filter((call) =>
    isLiveToolExecutionForTranscript(call)
  );
  let action: string;
  if (running.length > 0) {
    action = running.some((call) => call.toolInput?.block === true)
      ? t('common:toolSummary.waitingOn')
      : t('common:toolSummary.checkingOn');
  } else if (calls.every(isCallFailed)) {
    action = t('common:toolSummary.couldNotCheckOn');
  } else if (calls.every(isCallInterrupted)) {
    action = t('common:toolSummary.stoppedCheckingOn');
  } else {
    action = t('common:toolSummary.checkedOn');
  }
  return [
    actionSegment(action, active),
    {
      text: ` ${t('common:toolSummary.subagents', { count: calls.length })}`,
      tone: ToolRowTone.Text,
    },
  ];
}

/** The calls of a step's rows, in transcript order. */
function stepCalls(
  row: Extract<ToolSummaryRowModel, { kind: 'block' }>
): ToolExecution[] {
  return row.rows.flatMap(({ items }) => items.filter(isToolExecution));
}

/** Leading words every title must share before a merged title keeps them once. */
const MERGED_TITLE_MIN_SHARED_WORDS = 2;

/** Differing values a merged title lists before it counts the rest. */
const MERGED_TITLE_MAX_VALUES = 3;

/**
 * A call site row's title from its calls' titles: the title every call shares;
 * else the leading words every title shares (two or more) and the first three
 * values they differ in ("Run tests for api, cli, web"); else the first
 * title. `more` counts the distinct titles not named, which a surface draws
 * as `+N`. Undefined when no call has a title.
 */
function mergeCallTitles(
  titles: readonly string[]
): { text: string; more: number } | undefined {
  const distinct = [
    ...new Set(
      titles.map((title) => title.trim()).filter((title) => title.length > 0)
    ),
  ];
  const [first] = distinct;
  if (first === undefined) return undefined;
  if (distinct.length === 1) return { text: first, more: 0 };
  const words = distinct.map((title) => title.split(/\s+/));
  const firstWords = words[0]!;
  // Every title keeps at least one word of its own after the shared ones.
  const limit = Math.min(...words.map((titleWords) => titleWords.length)) - 1;
  const allShare = (index: number): boolean =>
    words.every((titleWords) => titleWords[index] === firstWords[index]);
  let shared = 0;
  while (shared < limit && allShare(shared)) shared++;
  if (shared < MERGED_TITLE_MIN_SHARED_WORDS) {
    return { text: first, more: distinct.length - 1 };
  }
  const values = words
    .slice(0, MERGED_TITLE_MAX_VALUES)
    .map((titleWords) => titleWords.slice(shared).join(' '));
  return {
    text: `${firstWords.slice(0, shared).join(' ')} ${values.join(', ')}`,
    more: distinct.length - values.length,
  };
}

function describeGroupHeader(
  row: Exclude<ToolSummaryRowModel, { kind: 'thinking' | 'call' }>,
  active: boolean
): ToolRowSegment[] {
  const locale = getLocale();
  switch (row.kind) {
    case 'exploration':
    case 'provider': {
      const descriptor =
        row.kind === 'provider'
          ? describeProviderRun(row.providers, row.calls.length, active)
          : describeToolSummaryGroup({
              toolCalls: row.labelCalls,
              thinkingCount: row.thinkingGroups.length,
              isActive: active,
              countReadsAsFiles: true,
            });
      if (!descriptor) return [];
      const label = renderToolSummaryLabel(
        descriptor,
        translateSummary,
        locale
      );
      return [
        actionSegment(label.action, active),
        ...(label.details
          ? [{ text: ` ${label.details}`, tone: ToolRowTone.Text, fit: true }]
          : []),
        ...stateChips(row.calls, OUTCOME_STATES),
      ];
    }
    case 'edits':
      return [
        ...describeEditHeader(row.calls, active),
        ...stateChips(row.calls, OUTCOME_STATES),
      ];
    case 'loop':
      return [
        ...row.summaries.flatMap((summary, index) => [
          ...(index > 0
            ? [{ text: ' → ', tone: ToolRowTone.Muted, fit: true }]
            : []),
          {
            ...actionSegment(capitalize(cleanText(summary)), active),
            fit: true,
          },
        ]),
        {
          text: ` ${translateSummary(ToolSummaryKey.Times, { count: row.times })}`,
          tone: ToolRowTone.Text,
        },
        ...stateChips(row.calls, OUTCOME_STATES),
      ];
    case 'tasks': {
      const settled = row.calls.filter(
        (call) => !isLiveToolExecutionForTranscript(call)
      ).length;
      const types = describeSubagentTypes(row.calls);
      return [
        actionSegment(
          active
            ? t('common:toolSummary.running')
            : t('common:toolSummary.ran'),
          active
        ),
        {
          text: ` ${formatList(types, locale)}`,
          tone: ToolRowTone.Text,
          fit: true,
        },
        ...stateChips(row.calls, [
          ToolCallState.Failed,
          ToolCallOutcome.Rejected,
        ]),
        { text: `  ${settled}/${row.calls.length}`, tone: ToolRowTone.Muted },
      ];
    }
    case 'task-checks':
      return describeTaskChecksHeader(row.calls, active);
    case 'block': {
      const calls = stepCalls(row);
      const thoughts = row.rows.reduce(
        (count, own) =>
          count +
          (own.row.kind === 'exploration' ? own.row.thinkingGroups.length : 0),
        0
      );
      return [
        {
          text: row.title,
          tone: ToolRowTone.Title,
          bold: true,
          shimmer: active,
          fit: 'fully',
        },
        ...editsDiffStat(calls),
        ...stateChips(calls, STEP_STATES),
        ...(thoughts > 0
          ? [
              {
                text: `  ${translateSummary(ToolSummaryKey.ExtraThought, {
                  count: thoughts,
                })}`,
                tone: ToolRowTone.Muted,
              },
            ]
          : []),
      ];
    }
    case 'site': {
      const title = mergeCallTitles(
        row.calls.map((call) => {
          const { title: callTitle } = getCallTitle(call, false);
          const url = getFetchedUrl(call);
          return url ? `${callTitle} ${cleanText(url)}` : callTitle;
        })
      );
      return [
        actionSegment(getCallTag(row.calls[0]!), active),
        ...(title
          ? [
              { text: ' ', tone: ToolRowTone.Text },
              {
                text: title.text,
                tone: ToolRowTone.Text,
                fit: 'fully' as const,
              },
              ...(title.more > 0
                ? [{ text: ` +${title.more}`, tone: ToolRowTone.Muted }]
                : []),
            ]
          : []),
        ...stateChips(row.calls, STEP_STATES),
      ];
    }
    default:
      return assertNever(row);
  }
}

/**
 * A live row reads in the present tense while it can still take calls or one
 * of its calls still runs.
 */
export function isToolSummaryRowActive(
  items: readonly TranscriptItem[],
  live: boolean,
  growing: boolean
): boolean {
  return live && (growing || items.some(isLiveTranscriptItem));
}

/**
 * A row's header with the lines `ended` lists under it on a lane,
 * so it reads as it prints; the last line closes the lane. A line's mark is
 * in the tone of the row it is a line of.
 */
function withOutcomeCalls(
  header: ToolRowLine,
  ended: { line: ToolRowLine; tone: ToolRowTone }[]
): ToolRowLine[] {
  if (ended.length === 0) return [header];
  return [
    {
      ...header,
      gutter: { glyph: ScriptLaneGlyph.Open, tone: ToolRowTone.Muted },
    },
    ...ended.map(({ line, tone }, index) => ({
      ...line,
      gutter: {
        glyph:
          index === ended.length - 1
            ? ScriptLaneGlyph.Close
            : ScriptLaneGlyph.Call,
        tone,
      },
    })),
  ];
}

/** A Concise row's own lines: a call's rows, or a group's header without its preview. */
export function describeToolSummaryHeader(
  row: ToolSummaryRowModel,
  context: ToolSummaryRowContext
): ToolRowLine[] {
  if (row.kind === 'thinking') return [];
  if (row.kind === 'call') return describeCallRows(row.call, context);
  return [
    {
      indent: TOOL_SUMMARY_ROW_INDENT,
      segments: [
        ...describeGroupHeader(row, context.active),
        ...groupReviewTail(
          row.kind === 'block' ? stepCalls(row) : row.calls,
          context.pendingPermissionToolIds
        ),
      ],
    },
  ];
}

/**
 * What a group lists under its header: the calls and thoughts it owns. Of a
 * row of subagent checks, which owns every check, only the latest of each
 * subagent.
 */
export function getToolSummaryRowMembers(
  row: Exclude<ToolSummaryRowModel, { kind: 'thinking' | 'call' }>,
  items: readonly TranscriptItem[]
): readonly TranscriptItem[] {
  return row.kind === 'task-checks' ? row.calls : items;
}

/**
 * The members an active group previews under its header: its newest. A step
 * or call-site row previews none, so it is never taller than the rows it
 * merges.
 */
export function getToolSummaryRowPreview(
  row: Exclude<ToolSummaryRowModel, { kind: 'thinking' | 'call' }>,
  items: readonly TranscriptItem[]
): readonly TranscriptItem[] {
  return row.kind === 'block' || row.kind === 'site'
    ? []
    : getToolSummaryRowMembers(row, items).slice(-TOOL_SUMMARY_PREVIEW_ROWS);
}

/** Whether a row draws nothing, like an Execute call that has no title yet. */
export function isToolSummaryRowEmpty(row: ToolSummaryRowModel): boolean {
  if (row.kind === 'block' || row.kind === 'site') {
    return ownRows(row).every((own) => isToolSummaryRowEmpty(own.row));
  }
  if (row.kind !== 'call' || row.call.toolName !== TOOL_LLM_ID_EXECUTE) {
    return false;
  }
  // Every row of the plan asks, so this skips building the title.
  const summary = getExecuteSummary(row.call);
  return summary === undefined
    ? !isUnsummarizedExecuteDone(row.call)
    : summary.length === 0;
}

/** Of a folded group's failed calls, how many it names under its header. */
const TOOL_SUMMARY_LISTED_FAILURES = 3;

/**
 * The failed calls a folded group names under its header, its first few, and
 * how many more failed, leaving out any that draws no row. A row of subagent
 * checks that all failed says it could not check, and its calls add nothing.
 */
export function getToolSummaryRowFailedMembers(
  row: Exclude<ToolSummaryRowModel, { kind: 'thinking' | 'call' }>,
  items: readonly TranscriptItem[]
): { listed: readonly ToolExecution[]; more: number } {
  if (row.kind === 'task-checks' && row.calls.every(isCallFailed)) {
    return { listed: [], more: 0 };
  }
  const failed = getToolSummaryRowMembers(row, items).filter(
    (item): item is ToolExecution =>
      isToolExecution(item) &&
      getCallOutcome(item) === ToolCallState.Failed &&
      !isToolSummaryRowEmpty(callRow(item).row)
  );
  return {
    listed: failed.slice(0, TOOL_SUMMARY_LISTED_FAILURES),
    more: Math.max(0, failed.length - TOOL_SUMMARY_LISTED_FAILURES),
  };
}

/** The muted "+N more failed" line after the failed calls a group names. */
export function describeMoreFailedLine(
  count: number,
  indent: number
): ToolRowLine {
  return {
    indent,
    segments: [
      {
        text: t('common:toolSummary.moreFailed', { count }),
        tone: ToolRowTone.Muted,
      },
    ],
  };
}

/**
 * The lines of a Concise tool row: its header and, for a failed call, why;
 * once a group has printed, a step's or call site's own rows that failed or
 * were interrupted, else its first failed calls (an active group's preview
 * already shows them); and the preview of an active group.
 */
export function describeToolSummaryRow(
  row: ToolSummaryRowModel,
  items: readonly TranscriptItem[],
  context: ToolSummaryRowContext
): ToolRowLine[] {
  const header = describeToolSummaryHeader(row, context);
  if (row.kind === 'thinking') return header;
  if (row.kind === 'call') {
    if (header.length === 0) return header;
    const reason = describeFailureReasonLine(row.call);
    return reason ? [...header, reason] : header;
  }
  const listFailedCalls = (): { line: ToolRowLine; tone: ToolRowTone }[] => {
    if (context.active) return [];
    const { listed, more } = getToolSummaryRowFailedMembers(row, items);
    return [
      ...listed.flatMap((call) => {
        const own = callRow(call);
        return describeToolSummaryRow(own.row, own.items, context);
      }),
      ...(more > 0
        ? [describeMoreFailedLine(more, TOOL_SUMMARY_ROW_INDENT)]
        : []),
    ].map((line) => ({ line, tone: ToolRowTone.Error }));
  };
  const listOwnRows = (): { line: ToolRowLine; tone: ToolRowTone }[] =>
    ownRows(row).flatMap((own) => {
      const states = own.items
        .filter(isToolExecution)
        .map((call) => getCallState(call));
      if (!states.some((state) => OUTCOME_STATES.includes(state))) return [];
      const active = context.live && own.items.some(isLiveTranscriptItem);
      const tone = states.includes(ToolCallState.Failed)
        ? ToolRowTone.Error
        : ToolRowTone.Muted;
      return describeToolSummaryRow(own.row, own.items, {
        ...context,
        active,
      }).map((line) => ({ line, tone }));
    });
  const ended = !context.printed
    ? []
    : row.kind === 'block' || row.kind === 'site'
      ? listOwnRows()
      : listFailedCalls();
  const lines = withOutcomeCalls(header[0]!, ended);
  if (!context.active) return lines;
  const preview = getToolSummaryRowPreview(row, items);
  return [
    ...lines,
    ...describeToolSummaryItemRows(
      preview,
      context,
      getListedSearches(row, preview),
      false
    ).flatMap((line, index) => {
      const item = preview[index];
      const reason =
        item && isToolExecution(item)
          ? describeListedFailureReasonLine(item)
          : undefined;
      return reason ? [line, reason] : [line];
    }),
  ];
}

/**
 * The calls a planned row draws or tallies: excludes thinking, empty rows
 * (an untitled Execute), and consecutive superseded TaskOutput checks that
 * kind-grouping already dropped from the row.
 */
export function getDisplayedToolRowCallIds(row: ToolSummaryRowModel): string[] {
  switch (row.kind) {
    case 'thinking':
      return [];
    case 'call':
      return isToolSummaryRowEmpty(row) ? [] : [row.call.id];
    case 'exploration':
    case 'provider':
    case 'edits':
    case 'loop':
    case 'tasks':
    case 'task-checks':
    case 'site':
      return row.calls.map((call) => call.id);
    case 'block':
      return row.rows.flatMap((own) => getDisplayedToolRowCallIds(own.row));
    default:
      return assertNever(row);
  }
}

function subtractPaidFromKindRow(
  row: ToolKindRowModel,
  rowItems: readonly TranscriptItem[],
  paidIds: ReadonlySet<string>
): KindRow[] {
  switch (row.kind) {
    case 'thinking': {
      const messages = row.messages.filter((m) => !paidIds.has(m.id));
      return messages.length > 0
        ? [{ row: { kind: 'thinking', messages }, items: messages }]
        : [];
    }
    case 'call':
      return paidIds.has(row.call.id) ? [] : [callRow(row.call)];
    case 'task-checks': {
      const calls = row.calls.filter((call) => !paidIds.has(call.id));
      if (calls.length === 0) return [];
      return calls.length === 1
        ? [callRow(calls[0]!)]
        : [{ row: { kind: 'task-checks', calls }, items: calls }];
    }
    case 'exploration': {
      const calls = row.calls.filter((call) => !paidIds.has(call.id));
      const labelCalls = row.labelCalls.filter(
        (call) => !paidIds.has(call.execution.id)
      );
      const thinkingGroups = row.thinkingGroups
        .map((group) => group.filter((m) => !paidIds.has(m.id)))
        .filter((group) => group.length > 0);
      if (calls.length === 0) {
        const messages = thinkingGroups.flat();
        return messages.length > 0
          ? [{ row: { kind: 'thinking', messages }, items: messages }]
          : [];
      }
      const items = rowItems.filter((item) => !paidIds.has(item.id));
      return [
        {
          row: { kind: 'exploration', calls, labelCalls, thinkingGroups },
          items,
        },
      ];
    }
    case 'provider':
    case 'edits':
    case 'tasks':
    case 'loop': {
      const calls = row.calls.filter((call) => !paidIds.has(call.id));
      return calls.length > 0
        ? kindRowsForToolCalls(calls.map(toGroupableCall))
        : [];
    }
    default:
      return assertNever(row);
  }
}

/**
 * Trims paid items from an already-planned Concise row without re-folding
 * exploration thinking or resurrecting superseded TaskOutput checks.
 */
export function subtractPaidFromToolRow(
  row: ToolSummaryRowModel,
  rowItems: readonly TranscriptItem[],
  paidIds: ReadonlySet<string>
): ToolSummaryRowSource[] {
  if (row.kind === 'site') {
    const calls = row.calls.filter((call) => !paidIds.has(call.id));
    if (calls.length === 0) return [];
    return [
      toRowSource(
        calls.length === 1 ? callRow(calls[0]!).row : { kind: 'site', calls },
        calls
      ),
    ];
  }
  if (row.kind === 'block') {
    const remaining = row.rows.flatMap((own) =>
      subtractPaidFromToolRow(own.row, own.items, paidIds)
    );
    const items = remaining.flatMap((source) => source.items);
    if (items.filter(isToolExecution).length > 1) {
      return [
        {
          row: {
            kind: 'block',
            title: row.title,
            rows: remaining.flatMap<RowOf<ToolSummaryRowModel>>((own) =>
              own.row.kind === 'site' ? own.row.calls.map(callRow) : [own]
            ),
          },
          items,
          mergedRows: remaining.flatMap((source) => source.mergedRows),
        },
      ];
    }
    return remaining;
  }
  return subtractPaidFromKindRow(row, rowItems, paidIds).map(
    ({ row: kindRow, items }) => toRowSource(kindRow, items)
  );
}

/** Trims paid calls from a Minimal run's planned rows. */
export function subtractPaidFromToolRunRows(
  runRows: readonly ToolKindRowModel[],
  paidIds: ReadonlySet<string>
): ToolKindRowModel[] {
  return runRows.flatMap((row) =>
    subtractPaidFromKindRow(row, [], paidIds).map(({ row: kindRow }) => kindRow)
  );
}

// ---------- Minimal ----------

function getCallClauseKind(call: ToolExecution): ToolRunClauseKind {
  const { toolName } = call;
  if (
    isExplorationToolName(toolName) ||
    toolName === SKILL_TOOL_NAME ||
    isConnectorOrMcpToolName(toolName)
  ) {
    return ToolRunClauseKind.Exploration;
  }
  if (FILE_EDIT_TOOL_NAMES.has(toolName)) {
    return getFileChangeClauseKind([call]);
  }
  switch (toolName) {
    case TOOL_LLM_ID_TASK:
      return ToolRunClauseKind.Subagent;
    case TASK_OUTPUT_TOOL_NAME:
      return ToolRunClauseKind.TaskCheck;
    case TOOL_LLM_ID_EXECUTE:
      return ToolRunClauseKind.Command;
    case TOOL_LLM_ID_FETCH_URL:
      return ToolRunClauseKind.Fetch;
    default:
      return ToolRunClauseKind.Other;
  }
}

/** The calls of a Minimal line, sorted into its clauses. */
class ToolRunTally {
  readonly exploration: ToolSummaryGroupableCall[] = [];

  thinkingCount = 0;

  readonly groupedSubagents: ToolExecution[] = [];

  readonly subagents: ToolExecution[] = [];

  /** The latest check per subagent. */
  readonly checks = new Map<string, ToolExecution>();

  readonly fileChanges: ToolExecution[] = [];

  readonly commands: ToolExecution[] = [];

  readonly fetches: ToolExecution[] = [];

  readonly others: ToolExecution[] = [];

  readonly calls: ToolExecution[] = [];

  lastKind: ToolRunClauseKind | undefined;

  /** The kind of the latest group with a call that has started running. */
  lastRunningKind: ToolRunClauseKind | undefined;

  awaitingReview = false;

  private readonly isAwaiting: (call: ToolExecution) => boolean;

  constructor(isAwaiting: (call: ToolExecution) => boolean) {
    this.isAwaiting = isAwaiting;
  }

  addRow(row: ToolKindRowModel): void {
    switch (row.kind) {
      case 'thinking':
        // Thinking outside an exploration has no clause, as on desktop.
        return;
      case 'exploration':
        this.thinkingCount += row.thinkingGroups.length;
        this.addGroup(row.calls, ToolRunClauseKind.Exploration, row.labelCalls);
        return;
      case 'provider':
        this.addGroup(row.calls, ToolRunClauseKind.Exploration);
        return;
      case 'tasks':
        this.addGroup(row.calls, ToolRunClauseKind.SubagentGroup);
        return;
      case 'task-checks':
        this.addGroup(row.calls, ToolRunClauseKind.TaskCheck);
        return;
      case 'edits':
        this.addGroup(row.calls, getFileChangeClauseKind(row.calls));
        return;
      case 'loop':
        this.addGroup(row.calls, ToolRunClauseKind.Command);
        return;
      case 'call':
        // A command prints nothing until it has a title, in both modes.
        if (isToolSummaryRowEmpty(row)) return;
        this.addGroup([row.call], getCallClauseKind(row.call));
        return;
      default:
        assertNever(row);
    }
  }

  private addGroup(
    calls: readonly ToolExecution[],
    kind: ToolRunClauseKind,
    labelCalls?: readonly ToolSummaryGroupableCall[]
  ): void {
    this.calls.push(...calls);
    this.lastKind = kind;
    for (const call of calls) {
      if (this.isAwaiting(call)) {
        this.awaitingReview = true;
      } else if (call.status === ToolCallStatus.Executing) {
        this.lastRunningKind = kind;
      }
    }
    switch (kind) {
      case ToolRunClauseKind.Exploration:
        this.exploration.push(...(labelCalls ?? calls.map(toGroupableCall)));
        return;
      case ToolRunClauseKind.SubagentGroup:
        this.groupedSubagents.push(...calls);
        return;
      case ToolRunClauseKind.Subagent:
        this.subagents.push(...calls);
        return;
      case ToolRunClauseKind.TaskCheck:
        for (const call of calls) {
          this.checks.set(
            getStringInput(call.toolInput, 'task_id') ?? call.id,
            call
          );
        }
        return;
      case ToolRunClauseKind.Edit:
      case ToolRunClauseKind.Create:
        this.fileChanges.push(...calls);
        return;
      case ToolRunClauseKind.Command:
        this.commands.push(...calls);
        return;
      case ToolRunClauseKind.Fetch:
        this.fetches.push(...calls);
        return;
      case ToolRunClauseKind.Other:
        this.others.push(...calls);
        return;
      default:
        assertNever(kind);
    }
  }
}

/** How a Minimal line names a failed call: a patch by the files it missed. */
function getFailedCallNames(call: ToolExecution): string[] {
  if (FILE_EDIT_TOOL_NAMES.has(call.toolName)) {
    const entries = getFileChangeEntries(call);
    const missed = entries.filter((entry) => entry.failed);
    return (missed.length > 0 ? missed : entries).map((entry) => {
      const { tag, name } = fileChangeLabel(call, entry);
      return name ? `${tag} ${name}` : tag;
    });
  }
  const tag = getCallTag(call);
  // Each fetch is named by its URL, as fetches share one title.
  const url = getFetchedUrl(call);
  if (url !== undefined) return [`${tag} ${cleanText(url)}`];
  const { title } = getCallTitle(call, false);
  return [title ? `${tag} ${title}` : tag];
}

/** How long the failed calls' names may run: a Minimal line is one row. */
const FAILED_NAMES_MAX_LENGTH = 512;

/** The failed calls' names, each once, until they are longer than a row. */
function joinFailedCallNames(
  calls: readonly ToolExecution[],
  states: readonly OutcomeState[]
): string {
  const names = new Set<string>();
  let length = 0;
  for (const [index, call] of calls.entries()) {
    if (states[index] !== ToolCallState.Failed) continue;
    for (const name of getFailedCallNames(call)) {
      if (names.has(name)) continue;
      names.add(name);
      length += name.length + 2;
    }
    if (length > FAILED_NAMES_MAX_LENGTH) break;
  }
  return [...names].join(', ');
}

/**
 * A Minimal line's failure and interruption counts, with the failed calls
 * named after theirs, since one count at the end of the line reads as the
 * last clause's. The names are the one `fit` chip, between parentheses.
 */
function runOutcomeChips(calls: readonly ToolExecution[]): ToolRowSegment[] {
  const states = calls.map(getCallOutcome);
  const names = joinFailedCallNames(calls, states);
  return stateCounts(states).flatMap(({ state, text, tone }) => [
    { text: `  ${text}`, tone },
    ...(state === ToolCallState.Failed && names
      ? [
          { text: ' (', tone: ToolRowTone.Muted },
          { text: names, tone: ToolRowTone.Muted, fit: true },
          { text: ')', tone: ToolRowTone.Muted },
        ]
      : []),
  ]);
}

function countText(key: string, count: number): ToolRowSegment {
  return {
    text: ` ${t(`common:toolSummary.${key}`, { count })}`,
    tone: ToolRowTone.Text,
  };
}

/**
 * One Minimal line for a run of tool calls between two messages. Counts are
 * summed across the run's groups, so the noun rule applies to the sum, and
 * clauses keep a fixed order: exploration, subagents, checks, edits, creates,
 * commands, then anything else. Only the clause of the group that can still
 * grow reads in the present tense. While a call waits for review the run
 * cannot grow, so the present tense goes to the latest call that has started,
 * and a clause whose calls have not started, waiting for review or queued
 * behind it, has no verb. Failures share one chip at the end, which names the
 * failed calls.
 */
export function describeToolRun(
  rows: readonly ToolKindRowModel[],
  context: ToolSummaryRowContext
): ToolRunLine | null {
  const awaiting = (call: ToolExecution) =>
    isAwaitingReview(call, context.pendingPermissionToolIds);
  const tally = new ToolRunTally(awaiting);
  rows.forEach((row) => tally.addRow(row));
  const presentKind = tally.awaitingReview
    ? tally.lastRunningKind
    : tally.lastKind;
  const activeKind = context.active ? presentKind : undefined;
  const isPresent = (kind: ToolRunClauseKind) => activeKind === kind;
  // A batch dispatches only once its reviews end, so its other calls queue.
  const unstarted = (call: ToolExecution) =>
    awaiting(call) || call.status === ToolCallStatus.Pending;
  const tenseOf: ClauseTenseOf = (kind, calls) => {
    if (tally.awaitingReview && calls.length > 0 && calls.every(unstarted)) {
      return ToolRunClauseTense.Unrun;
    }
    return isPresent(kind)
      ? ToolRunClauseTense.Present
      : ToolRunClauseTense.Past;
  };
  const locale = getLocale();
  const clauses: ToolRowSegment[][] = [];

  if (tally.exploration.length > 0) {
    // The lead and the skill count each read in the tense of their own calls:
    // a finished Read beside a connector action says nothing of the action.
    const callsOf = (match: (call: ToolSummaryGroupableCall) => boolean) =>
      uniqueExecutions(tally.exploration.filter(match));
    const isSkill = (call: ToolSummaryGroupableCall) =>
      call.name === DROID_TOOL_NAMES.Skill;
    const connectorCalls = callsOf((call) =>
      isConnectorOrMcpToolName(call.name)
    );
    const skillCalls = callsOf(isSkill);
    const searchCalls = callsOf(
      (call) => !isSkill(call) && !isConnectorOrMcpToolName(call.name)
    );
    const tense = tenseOf(
      ToolRunClauseKind.Exploration,
      [connectorCalls, searchCalls, skillCalls].find(
        (calls) => calls.length > 0
      ) ?? []
    );
    const descriptor = describeToolSummaryGroup({
      toolCalls: tally.exploration,
      thinkingCount: tally.thinkingCount,
      isActive: tense === ToolRunClauseTense.Present,
      countReadsAsFiles: true,
    });
    if (descriptor) {
      const skillsUnrun =
        tenseOf(ToolRunClauseKind.Exploration, skillCalls) ===
        ToolRunClauseTense.Unrun;
      const phrases = renderToolSummaryPhrases(
        skillsUnrun ? withUnrunSkills(descriptor) : descriptor,
        translateSummary,
        locale
      );
      clauses.push(describeExplorationLead(descriptor, phrases, tense));
      for (const extra of phrases.extras) {
        clauses.push([{ text: extra, tone: ToolRowTone.Text }]);
      }
    }
  }

  if (tally.groupedSubagents.length > 0) {
    const types = describeSubagentTypes(tally.groupedSubagents);
    pushVerbClause(
      clauses,
      { past: 'ran', present: 'running' },
      tenseOf(ToolRunClauseKind.SubagentGroup, tally.groupedSubagents),
      [{ text: ` ${formatList(types, locale)}`, tone: ToolRowTone.Text }]
    );
  }

  // Below the group size a subagent keeps its own clause, named by its type.
  tally.subagents.forEach((call, index) => {
    const { title } = getCallTitle(call, false);
    const present =
      isPresent(ToolRunClauseKind.Subagent) &&
      index === tally.subagents.length - 1;
    clauses.push([
      actionSegment(getCallTag(call), present),
      ...(title ? [{ text: ` ${title}`, tone: ToolRowTone.Text }] : []),
    ]);
  });

  if (tally.checks.size > 0) {
    pushVerbClause(
      clauses,
      { past: 'checkedOn', present: 'checkingOn' },
      tenseOf(ToolRunClauseKind.TaskCheck, [...tally.checks.values()]),
      [countText('subagents', tally.checks.size)]
    );
  }

  pushFileChangeClauses(clauses, tally.fileChanges, tenseOf);

  if (tally.commands.length > 0) {
    pushVerbClause(
      clauses,
      { past: 'ran', present: 'running' },
      tenseOf(ToolRunClauseKind.Command, tally.commands),
      [countText('commands', tally.commands.length)]
    );
  }
  if (tally.fetches.length > 0) {
    pushVerbClause(
      clauses,
      { past: 'fetched', present: 'fetching' },
      tenseOf(ToolRunClauseKind.Fetch, tally.fetches),
      [countText('pages', tally.fetches.length)]
    );
  }
  if (tally.others.length > 0) {
    pushVerbClause(
      clauses,
      { past: 'used', present: 'using' },
      tenseOf(ToolRunClauseKind.Other, tally.others),
      [countText('tools', tally.others.length)]
    );
  }

  if (clauses.length === 0) return null;
  return {
    clauses: joinClauses(clauses, locale),
    chips: [
      ...runOutcomeChips(tally.calls),
      ...groupReviewTail(tally.calls, context.pendingPermissionToolIds),
    ],
  };
}
