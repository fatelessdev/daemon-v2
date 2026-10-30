import {
  MetaError,
  ResponseError400BadRequest,
  ResponseError403Forbidden,
} from '@factory/logging/errors';

import type { PremAuthTargetConfig } from './types';
import type { RuntimeAuthConfig } from '../common/types';

/** Deliberately a small development-host allowlist, not every loopback address. */
function isLocalDevelopmentHost(hostname: string): boolean {
  return ['localhost', '127.0.0.1', '[::1]'].includes(
    hostname.replace(/\.$/u, '')
  );
}

/** Reject URL parser normalization of userinfo, backslashes, and whitespace. */
function parseEndpoint(input: string, allowLocalHttp: boolean): URL {
  let url: URL;
  try {
    url = new URL(input);
  } catch (error) {
    // URL errors may carry the original input, including forbidden userinfo.
    throw new ResponseError400BadRequest('The authentication URL is invalid.', {
      errorName: error instanceof Error ? error.name : undefined,
    });
  }
  if (/\s/u.test(input)) {
    throw new ResponseError400BadRequest(
      'The authentication URL must not contain whitespace.'
    );
  }
  if (input.includes('\\')) {
    throw new ResponseError400BadRequest(
      'The authentication URL must not contain backslashes.'
    );
  }
  if (url.username || url.password || input.split('/')[2]?.includes('@')) {
    throw new ResponseError400BadRequest(
      'The authentication URL must not contain credentials.'
    );
  }
  if (input.includes('#')) {
    throw new ResponseError400BadRequest(
      'The authentication URL must not contain a fragment.'
    );
  }
  if (
    url.protocol !== 'https:' &&
    !(
      allowLocalHttp &&
      url.protocol === 'http:' &&
      isLocalDevelopmentHost(url.hostname)
    )
  ) {
    throw new ResponseError400BadRequest(
      'Authentication requires HTTPS (HTTP is allowed only for local development).'
    );
  }
  return url;
}

/** Normalize a customer hostname to an origin, not an application path prefix. */
export function canonicalizePremOrigin(input: string): string {
  const trimmed = input.trim();
  const candidate = trimmed.includes('://') ? trimmed : `https://${trimmed}`;
  const url = parseEndpoint(candidate, true);
  if (!/^[a-z][a-z\d+.-]*:\/\/[^/?#]+\/?$/iu.test(candidate)) {
    throw new ResponseError400BadRequest(
      'The Prem hostname must not contain a path or query.'
    );
  }
  if (url.hostname.endsWith('.')) {
    url.hostname = url.hostname.slice(0, -1);
  }
  return url.origin;
}

/** IdP endpoints may have paths and queries, but cannot redirect credentials. */
export function validatePremIdpUrl(
  input: string,
  config: PremAuthTargetConfig
): string {
  const origin = new URL(canonicalizePremOrigin(config.origin));
  return parseEndpoint(
    input,
    origin.protocol === 'http:' && isLocalDevelopmentHost(origin.hostname)
  ).href;
}

/** Airgap is a network veto even when an internal caller supplies a Prem target. */
export function assertPremNetworkEnabled(config: PremAuthTargetConfig): void {
  if (config.airgapEnabled) {
    throw new ResponseError403Forbidden(
      'Prem authentication is unavailable in airgap mode.'
    );
  }
}

/** Authentication authority, not the Factory-managed Prem routing hint. */
export function getCustomerPremOrigin(
  config: Pick<RuntimeAuthConfig, 'deployment'>
): string | undefined {
  return config.deployment?.kind === 'customer-prem'
    ? canonicalizePremOrigin(config.deployment.origin)
    : undefined;
}

/** Surfaces that still depend on unscoped Factory identity must fail closed. */
export function assertFactoryAuth(config: RuntimeAuthConfig): void {
  if (!config.airgapEnabled && getCustomerPremOrigin(config)) {
    throw new MetaError(
      'Customer deployment identity and process isolation are not enabled yet.'
    );
  }
}
