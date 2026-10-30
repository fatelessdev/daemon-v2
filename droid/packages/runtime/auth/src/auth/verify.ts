/**
 * Token verification - dispatches to WorkOS or API key provider.
 */

import { FACTORY_API_KEY_PREFIX } from '@factory/common/factoryApiKeys';
import { AuthenticationError } from '@factory/logging/errors';

import { verifyApiKey } from './api-key/verify';
import { AIRGAPPED_USER } from './common/constants';
import { fetchPremWhoami, getPremUser } from './prem/client';
import { getCustomerPremOrigin } from './prem/config';
import { verifyWorkOSJwt } from './workos/verify';

import type { AuthedUser, RuntimeAuthConfig } from './common/types';

/**
 * Verify any token and return authenticated user info.
 *
 * - FACTORY_API_KEY (fk-...): Verified via /whoami endpoint
 * - WorkOS JWT: Cryptographically verified using WorkOS JWKS (public keys)
 *
 * @param token - The token to verify (API key or JWT)
 * @returns Authenticated user info
 * @throws MetaError if verification fails
 */
export async function verifyToken(
  token: string,
  config: RuntimeAuthConfig,
  activeOrganizationId?: string
): Promise<AuthedUser> {
  if (config.airgapEnabled) return AIRGAPPED_USER;
  if (token.startsWith(FACTORY_API_KEY_PREFIX)) {
    return verifyApiKey(token, config, { activeOrganizationId });
  }
  const origin = getCustomerPremOrigin(config);
  if (origin) {
    const identity = await fetchPremWhoami(
      { origin },
      { accessToken: token, activeOrganizationId }
    );
    if (
      activeOrganizationId !== undefined &&
      identity.activeOrganization?.organizationId !== activeOrganizationId
    ) {
      throw new AuthenticationError(
        'The customer organization was not authorized.'
      );
    }
    return getPremUser({ origin, identity, activeOrganizationId });
  }

  return verifyWorkOSJwt(token, config);
}
