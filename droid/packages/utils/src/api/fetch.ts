import { FetchError, MetaError } from '@factory/logging/errors';
import { OtelTracing } from '@factory/logging/tracing';

import { getFactoryApiConfig } from './config';
import { CUSTOMER_DEPLOYMENT_REQUEST_POLICY } from './constants';
import { AirgapBlockedError } from './errors';
import { isRedirectHttpStatus } from './httpStatus';
import { FactoryApiConfig } from './types';

import type { FetchLike } from './types';

/** Enforce a captured application's authority before resolving credentials or sending. */
function assertApiRequestAllowed(
  config: FactoryApiConfig,
  url: URL,
  method: string
): void {
  const policy = config.requestPolicy;
  if (!policy) return;
  if (
    url.origin !== policy.origin ||
    url.username ||
    url.password ||
    url.hash ||
    !policy.allows(url, method.toUpperCase())
  ) {
    throw new MetaError(
      'This request is not supported by the selected customer deployment.'
    );
  }
}

/** Used at the final SDK/HTTP boundary, after all caller headers have been supplied. */
export async function prepareApiRequest(
  source: FactoryApiConfig,
  input: RequestInfo | URL,
  init?: RequestInit
): Promise<RequestInit> {
  const config = {
    ...source,
    ...(source.requestPolicy
      ? { requestPolicy: { ...source.requestPolicy } }
      : {}),
  };
  const options = { ...init };
  const request =
    typeof Request !== 'undefined' && input instanceof Request
      ? input
      : undefined;
  const url = new URL(request ? request.url : input.toString());
  assertApiRequestAllowed(
    config,
    url,
    options.method ?? request?.method ?? 'GET'
  );
  if (config.airgapEnabled?.()) throw new AirgapBlockedError(url.origin);
  const headers = new Headers(request?.headers);
  new Headers(options.headers).forEach((value, name) =>
    headers.set(name, value)
  );
  const host = headers.get('host');
  if (config.requestPolicy && host !== null) {
    const port = url.port || (url.protocol === 'https:' ? '443' : '80');
    if (
      host.toLowerCase() !== url.host &&
      host.toLowerCase() !== `${url.hostname}:${port}`
    ) {
      throw new MetaError(
        'Request authority does not match the selected customer deployment.'
      );
    }
  }
  const expected = new Headers(await config.getHeaders?.());
  if (config.requestPolicy) {
    for (const name of ['authorization', 'x-factory-org-id']) {
      if (headers.has(name) && headers.get(name) !== expected.get(name)) {
        throw new MetaError(
          'Request credentials do not match the selected customer context.'
        );
      }
    }
    if (
      headers.has('x-api-key') ||
      headers.has('proxy-authorization') ||
      headers.has('cookie')
    ) {
      throw new MetaError(
        'Unexpected credentials on a customer application request.'
      );
    }
  }
  expected.forEach((value, name) => headers.set(name, value));
  return {
    ...options,
    headers,
    ...(config.requestPolicy ? CUSTOMER_DEPLOYMENT_REQUEST_POLICY : {}),
  };
}

function urlMatchesBaseUrl(url: string, baseUrl: string): boolean {
  if (!URL.canParse(url) || !URL.canParse(baseUrl)) return false;

  const requestUrl = new URL(url);
  const factoryUrl = new URL(baseUrl);
  if (requestUrl.origin !== factoryUrl.origin) return false;

  const factoryPath = factoryUrl.pathname === '/' ? '' : factoryUrl.pathname;
  return (
    factoryPath === '' ||
    requestUrl.pathname === factoryPath ||
    requestUrl.pathname.startsWith(`${factoryPath}/`)
  );
}

/**
 * Merges header sources case-insensitively; a later source wins and its
 * spelling is kept, so a record caller sees its own names on the wire.
 */
export function mergeHeaders(
  ...sources: ReadonlyArray<HeadersInit | undefined>
): Record<string, string> {
  const merged = new Map<string, [name: string, value: string]>();
  for (const source of sources) {
    // Iterability, not `instanceof Headers`: a Request's headers can come from
    // another realm's Headers class (jsdom installs its own beside Node's).
    const entries =
      source && Symbol.iterator in source
        ? source
        : Object.entries(source ?? {});
    for (const [name, value] of entries) {
      merged.set(name.toLowerCase(), [name, value]);
    }
  }
  return Object.fromEntries(merged.values());
}

/**
 * Enhanced fetch function with Factory API configuration support.
 *
 * **Configuration Note:**
 * The global Factory API configuration is typically set up during Droid initialization
 * via `configureFactoryApi()` in the Droid constructor. This allows all API calls
 * throughout the droid-core to automatically use the correct baseUrl and headers.
 *
 * **Intended Usage:**
 * - **Customer deployments**: application-only, deny-by-default. Deliberate
 *   external provider requests must explicitly set `requestType: 'external'`.
 *
 * - **External APIs (Factory mode)**: Use normal fetch behavior - just pass `input` and `init`
 *   - No Factory-specific auth tokens or headers are applied
 *   - Preserves existing headers from `init`
 *
 * - **Factory Internal APIs**: Automatically enhanced with auth and config
 *   - Relative URLs (e.g., `/api/sessions/123`) are converted to absolute URLs
 *   - URLs matching the configured baseUrl get Factory auth tokens and headers
 *   - Override config can be provided for per-request customization
 *
 * @param input - URL or Request object (same as native fetch)
 * @param init - RequestInit options (same as native fetch)
 * @param factoryApiConfig - Optional override for Factory API configuration
 * @returns Promise<Response> with error handling via FetchError
 *
 * @example
 * // External API - normal fetch behavior
 * await customFetch('https://external-api.com/data', { method: 'GET' });
 *
 * @example
 * // Factory internal API - enhanced with auth
 * await customFetch('/api/sessions/123', { method: 'POST', body: data });
 */
async function customFetch(
  // eslint-disable-next-line no-restricted-globals -- typeof reference; this is the wrapper itself
  input: Parameters<typeof fetch>[0],
  // eslint-disable-next-line no-restricted-globals -- typeof reference; this is the wrapper itself
  init?: Parameters<typeof fetch>[1] & {
    /** External provider calls use only caller-supplied routing and credentials. */
    requestType?: 'application' | 'external';
    /** Set false when an SDK owns HTTP error classification and retries. */
    throwOnHttpError?: boolean;
  },
  factoryApiConfig?: Readonly<FactoryApiConfig>
): Promise<Response> {
  const { requestType, throwOnHttpError, ...requestInit } = init ?? {};
  const globalConfig =
    requestType === 'external' ? undefined : getFactoryApiConfig();
  const config =
    requestType === 'external' ? undefined : factoryApiConfig || globalConfig;
  // An override can narrow/change supported paths, but cannot erase an active
  // customer authority merely by omitting its policy.
  const policy = config?.requestPolicy ?? globalConfig?.requestPolicy;
  const factoryConfig =
    config && policy
      ? {
          ...config,
          ...(!config.requestPolicy && globalConfig?.requestPolicy
            ? {
                getHeaders: globalConfig.getHeaders,
                airgapEnabled: globalConfig.airgapEnabled,
              }
            : {}),
          requestPolicy: { ...policy },
        }
      : config;

  const isRequestInput =
    typeof Request !== 'undefined' && input instanceof Request;
  let url = isRequestInput ? input.url : input.toString();
  let fetchOptions: RequestInit = requestInit;
  let isFactoryApiCall = false;

  if (factoryConfig?.requestPolicy) {
    if (url.startsWith('/')) {
      const baseUrl = factoryConfig.getBaseUrl
        ? await factoryConfig.getBaseUrl()
        : factoryConfig.baseUrl;
      url = new URL(url, baseUrl).href;
    }
    const guardedInput = isRequestInput ? input : url;
    fetchOptions = await prepareApiRequest(
      factoryConfig,
      guardedInput,
      fetchOptions
    );
    isFactoryApiCall = true;
  } else if (factoryConfig) {
    // Determine if this is an internal Factory API call
    const isRelativeUrl = url.startsWith('/');
    isFactoryApiCall =
      isRelativeUrl ||
      Boolean(
        factoryConfig.baseUrl && urlMatchesBaseUrl(url, factoryConfig.baseUrl)
      );

    // Transform relative URLs to absolute. Prefer the per-call resolver so
    // region-aware callers can pick the regional host on each request; fall
    // back to the static baseUrl otherwise.
    if (isRelativeUrl) {
      const effectiveBaseUrl = factoryConfig.getBaseUrl
        ? await factoryConfig.getBaseUrl()
        : factoryConfig.baseUrl;
      if (effectiveBaseUrl) {
        url = `${effectiveBaseUrl}${url}`;
      }
    }

    if (isFactoryApiCall && factoryConfig.airgapEnabled?.()) {
      // FACTORY_AIRGAP_ENABLED: refuse to issue any request that would hit
      // the Factory backend / proxy. BYOK and other absolute URLs outside
      // the configured baseUrl fall through to the normal fetch path.
      throw new AirgapBlockedError(url);
    }

    if (isFactoryApiCall) {
      // Internal Factory API: Apply custom headers
      const factoryConfigHeaders = factoryConfig.getHeaders
        ? await factoryConfig.getHeaders()
        : {};

      // Inject trace context for distributed tracing. This helper is the
      // generic non-React fetch path used by SDKs/CLIs; we don't have a
      // closure-captured span context here, so use the current active
      // context explicitly. Callers wanting bulletproof linkage should
      // wrap their own OtelTracing.trace around the call and let the
      // backend's incoming-traceparent extraction wire things up.
      const traceHeaders: Record<string, string> = {};
      OtelTracing.injectContext(traceHeaders, OtelTracing.getCurrentContext());

      fetchOptions.headers = mergeHeaders(
        isRequestInput ? input.headers : undefined,
        factoryConfigHeaders,
        traceHeaders,
        fetchOptions.headers
      );
    } else if (!isRequestInput || fetchOptions.headers) {
      // External API: Use normal fetch behavior, preserve existing headers only
      fetchOptions.headers = fetchOptions.headers || {};
    }
  } else if (!isRequestInput || fetchOptions.headers) {
    // No config: Standard fetch behavior
    fetchOptions.headers = fetchOptions.headers || {};
  }

  // eslint-disable-next-line no-restricted-globals -- this is the wrapper itself
  const response = await fetch(isRequestInput ? input : url, fetchOptions);

  // Manual redirect callers must inspect headers before an open body can block.
  if (
    fetchOptions.redirect === 'manual' &&
    isRedirectHttpStatus(response.status)
  ) {
    return response;
  }

  if (!response.ok && throwOnHttpError !== false) {
    if (factoryConfig?.requestPolicy) {
      // Customer response bodies may contain secrets or user content.
      throw new FetchError('Customer request failed', response, {
        isFactoryBackendApi: true,
      });
    }
    const errorMessage = await response.text();
    throw new FetchError(errorMessage, response, {
      requestUrl: url,
      ...(isFactoryApiCall && { isFactoryBackendApi: true }),
    });
  }

  return response;
}

export { customFetch as fetch };

/**
 * Sends a string or byte body gzipped with `content-encoding: gzip`. A
 * `Request` input, a body of any other type (a stream, form or blob), and a
 * body that already declares an encoding reach `baseFetch` unchanged. Wrap only
 * a transport whose server decodes gzip request bodies.
 */
export function withGzipRequestBody(baseFetch: FetchLike): FetchLike {
  return async (input, init) => {
    const body = init?.body;
    const headers = new Headers(init?.headers);
    if (
      input instanceof Request ||
      !(
        typeof body === 'string' ||
        body instanceof ArrayBuffer ||
        ArrayBuffer.isView(body)
      ) ||
      headers.has('content-encoding')
    ) {
      return await baseFetch(input, init);
    }
    headers.delete('content-length');
    headers.set('content-encoding', 'gzip');
    return await baseFetch(input, {
      ...init,
      headers,
      // A Response built from a string or bytes always has a body stream.
      body: await new Response(
        new Response(body).body!.pipeThrough(new CompressionStream('gzip'), {
          signal: init?.signal ?? undefined,
        })
      ).arrayBuffer(),
    });
  };
}
