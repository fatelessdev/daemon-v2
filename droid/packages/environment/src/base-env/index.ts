import { DeploymentEnv, FactoryEnv } from '@factory/common/environment';

import { FACTORY_ENV_DIRS } from '../constants';
import { EnvironmentError } from '../errors';
import { isTestEnvironment } from '../resolve-universal';

import type { FactoryEnvironmentBase } from '../types';

/**
 * Development-shaped fallback used when a shared package reads the base env
 * in a test that hasn't gone through an app composition root. Keeps parity
 * with the pre-refactor behavior of helpers like getFactoryDirName, which
 * silently returned `.factory-dev` for unseeded callers.
 */
const TEST_BASE_ENV: Readonly<FactoryEnvironmentBase> = Object.freeze({
  env: FactoryEnv.Development,
  deploymentEnv: DeploymentEnv.Development,
  apiBaseUrl: 'https://test.api.factory.ai',
  appBaseUrl: 'https://test.factory.ai',
  downloadsBucket: 'test-downloads.factory.ai',
  downloadsPathPrefix: '',
  factoryDirName: FACTORY_ENV_DIRS[FactoryEnv.Development],
  telemetryIngestBaseUrl: 'https://dev.telemetry.factory.ai',
  publicDownloadsBaseUrl: 'https://downloads.factory.ai',
  isProductionTier: false,
});

let baseEnv: Readonly<FactoryEnvironmentBase> | null = null;

/**
 * Register the canonical base environment for this process.
 *
 * Called automatically by createEnvironment, so apps do not need to invoke
 * it directly. Tests that need to seed a specific base env should call
 * createEnvironment({...}) -- which invokes this as a side effect -- rather
 * than calling setBaseEnv themselves.
 *
 * @internal
 */
export function setBaseEnv(env: FactoryEnvironmentBase): void {
  baseEnv = Object.freeze(env);
}

/**
 * True for build-time / static-analysis tooling that imports app modules
 * without running the app's composition root. Currently:
 *   - Next.js `phase-production-build` (backend `next build`)
 *   - next-rest-framework `openapi:validate` / `openapi:generate` (sets
 *     `OPENAPI_VALIDATE=true` via the backend's npm script)
 * These contexts do not touch the filesystem via base-env fields; falling
 * back to the dev default is safe and matches the pre-refactor behavior
 * of helpers like getFactoryDirName().
 */
function isBuildTimeToolingContext(): boolean {
  return (
    process.env.NEXT_PHASE === 'phase-production-build' ||
    process.env.OPENAPI_VALIDATE === 'true'
  );
}

/**
 * Read the canonical base environment for this process.
 *
 * Safe to call from any shared package in the monorepo (packages/services,
 * packages/daemon-core, packages/droid-core, packages/runtime/auth,
 * packages/updater, etc.). Reads any field declared on FactoryEnvironmentBase.
 *
 * - In production, throws if no app composition root has invoked
 *   createEnvironment() yet. Fails fast instead of silently returning a
 *   dev default.
 * - In test environments (NODE_ENV=test or VITEST_WORKER_ID set) and in
 *   build-time tooling contexts (Next.js build phase, next-rest-framework
 *   OpenAPI generation), returns a frozen development default when nothing
 *   has been seeded -- matches the pre-refactor behavior of helpers like
 *   getFactoryDirName().
 */
export function getBaseEnv(): Readonly<FactoryEnvironmentBase> {
  if (baseEnv) return baseEnv;
  if (isTestEnvironment() || isBuildTimeToolingContext()) return TEST_BASE_ENV;
  throw new EnvironmentError(
    'Base environment has not been initialized. Your app composition root must call createEnvironment() before any shared package reads from the base environment.'
  );
}
