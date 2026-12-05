import {
  TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT,
  TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT,
} from '@factory/common/sessionV2';
import { InterruptReason } from '@factory/droid-sdk-core/protocol/droid';
import { assertNever } from '@factory/utils/errors';
import {
  isCancelLikeToolResult as isHostCancellation,
  stripErrorEnvelope,
  ToolCallReader,
} from '@factory/utils/toolCallGrouping';

import { ERROR_PREFIX, TOOL_CANCELLED_PREFIX } from '@/constants/constants';
import { HOOK_STOP_ERROR_NAME } from '@/hooks/constants';
import { getI18n } from '@/i18n/index';

/**
 * The persisted result of a call a stop cut off. A shutdown is not the
 * user's doing, so its calls read as interrupted.
 */
export function stoppedToolResultText(
  reason: InterruptReason
):
  | typeof TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT
  | typeof TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT {
  switch (reason) {
    case InterruptReason.User:
      return TOOL_EXECUTION_CANCELLED_BY_USER_RESULT_TEXT;
    case InterruptReason.Shutdown:
      return TOOL_EXECUTION_INTERRUPTED_RESULT_TEXT;
    default:
      return assertNever(reason);
  }
}

/**
 * The answer a call gets when a hook's stop cut it off. The cancel prefix is
 * literal, not translated: tool rows match it to show the call as stopped by
 * the hook instead of failed.
 */
export function hookStopResultText(reason: string): string {
  return `${TOOL_CANCELLED_PREFIX} ${getI18n().t(
    'common:toolExecution.cancelledByHookStop',
    { reason }
  )}`;
}

export function isUserCancellationMessage(errorText: string): boolean {
  const normalized = errorText.toLowerCase();
  return (
    normalized.includes('cancelled by user') ||
    normalized.includes('interrupted by user')
  );
}

const INNER_POLICY_REJECTION_PREFIX =
  'Script policy rejected this inner tool call: ';

/**
 * What a program catches when dispatch's policy refuses its inner call, and
 * the answer the call's row holds. A refusal by a thrown error names the
 * error for the program, and its row holds only the error's message.
 */
export function innerPolicyRejection(reason: string): string {
  return `${INNER_POLICY_REJECTION_PREFIX}${reason}`;
}

const HOOK_STOP_REASON_PREFIX = `${HOOK_STOP_ERROR_NAME}: `;

/**
 * The reason a Script's policy gave for refusing an inner call before it
 * ran, as a hook's denial, when `resultText` is the answer that left. A
 * row an older build stored names a hook stop's error before its reason;
 * the user sees only the hook's reason.
 */
export function getInnerPolicyRejectionReason(
  resultText: string
): string | undefined {
  const body = stripErrorEnvelope(resultText.trim());
  if (!body.startsWith(INNER_POLICY_REJECTION_PREFIX)) return undefined;
  const reason = body.slice(INNER_POLICY_REJECTION_PREFIX.length);
  return reason.startsWith(HOOK_STOP_REASON_PREFIX)
    ? reason.slice(HOOK_STOP_REASON_PREFIX.length)
    : reason;
}

/** Whether the terminal reads a result as one the host wrote for a call it cancelled. */
export function isCancelLikeToolResult(resultText: string): boolean {
  return isHostCancellation(resultText, ToolCallReader.Terminal);
}

/**
 * The text a failed call's row shows: the tool's own error without its
 * "Error:" prefix, or the generic line when no text is left.
 */
export function getToolErrorMessage(errorText: string): string {
  const ownText = errorText.startsWith(ERROR_PREFIX)
    ? errorText.slice(ERROR_PREFIX.length)
    : errorText;
  return ownText.trim() || getI18n().t('errors:generic.unsuccessful');
}
