import { FactoryEnv } from '@factory/common/environment';
import { MetaError } from '@factory/common/errors';
import {
  DEV_WORKOS_CLIENT_ID,
  PROD_WORKOS_CLIENT_ID,
} from '@factory/common/workos';
import { parseFactoryEnv } from '@factory/environment/factory';

import type { WorkosConfig, WorkosConfigInput } from '../types';

const FACTORY_ENV_VALUES = new Set(Object.values(FactoryEnv));

/**
 * Returns the public WorkOS client ID for the given factory env. Used internally
 * by `buildWorkosConfig` to resolve the hardcoded public Factory client.
 */
function getPublicWorkosClientId(factoryEnv: FactoryEnv): string {
  return factoryEnv === FactoryEnv.Production
    ? PROD_WORKOS_CLIENT_ID
    : DEV_WORKOS_CLIENT_ID;
}

/**
 * Build a `WorkosConfig` from raw input. Defaults `factoryEnv` to
 * `FactoryEnv.Development` when omitted, and resolves the client ID
 * from the hardcoded public Factory client for the resolved env.
 * Throws a `MetaError` when `factoryEnv` is not a valid `FactoryEnv`.
 */
export function buildWorkosConfig(input: WorkosConfigInput): WorkosConfig {
  const factoryEnv = input.factoryEnv ?? FactoryEnv.Development;
  if (!FACTORY_ENV_VALUES.has(factoryEnv)) {
    throw new MetaError('Invalid WorkOS config factoryEnv', {
      allowedValues: Object.values(FactoryEnv),
      source: 'factoryEnv',
    });
  }
  return {
    clientId: getPublicWorkosClientId(factoryEnv),
    factoryEnv,
  };
}

let seededWorkosConfig: WorkosConfig | null = null;

export function setWorkosConfig(config: WorkosConfig): void {
  seededWorkosConfig = config;
}

function buildWorkosConfigFromProcessEnv(): WorkosConfig {
  // eslint-disable-next-line factory/no-direct-process-env -- seeded DI config file
  const factoryEnv = parseFactoryEnv(process.env.FACTORY_ENV);
  return buildWorkosConfig({ factoryEnv });
}

export function getWorkosConfig(): WorkosConfig {
  if (!seededWorkosConfig) {
    seededWorkosConfig = buildWorkosConfigFromProcessEnv();
  }

  return seededWorkosConfig;
}
