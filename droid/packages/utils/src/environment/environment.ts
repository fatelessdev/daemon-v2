/**
 * Factory environment utilities
 */

import { FactoryRegion } from '@factory/common/shared';

/**
 * Get the current Factory environment.
 * Defaults to 'production' if FACTORY_ENV is not set.
 */
function getFactoryEnv(): string {
  return process.env.FACTORY_ENV ?? 'production';
}

/**
 * Check if running in production environment.
 */
function isProduction(): boolean {
  return getFactoryEnv() === 'production';
}

/**
 * Check if running in development environment (non-production).
 */
export function isDevelopment(): boolean {
  return !isProduction();
}

/** Swap only canonical Factory hostnames, preserving deployment prefixes. */
export function hostnameForRegion(
  hostname: string,
  globalHostname: string,
  euHostname: string,
  region: FactoryRegion | undefined
): string {
  const fromHostname =
    region === FactoryRegion.Eu ? globalHostname : euHostname;
  const toHostname = region === FactoryRegion.Eu ? euHostname : globalHostname;

  if (hostname === fromHostname) return toHostname;
  if (hostname.endsWith(`.${fromHostname}`)) {
    return `${hostname.slice(0, -fromHostname.length)}${toHostname}`;
  }
  return hostname;
}

export function canonicalBackendApiHostForRegion(
  backendApiHost: string,
  region: FactoryRegion | undefined
): string {
  const url = new URL(backendApiHost);
  const hostname = hostnameForRegion(
    url.hostname,
    'api.factory.ai',
    'api.eu.factory.ai',
    region
  );
  return hostname === url.hostname
    ? backendApiHost
    : backendApiHost.replace(url.hostname, hostname);
}

/**
 * Gates Factory-hosted features, not customer authentication/cloud sync or local sessions.
 * Derive this from the selected deployment rather than treating customer Prem as airgap.
 */
export function areHostedServicesEnabled({
  airgapEnabled,
  customerPrem,
}: {
  airgapEnabled?: boolean;
  customerPrem?: boolean;
}): boolean {
  return airgapEnabled !== true && customerPrem !== true;
}
