/**
 * WorkOS token refresh logic.
 */

import { isNonRetryableHttpStatus } from '@factory/utils/api';

import { WORKOS_REFRESH_TIMEOUT_MS } from '../common/constants';
import { parseJsonResponse } from '../common/parse-response';
import { getWorkOSApiBaseUrl } from './base-url';
import { getWorkOSClientId } from './constants';
import { TokenRefreshError } from './errors';
import { TokenResponseSchema } from './login/schemas';

import type { StoredCredentials } from '../../storage/common/types';
import type { RuntimeAuthConfig } from '../common/types';

/** 4xx except 429 = permanent (invalid_grant, session expired, token revoked). */
function rejectedRefresh(
  response: Response,
  details: Record<string, unknown>
): TokenRefreshError {
  return new TokenRefreshError(
    'Failed to refresh access token',
    isNonRetryableHttpStatus(response.status),
    { statusCode: response.status, ...details }
  );
}

/**
 * Refresh a WorkOS access token using a refresh token.
 *
 * @param refreshToken The refresh token to use
 * @param organizationId Optional organization ID for org-scoped tokens
 * @returns New access and refresh tokens
 * @throws TokenRefreshError on failure (permanent for 400/401, transient for
 *   5xx, network, the deadline, and a successful response without
 *   credentials)
 */
export async function refreshWorkOSToken(
  refreshToken: string,
  organizationId?: string,
  config?: RuntimeAuthConfig
): Promise<StoredCredentials> {
  let response: Response | undefined;
  let text: string;
  try {
    response = await fetch(`${getWorkOSApiBaseUrl(config)}/authenticate`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/x-www-form-urlencoded',
      },
      body: new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: getWorkOSClientId(),
        ...(organizationId ? { organization_id: organizationId } : {}),
      }),
      signal: AbortSignal.timeout(WORKOS_REFRESH_TIMEOUT_MS),
    });
    // The connection can still drop while the body streams in.
    text = await response.text();
  } catch (error) {
    // A rejection stands once its status arrived, with or without its body.
    throw response && !response.ok
      ? rejectedRefresh(response, { cause: error })
      : new TokenRefreshError('Network error during token refresh', false, {
          cause: error,
        });
  }

  if (!response.ok) throw rejectedRefresh(response, { errorMessage: text });

  try {
    return parseJsonResponse(
      text,
      TokenResponseSchema,
      'token refresh response'
    );
  } catch (error) {
    // A 200 that does not carry credentials (a proxy's interstitial page, a
    // truncated body) is an upstream fault, not WorkOS rejecting the refresh
    // token; treating it as permanent would end the session over it.
    throw new TokenRefreshError(
      error instanceof Error ? error.message : 'Invalid token refresh response',
      false,
      { cause: error }
    );
  }
}
