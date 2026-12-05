/**
 * Factory deployment URL resolution. Reads no process state, so the backend's
 * Edge middleware can import it without the Node-only environment barrel.
 */

import { DeploymentEnv } from '@factory/common/environment';
import {
  DEV_FACTORY_PREM_BASE_URL,
  DEV_FACTORY_PREM_EU_BASE_URL,
  FactoryRegion,
  HttpBaseHostSchema,
  PREPROD_FACTORY_PREM_BASE_URL,
  PREPROD_FACTORY_PREM_EU_BASE_URL,
  PROD_FACTORY_PREM_BASE_URL,
  PROD_FACTORY_PREM_EU_BASE_URL,
  STAGING_FACTORY_PREM_BASE_URL,
  STAGING_FACTORY_PREM_EU_BASE_URL,
} from '@factory/common/shared';

import { getFactoryVercelPreviewOrigin } from '../vercel-preview';

interface FactoryVercelPreviewBaseUrlOptions {
  project: 'backend' | 'prem';
  branch: string;
  region?: FactoryRegion;
}

export function getFactoryVercelPreviewBaseUrl({
  project,
  branch,
  region,
}: FactoryVercelPreviewBaseUrlOptions): string {
  return getFactoryVercelPreviewOrigin(
    project === 'prem' && region === FactoryRegion.Eu ? 'prem-eu' : project,
    branch
  );
}

/** Returns the Factory-managed Prem host for a deployment tier and region. */
export function getManagedPremBaseUrl(
  deploymentEnv: DeploymentEnv,
  region: FactoryRegion | undefined
): string {
  const isEu = region === FactoryRegion.Eu;

  switch (deploymentEnv) {
    case DeploymentEnv.Staging:
      return isEu
        ? STAGING_FACTORY_PREM_EU_BASE_URL
        : STAGING_FACTORY_PREM_BASE_URL;
    case DeploymentEnv.Preprod:
      return isEu
        ? PREPROD_FACTORY_PREM_EU_BASE_URL
        : PREPROD_FACTORY_PREM_BASE_URL;
    case DeploymentEnv.Production:
      return isEu ? PROD_FACTORY_PREM_EU_BASE_URL : PROD_FACTORY_PREM_BASE_URL;
    case DeploymentEnv.Localhost:
    case DeploymentEnv.Preview:
    case DeploymentEnv.Development:
    default:
      return isEu ? DEV_FACTORY_PREM_EU_BASE_URL : DEV_FACTORY_PREM_BASE_URL;
  }
}

/**
 * Whether a configured Prem host is the Factory-managed one for a tier and
 * region, so an organization that persisted the managed URL is not treated
 * as customer hosted. Production-tier deployments also accept the production
 * host, because staging and preprod run on production data. A host that is
 * not a valid HTTP origin is never managed.
 */
export function isManagedPremBaseHost(
  configuredBaseHost: string,
  tier: { deploymentEnv: DeploymentEnv; isProductionTier: boolean },
  region: FactoryRegion | undefined
): boolean {
  const normalized = HttpBaseHostSchema.safeParse(configuredBaseHost);
  if (!normalized.success) return false;
  // Compare origins, not spellings: case and explicit default ports name
  // the same managed server, while a non-default port stays distinct.
  const origin = new URL(normalized.data).origin;
  return (
    origin === getManagedPremBaseUrl(tier.deploymentEnv, region) ||
    (tier.isProductionTier &&
      origin === getManagedPremBaseUrl(DeploymentEnv.Production, region))
  );
}

const LOCAL_PREM_BASE_URL = 'http://localhost:3100';

interface PremTransportBaseUrlOptions {
  configuredBaseHost?: string | null;
  deploymentEnv: DeploymentEnv;
  region: FactoryRegion | undefined;
  useConfiguredBaseUrl: boolean;
  vercelBranch: string | undefined;
}

/**
 * Resolves the URL the hosted backend uses to reach a Prem deployment: the
 * local Prem on localhost, the same-branch Prem preview for a managed host on a
 * Vercel preview, and otherwise the configured or Factory-managed host.
 */
export function resolvePremTransportBaseUrl({
  configuredBaseHost,
  deploymentEnv,
  region,
  useConfiguredBaseUrl,
  vercelBranch,
}: PremTransportBaseUrlOptions): string {
  if (deploymentEnv === DeploymentEnv.Localhost && !useConfiguredBaseUrl) {
    return LOCAL_PREM_BASE_URL;
  }

  const managedBaseHost = getManagedPremBaseUrl(deploymentEnv, region);
  const normalizedBaseHost = HttpBaseHostSchema.parse(
    configuredBaseHost || managedBaseHost
  );
  // Staging and preprod run on the production tier and may encounter a
  // persisted production Prem host; route it to their tier host. Production
  // itself is a no-op.
  if (
    (deploymentEnv === DeploymentEnv.Production ||
      deploymentEnv === DeploymentEnv.Staging ||
      deploymentEnv === DeploymentEnv.Preprod) &&
    normalizedBaseHost ===
      getManagedPremBaseUrl(DeploymentEnv.Production, region)
  ) {
    return managedBaseHost;
  }
  if (
    deploymentEnv === DeploymentEnv.Preview &&
    vercelBranch &&
    normalizedBaseHost === managedBaseHost
  ) {
    return getFactoryVercelPreviewBaseUrl({
      project: 'prem',
      branch: vercelBranch,
      region,
    });
  }

  return normalizedBaseHost;
}
