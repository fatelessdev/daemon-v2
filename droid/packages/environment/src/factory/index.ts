import { DeploymentEnv, FactoryEnv } from '@factory/common/environment';
import { FactoryRegion } from '@factory/common/shared/enums';

import { setBaseEnv } from '../base-env';
import { FACTORY_ENV_DIRS, TEST_DEFAULTS } from '../constants';
import { EnvironmentError } from '../errors';
import { isTestEnvironment } from '../resolve-universal';

import type {
  EnvironmentInput,
  FactoryEnvironment,
  FactoryEnvType,
  ResolveDeploymentEnvOptions,
} from '../types';

const VALID_ENVS = Object.values(FactoryEnv);
const VALID_DEPLOYMENT_ENVS = Object.values(DeploymentEnv);
const VALID_REGIONS = Object.values(FactoryRegion);
const VALID_ENV_SET = new Set<string>(VALID_ENVS);
const VALID_DEPLOYMENT_ENV_SET = new Set<string>(VALID_DEPLOYMENT_ENVS);
const VALID_REGION_SET = new Set<string>(VALID_REGIONS);

function isDeploymentEnv(value: string): value is DeploymentEnv {
  return VALID_DEPLOYMENT_ENV_SET.has(value);
}
const EMPTY_EXTRAS: Record<string, never> = {};

const FACTORY_TO_DEPLOYMENT_ENV: Record<FactoryEnv, DeploymentEnv> = {
  [FactoryEnv.Development]: DeploymentEnv.Development,
  [FactoryEnv.Production]: DeploymentEnv.Production,
};

/**
 * Type guard to check if a value is a valid FactoryEnvType.
 */
function isValidFactoryEnv(value: unknown): value is FactoryEnvType {
  return typeof value === 'string' && VALID_ENV_SET.has(value);
}

/**
 * Parse and validate a Factory environment string.
 * Falls back to test defaults when running in test environment.
 */
export function parseFactoryEnv(value: string | undefined): FactoryEnvType {
  if (isValidFactoryEnv(value)) {
    return value;
  }

  // Fall back to test default when running in test environment
  if (isTestEnvironment()) {
    return TEST_DEFAULTS.env;
  }

  throw new EnvironmentError(
    `FACTORY_ENV must be one of: ${VALID_ENVS.join(', ')}`,
    {
      value: value ?? 'undefined',
      allowedValues: VALID_ENVS,
    }
  );
}

/**
 * Type guard to check if a value is a valid DeploymentEnv.
 */
function isValidDeploymentEnv(value: unknown): value is DeploymentEnv {
  return typeof value === 'string' && VALID_DEPLOYMENT_ENV_SET.has(value);
}

/**
 * Parse and validate a deployment environment string.
 * Falls back to test defaults when running in test environment.
 */
export function parseDeploymentEnv(value: string | undefined): DeploymentEnv {
  if (isValidDeploymentEnv(value)) {
    return value;
  }

  // Fall back to test default when running in test environment
  if (isTestEnvironment()) {
    return TEST_DEFAULTS.deploymentEnv;
  }

  throw new EnvironmentError(
    `FACTORY_DEPLOYMENT_ENV must be one of: ${VALID_DEPLOYMENT_ENVS.join(', ')}`,
    {
      value: value ?? 'undefined',
      allowedValues: VALID_DEPLOYMENT_ENVS,
    }
  );
}

/**
 * Type guard to check if a value is a valid FactoryRegion.
 */
function isValidFactoryRegion(value: unknown): value is FactoryRegion {
  return typeof value === 'string' && VALID_REGION_SET.has(value);
}

/**
 * Parse and validate a Factory region string.
 * Empty/undefined returns Global; unknown non-empty values throw.
 */
export function parseFactoryRegion(value: string | undefined): FactoryRegion {
  if (isValidFactoryRegion(value)) {
    return value;
  }

  if (value !== undefined && value.length > 0) {
    throw new EnvironmentError('Invalid FACTORY_REGION value', {
      value,
      allowedValues: VALID_REGIONS,
    });
  }

  return FactoryRegion.Global;
}

/**
 * Resolve a string to a DeploymentEnv value.
 *
 * 1. If value is a valid DeploymentEnv, return it directly
 * 2. If value matches an alias from options.aliases, return the mapped value
 * 3. Otherwise return options.default ?? DeploymentEnv.Localhost
 */
export function resolveDeploymentEnv(
  value: string | undefined,
  options?: ResolveDeploymentEnvOptions
): DeploymentEnv {
  if (value && isDeploymentEnv(value)) {
    return value;
  }

  if (value && options?.aliases?.[value] !== undefined) {
    return options.aliases[value];
  }

  return options?.default ?? DeploymentEnv.Localhost;
}

/**
 * Map a DeploymentEnv to the two-tier FactoryEnv.
 *
 * Production, Staging, and Preprod all map to FactoryEnv.Production.
 * Localhost and Development map to FactoryEnv.Development.
 */
export function getFactoryEnv(deploymentEnv: DeploymentEnv): FactoryEnv {
  switch (deploymentEnv) {
    case DeploymentEnv.Production:
    case DeploymentEnv.Staging:
    case DeploymentEnv.Preprod:
      return FactoryEnv.Production;
    case DeploymentEnv.Localhost:
    case DeploymentEnv.Development:
    default:
      return FactoryEnv.Development;
  }
}

/**
 * Returns true if the given `DeploymentEnv` represents the production tier
 * (Production, Staging, or Preprod). Centralizes the DeploymentEnv → tier
 * mapping so adding new `DeploymentEnv` values has a single, central place
 * to update.
 *
 * Equivalent to the precomputed `isProductionTier` field on
 * `FactoryEnvironment` for the active env.
 */
export function isProductionTier(deploymentEnv: DeploymentEnv): boolean {
  return getFactoryEnv(deploymentEnv) === FactoryEnv.Production;
}

/**
 * Create an immutable FactoryEnvironment from input values.
 * Returns a base environment with empty extras.
 */
export function createEnvironment(
  input: EnvironmentInput
): Readonly<FactoryEnvironment> {
  if (!input.apiBaseUrl) {
    throw new EnvironmentError('apiBaseUrl is required');
  }
  if (!input.appBaseUrl) {
    throw new EnvironmentError('appBaseUrl is required');
  }
  if (!input.downloadsBucket) {
    throw new EnvironmentError('downloadsBucket is required');
  }

  const deploymentEnv =
    input.deploymentEnv ?? FACTORY_TO_DEPLOYMENT_ENV[input.env];
  const productionTier = input.env === FactoryEnv.Production;
  const env = Object.freeze({
    env: input.env,
    deploymentEnv,
    apiBaseUrl: input.apiBaseUrl,
    appBaseUrl: input.appBaseUrl,
    downloadsBucket: input.downloadsBucket,
    downloadsPathPrefix: input.downloadsPathPrefix,
    ...(input.downloadsEndpoint !== undefined && {
      downloadsEndpoint: input.downloadsEndpoint,
    }),
    factoryDirName: FACTORY_ENV_DIRS[input.env],
    telemetryIngestBaseUrl:
      input.telemetryIngestBaseUrl ??
      (productionTier
        ? 'https://telemetry.factory.ai'
        : 'https://dev.telemetry.factory.ai'),
    publicDownloadsBaseUrl:
      input.publicDownloadsBaseUrl ?? 'https://downloads.factory.ai',
    isProductionTier: productionTier,
    featureFlagsSnapshotPath: input.featureFlagsSnapshotPath,
    featureFlagsOverrides: input.featureFlagsOverrides,
    extras: EMPTY_EXTRAS,
  });
  // Register this env as the canonical base env so shared packages can
  // read FactoryEnvironmentBase fields (factoryDirName, deploymentEnv, etc.)
  // via getBaseEnv() without needing their own set*Resolver seam.
  setBaseEnv(env);
  return env;
}
