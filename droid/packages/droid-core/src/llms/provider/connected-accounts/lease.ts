import { z } from 'zod';

import { ModelProviderCredentialLeaseResponseSchema } from '@factory/common/api/backend';
import {
  MODEL_PROVIDER_REAUTHORIZATION_REQUIRED_ERROR_TYPE,
  MODEL_PROVIDER_UNAVAILABLE_ERROR_TYPE,
} from '@factory/common/integrations';
import { logWarn } from '@factory/logging';
import { FetchError, MetaError } from '@factory/logging/errors';
import { parseStrictRetryAfterMs } from '@factory/utils/connectors';
import { isAbortError } from '@factory/utils/function';

import {
  startAbortableInFlight,
  waitForAbortableInFlight,
} from '../../client/abortableInFlight';
import {
  LEASED_CREDENTIAL_EXPIRY_SKEW_MS,
  LEASED_CREDENTIAL_RATE_LIMIT_DEFAULT_COOLDOWN_MS,
  LEASED_CREDENTIAL_RATE_LIMIT_MAX_COOLDOWN_MS,
  LEASED_CREDENTIAL_RATE_LIMIT_MIN_COOLDOWN_MS,
  LEASED_CREDENTIAL_STALE_FALLBACK_MARGIN_MS,
} from './constants';
import { LeasedCredentialFailureReason } from './enums';
import { LeasedCredentialError } from './errors';
import { getCredentialSourceLabel } from './utils';

import type {
  AbortableInFlight,
  LeasedCredential,
  LeasedCredentialRequest,
  LeasedCredentialSource,
} from '../../client/types';
import type { CustomModelCredentialSource } from '@factory/droid-sdk-core/protocol/settings';

interface LeaseRefusal {
  reason: LeasedCredentialFailureReason;
  message: string;
}

const ErrorTypeBodySchema = z.object({
  metadata: z.object({ errorType: z.string() }),
});

/**
 * The backend names a dead grant (409) or an organization that cannot use
 * the provider (404) only through the body's `metadata.errorType`; its
 * `detail` is diagnostic text, not user copy.
 */
function getErrorType(
  error: FetchError,
  credentialSource: CustomModelCredentialSource
): string | undefined {
  const body = error.metadata?.errorMessage;
  if (typeof body !== 'string') return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch (parseError) {
    logWarn('[LLM] Unparseable leased credential refusal body', {
      providerType: credentialSource,
      cause: parseError,
    });
    return undefined;
  }
  return ErrorTypeBodySchema.safeParse(parsed).data?.metadata.errorType;
}

/**
 * The backend's permanent account refusal of this person (403/404/409 dead
 * grant), as opposed to transient failures and 429 rate limits.
 */
function getAccountRefusal(
  error: unknown,
  credentialSource: CustomModelCredentialSource
): LeaseRefusal | undefined {
  if (!(error instanceof FetchError)) return undefined;
  const label = getCredentialSourceLabel(credentialSource);
  const unavailable: LeaseRefusal = {
    reason: LeasedCredentialFailureReason.Unavailable,
    message: `Your ${label} account cannot be used here. Your organization may have turned it off, or this session cannot use it.`,
  };
  switch (error.response.status) {
    case 403:
      return unavailable;
    case 404:
      return getErrorType(error, credentialSource) ===
        MODEL_PROVIDER_UNAVAILABLE_ERROR_TYPE
        ? unavailable
        : {
            reason: LeasedCredentialFailureReason.NotConnected,
            message: `${label} is not connected to your Factory account. Connect ${label} in Settings > General.`,
          };
    case 409:
      return getErrorType(error, credentialSource) ===
        MODEL_PROVIDER_REAUTHORIZATION_REQUIRED_ERROR_TYPE
        ? {
            reason: LeasedCredentialFailureReason.ReconnectRequired,
            message: `Your ${label} connection has expired. Reconnect ${label} in Settings > General.`,
          }
        : undefined;
    default:
      return undefined;
  }
}

function isLeaseAuthDenialError(error: unknown): error is FetchError {
  return error instanceof FetchError && error.response.status === 401;
}

function isLeaseRateLimitError(error: unknown): error is FetchError {
  return error instanceof FetchError && error.response.status === 429;
}

function parseRateLimitCooldownMs(error: FetchError, nowMs: number): number {
  const parsedMs = parseStrictRetryAfterMs(
    error.response.headers.get('retry-after'),
    nowMs
  );
  if (parsedMs === undefined) {
    return LEASED_CREDENTIAL_RATE_LIMIT_DEFAULT_COOLDOWN_MS;
  }
  return Math.min(
    LEASED_CREDENTIAL_RATE_LIMIT_MAX_COOLDOWN_MS,
    Math.max(LEASED_CREDENTIAL_RATE_LIMIT_MIN_COOLDOWN_MS, parsedMs)
  );
}

function createRateLimitError(
  credentialSource: CustomModelCredentialSource,
  cause?: unknown
): LeasedCredentialError {
  const label = getCredentialSourceLabel(credentialSource);
  return new LeasedCredentialError(
    credentialSource,
    LeasedCredentialFailureReason.LeaseFailed,
    `Too many ${label} credential requests. Try again later.`,
    { ...(cause === undefined ? {} : { cause }), statusCode: 429 }
  );
}

function toLeaseError(
  error: unknown,
  credentialSource: CustomModelCredentialSource
): unknown {
  if (isAbortError(error) || error instanceof LeasedCredentialError) {
    return error;
  }
  if (isLeaseRateLimitError(error)) {
    return createRateLimitError(credentialSource, error);
  }
  const statusCode =
    error instanceof FetchError ? error.response.status : undefined;
  const mapped = getAccountRefusal(error, credentialSource);
  if (mapped) {
    return new LeasedCredentialError(
      credentialSource,
      mapped.reason,
      mapped.message,
      { cause: error, statusCode }
    );
  }
  return new LeasedCredentialError(
    credentialSource,
    LeasedCredentialFailureReason.LeaseFailed,
    `Factory could not provide a credential for ${getCredentialSourceLabel(credentialSource)}. Try again in a moment.`,
    { cause: error, ...(statusCode === undefined ? {} : { statusCode }) }
  );
}

interface LeaseRequestOptions {
  /** A token the provider rejected, which the backend must not hand back. */
  rejectedAccessToken?: string;
}

interface ResolvedLease {
  /** Identity the lease is valid for; a change discards the cached token. */
  scope: string;
  /** Resolves the raw lease response body; non-2xx must reject with a `FetchError`. */
  request: (
    signal: AbortSignal,
    options: LeaseRequestOptions
  ) => Promise<unknown>;
}

interface LeasedCredentialCacheOptions {
  /** The connected account whose tokens this cache holds. */
  credentialSource: CustomModelCredentialSource;
  /**
   * Snapshots the caller's identity once, so the request leases for exactly
   * the identity the token is cached under.
   */
  resolveLease: () => Promise<ResolvedLease>;
  now?: () => number;
}

interface LeasedToken extends LeasedCredential {
  scope: string;
  expiresAt: number;
}

function toLeasedCredential({
  accessToken,
  team,
}: LeasedToken): LeasedCredential {
  return team === undefined ? { accessToken } : { accessToken, team };
}

interface LeaseFlight {
  scope: string;
  rejectedAccessToken: string | undefined;
  entry: AbortableInFlight<LeasedToken>;
}

/**
 * In-memory cache in front of the backend's credential lease for one
 * connected account. Tokens live only in process memory, are reused until
 * shortly before they expire, and concurrent callers share one lease request.
 * Each token is bound to the scope (Factory identity and organization) it was
 * leased for, so switching organizations in a long-lived process never reuses
 * another organization's token.
 */
export class LeasedCredentialCache implements LeasedCredentialSource {
  private readonly options: LeasedCredentialCacheOptions;

  private cached: LeasedToken | undefined;

  private inFlight: LeaseFlight | undefined;

  private rateLimited: { scope: string; until: number } | undefined;

  private activeScope: string | undefined;

  /**
   * Monotonic counter bumped on explicit token invalidation so detached
   * pre-invalidation flights cannot repopulate cached tokens or cooldowns.
   */
  private invalidationEpoch = 0;

  constructor(options: LeasedCredentialCacheOptions) {
    this.options = options;
  }

  async getAccessToken(request?: LeasedCredentialRequest): Promise<string> {
    return (await this.getCredential(request)).accessToken;
  }

  async getCredential({
    forceRefresh = false,
    rejectedAccessToken,
    signal,
  }: LeasedCredentialRequest = {}): Promise<LeasedCredential> {
    signal?.throwIfAborted();
    const { scope, request } = await this.options.resolveLease();
    signal?.throwIfAborted();
    if (this.activeScope !== scope) {
      this.activeScope = scope;
      if (this.rateLimited && this.rateLimited.scope !== scope) {
        this.rateLimited = undefined;
      }
    }
    const now = this.now();
    const cached = this.cached;
    const sameScope = cached?.scope === scope;
    if (
      !forceRefresh &&
      sameScope &&
      now < cached.expiresAt - LEASED_CREDENTIAL_EXPIRY_SKEW_MS
    ) {
      return toLeasedCredential(cached);
    }
    // The backend serves its stored token until close to expiry, so a forced
    // refresh must name the token it replaces or it would get the same one.
    // Evict only the matching rejected token immediately so a failed or
    // rate-limited forced refresh cannot leave a provider-rejected credential
    // cached for subsequent ordinary lookups while keeping any newer token.
    const rejected = forceRefresh
      ? (rejectedAccessToken ?? (sameScope ? cached.accessToken : undefined))
      : undefined;
    if (
      rejected !== undefined &&
      sameScope &&
      cached.accessToken === rejected
    ) {
      this.cached = undefined;
    }
    if (this.rateLimited?.scope === scope && now < this.rateLimited.until) {
      const reusable = !forceRefresh
        ? this.getReusableCached(scope)
        : undefined;
      if (reusable) {
        return toLeasedCredential(reusable);
      }
      throw createRateLimitError(this.options.credentialSource);
    }
    // A forced refresh joins only a lease that excludes the same token; any
    // other lease in flight may still return it.
    const existing = this.inFlight;
    const flight =
      existing?.scope === scope &&
      !existing.entry.controller.signal.aborted &&
      (!forceRefresh || existing.rejectedAccessToken === rejected)
        ? existing
        : this.startLease({ scope, request }, rejected);
    try {
      const leased = await waitForAbortableInFlight(flight.entry, signal);
      return toLeasedCredential(leased);
    } catch (error) {
      // A proactive refresh inside the expiry skew window should not fail a
      // turn on a transient backend error or 429 when we still hold a genuinely
      // unexpired token for this scope. Factory 401 denials are terminal auth
      // rejections and must never fall back to a cached credential.
      if (
        !forceRefresh &&
        !isAbortError(error) &&
        error instanceof LeasedCredentialError &&
        error.reason === LeasedCredentialFailureReason.LeaseFailed &&
        error.metadata?.statusCode !== 401
      ) {
        const reusable = this.getReusableCached(scope);
        if (reusable) {
          logWarn(
            '[LLM] Leased credential refresh failed transiently; reusing unexpired token',
            {
              providerType: this.options.credentialSource,
              statusCode: error.metadata?.statusCode,
            }
          );
          return toLeasedCredential(reusable);
        }
      }
      throw error;
    }
  }

  /**
   * Discards the cached provider token and detaches any in-flight lease.
   * Preserves any active same-scope Factory 429 cooldown because rejecting a
   * provider credential does not reset the Factory lease rate limit.
   */
  invalidate(): void {
    this.cached = undefined;
    this.inFlight = undefined;
    this.invalidationEpoch += 1;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private getReusableCached(scope: string): LeasedToken | undefined {
    const cached = this.cached;
    if (!cached || cached.scope !== scope) return undefined;
    if (
      this.now() >=
      cached.expiresAt - LEASED_CREDENTIAL_STALE_FALLBACK_MARGIN_MS
    ) {
      return undefined;
    }
    return cached;
  }

  private startLease(
    { scope, request }: ResolvedLease,
    rejectedAccessToken: string | undefined
  ): LeaseFlight {
    const { credentialSource } = this.options;
    const startedEpoch = this.invalidationEpoch;
    const entry = startAbortableInFlight(async (signal) => {
      let body: unknown;
      try {
        body = await request(signal, { rejectedAccessToken });
      } catch (error) {
        if (this.invalidationEpoch === startedEpoch) {
          if (isLeaseRateLimitError(error) && this.activeScope === scope) {
            const now = this.now();
            const until = now + parseRateLimitCooldownMs(error, now);
            if (
              !this.rateLimited ||
              this.rateLimited.scope !== scope ||
              until > this.rateLimited.until
            ) {
              this.rateLimited = { scope, until };
            }
          } else if (
            this.inFlight?.entry === entry &&
            (isLeaseAuthDenialError(error) ||
              getAccountRefusal(error, credentialSource))
          ) {
            // Factory denied auth (401) or permanently refused this account
            // (403/404/409), so any cached token for this scope must not be
            // reused on the next turn.
            if (this.cached?.scope === scope) {
              this.cached = undefined;
            }
            if (this.rateLimited?.scope === scope) {
              this.rateLimited = undefined;
            }
          }
        }
        throw toLeaseError(error, credentialSource);
      }
      const parsed = ModelProviderCredentialLeaseResponseSchema.safeParse(body);
      if (!parsed.success) {
        throw toLeaseError(
          new MetaError('Invalid leased credential response', {
            providerType: credentialSource,
          }),
          credentialSource
        );
      }
      const token: LeasedToken = {
        scope,
        accessToken: parsed.data.accessToken,
        expiresAt: parsed.data.expiresAt,
        ...(parsed.data.team === undefined ? {} : { team: parsed.data.team }),
      };
      // An invalidation while this lease was in flight detached it, so its
      // token must not repopulate the cache.
      if (
        this.inFlight?.entry === entry &&
        this.invalidationEpoch === startedEpoch
      ) {
        this.cached = token;
        if (this.rateLimited?.scope === scope) {
          this.rateLimited = undefined;
        }
      }
      return token;
    });
    const flight: LeaseFlight = { scope, rejectedAccessToken, entry };
    this.inFlight = flight;
    const clear = (): void => {
      if (this.inFlight === flight) this.inFlight = undefined;
    };
    entry.promise.then(clear, clear);
    return flight;
  }
}
