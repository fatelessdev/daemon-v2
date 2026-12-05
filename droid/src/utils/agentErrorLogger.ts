import { APIError as AnthropicAPIError } from '@anthropic-ai/sdk';
import { APIError as OpenAIAPIError } from 'openai';

import { ChatFailureReason } from '@factory/droid-core/core/enums';
import {
  LLMError,
  classifyLlmFailureReason,
  getFactoryDisplayable402Body,
  isMissingCredentialsError,
} from '@factory/droid-core/llms/errors';
import { isLeasedCredentialFailure } from '@factory/droid-core/llms/provider/index';
import {
  logException,
  logWarnOnce,
  Metrics,
  type MetricLabels,
} from '@factory/logging';
import { isDroidCoreLlmRequestError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { getErrorKind } from '@factory/utils/errors';
import { isAbortError } from '@factory/utils/function';

import {
  SubmittedMessageNotSavedError,
  TurnRecordNotSavedError,
} from '@/core/errors';
import { HookStopError } from '@/hooks/errors';
import { REFUSED_SAVE_ERROR_TYPES } from '@/telemetry/agent/constants';
import { extractStatusCodeFromMessage } from '@/utils/statusCode';

function refusedSaveErrorType(refusal: unknown): string {
  const kind = getErrorKind(refusal);
  return REFUSED_SAVE_ERROR_TYPES.has(kind) ? kind : 'uncategorized';
}

/**
 * Bounded machine-readable cause for the agent error counter, attached as the
 * already-allowlisted `errorType` label (the established convention for
 * per-domain bounded error classifications). `errorMessage` is stripped from
 * both metric attribute allow-lists as free-text, which left failure-rate
 * dashboards unable to exclude user aborts, network blips, and quota noise
 * anywhere but Axiom's raw log stream.
 *
 * Rather than re-deriving the cause from message substrings, reuse the typed
 * taxonomy the LLM layer already assigns: every `LLMError` carries a
 * `ChatFailureReason` (throttling, networkError, paymentRequired, ...). The
 * cause chain is walked because callers may wrap the original failure. User
 * aborts are the one cause with no `ChatFailureReason` value, so they are
 * detected separately. Marked LLM-request errors, raw provider SDK errors and
 * displayable Factory 402s use the shared taxonomy; such a 402 is a billing
 * denial even when no model request was made, as when the BYOK usage check
 * refuses the turn. A connected-account credential Factory refused to lease
 * is no `LLMError`, so it gets the reason its turn is recorded with. A save
 * the transcript refused is named by what it refused the save with, never by
 * its words. Other errors (such as a tool or GitHub 401, whose status says
 * nothing about the model provider) are `uncategorized`.
 */
export function extractAgentErrorType(error: unknown): string {
  for (
    let current = error, depth = 0;
    current != null && depth < 5;
    current = (current as { cause?: unknown }).cause, depth += 1
  ) {
    // A message refusal's cause is the full disk it names, when there is one.
    if (current instanceof SubmittedMessageNotSavedError) {
      return refusedSaveErrorType(current.cause ?? current.refusal);
    }
    if (current instanceof TurnRecordNotSavedError) {
      return refusedSaveErrorType(current.refusal);
    }
    // Typed reason wins over the name/message abort heuristic, so an
    // LLMError that merely mentions "aborted" keeps its assigned reason.
    if (current instanceof LLMError) {
      return current.getReason();
    }
    // A hook's stop reason is prose its author wrote; "aborted" in it is no
    // abort.
    if (current instanceof HookStopError) {
      return 'uncategorized';
    }
    if (isLeasedCredentialFailure(current)) {
      return classifyLlmFailureReason(current);
    }
    // Raised before any request, so it carries no LLM request mark.
    if (isMissingCredentialsError(current)) {
      return ChatFailureReason.MissingCredentials;
    }
    if (isAbortError(current)) {
      return 'aborted';
    }
    if (isDroidCoreLlmRequestError(current)) {
      return classifyLlmFailureReason(current);
    }
  }
  return error instanceof AnthropicAPIError ||
    error instanceof OpenAIAPIError ||
    getFactoryDisplayable402Body(error) !== null
    ? classifyLlmFailureReason(error)
    : 'uncategorized';
}

/**
 * Logs a terminal agent error and counts it in `agent_error_count`. Missing
 * credentials fail every turn until provided, so they are warned once.
 */
export function logAgentException(
  error: unknown,
  message: string,
  params: {
    modelId: string;
    severity: NonNullable<MetricLabels['severity']>;
    [key: string]: unknown;
  }
) {
  const errorMessage = error instanceof Error ? error.message : String(error);

  const statusCode = extractStatusCodeFromMessage(errorMessage);
  const errorType = extractAgentErrorType(error);

  if (errorType === ChatFailureReason.MissingCredentials) {
    logWarnOnce(
      ChatFailureReason.MissingCredentials,
      '[Agent] Model credentials are missing',
      { cause: error, statusCode, ...params }
    );
  } else {
    logException(error, message, {
      statusCode,
      ...params,
    });
  }

  Metrics.addToCounter(Metric.AGENT_ERROR_COUNT, 1, {
    reason: message,
    errorMessage,
    errorType,
    statusCode,
    ...params,
  });
}
