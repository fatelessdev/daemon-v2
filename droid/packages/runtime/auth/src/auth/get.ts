/**
 * Main auth token and user getters.
 */

import { ACTIVE_ORGANIZATION_HEADER } from '@factory/droid-sdk-core/protocol/droid';
import { logWarn } from '@factory/logging';
import { AuthenticationError } from '@factory/logging/errors';
import { CredentialAvailability } from '@factory/utils/api';

import { getActiveOrganizationId } from './active-organization';
import { getCachedUser, clearUserCache } from './common/cache';
import { AIRGAPPED_USER } from './common/constants';
import { AuthFailureReason } from './common/enums';
import { getPremUser, getRuntimePremCredentials } from './prem/client';
import { getCustomerPremOrigin } from './prem/config';
import { resolveOrganization } from './resolve-org';
import {
  getFreshTokenWithSource,
  getFreshTokenWithSourceOrThrowTransient,
  getTokenWithSource,
  presentOrThrowTransient,
  resolveCredential,
} from './source';
import { TokenSourceType } from '../storage/common/enums';

import type {
  AuthIdentity,
  AuthedUser,
  CredentialSnapshot,
  CredentialSnapshotResolution,
  RuntimeAuthConfig,
} from './common/types';

/** Read the selected key proof, or one locked Prem human credential record. */
export async function getCustomerPremAuthHeaders(
  config: RuntimeAuthConfig
): Promise<Record<string, string>> {
  if (!config.airgapEnabled && config.apiKey?.trim()) {
    const source = await getTokenWithSource(config);
    const user = source
      ? (await getCachedUser(source, config))?.authedUser
      : null;
    if (!source || !user?.orgId) {
      throw new AuthenticationError(
        'The customer deployment could not verify the API key.'
      );
    }
    return {
      Authorization: `Bearer ${source.token}`,
      [ACTIVE_ORGANIZATION_HEADER]: user.orgId,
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
    Authorization: `Bearer ${credentials.accessToken}`,
    [ACTIVE_ORGANIZATION_HEADER]: credentials.activeOrganizationId,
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
 * Get the current authenticated user (no token refresh).
 *
 * Reads stored credentials and decodes user info locally. Does not refresh
 * expired tokens - user info (userId, orgId, email) doesn't change on refresh.
 *
 * For WorkOS tokens: Decodes user info from stored JWT (works even if expired).
 * For API keys: Returns cached user if available, or fetches via /whoami.
 *
 * Results are cached for fast subsequent reads.
 *
 * Returns null if:
 * - No credentials stored
 * - JWT is malformed
 * - API call fails (for API key auth on first call)
 */
export async function getAuthedUser(
  config: RuntimeAuthConfig
): Promise<AuthedUser | null> {
  if (config.airgapEnabled) return AIRGAPPED_USER;
  if (getCustomerPremOrigin(config) && !config.apiKey?.trim()) {
    const credentials = await getRuntimePremCredentials(config);
    return credentials ? getPremUser(credentials) : null;
  }

  const tokenWithSource = await getTokenWithSource(config);
  if (!tokenWithSource) return null;

  const cached = await getCachedUser(tokenWithSource, config);
  return cached?.authedUser ?? null;
}

/**
 * Resolve and validate the active credentials into an auth identity.
 *
 * Verifies the token is usable by attempting a fresh token fetch (which
 * auto-refreshes expired WorkOS tokens) and resolving user info from it. For
 * API keys this hits /whoami, so it is the single place that detects a
 * configured-but-rejected FACTORY_API_KEY.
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

  const cached = await getCachedUser(tokenWithSource, config);
  let user = cached?.authedUser ?? null;

  if (user && !user.orgId) {
    // JWT has no org claim -- ask the backend if the user belongs to one.
    // If found, refreshWithOrganization saves new credentials with org context.
    const orgId = await resolveOrganization(tokenWithSource.token, config);
    if (orgId) {
      // Token was refreshed with org -- clear cache so next read picks up the new JWT.
      clearUserCache();
      const refreshed = await getFreshTokenWithSource(config);
      if (refreshed) {
        const updated = await getCachedUser(refreshed, config);
        user = updated?.authedUser ?? null;
      }
    }
  }

  if (!user) {
    // The token resolved but no user came back. For an API key that means the
    // backend rejected the key (or a transient /whoami failure we cannot
    // distinguish); for a WorkOS token the session is no longer usable.
    return {
      authenticated: false,
      reason:
        tokenWithSource.type === TokenSourceType.ApiKey
          ? AuthFailureReason.InvalidApiKey
          : AuthFailureReason.Unauthenticated,
    };
  }

  return { authenticated: true, user };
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
 * - A configured API key is rejected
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
 * for its user. Nothing is read beside the one record, so a sign-in landing
 * mid-read cannot pair one login's user with another's token.
 */
export async function resolveCredentialSnapshot(
  config: RuntimeAuthConfig
): Promise<CredentialSnapshotResolution> {
  const resolution = await resolveCredential(config);
  if (resolution.availability !== CredentialAvailability.Present) {
    return resolution;
  }
  const user = resolution.prem
    ? getPremUser(resolution.prem)
    : ((await getCachedUser(resolution.token, config))?.authedUser ?? null);
  return { ...resolution, user };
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
