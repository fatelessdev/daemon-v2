import { FactoryRegion } from '@factory/common/shared';

import { getCustomerPremOrigin } from '../prem/config';

import type { RuntimeAuthConfig } from './types';

/**
 * Resolve the backend API base URL the CLI should hit for the given region.
 *
 * Falls back to the global `apiBaseUrl` when the region is not EU or when
 * no EU URL is configured.
 */
export function resolveCliApiBaseUrl(
  config: Pick<RuntimeAuthConfig, 'apiBaseUrl' | 'apiBaseUrlEu' | 'deployment'>,
  region: FactoryRegion
): string {
  return (
    getCustomerPremOrigin(config) ??
    ((region === FactoryRegion.Eu && config.apiBaseUrlEu) || config.apiBaseUrl)
  );
}
