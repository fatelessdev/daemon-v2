const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

export function isRedirectHttpStatus(status: number): boolean {
  return REDIRECT_STATUSES.has(status);
}

/**
 * HTTP 4xx statuses are non-retryable except 429 rate limits.
 */
export function isNonRetryableHttpStatus(status: number): boolean {
  return status >= 400 && status < 500 && status !== 429;
}
