/**
 * Organization-scoped WorkOS token refresh (organization switching).
 */

import { TokenSourceType } from '../../storage/common/enums';
import { getCachedUser } from '../common/cache';
import { assertFactoryAuth } from '../prem/config';
import { switchStoredWorkOSOrganization } from '../source';

import type { RuntimeAuthConfig } from '../common/types';

/**
 * Refresh the access token scoped to a specific organization.
 *
 * This is used for organization switching in Desktop/Web apps.
 * The new credentials are automatically saved to storage.
 *
 * @param organizationId The organization to switch to
 * @returns The new access token
 * @throws MetaError if no refresh token is available, the refresh fails, or
 *   the login that asked for the switch was replaced or signed out while the
 *   refresh was in flight
 */
export async function refreshWithOrganization(
  organizationId: string,
  config?: RuntimeAuthConfig
): Promise<string> {
  if (config) assertFactoryAuth(config);
  const newCredentials = await switchStoredWorkOSOrganization(
    organizationId,
    config
  );

  // Warm the user cache + region pin for the new org so sync
  // getCachedRegion() readers see the new org's region from the user's
  // very first action post-switch. The new token's hash mismatches the
  // cached entry, so getCachedUser re-populates (including a fresh
  // eager whoami) rather than short-circuiting on the stale cache.
  if (config) {
    await getCachedUser(
      { type: TokenSourceType.WorkOS, token: newCredentials.access_token },
      config
    );
  }

  return newCredentials.access_token;
}
