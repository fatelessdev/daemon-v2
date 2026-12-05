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
import {
  FACTORY_CLIENT_VERSION,
  LlmRetryReason,
} from '@factory/droid-sdk-core/protocol/droid';
import { logWarnOnce } from '@factory/logging';
import {
  getCachedRegion,
  resolveCliApiBaseUrl,
  getCustomerPremOrigin,
} from '@factory/runtime/auth';
import { createProviderRoutingCacheActivityRecorder } from '@factory/runtime/feature-flags/provider-routing';
import { getUsageClientAttributionFromHeaders } from '@factory/utils/llm';
import { sanitizeDeepToWellFormed } from '@factory/utils/text';

import packageJson from '../../package.json';
import { getUsageTurnAttributionHeaders } from '@/agent/turnContext';
import { BackendClient } from '@/api/BackendClient';
import { getClientAttributionHeaders } from '@/api/config';
import { getRuntimeAuthConfig } from '@/environment';
import { agentEventBus, AgentEvent } from '@/events/AgentEventBus';
import { buildSystemMessageBlocks } from '@/hooks/buildSystemMessageBlocks';
import { getI18n } from '@/i18n';
import { trackCustomModelUsage } from '@/llm-proxy/customModelUsage';
import {
  canRotateProvider,
  getNextProvider,
  usesFailoverRetryPolicy,
} from '@/llm-proxy/providerFamilyRouting';
import {
  assertCustomModelUsageAllowed,
  createProxyHeaders,
  createManagedWebSocketAuthorizer,
  getLeasedCredentials,
  getManagedLlmTransport,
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
import { getSettingsService } from '@/services/SettingsService';
import { getTaskInvocationRootSessionId } from '@/services/task-invocations/taskInvocationStore';
import type { CreateCliSendMessageClientOptions } from '@/services/types';
import { handleLlmError, logLlmRetryWait } from '@/utils/llmErrorLogger';
import { getLoadedTrustedCertificates } from '@/utils/systemCertificates';
import { isPersonalInstructionsBlock } from '@/utils/systemInfo';
import { getUserAgent } from '@/utils/userAgent';

import type { UsageClientAttribution } from '@factory/common/api/llm-proxy';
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

/**
 * The current caller's usage attribution exactly as LLM HTTP sends it: the
 * usage header projection plus the installed version and the open turn's
 * origin `createProxyHeaders` stamps, decoded by the receivers' own header
 * decoder.
 */
export function getCliUsageAttribution(): UsageClientAttribution {
  return getUsageClientAttributionFromHeaders(
    new Headers({
      ...getClientAttributionHeaders(),
      ...getUsageTurnAttributionHeaders(),
      [FACTORY_CLIENT_VERSION]: packageJson.version,
    })
  );
}

const cliPlatform: Omit<SendMessagePlatform, 'llmProxyUrls'> = {
  apiBaseUrl: getFactoryApiBaseUrl,
  region: () => getCachedRegion(),
  userAgent: getUserAgent,
  getProcessEnvironment: () => getAgentProcessHost().env(),
  getTrustedCertificates: getLoadedTrustedCertificates,
  getWorkingDirectory: getAgentWorkingDirectory,
  allowAmbientAwsCredentialProviders: () =>
    getAgentRuntimeScope() === undefined,
  resolveScopedAwsCredentials,
  customFetch: factoryFetch,
  createProxyHeaders,
  getSessionAffinityId: (sessionId) => {
    try {
      return getTaskInvocationRootSessionId(sessionId);
    } catch {
      // Ledger errors can contain user content; only the fallback is logged.
      logWarnOnce(
        'byok-session-affinity-lineage-unavailable',
        '[LLM] Falling back to own session for BYOK session affinity',
        { reason: 'lineage_unavailable' }
      );
      return undefined;
    }
  },
  getUsageAttribution: getCliUsageAttribution,
  canRotateProvider,
  usesFailoverRetryPolicy,
  getNextProvider,
  getTuiModelConfig: (id) => ({
    modelProvider: getTuiModelConfig(id).modelProvider,
  }),
  buildSystemMessageBlocks,
  isPersonalInstructionsBlock,
  convertDroidMessagesToAnthropic,
  handleLlmError,
  onLlmRetryScheduled: ({ sessionId, attempt, error }) => {
    agentEventBus.emit(AgentEvent.LlmRetryScheduled, {
      sessionId,
      attempt,
      reason: classifyLlmRetryReason(error),
    });
  },
  getRetryConfig: getRouteAwareRetryConfig,
  sanitizeDeepToWellFormed,
  translate: (key, options) => getI18n().t(key, options),
  getAvailableModelIds: () => Array.from(getAllowedModelIds()),
  // One-shot callers always provide getTools and short-circuit this hook.
  // Interactive callers replace it through platformOverrides.
  generateToolsFromRegistry: async () => [],
  isE2EMockEnabled: () => false,
  createProviderRoutingCacheActivityRecorder,
  recordCustomModelUsage,
  trackCustomModelUsage,
  assertCustomModelUsageAllowed,
  // Each host's pre-turn join waits, within the cap, for this re-pull so the
  // next turn reads the policy it brings; the server judges that send.
  onReasoningEffortPolicyRejection: () => {
    void getSettingsService().refreshOrgSettingsAfterPolicyRejection();
  },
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
          managedFetch: getManagedLlmTransport(backendClient),
          authorizeManagedWebSocket:
            createManagedWebSocketAuthorizer(backendClient),
          // BYOK uses its own explicitly configured credentials and destination.
          customFetch: (input, init) =>
            factoryFetch(input, { ...init, requestType: 'external' }),
        }
      : {}),
    // The record is telemetry for every request; the option and an override
    // decide only what is shown.
    onLlmRetryScheduled: (retry) => {
      logLlmRetryWait(retry);
      if (emitLlmRetryStatus) base.onLlmRetryScheduled?.(retry);
    },
  };
  return createSendMessageClient({ ...deps, platform });
}
