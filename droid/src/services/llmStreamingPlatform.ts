import { fetch as factoryFetch } from '@factory/droid-core/api/fetch';
import { ChatFailureReason } from '@factory/droid-core/core/enums';
import { getRouteAwareRetryConfig } from '@factory/droid-core/llms/client/retryPolicy';
import { createSendMessageClient } from '@factory/droid-core/llms/client/sendMessage';
import {
  isProviderCapacityError,
  isThrottlingError,
  isTimeoutError,
  LLMError,
} from '@factory/droid-core/llms/errors';
import { LlmRetryReason } from '@factory/droid-sdk-core/protocol/droid';
import {
  getCachedRegion,
  resolveCliApiBaseUrl,
  getCustomerPremOrigin,
} from '@factory/runtime/auth';
import { isAbortError } from '@factory/utils/function';
import { sanitizeDeepToWellFormed } from '@factory/utils/text';

import { BackendClient } from '@/api/BackendClient';
import { getRuntimeAuthConfig } from '@/environment';
import { agentEventBus, AgentEvent } from '@/events/AgentEventBus';
import { buildSystemMessageBlocks } from '@/hooks/buildSystemMessageBlocks';
import { getI18n } from '@/i18n';
import {
  canRotateProvider,
  getNextProvider,
  usesFailoverRetryPolicy,
} from '@/llm-proxy/providerFamilyRouting';
import {
  assertCustomModelUsageAllowed,
  createProxyHeaders,
  createManagedLlmFetch,
  createManagedWebSocketAuthorizer,
  getLeasedCredentials,
  recordCustomModelUsage,
  resolveManagedLlmProxyUrls,
} from '@/llm-proxy/utils';
import { getAllowedModelIds } from '@/models/availability';
import { getTuiModelConfig } from '@/models/config';
import {
  getAgentProcessHost,
  getAgentRuntimeScope,
  getAgentWorkingDirectory,
} from '@/runtime/agent/AgentRuntimeScope';
import { resolveScopedAwsCredentials } from '@/services/awsCredentials/runtime';
import { convertDroidMessagesToAnthropic } from '@/services/message-converters';
import type { CreateCliSendMessageClientOptions } from '@/services/types';
import { handleLlmError } from '@/utils/llmErrorLogger';
import { sanitizeToolCallId } from '@/utils/toolCallIdSanitization';
import { getUserAgent } from '@/utils/userAgent';

import type {
  SendMessageHostDeps,
  SendMessagePlatform,
} from '@factory/droid-core/llms/client/types';

function getFactoryApiBaseUrl(): string {
  return resolveCliApiBaseUrl(getRuntimeAuthConfig(), getCachedRegion());
}

function classifyLlmRetryReason(error: unknown): LlmRetryReason {
  if (isThrottlingError(error)) {
    return LlmRetryReason.RateLimited;
  }
  if (isProviderCapacityError(error)) {
    return LlmRetryReason.Overloaded;
  }
  if (isTimeoutError(error)) {
    return LlmRetryReason.Timeout;
  }
  if (error instanceof LLMError) {
    switch (error.getReason()) {
      case ChatFailureReason.Overloaded:
        return LlmRetryReason.Overloaded;
      case ChatFailureReason.Throttling:
        return LlmRetryReason.RateLimited;
      case ChatFailureReason.NetworkError:
        return LlmRetryReason.Network;
      case ChatFailureReason.EmptyResponse:
        return LlmRetryReason.EmptyResponse;
      default:
        return LlmRetryReason.Unknown;
    }
  }
  return LlmRetryReason.Unknown;
}

function createCliHandleLlmError(
  emitRetryStatus: boolean
): SendMessagePlatform['handleLlmError'] {
  return (params) => {
    handleLlmError(params);
    if (
      emitRetryStatus &&
      params.isRetrying !== false &&
      !isAbortError(params.error)
    ) {
      agentEventBus.emit(AgentEvent.LlmRetryScheduled, {
        sessionId: params.sessionId,
        attempt: params.attempt,
        reason: classifyLlmRetryReason(params.error),
      });
    }
  };
}

const cliPlatform: Omit<SendMessagePlatform, 'llmProxyUrls'> = {
  apiBaseUrl: getFactoryApiBaseUrl,
  region: () => getCachedRegion(),
  userAgent: getUserAgent,
  getProcessEnvironment: () => getAgentProcessHost().env(),
  getWorkingDirectory: getAgentWorkingDirectory,
  allowAmbientAwsCredentialProviders: () =>
    getAgentRuntimeScope() === undefined,
  resolveScopedAwsCredentials,
  customFetch: factoryFetch,
  createProxyHeaders,
  canRotateProvider,
  usesFailoverRetryPolicy,
  getNextProvider,
  getTuiModelConfig: (id) => ({
    modelProvider: getTuiModelConfig(id).modelProvider,
  }),
  buildSystemMessageBlocks,
  convertDroidMessagesToAnthropic,
  handleLlmError: createCliHandleLlmError(true),
  getRetryConfig: getRouteAwareRetryConfig,
  sanitizeDeepToWellFormed,
  sanitizeToolCallId,
  translate: (key, options) => getI18n().t(key, options),
  getAvailableModelIds: () => Array.from(getAllowedModelIds()),
  // One-shot callers always provide getTools and short-circuit this hook.
  // Interactive callers replace it through platformOverrides.
  generateToolsFromRegistry: async () => [],
  isE2EMockEnabled: () => false,
  recordCustomModelUsage,
  assertCustomModelUsageAllowed,
  leasedCredentials: getLeasedCredentials(),
};

export function createCliSendMessageClient(
  deps: SendMessageHostDeps,
  options?: CreateCliSendMessageClientOptions
) {
  const emitLlmRetryStatus = options?.emitLlmRetryStatus ?? true;
  const config = getRuntimeAuthConfig();
  const backendClient = new BackendClient();
  const base = {
    ...cliPlatform,
    ...options?.platformOverrides,
  };
  const apiBaseUrl = base.apiBaseUrl();
  const platform: SendMessagePlatform = {
    llmProxyUrls: resolveManagedLlmProxyUrls(apiBaseUrl, backendClient),
    ...base,
    ...(getCustomerPremOrigin(config)
      ? {
          managedFetch: createManagedLlmFetch(backendClient),
          authorizeManagedWebSocket:
            createManagedWebSocketAuthorizer(backendClient),
          // BYOK uses its own explicitly configured credentials and destination.
          customFetch: (input, init) =>
            factoryFetch(input, { ...init, requestType: 'external' }),
        }
      : {}),
    handleLlmError: createCliHandleLlmError(emitLlmRetryStatus),
  };
  return createSendMessageClient({ ...deps, platform });
}
