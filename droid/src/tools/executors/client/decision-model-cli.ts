import { z } from 'zod';

import {
  DECISION_MODEL_TOOL_CALL_ID_HEADER,
  DECISION_MODEL_TOOL_CALL_ID_MAX_LENGTH,
  DecisionModelEvaluateResponseSchema,
  DecisionModelPath,
} from '@factory/common/api/decision-models';
import { WORKSTREAM_ID_HEADER } from '@factory/common/llm';
import { ToolExecutionErrorType } from '@factory/common/session';
import { fetch } from '@factory/droid-core/api/fetch';
import { withManagedRequestGzip } from '@factory/droid-core/llms/client/redirectGuard';
import { DraftToolFeedbackType } from '@factory/droid-core/tools/enums';
import {
  isFetchError,
  MetaError,
  ToolAbortError,
} from '@factory/logging/errors';
import { isByokOnlyPolicy } from '@factory/utils/models/policy';

import { getUsageTurnAttributionHeaders } from '@/agent/turnContext';
import { getFactoryApiConfig } from '@/api/config';
import {
  canGzipManagedLlmRequests,
  resolveSessionWorkstreamId,
} from '@/llm-proxy/utils';
import { getSettingsService } from '@/services/SettingsService';
import type {
  CliClientSpecificToolDependencies,
  CliClientToolDependencies,
} from '@/tools/types';

import type {
  DecisionModelEvaluateRequest,
  DecisionModelEvaluateResponse,
} from '@factory/common/api/decision-models';
import type {
  ClientToolExecutor,
  DraftToolFeedback,
} from '@factory/droid-core/tools/types';
import type { FetchLike } from '@factory/utils/api/types';

/** Headers carrying unvalidated strings are dropped rather than failing fetch. */
const HEADER_SAFE_VALUE = /^[\x20-\x7e]+$/;

function buildOptionalHeader(
  name: string,
  value: string | undefined,
  maxLength = Number.POSITIVE_INFINITY
): Record<string, string> {
  return value !== undefined &&
    value.length <= maxLength &&
    HEADER_SAFE_VALUE.test(value)
    ? { [name]: value }
    : {};
}

const NO_FACTORY_MODEL_REFUSAL =
  "Decision models are not available under your organization's model policy.";

/**
 * Whether the org's model policy admits decision models. They are
 * Factory-managed inference, so a BYOK-only policy excludes them; the server
 * refuses a managed-inference-disabled org only after its content arrived.
 * Reads the policy in force without waiting: a turn joins the org settings
 * load before it starts, and the ambient gates run under their own deadline.
 */
export function isDecisionModelAllowedByOrgPolicy(): boolean {
  return !isByokOnlyPolicy(getSettingsService().getModelPolicy());
}

/**
 * Evaluates a decision request through the Factory decision API. The session,
 * its workstream and the tool call id attribute the billed usage. Throws a
 * `FetchError` for HTTP failures and a `ZodError` for a malformed response,
 * and refuses before building a request when the org policy excludes decision
 * models.
 */
export async function evaluateDecisionModel(
  request: DecisionModelEvaluateRequest,
  options: {
    sessionId?: string;
    toolCallId?: string;
    signal?: AbortSignal;
    /**
     * Names the turn the billed usage reports, for a caller that waited
     * between the turn it belongs to and this call. Without it the usage
     * reports the turn open when the call is made.
     */
    usageTurnAttributionHeaders?: Record<string, string>;
  }
): Promise<DecisionModelEvaluateResponse> {
  if (!isDecisionModelAllowedByOrgPolicy()) {
    throw new MetaError(NO_FACTORY_MODEL_REFUSAL);
  }
  const send: FetchLike = (input, init) =>
    fetch(input, init, getFactoryApiConfig({ headerPurpose: 'usage' }));
  const response = await (
    canGzipManagedLlmRequests() ? withManagedRequestGzip(send) : send
  )(DecisionModelPath.Evaluate, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      ...(options.usageTurnAttributionHeaders ??
        getUsageTurnAttributionHeaders()),
      ...buildOptionalHeader('x-session-id', options.sessionId),
      ...buildOptionalHeader(
        WORKSTREAM_ID_HEADER,
        options.sessionId && resolveSessionWorkstreamId(options.sessionId)
      ),
      ...buildOptionalHeader(
        DECISION_MODEL_TOOL_CALL_ID_HEADER,
        options.toolCallId,
        DECISION_MODEL_TOOL_CALL_ID_MAX_LENGTH
      ),
    },
    body: JSON.stringify(request),
    signal: options.signal,
  });
  return DecisionModelEvaluateResponseSchema.parse(await response.json());
}

const BackendErrorBodySchema = z.object({ detail: z.string().min(1) });

/** Reads the backend's user-facing `detail` from a failed Factory API call. */
function readBackendDetail(errorBody: unknown): string | undefined {
  if (typeof errorBody !== 'string') return undefined;
  let body: unknown;
  try {
    body = JSON.parse(errorBody);
  } catch (parseError) {
    // Non-JSON bodies (proxy error pages) carry no user-facing detail.
    if (parseError instanceof SyntaxError) return undefined;
    throw parseError;
  }
  const parsed = BackendErrorBodySchema.safeParse(body);
  return parsed.success ? parsed.data.detail : undefined;
}

function describeFailure(error: unknown): string {
  if (
    error instanceof MetaError &&
    error.message === NO_FACTORY_MODEL_REFUSAL
  ) {
    return NO_FACTORY_MODEL_REFUSAL;
  }
  if (!isFetchError(error)) {
    return 'The decision model request failed or returned an invalid response.';
  }
  const status = error.response.status;
  const detail = readBackendDetail(error.metadata?.errorMessage);
  switch (status) {
    case 400:
      return `The decision model rejected the request: ${detail ?? 'invalid questions or state'}. Fix the input and retry.`;
    case 401:
      return 'Authentication is required to use decision models. Sign in and try again.';
    case 402:
      return detail ?? 'Usage limit reached for decision models.';
    case 403:
      return (
        detail ?? 'Decision models are not available for this organization.'
      );
    case 429:
      return 'Decision model rate limit reached. Wait briefly before retrying.';
    case 503:
      return 'The decision model is temporarily unavailable. Retry shortly.';
    default:
      return `Decision model request failed (HTTP ${status}).`;
  }
}

export class DecisionModelCliExecutor implements ClientToolExecutor<
  CliClientSpecificToolDependencies,
  DecisionModelEvaluateResponse,
  never,
  DecisionModelEvaluateRequest
> {
  async *execute(
    dependencies: CliClientToolDependencies,
    parameters: DecisionModelEvaluateRequest
  ): AsyncGenerator<DraftToolFeedback<DecisionModelEvaluateResponse>> {
    if (dependencies.abortSignal?.aborted) throw new ToolAbortError();

    try {
      const value = await evaluateDecisionModel(parameters, {
        sessionId: dependencies.sessionId,
        toolCallId: dependencies.toolCallId,
        signal: dependencies.abortSignal,
      });
      yield { type: DraftToolFeedbackType.Result, isError: false, value };
    } catch (error) {
      if (
        dependencies.abortSignal?.aborted ||
        (error instanceof Error && error.name === 'AbortError')
      ) {
        throw new ToolAbortError();
      }
      const message = describeFailure(error);
      yield {
        type: DraftToolFeedbackType.Result,
        isError: true,
        errorType: ToolExecutionErrorType.ExternalAPIError,
        llmError: message,
        userError: message,
      };
    }
  }
}
