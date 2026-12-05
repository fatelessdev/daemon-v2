import { z } from 'zod';

import { ModelProviderCredentialLeaseResponseSchema } from '@factory/common/api/backend';
import {
  MODEL_PROVIDER_REAUTHORIZATION_REQUIRED_ERROR_TYPE,
  MODEL_PROVIDER_UNAVAILABLE_ERROR_TYPE,
} from '@factory/common/integrations';
import { logWarn } from '@factory/logging';
import { FetchError, MetaError } from '@factory/logging/errors';
import { isAbortError } from '@factory/utils/function';

import {
  startAbortableInFlight,
  waitForAbortableInFlight,
} from '../../client/abortableInFlight';
import { LEASED_CREDENTIAL_EXPIRY_SKEW_MS } from './constants';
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

/** The backend's refusal of this person, as opposed to a transient failure. */
function getLeaseRefusal(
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
    case 429:
      return {
        reason: LeasedCredentialFailureReason.LeaseFailed,
        message: `Too many ${label} credential requests. Try again later.`,
      };
    default:
      return undefined;
  }
}

function toLeaseError(
  error: unknown,
  credentialSource: CustomModelCredentialSource
): unknown {
  if (isAbortError(error) || error instanceof LeasedCredentialError) {
    return error;
  }
  const statusCode =
    error instanceof FetchError ? error.response.status : undefined;
  const mapped = getLeaseRefusal(error, credentialSource);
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
    const cached = this.cached;
    const sameScope = cached?.scope === scope;
    if (
      !forceRefresh &&
      sameScope &&
      this.now() < cached.expiresAt - LEASED_CREDENTIAL_EXPIRY_SKEW_MS
    ) {
      return toLeasedCredential(cached);
    }
    // The backend serves its stored token until close to expiry, so a forced
    // refresh must name the token it replaces or it would get the same one.
    const rejected = forceRefresh
      ? (rejectedAccessToken ?? (sameScope ? cached.accessToken : undefined))
      : undefined;
    // A forced refresh joins only a lease that excludes the same token; any
    // other lease in flight may still return it.
    const existing = this.inFlight;
    const flight =
      existing?.scope === scope &&
      !existing.entry.controller.signal.aborted &&
      (!forceRefresh || existing.rejectedAccessToken === rejected)
        ? existing
        : this.startLease({ scope, request }, rejected);
    const leased = await waitForAbortableInFlight(flight.entry, signal);
    return toLeasedCredential(leased);
  }

  invalidate(): void {
    this.cached = undefined;
    this.inFlight = undefined;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private startLease(
    { scope, request }: ResolvedLease,
    rejectedAccessToken: string | undefined
  ): LeaseFlight {
    const { credentialSource } = this.options;
    const entry = startAbortableInFlight(async (signal) => {
      let body: unknown;
      try {
        body = await request(signal, { rejectedAccessToken });
      } catch (error) {
        // The backend refused this person, so a token cached before the
        // refusal must not be reused on the next turn.
        if (
          getLeaseRefusal(error, credentialSource) &&
          this.inFlight?.entry === entry
        ) {
          this.cached = undefined;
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
      if (this.inFlight?.entry === entry) this.cached = token;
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
