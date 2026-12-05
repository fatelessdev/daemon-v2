/**
 * Unified identity cache.
 *
 * Caches, for the WorkOS JWT, API key, or airgap principal in use, the
 * routing facts requests are sent by and the confirmation of whose
 * credential it is. Cache is keyed by token hash to auto-invalidate on token
 * change.
 */

import { decodeJwt, errors as joseErrors } from 'jose';

import { FactoryRegion, InferenceRegion } from '@factory/common/shared';
import { logInfo, logWarn } from '@factory/logging';
import {
  HttpStatusCode,
  MetaError,
  ResponseError,
} from '@factory/logging/errors';
import { CredentialAvailability } from '@factory/utils/api';
import { resolveIdentityInferenceRegion } from '@factory/utils/organization/compliance/utils';

import { WorkOSJwtPayloadSchema } from '../../credentials/schemas';
import { TokenSourceType } from '../../storage/common/enums';
import {
  commitWhoamiIdentity,
  getActiveOrganizationId,
  getPersistedWhoami,
  isSameWhoamiIdentity,
  pickWhoamiIdentity,
} from '../active-organization';
import {
  clearApiKeyIdentitySeed,
  readApiKeyIdentitySeed,
  writeApiKeyIdentitySeed,
} from '../api-key/identitySeed';
import { verifyApiKey } from '../api-key/verify';
import { assertFactoryAuth, getCustomerPremOrigin } from '../prem/config';
import { getFreshTokenWithSource } from '../source';
import { AIRGAPPED_USER } from './constants';
import { AuthFailureReason } from './enums';
import { WhoamiBodyError } from './errors';
import { resolveCliApiBaseUrl } from './resolveCliApiBaseUrl';
import { hashCredential } from './utils';
import { fetchWhoami } from './whoami';

import type {
  TokenWithSource,
  WhoamiIdentity,
  WorkOSUserInfo,
} from '../../storage/common/types';
import type {
  AuthedUserProfile,
  IdentityAnswer,
  IdentityFailure,
  IdentityRequest,
  IdentityResolution,
  RuntimeAuthConfig,
} from './types';

// Unified cache
interface UserCache {
  tokenHash: string;
  /**
   * What sync readers route by: a confirmed entry's user's routing facts, or
   * for a seeded API-key entry the seed's until its confirmation answers.
   * Names no user.
   */
  routing: WhoamiIdentity;
  /**
   * The entry's only user: what was confirmed for the credential. Never
   * rejects. A WorkOS entry's is the decoded JWT (its consumer verifies it
   * cryptographically) with the routing facts the entry holds, and the
   * airgap entry's is that configured principal; both settle at creation.
   * An API-key entry's is this epoch's live identity request: the user it
   * confirmed, or the reason it confirmed none. `validatedAuthedUser` is
   * what every reader of the user reads.
   */
  confirmed: Promise<IdentityResolution>;
  /**
   * The routing facts of the newest backend answer for the credential, once
   * this epoch's request settles: that request's answer when it landed, or
   * the persisted pin or seed an earlier answer wrote when it went
   * unanswered. Undefined when there is none: a WorkOS login with no pin
   * whose whoami failed, a credential the backend denied, or the airgap
   * principal. Never rejects.
   */
  accepted: Promise<WhoamiIdentity | undefined>;
  /**
   * True while `confirmed` is still pending: this epoch's live identity
   * request for the credential is in flight. Only such an entry serves a
   * second presenter of the credential; a settled one never does.
   */
  confirming: boolean;
}

const ABSENT = { availability: CredentialAvailability.Absent } as const;

function confirmedAs(user: AuthedUserProfile): IdentityResolution {
  return { availability: CredentialAvailability.Present, user };
}

const UNANSWERED = Promise.resolve(undefined);

/** An entry whose user is settled at creation, routed by that user's facts. */
function confirmedEntry(
  tokenHash: string,
  user: AuthedUserProfile,
  accepted: Promise<WhoamiIdentity | undefined>
): UserCache {
  return {
    tokenHash,
    routing: pickWhoamiIdentity(user),
    confirmed: Promise.resolve(confirmedAs(user)),
    accepted,
    confirming: false,
  };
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
 * `null` a fresh failure would produce, and validation the same failure:
 * absent for a denied credential, unavailable for an unanswered one. The
 * next attempt after the window (or after logout / token rotation) retries
 * for real.
 */
const FAILED_POPULATE_RETRY_MS = 30_000;

let failedPopulate: {
  tokenHash: string;
  failedAt: number;
  failure: IdentityFailure;
} | null = null;

function failureWithinWindow(tokenHash: string): IdentityFailure | undefined {
  return failedPopulate !== null &&
    failedPopulate.tokenHash === tokenHash &&
    Date.now() - failedPopulate.failedAt < FAILED_POPULATE_RETRY_MS
    ? failedPopulate.failure
    : undefined;
}

const principalChangeListeners = new Set<() => void>();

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
export function readJwtSubject(credential: string): string | undefined {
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
 * Cache identity of an API key. The deployment that verifies the key is part
 * of it, so one key held for Factory and for a customer deployment never
 * shares an entry.
 */
function apiKeyCacheHash(apiKey: string, config: RuntimeAuthConfig): string {
  const origin = getCustomerPremOrigin(config);
  return hashCredential(
    JSON.stringify([
      origin ? 'customer-prem' : 'factory',
      origin ?? config.apiBaseUrl,
      apiKey,
    ])
  );
}

/**
 * Subscribe to the confirmation of the held API-key identity changing after
 * caches keyed by the principal (feature flags, org policy) may have resolved
 * from it: an answer replacing a confirmation that went unanswered, whether a
 * re-issued confirmation's or a presenter's, and a live denial withdrawing
 * the identity. Those caches resolve through the confirmation, never the
 * routing seed, so a seed's first answer does not notify, whatever it names.
 * A credential change (login, logout, token rotation) has its own transition
 * and does not notify. Subscribing a listener twice registers it once.
 */
export function subscribePrincipalChanges(listener: () => void): () => void {
  principalChangeListeners.add(listener);
  return () => {
    principalChangeListeners.delete(listener);
  };
}

function announcePrincipalChange(): void {
  for (const listener of principalChangeListeners) {
    try {
      listener();
    } catch (error) {
      logWarn('[auth] Principal change listener failed', { cause: error });
    }
  }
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
  | { resolved: false; denied: boolean };

/** A 400, 401, or 403: the backend refusing the credential, not failing to answer it. */
function isDenialStatus(status: number): boolean {
  return (
    status === HttpStatusCode.BadRequest ||
    status === HttpStatusCode.Unauthorized ||
    status === HttpStatusCode.Forbidden
  );
}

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
    return { resolved: false, denied: false };
  }
  const activeOrganizationId = activeOrganization.id;
  try {
    const baseUrl = resolveCliApiBaseUrl(
      config,
      cache?.routing.region ?? FactoryRegion.Global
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
      return { resolved: false, denied: isDenialStatus(result.status) };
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
    return { resolved: false, denied: false };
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
 * Apply an authoritative whoami answer to the WorkOS entry it was fetched
 * for and persist it: the entry routes by the answer, and its user is
 * `user`, the decoded JWT, with the answer's routing facts. Applied even
 * when fields are undefined so a stale persisted seed cannot outlive an org
 * losing its region or Prem host. Resolves with the applied routing facts,
 * or undefined when the answer was not applied.
 */
async function applyWhoami(
  result: WhoamiResolveResult,
  accessToken: string,
  tokenHash: string,
  epoch: number,
  user: AuthedUserProfile,
  config: RuntimeAuthConfig
): Promise<WhoamiIdentity | undefined> {
  if (!result.resolved || !isCurrentEpoch(epoch)) return undefined;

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
  if (!accepted || !isCurrentEpoch(epoch)) return undefined;

  if (cache?.tokenHash !== tokenHash) return undefined;
  cache = confirmedEntry(
    tokenHash,
    { ...user, ...result.identity },
    Promise.resolve(result.identity)
  );
  if (result.identity.region) {
    logResolvedRegion(result.identity.region, config);
  }
  return result.identity;
}

/**
 * Re-resolve whoami behind a process that already routes by the persisted
 * seed. The backend refuses (451) any data request that reaches a regional
 * host other than the org's own, so a drifted seed costs failed startup
 * requests, never misrouted data; the corrected identity takes over for
 * everything after this settles. Resolves with the newest answer for the
 * credential: the applied one, or the seed when whoami went unanswered;
 * undefined when whoami denied the token or the answer was not applied.
 */
async function reconcileWhoami(
  token: string,
  tokenHash: string,
  epoch: number,
  user: AuthedUserProfile,
  seeded: WhoamiIdentity,
  config: RuntimeAuthConfig,
  request: IdentityRequest,
  signal: AbortSignal,
  activeOrganization: ActiveOrganizationLookup
): Promise<WhoamiIdentity | undefined> {
  const result = await resolveWhoami(
    token,
    config,
    request,
    signal,
    activeOrganization
  );
  if (!result.resolved) return result.denied ? undefined : seeded;
  if (!isSameWhoamiIdentity(seeded, result.identity)) {
    logWarn('[region] Persisted whoami identity drifted from whoami', {
      before: seeded,
      after: result.identity,
    });
  }
  return applyWhoami(result, token, tokenHash, epoch, user, config);
}

function isCredentialDenial(error: unknown): error is ResponseError {
  return error instanceof ResponseError && isDenialStatus(error.statusCode);
}

function nonDenialFailure(error: unknown): IdentityFailure {
  const availability = CredentialAvailability.Unavailable;
  const status = error instanceof ResponseError ? error.statusCode : undefined;
  return error instanceof WhoamiBodyError ||
    (status !== undefined && status < HttpStatusCode.InternalServerError)
    ? { availability, reason: AuthFailureReason.ValidationFailed }
    : { availability };
}

/**
 * Withdraws the process's own API-key identity once a live answer denied
 * the credential: the entry, the disk seed a restart would publish again,
 * and the populate cooldown so the next read does not ask at once.
 */
function withdrawDeniedApiKeyIdentity(
  tokenHash: string,
  statusCode: number
): void {
  failedPopulate = { tokenHash, failedAt: Date.now(), failure: ABSENT };
  clearApiKeyIdentitySeed();
  cache = null;
  logWarn('[auth] Persisted API key identity rejected', { statusCode });
}

/**
 * Confirms a seeded entry against the backend: the answered user when this
 * epoch's answer verified the key, absent when it denied the key or the
 * epoch ended, unavailable when the backend did not answer. The entry then
 * routes by the answer, and a seed it contradicts is rewritten. `reissued`
 * marks a confirmation validation issues again after an unanswered one.
 */
async function reconcileApiKeyIdentity(
  token: string,
  tokenHash: string,
  epoch: number,
  seeded: WhoamiIdentity,
  config: RuntimeAuthConfig,
  request: IdentityRequest,
  signal: AbortSignal,
  reissued: boolean
): Promise<IdentityResolution> {
  try {
    const refreshed = await verifyApiKey(token, config, { request, signal });
    if (!isCurrentEpoch(epoch) || cache?.tokenHash !== tokenHash) {
      return ABSENT;
    }
    const routing = pickWhoamiIdentity(refreshed);
    cache = { ...cache, routing };
    if (!isSameWhoamiIdentity(routing, seeded)) {
      logWarn('[auth] Persisted API key identity drifted from whoami');
      writeApiKeyIdentitySeed(token, config, routing);
    }
    // Readers of the first confirmation await this answer; readers of an
    // unanswered one already settled without a principal.
    if (reissued) announcePrincipalChange();
    return confirmedAs(refreshed);
  } catch (error) {
    // A denial in this epoch already withdrew the entry; nothing it answers
    // now can restore the credential.
    if (!isCurrentEpoch(epoch) || cache?.tokenHash !== tokenHash) {
      return ABSENT;
    }
    if (isCredentialDenial(error)) {
      // The denial is this epoch's own answer, already delivered through
      // `request` to everything that claimed a part of it; ending the epoch
      // here would turn that denial into a superseded load nobody publishes.
      withdrawDeniedApiKeyIdentity(tokenHash, error.statusCode);
      if (reissued) announcePrincipalChange();
      return ABSENT;
    }
    // The failed-populate window also spaces the confirmations validation
    // re-issues for a seed whose credential was not denied.
    const failure = nonDenialFailure(error);
    failedPopulate = { tokenHash, failedAt: Date.now(), failure };
    logWarn('[auth] API key identity refresh failed', { cause: error });
    return failure;
  }
}

/**
 * Publishes `seeded` for routing while this epoch's live request decides
 * whose key it is. The reconcile replaces the entry object when it lands, so
 * the flag is cleared on whatever entry then holds this credential.
 */
function confirmSeededEntry(
  token: string,
  tokenHash: string,
  epoch: number,
  seeded: WhoamiIdentity,
  config: RuntimeAuthConfig,
  request: IdentityRequest,
  signal: AbortSignal,
  reissued: boolean
): UserCache {
  const confirmed = reconcileApiKeyIdentity(
    token,
    tokenHash,
    epoch,
    seeded,
    config,
    request,
    signal,
    reissued
  );
  void confirmed.finally(() => {
    if (isCurrentEpoch(epoch) && cache?.tokenHash === tokenHash) {
      cache.confirming = false;
    }
  });
  const accepted = confirmed.then((resolution) => {
    if (resolution.availability === CredentialAvailability.Present) {
      return pickWhoamiIdentity(resolution.user);
    }
    return resolution.availability === CredentialAvailability.Unavailable
      ? seeded
      : undefined;
  });
  cache = { tokenHash, routing: seeded, confirmed, accepted, confirming: true };
  return cache;
}

async function populateUserCache(
  tokenWithSource: TokenWithSource,
  tokenHash: string,
  epoch: number,
  config: RuntimeAuthConfig,
  request: IdentityRequest,
  signal: AbortSignal
): Promise<UserCache | IdentityFailure> {
  const { token, type } = tokenWithSource;

  // Populate cache based on auth type
  if (type === TokenSourceType.WorkOS) {
    // JWT auth - decode locally. The JWT carries no region claim, so whoami
    // is the authority for routing. If the initial resolution fails, retain
    // the persisted pin until token rotation or cache invalidation.
    const decoded = decodeWorkOSUserFromJwt(token);
    if (!decoded) return ABSENT;
    const user = decoded.authedUser;

    cache = confirmedEntry(tokenHash, user, UNANSWERED);

    // The active organization is read here, ahead of either branch, so the
    // identity request below is issued before this populate settles: a root
    // that passed `request` learns from the settlement alone whether its
    // request exists, seeded or not.
    const [persisted, activeOrganization] = await Promise.all([
      getPersistedWhoami(config),
      lookupActiveOrganization(config),
    ]);
    if (!isCurrentEpoch(epoch)) return ABSENT;
    if (persisted && cache && cache.tokenHash === tokenHash) {
      // The pin is the last authoritative answer for this org (login and org
      // switch clear it), so callers route by it now and whoami re-resolves
      // off the critical path instead of serializing every first request
      // behind its round trip.
      const reconciled = Promise.withResolvers<WhoamiIdentity | undefined>();
      cache = confirmedEntry(
        tokenHash,
        { ...user, ...persisted },
        reconciled.promise
      );
      logInfo('[region] Seeded whoami identity from credentials', {
        region: persisted.region,
      });
      void reconcileWhoami(
        token,
        tokenHash,
        epoch,
        user,
        persisted,
        config,
        request,
        signal,
        activeOrganization
      ).then(reconciled.resolve, (error) => {
        logWarn('[region] Background whoami reconcile failed', {
          cause: error,
        });
        reconciled.resolve(undefined);
      });
    } else {
      // No pin: the first requests must wait for whoami, or a region-pinned
      // org's startup requests would resolve the default host.
      await applyWhoami(
        await resolveWhoami(token, config, request, signal, activeOrganization),
        token,
        tokenHash,
        epoch,
        user,
        config
      );
    }
  } else {
    // API key: verifyApiKey hits /whoami, so the identity is already threaded
    // through into AuthedUserProfile. The seed holds the routing facts this
    // backend answered for this credential last time and no user; it is
    // published now for routing and the verify starts before this populate
    // settles, so the request is still issued and its answer decides whose
    // key it is, or denies it in place.
    const seeded = readApiKeyIdentitySeed(token, config);
    if (seeded) {
      const entry = confirmSeededEntry(
        token,
        tokenHash,
        epoch,
        seeded,
        config,
        request,
        signal,
        false
      );
      logInfo('[auth] Seeded API key identity from disk');
      return entry;
    }
    let authedUser: AuthedUserProfile;
    try {
      authedUser = await verifyApiKey(token, config, { request, signal });
    } catch (error) {
      logWarn('Failed to fetch user from API', { error });
      return isCredentialDenial(error) ? ABSENT : nonDenialFailure(error);
    }
    if (!isCurrentEpoch(epoch)) return ABSENT;

    const entry = confirmedEntry(
      tokenHash,
      authedUser,
      Promise.resolve(pickWhoamiIdentity(authedUser))
    );
    writeApiKeyIdentitySeed(token, config, entry.routing);
    cache = entry;

    if (authedUser.region !== undefined) {
      logResolvedRegion(authedUser.region, config);
    }
  }

  // The entry may have been replaced (token rotation, logout) while async
  // work above was in flight; resolving with another token's entry would
  // hand the caller the wrong user/region.
  if (!isCurrentEpoch(epoch) || cache?.tokenHash !== tokenHash) return ABSENT;
  return cache;
}

/**
 * Get cached user for the given token, or populate cache if needed.
 *
 * `config` is required so the WorkOS branch can always run the eager
 * whoami populate. Without it, a first call from a path holding no config
 * would warm the cache with `region: undefined`, and the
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
  const tokenHash =
    type === TokenSourceType.ApiKey
      ? apiKeyCacheHash(token, config)
      : hashCredential(token);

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
    cache = confirmedEntry(tokenHash, AIRGAPPED_USER, UNANSWERED);
    return cache;
  }

  if (failureWithinWindow(tokenHash)) {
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
  ).then((populated) => {
    // A populate that produced an entry leaves `failedPopulate` alone: a
    // record for this credential is either older than the window (this
    // populate started past it) or armed by the entry's own confirmation.
    if (!('availability' in populated)) return populated;
    if (isCurrentEpoch(epoch)) {
      failedPopulate = { tokenHash, failedAt: Date.now(), failure: populated };
    }
    return null;
  });
  inflightPopulate = { tokenHash, promise };
  try {
    const populated = await promise;
    return isCurrentEpoch(epoch) ? populated : null;
  } finally {
    if (inflightPopulate && inflightPopulate.promise === promise) {
      inflightPopulate = null;
    }
  }
}

/**
 * The user validation vouches for in a cache entry: its confirmation. A
 * WorkOS entry's and the airgap entry's settle at creation. An API-key
 * entry's is this epoch's live identity request: a seeded entry routes
 * requests while that request is in flight, but validation waits for its
 * answer, and a denied, failed, or superseded request vouches for nobody, so
 * a key the backend no longer honors never reads as authenticated. A request
 * the backend did not answer reads as unavailable rather than denied. A seed
 * retained through that failure (the entry still holds the credential; a
 * denial withdraws it) is confirmed again, once per failed-populate window,
 * so validation recovers with the connection instead of at the next restart.
 * A credential whose populate produced no entry reads as that populate's
 * failure while its window lasts, and absent after.
 */
export async function validatedAuthedUser(
  entry: Pick<UserCache, 'confirmed'> | null,
  credential: string,
  config: RuntimeAuthConfig
): Promise<IdentityResolution> {
  const tokenHash = apiKeyCacheHash(credential, config);
  // Only an API-key populate fails unavailable, so the API-key hash finds
  // every failure that is not a plain absence.
  if (!entry) return failureWithinWindow(tokenHash) ?? ABSENT;
  const confirmation = await entry.confirmed;
  if (confirmation.availability === CredentialAvailability.Present) {
    return confirmation;
  }
  if (cache?.tokenHash !== tokenHash) return ABSENT;
  // Another entry holds the credential: a confirmation re-issued since this
  // entry was read, whose answer is the one to report.
  if (cache !== entry) return cache.confirmed;
  if (failureWithinWindow(tokenHash)) return confirmation;
  return confirmSeededEntry(
    credential,
    tokenHash,
    cacheEpoch,
    cache.routing,
    config,
    fetchWhoami,
    epochEnded.signal,
    true
  ).confirmed;
}

/**
 * The user this epoch's live identity request confirms for `credential`,
 * while that request is still in flight (a populate verifying the credential,
 * or a seeded entry whose confirmation has not answered): a second presenter
 * joins the request instead of issuing its own. Resolves `undefined` when no
 * request for the credential is in flight, so a settled entry never serves a
 * client and each later presenter verifies live; when the request was
 * denied, failed, or superseded; or when the epoch ends while waiting. Never
 * populates the cache.
 */
async function awaitVerifiedCachedUser(
  credential: string,
  config: RuntimeAuthConfig
): Promise<AuthedUserProfile | undefined> {
  assertFactoryAuth(config);
  const tokenHash = apiKeyCacheHash(credential, config);
  const epoch = cacheEpoch;
  const entry =
    inflightPopulate?.tokenHash === tokenHash
      ? await inflightPopulate.promise
      : cache?.tokenHash === tokenHash && cache.confirming
        ? cache
        : null;
  if (!entry) return undefined;
  const confirmation = await entry.confirmed;
  return isCurrentEpoch(epoch) &&
    confirmation.availability === CredentialAvailability.Present
    ? confirmation.user
    : undefined;
}

/**
 * Verifies an API key a presenter offers. While this epoch's live request
 * for the credential is in flight the presenter joins it (see
 * `awaitVerifiedCachedUser`); otherwise the key is verified live. When the
 * credential is this process's own, that live answer decides the process
 * identity as the refresh's own would: a denial withdraws the entry and its
 * seed, and when this epoch never confirmed the credential (a seed whose
 * refresh failed before it answered, or a first verification the backend did
 * not answer, which left only the cooldown) a verified answer becomes the
 * process identity and its seed. Left unconfirmed, the process would compare
 * every presenter against an identity the backend no longer vouches for
 * until it restarted, or refuse every presenter until the cooldown lapsed.
 * With no entry, the answer is adopted only behind an unanswered failure,
 * in the epoch the presenter's request started in, and a denial there is
 * recorded as one with an entry is. A denial, the populate's or a
 * presenter's, keeps the epoch but records an absent failure, and only a
 * populate records an unanswered one after it, which starts a new epoch: so
 * an answer in flight when a denial landed never lifts it, however late it
 * lands.
 *
 * A customer deployment verifies every presenter live, in the organization
 * it asked for, and that answer says nothing about the process identity: a
 * denial there can be the presenter's organization rather than the key, and
 * a customer deployment holds no seed to join or adopt.
 */
export async function verifyPresentedApiKey(
  credential: string,
  config: RuntimeAuthConfig,
  activeOrganizationId?: string
): Promise<AuthedUserProfile> {
  if (getCustomerPremOrigin(config)) {
    return verifyApiKey(credential, config, { activeOrganizationId });
  }
  const joined = await awaitVerifiedCachedUser(credential, config);
  if (
    joined &&
    (activeOrganizationId === undefined ||
      joined.orgId === activeOrganizationId)
  ) {
    return joined;
  }
  const epoch = cacheEpoch;
  const tokenHash = apiKeyCacheHash(credential, config);
  const ownEntry = (): UserCache | null =>
    isCurrentEpoch(epoch) && cache?.tokenHash === tokenHash ? cache : null;
  // No entry, only this epoch's unanswered failure for the credential: the
  // state where a presenter's answer, a denial as much as a verification,
  // speaks for the process identity.
  const ownOutage = (): boolean =>
    isCurrentEpoch(epoch) &&
    cache === null &&
    inflightPopulate === null &&
    failedPopulate?.tokenHash === tokenHash &&
    failedPopulate.failure.availability === CredentialAvailability.Unavailable;
  let verified: AuthedUserProfile;
  try {
    verified = await verifyApiKey(credential, config, {
      activeOrganizationId,
    });
  } catch (error) {
    // A confirmation in flight answers for the same credential and epoch, so
    // it cannot outrank this denial.
    if (isCredentialDenial(error) && (ownEntry() || ownOutage())) {
      withdrawDeniedApiKeyIdentity(tokenHash, error.statusCode);
      announcePrincipalChange();
    }
    throw error;
  }
  // A verified answer is adopted only where no confirmation is in flight:
  // that confirmation, or the populate verifying the credential, decides it.
  const entry = ownEntry();
  const unconfirmed = entry
    ? !entry.confirming &&
      (await entry.confirmed).availability !== CredentialAvailability.Present &&
      cache === entry
    : ownOutage();
  if (unconfirmed) {
    cache = confirmedEntry(
      tokenHash,
      verified,
      Promise.resolve(pickWhoamiIdentity(verified))
    );
    writeApiKeyIdentitySeed(credential, config, cache.routing);
    logInfo(
      '[auth] API key identity confirmed by a presenter after its refresh failed'
    );
    announcePrincipalChange();
  }
  return verified;
}

/**
 * Whether this process's last live identity request for the configured API
 * key denied it (a 400, 401 or 403), read without asking again. It stays
 * denied until a later request for the key answers, or logout clears it.
 */
export function isConfiguredApiKeyDenied(config: RuntimeAuthConfig): boolean {
  const apiKey = config.apiKey?.trim();
  if (!apiKey) return false;
  const tokenHash = apiKeyCacheHash(apiKey, config);
  // A later answer that verified the key leaves the record but sets an entry.
  return (
    cache?.tokenHash !== tokenHash &&
    failedPopulate?.tokenHash === tokenHash &&
    failedPopulate.failure.availability === CredentialAvailability.Absent
  );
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
  return cache?.routing.region ?? FactoryRegion.Global;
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
  return resolveIdentityInferenceRegion(cache?.routing);
}

/** Returns only the V2 direct hint, never the legacy host or deployment flag. */
export function getCachedPremBaseHost(): string | undefined {
  return cache?.routing.premBaseHostV2;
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
  return cache?.routing.isEnterprise ?? false;
}

/** Entitlement decisions must distinguish an explicit false from missing identity data. */
export function getCachedEnterpriseStatus(): boolean | undefined {
  return isUserCacheReady() ? cache?.routing.isEnterprise : undefined;
}

/**
 * Sync read of the authenticated principal kind. Undefined means the whoami
 * response predated principal-kind support or the auth cache is still cold.
 */
export function getCachedPrincipalKind(): WhoamiIdentity['principalKind'] {
  return cache?.routing.principalKind;
}

async function settledAnswer(
  config: RuntimeAuthConfig
): Promise<WhoamiIdentity | undefined> {
  const tokenWithSource = await getFreshTokenWithSource(config);
  if (!tokenWithSource) return undefined;
  return (await getCachedUser(tokenWithSource, config))?.accepted;
}

/**
 * The answer the cache routes by before this epoch's request settles: the
 * pin or seed an earlier answer wrote. An entry created `UNANSWERED`, a
 * decoded token without a pin or the airgap principal, routes by none.
 */
function standingAnswer(): WhoamiIdentity | undefined {
  return cache && cache.accepted !== UNANSWERED ? cache.routing : undefined;
}

/**
 * The residency region of the active organization as the newest backend
 * answer for the credential names it, once this epoch's request settles or
 * `deadline` aborts, whichever comes first: the live answer when it landed,
 * else the persisted pin or seed an earlier answer wrote. An organization
 * with no region pinned is Global, as the backend treats it. `undefined`
 * when no answer stands: a customer deployment, no credential, a WorkOS
 * login with no pin whose whoami has not answered, or a credential the
 * backend denied. Unlike {@link getRegion}, it never reports a region nobody
 * answered. Populates the cache like {@link getRegion}.
 */
export async function getAcceptedRegion(
  config: RuntimeAuthConfig,
  deadline: AbortSignal
): Promise<FactoryRegion | undefined> {
  if (getCustomerPremOrigin(config)) return undefined;
  const answer = await Promise.race([
    settledAnswer(config),
    new Promise<WhoamiIdentity | undefined>((resolve) => {
      const standing = () => resolve(standingAnswer());
      if (deadline.aborted) standing();
      deadline.addEventListener('abort', standing, { once: true });
    }),
  ]);
  return answer ? (answer.region ?? FactoryRegion.Global) : undefined;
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

  return cache?.routing.region ?? FactoryRegion.Global;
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
  return resolveIdentityInferenceRegion(cache?.routing);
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
