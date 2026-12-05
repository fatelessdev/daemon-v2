import { isErrnoException } from '../errors/errorCode';
import { isAbortTimeoutError } from './timeout';

/**
 * Bun's codes and Node/undici's `cause` messages for a redirect the client
 * refused (`redirect: 'error'`) or could not follow (past the limit, a
 * non-HTTP scheme, an invalid `Location`, a `Location` carrying
 * credentials).
 */
const REFUSED_REDIRECT_REASONS = new Set([
  'UnexpectedRedirect',
  'TooManyRedirects',
  'UnsupportedRedirectProtocol',
  'RedirectURLInvalid',
  'unexpected redirect',
  'redirect count exceeded',
  'URL scheme must be a HTTP(S) scheme',
  'Invalid URL',
  'cross origin not allowed for request mode "cors"',
]);

/**
 * The reason `fetch` gave for a redirect it refused or could not follow, or
 * undefined for any other error. undici refuses to redirect a streamed
 * request body without giving a reason, so that one refusal is
 * indistinguishable from other network errors.
 */
export function getRefusedRedirectReason(error: unknown): string | undefined {
  if (!(error instanceof TypeError)) return undefined;
  const reason = isErrnoException(error)
    ? error.code
    : error.cause instanceof Error
      ? error.cause.message
      : undefined;
  return reason !== undefined && REFUSED_REDIRECT_REASONS.has(reason)
    ? reason
    : undefined;
}

/**
 * True when an error represents a transport-level `fetch` failure — the
 * request never produced a complete HTTP response. The Node/undici runtime
 * surfaces connect timeouts, DNS failures, and TCP/TLS resets before the
 * response headers as `TypeError: fetch failed`, and a connection torn down
 * after the headers arrived (for example an HTTP/2 stream reset while the body
 * is still streaming) as `TypeError: terminated`; in both cases the underlying
 * reason is on `error.cause`. The Bun runtime surfaces the same failures as a
 * `TypeError` carrying a string `code` (`ENOTFOUND`, `ECONNREFUSED`,
 * `ECONNRESET`, a TLS verification code such as `SELF_SIGNED_CERT_IN_CHAIN`,
 * `Malformed_HTTP_Response`, `ZlibError`) and the request URL as `path`, with
 * no `cause`. A deadline enforced via `AbortSignal.timeout(...)` surfaces as a
 * DOM `TimeoutError`. A complete response is not a transport failure, whether
 * invalid (bad JSON, a schema failure) or a redirect the client refused or
 * could not follow.
 *
 * These are safe to retry for an idempotent request and should map to a 503
 * ("dependency unavailable") rather than a generic 500. A plain `AbortError`
 * (a cancelled request, e.g. the client disconnected) is deliberately NOT
 * treated as transient — it should not be retried.
 */
export function isTransientFetchError(error: unknown): error is Error {
  if (error instanceof TypeError) {
    if (getRefusedRedirectReason(error) !== undefined) return false;
    return (
      error.message.includes('fetch failed') ||
      error.message === 'terminated' ||
      // Bun names the request it failed to complete; its rejections of an
      // invalid request (ERR_INVALID_URL, a bad header) name none.
      (isErrnoException(error) && typeof error.path === 'string')
    );
  }
  return isAbortTimeoutError(error);
}
