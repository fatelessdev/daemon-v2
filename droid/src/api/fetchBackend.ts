import { MetaError } from '@factory/logging/errors';
import {
  getRegion,
  resolveCliApiBaseUrl,
  getCustomerPremOrigin,
} from '@factory/runtime/auth';
import { AirgapBlockedError } from '@factory/utils/api';

import { getAuthHeadersOrThrow } from '@/api/config';
import { getRuntimeAuthConfig } from '@/environment';

export async function fetchBackend(
  endpoint: string,
  init: RequestInit
): Promise<Response> {
  const config = getRuntimeAuthConfig();
  if (config.airgapEnabled) {
    throw new AirgapBlockedError(endpoint);
  }
  if (getCustomerPremOrigin(config)) {
    throw new MetaError(
      'This hosted operation is unavailable on customer deployments.'
    );
  }
  const region = await getRegion(config);
  const baseUrl = resolveCliApiBaseUrl(config, region);
  // eslint-disable-next-line no-restricted-globals
  return fetch(`${baseUrl}${endpoint}`, init);
}

/**
 * Authenticated transport for Factory API clients that own their endpoint and
 * response schemas.
 */
export async function fetchAuthenticatedBackend(
  endpoint: string,
  init: {
    method: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }
): Promise<Response> {
  const headers = new Headers(init.headers);
  for (const [name, value] of Object.entries(await getAuthHeadersOrThrow())) {
    headers.set(name, value);
  }
  return await fetchBackend(endpoint, {
    ...init,
    headers,
  });
}
