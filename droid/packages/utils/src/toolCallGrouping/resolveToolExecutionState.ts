import {
  ToolExecutionLifecyclePhase,
  ToolExecutionRenderStatus,
  type ToolExecutionState,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import { TOOL_LLM_ID_EXECUTE } from '@factory/droid-sdk-core/protocol/tools';

import { toolResultDisplayText } from '../messages';
import {
  couldBecomeShellSearchCommand,
  resolveShellSearchDisplayOverrides,
} from '../shell';

import type { ExplorationGroupingOptions } from './types';
import type { ToolResultBlock } from '@factory/droid-sdk-core/protocol/sessionV2';

interface ResolveToolExecutionStateParams {
  toolUseId: string;
  toolName: string;
  toolInput: Record<string, unknown>;
  result?: ToolResultBlock['content'];
  isError?: boolean;
  status?: ToolExecutionRenderStatus;
  progressUpdates?: ToolStreamingUpdate[];
  executionPhase?: ToolExecutionLifecyclePhase;
}

function deriveFallbackStatus({
  result,
  isError,
  progressUpdates,
}: Pick<
  ResolveToolExecutionStateParams,
  'result' | 'isError' | 'progressUpdates'
>): ToolExecutionRenderStatus {
  if (result !== undefined) {
    return isError
      ? ToolExecutionRenderStatus.Error
      : ToolExecutionRenderStatus.Completed;
  }

  if ((progressUpdates?.length ?? 0) > 0) {
    return ToolExecutionRenderStatus.Executing;
  }

  return ToolExecutionRenderStatus.Streaming;
}

export function resolveToolExecutionState({
  toolUseId,
  toolName,
  toolInput,
  result,
  isError,
  status,
  progressUpdates,
  executionPhase,
}: ResolveToolExecutionStateParams): ToolExecutionState {
  const lifecycleStatus =
    executionPhase === ToolExecutionLifecyclePhase.StreamingInput
      ? ToolExecutionRenderStatus.Streaming
      : executionPhase === ToolExecutionLifecyclePhase.Queued
        ? ToolExecutionRenderStatus.Pending
        : executionPhase === ToolExecutionLifecyclePhase.Executing
          ? ToolExecutionRenderStatus.Executing
          : executionPhase !== undefined
            ? ToolExecutionRenderStatus.Completed
            : status;
  const resolvedProgressUpdates = progressUpdates ?? [];
  const hasProgressUpdates = resolvedProgressUpdates.length > 0;
  const shouldPromoteToExecuting =
    (lifecycleStatus === ToolExecutionRenderStatus.Streaming ||
      lifecycleStatus === ToolExecutionRenderStatus.Pending) &&
    hasProgressUpdates;
  const resolvedStatus =
    result !== undefined
      ? isError
        ? ToolExecutionRenderStatus.Error
        : ToolExecutionRenderStatus.Completed
      : shouldPromoteToExecuting
        ? ToolExecutionRenderStatus.Executing
        : (lifecycleStatus ??
          deriveFallbackStatus({
            result,
            isError,
            progressUpdates: resolvedProgressUpdates,
          }));

  return {
    toolUseId,
    toolName,
    toolInput,
    result,
    isError,
    status: resolvedStatus,
    progressUpdates: resolvedProgressUpdates,
  };
}

/**
 * Whether an Execute call should stay hidden because its input is still
 * streaming and could still turn into a search command. A search's renderer
 * is chosen only after input is final; other commands show a live preview.
 * Only a known StreamingInput phase counts: an unknown phase (after a store
 * reset, or a TOOL_CALL this client never saw) means the input is already
 * final, so hiding would blank the card until a result arrives.
 * `shellSearchDialect` is the shell the command runs in; POSIX unless given.
 */
export function isStreamingPossibleExecuteSearch({
  toolName,
  toolInput,
  executionPhase,
  shellSearchDialect,
}: Pick<
  ResolveToolExecutionStateParams,
  'toolName' | 'toolInput' | 'executionPhase'
> &
  Pick<ExplorationGroupingOptions, 'shellSearchDialect'>): boolean {
  return (
    toolName === TOOL_LLM_ID_EXECUTE &&
    executionPhase === ToolExecutionLifecyclePhase.StreamingInput &&
    couldBecomeShellSearchCommand(toolInput.command, shellSearchDialect)
  );
}

/**
 * Resolve finalized Execute input identically for grouping and standalone rows.
 * `shellSearchDialect` is the shell the command ran in; POSIX unless given.
 */
export function resolveExecuteSearchDisplay({
  toolName,
  toolInput,
  result,
  isError = false,
  status,
  executionPhase,
  shellSearchDialect,
}: ResolveToolExecutionStateParams &
  Pick<ExplorationGroupingOptions, 'shellSearchDialect'>): ReturnType<
  typeof resolveShellSearchDisplayOverrides
> {
  if (
    toolName !== TOOL_LLM_ID_EXECUTE ||
    status === ToolExecutionRenderStatus.Streaming
  ) {
    return null;
  }
  if (
    result === undefined &&
    status !== ToolExecutionRenderStatus.Pending &&
    status !== ToolExecutionRenderStatus.Executing &&
    executionPhase !== ToolExecutionLifecyclePhase.SettledAfterExecution
  ) {
    return null;
  }
  return resolveShellSearchDisplayOverrides({
    command: toolInput.command,
    resultText: result === undefined ? '' : toolResultDisplayText(result),
    isError,
    dialect: shellSearchDialect,
  });
}
