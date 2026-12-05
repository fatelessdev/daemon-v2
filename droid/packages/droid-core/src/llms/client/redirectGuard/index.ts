import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { CustomModelAuthMode } from '@factory/droid-sdk-core/protocol/settings';
import { logWarn, logWarnOnce, Metrics } from '@factory/logging';
import { isFetchError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { getFlag } from '@factory/runtime/feature-flags';
import { isRedirectHttpStatus } from '@factory/utils/api';
import { withGzipRequestBody } from '@factory/utils/api/fetch';

import {
  CROSS_ORIGIN_REDIRECT_BLOCKED_MESSAGE,
  PROXY_API_KEY_PLACEHOLDER,
} from '../constants';
import { CrossOriginRedirectStatus } from '../enums';

import type { CustomModelFetchProvider } from '../types';
import type { CustomModel } from '@factory/common/settings';
import type { SettingsOrigin } from '@factory/runtime/settings';
import type { FetchLike } from '@factory/utils/api/types';
import type { HttpCustomModel } from '@factory/utils/models';

const MAX_SAME_ORIGIN_REDIRECTS = 20;
const REQUEST_BODY_HEADERS = [
  'content-encoding',
  'content-language',
  'content-length',
  'content-location',
  'content-type',
];

const TOO_MANY_REDIRECTS_MESSAGE =
  "The custom model endpoint redirected the request too many times. Check the endpoint's redirect configuration, or set the model's base URL to its final address.";
const STREAM_BODY_MESSAGE =
  "The custom model endpoint redirected a streamed request body, which cannot be sent again, so the request was not repeated. Set the model's base URL to the endpoint's final address.";

const redirectGuardFailures = new WeakMap<Response, string>();

type RedirectReportKey =
  `${CustomModelFetchProvider}:${CrossOriginRedirectStatus}:${SettingsOrigin | 'unknown'}`;

const reportedRedirects = new Set<RedirectReportKey>();

/**
 * True for a response the guard itself produced in place of a redirect it
 * would not follow (a cross-origin hop, a loop, a body that cannot be sent
 * again). Hosts whose SDK would otherwise treat it as a retryable unknown error
 * use this to raise the final error themselves; read its text with
 * {@link readRedirectGuardFailureMessage}.
 */
export function isRedirectGuardFailureResponse(response: Response): boolean {
  return redirectGuardFailures.has(response);
}

/** The static message of a guard-produced failure response. */
export async function readRedirectGuardFailureMessage(
  response: Response
): Promise<string> {
  return (
    redirectGuardFailures.get(response) ?? CROSS_ORIGIN_REDIRECT_BLOCKED_MESSAGE
  );
}

export function resetRedirectGuardReportsForTesting(): void {
  reportedRedirects.clear();
}

/**
 * Once per process, source, provider and status: a counter and one warning. The URL,
 * host, path and header names stay out of telemetry.
 */
function reportCrossOriginRedirect(
  source: SettingsOrigin | 'unknown',
  provider: CustomModelFetchProvider,
  status: CrossOriginRedirectStatus
): void {
  const key: RedirectReportKey = `${provider}:${status}:${source}`;
  if (reportedRedirects.has(key)) return;
  reportedRedirects.add(key);
  Metrics.addToCounter(Metric.CUSTOM_MODEL_CROSS_ORIGIN_REDIRECT_COUNT, 1, {
    providerType: provider,
    source,
    status,
  });
  logWarn('[LLM] A custom model endpoint redirected to a different origin', {
    providerType: provider,
    state: status,
    origin: source,
  });
}

function inputUrl(input: Parameters<FetchLike>[0]): string {
  if (typeof input === 'string') return input;
  if (input instanceof URL) return input.href;
  return input.url;
}

function syntheticBadRequest(message: string): Response {
  // One body that the Anthropic, OpenAI and AWS error parsers all read, as a
  // non-retryable client error so the user sees the message and nothing
  // re-sends the request.
  const response = new Response(
    JSON.stringify({
      type: 'error',
      message,
      error: { type: 'invalid_request_error', message },
    }),
    {
      status: 400,
      headers: {
        'content-type': 'application/json',
      },
    }
  );
  redirectGuardFailures.set(response, message);
  return response;
}

/** A response, or the one a throwing fetch attached to its error. */
async function settle(
  call: () => Promise<Response>
): Promise<{ response: Response; thrown?: unknown }> {
  try {
    return { response: await call() };
  } catch (error) {
    if (isFetchError(error)) return { response: error.response, thrown: error };
    throw error;
  }
}

function warnAfterSettle(
  report: (status: CrossOriginRedirectStatus) => void,
  requestUrl: string,
  response: Response
): void {
  if (
    !response.redirected ||
    !URL.canParse(response.url) ||
    !URL.canParse(requestUrl) ||
    new URL(response.url).origin === new URL(requestUrl).origin
  ) {
    return;
  }
  report(CrossOriginRedirectStatus.Warned);
}

/**
 * Reads a `Request` body so it can be sent again, giving up as soon as the
 * request's signal aborts: the read itself does not observe the signal.
 */
async function readBodyUnlessAborted(
  request: Request,
  signal: AbortSignal | null | undefined
): Promise<ArrayBuffer> {
  signal?.throwIfAborted();
  const reading = request.clone().arrayBuffer();
  if (!signal) return await reading;
  let onAbort: (() => void) | undefined;
  const aborted = new Promise<never>((_resolve, reject) => {
    onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    return await Promise.race([reading, aborted]);
  } finally {
    if (onAbort) signal.removeEventListener('abort', onAbort);
    // A read abandoned on abort must not surface as an unhandled rejection.
    reading.catch(() => undefined);
  }
}

/**
 * Cancels a redirect response body that will not be read. A body a throwing
 * fetch already consumed is skipped; any other failure is reported once.
 */
async function discardBody(response: Response): Promise<void> {
  if (!response.body || response.bodyUsed || response.body.locked) return;
  try {
    await response.body.cancel();
  } catch (error) {
    logWarnOnce(
      'redirect-guard-body-cancel-failed',
      '[LLM] Could not cancel a redirect response body',
      { errorName: error instanceof Error ? error.name : 'NonError' }
    );
  }
}

async function normalizeInit(
  input: Parameters<FetchLike>[0],
  init: RequestInit | undefined
): Promise<{ url: string; init: RequestInit }> {
  if (typeof input === 'string' || input instanceof URL) {
    return { url: inputUrl(input), init: { ...init } };
  }
  const body =
    input.body && init?.body === undefined
      ? await readBodyUnlessAborted(input, init?.signal ?? input.signal)
      : undefined;
  return {
    url: input.url,
    init: {
      method: input.method,
      headers: input.headers,
      signal: input.signal,
      ...(body === undefined ? {} : { body }),
      ...init,
    },
  };
}

function isReplayable(body: RequestInit['body']): boolean {
  return !(
    body &&
    typeof body === 'object' &&
    (body instanceof ReadableStream || Symbol.asyncIterator in body)
  );
}

async function fetchWithoutCrossOriginRedirects(
  baseFetch: FetchLike,
  report: (status: CrossOriginRedirectStatus) => void,
  input: Parameters<FetchLike>[0],
  rawInit: RequestInit | undefined
): Promise<Response> {
  const normalized = await normalizeInit(input, rawInit);
  let { url } = normalized;
  const { init } = normalized;
  init.redirect = 'manual';
  const originalOrigin = new URL(url).origin;
  const attempt = (hopUrl: string, hopInit: RequestInit) =>
    settle(() => baseFetch(hopUrl, hopInit));

  for (let hop = 0; hop <= MAX_SAME_ORIGIN_REDIRECTS; hop++) {
    const { response, thrown } = await attempt(url, init);
    const location = response.headers.get('location');
    if (!isRedirectHttpStatus(response.status) || location === null) {
      if (thrown) throw thrown;
      return response;
    }
    if (!URL.canParse(location, url)) {
      // Nothing was sent anywhere; hand the redirect back untouched, body and all.
      if (thrown) throw thrown;
      return response;
    }
    await discardBody(response);
    const target = new URL(location, url);
    if (target.origin !== originalOrigin) {
      report(CrossOriginRedirectStatus.Blocked);
      return syntheticBadRequest(CROSS_ORIGIN_REDIRECT_BLOCKED_MESSAGE);
    }

    const method = (init.method ?? 'GET').toUpperCase();
    const dropsBody =
      response.status === 303
        ? method !== 'GET' && method !== 'HEAD'
        : (response.status === 301 || response.status === 302) &&
          method === 'POST';
    if (dropsBody) {
      const headers = new Headers(init.headers);
      for (const name of REQUEST_BODY_HEADERS) headers.delete(name);
      init.method = 'GET';
      init.body = undefined;
      init.headers = headers;
    } else if (init.body && !isReplayable(init.body)) {
      return syntheticBadRequest(STREAM_BODY_MESSAGE);
    }
    url = target.href;
  }
  return syntheticBadRequest(TOO_MANY_REDIRECTS_MESSAGE);
}

/**
 * Puts a redirect guard in front of a custom-model HTTP client's fetch. A
 * custom model's endpoint is chosen by the user or their repository, and fetch
 * only strips `authorization`, `cookie` and `proxy-authorization` across
 * origins, so headers such as `x-api-key`, `api-key`, `x-amz-security-token`
 * and user `extraHeaders` would follow a redirect to another origin.
 *
 * Flag off (the default): the request is made exactly as before; a redirect
 * that ended on another origin is recorded once per process and provider.
 * Flag on: redirects are not followed automatically. A redirect to another
 * origin is never followed (the request, credentials and prompt are not sent
 * there) and becomes a non-retryable 400 with an actionable message; a
 * same-origin redirect is followed here with fetch's method and body rules.
 */
export function createRedirectGuardFetch(
  baseFetch: FetchLike,
  provider: CustomModelFetchProvider,
  source: SettingsOrigin | 'unknown' = 'unknown'
): FetchLike {
  const report = reportCrossOriginRedirect.bind(null, source, provider);
  return async (input, init) => {
    if (
      getFlag(
        FactoryFeatureFlags.BlockCustomModelCrossOriginRedirectCredentials
      )
    ) {
      return await fetchWithoutCrossOriginRedirects(
        baseFetch,
        report,
        input,
        init
      );
    }
    const { response, thrown } = await settle(() => baseFetch(input, init));
    warnAfterSettle(report, inputUrl(input), response);
    if (thrown) throw thrown;
    return response;
  };
}

/**
 * The transport for Factory-hosted managed LLM proxy requests: request bodies
 * go out gzipped while `GzipLlmProxyRequests` is on. Never wrap a customer
 * deployment's transport, whose Prem upgrades on its own schedule, or a BYOK
 * one, whose endpoint need not decode gzip.
 */
export function withManagedRequestGzip(
  baseFetch: FetchLike = (input, init) => globalThis.fetch(input, init)
): FetchLike {
  const gzipped = withGzipRequestBody(baseFetch);
  return (input, init) =>
    getFlag(FactoryFeatureFlags.GzipLlmProxyRequests)
      ? gzipped(input, init)
      : baseFetch(input, init);
}

/**
 * The fetch an SDK client is built with: the customer deployment's pinned
 * managed fetch or the Factory-hosted transport for a built-in model, the
 * redirect guard for a custom one. The hosted transport and the guard read the
 * global fetch when a request is made, so a test stub or a proxy installed
 * later still applies.
 */
export function selectSdkFetch(
  provider: CustomModelFetchProvider,
  customModel: CustomModel | null | undefined,
  managedFetch: FetchLike | undefined,
  source?: SettingsOrigin
): FetchLike {
  return customModel
    ? createRedirectGuardFetch(
        (input, init) => globalThis.fetch(input, init),
        provider,
        source
      )
    : (managedFetch ?? withManagedRequestGzip());
}

/**
 * Where an SDK client points and how it authenticates: the custom model's own
 * endpoint and credential, or the managed proxy with its placeholder key. Both
 * are part of the client's rebuild fingerprint, because apiKeyHelper-minted
 * tokens rotate while the base URL stays constant.
 */
export function resolveSdkClientTarget(
  customModel: HttpCustomModel | null | undefined,
  managedBaseUrl: string
): {
  baseURL: string;
  credential: string | null;
  authMode: CustomModelAuthMode;
} {
  return customModel
    ? {
        baseURL: customModel.baseUrl,
        credential: customModel.apiKey || null,
        authMode: customModel.authMode ?? CustomModelAuthMode.ProviderDefault,
      }
    : {
        baseURL: managedBaseUrl,
        credential: PROXY_API_KEY_PLACEHOLDER,
        authMode: CustomModelAuthMode.ProviderDefault,
      };
}
