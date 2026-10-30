import { APIError as AnthropicAPIError } from '@anthropic-ai/sdk';
import { APIError as OpenAIAPIError } from 'openai';

import {
  LLMError,
  classifyLlmFailureReason,
} from '@factory/droid-core/llms/errors';
import { logException, Metrics, type MetricLabels } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import { isAbortError } from '@factory/utils/function';

import { extractStatusCodeFromMessage } from '@/utils/statusCode';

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
 * detected separately. A raw provider SDK error is classified by the shared
 * taxonomy; any other error (such as a tool or GitHub 401, whose status says
 * nothing about the model provider) is `uncategorized`.
 */
export function extractAgentErrorType(error: unknown): string {
  for (
    let current = error, depth = 0;
    current != null && depth < 5;
    current = (current as { cause?: unknown }).cause, depth += 1
  ) {
    // Typed reason wins over the name/message abort heuristic, so an
    // LLMError that merely mentions "aborted" keeps its assigned reason.
    if (current instanceof LLMError) {
      return current.getReason();
    }
    if (isAbortError(current)) {
      return 'aborted';
    }
  }
  return error instanceof AnthropicAPIError || error instanceof OpenAIAPIError
    ? classifyLlmFailureReason(error)
    : 'uncategorized';
}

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

  logException(error, message, {
    statusCode,
    ...params,
  });

  Metrics.addToCounter(Metric.AGENT_ERROR_COUNT, 1, {
    reason: message,
    errorMessage,
    errorType: extractAgentErrorType(error),
    statusCode,
    ...params,
  });
}
