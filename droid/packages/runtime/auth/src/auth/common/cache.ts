/**
 * Unified user cache.
 *
 * Caches user info from both WorkOS JWT and API key auth.
 * Cache is keyed by token hash to auto-invalidate on token change.
 */

import { createHash } from 'crypto';

import { decodeJwt, errors as joseErrors } from 'jose';

import { FactoryRegion, InferenceRegion } from '@factory/common/shared';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { resolveIdentityInferenceRegion } from '@factory/utils/organization/compliance/utils';

import { AIRGAPPED_USER } from './constants';
import { resolveCliApiBaseUrl } from './resolveCliApiBaseUrl';
import { fetchWhoami } from './whoami';
import { WorkOSJwtPayloadSchema } from '../../credentials/schemas';
import { TokenSourceType } from '../../storage/common/enums';
import {
  commitWhoamiIdentity,
  getActiveOrganizationId,
  getPersistedWhoami,
  isSameWhoamiIdentity,
  pickWhoamiIdentity,
} from '../active-organization';
import { verifyApiKey } from '../api-key/verify';
import { assertFactoryAuth, getCustomerPremOrigin } from '../prem/config';
import { getFreshTokenWithSource } from '../source';

import type {
  AuthedUserProfile,
  IdentityAnswer,
  IdentityRequest,
  RuntimeAuthConfig,
} from './types';
import type {
  TokenWithSource,
  WhoamiIdentity,
  WorkOSUserInfo,
} from '../../storage/common/types';

// Unified cache
interface UserCache {
  tokenHash: string;
  authedUser: AuthedUserProfile;
  workosUser: WorkOSUserInfo | null; // null for API key auth
}

let cache: UserCache | null = null;
let cacheEpoch = 0;
/**
 * Aborts when the current epoch ends, so identity work started for an epoch
 * (including the part requests a startup bootstrap sent beside its whoami)
 * stops with it.
 */
let epochEnded = new AbortController();

function isCurrentEpoch(epoch: number): boolean {
  return cacheEpoch === epoch;
}

function advanceEpoch(): { epoch: number; signal: AbortSignal } {
  epochEnded.abort(new MetaError('Auth cache epoch ended'));
  epochEnded = new AbortController();
  cacheEpoch += 1;
  return { epoch: cacheEpoch, signal: epochEnded.signal };
}

/**
 * In-flight cache populate, keyed by token hash. Concurrent callers must
 * await the same populate instead of racing ahead on the partial cache
 * entry (published early for sync readers): a caller that reads
 * `region: undefined` mid-populate resolves the default host, which the
 * backend 451s for region-pinned orgs.
 */
let inflightPopulate: {
  tokenHash: string;
  promise: Promise<UserCache | null>;
} | null = null;

/**
 * Negative cache for a failed populate, keyed by token hash. Without it,
 * every caller re-runs the full (whoami-bounded) populate against an
 * unreachable endpoint, so serial startup consumers turn one 10s attempt
 * into an unbounded aggregate. Within the window, callers get the same
 * `null` a fresh failure would produce and take their unauthenticated
 * path immediately; the next attempt after the window (or after logout /
 * token rotation) retries for real.
 */
const FAILED_POPULATE_RETRY_MS = 30_000;

let failedPopulate: { tokenHash: string; failedAt: number } | null = null;

/** How populates ask who a credential is unless their caller passes another. */
let identityRequest: IdentityRequest = fetchWhoami;

/** The newest whoami answer a populate received, scoped to its epoch. */
let identityAnswer: { epoch: number; answer: IdentityAnswer } | null = null;

function recordingAnswers(
  request: IdentityRequest,
  epoch: number
): IdentityRequest {
  return async (params) => {
    const result = await request(params);
    if (result.ok && isCurrentEpoch(epoch)) {
      identityAnswer = {
        epoch,
        answer: {
          activeOrganizationId: params.activeOrganizationId,
          whoami: result.data,
        },
      };
    }
    return result;
  };
}

/** The whoami answer behind the current identity, once one has landed. */
export function getIdentityAnswer(): IdentityAnswer | undefined {
  return identityAnswer && isCurrentEpoch(identityAnswer.epoch)
    ? identityAnswer.answer
    : undefined;
}

/** The account a WorkOS JWT names; undefined for any other credential. */
function readJwtSubject(credential: string): string | undefined {
  try {
    return WorkOSJwtPayloadSchema.safeParse(decodeJwt(credential)).data?.sub;
  } catch (error) {
    // Not a JWT, such as an API key.
    if (error instanceof joseErrors.JWTInvalid) return undefined;
    throw error;
  }
}

/**
 * Answers identity requests about `answer`'s organization from `answer`
 * instead of the backend. For a process finishing work another process
 * handed it: that process already had this question answered. Only a
 * credential that itself names `answer`'s account, a WorkOS JWT, is
 * answered; the answer cannot vouch for whose any other credential, such
 * as an API key, is.
 */
export function answerIdentityFrom(answer: IdentityAnswer): void {
  identityRequest = (params) =>
    params.activeOrganizationId === answer.activeOrganizationId &&
    readJwtSubject(params.credential) === answer.whoami.userId
      ? Promise.resolve({ ok: true, data: answer.whoami })
      : fetchWhoami(params);
}

/**
 * Hash the token for cache keying. A prefix-based approach doesn't work because
 * JWTs share identical base64-encoded headers (e.g. {"alg":"RS256","typ":"JWT"})
 * so the first N characters are the same across all tokens from the same issuer.
 */
function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Decode WorkOS user info from JWT.
 */
function decodeWorkOSUserFromJwt(token: string): {
  authedUser: AuthedUserProfile;
  workosUser: WorkOSUserInfo;
} | null {
  try {
    const decoded = decodeJwt(token);
    const result = WorkOSJwtPayloadSchema.safeParse(decoded);

    if (!result.success) {
      logWarn('Invalid JWT payload structure', {
        error: new Error(result.error.message),
      });
      return null;
    }

    const payload = result.data;
    const now = new Date().toISOString();
    // Prefer external_org_id (our Firestore ID), fall back to org_id (WorkOS ID) for legacy tokens
    const orgId = payload.external_org_id ?? payload.org_id;

    return {
      authedUser: {
        userId: payload.sub,
        email: payload.email,
        orgId,
      },
      workosUser: {
        id: payload.sub,
        email: payload.email,
        firstName: payload.first_name,
        lastName: payload.last_name,
        emailVerified: payload.email_verified ?? false,
        profilePictureUrl: payload.profile_picture_url ?? null,
        organizationId: orgId ?? null,
        role: payload.role ?? null,
        createdAt: payload.created_at ?? now,
        updatedAt: payload.updated_at ?? now,
      },
    };
  } catch (error) {
    logWarn('Failed to decode JWT', { error });
    return null;
  }
}

/**
 * Fetch user info from Factory API for API key auth.
 */
async function fetchUserFromApi(
  token: string,
  config: RuntimeAuthConfig,
  request: IdentityRequest,
  signal: AbortSignal
): Promise<AuthedUserProfile | null> {
  try {
    return await verifyApiKey(token, config, { request, signal });
  } catch (error) {
    logWarn('Failed to fetch user from API', { error });
    return null;
  }
}

/**
 * Discriminates "whoami answered" (authoritative, including "org has no
 * region") from "whoami failed" (network/HTTP error) so callers keep a
 * seeded identity on failure instead of clobbering it.
 */
type WhoamiResolveResult =
  | {
      resolved: true;
      identity: WhoamiIdentity;
      requestedOrganizationId: string | null;
      resolvedOrganizationId: string;
    }
  | { resolved: false };

/** The active organization, or `null` when reading it failed. */
type ActiveOrganizationLookup = { id: string | null } | null;

/**
 * A failed read is logged and leaves whoami unresolved, the same best-effort
 * outcome as a failed whoami request, so the populate still settles on the
 * decoded identity instead of rejecting after publishing it.
 */
async function lookupActiveOrganization(
  config: RuntimeAuthConfig
): Promise<ActiveOrganizationLookup> {
  try {
    return { id: await getActiveOrganizationId(config) };
  } catch (error) {
    logWarn('[region] Failed to read the active organization', {
      cause: error,
    });
    return null;
  }
}

/**
 * Best-effort GET /api/cli/whoami for the org's routing identity.
 *
 * Used for the WorkOS path because the JWT does not carry a region claim.
 * Errors are logged and swallowed; on failure callers keep the current pin
 * (persisted seed or undefined) until token rotation or cache invalidation.
 */
async function resolveWhoami(
  token: string,
  config: RuntimeAuthConfig,
  request: IdentityRequest,
  signal: AbortSignal,
  activeOrganization: ActiveOrganizationLookup
): Promise<WhoamiResolveResult> {
  if (config.airgapEnabled || activeOrganization === null) {
    return { resolved: false };
  }
  const activeOrganizationId = activeOrganization.id;
  try {
    const baseUrl = resolveCliApiBaseUrl(
      config,
      cache?.authedUser.region ?? FactoryRegion.Global
    );
    const result = await request({
      baseUrl,
      credential: token,
      activeOrganizationId: activeOrganizationId ?? undefined,
      signal,
    });
    if (!result.ok) {
      logWarn('[region] whoami returned non-OK while populating region', {
        statusCode: result.status,
      });
      return { resolved: false };
    }
    const { data } = result;
    return {
      resolved: true,
      identity: pickWhoamiIdentity(data),
      requestedOrganizationId: activeOrganizationId,
      resolvedOrganizationId: data.orgId,
    };
  } catch (error) {
    logWarn('[region] Failed to populate region from whoami', {
      cause: error,
    });
    return { resolved: false };
  }
}

function logResolvedRegion(
  region: FactoryRegion,
  config: RuntimeAuthConfig
): void {
  logInfo('[region] Resolved residency region', {
    region,
    baseUrl: resolveCliApiBaseUrl(config, region),
  });
}

/**
 * Apply an authoritative whoami answer to the cache entry it was fetched
 * for and persist it. Applied even when fields are undefined so a stale
 * persisted seed cannot outlive an org losing its region or Prem host.
 */
async function applyWhoami(
  result: WhoamiResolveResult,
  accessToken: string,
  tokenHash: string,
  epoch: number,
  config: RuntimeAuthConfig
): Promise<void> {
  if (!result.resolved || !isCurrentEpoch(epoch)) return;

  const accepted = await commitWhoamiIdentity(
    {
      accessToken,
      requestedOrganizationId: result.requestedOrganizationId,
      resolvedOrganizationId: result.resolvedOrganizationId,
      identity: result.identity,
    },
    () => isCurrentEpoch(epoch),
    config
  );
  if (!accepted || !isCurrentEpoch(epoch)) return;

  const current = cache;
  if (!current || current.tokenHash !== tokenHash) return;
  cache = {
    ...current,
    authedUser: { ...current.authedUser, ...result.identity },
  };
  if (result.identity.region) {
    logResolvedRegion(result.identity.region, config);
  }
}

/**
 * Re-resolve whoami behind a process that already routes by the persisted
 * seed. The backend refuses (451) any data request that reaches a regional
 * host other than the org's own, so a drifted seed costs failed startup
 * requests, never misrouted data; the corrected identity takes over for
 * everything after this settles.
 */
async function reconcileWhoami(
  token: string,
  tokenHash: string,
  epoch: number,
  seeded: WhoamiIdentity,
  config: RuntimeAuthConfig,
  request: IdentityRequest,
  signal: AbortSignal,
  activeOrganization: ActiveOrganizationLookup
): Promise<void> {
  const result = await resolveWhoami(
    token,
    config,
    request,
    signal,
    activeOrganization
  );
  if (result.resolved && !isSameWhoamiIdentity(seeded, result.identity)) {
    logWarn('[region] Persisted whoami identity drifted from whoami', {
      before: seeded,
      after: result.identity,
    });
  }
  await applyWhoami(result, token, tokenHash, epoch, config);
}

async function populateUserCache(
  tokenWithSource: TokenWithSource,
  tokenHash: string,
  epoch: number,
  config: RuntimeAuthConfig,
  request: IdentityRequest,
  signal: AbortSignal
): Promise<UserCache | null> {
  const { token, type } = tokenWithSource;

  // Populate cache based on auth type
  if (type === TokenSourceType.WorkOS) {
    // JWT auth - decode locally. The JWT carries no region claim, so whoami
    // is the authority for routing. If the initial resolution fails, retain
    // the persisted pin until token rotation or cache invalidation.
    const decoded = decodeWorkOSUserFromJwt(token);
    if (!decoded) return null;

    cache = {
      tokenHash,
      authedUser: decoded.authedUser,
      workosUser: decoded.workosUser,
    };

    // The active organization is read here, ahead of either branch, so the
    // identity request below is issued before this populate settles: a root
    // that passed `request` learns from the settlement alone whether its
    // request exists, seeded or not.
    const [persisted, activeOrganization] = await Promise.all([
      getPersistedWhoami(config),
      lookupActiveOrganization(config),
    ]);
    if (!isCurrentEpoch(epoch)) return null;
    if (persisted && cache && cache.tokenHash === tokenHash) {
      // The pin is the last authoritative answer for this org (login and org
      // switch clear it), so callers route by it now and whoami re-resolves
      // off the critical path instead of serializing every first request
      // behind its round trip.
      cache = {
        ...cache,
        authedUser: { ...cache.authedUser, ...persisted },
      };
      logInfo('[region] Seeded whoami identity from credentials', {
        region: persisted.region,
      });
      void reconcileWhoami(
        token,
        tokenHash,
        epoch,
        persisted,
        config,
        request,
        signal,
        activeOrganization
      ).catch((error) => {
        logWarn('[region] Background whoami reconcile failed', {
          cause: error,
        });
      });
    } else {
      // No pin: the first requests must wait for whoami, or a region-pinned
      // org's startup requests would resolve the default host.
      await applyWhoami(
        await resolveWhoami(token, config, request, signal, activeOrganization),
        token,
        tokenHash,
        epoch,
        config
      );
    }
  } else {
    // API key - fetch from API. verifyApiKey hits /whoami, so the identity is
    // already threaded through into AuthedUserProfile.
    const authedUser = await fetchUserFromApi(token, config, request, signal);
    if (!authedUser || !isCurrentEpoch(epoch)) return null;

    cache = {
      tokenHash,
      authedUser,
      workosUser: null, // Full user info not available for API keys
    };

    if (authedUser.region !== undefined) {
      logResolvedRegion(authedUser.region, config);
    }
  }

  // The entry may have been replaced (token rotation, logout) while async
  // work above was in flight; resolving with another token's entry would
  // hand the caller the wrong user/region.
  return isCurrentEpoch(epoch) && cache?.tokenHash === tokenHash ? cache : null;
}

/**
 * Get cached user for the given token, or populate cache if needed.
 *
 * `config` is required so the WorkOS branch can always run the eager
 * whoami populate. Without it, a first call from `getWorkOSUser`-style
 * paths would warm the cache with `region: undefined`, and the
 * tokenHash fast-path would then short-circuit later callers that DO
 * have config, permanently routing the session to the default host.
 *
 * `request` is how the populate asks the backend for the identity; a startup
 * root passes one that sends the whoami in parallel with the standalone
 * requests for the remote answers its other owners need. A populate this call starts issues
 * `request` before the returned promise settles, or settles having needed no
 * backend answer of its own (an undecodable JWT, an unreadable active
 * organization, an API key the installed identity source vouches for);
 * callers that attach to an in-flight populate, a warm entry, the airgap
 * identity, or the failure cooldown issue no request at all.
 */
export async function getCachedUser(
  tokenWithSource: TokenWithSource,
  config: RuntimeAuthConfig,
  request: IdentityRequest = identityRequest
): Promise<UserCache | null> {
  const { token, type } = tokenWithSource;
  if (type !== TokenSourceType.ApiKey) assertFactoryAuth(config);
  const origin =
    type === TokenSourceType.ApiKey ? getCustomerPremOrigin(config) : undefined;
  const tokenHash = hashToken(
    type === TokenSourceType.ApiKey
      ? JSON.stringify([
          origin ? 'customer-prem' : 'factory',
          origin ?? config.apiBaseUrl,
          token,
        ])
      : token
  );

  // Attach to an in-flight populate for the same token BEFORE the cache
  // fast-path: the populate publishes a partial entry (region pending)
  // early, and returning it here would re-open the wrong-host race this
  // dedupe exists to close.
  if (inflightPopulate && inflightPopulate.tokenHash === tokenHash) {
    return inflightPopulate.promise;
  }

  // Return cached if token hasn't changed
  if (cache && cache.tokenHash === tokenHash) {
    return cache;
  }

  if (config.airgapEnabled) {
    cache = {
      tokenHash,
      authedUser: AIRGAPPED_USER,
      workosUser: null,
    };
    return cache;
  }

  if (
    failedPopulate &&
    failedPopulate.tokenHash === tokenHash &&
    Date.now() - failedPopulate.failedAt < FAILED_POPULATE_RETRY_MS
  ) {
    return null;
  }

  const { epoch, signal } = advanceEpoch();
  cache = null;
  const promise = populateUserCache(
    tokenWithSource,
    tokenHash,
    epoch,
    config,
    recordingAnswers(request, epoch),
    signal
  );
  inflightPopulate = { tokenHash, promise };
  try {
    const populated = await promise;
    if (isCurrentEpoch(epoch)) {
      failedPopulate = populated ? null : { tokenHash, failedAt: Date.now() };
    }
    return populated;
  } finally {
    if (inflightPopulate && inflightPopulate.promise === promise) {
      inflightPopulate = null;
    }
  }
}

/**
 * Clear the user cache.
 */
export function clearUserCache(): void {
  advanceEpoch();
  cache = null;
  // Detach from any in-flight populate so post-logout callers start a
  // fresh one instead of receiving the doomed populate's result.
  inflightPopulate = null;
  failedPopulate = null;
}

/**
 * Sync read of the pinned residency region for the currently-authed user.
 *
 * Returns whatever `getCachedUser`'s populate path (eager whoami for
 * WorkOS, verifyApiKey for API key) wrote into the cache. Defaults to
 * `FactoryRegion.Global` if nothing has resolved yet or the org has no
 * region pinned. Use this in sync contexts (LLM SDK construction,
 * telemetry tagging) that can't await `getRegion(config)`.
 */
export function getCachedRegion(): FactoryRegion {
  return cache?.authedUser.region ?? FactoryRegion.Global;
}

/**
 * Sync read of the inference region model calls for the currently-authed
 * user must be served from. The backend's whoami answer is authoritative
 * (it knows the org's US-only pin); until it lands, or against a backend
 * that predates the field, derive from the residency region: an EU-pinned
 * organization infers in the EU, everything else globally. Use this, not
 * `getCachedRegion()`, for model availability and provider routing.
 */
export function getCachedInferenceRegion(): InferenceRegion {
  return resolveIdentityInferenceRegion(cache?.authedUser);
}

/** Returns only the V2 direct hint, never the legacy host or deployment flag. */
export function getCachedPremBaseHost(): string | undefined {
  return cache?.authedUser.premBaseHostV2;
}

/** Whether initial auth population has settled; a missing direct hint then uses global. */
export function isUserCacheReady(): boolean {
  return cache !== null && inflightPopulate === null;
}

/**
 * Sync read of the enterprise entitlement flag for the currently-authed user.
 *
 * Returns whatever `getCachedUser`'s populate path (eager whoami for
 * WorkOS, verifyApiKey for API key) wrote into the cache. Defaults to
 * `false` when nothing has resolved yet. Used by the logging layer to
 * gate enterprise-only content redaction.
 */
export function getCachedIsEnterprise(): boolean {
  return cache?.authedUser.isEnterprise ?? false;
}

/** Entitlement decisions must distinguish an explicit false from missing identity data. */
export function getCachedEnterpriseStatus(): boolean | undefined {
  return isUserCacheReady() ? cache?.authedUser.isEnterprise : undefined;
}

/**
 * Sync read of the authenticated principal kind. Undefined means the whoami
 * response predated principal-kind support or the auth cache is still cold.
 */
export function getCachedPrincipalKind(): AuthedUserProfile['principalKind'] {
  return cache?.authedUser.principalKind;
}

/**
 * Resolve the org's residency region.
 *
 * Always returns a region — defaults to `FactoryRegion.Global` when the
 * org has none pinned in Firestore, when no auth is available, or when
 * the eager whoami populate inside `getCachedUser` failed. Callers can
 * pass the result straight into `resolveCliApiBaseUrl`.
 *
 * Triggers a `getCachedUser` populate when the cache is missing or pinned
 * to a different token (covers org-switch flows where
 * `refreshWithOrganization` rotates credentials without explicitly
 * refreshing the cache). Warm entries retain their accepted routing identity
 * until token rotation or cache invalidation triggers a fresh populate.
 */
export async function getRegion(
  config: RuntimeAuthConfig
): Promise<FactoryRegion> {
  if (getCustomerPremOrigin(config)) return FactoryRegion.Global;
  const tokenWithSource = await getFreshTokenWithSource(config);
  if (!tokenWithSource) return FactoryRegion.Global;

  await getCachedUser(tokenWithSource, config);

  return cache?.authedUser.region ?? FactoryRegion.Global;
}

/**
 * Resolve the inference region for the active organization. Populates the
 * auth cache like {@link getRegion}; see {@link getCachedInferenceRegion} for
 * the sync read.
 */
export async function getInferenceRegion(
  config: RuntimeAuthConfig
): Promise<InferenceRegion> {
  if (getCustomerPremOrigin(config)) return InferenceRegion.Global;
  await getRegion(config);
  return resolveIdentityInferenceRegion(cache?.authedUser);
}

/** Resolves the active organization's Prem host from the whoami cache. */
export async function getPremBaseHost(
  config: RuntimeAuthConfig
): Promise<string | undefined> {
  const customerOrigin = getCustomerPremOrigin(config);
  if (customerOrigin) return customerOrigin;
  const tokenWithSource = await getFreshTokenWithSource(config);
  if (!tokenWithSource) return undefined;

  await getCachedUser(tokenWithSource, config);

  return getCachedPremBaseHost();
}

/**
 * Decode WorkOS user from token string (for immediate use after login).
 * Does not use cache - call getCachedUser for cached access.
 */
export function decodeWorkOSUser(accessToken: string): WorkOSUserInfo | null {
  const result = decodeWorkOSUserFromJwt(accessToken);
  return result?.workosUser ?? null;
}
