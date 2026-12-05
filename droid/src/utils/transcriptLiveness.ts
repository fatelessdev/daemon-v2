import { ToolExecutionRenderStatus } from '@factory/droid-sdk-core/protocol/droid';
import { TOOL_LLM_ID_TODO_WRITE } from '@factory/droid-sdk-core/protocol/tools';
import { isScriptLifecycleWrapper } from '@factory/utils/messages';
import {
  getToolCallState,
  ToolCallReader,
} from '@factory/utils/toolCallGrouping';

import { MessageType, ToolCallStatus } from '@/hooks/enums';
import type { HistoryMessage } from '@/hooks/types';
import type { ToolExecution } from '@/types/types';

import type { ToolCallState } from '@factory/utils/toolCallGrouping';

export function isToolExecution(
  item: HistoryMessage | ToolExecution
): item is ToolExecution {
  return 'toolName' in item && 'status' in item;
}

export function isHiddenScriptLifecycleWrapperItem(
  item: HistoryMessage | ToolExecution
): boolean {
  if (isToolExecution(item)) {
    return isScriptLifecycleWrapper(
      item.toolName,
      item.scriptExecution !== undefined
    );
  }
  return (
    item.messageType === MessageType.ToolCall &&
    item.toolName !== undefined &&
    isScriptLifecycleWrapper(item.toolName, item.scriptExecution !== undefined)
  );
}

// Internal bookkeeping tools that should not surface in any UI.
// `isVisibleToUser: false` only controls public listings.
const HIDDEN_FROM_UI_TOOL_NAMES = new Set(['UpgradeSessionModel']);

export function isHiddenFromUiTool(toolName: string): boolean {
  return HIDDEN_FROM_UI_TOOL_NAMES.has(toolName);
}

/**
 * Whether the transcript draws no row for a call to this tool. TodoWrite
 * shows in the pinned plan instead, with at most its hook summary inline.
 */
export function drawsNoTranscriptRow(toolName: string): boolean {
  return toolName === TOOL_LLM_ID_TODO_WRITE || isHiddenFromUiTool(toolName);
}

export function isExitSpecModeProposalInput(
  toolName: string,
  toolInput: Record<string, unknown>
): boolean {
  return (
    toolName === 'ExitSpecMode' &&
    typeof toolInput.plan === 'string' &&
    toolInput.plan.length > 0
  );
}

export function isExitSpecModeProposalTool(tool: ToolExecution): boolean {
  return isExitSpecModeProposalInput(tool.toolName, tool.toolInput);
}

function isStaticProposeMissionProposalTool(tool: ToolExecution): boolean {
  return (
    tool.toolName === 'ProposeMission' &&
    typeof tool.toolInput.proposal === 'string' &&
    tool.toolInput.proposal.length > 0
  );
}

export function isStaticApprovalProposalTool(tool: ToolExecution): boolean {
  return (
    isExitSpecModeProposalTool(tool) || isStaticProposeMissionProposalTool(tool)
  );
}

/**
 * Whether a non-tool-execution transcript row still mutates in place. Both
 * `<Static>` commit gates (logical boundary and render-plan ledger) consult
 * this, so a new live-state source only needs to be taught here: a row that
 * commits mid-flight freezes silently.
 */
export function isLiveHistoryMessageForTranscript(
  message: Pick<HistoryMessage, 'isStreaming' | 'toolCallStatus'>
): boolean {
  return (
    message.isStreaming === true ||
    message.toolCallStatus === ToolCallStatus.Pending ||
    message.toolCallStatus === ToolCallStatus.Executing
  );
}

const RENDER_STATUS: Record<ToolCallStatus, ToolExecutionRenderStatus> = {
  [ToolCallStatus.Pending]: ToolExecutionRenderStatus.Pending,
  [ToolCallStatus.Executing]: ToolExecutionRenderStatus.Executing,
  [ToolCallStatus.Completed]: ToolExecutionRenderStatus.Completed,
  [ToolCallStatus.Error]: ToolExecutionRenderStatus.Error,
};

/**
 * The facts a transcript row holds of a call. A row that does not know its
 * tool passes no name, which is read only for a patch's failed files.
 */
type CallFacts = Pick<
  ToolExecution,
  'result' | 'isError' | 'status' | 'executionPhase'
> &
  Partial<Pick<ToolExecution, 'toolName'>>;

/**
 * How a call stands, as `reader` reads it: by default as a row, a group and
 * a header read it.
 */
export function getCallState(
  call: CallFacts,
  reader: ToolCallReader = ToolCallReader.Terminal
): ToolCallState {
  return getToolCallState(
    {
      name: call.toolName,
      result: call.result,
      isError: call.isError,
      status: RENDER_STATUS[call.status],
      executionPhase: call.executionPhase,
    },
    reader
  );
}

export function isLiveToolExecutionForTranscript(
  tool: ToolExecution,
  options?: { staticToolIds?: ReadonlySet<string> }
): boolean {
  if (options?.staticToolIds?.has(tool.id) === true) {
    return false;
  }

  return (
    tool.status === ToolCallStatus.Pending ||
    tool.status === ToolCallStatus.Executing
  );
}

export function isLiveTranscriptItem(
  item: HistoryMessage | ToolExecution
): boolean {
  return isToolExecution(item)
    ? isLiveToolExecutionForTranscript(item)
    : isLiveHistoryMessageForTranscript(item);
}
