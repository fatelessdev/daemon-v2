/**
 * Token verification - dispatches to WorkOS or API key provider.
 */

import { FACTORY_API_KEY_PREFIX } from '@factory/common/factoryApiKeys';
import { AuthenticationError } from '@factory/logging/errors';

import { verifyPresentedApiKey } from './common/cache';
import { AIRGAPPED_USER } from './common/constants';
import { fetchPremWhoami, getPremUser } from './prem/client';
import { getCustomerPremOrigin } from './prem/config';
import { verifyWorkOSJwt } from './workos/verify';

import type { AuthedUser, RuntimeAuthConfig } from './common/types';

/**
 * Verify any token and return authenticated user info.
 *
 * - FACTORY_API_KEY (fk-...): Verified via /whoami per presentation. The
 *   one exception joins, rather than skips, a live check: while this
 *   process's own /whoami for this exact credential is still in flight (a
 *   restarted daemon serving its first session from the seed), the client
 *   waits for that answer instead of issuing another. A settled entry, and
 *   a disk seed on its own, never serve a client; a live answer for the
 *   process's own credential replaces a seed this process never confirmed.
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
    return verifyPresentedApiKey(token, config, activeOrganizationId);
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
