/**
 * Custom-model credential acquisition and foreground authentication progress.
 *
 * Mirrors Claude Code's `apiKeyHelper`: a shell command whose stdout is the
 * provider/gateway token, re-run on a TTL so short-lived tokens refresh
 * automatically. Modeled on the Bedrock `awsCredentialExport` path
 * (`bedrock/shared.ts`): shared trusted-command runner, TTL memoization, and a
 * failure cooldown so a broken helper fails fast instead of blocking every
 * send.
 *
 * The trust boundary (only personal or trusted org settings may define `apiKeyHelper`) is
 * enforced upstream at settings resolution; this module assumes the command is
 * already trusted.
 */
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';

import { logWarn, MetaError } from '@factory/logging';
import { AuthenticationError } from '@factory/logging/errors';
import { isAbortError } from '@factory/utils/function';

import {
  startAbortableInFlight,
  waitForAbortableInFlight,
} from './abortableInFlight';
import { AuthCommandFailureReason } from './enums';
import {
  execShellCommand,
  getAuthCommandFailureReason,
} from './shellAuthCommand';
import { extractErrorName } from '../errors';

import type {
  AbortableInFlight,
  ApiKeyHelperCredential,
  StreamingCallbacks,
} from './types';
import type { CustomModel } from '@factory/common/settings';

const DEFAULT_TTL_MS = 5 * 60 * 1000;
const FAILURE_COOLDOWN_MS = 60 * 1000;
const MAX_CACHED_CONFIGURATIONS = 256;
const AUTHENTICATION_PROGRESS_DELAY_MS = 150;

interface CachedToken {
  credential: ApiKeyHelperCredential;
  expiresAt: number;
  staleUntil: number;
  generation: number;
}

interface CachedFailure {
  failedAt: number;
  error: AuthenticationError;
}

interface InFlightResolution {
  entry: AbortableInFlight<ApiKeyHelperCredential>;
  failureCaching: {
    enabled: boolean;
  };
}

interface ApiKeyHelperResolutionOptions {
  command: string;
  cacheKey: string;
  ttlMs: number;
  environment: Record<string, string | undefined>;
  signal?: AbortSignal;
  forceRefresh?: boolean;
  /**
   * Proactive callers opt out so their failures cannot block a later send.
   * A foreground caller that joins the same work upgrades this policy.
   */
  cacheFailure?: boolean;
}

const tokenCache = new Map<string, CachedToken>();
const failureCache = new Map<string, CachedFailure>();
const normalResolutions = new Map<string, InFlightResolution>();
const forcedResolutions = new Map<string, InFlightResolution>();
const latestGeneration = new Map<string, number>();
const latestCredentialGeneration = new Map<string, number>();
// Provider feedback must address the exact execution context that minted a
// credential, even when the caller has since changed home or environment.
const credentialCacheKeys = new WeakMap<
  ApiKeyHelperCredential,
  { configurationKey: string; cacheKey: string }
>();

function parsePositiveIntTtl(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const parsed = Number(value);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : undefined;
}

/**
 * Resolves the refresh interval for an `apiKeyHelper`. The
 * `FACTORY_API_KEY_HELPER_TTL_MS` environment variable takes precedence (for
 * parity with Claude Code's `CLAUDE_CODE_API_KEY_HELPER_TTL_MS`), then the
 * per-model `apiKeyHelperTtlMs`, then a 5-minute default.
 */
export function resolveApiKeyHelperTtlMs({
  apiKeyHelperTtlMs,
  environment,
}: {
  apiKeyHelperTtlMs?: number;
  environment: Record<string, string | undefined>;
}): number {
  return (
    parsePositiveIntTtl(environment.FACTORY_API_KEY_HELPER_TTL_MS) ??
    (apiKeyHelperTtlMs && apiKeyHelperTtlMs > 0
      ? apiKeyHelperTtlMs
      : DEFAULT_TTL_MS)
  );
}

/** Isolates credentials and in-flight work by destination and auth contract. */
export function getApiKeyHelperCacheKey(customModel: CustomModel): string {
  return JSON.stringify([
    customModel.id,
    customModel.model,
    customModel.baseUrl ?? null,
    customModel.provider,
    customModel.authMode ?? null,
    customModel.apiKeyHelper ?? null,
  ]);
}

/** Fingerprints the exact helper execution without retaining environment secrets. */
export function getApiKeyHelperExecutionKey({
  command,
  cacheKey,
  ttlMs,
  environment,
}: Pick<
  ApiKeyHelperResolutionOptions,
  'command' | 'cacheKey' | 'ttlMs' | 'environment'
>): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        cacheKey,
        command,
        homedir(),
        ttlMs,
        Object.keys(environment)
          .filter((name) => environment[name] !== undefined)
          .sort()
          .map((name) => [name, environment[name]]),
      ])
    )
    .digest('hex');
}

/** Identifies a terminal HTTP-helper timeout, not a native Bedrock hook timeout. */
export function isApiKeyHelperTimeout(
  error: unknown,
  customModel: CustomModel | null | undefined
): error is AuthenticationError {
  return (
    !!customModel?.apiKeyHelper &&
    !customModel.bedrock &&
    error instanceof AuthenticationError &&
    getAuthCommandFailureReason(error) === AuthCommandFailureReason.TimedOut
  );
}

/** Drops the credential only when it is still the active cache entry. */
export function invalidateApiKeyHelperCredential(
  configurationKey: string,
  credential: ApiKeyHelperCredential
): boolean {
  const identity = credentialCacheKeys.get(credential);
  if (identity?.configurationKey !== configurationKey) return false;
  const { cacheKey } = identity;
  if (tokenCache.get(cacheKey)?.credential !== credential) return false;
  tokenCache.delete(cacheKey);
  return true;
}

/**
 * The bounded `failureReason` is hoisted from the runner/hook `MetaError` so
 * callers holding only the wrapper (proactive-init warnings, credential
 * readiness notices) can split timeouts from exit failures without walking
 * the `cause` chain.
 */
function toApiKeyHelperError(cause: unknown): AuthenticationError {
  const failureReason = getAuthCommandFailureReason(cause);
  return new AuthenticationError(
    failureReason === AuthCommandFailureReason.TimedOut
      ? 'The configured apiKeyHelper command timed out.' +
          ' Check that it completes without prompting and prints a valid token, then try again.'
      : 'Failed to obtain an API key from the configured apiKeyHelper command.' +
          ' Check that the command runs and prints a valid token, then try again.',
    { cause, failureReason }
  );
}

function nextGeneration(cacheKey: string): number {
  const generation = (latestGeneration.get(cacheKey) ?? 0) + 1;
  latestGeneration.set(cacheKey, generation);
  return generation;
}

function isActive(cacheKey: string): boolean {
  return normalResolutions.has(cacheKey) || forcedResolutions.has(cacheKey);
}

function pruneCaches(now: number): void {
  for (const [cacheKey, cached] of tokenCache) {
    if (cached.staleUntil <= now && !isActive(cacheKey)) {
      tokenCache.delete(cacheKey);
    }
  }
  for (const [cacheKey, failure] of failureCache) {
    if (now - failure.failedAt >= FAILURE_COOLDOWN_MS && !isActive(cacheKey)) {
      failureCache.delete(cacheKey);
    }
  }
  for (const cacheKey of latestGeneration.keys()) {
    if (
      !tokenCache.has(cacheKey) &&
      !failureCache.has(cacheKey) &&
      !isActive(cacheKey)
    ) {
      latestGeneration.delete(cacheKey);
      latestCredentialGeneration.delete(cacheKey);
    }
  }

  if (latestGeneration.size <= MAX_CACHED_CONFIGURATIONS) return;
  const evictable = [...latestGeneration.keys()]
    .filter((cacheKey) => !isActive(cacheKey))
    .sort((left, right) => {
      const leftTimestamp =
        tokenCache.get(left)?.expiresAt ??
        failureCache.get(left)?.failedAt ??
        Number.NEGATIVE_INFINITY;
      const rightTimestamp =
        tokenCache.get(right)?.expiresAt ??
        failureCache.get(right)?.failedAt ??
        Number.NEGATIVE_INFINITY;
      return leftTimestamp - rightTimestamp;
    });
  const excess = latestGeneration.size - MAX_CACHED_CONFIGURATIONS;
  for (const cacheKey of evictable.slice(0, excess)) {
    tokenCache.delete(cacheKey);
    failureCache.delete(cacheKey);
    latestGeneration.delete(cacheKey);
    latestCredentialGeneration.delete(cacheKey);
  }
}

/**
 * Invalidates a provider-rejected replacement and blocks repeated helper runs
 * until the standard failure cooldown expires. Feedback for a credential that
 * is no longer current is ignored.
 */
export function recordApiKeyHelperProviderRejection(
  configurationKey: string,
  credential: ApiKeyHelperCredential
): void {
  const identity = credentialCacheKeys.get(credential);
  if (identity?.configurationKey !== configurationKey) return;
  const { cacheKey } = identity;
  if (tokenCache.get(cacheKey)?.credential !== credential) return;
  const failedAt = Date.now();
  tokenCache.delete(cacheKey);
  failureCache.set(cacheKey, {
    failedAt,
    error: new AuthenticationError(
      'The configured apiKeyHelper produced credentials that the provider rejected. Check the helper output and provider settings, then try again.'
    ),
  });
  pruneCaches(failedAt);
}

/**
 * Runs the `apiKeyHelper` command and returns its trimmed stdout with an opaque
 * cache identity. Concurrent normal and forced resolutions share work within
 * their generation. A failed normal refresh may use the previous credential
 * for a bounded grace period; forced refreshes never do.
 *
 * Commands run from the user home, never the active repository. Relative
 * paths resolve there; use absolute paths for helpers stored elsewhere.
 * Never logs the token, stdout, or the command itself.
 */
export async function resolveApiKeyHelperCredential({
  command,
  cacheKey: configurationKey,
  ttlMs,
  environment: inputEnvironment,
  signal,
  forceRefresh = false,
  cacheFailure = true,
}: ApiKeyHelperResolutionOptions): Promise<ApiKeyHelperCredential> {
  const environment = { ...inputEnvironment };
  // Repository cwd must not select a relative helper or a Windows executable.
  const cwd = homedir();
  const cacheKey = getApiKeyHelperExecutionKey({
    cacheKey: configurationKey,
    command,
    ttlMs,
    environment,
  });
  if (!forceRefresh) {
    const forced = forcedResolutions.get(cacheKey);
    if (forced && !forced.entry.controller.signal.aborted) {
      forced.failureCaching.enabled ||= cacheFailure;
      return await waitForAbortableInFlight(forced.entry, signal);
    }
  }

  const now = Date.now();
  if (!forceRefresh) {
    const cached = tokenCache.get(cacheKey);
    if (cached && cached.expiresAt > now) return cached.credential;
    const failure = failureCache.get(cacheKey);
    if (failure && now - failure.failedAt < FAILURE_COOLDOWN_MS) {
      if (cached && now < cached.staleUntil) return cached.credential;
      throw failure.error;
    }
  }

  pruneCaches(now);
  const resolutions = forceRefresh ? forcedResolutions : normalResolutions;
  const existing = resolutions.get(cacheKey);
  if (existing && !existing.entry.controller.signal.aborted) {
    const retryJoinedProactiveFailure =
      cacheFailure && !forceRefresh && !existing.failureCaching.enabled;
    if (!retryJoinedProactiveFailure) {
      existing.failureCaching.enabled ||= cacheFailure;
    }
    try {
      return await waitForAbortableInFlight(existing.entry, signal);
    } catch (error) {
      // Joined callers have already waited through the full helper deadline.
      // A later send may retry, but this request must not restart that wait.
      if (
        !retryJoinedProactiveFailure ||
        isAbortError(error) ||
        getAuthCommandFailureReason(error) === AuthCommandFailureReason.TimedOut
      ) {
        throw error;
      }
      if (resolutions.get(cacheKey) === existing) {
        resolutions.delete(cacheKey);
      }
      logWarn(
        '[LLM] Proactive credential resolution failed; retrying for foreground caller'
      );
      return await resolveApiKeyHelperCredential({
        command,
        cacheKey: configurationKey,
        ttlMs,
        environment,
        signal,
        cacheFailure,
      });
    }
  }
  if (existing) resolutions.delete(cacheKey);

  const generation = nextGeneration(cacheKey);
  const failureCaching = { enabled: cacheFailure };
  const entry = startAbortableInFlight(async (resolutionSignal) => {
    try {
      const result = await execShellCommand(command, {
        signal: resolutionSignal,
        environment,
        cwd,
      });
      if (result.exitCode !== 0) {
        // stderr is intentionally omitted: token-minting helpers may print
        // secrets or response bodies, and MetaError metadata reaches telemetry.
        throw new MetaError('apiKeyHelper command failed', {
          failureReason: AuthCommandFailureReason.CommandFailed,
          statusCode: result.exitCode,
        });
      }
      const token = result.stdout.trim();
      if (token.length === 0) {
        throw new MetaError('apiKeyHelper command produced no output', {
          failureReason: AuthCommandFailureReason.NoOutput,
        });
      }
      const credential = { token };
      credentialCacheKeys.set(credential, { configurationKey, cacheKey });
      const credentialGeneration =
        latestCredentialGeneration.get(cacheKey) ?? 0;
      if (generation > credentialGeneration) {
        const expiresAt = Date.now() + ttlMs;
        const staleGraceMs = Math.min(
          Math.max(ttlMs, FAILURE_COOLDOWN_MS),
          15 * 60 * 1000
        );
        tokenCache.set(cacheKey, {
          credential,
          expiresAt,
          staleUntil: expiresAt + staleGraceMs,
          generation,
        });
        latestCredentialGeneration.set(cacheKey, generation);
        failureCache.delete(cacheKey);
      }
      return credential;
    } catch (error) {
      if (isAbortError(error)) throw error;
      const wrapped = toApiKeyHelperError(error);
      const failedAt = Date.now();
      if (
        failureCaching.enabled &&
        latestGeneration.get(cacheKey) === generation
      ) {
        failureCache.set(cacheKey, { failedAt, error: wrapped });
      }
      // The command, its output, and the raw error stay out of these warnings;
      // the bounded reason and the error class are enough to split timeouts
      // from exit failures.
      const failureMetadata = {
        failureReason: wrapped.metadata?.failureReason,
        errorName: extractErrorName(error),
      };
      if (!forceRefresh) {
        const stale = tokenCache.get(cacheKey);
        if (stale && failedAt < stale.staleUntil) {
          logWarn(
            '[LLM] Credential refresh failed; reusing cached credentials',
            failureMetadata
          );
          return stale.credential;
        }
      }
      logWarn('[LLM] Failed to resolve credentials', failureMetadata);
      throw wrapped;
    }
  });

  const resolution = { entry, failureCaching };
  resolutions.set(cacheKey, resolution);
  const clearResolution = (): void => {
    if (resolutions.get(cacheKey) === resolution) {
      resolutions.delete(cacheKey);
    }
    pruneCaches(Date.now());
  };
  entry.promise.then(clearResolution, clearResolution);
  return await waitForAbortableInFlight(entry, signal);
}

/** Resolves the helper token for callers that do not report provider feedback. */
export async function resolveApiKeyHelperToken(
  options: ApiKeyHelperResolutionOptions
): Promise<string> {
  const credential = await resolveApiKeyHelperCredential(options);
  return credential.token;
}

/** Display-only observation shared by provider initialization and helper waits. */
export function trackAuthentication<T>(
  pending: Promise<T>,
  onChange: StreamingCallbacks['onAuthenticationChange']
): Promise<T> {
  if (!onChange) return pending;
  let shown = false;
  const notify = (isAuthenticating: boolean): void => {
    try {
      onChange(isAuthenticating);
    } catch (error) {
      logWarn('[LLM] Authentication progress callback failed', {
        errorName: error instanceof Error ? error.name : 'Unknown',
      });
    }
  };
  const timer = setTimeout(() => {
    shown = true;
    notify(true);
  }, AUTHENTICATION_PROGRESS_DELAY_MS);
  return pending.finally(() => {
    clearTimeout(timer);
    if (shown) notify(false);
  });
}

/** The host supplies the request-scoped lookup; this owner handles its lifecycle. */
export async function resolveApiKeyHelperCredentialForRequest(
  resolve: (signal: AbortSignal) => Promise<ApiKeyHelperCredential>,
  {
    abortControllerRef,
    applyPendingAbort,
    onChange,
  }: {
    abortControllerRef: { current: AbortController | null };
    applyPendingAbort: (controller: AbortController) => void;
    onChange: StreamingCallbacks['onAuthenticationChange'];
  }
): Promise<ApiKeyHelperCredential> {
  const controller = new AbortController();
  abortControllerRef.current = controller;
  applyPendingAbort(controller);
  try {
    const credential = await trackAuthentication(
      resolve(controller.signal),
      onChange
    );
    controller.signal.throwIfAborted();
    return credential;
  } finally {
    if (abortControllerRef.current === controller)
      abortControllerRef.current = null;
  }
}
