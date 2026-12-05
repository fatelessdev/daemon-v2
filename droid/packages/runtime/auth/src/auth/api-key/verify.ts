/**
 * API-key verification through the selected deployment's identity endpoint.
 */

import {
  HttpStatusCode,
  ResponseError,
  ResponseError400BadRequest,
  ResponseError401Unauthorized,
  ResponseError403Forbidden,
} from '@factory/logging/errors';

import { AIRGAPPED_USER } from '../common/constants';
import { fetchWhoami } from '../common/whoami';
import { verifyCustomerPremApiKey } from '../prem/api-key';
import { getCustomerPremOrigin } from '../prem/config';

import type {
  AuthedUserProfile,
  IdentityRequest,
  RuntimeAuthConfig,
} from '../common/types';
import type {
  SessionAttribution,
  WhoamiResponse,
} from '@factory/common/api/cli';

interface VerifyApiKeyOptions {
  request?: IdentityRequest;
  signal?: AbortSignal;
  activeOrganizationId?: string;
}

export function toAuthedUser(data: WhoamiResponse): AuthedUserProfile {
  return {
    userId: data.userId,
    email: '',
    orgId: data.orgId,
    region: data.region,
    inferenceRegion: data.inferenceRegion,
    premBaseHostV2: data.premBaseHostV2,
    isOnPrem: data.isOnPrem,
    isEnterprise: data.isEnterprise,
    principalKind: data.principalKind,
  };
}

/**
 * An API key's identity plus the session attribution the backend verified
 * on the same whoami call. The attribution belongs to one connection, so it
 * stays off the profile, which identity caches may keep.
 */
interface AttributedApiKeyIdentity {
  profile: AuthedUserProfile;
  attribution?: SessionAttribution;
}

/**
 * {@link verifyApiKey}, optionally presenting a backend-signed session
 * attribution claim on the same whoami call. Customer-prem and air-gapped
 * deployments have no backend to verify the claim, so their keys stay
 * unattributed.
 */
export async function verifyApiKeyIdentity(
  apiKey: string,
  config: RuntimeAuthConfig,
  {
    request = fetchWhoami,
    signal,
    activeOrganizationId,
    attribution,
  }: VerifyApiKeyOptions & { attribution?: string }
): Promise<AttributedApiKeyIdentity> {
  if (config.airgapEnabled) return { profile: AIRGAPPED_USER };
  if (getCustomerPremOrigin(config)) {
    return {
      profile: await verifyCustomerPremApiKey(apiKey, config, {
        activeOrganizationId,
        signal,
      }),
    };
  }

  const result = await request({
    baseUrl: config.apiBaseUrl,
    credential: apiKey,
    signal,
    ...(attribution && { attribution }),
  });

  if (!result.ok) {
    const metadata = { statusCode: result.status };
    switch (result.status) {
      case HttpStatusCode.BadRequest:
        throw new ResponseError400BadRequest(
          'Factory API key was rejected.',
          metadata
        );
      case HttpStatusCode.Unauthorized:
        throw new ResponseError401Unauthorized(
          'Factory API key was rejected.',
          metadata
        );
      case HttpStatusCode.Forbidden:
        throw new ResponseError403Forbidden(
          'Factory API key was rejected.',
          metadata
        );
      default:
        throw new ResponseError(
          'Factory API key validation failed.',
          result.status,
          metadata
        );
    }
  }

  const { data } = result;
  return {
    profile: toAuthedUser(data),
    ...(attribution && data.attribution && { attribution: data.attribution }),
  };
}

/**
 * Verify an API key through the selected deployment's adapter. Factory uses
 * an identity request (`/whoami` unless the caller supplies another).
 *
 * @param apiKey - The API key to verify (fk-...)
 * @returns Authenticated user info
 * @throws Specific response errors for 400, 401, and 403 responses; a
 * ResponseError preserving every other non-2xx status; or the original
 * transport or successful-response parse error
 */
export async function verifyApiKey(
  apiKey: string,
  config: RuntimeAuthConfig,
  options: VerifyApiKeyOptions = {}
): Promise<AuthedUserProfile> {
  return (await verifyApiKeyIdentity(apiKey, config, options)).profile;
}
