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

/**
 * A Prem status that says nothing about the resource asked for: the Factory
 * sign-in failed (401), or Prem is slow, throttled or down.
 */
export function isPremOutageHttpStatus(status: number): boolean {
  return status === 401 || status === 408 || status === 429 || status >= 500;
}
