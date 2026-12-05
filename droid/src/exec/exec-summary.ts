import {
  ExecSummarySubtype,
  ExecSummaryType,
  type ExecErrorCode,
} from '@/exec/enums';
import type { ExecRunResult, ExecSummary, ExecUsage } from '@/exec/types';

/** Zero usage for error cases where no tokens were consumed. */
export function getZeroUsage(): ExecUsage {
  return {
    input_tokens: 0,
    output_tokens: 0,
    cache_read_input_tokens: 0,
    cache_creation_input_tokens: 0,
    factory_credits: 0,
    thinking_tokens: 0,
  };
}

export function buildExecSummaryFromResult(
  result: ExecRunResult,
  durationMs: number,
  usage: ExecUsage
): ExecSummary {
  return {
    type: ExecSummaryType.Result,
    subtype: result.isError
      ? ExecSummarySubtype.Failure
      : ExecSummarySubtype.Success,
    is_error: result.isError,
    ...(result.errorCode ? { error_code: result.errorCode } : {}),
    duration_ms: durationMs,
    num_turns: result.numTurns,
    turn_assistant_message_count: result.turnAssistantMessageCount,
    result: result.finalText,
    session_id: result.sessionId,
    usage,
  };
}

export function buildExecFailureSummary(
  sessionId: string,
  durationMs: number,
  usage: ExecUsage,
  numTurns?: number,
  resultText?: string,
  errorCode?: ExecErrorCode,
  turnAssistantMessageCount?: number
): ExecSummary {
  return {
    type: ExecSummaryType.Result,
    subtype: ExecSummarySubtype.Failure,
    is_error: true,
    ...(errorCode ? { error_code: errorCode } : {}),
    duration_ms: durationMs,
    num_turns: numTurns ?? 0,
    turn_assistant_message_count: turnAssistantMessageCount,
    result: resultText ?? '',
    session_id: sessionId,
    usage,
  };
}
