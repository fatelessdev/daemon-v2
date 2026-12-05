import {
  TOOL_LLM_ID_FETCH_URL,
  TOOL_LLM_ID_SPAWN_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';

import {
  connectorDisplayName,
  mcpServerDisplayName,
  parseSignInRequiredResult,
} from '../connectors';
import { toolResultDisplayText } from '../messages';
import {
  getSessionLaunchOperationFromToolUseId,
  isExplorationToolName,
} from '../session';
import {
  FILE_EDIT_TOOL_NAMES,
  MAX_EXECUTE_LOOP_SUMMARIES,
  PLAN_TOOL_NAMES,
  TASK_GROUP_MIN_SIZE,
  TOOL_FAMILY_BY_NAME,
  USER_FACING_TOOL_NAMES,
} from './constants';
import { isMissionAgentToolName } from './missionTools';
import { parseConnectorToolName, parseMcpToolName } from './parseMcpToolName';

import type {
  ExplorationGroupingOptions,
  GroupableToolCall,
  MissionAgentToolCallGroup,
  ToolCallSummaryGroup,
  ToolProvider,
  ToolSummaryGroupingOptions,
} from './types';
import type { ScriptStep } from '@factory/droid-sdk-core/protocol/sessionV2';

const TASK_OUTPUT_TOOL_NAME = 'TaskOutput';
const TASK_TOOL_NAME = 'Task';
const EXECUTE_TOOL_NAME = 'Execute';

/**
 * Whether a FetchUrl call hit a sign-in wall a connector can open. Its row
 * carries a Connect card, so surfaces keep it out of groups and folded rows.
 */
export function isConnectableSignInWall(
  toolCall: Pick<GroupableToolCall, 'name' | 'isError' | 'result'>
): boolean {
  return (
    toolCall.name === TOOL_LLM_ID_FETCH_URL &&
    toolCall.isError === true &&
    parseSignInRequiredResult(toolResultDisplayText(toolCall.result))
      ?.connectorSlug !== undefined
  );
}

/**
 * Whether a call joins an exploration group. A FetchUrl call joins only when
 * the surface opts in, and never when it hit a connectable sign-in wall.
 */
export function isExplorationToolCall(
  toolCall: GroupableToolCall,
  { groupWebFetches = false }: ExplorationGroupingOptions = {}
): boolean {
  if (toolCall.name !== TOOL_LLM_ID_FETCH_URL) {
    return isExplorationToolName(toolCall.name);
  }
  return groupWebFetches && !isConnectableSignInWall(toolCall);
}

function isPlanTool(toolCall: GroupableToolCall): boolean {
  return PLAN_TOOL_NAMES.has(toolCall.name);
}

/**
 * Where a Script made a call: its run, and on a call that has a site, the
 * only kind the producer attaches a step to, the site and the `//` step.
 * Undefined for a call no Script made and for a user-facing one, whose row
 * draws as it does outside a Script.
 */
export function scriptOriginOf(
  toolCall: Pick<GroupableToolCall, 'name' | 'scriptExecution'>
): { run: string; site?: number; step?: ScriptStep } | undefined {
  const script = toolCall.scriptExecution;
  if (!script || USER_FACING_TOOL_NAMES.has(toolCall.name)) return undefined;
  const { outerToolUseId: run, site, step } = script;
  return site === undefined ? { run } : { run, site, step };
}

/**
 * The `//` step a Script made every call of a row under, keyed by its run
 * and offset, or undefined when it made one of them elsewhere.
 */
export function scriptStepOf(
  calls: readonly Pick<GroupableToolCall, 'name' | 'scriptExecution'>[]
): { key: string; step: ScriptStep } | undefined {
  let rowStep: { key: string; step: ScriptStep } | undefined;
  for (const call of calls) {
    const origin = scriptOriginOf(call);
    if (!origin?.step) return undefined;
    const key = `${origin.run}:${origin.step.offset}`;
    if (rowStep && rowStep.key !== key) return undefined;
    rowStep = { key, step: origin.step };
  }
  return rowStep;
}

function pushExplorationRun<TCall extends GroupableToolCall>(
  result: ToolCallSummaryGroup<TCall>[],
  run: TCall[]
): void {
  if (run.length === 0) return;
  result.push({
    type: 'summary-group',
    id: run.map((toolCall) => toolCall.id).join('-'),
    toolCalls: run,
  });
}

function getToolProvider(toolCall: GroupableToolCall): ToolProvider | null {
  const connector = parseConnectorToolName(toolCall.name);
  if (connector) {
    return {
      kind: 'connector',
      name: connector.connectorSlug,
      displayName: connectorDisplayName(connector.connectorSlug),
    };
  }

  const mcp = parseMcpToolName(toolCall.name);
  if (mcp) {
    return {
      kind: 'mcp',
      name: mcp.serverName,
      displayName: mcpServerDisplayName(mcp.serverName),
    };
  }

  return null;
}

/** Distinct connector and MCP providers in the order they were first called. */
export function getDistinctToolProviders(
  toolCalls: readonly GroupableToolCall[]
): ToolProvider[] {
  const providersByKey = new Map<string, ToolProvider>();
  for (const toolCall of toolCalls) {
    const provider = getToolProvider(toolCall);
    if (!provider) continue;
    const key = `${provider.kind}:${provider.name}`;
    if (!providersByKey.has(key)) providersByKey.set(key, provider);
  }
  return [...providersByKey.values()];
}

/**
 * Back-to-back connector and MCP calls share one group even when the provider
 * changes, so a run across several apps reads as one step instead of a header
 * per app.
 */
function pushProviderRun<TCall extends GroupableToolCall>(
  result: ToolCallSummaryGroup<TCall>[],
  run: TCall[]
): void {
  const providers = getDistinctToolProviders(run);
  if (providers.length === 0) return;
  result.push({
    type: 'provider-group',
    id: run.map((toolCall) => toolCall.id).join('-'),
    providers,
    toolCalls: run,
  });
}

function runsSetupScript(toolCall: GroupableToolCall): boolean {
  return (
    getSessionLaunchOperationFromToolUseId(toolCall.id) ===
    'worktree-setup-script'
  );
}

/**
 * A launch that ran a worktree setup script reads as one setup step with its
 * individual cards inside. Without a setup script there is little to group,
 * so each card stays on its own.
 */
function pushSessionLaunchRun<TCall extends GroupableToolCall>(
  result: ToolCallSummaryGroup<TCall>[],
  run: TCall[]
): void {
  const firstToolCall = run[0];
  if (!firstToolCall) return;

  if (!run.some(runsSetupScript)) {
    for (const toolCall of run) {
      result.push({ type: 'tool-call', toolCall });
    }
    return;
  }

  result.push({
    type: 'worktree-setup-group',
    id: firstToolCall.id,
    toolCalls: run,
  });
}

export function resolveSubagentSessionId(
  taskId: string,
  subagentSessionMap?: ReadonlyMap<string, string>
): string | undefined {
  if (!subagentSessionMap) return undefined;

  let matchingSessionId: string | undefined;
  for (const subagentSessionId of subagentSessionMap.values()) {
    if (subagentSessionId === taskId) {
      return subagentSessionId;
    }
    if (!subagentSessionId.startsWith(taskId)) {
      continue;
    }
    if (matchingSessionId && matchingSessionId !== subagentSessionId) {
      return undefined;
    }
    matchingSessionId = subagentSessionId;
  }
  return matchingSessionId;
}

function pushTaskOutputRun<TCall extends GroupableToolCall>(
  result: ToolCallSummaryGroup<TCall>[],
  run: TCall[],
  subagentSessionMap?: ReadonlyMap<string, string>
): void {
  const firstToolCall = run[0];
  if (!firstToolCall) return;

  const latestCallsByTaskId = new Map<string, TCall>();
  for (const toolCall of run) {
    const taskId = toolCall.input.task_id;
    const groupKey =
      typeof taskId === 'string' && taskId.trim()
        ? (resolveSubagentSessionId(taskId, subagentSessionMap) ?? taskId)
        : `tool-call:${toolCall.id}`;
    latestCallsByTaskId.delete(groupKey);
    latestCallsByTaskId.set(groupKey, toolCall);
  }
  const toolCalls = [...latestCallsByTaskId.values()];

  result.push({
    type: 'task-output-group',
    id: firstToolCall.id,
    allToolCalls: run,
    toolCalls,
  });
}

// Shorter runs stay as individual cards so a couple of subagents keep their
// activity subtitles; the run becomes a group once it reaches the threshold.
function pushTaskRun<TCall extends GroupableToolCall>(
  result: ToolCallSummaryGroup<TCall>[],
  run: TCall[]
): void {
  const firstToolCall = run[0];
  if (!firstToolCall) return;
  if (run.length < TASK_GROUP_MIN_SIZE) {
    for (const toolCall of run) {
      result.push({ type: 'tool-call', toolCall });
    }
    return;
  }
  result.push({ type: 'task-group', id: firstToolCall.id, toolCalls: run });
}

function getGroupableExecuteSummary(
  toolCall: GroupableToolCall
): string | null {
  if (toolCall.name !== EXECUTE_TOOL_NAME) return null;
  if (getSessionLaunchOperationFromToolUseId(toolCall.id) !== null) return null;
  const summary = toolCall.input.summary;
  return typeof summary === 'string' && summary.trim() ? summary.trim() : null;
}

/**
 * Length of the shortest summary cycle starting at `start` that occurs at
 * least twice in a row (A A, or A B A B); 0 when there is none.
 */
function getSummaryCycleLength(
  summaries: readonly string[],
  start: number
): number {
  for (
    let length = 1;
    length <= MAX_EXECUTE_LOOP_SUMMARIES &&
    start + length * 2 <= summaries.length;
    length++
  ) {
    let repeats = true;
    for (let offset = start + length; offset < start + length * 2; offset++) {
      if (summaries[offset] !== summaries[offset - length]) {
        repeats = false;
        break;
      }
    }
    if (repeats) return length;
  }
  return 0;
}

/**
 * Splits a run of Execute calls into loops and lone calls. A trailing partial
 * iteration joins the loop it continues.
 */
function pushExecuteRun<TCall extends GroupableToolCall>(
  result: ToolCallSummaryGroup<TCall>[],
  run: TCall[]
): void {
  const summaries = run.map(
    (toolCall) => getGroupableExecuteSummary(toolCall) ?? ''
  );
  let start = 0;
  while (start < run.length) {
    const firstToolCall = run[start];
    if (!firstToolCall) return;
    const cycleLength = getSummaryCycleLength(summaries, start);
    if (cycleLength === 0) {
      result.push({ type: 'tool-call', toolCall: firstToolCall });
      start += 1;
      continue;
    }
    let end = start + cycleLength * 2;
    while (
      end < summaries.length &&
      summaries[end] === summaries[end - cycleLength]
    ) {
      end += 1;
    }
    result.push({
      type: 'execute-group',
      id: firstToolCall.id,
      summaries: summaries.slice(start, start + cycleLength),
      toolCalls: run.slice(start, end),
    });
    start = end;
  }
}

/**
 * Folds back-to-back Execute rows whose summaries repeat, either one summary
 * (A A A) or a loop over several (A B A B), into one group.
 */
function groupRepeatedExecuteCalls<TCall extends GroupableToolCall>(
  groups: ToolCallSummaryGroup<TCall>[]
): ToolCallSummaryGroup<TCall>[] {
  const result: ToolCallSummaryGroup<TCall>[] = [];
  let run: TCall[] = [];

  for (const group of groups) {
    if (
      group.type === 'tool-call' &&
      getGroupableExecuteSummary(group.toolCall) !== null
    ) {
      run.push(group.toolCall);
      continue;
    }
    pushExecuteRun(result, run);
    run = [];
    result.push(group);
  }
  pushExecuteRun(result, run);
  return result;
}

function pushFileEditRun<TCall extends GroupableToolCall>(
  result: ToolCallSummaryGroup<TCall>[],
  run: TCall[]
): void {
  const firstToolCall = run[0];
  if (!firstToolCall) return;
  if (run.length === 1) {
    result.push({ type: 'tool-call', toolCall: firstToolCall });
    return;
  }
  result.push({
    type: 'edit-group',
    id: run.map((toolCall) => toolCall.id).join('-'),
    toolCalls: run,
  });
}

/**
 * Folds two or more back-to-back file edits into one group. Any other row,
 * a command included, ends the run so its own summary and failure stay
 * visible between the edits.
 */
function groupFileEditCalls<TCall extends GroupableToolCall>(
  groups: ToolCallSummaryGroup<TCall>[]
): ToolCallSummaryGroup<TCall>[] {
  const result: ToolCallSummaryGroup<TCall>[] = [];
  let run: TCall[] = [];

  for (const group of groups) {
    if (
      group.type === 'tool-call' &&
      FILE_EDIT_TOOL_NAMES.has(group.toolCall.name)
    ) {
      run.push(group.toolCall);
      continue;
    }
    pushFileEditRun(result, run);
    run = [];
    result.push(group);
  }
  pushFileEditRun(result, run);
  return result;
}

function pushToolFamilyRun<TCall extends GroupableToolCall>(
  result: ToolCallSummaryGroup<TCall>[],
  run: TCall[]
): void {
  const firstToolCall = run[0];
  if (!firstToolCall) return;
  const family = TOOL_FAMILY_BY_NAME.get(firstToolCall.name);
  if (run.length === 1 || family === undefined) {
    for (const toolCall of run) result.push({ type: 'tool-call', toolCall });
    return;
  }
  result.push({
    type: 'tool-family-group',
    id: run.map((toolCall) => toolCall.id).join('-'),
    family,
    toolCalls: run,
  });
}

/**
 * Folds two or more back-to-back calls of one tool family, such as task
 * creates and updates, into one counted group. Any other row ends the run.
 */
function groupToolFamilyCalls<TCall extends GroupableToolCall>(
  groups: ToolCallSummaryGroup<TCall>[]
): ToolCallSummaryGroup<TCall>[] {
  const result: ToolCallSummaryGroup<TCall>[] = [];
  let run: TCall[] = [];

  for (const group of groups) {
    const family =
      group.type === 'tool-call'
        ? TOOL_FAMILY_BY_NAME.get(group.toolCall.name)
        : undefined;
    const runFamily = run[0] && TOOL_FAMILY_BY_NAME.get(run[0].name);
    if (family !== undefined && group.type === 'tool-call') {
      if (family !== runFamily) {
        pushToolFamilyRun(result, run);
        run = [];
      }
      run.push(group.toolCall);
      continue;
    }
    pushToolFamilyRun(result, run);
    run = [];
    result.push(group);
  }
  pushToolFamilyRun(result, run);
  return result;
}

/**
 * A run of two or more calls folds into one summary. A lone call stays a
 * plain row, except a spawn, which keeps the "Started" tree its siblings get.
 */
function groupMissionAgentRun<TCall extends GroupableToolCall>(
  run: TCall[]
): Array<
  | Extract<ToolCallSummaryGroup<TCall>, { type: 'tool-call' }>
  | MissionAgentToolCallGroup<TCall>
> {
  const firstToolCall = run[0];
  if (!firstToolCall) return [];
  const toolName = firstToolCall.name;
  if (
    (run.length === 1 && toolName !== TOOL_LLM_ID_SPAWN_AGENT) ||
    !isMissionAgentToolName(toolName)
  ) {
    return run.map((toolCall) => ({ type: 'tool-call', toolCall }));
  }
  return [
    {
      type: 'mission-agent-group',
      id: run.map((toolCall) => toolCall.id).join('-'),
      toolName,
      toolCalls: run,
    },
  ];
}

/**
 * Splits a run of tool calls into the rows a transcript shows: exploration
 * runs, connector runs, subagent groups, Execute loops, worktree setup and
 * mission agent groups, tool family runs, file edit runs when requested, and
 * single calls. Plan tools are dropped.
 */
export function reduceToolCallSummaryGroups<TCall extends GroupableToolCall>(
  toolCalls: readonly TCall[],
  {
    groupFileEdits = false,
    groupTaskOutput = false,
    groupTasks = false,
    groupWebFetches = false,
    subagentSessionMap,
  }: ToolSummaryGroupingOptions = {}
): ToolCallSummaryGroup<TCall>[] {
  const result: ToolCallSummaryGroup<TCall>[] = [];
  let explorationRun: TCall[] = [];
  let taskOutputRun: TCall[] = [];
  let taskRun: TCall[] = [];
  let providerRun: TCall[] = [];
  let sessionLaunchRun: TCall[] = [];
  let missionAgentRun: TCall[] = [];

  for (const toolCall of toolCalls) {
    if (isPlanTool(toolCall)) {
      continue;
    }

    if (getSessionLaunchOperationFromToolUseId(toolCall.id) !== null) {
      pushExplorationRun(result, explorationRun);
      explorationRun = [];
      pushTaskOutputRun(result, taskOutputRun, subagentSessionMap);
      taskOutputRun = [];
      pushTaskRun(result, taskRun);
      taskRun = [];
      pushProviderRun(result, providerRun);
      providerRun = [];
      result.push(...groupMissionAgentRun(missionAgentRun));
      missionAgentRun = [];
      sessionLaunchRun.push(toolCall);
      continue;
    }

    pushSessionLaunchRun(result, sessionLaunchRun);
    sessionLaunchRun = [];

    if (groupTasks && toolCall.name === TASK_TOOL_NAME) {
      pushExplorationRun(result, explorationRun);
      explorationRun = [];
      pushTaskOutputRun(result, taskOutputRun, subagentSessionMap);
      taskOutputRun = [];
      pushProviderRun(result, providerRun);
      providerRun = [];
      result.push(...groupMissionAgentRun(missionAgentRun));
      missionAgentRun = [];
      taskRun.push(toolCall);
      continue;
    }

    pushTaskRun(result, taskRun);
    taskRun = [];

    if (isExplorationToolCall(toolCall, { groupWebFetches })) {
      pushTaskOutputRun(result, taskOutputRun, subagentSessionMap);
      taskOutputRun = [];
      pushProviderRun(result, providerRun);
      providerRun = [];
      result.push(...groupMissionAgentRun(missionAgentRun));
      missionAgentRun = [];
      explorationRun.push(toolCall);
      continue;
    }

    if (groupTaskOutput && toolCall.name === TASK_OUTPUT_TOOL_NAME) {
      pushExplorationRun(result, explorationRun);
      explorationRun = [];
      pushProviderRun(result, providerRun);
      providerRun = [];
      result.push(...groupMissionAgentRun(missionAgentRun));
      missionAgentRun = [];
      taskOutputRun.push(toolCall);
      continue;
    }

    if (getToolProvider(toolCall)) {
      pushExplorationRun(result, explorationRun);
      explorationRun = [];
      pushTaskOutputRun(result, taskOutputRun, subagentSessionMap);
      taskOutputRun = [];
      result.push(...groupMissionAgentRun(missionAgentRun));
      missionAgentRun = [];
      providerRun.push(toolCall);
      continue;
    }

    pushExplorationRun(result, explorationRun);
    explorationRun = [];
    pushTaskOutputRun(result, taskOutputRun, subagentSessionMap);
    taskOutputRun = [];
    pushProviderRun(result, providerRun);
    providerRun = [];

    if (isMissionAgentToolName(toolCall.name)) {
      // Only same-tool runs fold together: a spawn followed by a message stays two rows.
      if (missionAgentRun[0] && missionAgentRun[0].name !== toolCall.name) {
        result.push(...groupMissionAgentRun(missionAgentRun));
        missionAgentRun = [];
      }
      missionAgentRun.push(toolCall);
      continue;
    }

    result.push(...groupMissionAgentRun(missionAgentRun));
    missionAgentRun = [];
    result.push({ type: 'tool-call', toolCall });
  }

  pushSessionLaunchRun(result, sessionLaunchRun);
  pushExplorationRun(result, explorationRun);
  pushTaskOutputRun(result, taskOutputRun, subagentSessionMap);
  pushTaskRun(result, taskRun);
  pushProviderRun(result, providerRun);
  result.push(...groupMissionAgentRun(missionAgentRun));
  const groups = groupToolFamilyCalls(groupRepeatedExecuteCalls(result));
  return groupFileEdits ? groupFileEditCalls(groups) : groups;
}
