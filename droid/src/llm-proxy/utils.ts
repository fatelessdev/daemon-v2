import { createHash } from 'node:crypto';

import {
  BackendRoute,
  ConnectedModelProvidersResponseSchema,
} from '@factory/common/api/backend';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import {
  IntegrationTitles,
  MODEL_PROVIDER_CONNECTIONS,
} from '@factory/common/integrations';
import {
  FACTORY_OPENAI_ORG_ID,
  LLMMessageCallType,
  OPENAI_PLATFORM_HEADER,
  PROVIDER_ROUTING_SOURCE_HEADER,
  ProviderRoutingSource,
  ROUTER_ID_HEADER,
  SOURCE_TOOL_CALL_ID_HEADER,
  WORKSTREAM_ID_HEADER,
} from '@factory/common/llm';
import { PROXY_API_KEY_PLACEHOLDER } from '@factory/droid-core/llms/client/constants';
import { withManagedRequestGzip } from '@factory/droid-core/llms/client/redirectGuard';
import {
  FACTORY_402_REASON_USER_OVER_QUOTA,
  getFactoryDisplayable402Body,
  LLMNetworkError,
} from '@factory/droid-core/llms/errors';
import {
  LEASED_CREDENTIAL_LEASE_TIMEOUT_MS,
  LeasedCredentialCache,
  LeasedCredentialError,
  LeasedCredentialFailureReason,
} from '@factory/droid-core/llms/provider/connected-accounts';
import {
  ACTIVE_ORGANIZATION_HEADER,
  FACTORY_CLIENT_VERSION,
} from '@factory/droid-sdk-core/protocol/droid';
import { ApiProvider } from '@factory/droid-sdk-core/protocol/llm';
import { logWarn } from '@factory/logging';
import { FetchError, MetaError } from '@factory/logging/errors';
import {
  getCachedRegion,
  resolveCliApiBaseUrl,
  getCustomerPremOrigin,
  getTokenWithSource,
  hasConfiguredTokenSourceSync,
  TokenRefreshError,
} from '@factory/runtime/auth';
import { fetchFeatureFlags, getFlag } from '@factory/runtime/feature-flags';
import { CredentialAvailability } from '@factory/utils/api';
import {
  fetch as factoryFetch,
  prepareApiRequest,
} from '@factory/utils/api/fetch';
import { isOpenAIPlatformApiProvider } from '@factory/utils/llm/providers/openai';
import { getSessionWorkstreamId } from '@factory/utils/session';

import packageJson from '../../package.json';
import { getUsageTurnAttributionHeaders } from '@/agent/turnContext';
import { BackendClient } from '@/api/BackendClient';
import {
  getAuthHeadersOrThrow,
  getFactoryApiConfig,
  omitClientAttributionHeaders,
} from '@/api/config';
import { LLM_PROXY_SESSION_ID_HEADER } from '@/constants/constants';
import { getRuntimeAuthConfig, isAirgapEnabled } from '@/environment';
import { trackCustomModelUsage } from '@/llm-proxy/customModelUsage';
import {
  getProviderRoutingAttributionForModel,
  isRoutingSessionActive,
} from '@/llm-proxy/providerFamilyRouting';
import type { ProviderRoutingSession } from '@/llm-proxy/types';
import { isSideChatSession } from '@/services/delegatedSession/detection';
import { getSessionService } from '@/services/SessionService';
import { getUserAgent } from '@/utils/userAgent';

import type { ConnectedModelProviderConnection } from '@factory/common/api/backend';
import type { ModelProviderIntegrationType } from '@factory/common/integrations';
import type { RecordCustomModelUsageParams } from '@factory/common/usage';
import type {
  LeasedCredentialSources,
  ManagedLlmProxyUrls,
  ProxyHeaderRequest,
  RecordCustomModelUsageRequest,
} from '@factory/droid-core/llms/client/types';
import type { RouterID } from '@factory/droid-sdk-core/protocol/llm';
import type { FetchLike } from '@factory/utils/api/types';

const backendClient = new BackendClient();

/**
 * Builds lazy managed-LLM URLs so a whoami routing populate or org switch can
 * update the destination without rebuilding the send client.
 */
export function resolveManagedLlmProxyUrls(
  apiBaseUrl: string,
  client: BackendClient = backendClient
): ManagedLlmProxyUrls {
  return {
    get anthropicMessagesBaseUrl() {
      return client.resolveSdkBaseUrl({
        route: BackendRoute.AnthropicMessages,
        hostedBaseUrl: apiBaseUrl,
      });
    },
    get openAIResponsesBaseUrl() {
      return client.resolveSdkBaseUrl({
        route: BackendRoute.OpenAIResponses,
        hostedBaseUrl: apiBaseUrl,
      });
    },
    get openAIChatCompletionsBaseUrl() {
      return client.resolveSdkBaseUrl({
        route: BackendRoute.OpenAIChatCompletions,
        hostedBaseUrl: apiBaseUrl,
      });
    },
    get geminiGenerateUrl() {
      return client.resolveUrl({
        route: BackendRoute.GeminiGenerate,
        hostedBaseUrl: apiBaseUrl,
      });
    },
  };
}

/** Final SDK transport. Resolve permitted paths through the existing route owner. */
export function createManagedLlmFetch(client: BackendClient): FetchLike {
  return async (input, init) => {
    const request = input instanceof Request ? input : undefined;
    const url = new URL(request ? request.url : input.toString());
    const apiConfig = client.getManagedRequestConfig(url, 'http');
    const headers = new Headers(request?.headers);
    new Headers(init?.headers).forEach((value, name) =>
      headers.set(name, value)
    );
    // SDK constructor placeholders are not credentials. All other caller
    // credentials still go through the final context check.
    if (headers.get('x-api-key') === PROXY_API_KEY_PLACEHOLDER)
      headers.delete('x-api-key');
    if (headers.get('authorization') === `Bearer ${PROXY_API_KEY_PLACEHOLDER}`)
      headers.delete('authorization');
    // One Request from the caller's input and full init, so a consumed
    // Request with a replacement body stays a valid call, and the destination
    // checked above is pinned before credential resolution yields.
    const target = new Request(input, {
      ...init,
      headers: omitClientAttributionHeaders(headers),
    });
    return await factoryFetch(
      target,
      { requestType: 'application', throwOnHttpError: false },
      apiConfig
    );
  };
}

/**
 * Whether managed LLM request bodies may go out gzipped. Factory-hosted
 * Backend and Prem decode gzip; a customer Prem upgrades on its own schedule,
 * so it may not.
 */
export function canGzipManagedLlmRequests(): boolean {
  return !getCustomerPremOrigin(getRuntimeAuthConfig());
}

/**
 * The SDK transport for managed LLM traffic: a customer deployment's managed
 * fetch, uncompressed, or the Factory-hosted transport, which gzips request
 * bodies while the gate is on.
 */
export function getManagedLlmTransport(
  client: BackendClient = backendClient
): FetchLike {
  return canGzipManagedLlmRequests()
    ? withManagedRequestGzip()
    : createManagedLlmFetch(client);
}

/**
 * Authorize each managed handshake against its captured deployment, mapping
 * WS(S) to HTTP(S) for the final request-policy check and rejecting other protocols.
 */
export function createManagedWebSocketAuthorizer(client: BackendClient) {
  return async (
    url: URL,
    headers: Record<string, string>
  ): Promise<Record<string, string>> => {
    const httpUrl = new URL(url);
    if (httpUrl.protocol === 'wss:') httpUrl.protocol = 'https:';
    else if (httpUrl.protocol === 'ws:') httpUrl.protocol = 'http:';
    else throw new MetaError('Unsupported WebSocket protocol.');
    const apiConfig = client.getManagedRequestConfig(httpUrl, 'websocket');
    const prepared = await prepareApiRequest(apiConfig, httpUrl, {
      headers: omitClientAttributionHeaders(headers),
    });
    return Object.fromEntries(new Headers(prepared.headers));
  };
}

export function getManagedLlmProxyUrls(
  client: BackendClient = backendClient
): ManagedLlmProxyUrls {
  return resolveManagedLlmProxyUrls(
    resolveCliApiBaseUrl(getRuntimeAuthConfig(), getCachedRegion()),
    client
  );
}

interface LLMProxyHeaders {
  [LLM_PROXY_SESSION_ID_HEADER]: string;
  'x-assistant-message-id'?: string;
  'x-api-provider'?: string;
  'x-message-call-type'?: LLMMessageCallType;
  [SOURCE_TOOL_CALL_ID_HEADER]?: string;
  [PROVIDER_ROUTING_SOURCE_HEADER]: ProviderRoutingSource;
  [WORKSTREAM_ID_HEADER]?: string;
  [ROUTER_ID_HEADER]?: RouterID;
}

interface CreateProxyHeadersParams extends ProxyHeaderRequest {
  routingSession?: ProviderRoutingSession;
  /**
   * Billing call type forwarded via `x-message-call-type` so background callers
   * (e.g. the localSignals classifier) isolate their spend. Omit for standard
   * turns: side chats send `side-chat`, everything else gets the proxy's
   * `user-created` default.
   */
  messageCallType?: LLMMessageCallType;
  /** Tool call whose preflight operation caused this background LLM request. */
  sourceToolCallId?: string;
  /**
   * Set by callers that pin `proxyApiProvider` themselves instead of taking it
   * from provider routing. Also keeps those callers, which run outside an
   * active session, from reaching into the session service.
   */
  providerRoutingSource?: ProviderRoutingSource;
  /**
   * Workstream to bill when the caller sets `providerRoutingSource` from
   * inside a session; session-routed requests derive it from the session.
   */
  workstreamId?: string;
}

function resolveSessionProviderRouting(
  {
    sessionId,
    modelId,
    apiProvider,
  }: {
    sessionId: string;
    modelId: string | undefined;
    apiProvider: ApiProvider | undefined;
  },
  sessionService: ProviderRoutingSession = getSessionService()
): { source: ProviderRoutingSource } {
  if (!isRoutingSessionActive(sessionId, sessionService))
    throw new DOMException(
      'Originating session is no longer active',
      'AbortError'
    );
  return getProviderRoutingAttributionForModel({
    lockedApiProvider: sessionService.getLockedApiProvider(),
    modelId,
    apiProvider,
  });
}

/**
 * The workstream a session-routed request bills, read from the session's own
 * tags so a daemon serving several sessions attributes each one correctly.
 */
export function resolveSessionWorkstreamId(
  sessionId: string
): string | undefined {
  return getSessionWorkstreamId(
    getSessionService().getSessionTags(sessionId),
    sessionId
  );
}

export async function createProxyHeaders({
  sessionId,
  assistantMessageId,
  proxyApiProvider,
  modelId,
  messageCallType,
  sourceToolCallId,
  providerRoutingSource,
  routingSession,
  workstreamId: explicitWorkstreamId,
  routerId,
}: CreateProxyHeadersParams): Promise<Record<string, string>> {
  const routing = providerRoutingSource
    ? { source: providerRoutingSource }
    : resolveSessionProviderRouting(
        {
          sessionId,
          modelId,
          apiProvider: proxyApiProvider,
        },
        routingSession
      );
  const callType =
    messageCallType ??
    (!providerRoutingSource && isSideChatSession()
      ? LLMMessageCallType.SideChat
      : undefined);

  const authHeaders = await getAuthHeadersOrThrow({
    headerPurpose: 'usage',
  }).catch((error: unknown) => {
    // A session that could not be refreshed because WorkOS was unreachable is
    // a connectivity failure, so it gets network retry and copy, not /login.
    throw error instanceof TokenRefreshError
      ? new LLMNetworkError({ cause: error })
      : error;
  });
  if (
    !providerRoutingSource &&
    !isRoutingSessionActive(sessionId, routingSession ?? getSessionService())
  )
    throw new DOMException(
      'Originating session is no longer active',
      'AbortError'
    );
  const workstreamId = providerRoutingSource
    ? explicitWorkstreamId
    : resolveSessionWorkstreamId(sessionId);
  const proxyHeaders: LLMProxyHeaders = {
    [LLM_PROXY_SESSION_ID_HEADER]: sessionId,
    'x-assistant-message-id': assistantMessageId,
    'x-api-provider': proxyApiProvider,
    ...(callType ? { 'x-message-call-type': callType } : {}),
    ...(sourceToolCallId
      ? { [SOURCE_TOOL_CALL_ID_HEADER]: sourceToolCallId }
      : {}),
    [PROVIDER_ROUTING_SOURCE_HEADER]: routing.source,
    ...(workstreamId ? { [WORKSTREAM_ID_HEADER]: workstreamId } : {}),
    ...(routerId ? { [ROUTER_ID_HEADER]: routerId } : {}),
  };
  return {
    ...authHeaders,
    ...proxyHeaders,
    // Whatever makes the request, it reports the turn open when it is made.
    ...getUsageTurnAttributionHeaders(),
    'User-Agent': getUserAgent(),
    [FACTORY_CLIENT_VERSION]: packageJson.version,
    ...(isOpenAIPlatformApiProvider(proxyApiProvider)
      ? { [OPENAI_PLATFORM_HEADER]: FACTORY_OPENAI_ORG_ID }
      : {}),
  };
}

async function sendCustomModelUsage({
  routerId,
  ...params
}: RecordCustomModelUsageRequest): Promise<void> {
  // Callers do not wait for this report, so the turn that made the request
  // can end, and another open, while the credential check below is pending.
  const usageTurnAttributionHeaders = getUsageTurnAttributionHeaders();
  // Airgap Mode: usage reporting targets the Factory backend, which is
  // unreachable by policy. Skip deliberately instead of letting the airgap
  // fetch gate reject the POST and warn on every BYOK turn.
  if (isAirgapEnabled()) return;
  // A BYOK session with no Factory login has no account to attribute usage
  // to, so the POST could only be refused.
  if (
    (await getFactoryApiConfig().getCredentialAvailability?.()) ===
    CredentialAvailability.Absent
  ) {
    return;
  }
  try {
    await backendClient.request({
      route: BackendRoute.CustomModelUsage,
      init: {
        headers: {
          'Content-Type': 'application/json',
          ...usageTurnAttributionHeaders,
          ...(routerId ? { [ROUTER_ID_HEADER]: routerId } : {}),
        },
        body: JSON.stringify(params satisfies RecordCustomModelUsageParams),
      },
    });
  } catch (error) {
    logWarn('[LLM] Failed to record custom model usage', { error });
  }
}

/**
 * Records custom-model token usage with the active backend so that
 * BYOK consumption shows up in the usage dashboards. Callers do not wait for
 * the report; a process's exit and a session's close do, through
 * {@link flushCustomModelUsage}.
 */
export function recordCustomModelUsage(
  params: RecordCustomModelUsageRequest
): Promise<void> {
  return trackCustomModelUsage(sendCustomModelUsage(params), params.sessionId);
}

function modelProviderUnavailable(
  integration: ModelProviderIntegrationType
): LeasedCredentialError {
  const { credentialSource } = MODEL_PROVIDER_CONNECTIONS[integration];
  return new LeasedCredentialError(
    credentialSource,
    LeasedCredentialFailureReason.Unavailable,
    `${IntegrationTitles[integration]} is not available for your organization.`
  );
}

/**
 * Leases the signed-in user's access token for a connected model provider
 * account from the hosted backend. The rollout flag is checked here too so a
 * disabled rollout fails before any request; the backend enforces it
 * independently.
 */
export async function requestModelProviderCredentialLease(
  integration: ModelProviderIntegrationType,
  signal: AbortSignal,
  authHeaders: Record<string, string>,
  rejectedAccessToken?: string
): Promise<unknown> {
  if (isAirgapEnabled() || getCustomerPremOrigin(getRuntimeAuthConfig())) {
    throw modelProviderUnavailable(integration);
  }
  // The startup feature-flag warm-up is fire-and-forget; prime it so a cold
  // start does not read the compiled default.
  await fetchFeatureFlags();
  const { credentialSource, featureFlag } =
    MODEL_PROVIDER_CONNECTIONS[integration];
  if (!getFlag(featureFlag)) {
    throw modelProviderUnavailable(integration);
  }
  const timeout = AbortSignal.timeout(LEASED_CREDENTIAL_LEASE_TIMEOUT_MS);
  try {
    const response = await backendClient.request({
      route: BackendRoute.ModelProviderCredential,
      params: { modelProvider: integration },
      // Only a hash: the backend matches it against its stored token.
      ...(rejectedAccessToken === undefined
        ? {}
        : {
            query: new URLSearchParams({
              rejectedTokenSha256: createHash('sha256')
                .update(rejectedAccessToken)
                .digest('hex'),
            }),
          }),
      init: {
        headers: authHeaders,
        signal: AbortSignal.any([signal, timeout]),
      },
    });
    return await response.json();
  } catch (error) {
    if (timeout.aborted && !signal.aborted) {
      throw new LeasedCredentialError(
        credentialSource,
        LeasedCredentialFailureReason.LeaseFailed,
        `Factory took too long to provide a credential for ${IntegrationTitles[integration]}. Try again in a moment.`,
        { cause: error }
      );
    }
    throw error;
  }
}

/**
 * The model providers whose connected account the signed-in user can use
 * from this client, or `undefined` when this client cannot tell: signed out
 * (including a stored login that can no longer be refreshed), or wherever a
 * lease is refused before any request. An API key is asked too:
 * the backend answers for the keys that may lease (the user's own, or their
 * Droid Computer's) and reports `canLease: false` for the rest, whose empty
 * list says nothing about the user's connections. `includeAvailableModels`
 * also asks for the models each account can use, which costs the backend a
 * request to each provider.
 */
/**
 * Default timeout for listing connected model providers (independent from the
 * longer lease refresh budget so startup/bootstrap listings stay bounded).
 */
const CONNECTED_MODEL_PROVIDERS_LIST_TIMEOUT_MS = 5_000;

export async function requestConnectedModelProviders(options?: {
  signal?: AbortSignal;
  useCachedFlags?: boolean;
  includeAvailableModels?: boolean;
}): Promise<readonly ConnectedModelProviderConnection[] | undefined> {
  const config = getRuntimeAuthConfig();
  if (isAirgapEnabled() || getCustomerPremOrigin(config)) return undefined;
  const token = await getTokenWithSource(config);
  if (!token) return undefined;
  // The unrefreshed token above can be an expired login whose refresh is
  // refused, which leaves the request with no credential to send.
  if (
    (await getFactoryApiConfig().getCredentialAvailability?.()) ===
    CredentialAvailability.Absent
  ) {
    return undefined;
  }
  if (!options?.useCachedFlags) await fetchFeatureFlags();
  if (!getFlag(FactoryFeatureFlags.ByokProviders)) return undefined;
  const response = await backendClient.request({
    route: BackendRoute.ConnectedModelProviders,
    ...(options?.includeAvailableModels
      ? { query: new URLSearchParams({ includeAvailableModels: 'true' }) }
      : {}),
    init: {
      signal:
        options?.signal ??
        AbortSignal.timeout(CONNECTED_MODEL_PROVIDERS_LIST_TIMEOUT_MS),
    },
  });
  const { connections, canLease } = ConnectedModelProvidersResponseSchema.parse(
    await response.json()
  );
  if (canLease === false) return undefined;
  return connections;
}

/**
 * Binds a lease to one snapshot of the Factory credential and active
 * organization, so the token is cached under the identity the backend leased
 * it for. The scope is hashed so the Factory token is never retained
 * alongside the leased token.
 */
async function resolveModelProviderLease(
  integration: ModelProviderIntegrationType
) {
  const headers = await getAuthHeadersOrThrow();
  const scope = createHash('sha256')
    .update(
      JSON.stringify([
        headers.Authorization ?? null,
        headers[ACTIVE_ORGANIZATION_HEADER] ?? null,
      ])
    )
    .digest('hex');
  return {
    scope,
    request: (
      signal: AbortSignal,
      { rejectedAccessToken }: { rejectedAccessToken?: string }
    ) =>
      requestModelProviderCredentialLease(
        integration,
        signal,
        headers,
        rejectedAccessToken
      ),
  };
}

/**
 * Process-wide leased token caches shared by every session in this process,
 * one per connected model provider, keyed by the credential source each
 * serves.
 */
const leasedCredentials: LeasedCredentialSources = Object.fromEntries(
  Object.values(MODEL_PROVIDER_CONNECTIONS).map(
    ({ integration, credentialSource }) => [
      credentialSource,
      new LeasedCredentialCache({
        credentialSource,
        resolveLease: () => resolveModelProviderLease(integration),
      }),
    ]
  )
);

/** Process-wide leased credential sources, keyed by the credential source each serves. */
export function getLeasedCredentials(): LeasedCredentialSources {
  return leasedCredentials;
}

/**
 * Real-time BYOK admission check mirroring the managed service's usage
 * gating: customer deployments defer to Prem's policy; hosted organizations
 * that report BYOK usage get a live check before each custom-model turn, and
 * the backend decides whether their caps count it.
 * Only a confirmed displayable Factory 402 blocks the turn; every other
 * failure fails open so BYOK never depends on Factory availability.
 */
export async function assertCustomModelUsageAllowed(): Promise<void> {
  // Airgap Mode: enforcement lives in the Factory backend and this check
  // fails open by design, so skip the doomed prem-host, flag, and usage
  // lookups before they reach the airgap fetch gate and warn per turn.
  if (isAirgapEnabled()) return;
  const authConfig = getRuntimeAuthConfig();
  // A BYOK session with no configured Factory credential has no account to
  // check usage against; check synchronously before prem/flag lookups or
  // WorkOS token refresh so logged-out BYOK turns never touch Factory auth.
  if (!hasConfiguredTokenSourceSync(authConfig)) return;
  try {
    // Resolve the target before the provider call. Usage settlement is
    // fire-and-forget after streaming, so it must not defer target discovery
    // and allow the next provider request to overtake the usage POST.
    await backendClient.resolvePremBaseHost();
    // Customer deployments cannot fetch hosted flags. Prem owns their policy.
    if (!getCustomerPremOrigin(authConfig)) {
      // The startup feature-flag warm-up is fire-and-forget, so on a cold start
      // getFlag() can still read the compiled default. Prime the cache (cheap:
      // returns the cached/in-flight result) before gating the turn.
      await fetchFeatureFlags();
      if (!getFlag(FactoryFeatureFlags.ReportBYOKUsageToOrb)) return;
    }
    // Verify credential availability only after enrollment is confirmed so an
    // expired stored login with BYOK reporting disabled never blocks a turn on
    // WorkOS refresh retries.
    if (
      (await getFactoryApiConfig().getCredentialAvailability?.()) ===
      CredentialAvailability.Absent
    ) {
      return;
    }
    await backendClient.request({
      route: BackendRoute.CheckCustomModelUsage,
    });
  } catch (error) {
    if (getFactoryDisplayable402Body(error) !== null) {
      throw error;
    }
    if (
      getCustomerPremOrigin(getRuntimeAuthConfig()) &&
      error instanceof FetchError &&
      error.response.status === 402
    ) {
      // Customer fetch errors redact their body. Read only admission 402s,
      // and keep raw bodies out of error messages and telemetry.
      const responseBody: unknown = await error.response
        .json()
        .catch((parseError: unknown) => {
          logWarn('[LLM] Failed to read BYOK admission response', {
            errorName:
              parseError instanceof Error ? parseError.name : 'UnknownError',
          });
          return undefined;
        });
      const denial = getFactoryDisplayable402Body({
        status: 402,
        error: responseBody,
      });
      if (denial) {
        // Preserve the SDK-shaped quota contract consumed by AgentLoop and
        // expose only approved fields, never the entire customer body.
        throw Object.assign(new MetaError(denial.detail, { cause: error }), {
          status: 402,
          error: {
            status: 402,
            detail: denial.detail,
            displayToUser: true,
            reason:
              typeof denial.reason === 'string' &&
              denial.reason.toLowerCase() ===
                FACTORY_402_REASON_USER_OVER_QUOTA.toLowerCase()
                ? FACTORY_402_REASON_USER_OVER_QUOTA
                : undefined,
            resetsAt:
              typeof denial.resetsAt === 'number' &&
              Number.isFinite(denial.resetsAt)
                ? denial.resetsAt
                : undefined,
          },
        });
      }
    }
    logWarn('[LLM] Failed to check BYOK usage limit', { error });
  }
}
