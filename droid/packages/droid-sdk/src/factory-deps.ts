import { EnvironmentVariable } from '@factory/environment';
import { RUNTIME_SETTINGS_AUTHORITY_ENV_KEYS } from '@factory/environment/constants';
import { stripFactoryCaBundlesFromEnv } from '@factory/runtime/cli';

import type { ProcessTransportOptions } from '@factory/droid-sdk-core/protocol/droid';

// Mirrors the canonical prefix in apps/cli/src/sandbox/env.ts. Kept here (not
// imported) because packages/droid-sdk cannot depend on the CLI app; this is
// the exec-core spawn seam where the CLI's own strip does not run.
const DROID_WHOLE_PROCESS_SANDBOX_ENV_PREFIX = 'DROID_WHOLE_PROCESS_SANDBOX_';

/**
 * Sanitize a spawned droid child's environment. Sandbox bridge material must
 * not cross into an unattested child, and Factory-managed CA bundles
 * must not be inherited and recursively amplified.
 */
export function sanitizeFactorySpawnEnv(
  env: NodeJS.ProcessEnv
): NodeJS.ProcessEnv {
  const sanitized = stripFactoryCaBundlesFromEnv(env);
  for (const key of RUNTIME_SETTINGS_AUTHORITY_ENV_KEYS) {
    delete sanitized[key];
  }
  for (const key of Object.keys(sanitized)) {
    if (key.startsWith(DROID_WHOLE_PROCESS_SANDBOX_ENV_PREFIX)) {
      delete sanitized[key];
    }
  }
  return sanitized;
}

/**
 * Emit the Runtime overlay authority markers a daemon-spawned child trusts.
 * Uses the same `EnvironmentVariable` names {@link sanitizeFactorySpawnEnv}
 * strips, so an inherited marker can never survive while an approved one is
 * re-applied after sanitization.
 */
export function buildFactoryRuntimeSettingsAuthorityEnv(
  authority: NonNullable<ProcessTransportOptions['runtimeSettingsAuthority']>
): Record<string, string> {
  return {
    [EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_SOURCE]: authority.source,
    [EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_SHA256]: authority.sha256,
  };
}
