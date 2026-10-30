import { ToolExecutionLifecyclePhase } from '@factory/droid-sdk-core/protocol/droid';

import { ToolHeaderState } from '@/components/enums';
import { ToolCallStatus } from '@/hooks/enums';
import { isCancelLikeToolResult } from '@/utils/error-messages';

interface ResolveToolHeaderStateParams {
  status: ToolCallStatus;
  executionPhase?: ToolExecutionLifecyclePhase;
  result?: string;
  isError?: boolean;
  isAwaitingPermission?: boolean;
  renderRegion?: 'static' | 'dynamic';
}

function isTerminalStatus(status: ToolCallStatus): boolean {
  return status === ToolCallStatus.Completed || status === ToolCallStatus.Error;
}

function resolveUnknownPhase(
  status: ToolCallStatus,
  result: string | undefined
): ToolHeaderState {
  if (!isTerminalStatus(status)) {
    return ToolHeaderState.Active;
  }

  return result && isCancelLikeToolResult(result)
    ? ToolHeaderState.NotExecuted
    : ToolHeaderState.Executed;
}

/**
 * Single state projection used by ordinary and collapsed tool headers.
 * Permission is an overlay; lifecycle phase remains the source of truth for
 * whether a tool is streaming input, queued, executing, or settled.
 */
export function resolveToolHeaderState({
  status,
  executionPhase,
  result,
  isError = status === ToolCallStatus.Error,
  isAwaitingPermission = false,
  renderRegion,
}: ResolveToolHeaderStateParams): ToolHeaderState {
  if (isAwaitingPermission) {
    // A static proposal copy cannot repaint after approval, so preserve its
    // settled color instead of freezing a permission-muted header forever.
    return renderRegion === 'static'
      ? ToolHeaderState.Executed
      : ToolHeaderState.NotExecuted;
  }

  switch (executionPhase) {
    case ToolExecutionLifecyclePhase.StreamingInput:
      return isTerminalStatus(status)
        ? resolveUnknownPhase(status, result)
        : ToolHeaderState.Active;
    case ToolExecutionLifecyclePhase.Queued:
      return ToolHeaderState.NotExecuted;
    case ToolExecutionLifecyclePhase.Executing:
      return isTerminalStatus(status)
        ? ToolHeaderState.Executed
        : ToolHeaderState.Active;
    case ToolExecutionLifecyclePhase.SettledAfterExecution:
      return ToolHeaderState.Executed;
    case ToolExecutionLifecyclePhase.SettledWithoutExecution:
      return isError || (result && isCancelLikeToolResult(result))
        ? ToolHeaderState.NotExecuted
        : ToolHeaderState.Executed;
    case ToolExecutionLifecyclePhase.SettledUnknown:
    default:
      return resolveUnknownPhase(status, result);
  }
}
