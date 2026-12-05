import {
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_SPAWN_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';
import {
  resolveShellSearchDisplayOverride,
  type ShellSearchDialect,
} from '@factory/utils/shell';
import { isConnectableSignInWall } from '@factory/utils/toolCallGrouping';

import { ToolCallStatus } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import type {
  CollapsedToolGroup,
  GroupedItem,
  ToolExecution,
} from '@/types/types';
import { isLiveToolExecutionForTranscript } from '@/utils/transcriptLiveness';

const GROUPABLE_TOOLS = new Set([
  'Read',
  'Grep',
  'Glob',
  'LS',
  'WebSearch',
  'FetchUrl',
  TOOL_LLM_ID_SPAWN_AGENT,
]);

function isToolExecution(
  item: HistoryMessage | ToolExecution
): item is ToolExecution {
  return 'toolName' in item && 'status' in item;
}

/** A settled command drawn as the one Grep, Glob or LS call it ran. */
export function asSearchExecution(
  execution: ToolExecution,
  search: {
    toolName: string;
    input: Record<string, unknown>;
    result: string | undefined;
    isError: boolean;
  }
): ToolExecution {
  return {
    ...execution,
    toolName: search.toolName,
    toolInput: search.input,
    result: search.result,
    isError: search.isError,
    status: search.isError ? ToolCallStatus.Error : ToolCallStatus.Completed,
  };
}

function normalizeExecuteSearch(
  item: HistoryMessage | ToolExecution,
  dialect: ShellSearchDialect
): HistoryMessage | ToolExecution {
  if (
    !isToolExecution(item) ||
    item.toolName !== TOOL_LLM_ID_EXECUTE ||
    isLiveToolExecutionForTranscript(item) ||
    typeof item.toolInput.command !== 'string' ||
    typeof item.result !== 'string'
  ) {
    return item;
  }

  const override = resolveShellSearchDisplayOverride({
    command: item.toolInput.command,
    resultText: item.result,
    isError: item.isError === true,
    dialect,
  });
  if (!override) return item;

  return asSearchExecution(item, override);
}

/** Whether scrollback folds a run of this tool's calls into one group. */
export function isGroupedToolName(toolName: string): boolean {
  return GROUPABLE_TOOLS.has(toolName);
}

function isGroupableTool(item: HistoryMessage | ToolExecution): boolean {
  if (!isToolExecution(item) || !isGroupedToolName(item.toolName)) {
    return false;
  }
  // Its Connect link must stay in view, never behind a group's preview cap.
  return !isConnectableSignInWall({
    name: item.toolName,
    isError: item.isError,
    result: item.result,
  });
}

function isSameToolType(
  a: HistoryMessage | ToolExecution,
  b: HistoryMessage | ToolExecution
): boolean {
  return (
    'toolName' in a &&
    'toolName' in b &&
    (a as ToolExecution).toolName === (b as ToolExecution).toolName
  );
}

export function isCollapsedGroup(
  item: GroupedItem
): item is CollapsedToolGroup {
  return 'kind' in item && item.kind === 'collapsed-tool-group';
}

/**
 * Collapses each run of adjacent same-type tool executions into one group.
 * Applies to: Read, Grep, Glob, LS, WebSearch, FetchUrl, SpawnAgent. A
 * FetchUrl that hit a connectable sign-in wall ends the run and stays a row
 * of its own.
 *
 * Any other row ends the run and is kept, so callers pass only rows that
 * render: grouping never removes content.
 */
export function groupConsecutiveReadTools(
  messages: Array<HistoryMessage | ToolExecution>,
  _compact: boolean,
  options: {
    collapseSingletonGroups?: boolean;
    normalizeExecuteSearches?: boolean;
    /** The shell the Execute calls ran in, which can be another machine's. */
    shellSearchDialect: ShellSearchDialect;
  }
): GroupedItem[] {
  const normalizedMessages = options.normalizeExecuteSearches
    ? messages.map((message) =>
        normalizeExecuteSearch(message, options.shellSearchDialect)
      )
    : messages;
  const result: GroupedItem[] = [];
  let i = 0;

  while (i < normalizedMessages.length) {
    const item = normalizedMessages[i];

    if (isGroupableTool(item)) {
      const group: ToolExecution[] = [item as ToolExecution];
      let j = i + 1;
      while (
        j < normalizedMessages.length &&
        isGroupableTool(normalizedMessages[j]) &&
        isSameToolType(item, normalizedMessages[j])
      ) {
        group.push(normalizedMessages[j] as ToolExecution);
        j++;
      }

      const collapseSingletonGroups = options?.collapseSingletonGroups ?? true;
      const minGroupSize = collapseSingletonGroups ? 1 : 2;
      if (group.length >= minGroupSize) {
        result.push({
          kind: 'collapsed-tool-group',
          id: `tool-group-${group[0].id}`,
          toolName: (item as ToolExecution).toolName,
          tools: group,
        });
      } else {
        result.push(group[0]);
      }
      i = j;
    } else {
      result.push(item);
      i++;
    }
  }

  return result;
}
