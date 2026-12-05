/**
 * Main auth token and user getters.
 */

import { ACTIVE_ORGANIZATION_HEADER } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { AuthenticationError } from '@factory/logging/errors';
import { CredentialAvailability } from '@factory/utils/api';
import { assertNever } from '@factory/utils/errors';

import { TokenSourceType } from '../storage/common/enums';
import { getActiveOrganizationId } from './active-organization';
import {
  clearUserCache,
  decodeWorkOSUser,
  getCachedUser,
  validatedAuthedUser,
} from './common/cache';
import { AIRGAPPED_USER } from './common/constants';
import {
  AuthFailureReason,
  AuthStatusState,
  IdentityAvailability,
} from './common/enums';
import { credentialHeaders } from './common/whoami';
import { getPremUser, getRuntimePremCredentials } from './prem/client';
import { getCustomerPremOrigin } from './prem/config';
import { resolveOrganization } from './resolve-org';
import {
  getFreshTokenWithSource,
  getFreshTokenWithSourceOrThrowTransient,
  getTokenWithSource,
  peekCredential,
  presentOrThrowTransient,
  resolveCredential,
  resolveUnrefreshedCredential,
} from './source';

import type {
  CredentialResolution,
  TokenWithSource,
} from '../storage/common/types';
import type {
  AuthIdentity,
  AuthStatus,
  AuthStatusAccount,
  AuthedUser,
  CredentialSnapshot,
  CredentialSnapshotResolution,
  IdentityFailure,
  IdentityResolution,
  RuntimeAuthConfig,
} from './common/types';
import type { AuthCredential } from '@factory/common/api/shared';

function userOf<User>(identity: IdentityResolution<User>): User | null {
  return identity.availability === CredentialAvailability.Present
    ? identity.user
    : null;
}

/**
 * Only a sendable key whose hosted identity check went unanswered gets an
 * outage diagnosis.
 * A customer deployment answers for its own keys and no failure reason names
 * its outage, so its unanswered key reads as one it did not accept.
 */
function identityFailureReason(
  identity: IdentityFailure,
  token: TokenWithSource,
  config: RuntimeAuthConfig
): AuthFailureReason {
  if (token.type !== TokenSourceType.ApiKey) {
    return AuthFailureReason.Unauthenticated;
  }
  if (
    identity.availability !== CredentialAvailability.Unavailable ||
    getCustomerPremOrigin(config)
  ) {
    return AuthFailureReason.InvalidApiKey;
  }
  if (identity.reason) return identity.reason;
  try {
    // The runtime refuses to build a header it will not send.
    void new Headers(credentialHeaders({ credential: token.token }));
    return AuthFailureReason.FactoryUnavailable;
  } catch (error) {
    if (error instanceof TypeError) return AuthFailureReason.InvalidApiKey;
    throw error;
  }
}

/** Resolve customer credentials and organization together; never use a hosted identity fallback. */
export async function getCustomerPremAuthCredential(
  config: RuntimeAuthConfig
): Promise<AuthCredential & { activeOrganizationId: string }> {
  if (!config.airgapEnabled && config.apiKey?.trim()) {
    const source = await getTokenWithSource(config);
    const user = source
      ? userOf(
          await validatedAuthedUser(
            await getCachedUser(source, config),
            source.token,
            config
          )
        )
      : null;
    if (!source || !user?.orgId) {
      throw new AuthenticationError(
        'The customer deployment could not verify the API key.'
      );
    }
    return {
      apiKey: source.token,
      activeOrganizationId: user.orgId,
    };
  }
  const credentials = await getRuntimePremCredentials(config);
  if (!credentials)
    throw new AuthenticationError('Sign in to this customer deployment.');
  if (!credentials.activeOrganizationId) {
    throw new AuthenticationError(
      'Choose an organization for this customer deployment.'
    );
  }
  return {
    token: credentials.accessToken,
    activeOrganizationId: credentials.activeOrganizationId,
  };
}

/** Read the selected key proof, or one locked Prem human credential record. */
export async function getCustomerPremAuthHeaders(
  config: RuntimeAuthConfig
): Promise<Record<string, string>> {
  const credential = await getCustomerPremAuthCredential(config);
  return {
    Authorization: `Bearer ${credential.apiKey ?? credential.token}`,
    [ACTIVE_ORGANIZATION_HEADER]: credential.activeOrganizationId,
  };
}

/**
 * Get the current authentication token.
 *
 * Priority:
 * 1. FACTORY_API_KEY env var (overrides any stored WorkOS session)
 * 2. The selected deployment's stored human session, refreshed if expired
 *
 * @returns Bearer token string or null if not authenticated
 */
export async function getAuthToken(
  config: RuntimeAuthConfig
): Promise<string | null> {
  const result = await getFreshTokenWithSource(config);
  return result?.token ?? null;
}

/**
 * Get the current authentication token, throwing if not available.
 *
 * Same as getAuthToken() but throws AuthenticationError instead of returning null.
 * Useful when authentication is required.
 *
 * @returns Bearer token string
 * @throws AuthenticationError if not authenticated
 * @throws TokenRefreshError if WorkOS could not be reached to refresh an
 *   expired session
 */
export async function getAuthTokenOrThrow(
  config: RuntimeAuthConfig
): Promise<string> {
  const result = await getFreshTokenWithSourceOrThrowTransient(config);
  if (!result) {
    throw new AuthenticationError('No access token available');
  }
  return result.token;
}

/**
 * The identity answered for a credential read that gave no credential:
 * absent when there is none, and unreadable, not unavailable, when the read
 * failed, since unavailable in an identity is a backend that did not answer.
 */
export function identityWithoutCredential(
  credential: Exclude<
    CredentialResolution,
    { availability: CredentialAvailability.Present }
  >
): IdentityResolution<never> {
  switch (credential.availability) {
    case CredentialAvailability.Absent:
      return { availability: CredentialAvailability.Absent };
    case CredentialAvailability.Unavailable:
      return { availability: IdentityAvailability.Unreadable };
    default:
      return assertNever(credential.availability);
  }
}

/**
 * The current authenticated user (no token refresh), with why there is none.
 *
 * Reads stored credentials and decodes user info locally. Does not refresh
 * expired tokens - user info (userId, orgId, email) doesn't change on refresh.
 *
 * For WorkOS tokens: Decodes user info from stored JWT (works even if expired).
 * For API keys: the user this epoch's live /whoami confirmed. A persisted
 * seed routes requests meanwhile (see the cache's routing reads) but is
 * never returned here; a denied key is absent, and a /whoami the backend did
 * not answer is unavailable. A credential that cannot be read is unreadable,
 * since nothing was asked with it; only an empty store is absent.
 *
 * Results are cached for fast subsequent reads.
 */
export async function resolveAuthedUser(
  config: RuntimeAuthConfig
): Promise<IdentityResolution<AuthedUser>> {
  if (config.airgapEnabled) {
    return {
      availability: CredentialAvailability.Present,
      user: AIRGAPPED_USER,
    };
  }
  if (getCustomerPremOrigin(config) && !config.apiKey?.trim()) {
    const credentials = await getRuntimePremCredentials(config);
    return credentials
      ? {
          availability: CredentialAvailability.Present,
          user: getPremUser(credentials),
        }
      : { availability: CredentialAvailability.Absent };
  }

  const credential = await resolveUnrefreshedCredential(config);
  if (credential.availability !== CredentialAvailability.Present) {
    return identityWithoutCredential(credential);
  }
  return validatedAuthedUser(
    await getCachedUser(credential.token, config),
    credential.token.token,
    config
  );
}

/** {@link resolveAuthedUser}'s user, or null when there is none to vouch for. */
export async function getAuthedUser(
  config: RuntimeAuthConfig
): Promise<AuthedUser | null> {
  return userOf(await resolveAuthedUser(config));
}

/**
 * Resolve and validate the active credentials into an auth identity.
 *
 * Verifies the token is usable by attempting a fresh token fetch (which
 * auto-refreshes expired WorkOS tokens) and resolving user info from it. For
 * API keys this waits for the live /whoami answer (a persisted seed routes
 * requests meanwhile but validates nothing), so it is the single place that
 * detects a configured-but-rejected FACTORY_API_KEY.
 *
 * If the token is valid but missing an orgId, queries the backend to check if
 * the user has been assigned to an organization. If so, refreshes the token
 * with org context and returns the updated user.
 *
 * Centralizing this here keeps each entrypoint from re-implementing the
 * "is auth actually valid, and if not why" check, and the discriminated-union
 * return forces callers to handle the failure case (fail fast). The failure
 * `reason` is machine-readable so the application layer owns localization.
 */
export async function getAuthIdentity(
  config: RuntimeAuthConfig
): Promise<AuthIdentity> {
  if (config.airgapEnabled) {
    return { authenticated: true, user: AIRGAPPED_USER };
  }
  if (getCustomerPremOrigin(config) && !config.apiKey?.trim()) {
    try {
      const user = await getAuthedUser(config);
      return user
        ? { authenticated: true, user }
        : { authenticated: false, reason: AuthFailureReason.Unauthenticated };
    } catch (error) {
      // Storage, refresh, and broker failures never enter Factory resolution.
      logWarn('Customer authentication unavailable', {
        errorName: error instanceof Error ? error.name : undefined,
      });
      return {
        authenticated: false,
        reason: AuthFailureReason.Unauthenticated,
      };
    }
  }

  const tokenWithSource = await getFreshTokenWithSource(config);
  if (!tokenWithSource) {
    // No API key and no (refreshable) WorkOS session.
    return { authenticated: false, reason: AuthFailureReason.Unauthenticated };
  }

  let identity = await validatedAuthedUser(
    await getCachedUser(tokenWithSource, config),
    tokenWithSource.token,
    config
  );

  if (
    identity.availability === CredentialAvailability.Present &&
    !identity.user.orgId
  ) {
    // JWT has no org claim -- ask the backend if the user belongs to one.
    // If found, refreshWithOrganization saves new credentials with org context.
    const orgId = await resolveOrganization(tokenWithSource.token, config);
    if (orgId) {
      // Token was refreshed with org -- clear cache so next read picks up the new JWT.
      clearUserCache();
      const refreshed = await getFreshTokenWithSource(config);
      if (refreshed) {
        identity = await validatedAuthedUser(
          await getCachedUser(refreshed, config),
          refreshed.token,
          config
        );
      }
    }
  }

  return identity.availability === CredentialAvailability.Present
    ? { authenticated: true, user: identity.user }
    : {
        authenticated: false,
        reason: identityFailureReason(identity, tokenWithSource, config),
      };
}

/**
 * Get the authenticated user only if the token is still valid (not expired).
 *
 * Thin wrapper over getAuthIdentity() for callers that only need the user and
 * do not care why validation failed.
 *
 * Returns null if:
 * - No credentials stored
 * - Token is expired and refresh fails
 * - JWT is malformed
 * - A configured API key is rejected, or the backend did not answer for it
 */
export async function getValidAuthedUser(
  config: RuntimeAuthConfig
): Promise<AuthedUser | null> {
  const identity = await getAuthIdentity(config);
  return identity.authenticated ? identity.user : null;
}

/**
 * The organization whose content may leave the device: the stored active
 * organization, or for a credential that stores no choice, such as a
 * FACTORY_API_KEY, the organization its identity belongs to. None when a
 * FACTORY_API_KEY belongs to a different organization than the stored
 * selection: requests then authorize as the key's organization, so the
 * selection's transcripts must not go out under the key's policy.
 */
export async function getEgressOrganizationId(
  config: RuntimeAuthConfig
): Promise<string | null> {
  const effective =
    (await getActiveOrganizationId(config)) ??
    ((await getAuthedUser(config))?.orgId?.trim() || null);
  if (!effective) return null;
  const source = await getTokenWithSource(config);
  if (source?.type !== TokenSourceType.ApiKey) return effective;
  const keyOrganizationId = (await getAuthedUser(config))?.orgId?.trim();
  return keyOrganizationId && keyOrganizationId === effective
    ? effective
    : null;
}

/**
 * {@link resolveCredential} with the user the credential names, for a
 * process that hands its identity to another one. A customer record carries
 * its own verified identity; a Factory credential is decoded, or verified,
 * for its user, and an API key has no user until the live answer confirms
 * one (its seed names none). Nothing is read beside the one record, so a
 * sign-in landing mid-read cannot pair one login's user with another's token.
 */
export async function resolveCredentialSnapshot(
  config: RuntimeAuthConfig
): Promise<CredentialSnapshotResolution> {
  const resolution = await resolveCredential(config);
  if (resolution.availability !== CredentialAvailability.Present) {
    return resolution;
  }
  if (resolution.prem) {
    return { ...resolution, user: getPremUser(resolution.prem) };
  }
  const identity = await validatedAuthedUser(
    await getCachedUser(resolution.token, config),
    resolution.token.token,
    config
  );
  return identity.availability === CredentialAvailability.Present
    ? { ...resolution, user: identity.user }
    : {
        ...resolution,
        user: null,
        reason: identityFailureReason(identity, resolution.token, config),
      };
}

/**
 * The strict reader of {@link resolveCredentialSnapshot}: null when signed
 * out, and a transient TokenRefreshError when the credential could not be
 * resolved right now, like {@link getFreshTokenWithSourceOrThrowTransient}.
 */
export async function getFreshCredentialSnapshot(
  config: RuntimeAuthConfig
): Promise<CredentialSnapshot | null> {
  return presentOrThrowTransient(await resolveCredentialSnapshot(config));
}

function describeAccount({
  token,
  prem,
  activeOrganizationId,
}: Pick<
  CredentialSnapshot,
  'token' | 'prem' | 'activeOrganizationId'
>): AuthStatusAccount | null {
  if (prem) {
    if (!prem.activeOrganizationId) return null;
    const { identity } = prem;
    // The selection lives in activeOrganizationId; the IdP's
    // identity.activeOrganization is whatever it asserted at login and is not
    // rewritten when the user switches, so reading it names the wrong tenant.
    const grant = identity.organizationGrants.find(
      (candidate) => candidate.organizationId === prem.activeOrganizationId
    );
    const organization = grant?.fullName ?? grant?.name;
    return {
      label: new URL(prem.origin).host,
      active: true,
      ...(identity.name ? { name: identity.name } : {}),
      ...(identity.email ? { email: identity.email } : {}),
      ...(organization ? { organization } : {}),
    };
  }
  if (token.type === TokenSourceType.ApiKey) {
    return { label: 'Factory API key', active: true };
  }
  const user = decodeWorkOSUser(token.token);
  const name = [user?.firstName, user?.lastName].filter(Boolean).join(' ');
  return {
    label: 'Factory',
    active: true,
    ...(name ? { name } : {}),
    ...(user?.email ? { email: user.email } : {}),
    // The token names no organization, so the selection is the only
    // organization fact in this record; a switch changes the status.
    ...(activeOrganizationId ? { organizationId: activeOrganizationId } : {}),
  };
}

/**
 * Whether this process holds credentials it would use, and whose, read
 * through {@link peekCredential}: no refresh, lock, or network call. A
 * customer login without a selected organization cannot authenticate a
 * request, so it reports unauthenticated.
 */
export async function getAuthStatus(
  config: RuntimeAuthConfig
): Promise<AuthStatus> {
  if (config.airgapEnabled) return { state: AuthStatusState.NotRequired };
  const resolution = await peekCredential(config);
  if (resolution.availability !== CredentialAvailability.Present) {
    return {
      state:
        resolution.availability === CredentialAvailability.Absent
          ? AuthStatusState.Unauthenticated
          : AuthStatusState.Unknown,
    };
  }
  const account = describeAccount(resolution);
  return account
    ? { state: AuthStatusState.Authenticated, accounts: [account] }
    : { state: AuthStatusState.Unauthenticated };
}
