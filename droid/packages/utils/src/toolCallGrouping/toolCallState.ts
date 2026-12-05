import {
  TOOL_EXECUTION_BATCH_CANCELLED_NON_INTERACTIVE_RESULT_TEXT,
  TOOL_EXECUTION_BATCH_CANCELLED_RESULT_TEXT,
  TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT,
  TOOL_EXECUTION_CANCELLED_RESULT_TEXT,
  TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
  TOOL_RESULT_CANCELLED_PREFIX,
  TOOL_RESULT_PENDING_MARKER,
} from '@factory/common/sessionV2';
import {
  settleToolExecutionLifecyclePhase,
  ToolExecutionLifecyclePhase,
  ToolExecutionRenderStatus,
} from '@factory/droid-sdk-core/protocol/droid';
import { TOOL_LLM_ID_APPLY_PATCH } from '@factory/droid-sdk-core/protocol/tools';

import {
  hasFailedApplyPatchFile,
  toolResultDisplayText,
  toolResultErrorMessage,
} from '../messages';
import { ToolCallReader, ToolCallState } from './enums';

import type { GroupableToolCall } from './types';

function hasResult(
  result: GroupableToolCall['result']
): result is NonNullable<GroupableToolCall['result']> {
  return result !== undefined && result !== TOOL_RESULT_PENDING_MARKER;
}

function isErrored(call: Pick<GroupableToolCall, 'isError' | 'status'>) {
  return (
    call.isError === true || call.status === ToolExecutionRenderStatus.Error
  );
}

/**
 * Takes off what toolResultErrorMessage puts before a failed result's text.
 * Host markers like "Tool cancelled: ..." arrive under it. The envelope is
 * asked for per call, so loading this module calls nothing in ../messages.
 */
export function stripErrorEnvelope(resultText: string): string {
  const envelope = toolResultErrorMessage('');
  return resultText.startsWith(envelope)
    ? resultText.slice(envelope.length)
    : resultText;
}

/**
 * A result's text, trimmed, without every error envelope it carries: a
 * failure relayed through another tool arrives wrapped more than once.
 */
export function stripErrorEnvelopes(resultText: string): string {
  let text = resultText.trim();
  for (
    let bare = stripErrorEnvelope(text);
    bare !== text;
    bare = stripErrorEnvelope(text)
  ) {
    text = bare.trimStart();
  }
  return text;
}

const HOST_STOP_TEXTS: ReadonlySet<string> = new Set([
  TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT,
  TOOL_EXECUTION_BATCH_CANCELLED_RESULT_TEXT,
  TOOL_EXECUTION_BATCH_CANCELLED_NON_INTERACTIVE_RESULT_TEXT,
  TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
]);

/**
 * How each reader takes a host stop text. The terminal counts one only on a
 * call that errored or settled without executing, since a successful output
 * can be those words, and counts "Tool cancelled:" with them. The desktop
 * counts a stop text on any call, since a session can hold one stored with
 * no error flag and nothing else there marks the call errored, and draws
 * "Tool cancelled:" as the error it is stored as. A compact row marks only
 * an errored call: it counts a stop text on one, and draws "Tool cancelled:"
 * as the error it is stored as.
 */
const HOST_STOP_READING: Record<
  ToolCallReader,
  { countsCancelledPrefix: boolean; countsOnlyOnErroredCall: boolean }
> = {
  [ToolCallReader.Terminal]: {
    countsCancelledPrefix: true,
    countsOnlyOnErroredCall: true,
  },
  [ToolCallReader.Desktop]: {
    countsCancelledPrefix: false,
    countsOnlyOnErroredCall: false,
  },
  [ToolCallReader.CompactRow]: {
    countsCancelledPrefix: false,
    countsOnlyOnErroredCall: true,
  },
};

/**
 * Whether a result is one the host wrote for a call it cancelled: bare or
 * under the envelope a failed result is stored in, the whole text is a host
 * stop text or, for a reader that counts it, starts "Tool cancelled:". The
 * text a request answers an unanswered call with counts only as that request
 * writes it. The same words anywhere else are the tool's own.
 */
export function isCancelLikeToolResult(
  resultText: string,
  reader: ToolCallReader
): boolean {
  const text = resultText.trim();
  const body = stripErrorEnvelope(text);
  return (
    HOST_STOP_TEXTS.has(body) ||
    text === toolResultErrorMessage(TOOL_EXECUTION_CANCELLED_RESULT_TEXT) ||
    (HOST_STOP_READING[reader].countsCancelledPrefix &&
      body.startsWith(TOOL_RESULT_CANCELLED_PREFIX))
  );
}

/**
 * Whether a call was cancelled or interrupted instead of running to an
 * outcome: its result is a host cancellation, on a call the reader counts
 * one on.
 */
function isCancelledToolCall(
  call: Pick<
    GroupableToolCall,
    'result' | 'isError' | 'status' | 'executionPhase'
  >,
  reader: ToolCallReader
): boolean {
  return (
    hasResult(call.result) &&
    (!HOST_STOP_READING[reader].countsOnlyOnErroredCall ||
      isErrored(call) ||
      call.executionPhase ===
        ToolExecutionLifecyclePhase.SettledWithoutExecution) &&
    isCancelLikeToolResult(toolResultDisplayText(call.result), reader)
  );
}

/** Classifies a call as `reader` reads it. The first condition that holds wins. */
export function getToolCallState(
  // The name is read only for a patch's failed files.
  call: Pick<
    Partial<GroupableToolCall>,
    'name' | 'result' | 'isError' | 'status' | 'executionPhase'
  >,
  reader: ToolCallReader
): ToolCallState {
  if (isCancelledToolCall(call, reader)) return ToolCallState.Interrupted;
  if (isErrored(call)) {
    // An errored call that settled without executing and holds no reason
    // never ran, as an ended-early reply's unanswered call, whose answer can
    // be stored empty.
    return call.executionPhase ===
      ToolExecutionLifecyclePhase.SettledWithoutExecution &&
      (call.result === undefined || toolResultDisplayText(call.result) === '')
      ? ToolCallState.Interrupted
      : ToolCallState.Failed;
  }
  if (hasResult(call.result)) {
    return call.name === TOOL_LLM_ID_APPLY_PATCH &&
      hasFailedApplyPatchFile(call.result)
      ? ToolCallState.Failed
      : ToolCallState.Done;
  }
  // A call stored as completed with no result did complete: its result sits
  // elsewhere, as a finished search chain's rolled-in rows.
  if (call.status === ToolExecutionRenderStatus.Completed) {
    return ToolCallState.Done;
  }
  const phase = call.executionPhase;
  if (
    phase !== undefined &&
    settleToolExecutionLifecyclePhase(phase) === phase
  ) {
    return ToolCallState.Done;
  }
  return phase === ToolExecutionLifecyclePhase.Executing ||
    (phase === undefined && call.status === ToolExecutionRenderStatus.Executing)
    ? ToolCallState.Running
    : ToolCallState.Waiting;
}
