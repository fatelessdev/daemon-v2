import {
  TOOL_LLM_ID_EXECUTE,
  TOOL_LLM_ID_SPAWN_AGENT,
} from '@factory/droid-sdk-core/protocol/tools';
import { resolveShellSearchDisplayOverride } from '@factory/utils/shell';

import { ToolCallStatus } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import { getExecuteShellSearchDialect } from '@/services/ExecRuntimeConfigService';
import type {
  CollapsedToolGroup,
  GroupedItem,
  ToolExecution,
} from '@/types/types';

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

function normalizeExecuteSearch(
  item: HistoryMessage | ToolExecution
): HistoryMessage | ToolExecution {
  if (
    !isToolExecution(item) ||
    item.toolName !== TOOL_LLM_ID_EXECUTE ||
    (item.status !== ToolCallStatus.Completed &&
      item.status !== ToolCallStatus.Error) ||
    typeof item.toolInput.command !== 'string' ||
    typeof item.result !== 'string'
  ) {
    return item;
  }

  const override = resolveShellSearchDisplayOverride({
    command: item.toolInput.command,
    resultText: item.result,
    isError: item.isError === true,
    dialect: getExecuteShellSearchDialect(),
  });
  if (!override) return item;

  return {
    ...item,
    toolName: override.toolName,
    toolInput: override.input,
    result: override.result,
    isError: override.isError,
    executionPhase: undefined,
    status: override.isError ? ToolCallStatus.Error : ToolCallStatus.Completed,
  };
}

function isGroupableTool(item: HistoryMessage | ToolExecution): boolean {
  return (
    'toolName' in item &&
    typeof (item as ToolExecution).toolName === 'string' &&
    GROUPABLE_TOOLS.has((item as ToolExecution).toolName)
  );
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
 * Applies to: Read, Grep, Glob, LS, WebSearch, FetchUrl, SpawnAgent.
 *
 * Any other row ends the run and is kept, so callers pass only rows that
 * render: grouping never removes content.
 */
export function groupConsecutiveReadTools(
  messages: Array<HistoryMessage | ToolExecution>,
  _compact?: boolean,
  options?: {
    collapseSingletonGroups?: boolean;
    normalizeExecuteSearches?: boolean;
  }
): GroupedItem[] {
  const normalizedMessages = options?.normalizeExecuteSearches
    ? messages.map(normalizeExecuteSearch)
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
