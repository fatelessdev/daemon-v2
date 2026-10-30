import { isAbortTimeoutError } from './timeout';

/**
 * True when an error represents a transport-level `fetch` failure — the
 * request never produced a complete HTTP response. The Node/undici runtime
 * surfaces connect timeouts, DNS failures, and TCP/TLS resets before the
 * response headers as `TypeError: fetch failed`, and a connection torn down
 * after the headers arrived (for example an HTTP/2 stream reset while the body
 * is still streaming) as `TypeError: terminated`. In both cases the underlying
 * reason is on `error.cause`. A deadline enforced via
 * `AbortSignal.timeout(...)` surfaces as a DOM `TimeoutError`.
 *
 * These are safe to retry for an idempotent request and should map to a 503
 * ("dependency unavailable") rather than a generic 500. A plain `AbortError`
 * (a cancelled request, e.g. the client disconnected) is deliberately NOT
 * treated as transient — it should not be retried.
 */
export function isTransientFetchError(error: unknown): boolean {
  if (
    error instanceof TypeError &&
    (error.message.includes('fetch failed') || error.message === 'terminated')
  ) {
    return true;
  }
  return isAbortTimeoutError(error);
}
