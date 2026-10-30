import { BackendRoute } from '@factory/common/api/backend';
import { LlmProxyPath } from '@factory/common/api/llm-proxy';
import { PR_AUTOFIX_SUBSCRIPTIONS_ENDPOINT } from '@factory/common/api/pr-autofix';
import { PREM_CLOUD_SYNC_SESSION_BATCH_PATH } from '@factory/common/api/prem/constants';
import { SESSION_BATCH_PATH } from '@factory/common/api/sessions';
import { fetch } from '@factory/droid-core/api/fetch';
import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getActiveOrganizationId,
  getAuthedUser,
  getTokenWithSource,
  isUserCacheReady,
  getCachedPremBaseHost,
  getPremBaseHost,
  getCustomerPremOrigin,
  TokenSourceType,
} from '@factory/runtime/auth';

import { getAuthHeadersOrThrow, getFactoryApiConfig } from '@/api/config';
import type {
  BackendRouteDefinition,
  BackendRouteRequest,
  RequestIdentity,
  ResolveBackendUrlParams,
} from '@/api/types';
import { getRuntimeAuthConfig } from '@/environment';
import { OrganizationSwitchedError } from '@/utils/errors';

import type {
  BackendOperationResolver,
  BackendOperationTarget,
  BackendRouteParams,
} from '@factory/common/api/backend';
import type { FactoryApiConfig } from '@factory/droid-core/api/types';
import type { AuthedUser, RuntimeAuthConfig } from '@factory/runtime/auth';

/**
 * The organization requests go out as now. An API key authorizes as the
 * organization it belongs to whatever organization is selected, or none is,
 * so its organization is the one its account reports; when that cannot be
 * read this throws rather than fall back to the selection, which may name
 * another organization. `readUser` reads the account, for callers that bound
 * the read.
 */
export async function readRequestOrganizationId(
  config: RuntimeAuthConfig,
  readUser: () => Promise<AuthedUser | null> = () => getAuthedUser(config)
): Promise<string | null> {
  const credential = await getTokenWithSource(config);
  if (credential?.type !== TokenSourceType.ApiKey) {
    return getActiveOrganizationId(config);
  }
  const keyOrganizationId = (await readUser())?.orgId?.trim();
  if (!keyOrganizationId) {
    throw new MetaError(
      'The organization the API key belongs to could not be read'
    );
  }
  return keyOrganizationId;
}

/** The organization and account requests go out as now. */
export async function readRequestIdentity(
  config: RuntimeAuthConfig
): Promise<RequestIdentity> {
  const reading = getAuthedUser(config);
  const [organizationId, user] = await Promise.all([
    readRequestOrganizationId(config, () => reading),
    reading,
  ]);
  return user ? { organizationId, userId: user.userId } : { organizationId };
}

/**
 * How `active` relates to the identity a write is `bound` to: switched when
 * the organization or a known account differs; unknown when the bound
 * account cannot be confirmed because the active one could not be read.
 * A write bound without an account goes by its organization alone.
 */
export function compareRequestIdentity(
  bound: RequestIdentity,
  active: RequestIdentity
): 'same' | 'switched' | 'unknown' {
  if (bound.organizationId !== active.organizationId) return 'switched';
  if (bound.userId === undefined || bound.userId === active.userId) {
    return 'same';
  }
  return active.userId === undefined ? 'unknown' : 'switched';
}

const HOSTED_SESSIONS = '/api/sessions';
const PREM_SESSIONS = '/api/apps/cloud-sync/sessions';
const AUTOMATIONS = '/api/v0/automations';
const COMPUTERS = '/api/v0/computers';

function requireComputerId(params: BackendRouteParams): string {
  if (params.computerId === undefined) {
    throw new MetaError('Backend route requires a computer ID');
  }
  return encodeURIComponent(params.computerId);
}

function requireComputerName(params: BackendRouteParams): string {
  if (params.computerName === undefined) {
    throw new MetaError('Backend route requires a computer name');
  }
  return encodeURIComponent(params.computerName);
}

function requireServiceAccountId(params: BackendRouteParams): string {
  if (params.serviceAccountId === undefined) {
    throw new MetaError('Backend route requires a service account ID');
  }
  return encodeURIComponent(params.serviceAccountId);
}

const SANDBOX_ENVIRONMENTS = '/api/v0/environments';

function requireSandboxEnvironmentId(params: BackendRouteParams): string {
  if (params.sandboxEnvironmentId === undefined) {
    throw new MetaError('Backend route requires a Factory Environment ID');
  }
  return encodeURIComponent(params.sandboxEnvironmentId);
}

function requireSessionId(params: BackendRouteParams): string {
  if (!params.sessionId) {
    throw new MetaError('Backend route requires a session ID');
  }
  return encodeURIComponent(params.sessionId);
}

function requireModelProvider(params: BackendRouteParams): string {
  if (!params.modelProvider) {
    throw new MetaError('Backend route requires a model provider');
  }
  return encodeURIComponent(params.modelProvider);
}

function requireAutomationId(params: BackendRouteParams): string {
  if (!params.automationId) {
    throw new MetaError('Backend route requires an automation ID');
  }
  return encodeURIComponent(params.automationId);
}

/**
 * The automation definition routes a customer deployment serves itself, on
 * the same paths as the hosted backend. A Factory-hosted Prem keeps them
 * hosted (`customerPremOnly`): there the hosted backend owns the records.
 */
function automationRoute(
  method: BackendRouteDefinition['method'],
  path: (params: BackendRouteParams) => string
): BackendRouteDefinition {
  return { method, hosted: path, prem: path, customerPremOnly: true };
}

const BACKEND_ROUTES: Record<BackendRoute, BackendRouteDefinition> = {
  [BackendRoute.HostedEmbeddings]: {
    method: 'POST',
    hosted: () => LlmProxyPath.HostedEmbeddings,
    prem: null,
  },
  [BackendRoute.AnthropicMessages]: {
    method: 'POST',
    hosted: () => LlmProxyPath.AnthropicMessages,
    prem: () => LlmProxyPath.AnthropicMessages,
    sdkSuffix: '/v1/messages',
    managedTransport: 'http',
  },
  [BackendRoute.OpenAIResponses]: {
    method: 'POST',
    hosted: () => LlmProxyPath.OpenAIResponses,
    prem: () => LlmProxyPath.OpenAIResponses,
    sdkSuffix: '/responses',
    managedTransport: 'http',
  },
  [BackendRoute.OpenAIResponsesWebSocket]: {
    method: 'GET',
    hosted: () => LlmProxyPath.OpenAIResponsesWebSocket,
    prem: () => LlmProxyPath.OpenAIResponsesWebSocket,
    managedTransport: 'websocket',
  },
  [BackendRoute.OpenAIChatCompletions]: {
    method: 'POST',
    hosted: () => LlmProxyPath.OpenAIChatCompletions,
    prem: () => LlmProxyPath.OpenAIChatCompletions,
    sdkSuffix: '/chat/completions',
    managedTransport: 'http',
  },
  [BackendRoute.OpenAIImageGenerations]: {
    method: 'POST',
    hosted: () => LlmProxyPath.OpenAIImageGenerations,
    prem: () => LlmProxyPath.OpenAIImageGenerations,
    managedTransport: 'http',
  },
  [BackendRoute.OpenAIImageEdits]: {
    method: 'POST',
    hosted: () => LlmProxyPath.OpenAIImageEdits,
    prem: () => LlmProxyPath.OpenAIImageEdits,
    managedTransport: 'http',
  },
  [BackendRoute.GeminiGenerate]: {
    method: 'POST',
    hosted: () => LlmProxyPath.GeminiGenerate,
    prem: () => LlmProxyPath.GeminiGenerate,
    managedTransport: 'http',
  },
  [BackendRoute.CustomModelUsage]: {
    method: 'POST',
    hosted: () => LlmProxyPath.CustomModelUsage,
    prem: () => LlmProxyPath.CustomModelUsage,
  },
  [BackendRoute.CheckCustomModelUsage]: {
    method: 'GET',
    hosted: () => LlmProxyPath.CustomModelUsage,
    prem: () => LlmProxyPath.CustomModelUsage,
  },
  [BackendRoute.ModelProviderCredential]: {
    method: 'GET',
    // The hosted backend owns model provider connections.
    hosted: (params) =>
      `/api/integrations/${requireModelProvider(params)}/credential`,
    prem: null,
  },
  [BackendRoute.ConnectedModelProviders]: {
    method: 'GET',
    hosted: () => '/api/integrations/model-providers',
    prem: null,
  },
  [BackendRoute.CreateSession]: {
    method: 'POST',
    hosted: () => `${HOSTED_SESSIONS}/create`,
    prem: () => PREM_SESSIONS,
  },
  [BackendRoute.ListSessions]: {
    method: 'GET',
    hosted: () => `${HOSTED_SESSIONS}/v2`,
    prem: () => PREM_SESSIONS,
  },
  [BackendRoute.ListArchivedSessions]: {
    method: 'GET',
    hosted: () => `${HOSTED_SESSIONS}/archived`,
    prem: () => `${PREM_SESSIONS}/archived`,
  },
  [BackendRoute.GetSession]: {
    method: 'GET',
    hosted: (params) => `${HOSTED_SESSIONS}/${requireSessionId(params)}`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}`,
  },
  [BackendRoute.ArchiveSession]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/archive`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}/archive`,
  },
  [BackendRoute.UnarchiveSession]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/unarchive`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}/unarchive`,
  },
  [BackendRoute.ListSessionMessages]: {
    method: 'GET',
    hosted: (params) => `/api/v0/sessions/${requireSessionId(params)}/messages`,
    // Prem has no endpoint for synced messages.
    prem: null,
  },
  [BackendRoute.UpdateDroidStatus]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/droid-status`,
    prem: (params) =>
      `${PREM_SESSIONS}/${requireSessionId(params)}/droid-status`,
  },
  [BackendRoute.UpdateTitle]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/update-title`,
    prem: (params) =>
      `${PREM_SESSIONS}/${requireSessionId(params)}/update-title`,
  },
  [BackendRoute.UpdateSettings]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/update-settings`,
    prem: (params) =>
      `${PREM_SESSIONS}/${requireSessionId(params)}/update-settings`,
  },
  [BackendRoute.UpdateMissionMetadata]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/mission/metadata`,
    prem: (params) =>
      `${PREM_SESSIONS}/${requireSessionId(params)}/mission/metadata`,
  },
  [BackendRoute.UpdateArtifacts]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/artifacts`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}/artifacts`,
  },
  [BackendRoute.UpdatePrivacy]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/privacy`,
    // Use hosted until Prem supports session sharing.
    prem: null,
  },
  [BackendRoute.CreateMessage]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/message/create`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}/messages`,
  },
  [BackendRoute.SearchSessions]: {
    method: 'GET',
    premMethod: 'POST',
    hosted: () => `${HOSTED_SESSIONS}/search`,
    prem: () => `${PREM_SESSIONS}/search`,
  },
  [BackendRoute.CloudSyncBatch]: {
    method: 'POST',
    hosted: () => SESSION_BATCH_PATH,
    prem: () => PREM_CLOUD_SYNC_SESSION_BATCH_PATH,
  },
  [BackendRoute.GetPinnedSessions]: {
    method: 'GET',
    hosted: () => `${HOSTED_SESSIONS}/pinned`,
    prem: () => `${PREM_SESSIONS}/pinned`,
  },
  [BackendRoute.PinSession]: {
    method: 'POST',
    hosted: (params) => `${HOSTED_SESSIONS}/${requireSessionId(params)}/pin`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}/pin`,
  },
  [BackendRoute.UnpinSession]: {
    method: 'DELETE',
    hosted: (params) => `${HOSTED_SESSIONS}/${requireSessionId(params)}/pin`,
    prem: (params) => `${PREM_SESSIONS}/${requireSessionId(params)}/pin`,
  },
  // POST persists live results; GET reads the session's coverage.
  [BackendRoute.LocalSignals]: {
    method: 'POST',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/local-signals`,
    // Use hosted until Prem supports Local Signals.
    prem: null,
  },
  [BackendRoute.GetLocalSignals]: {
    method: 'GET',
    hosted: (params) =>
      `${HOSTED_SESSIONS}/${requireSessionId(params)}/local-signals`,
    // Use hosted until Prem supports Local Signals.
    prem: null,
  },
  [BackendRoute.RemoteDelegationEvent]: {
    method: 'POST',
    // The global integrations backend owns delegation lifecycle state.
    hosted: () => '/api/remote-delegations/events',
    prem: null,
  },
  [BackendRoute.RecordOnboardingEvent]: {
    method: 'POST',
    hosted: () => '/api/organization/onboarding/events',
    prem: null,
  },
  [BackendRoute.PrAutofixSubscriptions]: {
    method: 'POST',
    // GitHub webhooks land on the hosted backend, which owns subscriptions.
    hosted: () => PR_AUTOFIX_SUBSCRIPTIONS_ENDPOINT,
    prem: null,
  },
  // Keep Factory Environment reads on the hosted backend. Prem cutover is separate.
  [BackendRoute.ListSandboxEnvironments]: {
    method: 'GET',
    hosted: () => SANDBOX_ENVIRONMENTS,
    prem: null,
  },
  [BackendRoute.GetSandboxEnvironment]: {
    method: 'GET',
    hosted: (params) =>
      `${SANDBOX_ENVIRONMENTS}/${requireSandboxEnvironmentId(params)}`,
    prem: null,
  },
  [BackendRoute.ListAutomations]: automationRoute('GET', () => AUTOMATIONS),
  [BackendRoute.CreateAutomation]: automationRoute('POST', () => AUTOMATIONS),
  [BackendRoute.GetAutomation]: automationRoute(
    'GET',
    (params) => `${AUTOMATIONS}/${requireAutomationId(params)}`
  ),
  [BackendRoute.UpdateAutomation]: automationRoute(
    'PATCH',
    (params) => `${AUTOMATIONS}/${requireAutomationId(params)}`
  ),
  [BackendRoute.DeleteAutomation]: automationRoute(
    'DELETE',
    (params) => `${AUTOMATIONS}/${requireAutomationId(params)}`
  ),
  // Run-now is dispatched by the hosted backend, and webhook receivers are
  // minted and delivered there; a customer deployment serves neither.
  [BackendRoute.RunAutomation]: {
    method: 'POST',
    hosted: (params) => `${AUTOMATIONS}/${requireAutomationId(params)}/run`,
    prem: null,
  },
  [BackendRoute.RotateAutomationWebhook]: {
    method: 'POST',
    hosted: (params) =>
      `${AUTOMATIONS}/${requireAutomationId(params)}/webhook/rotate`,
    prem: null,
  },
  [BackendRoute.ListAutomationWebhookDeliveries]: {
    method: 'GET',
    hosted: (params) =>
      `${AUTOMATIONS}/${requireAutomationId(params)}/webhook/deliveries`,
    prem: null,
  },
  // Keep computer operations on their existing backend. Prem cutover is separate.
  [BackendRoute.ListComputers]: {
    method: 'GET',
    hosted: () => COMPUTERS,
    prem: null,
  },
  [BackendRoute.CreateComputer]: {
    method: 'POST',
    hosted: () => COMPUTERS,
    prem: null,
  },
  [BackendRoute.GetComputer]: {
    method: 'GET',
    hosted: (params) => `${COMPUTERS}/${requireComputerId(params)}`,
    prem: null,
  },
  [BackendRoute.GetComputerByName]: {
    method: 'GET',
    hosted: (params) => `${COMPUTERS}/name/${requireComputerName(params)}`,
    prem: null,
  },
  [BackendRoute.UpdateComputer]: {
    method: 'PATCH',
    hosted: (params) => `${COMPUTERS}/${requireComputerId(params)}`,
    prem: null,
  },
  [BackendRoute.DeleteComputer]: {
    method: 'DELETE',
    hosted: (params) => `${COMPUTERS}/${requireComputerId(params)}`,
    prem: null,
  },
  [BackendRoute.ListComputerProviders]: {
    method: 'GET',
    hosted: () => `${COMPUTERS}/providers`,
    prem: null,
  },
  [BackendRoute.RestartComputer]: {
    method: 'POST',
    hosted: (params) => `${COMPUTERS}/${requireComputerId(params)}/restart`,
    prem: null,
  },
  [BackendRoute.ListServiceAccountComputers]: {
    method: 'GET',
    hosted: (params) =>
      `/api/service-accounts/${requireServiceAccountId(params)}/computers`,
    prem: null,
  },
  [BackendRoute.RefreshComputer]: {
    method: 'POST',
    hosted: (params) => `${COMPUTERS}/${requireComputerId(params)}/refresh`,
    prem: null,
  },
  [BackendRoute.DaemonHeartbeat]: {
    method: 'POST',
    hosted: () => '/api/daemon/heartbeat',
    prem: null,
  },
};

function withQuery(path: string, query?: URLSearchParams): string {
  const serialized = query?.toString();
  return serialized ? `${path}?${serialized}` : path;
}

function resolveRouteTarget({
  route,
  params,
  premBaseHost,
  customerPrem,
}: {
  route: BackendRoute;
  params: BackendRouteParams;
  premBaseHost: string | undefined;
  /** Whether `premBaseHost` is a customer deployment rather than Factory-managed placement. */
  customerPrem: boolean;
}): {
  path: string;
  premBaseHost: string | undefined;
  method: BackendOperationTarget['method'];
} {
  const definition = BACKEND_ROUTES[route];
  if (
    premBaseHost &&
    definition.prem &&
    (customerPrem || !definition.customerPremOnly)
  ) {
    return {
      path: definition.prem(params),
      method: definition.premMethod ?? definition.method,
      premBaseHost,
    };
  }
  return {
    path: definition.hosted(params),
    method: definition.method,
    premBaseHost: undefined,
  };
}

export class BackendClient {
  private readonly runtimeAuthConfig = getRuntimeAuthConfig();

  /** Resolves an explicit operation without replacing the caller's HTTP transport. */
  public resolveOperation(
    request: Parameters<BackendOperationResolver>[0]
  ): BackendOperationTarget {
    const target = this.resolveTarget(request);
    return { ...target, url: withQuery(target.url, request.query) };
  }

  /** Only this operation owner can authorize a customer application path. */
  public getRequestConfig(
    route: BackendRoute,
    params: BackendRouteParams = {}
  ): FactoryApiConfig {
    const origin = getCustomerPremOrigin(this.runtimeAuthConfig);
    const definition = BACKEND_ROUTES[route];
    if (origin && !definition.prem) {
      throw new MetaError(
        'This operation is unavailable on customer deployments.'
      );
    }
    return getFactoryApiConfig({
      customerRequestPath: origin ? definition.prem?.(params) : undefined,
    });
  }

  private premApiConfig:
    | { premBaseHost: string; config: FactoryApiConfig }
    | undefined;

  /** Resolve SDK route membership here; the final transport still validates authority. */
  public getManagedRequestConfig(
    url: URL,
    transport: 'http' | 'websocket'
  ): FactoryApiConfig {
    const route = Object.values(BackendRoute).find(
      (candidate) =>
        BACKEND_ROUTES[candidate].managedTransport === transport &&
        new URL(
          this.resolveUrl({
            route: candidate,
            hostedBaseUrl: this.runtimeAuthConfig.apiBaseUrl,
          })
        ).pathname === url.pathname
    );
    if (!route) throw new MetaError('Unsupported managed model request.');
    return this.getRequestConfig(route);
  }

  /**
   * A missing V2 direct host does not prove an organization is hosted: Prem
   * can route through the regional backend. Unknown identity fails closed.
   */
  public async isPremTarget(): Promise<boolean> {
    try {
      const user = await getAuthedUser(getRuntimeAuthConfig());
      return user?.isOnPrem !== false;
    } catch (error) {
      logWarnOnce(
        'hosted-embeddings-organization-unavailable',
        'Could not verify organization hosting for embeddings',
        { errorName: error instanceof Error ? 'Error' : 'NonError' }
      );
      return true;
    }
  }

  /**
   * Sync read of the Prem host from cache. Use in contexts that cannot
   * await (LLM SDK URL construction). Returns undefined when unresolved
   * or direct routing is not advertised, even for a Prem-backed organization.
   */
  private get cachedPremBaseHost(): string | undefined {
    return (
      getCustomerPremOrigin(this.runtimeAuthConfig) ?? getCachedPremBaseHost()
    );
  }

  /**
   * Resolves the Prem host from the whoami cache, fetching if unresolved.
   * Returns the V2 host or undefined to use the regional backend's proxy.
   */
  public async resolvePremBaseHost(): Promise<string | undefined> {
    const origin = getCustomerPremOrigin(this.runtimeAuthConfig);
    if (origin) return origin;
    const cachedHost = getCachedPremBaseHost();
    if (cachedHost) return cachedHost;

    if (isUserCacheReady()) return undefined;

    await getPremBaseHost(this.runtimeAuthConfig);
    return getCachedPremBaseHost();
  }

  private getPremApiConfig(premBaseHost: string): FactoryApiConfig {
    if (this.premApiConfig?.premBaseHost === premBaseHost) {
      return this.premApiConfig.config;
    }
    const config: FactoryApiConfig = {
      ...getFactoryApiConfig(),
      baseUrl: premBaseHost,
      getBaseUrl: async () => premBaseHost,
    };
    this.premApiConfig = { premBaseHost, config };
    return config;
  }

  private resolveTarget({
    route,
    hostedBaseUrl,
    params = {},
  }: ResolveBackendUrlParams): BackendOperationTarget {
    if (
      getCustomerPremOrigin(this.runtimeAuthConfig) &&
      !BACKEND_ROUTES[route].prem
    ) {
      throw new MetaError(
        'This operation is unavailable on customer deployments.'
      );
    }
    const target = resolveRouteTarget({
      route,
      params,
      premBaseHost: this.cachedPremBaseHost,
      customerPrem: !!getCustomerPremOrigin(this.runtimeAuthConfig),
    });
    return {
      url: `${target.premBaseHost ?? hostedBaseUrl}${target.path}`,
      method: target.method,
    };
  }

  public resolveUrl(request: ResolveBackendUrlParams): string {
    return this.resolveTarget(request).url;
  }

  public resolveSdkBaseUrl(params: ResolveBackendUrlParams): string {
    const definition = BACKEND_ROUTES[params.route];
    const url = this.resolveUrl(params);
    return definition.sdkSuffix
      ? url.slice(0, -definition.sdkSuffix.length)
      : url;
  }

  private async requestForTarget(
    request: BackendRouteRequest,
    premBaseHost: string | undefined
  ): Promise<Response> {
    const { init, params = {}, query } = request;
    const target = resolveRouteTarget({
      route: request.route,
      params,
      premBaseHost,
      customerPrem: !!getCustomerPremOrigin(this.runtimeAuthConfig),
    });
    const path = withQuery(target.path, query);
    let config: FactoryApiConfig;
    if (getCustomerPremOrigin(this.runtimeAuthConfig)) {
      config = this.getRequestConfig(request.route, params);
    } else if (target.premBaseHost) {
      config = this.getPremApiConfig(target.premBaseHost);
    } else {
      config = getFactoryApiConfig();
    }
    if (request.identity) {
      config = this.bindIdentity(config, request.identity);
    }
    if (request.requireCredentials) {
      // Only a precondition: the config's own headers carry the credentials.
      await getAuthHeadersOrThrow();
    }
    return await fetch(path, { ...init, method: target.method }, config);
  }

  /**
   * Checks the active identity once the request's credentials resolve, right
   * before it is sent: a token refresh or regional lookup can finish after
   * the user switched organizations or accounts.
   */
  private bindIdentity(
    config: FactoryApiConfig,
    identity: RequestIdentity
  ): FactoryApiConfig {
    return {
      ...config,
      getHeaders: async () => {
        const headers = (await config.getHeaders?.()) ?? {};
        const match = compareRequestIdentity(
          identity,
          await readRequestIdentity(this.runtimeAuthConfig)
        );
        if (match === 'switched') throw new OrganizationSwitchedError();
        if (match === 'unknown') {
          throw new MetaError('The signed-in account could not be read');
        }
        return headers;
      },
    };
  }

  public request(request: BackendRouteRequest): Promise<Response> {
    if (request.route === BackendRoute.HostedEmbeddings) {
      return this.isPremTarget().then((isPrem) => {
        if (isPrem) {
          throw new MetaError('Backend route is unavailable for Prem');
        }
        return this.requestForTarget(request, undefined);
      });
    }
    const origin = getCustomerPremOrigin(this.runtimeAuthConfig);
    if (origin) {
      return this.requestForTarget(request, origin);
    }
    // Every other placement sends a route without a Prem endpoint to hosted,
    // so it must not wait on Prem discovery.
    if (!BACKEND_ROUTES[request.route].prem) {
      return this.requestForTarget(request, undefined);
    }
    const cachedPremBaseHost = getCachedPremBaseHost();
    if (cachedPremBaseHost) {
      return this.requestForTarget(request, cachedPremBaseHost);
    }
    if (isUserCacheReady()) {
      return this.requestForTarget(request, undefined);
    }
    return this.resolvePremBaseHost().then((premBaseHost) =>
      this.requestForTarget(request, premBaseHost)
    );
  }
}
