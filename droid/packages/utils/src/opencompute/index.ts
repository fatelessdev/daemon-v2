import { ComputerProviderType } from '@factory/common/api/v0/computers';
import {
  OPENCOMPUTE_BASE_IMAGE_SOURCE_ID_PREFIX,
  OPENCOMPUTE_BUILD_SOURCE_ID_PREFIX,
  OPENCOMPUTE_DEPLOYMENT_PROVIDER_ID_PREFIX,
  OPENCOMPUTE_PROVIDER_ID_PREFIX,
  OPENCOMPUTE_TEMPLATE_SOURCE_ID_PREFIX,
} from '@factory/common/api/v0/environments/constants';
import { LOCAL_COMPUTE_GATEWAY_BASE_URL } from '@factory/common/compute-gateway';
import {
  DEV_FACTORY_RELAY_BASE_URL,
  PROD_FACTORY_RELAY_BASE_URL,
} from '@factory/common/shared';
import { DeploymentEnv, isProductionTier } from '@factory/environment';

import { OpenComputePublicApi } from './enums';

import type { OpenComputeProviderType } from './types';
import type { ComputeDeployment } from '@factory/common/api/organization/compute-deployments';

export { OpenComputePublicApi } from './enums';
export type { OpenComputeProviderType } from './types';

/** Matches OpenCompute's go-containerregistry repository spelling without resolving tags. */
export function canonicalBuildBaseImage(reference: string): string {
  const [name = '', digest] = reference.split('@');
  const repository = digest ? name : name.slice(0, name.lastIndexOf(':'));
  const separator = repository.indexOf('/');
  const first = separator < 0 ? '' : repository.slice(0, separator);
  const explicitRegistry =
    first.includes('.') || first.includes(':') || first === 'localhost';
  const registry = explicitRegistry ? first : 'index.docker.io';
  const path = explicitRegistry ? repository.slice(separator + 1) : repository;
  const canonicalRegistry =
    registry === 'docker.io' ? 'index.docker.io' : registry;
  const canonicalPath =
    canonicalRegistry === 'index.docker.io' && !path.includes('/')
      ? `library/${path}`
      : path;
  return `${canonicalRegistry}/${canonicalPath}${digest ? `@${digest}` : ''}`;
}

/** Shared policy family, not a contract-version selector. */
export function isOpenComputeProviderType(
  value: unknown
): value is OpenComputeProviderType {
  return (
    value === ComputerProviderType.OpenComputeAlpha ||
    value === ComputerProviderType.OpenComputeV1
  );
}

/** Historical deployments always use Alpha, regardless of their service version. */
export function getOpenComputeDeploymentProviderType(
  deployment: Pick<ComputeDeployment, 'providerType'>
): OpenComputeProviderType {
  return deployment.providerType ?? ComputerProviderType.OpenComputeAlpha;
}

/**
 * Selects the public API generation for a concrete OpenCompute provider. A
 * missing provider is a historical Alpha deployment, whatever its service
 * version reports.
 */
export function getOpenComputePublicApi(
  providerType?: OpenComputeProviderType
): OpenComputePublicApi {
  return providerType === ComputerProviderType.OpenComputeV1
    ? OpenComputePublicApi.V1
    : OpenComputePublicApi.V1Alpha1;
}

/**
 * Identifies a deployment for catalog outages or sources without a driver-qualified
 * provider ID. Deployment IDs remain unencoded in this wire format.
 */
export function toOpenComputeDeploymentProviderId(
  deploymentId: string
): string {
  return `${OPENCOMPUTE_DEPLOYMENT_PROVIDER_ID_PREFIX}${deploymentId}`;
}

export function toOpenComputeProviderId({
  deploymentId,
  driverInstanceId,
}: {
  deploymentId: string;
  driverInstanceId: string;
}): string {
  return `${OPENCOMPUTE_PROVIDER_ID_PREFIX}${encodeURIComponent(
    deploymentId
  )}:${encodeURIComponent(driverInstanceId)}`;
}

const ENCODED_ENVIRONMENT_ID_PREFIXES = [
  OPENCOMPUTE_BASE_IMAGE_SOURCE_ID_PREFIX,
  OPENCOMPUTE_BUILD_SOURCE_ID_PREFIX,
  OPENCOMPUTE_TEMPLATE_SOURCE_ID_PREFIX,
];
// Legacy Alpha template IDs (`opencompute:<deployment>:<template>`) were never encoded.
const LEGACY_TEMPLATE_ENVIRONMENT_ID_PREFIX = 'opencompute:';

/**
 * Reads the deployment segment that every OpenCompute environment ID format
 * carries second, so a selection can be routed to its deployment before that
 * deployment's provider parses and validates the rest.
 */
export function parseOpenComputeEnvironmentDeploymentId(
  environmentId: string
): string | undefined {
  const parts = environmentId.split(':');
  if (parts.length < 3) return undefined;
  const prefix = `${parts[0]}:`;
  const segment = parts[1];
  if (segment === undefined) return undefined;
  if (prefix === LEGACY_TEMPLATE_ENVIRONMENT_ID_PREFIX) {
    return segment.length > 0 ? segment : undefined;
  }
  if (!ENCODED_ENVIRONMENT_ID_PREFIXES.includes(prefix)) return undefined;
  let deploymentId: string;
  try {
    deploymentId = decodeURIComponent(segment);
  } catch (error) {
    if (error instanceof URIError) return undefined;
    throw error;
  }
  return deploymentId.length > 0 ? deploymentId : undefined;
}

/** Matches environments built from a base image, pinned or tracked. */
export function isOpenComputeBuildEnvironmentId(id: string): boolean {
  return (
    id.startsWith(OPENCOMPUTE_BUILD_SOURCE_ID_PREFIX) ||
    id.startsWith(OPENCOMPUTE_BASE_IMAGE_SOURCE_ID_PREFIX)
  );
}

/** Matches a media type while allowing parameters, whitespace, and case. */
export function matchesMediaType(
  headers: Headers,
  expectedMediaType: string
): boolean {
  return (
    headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() ===
    expectedMediaType.toLowerCase()
  );
}

/** Resolves the Compute Gateway audience for an environment. */
export function resolveComputeGatewayBaseUrl(
  deploymentEnv: DeploymentEnv
): string {
  if (deploymentEnv === DeploymentEnv.Localhost) {
    return LOCAL_COMPUTE_GATEWAY_BASE_URL;
  }
  const relayBaseUrl = isProductionTier(deploymentEnv)
    ? PROD_FACTORY_RELAY_BASE_URL
    : DEV_FACTORY_RELAY_BASE_URL;
  return relayBaseUrl.replace(/^ws/, 'http');
}

/**
 * Produces the stable comparison form used for active deployment names.
 *
 * The upper-then-lower mapping approximates Unicode case folding more closely
 * than lowercasing alone, while remaining deterministic across locales.
 */
export function normalizeComputeDeploymentName(name: string): string {
  return name.normalize('NFKC').trim().toUpperCase().toLowerCase();
}

/** Returns the deterministic SHA-256 document ID for a name reservation. */
export async function getComputeDeploymentNameReservationId({
  organizationId,
  name,
}: {
  organizationId: string;
  name: string;
}): Promise<string> {
  const input = JSON.stringify([
    organizationId,
    normalizeComputeDeploymentName(name),
  ]);
  const digest = await globalThis.crypto.subtle.digest(
    'SHA-256',
    new TextEncoder().encode(input)
  );
  return Array.from(new Uint8Array(digest), (byte) =>
    byte.toString(16).padStart(2, '0')
  ).join('');
}
