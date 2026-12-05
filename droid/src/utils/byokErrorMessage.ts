import { CROSS_ORIGIN_REDIRECT_BLOCKED_MESSAGE } from '@factory/droid-core/llms/client/constants';
import {
  extractHttpStatus,
  isQuotaExhaustedError,
  isToolSchemaCompatibilityError,
  isUpstreamAuthUnavailableError,
  LLMError,
} from '@factory/droid-core/llms/errors';
import {
  getCredentialSourceLabel,
  LeasedCredentialError,
  LeasedCredentialFailureReason,
} from '@factory/droid-core/llms/provider/connected-accounts';
import {
  ClaudePlanErrorCode,
  getClaudePlanErrorCode,
} from '@factory/droid-core/llms/provider/anthropic/claude-plan';
import {
  ChatGptPlanApiErrorCode,
  getChatGptPlanApiErrorCode,
} from '@factory/droid-core/llms/provider/openai/chatgpt-plan';
import { ModelProvider } from '@factory/droid-sdk-core/protocol/llm';
import { CustomModelCredentialSource } from '@factory/droid-sdk-core/protocol/settings';

import { getByokProviderMismatchGuidance } from '@/utils/byokValidation';

import type { CustomModel } from '@factory/common/settings';

interface ByokErrorMessage {
  key: string;
  params: Record<string, unknown>;
}

interface LeasedCredentialErrorKey {
  key: string;
  /** Display name of the connected account, for copy that names it. */
  provider?: string;
}

/**
 * Failures specific to a model billed to a connected model provider account.
 * The lease failure reason and OpenAI's `subscription_sharing_*` codes
 * identify the root cause exactly, so they take precedence over status-based
 * guesses.
 */
function getLeasedCredentialErrorKey(
  error: unknown
): LeasedCredentialErrorKey | undefined {
  if (error instanceof LeasedCredentialError) {
    const provider = getCredentialSourceLabel(error.credentialSource);
    switch (error.reason) {
      case LeasedCredentialFailureReason.Unavailable:
        return { key: 'errors:agent.leasedCredentialUnavailable', provider };
      case LeasedCredentialFailureReason.NotConnected:
      case LeasedCredentialFailureReason.ReconnectRequired:
        return {
          key: 'errors:agent.leasedCredentialReconnectRequired',
          provider,
        };
      case LeasedCredentialFailureReason.LeaseFailed:
        return { key: 'errors:agent.leasedCredentialLeaseFailed', provider };
      default: {
        const unreachable: never = error.reason;
        return unreachable;
      }
    }
  }
  const claudePlanKey = getClaudePlanErrorKey(error);
  if (claudePlanKey) return { key: claudePlanKey };
  const code = getChatGptPlanApiErrorCode(error);
  switch (code) {
    case undefined:
      return undefined;
    case ChatGptPlanApiErrorCode.UsageLimitExceeded:
      return { key: 'errors:agent.chatGptPlanUsageLimitExceeded' };
    case ChatGptPlanApiErrorCode.UserNotEligible:
      return { key: 'errors:agent.chatGptPlanIneligible' };
    case ChatGptPlanApiErrorCode.InvalidUser:
      return {
        key: 'errors:agent.leasedCredentialReconnectRequired',
        provider: getCredentialSourceLabel(
          CustomModelCredentialSource.ChatGptPlan
        ),
      };
    case ChatGptPlanApiErrorCode.UsageUnavailable:
    case ChatGptPlanApiErrorCode.UnsupportedCapability:
    case ChatGptPlanApiErrorCode.RouteNotSupported:
      return { key: 'errors:agent.chatGptPlanRequestRejected' };
    default: {
      const unreachable: never = code;
      return unreachable;
    }
  }
}

/**
 * The Claude plan relay's refusals. Daemon addition (deviation row 222),
 * worded like the ChatGPT plan's copy above.
 */
function getClaudePlanErrorKey(error: unknown): string | undefined {
  const code = getClaudePlanErrorCode(error);
  switch (code) {
    case undefined:
      return undefined;
    case ClaudePlanErrorCode.CliMissing:
      return 'errors:agent.claudePlanCliMissing';
    case ClaudePlanErrorCode.CliFailed:
      return 'errors:agent.claudePlanCliFailed';
    case ClaudePlanErrorCode.NotSignedIn:
      return 'errors:agent.claudePlanNotSignedIn';
    case ClaudePlanErrorCode.UsageCredits:
      return 'errors:agent.claudePlanUsageCredits';
    case ClaudePlanErrorCode.UsageLimit:
      return 'errors:agent.claudePlanUsageLimitExceeded';
    default: {
      const unreachable: never = code;
      return unreachable;
    }
  }
}

// Statuses whose cause is more specific than a provider-type mismatch: auth
// (401), billing (402), permission (403), and rate limiting (429). We do not
// override their dedicated handling with mapping guidance even when the model
// name implies a different provider.
const PROVIDER_MISMATCH_EXCLUDED_STATUSES = new Set([
  '401',
  '402',
  '403',
  '429',
]);

const PROVIDER_MISMATCH_STATUSES = new Set(['400', '404', '502']);

const PROVIDER_MISMATCH_FAILURE_PATTERNS = [
  /unknown provider for model/i,
  /provider endpoint not found/i,
];

const IMAGE_UNSUPPORTED_PATTERNS = [
  /\b(?:does not|doesn't|do not|cannot|can't)\s+support\s+(?:image(?:s|\s+inputs?)?\b(?!\s+(?:formats?|urls?|sizes?|types?|resolutions?)\b)|vision\b|multimodal\b)/i,
  /\b(?:image(?:s|\s+inputs?)?|vision|multimodal)\s+(?:is|are)\s+not\s+supported\b/i,
  /\bunsupported\s+(?:image\s+inputs?|images|vision|multimodal)\b/i,
];

/** Azure AI Foundry failures whose fix is specific to Azure configuration. */
function getAzureErrorKey(
  statusCode: string | undefined,
  failureText: string,
  provider: ModelProvider
): string | undefined {
  if (statusCode === '403') return 'errors:agent.byokErrorAzurePermission';
  if (statusCode === '404') return 'errors:agent.byokErrorAzureNotFound';
  if (
    statusCode === '400' &&
    provider === ModelProvider.OPENAI &&
    /model (?:is )?not supported/i.test(failureText)
  ) {
    return 'errors:agent.byokErrorAzureResponsesUnsupported';
  }
  return undefined;
}

/**
 * Map a failed BYOK custom-model request to the i18n key + params used to
 * surface it to the user.
 *
 * Extracted from `AgentLoop` so the selection logic is unit-testable against a
 * real provider error. Status parsing mirrors the historical leading-status
 * convention (`"502 ..."`, `"400 status code (no body)"`) so existing branches
 * keep identical behavior for unrelated failures.
 */
export function selectByokErrorMessage(args: {
  error: unknown;
  errorMessage: string;
  customModel: CustomModel | null;
  mcpServerNames: string;
}): ByokErrorMessage {
  const {
    error,
    errorMessage: telemetrySafeErrorMessage,
    customModel,
    mcpServerNames,
  } = args;
  // Any error can carry a local diagnostic (a Bedrock credential failure
  // names the AWS profile there); the transcript is a local surface.
  const errorMessage =
    error instanceof Error
      ? LLMError.getLocalDiagnosticMessage(error)
      : telemetrySafeErrorMessage;

  if (errorMessage.includes(CROSS_ORIGIN_REDIRECT_BLOCKED_MESSAGE)) {
    return {
      key: 'errors:agent.errorPrefix',
      params: { message: CROSS_ORIGIN_REDIRECT_BLOCKED_MESSAGE },
    };
  }

  const statusMatch = errorMessage.match(/^(\d{3})\s/);
  const extractedStatus = extractHttpStatus(error);
  const statusCode =
    extractedStatus !== undefined
      ? String(extractedStatus)
      : (statusMatch?.[1] ?? undefined);
  const upstreamDetail =
    (error as { error?: { detail?: string } })?.error?.detail ??
    (error as { error?: { message?: string } })?.error?.message;
  const detailSuffix = upstreamDetail
    ? `\n\nUpstream error: ${upstreamDetail}`
    : '';
  const failureText = `${errorMessage}\n${upstreamDetail ?? ''}`;
  const hasProviderMismatchFailureSignal =
    (statusCode !== undefined && PROVIDER_MISMATCH_STATUSES.has(statusCode)) ||
    PROVIDER_MISMATCH_FAILURE_PATTERNS.some((pattern) =>
      pattern.test(failureText)
    );

  const leasedCredentialKey = getLeasedCredentialErrorKey(error);
  if (leasedCredentialKey) {
    return {
      key: leasedCredentialKey.key,
      params: {
        message: errorMessage,
        detailSuffix,
        provider: leasedCredentialKey.provider,
      },
    };
  }

  if (statusCode === '402') {
    return {
      key: 'errors:agent.byokError402',
      params: { errorMessage, detailSuffix },
    };
  }

  if (isToolSchemaCompatibilityError(error) && mcpServerNames.length > 0) {
    return {
      key: 'errors:agent.byokErrorMcpToolSchema',
      params: {
        message: errorMessage,
        detailSuffix,
        serverNames: mcpServerNames,
      },
    };
  }

  if (isUpstreamAuthUnavailableError(error)) {
    const providers = /\bproviders=([^)]*?)(?=,\s*model=|\))/i.exec(
      failureText
    )?.[1];
    return {
      key: 'errors:agent.byokErrorUpstreamAuthUnavailable',
      params: {
        message: errorMessage,
        detailSuffix,
        providers: providers ?? 'N/A',
      },
    };
  }

  if (isQuotaExhaustedError(error)) {
    const resetAt = /limit will reset at\s+([^\n."]+)/i.exec(failureText)?.[1];
    return {
      key: resetAt
        ? 'errors:agent.byokErrorQuotaExhaustedWithReset'
        : 'errors:agent.byokErrorQuotaExhausted',
      params: {
        message: errorMessage,
        detailSuffix,
        ...(resetAt ? { resetAt: resetAt.trim() } : {}),
      },
    };
  }

  if (
    customModel?.noImageSupport === false &&
    (statusCode === '400' || statusCode === '422') &&
    IMAGE_UNSUPPORTED_PATTERNS.some((pattern) => pattern.test(failureText))
  ) {
    return {
      key: 'errors:agent.byokErrorImagesUnsupported',
      params: { message: errorMessage, detailSuffix },
    };
  }

  // A model name that deterministically implies a different provider type is
  // the actionable root cause behind the request/routing failures it produces
  // (400 "provider endpoint not found", 404, 502 "unknown provider for model
  // X"). Surface the mapping guidance instead of the opaque generic message,
  // except for the auth/billing/permission/rate-limit statuses above.
  const mismatchGuidance = customModel
    ? getByokProviderMismatchGuidance(customModel)
    : undefined;
  if (
    mismatchGuidance &&
    hasProviderMismatchFailureSignal &&
    (statusCode === undefined ||
      !PROVIDER_MISMATCH_EXCLUDED_STATUSES.has(statusCode))
  ) {
    return {
      key: 'errors:agent.byokErrorProviderMismatch',
      params: {
        message: errorMessage,
        detailSuffix,
        guidance: mismatchGuidance,
      },
    };
  }

  const azureErrorKey = customModel?.azure
    ? getAzureErrorKey(statusCode, failureText, customModel.provider)
    : undefined;
  if (azureErrorKey) {
    return {
      key: azureErrorKey,
      params: { message: errorMessage, detailSuffix },
    };
  }

  if (statusCode === '400') {
    return {
      key: 'errors:agent.byokError400',
      params: { message: errorMessage, detailSuffix },
    };
  }

  return {
    key: 'errors:agent.byokErrorGeneric',
    params: { message: errorMessage, detailSuffix },
  };
}
