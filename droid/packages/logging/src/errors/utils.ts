import { UpstreamTransportFailure } from '../enums';
import { FetchError } from './errors';

function isRecord(value: unknown): value is Record<PropertyKey, unknown> {
  return Boolean(value) && typeof value === 'object';
}

function getResponseStatus(response: unknown): number | undefined {
  if (!isRecord(response)) return undefined;
  const { status } = response;
  return typeof status === 'number' ? status : undefined;
}

function getResponseUrl(response: unknown): string | undefined {
  if (!isRecord(response)) return undefined;
  const { url } = response;
  return typeof url === 'string' && url.length > 0 ? url : undefined;
}

const DROID_CORE_LLM_REQUEST_ERROR_PROPERTY = 'isDroidCoreLlmRequestError';

function getErrorCause(error: unknown): unknown {
  return error instanceof Error ? error.cause : undefined;
}

interface ErrorWithCode extends Error {
  code?: string;
}

function findInCauseChain(
  error: unknown,
  predicate: (e: ErrorWithCode) => boolean
): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    if (predicate(current)) return true;
    current = getErrorCause(current);
  }
  return false;
}

/**
 * Reuses the upstream transport vocabulary without changing HTTP policy.
 * Timeouts take priority over socket failures across at most five Error causes.
 * Existing fetch/pipe sentinels remain compatibility fallbacks; their contents
 * are never returned. Non-Errors and unreadable properties classify as Unknown.
 */
export function classifyUpstreamTransportFailure(
  error: unknown
): UpstreamTransportFailure {
  try {
    if (!(error instanceof Error)) return UpstreamTransportFailure.Unknown;
    const timeoutCodes = new Map<string, UpstreamTransportFailure>([
      ['UND_ERR_CONNECT_TIMEOUT', UpstreamTransportFailure.ConnectTimeout],
      ['UND_ERR_HEADERS_TIMEOUT', UpstreamTransportFailure.HeadersTimeout],
      ['UND_ERR_BODY_TIMEOUT', UpstreamTransportFailure.BodyTimeout],
    ]);
    const timeoutNames = new Map<string, UpstreamTransportFailure>([
      ['TimeoutError', UpstreamTransportFailure.BodyTimeout],
      ['ConnectTimeoutError', UpstreamTransportFailure.ConnectTimeout],
      ['HeadersTimeoutError', UpstreamTransportFailure.HeadersTimeout],
      ['BodyTimeoutError', UpstreamTransportFailure.BodyTimeout],
    ]);

    let classified: UpstreamTransportFailure | undefined;
    findInCauseChain(error, (current) => {
      classified =
        (current.code ? timeoutCodes.get(current.code) : undefined) ??
        timeoutNames.get(current.name);
      return classified !== undefined;
    });
    if (classified) return classified;

    const isSocketClosed = findInCauseChain(
      error,
      (current) =>
        current.code === 'UND_ERR_SOCKET' || current.name === 'SocketError'
    );
    if (isSocketClosed) return UpstreamTransportFailure.SocketClosed;

    if (error.message === 'failed to pipe response')
      return UpstreamTransportFailure.PipeFailure;
    if (error instanceof TypeError && error.message.includes('fetch failed')) {
      return UpstreamTransportFailure.FetchFailed;
    }
    return UpstreamTransportFailure.Unknown;
  } catch {
    return UpstreamTransportFailure.Unknown;
  }
}

/**
 * Extracts the HTTP status from a FetchError, including duck-typed instances
 * created across module boundaries.
 */
function getFetchErrorStatus(error: unknown): number | undefined {
  if (!isRecord(error)) return undefined;

  if (error instanceof FetchError) {
    return getResponseStatus(error.response);
  }

  if (error.name !== 'FetchError') return undefined;

  return getResponseStatus(error.response);
}

function getFetchErrorRequestUrl(error: unknown): string | undefined {
  if (!isRecord(error)) return undefined;

  const { requestUrl } = error;
  if (typeof requestUrl === 'string' && requestUrl.length > 0) {
    return requestUrl;
  }

  return getResponseUrl(error.response);
}

function getFetchErrorFactoryBackendFlag(error: unknown): boolean | undefined {
  if (!isRecord(error)) return undefined;

  const { isFactoryBackendApi } = error;
  return typeof isFactoryBackendApi === 'boolean'
    ? isFactoryBackendApi
    : undefined;
}

function isFactoryBackendHostname(hostname: string): boolean {
  const normalizedHostname = hostname.toLowerCase();
  return (
    normalizedHostname === 'api.factory.ai' ||
    normalizedHostname === 'dev.api.factory.ai' ||
    normalizedHostname === 'localhost' ||
    normalizedHostname === '127.0.0.1' ||
    normalizedHostname === '::1' ||
    normalizedHostname === '[::1]'
  );
}

function isFactoryBackendUrl(url: string): boolean {
  try {
    return isFactoryBackendHostname(new URL(url).hostname);
  } catch {
    return false;
  }
}

/** Matches only the explicit LLM-request marker, not general Factory API errors. */
export function isDroidCoreLlmRequestError(error: unknown): boolean {
  if (!isRecord(error)) return false;
  return error[DROID_CORE_LLM_REQUEST_ERROR_PROPERTY] === true;
}

/**
 * Type guard to check if an error is a FetchError
 */
export function isFetchError(err: unknown): err is FetchError {
  return err instanceof Error && getFetchErrorStatus(err) !== undefined;
}

export function isFetchErrorWithStatus(
  error: unknown,
  statuses: readonly number[]
): boolean {
  const status = getFetchErrorStatus(error);
  return status !== undefined && statuses.includes(status);
}

function isDirectFactoryBackendFetchError(error: unknown): boolean {
  if (!isFetchError(error)) return false;

  const explicitFactoryBackendFlag = getFetchErrorFactoryBackendFlag(error);
  if (explicitFactoryBackendFlag !== undefined) {
    return explicitFactoryBackendFlag;
  }

  const requestUrl = getFetchErrorRequestUrl(error);
  return requestUrl !== undefined && isFactoryBackendUrl(requestUrl);
}

/**
 * Factory backend fetches are identifiable from FetchError request metadata,
 * but droid-core LLM SDK/proxy failures often surface as provider-specific
 * errors without request URLs. Check both the FetchError metadata and the
 * explicit droid-core marker so logException can keep these request failures
 * at warning severity while preserving error-level logging for generic client
 * errors.
 */
export function isFactoryBackendWarningError(error: unknown): boolean {
  let currentError: unknown = error;
  let depth = 0;

  while (currentError && depth < 3) {
    if (
      isDirectFactoryBackendFetchError(currentError) ||
      isDroidCoreLlmRequestError(currentError)
    ) {
      return true;
    }

    currentError = getErrorCause(currentError);
    depth++;
  }

  return false;
}

const CLIENT_DISCONNECT_ERROR_MESSAGES = new Set(['aborted', 'terminated']);

/**
 * Detects undici/global-`fetch` socket-close errors (`aborted` / `terminated`)
 * that signal the client, or an upstream, hung up mid-request. These are not
 * server faults and should map to a 499 rather than a Sentry-reported 500.
 *
 * The check walks both `.cause` chains and `AggregateError.errors` because
 * helpers like `promisePool` re-wrap the leaf error in an `AggregateError`
 * whose own message (`"N tasks failed: ..."`) no longer equals the raw
 * `aborted`/`terminated` sentinel.
 */
export function isClientDisconnectError(error: unknown, depth = 0): boolean {
  if (!isRecord(error) || depth > 4) return false;

  if (
    typeof error.message === 'string' &&
    CLIENT_DISCONNECT_ERROR_MESSAGES.has(error.message)
  ) {
    return true;
  }

  const { errors } = error;
  if (
    Array.isArray(errors) &&
    errors.some((inner) => isClientDisconnectError(inner, depth + 1))
  ) {
    return true;
  }

  return isClientDisconnectError(error.cause, depth + 1);
}

export function markDroidCoreLlmRequestError(error: unknown): void {
  if (!isRecord(error)) return;

  try {
    Object.defineProperty(error, DROID_CORE_LLM_REQUEST_ERROR_PROPERTY, {
      value: true,
      configurable: true,
    });
  } catch {
    // Ignore non-extensible SDK error objects.
  }
}
