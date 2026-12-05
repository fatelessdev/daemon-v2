import {
  PREM_AUTH_ENDPOINT_PATHS,
  PremApiKeyVerificationResponseSchema,
} from '@factory/common/api/prem';
import { WorkosMembershipRole } from '@factory/common/organization';
import { ACTIVE_ORGANIZATION_HEADER } from '@factory/droid-sdk-core/protocol/droid';
import {
  ResponseError,
  ResponseError403Forbidden,
  ResponseError503ServiceUnavailable,
} from '@factory/logging/errors';

import { parseJsonResponse } from '../common/parse-response';
import { authRequest } from './client';
import { getCustomerPremOrigin } from './config';

import type { AuthedUserProfile, RuntimeAuthConfig } from '../common/types';

/** Normalize a selected deployment's API-key proof into the common key profile. */
export async function verifyCustomerPremApiKey(
  apiKey: string,
  config: RuntimeAuthConfig,
  {
    activeOrganizationId,
    signal,
  }: { activeOrganizationId?: string; signal?: AbortSignal } = {}
): Promise<AuthedUserProfile> {
  const origin = getCustomerPremOrigin(config);
  if (!origin) {
    throw new ResponseError403Forbidden(
      'A customer deployment is required to verify this API key.'
    );
  }

  let response: Response;
  try {
    response = await authRequest(
      { origin, airgapEnabled: config.airgapEnabled },
      new URL(PREM_AUTH_ENDPOINT_PATHS.whoami, origin),
      {
        method: 'GET',
        cache: 'no-store',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          ...(activeOrganizationId !== undefined
            ? { [ACTIVE_ORGANIZATION_HEADER]: activeOrganizationId }
            : {}),
        },
        signal,
      }
    );
  } catch (error) {
    throw new ResponseError503ServiceUnavailable(
      'The customer deployment could not be reached to verify the API key.',
      { errorName: error instanceof Error ? error.name : undefined }
    );
  }
  if (!response.ok) {
    await response.body?.cancel();
    throw new ResponseError(
      'The customer deployment rejected the API key.',
      response.status,
      { statusCode: response.status }
    );
  }
  const result = parseJsonResponse(
    await response.text(),
    PremApiKeyVerificationResponseSchema,
    'customer API-key identity'
  );
  if (
    result.version !== 1 ||
    result.authority !== 'customer-prem' ||
    result.authType !== 'api_key' ||
    (result.principal.kind !== 'service' &&
      result.principal.kind !== 'human') ||
    (result.principal.kind === 'human' &&
      (!result.principal.issuer?.trim() ||
        !Object.values(WorkosMembershipRole).some(
          (role) => role === result.principal.role
        ))) ||
    !result.principal.id.trim() ||
    !result.organization.organizationId.trim()
  ) {
    throw new ResponseError403Forbidden(
      'The customer deployment returned an unsupported API-key identity.'
    );
  }
  if (
    activeOrganizationId !== undefined &&
    activeOrganizationId !== result.organization.organizationId
  ) {
    throw new ResponseError403Forbidden(
      'The API key belongs to a different organization.'
    );
  }
  return {
    authority: 'customer-prem',
    origin,
    principalKind: result.principal.kind,
    ...(result.principal.kind === 'human'
      ? { apiKeyIssuer: result.principal.issuer }
      : {}),
    userId: result.principal.id,
    email: '',
    orgId: result.organization.organizationId,
  };
}
