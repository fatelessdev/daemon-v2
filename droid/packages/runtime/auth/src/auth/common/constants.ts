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

/**
 * Deadline for exchanging a sign-in code for tokens, response body included.
 * Desktop shows its sign-in loader, with no way to cancel, until the
 * exchange settles.
 */
export const WORKOS_CODE_EXCHANGE_TIMEOUT_MS = 15_000;

/**
 * Attempts at saving the tokens a sign-in code was exchanged for. The code
 * is spent once exchanged, so a failed save (on Windows, a rename refused
 * while another process or a scanner holds the file) would otherwise lose
 * the login.
 */
export const PKCE_SAVE_ATTEMPTS = 3;
export const PKCE_SAVE_RETRY_DELAY_MS = 1_000;
