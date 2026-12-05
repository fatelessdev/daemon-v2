import { BackendRoute, BackendTargetType } from '@factory/common/api/backend';
import { ErrorResponse, RequestOptions } from '@factory/common/api/shared';
import { FactoryRegion } from '@factory/common/shared';
import { ACTIVE_ORGANIZATION_HEADER } from '@factory/droid-sdk-core/protocol/droid';
import { AuthenticationError, MetaError } from '@factory/logging/errors';
import {
  getActiveOrganizationId,
  getAuthToken,
  getCustomerPremAuthHeaders,
  getFreshCredentialSnapshot,
  getPremBaseHost,
  getRegion,
  resolveCliApiBaseUrl,
  getCustomerPremOrigin,
} from '@factory/runtime/auth';
import {
  AirgapBlockedError,
  ApiError,
  ApiResponse,
  CUSTOMER_DEPLOYMENT_REQUEST_POLICY,
} from '@factory/utils/api';
import { isAbortError } from '@factory/utils/function';
import { isRecord } from '@factory/utils/json';

import { ApiRequestErrorType } from './enums';

import type { CredentialScope } from './types';
import type {
  BackendOperation,
  BackendOperationResolver,
  BackendOperationTarget,
} from '@factory/common/api/backend';
import type {
  CredentialSnapshot,
  RuntimeAuthConfig,
} from '@factory/runtime/auth';

/** The scope a credential read names, if it names an account and organization. */
export function getCredentialScope(
  snapshot: CredentialSnapshot | null
): CredentialScope | undefined {
  const userId = snapshot?.user?.userId;
  const organizationId =
    snapshot?.activeOrganizationId ?? snapshot?.user?.orgId;
  return userId && organizationId
    ? { userId, organizationId, premBaseHost: snapshot.user?.premBaseHostV2 }
    : undefined;
}

function isSameCredentialScope(
  a: CredentialScope | undefined,
  b: CredentialScope
): boolean {
  return (
    a?.userId === b.userId &&
    a.organizationId === b.organizationId &&
    a.premBaseHost === b.premBaseHost
  );
}

interface FactoryApiRequestOptions<
  TRequest = unknown,
> extends RequestOptions<TRequest> {
  /**
   * Backend that serves the route. Defaults to the hosted control plane;
   * `Prem` sends the same path (with the same credentials) to the active
   * organization's Prem host and fails when that host is unknown.
   */
  target?: BackendTargetType;
  /** Origin that serves the route, overriding `target`. */
  baseUrl?: string;
  /**
   * Sends only while the credentials name this scope. Credentials are shared
   * with every process on the machine, so one read decides the comparison,
   * the Authorization and organization headers, and the destination; a
   * mismatch is a {@link ApiRequestErrorType.Precondition} failure.
   */
  scope?: CredentialScope;
}

/**
 * Status code of a failed request, including the `ApiError` that
 * `FactoryApiClient.request` wraps in a `MetaError` cause.
 */
export function getApiErrorStatusCode(error: unknown): number | undefined {
  if (error instanceof ApiError) return error.statusCode;
  if (error instanceof Error && error.cause instanceof ApiError) {
    return error.cause.statusCode;
  }
  return undefined;
}

/** The `code` of a failed request's error body, unwrapped like {@link getApiErrorStatusCode}. */
export function getApiErrorCode(error: unknown): string | undefined {
  const apiError =
    error instanceof Error && error.cause instanceof ApiError
      ? error.cause
      : error;
  const data =
    apiError instanceof ApiError ? apiError.response?.data : undefined;
  return isRecord(data) && typeof data.code === 'string'
    ? data.code
    : undefined;
}

/**
 * `FactoryApiClient.request` wraps whatever its fetch threw as the cause of a
 * `MetaError`. An HTTP rejection carries an `ApiError` cause and is the
 * backend's answer; a fetch that produced no response at all carries the
 * transport error instead and is worth another attempt. Failures raised before
 * the fetch (no daemon credentials, unknown host) have no cause and would fail
 * identically on replay.
 */
export function isApiTransportFailure(error: unknown): boolean {
  if (!(error instanceof Error) || error.cause === undefined) return false;
  if (getApiErrorStatusCode(error) !== undefined) return false;
  return !isAbortError(error.cause);
}

/**
 * The application paths a customer deployment serves to its daemons through
 * this client: the automation definition routes (the listing and one
 * definition), which its Prem answers on the hosted paths. Everything else
 * stays hosted-only: the visual store, which a customer deployment does not
 * have; the hosted-only automation actions beneath a definition (run now,
 * webhooks); and the daemon's automation write-backs, which
 * `automations/sync.ts` sends with its own fetch.
 */
const CUSTOMER_DEPLOYMENT_PATH = /^\/api\/v0\/automations(?:\/[^/]+)?$/;

/**
 * The URL a request takes on a customer deployment, or `undefined` when the
 * deployment does not serve it. Judged on the parsed URL, so a dot segment
 * or an absolute endpoint cannot reach past the allowlist or off the
 * deployment's origin; the query string is carried, not matched.
 */
function resolveCustomerDeploymentUrl(
  customerOrigin: string,
  endpoint: string
): string | undefined {
  const url = new URL(endpoint, customerOrigin);
  return url.origin === customerOrigin &&
    CUSTOMER_DEPLOYMENT_PATH.test(url.pathname)
    ? url.toString()
    : undefined;
}

/**
 * The registered operations a customer deployment admits from its computer
 * daemon, each with the body fields it may carry, the required one first, or
 * false for a bodyless request: the identity key publication before Relay, an
 * activity observation with an optional wake alarm, and a credential refresh.
 * Unlisted operations, queries and extra body fields are refused.
 */
const CUSTOMER_DEPLOYMENT_OPERATION_FIELDS: Partial<
  Record<BackendRoute, readonly [string, ...string[]] | false>
> = {
  [BackendRoute.UpdateComputer]: ['computerIdentity'],
  [BackendRoute.RecordComputerActivity]: ['observedAt', 'wakeInMs'],
  [BackendRoute.RefreshComputer]: false,
};

/** The routing owner still chooses an admitted operation's destination. */
function isCustomerDeploymentOperation(
  operation: BackendOperation,
  body: unknown
): boolean {
  const fields = CUSTOMER_DEPLOYMENT_OPERATION_FIELDS[operation.route];
  if (fields === undefined || operation.query !== undefined) {
    return false;
  }
  if (fields === false) {
    return body === undefined;
  }
  if (!isRecord(body)) {
    return false;
  }
  const keys = Object.keys(body);
  return keys.includes(fields[0]) && keys.every((key) => fields.includes(key));
}

/**
 * Reads a customer deployment's answer without letting its body reach an
 * error or a log: the body may carry the deployment's secrets or user
 * content. A failure status, or a body that is not JSON, keeps only the
 * status, as the CLI's `customFetch` reports a customer request; a failure's
 * unread body is cancelled to free the connection.
 */
async function readCustomerDeploymentResponse<T>(
  response: Response
): Promise<ApiResponse<T>> {
  const statusOnly = new ApiResponse<unknown>(
    response.url,
    response.status,
    response.statusText,
    new Headers(),
    undefined,
    '',
    {}
  );
  if (!response.ok) {
    await response.body?.cancel();
    throw new ApiError('Customer request failed', statusOnly);
  }
  const body = await response.text();
  try {
    return new ApiResponse<T>(
      response.url,
      response.status,
      response.statusText,
      response.headers,
      undefined,
      body,
      JSON.parse(body || '{}')
    );
  } catch (error) {
    // The parser's own message quotes the body it rejected; only the
    // failure kind is kept.
    throw new ApiError(
      `Customer response was not valid JSON (${error instanceof Error ? error.name : typeof error})`,
      statusOnly
    );
  }
}

/**
 * The authentication headers a daemon request sends. Customer headers use
 * the configured key's verified identity, or one atomic human credential
 * read when no key wins. Hosted credentials are read as before.
 * An absent Authorization header is the caller's
 * unauthenticated case. Airgap is left to the callers (their vetoes, the
 * failure report's quiet skip): the customer store refuses a read under it,
 * so, as `getAuthToken` does, this does not ask.
 */
export async function resolveRequestAuth(
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<Record<string, string>> {
  if (
    !runtimeAuthConfig.airgapEnabled &&
    getCustomerPremOrigin(runtimeAuthConfig)
  ) {
    try {
      return await getCustomerPremAuthHeaders(runtimeAuthConfig);
    } catch (error) {
      // Preserve the human signed-out / awaiting-organization case, but a
      // rejected configured key must surface rather than look signed out.
      if (
        error instanceof AuthenticationError &&
        !runtimeAuthConfig.apiKey?.trim()
      ) {
        return {};
      }
      throw error;
    }
  }
  const authToken = await getAuthToken(runtimeAuthConfig);
  const activeOrganizationId = await getActiveOrganizationId(runtimeAuthConfig);
  return {
    ...(authToken && { Authorization: `Bearer ${authToken}` }),
    ...(activeOrganizationId && {
      [ACTIVE_ORGANIZATION_HEADER]: activeOrganizationId,
    }),
  };
}

/**
 * Whether the request never left the daemon (see
 * {@link ApiRequestErrorType.Precondition}). Such a failure repeats
 * identically until the daemon's configuration changes, so callers pause
 * rather than retry on a backoff.
 */
export function isApiRequestPreconditionFailure(error: unknown): boolean {
  return (
    error instanceof MetaError &&
    error.metadata?.type === ApiRequestErrorType.Precondition
  );
}

/**
 * Factory API client for daemon service
 * Provides type-safe HTTP requests to Factory backend services
 */
export class FactoryApiClient {
  private readonly runtimeAuthConfig: RuntimeAuthConfig;

  private readonly resolveOperation: BackendOperationResolver | undefined;

  constructor(
    runtimeAuthConfig: RuntimeAuthConfig,
    resolveOperation?: BackendOperationResolver
  ) {
    this.runtimeAuthConfig = runtimeAuthConfig;
    this.resolveOperation = resolveOperation;
  }

  getRuntimeAuthConfig(): RuntimeAuthConfig {
    return this.runtimeAuthConfig;
  }

  /** With `snapshot`, the destination its identity names, read nowhere else. */
  private async resolveBaseUrl(
    target: BackendTargetType,
    snapshot: CredentialSnapshot | null
  ): Promise<string> {
    switch (target) {
      case BackendTargetType.Global: {
        const region = snapshot
          ? (snapshot.user?.region ?? FactoryRegion.Global)
          : await getRegion(this.runtimeAuthConfig);
        return resolveCliApiBaseUrl(this.runtimeAuthConfig, region);
      }
      case BackendTargetType.Prem: {
        const premBaseHost = snapshot
          ? snapshot.user?.premBaseHostV2
          : await getPremBaseHost(this.runtimeAuthConfig);
        if (!premBaseHost) {
          throw new MetaError('Prem base host is unavailable', {
            type: ApiRequestErrorType.Precondition,
          });
        }
        return premBaseHost;
      }
      default:
        return target satisfies never;
    }
  }

  /** Sends a registered operation; only the routing owner chooses its method and URL. */
  async requestRoute<TResponse, TRequest = unknown>(
    operation: BackendOperation,
    options: Omit<RequestOptions<TRequest>, 'method'> & {
      method?: never;
    } = {}
  ): Promise<ApiResponse<TResponse>> {
    return await this.send<TResponse, TRequest>(operation, options);
  }

  /**
   * Makes an authenticated HTTP request with full type safety
   * @param endpoint - API endpoint path (e.g., '/api/daemon/status')
   * @param options - Request options including method, headers, typed body, and backend target
   * @returns Promise resolving to typed ApiResponse
   */
  async request<TResponse, TRequest = unknown>(
    endpoint: string,
    options: FactoryApiRequestOptions<TRequest> = {}
  ): Promise<ApiResponse<TResponse>> {
    return await this.send<TResponse, TRequest>(endpoint, options);
  }

  /**
   * Resolves an admitted customer operation through the routing owner before
   * credentials or network I/O, and refuses any destination that leaves the
   * deployment's origin.
   */
  private resolveCustomerOperation(
    customerOrigin: string,
    operation: BackendOperation,
    body: unknown
  ): BackendOperationTarget | undefined {
    if (!isCustomerDeploymentOperation(operation, body)) return undefined;
    if (!this.resolveOperation) {
      throw new MetaError('Daemon operation resolver is not configured', {
        type: ApiRequestErrorType.Precondition,
      });
    }
    // The configured hosted base avoids a region lookup; a hosted
    // destination is refused below in any case.
    const resolved = this.resolveOperation({
      ...operation,
      hostedBaseUrl: this.runtimeAuthConfig.apiBaseUrl,
    });
    const url = new URL(resolved.url);
    return url.origin === customerOrigin && !url.search && !url.hash
      ? resolved
      : undefined;
  }

  private async send<TResponse, TRequest>(
    endpoint: string | BackendOperation,
    options: FactoryApiRequestOptions<TRequest>
  ): Promise<ApiResponse<TResponse>> {
    const {
      method,
      headers = {},
      body,
      signal,
      target = BackendTargetType.Global,
      baseUrl: explicitBaseUrl,
      scope,
    } = options;
    // A customer deployment serves only the application paths above, on its
    // own origin; this hosted client otherwise targets Factory or
    // Factory-managed Prem, never a customer deployment.
    const customerOrigin = getCustomerPremOrigin(this.runtimeAuthConfig);
    // Airgap vetoes every backend request, not only a customer deployment's:
    // without one the request would reach Factory (heartbeats did).
    if (this.runtimeAuthConfig.airgapEnabled) {
      throw new AirgapBlockedError(
        customerOrigin ?? explicitBaseUrl ?? String(endpoint)
      );
    }
    const customerOperation =
      customerOrigin &&
      target === BackendTargetType.Global &&
      typeof endpoint !== 'string'
        ? this.resolveCustomerOperation(customerOrigin, endpoint, body)
        : undefined;
    const customerUrl =
      customerOrigin &&
      target === BackendTargetType.Global &&
      typeof endpoint === 'string'
        ? resolveCustomerDeploymentUrl(customerOrigin, endpoint)
        : customerOperation?.url;
    if (customerOrigin && !customerUrl) {
      throw new MetaError(
        'Hosted daemon operations are unavailable on customer deployments.',
        { type: ApiRequestErrorType.Precondition }
      );
    }

    const snapshot = scope
      ? await getFreshCredentialSnapshot(this.runtimeAuthConfig)
      : null;
    if (scope && !isSameCredentialScope(getCredentialScope(snapshot), scope)) {
      throw new MetaError(
        'Daemon credentials no longer name the request scope',
        {
          type: ApiRequestErrorType.Precondition,
        }
      );
    }
    const authHeaders = snapshot
      ? {
          Authorization: `Bearer ${snapshot.token.token}`,
          ...(snapshot.activeOrganizationId && {
            [ACTIVE_ORGANIZATION_HEADER]: snapshot.activeOrganizationId,
          }),
        }
      : await resolveRequestAuth(this.runtimeAuthConfig);
    if (!authHeaders.Authorization) {
      throw new MetaError('Daemon not authenticated', {
        type: ApiRequestErrorType.Precondition,
      });
    }

    const defaultHeaders: Record<string, string> = {
      'Content-Type': 'application/json',
      ...authHeaders,
    };

    let url = customerUrl;
    let requestMethod = customerOperation?.method ?? method;
    if (typeof endpoint !== 'string' && !customerOperation) {
      if (!this.resolveOperation) {
        throw new MetaError('Daemon operation resolver is not configured', {
          type: ApiRequestErrorType.Precondition,
        });
      }
      const resolved = this.resolveOperation({
        ...endpoint,
        hostedBaseUrl: await this.resolveBaseUrl(
          BackendTargetType.Global,
          snapshot
        ),
      });
      url = resolved.url;
      requestMethod = resolved.method;
    } else if (!url) {
      url = `${explicitBaseUrl || (await this.resolveBaseUrl(target, snapshot))}${endpoint}`;
    }

    // Serialize body if provided
    const requestBody = body !== undefined ? JSON.stringify(body) : undefined;

    try {
      const response = await fetch(url, {
        method: requestMethod,
        headers: {
          ...defaultHeaders,
          ...headers,
        },
        ...(requestBody && { body: requestBody }),
        ...(signal && { signal }),
        ...(customerUrl && CUSTOMER_DEPLOYMENT_REQUEST_POLICY),
      });

      if (customerUrl) {
        return await readCustomerDeploymentResponse<TResponse>(response);
      }

      if (!response.ok) {
        const errorResponse =
          await ApiResponse.fromResponse<ErrorResponse>(response);

        const errorMessage = errorResponse.data.detail;

        throw new ApiError(errorMessage, errorResponse);
      }

      // Parse success response
      const apiResponse = await ApiResponse.fromResponse<TResponse>(response);

      return apiResponse;
    } catch (error) {
      throw new MetaError('Network error', { cause: error });
    }
  }

  /**
   * Convenience method for GET requests
   */
  async get<TResponse>(
    endpoint: string,
    headers?: HeadersInit
  ): Promise<ApiResponse<TResponse>> {
    return this.request<TResponse>(endpoint, {
      method: 'GET',
      headers,
    });
  }

  /**
   * Convenience method for POST requests with typed body
   */
  async post<TResponse, TRequest = unknown>(
    endpoint: string,
    body: TRequest,
    headers?: HeadersInit,
    signal?: AbortSignal
  ): Promise<ApiResponse<TResponse>> {
    return this.request<TResponse, TRequest>(endpoint, {
      method: 'POST',
      body,
      headers,
      signal,
    });
  }

  /**
   * Convenience method for PUT requests with typed body
   */
  async put<TResponse, TRequest = unknown>(
    endpoint: string,
    body: TRequest,
    headers?: HeadersInit
  ): Promise<ApiResponse<TResponse>> {
    return this.request<TResponse, TRequest>(endpoint, {
      method: 'PUT',
      body,
      headers,
    });
  }

  /**
   * Convenience method for PATCH requests with typed body
   */
  async patch<TResponse, TRequest = unknown>(
    endpoint: string,
    body: TRequest,
    headers?: HeadersInit,
    signal?: AbortSignal
  ): Promise<ApiResponse<TResponse>> {
    return this.request<TResponse, TRequest>(endpoint, {
      method: 'PATCH',
      body,
      headers,
      signal,
    });
  }

  /**
   * Convenience method for DELETE requests
   */
  async delete<TResponse>(
    endpoint: string,
    headers?: HeadersInit
  ): Promise<ApiResponse<TResponse>> {
    return this.request<TResponse>(endpoint, {
      method: 'DELETE',
      headers,
    });
  }
}

// Global memoized API client instance
let apiClientInstance: FactoryApiClient | undefined;

export function initializeApiClient(
  runtimeAuthConfig: RuntimeAuthConfig,
  resolveOperation?: BackendOperationResolver
): FactoryApiClient {
  apiClientInstance = new FactoryApiClient(runtimeAuthConfig, resolveOperation);
  return apiClientInstance;
}

/**
 * Get the global API client instance.
 * Returns undefined if not initialized (caller should handle gracefully).
 */
export function getApiClient(): FactoryApiClient | undefined {
  return apiClientInstance;
}
