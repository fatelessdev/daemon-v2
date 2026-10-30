import {
  LLMThrottlingError,
  extractErrorHeaders,
  extractHttpStatus,
  isProviderCapacityError,
  isRetryableLLMError,
  isThrottlingError,
  isTimeoutError,
} from '../../errors';
import { RetryStrategy } from '../enums';

import type { SendMessageRetryConfig } from '../types';

const NON_INTERACTIVE_BASE_DELAY = 2000;
const DEFAULT_BASE_DELAY = 1000;
const THROTTLE_MIN_DELAY = 5000;
const THROTTLE_MAX_DELAY = 30_000;
// Larger delays overflow Node's timers and fire immediately.
const MAX_TIMER_DELAY = 2 ** 31 - 1;
// Minimal delay for capacity retries on routes with eligible alternates.
// sendMessage owns whether this attempt retries the starting provider or rotates.
const CAPACITY_ERROR_DELAY = 500;
// Longer base delay for timeout errors — the provider may be under load
const TIMEOUT_BASE_DELAY = 3000;
const TIMEOUT_MAX_DELAY = 15_000;
const SINGLE_PROVIDER_CAPACITY_RETRIES = 10;
// Provider rate limits reset per minute. Six attempts wait about 64s in total,
// in line with the five-attempt non-interactive budget (about 78s); the default
// four interactive attempts give up after about 18s.
const INTERACTIVE_THROTTLING_RETRIES = 6;

interface RetryConfigParams {
  strategy: RetryStrategy;
}

interface RouteAwareRetryConfigParams extends RetryConfigParams {
  hasProviderRotation: boolean;
}

type RetryCount = SendMessageRetryConfig['retries'];
type RetryConfigWithRetries<T extends RetryCount> = Omit<
  SendMessageRetryConfig,
  'retries'
> & { retries: T };

function getDefaultRetryCount(strategy: RetryStrategy): number {
  if (strategy === RetryStrategy.NoRetry) {
    return 1;
  }
  return strategy === RetryStrategy.NonInteractive ? 5 : 4;
}

function getHeaderRetryAfterMs(error: unknown): number | undefined {
  if (extractHttpStatus(error) !== 429) return undefined;
  const headers = extractErrorHeaders(error);
  if (!headers) return undefined;

  const now = Date.now();
  for (const [header, multiplier] of Object.entries({
    'retry-after-ms': 1,
    'retry-after': 1000,
  })) {
    const value = headers.get(header)?.trim() ?? '';
    const delay = /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(value)
      ? Number(value) * multiplier
      : header === 'retry-after' &&
          /^(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun)[a-z]*(?:,| )/i.test(value)
        ? Date.parse(value) - now
        : NaN;
    if (delay > 0 && delay <= MAX_TIMER_DELAY) return delay;
  }

  let latestReset = now;
  for (const quota of ['requests', 'input-tokens', 'output-tokens', 'tokens']) {
    const prefix = `anthropic-ratelimit-${quota}`;
    const remaining = headers.get(`${prefix}-remaining`)?.trim() ?? '';
    const reset = headers.get(`${prefix}-reset`)?.trim() ?? '';
    if (
      !/^-?\d+$/.test(remaining) ||
      !Number.isFinite(Number(remaining)) ||
      Number(remaining) > 0 ||
      !/^\d{4}-\d\d-\d\dT.*(?:Z|[+-]\d\d:\d\d)$/.test(reset)
    ) {
      continue;
    }
    const resetTime = Date.parse(reset);
    if (Number.isFinite(resetTime) && resetTime - now <= MAX_TIMER_DELAY)
      latestReset = Math.max(latestReset, resetTime);
  }
  return latestReset > now ? latestReset - now : undefined;
}

function buildRetryConfig<T extends RetryCount>({
  strategy,
  hasProviderRotation,
  retries,
}: RouteAwareRetryConfigParams & {
  retries: T;
}): RetryConfigWithRetries<T> {
  const nonInteractive = strategy === RetryStrategy.NonInteractive;
  return {
    retries,
    delay: nonInteractive ? NON_INTERACTIVE_BASE_DELAY : DEFAULT_BASE_DELAY,
    jitter: true,
    backoffFactor: nonInteractive ? 2.5 : 2,
    exponentialBackoff: true,
    isRetryableError: isRetryableLLMError,
    getDelay: (error, attempt, baseDelay, context) => {
      if (isThrottlingError(error)) {
        // Respect server-provided retry delay as a minimum (LLMThrottlingError only)
        if (error instanceof LLMThrottlingError) {
          const serverDelay = error.retryAfterMs;
          if (serverDelay) {
            return serverDelay + serverDelay * 0.2 * Math.random();
          }
        }
        // Exponential backoff with longer base for throttling (5s min, 30s cap)
        const capped = Math.min(
          Math.max(THROTTLE_MIN_DELAY, baseDelay),
          THROTTLE_MAX_DELAY
        );
        const headerDelay = context?.ignorePreviousProviderHeaders
          ? undefined
          : getHeaderRetryAfterMs(error);
        if (headerDelay !== undefined) {
          const serverDelay = Math.max(capped, headerDelay);
          return Math.min(
            serverDelay + serverDelay * 0.2 * Math.random(),
            MAX_TIMER_DELAY
          );
        }
        return capped + capped * 0.2 * Math.random();
      }
      // Provider capacity errors (502 bad gateway, 503 overloaded, 529 overloaded, 500 internal):
      // Use minimal delay with eligible alternates, including the starting
      // provider's grace retry. sendMessage owns the rotation threshold and
      // immediate marked-504 / exhausted-credit exceptions, not this delay.
      if (isProviderCapacityError(error)) {
        if (hasProviderRotation) {
          return CAPACITY_ERROR_DELAY + Math.random() * CAPACITY_ERROR_DELAY;
        }
        // No rotation target: fast retries just re-hammer the same overloaded
        // endpoint, so back off like throttling instead (5s min, 30s cap).
        const capped = Math.min(
          Math.max(THROTTLE_MIN_DELAY, baseDelay),
          THROTTLE_MAX_DELAY
        );
        return capped + capped * 0.2 * Math.random();
      }
      // Timeout errors: use a fixed base with 1.5x backoff, capped at 15s.
      // We ignore `baseDelay` here because retry() already applies exponential
      // growth to it — using it would double-stack the backoff.
      if (isTimeoutError(error)) {
        const exponentialDelay =
          TIMEOUT_BASE_DELAY * 1.5 ** (attempt - 1) + Math.random() * 1000;
        return Math.min(exponentialDelay, TIMEOUT_MAX_DELAY);
      }
      // Default: jitter in [50%, 100%] of baseDelay
      return baseDelay * 0.5 + Math.random() * baseDelay * 0.5;
    },
  };
}

export function getRetryConfig({
  strategy,
}: RetryConfigParams): RetryConfigWithRetries<number> {
  return buildRetryConfig({
    strategy,
    hasProviderRotation: true,
    retries: getDefaultRetryCount(strategy),
  });
}

/**
 * Returns retry settings that extend interactive throttling attempts and adjust
 * capacity attempts for the filtered route. Use when the caller knows whether
 * another provider remains eligible.
 */
export function getRouteAwareRetryConfig({
  strategy,
  hasProviderRotation,
}: RouteAwareRetryConfigParams): SendMessageRetryConfig {
  const defaultRetries = getDefaultRetryCount(strategy);
  return buildRetryConfig({
    strategy,
    hasProviderRotation,
    retries:
      strategy === RetryStrategy.NoRetry
        ? defaultRetries
        : (error: unknown) => {
            if (
              strategy === RetryStrategy.Interactive &&
              isThrottlingError(error)
            ) {
              return INTERACTIVE_THROTTLING_RETRIES;
            }
            if (!hasProviderRotation && isProviderCapacityError(error)) {
              return SINGLE_PROVIDER_CAPACITY_RETRIES;
            }
            return defaultRetries;
          },
  });
}
