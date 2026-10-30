/**
 * Shared constants for authentication.
 */

import type { AuthedUserProfile } from './types';

/**
 * Synthetic user returned by all auth helpers when airgap mode is enabled.
 *
 * The orgId is opaque and intentionally non-routable so any code path that
 * leaks it into Factory-backed APIs gets a 4xx instead of mis-routing to a
 * real org.
 */
export const AIRGAPPED_USER: AuthedUserProfile = {
  userId: 'airgapped-user',
  email: '',
  orgId: 'airgapped-org',
};

/**
 * Synthetic bearer token used by airgap mode when callers still expect a
 * non-empty token (e.g. for headers they then forward to BYOK providers).
 * Must NOT match any real Factory API key prefix.
 */
export const AIRGAPPED_TOKEN = 'airgapped-token';

/**
 * Deadline for resolving `/api/cli/whoami` regardless of credential type.
 * Both WorkOS region hydration and API-key verification are first-auth
 * boundaries and must fail within the same budget on a black-holed endpoint.
 */
export const WHOAMI_TIMEOUT_MS = 10_000;

/**
 * Deadline for one WorkOS refresh-token redemption, response body included.
 * Redemptions run one at a time, so one that never settled would hold every
 * later refresh and organization switch behind it.
 */
export const WORKOS_REFRESH_TIMEOUT_MS = 15_000;
