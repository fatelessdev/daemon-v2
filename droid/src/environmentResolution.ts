import { EnvironmentError } from '@factory/environment';
import {
  EnvironmentVariable,
  TEST_DEFAULTS,
} from '@factory/environment/constants';

import type { EnvironmentVariableName } from '@factory/environment';
import type { RuntimeAuthConfig } from '@factory/runtime/auth';

// Build-time defines injected by bun build --define in scripts/build-sea.ts.
// The typeof checks keep unbundled development and test imports safe.
declare const __FACTORY_ENV__: string | undefined;
declare const __FACTORY_DEPLOYMENT_ENV__: string | undefined;
declare const __FACTORY_API_BASE_URL__: string | undefined;
declare const __FACTORY_API_BASE_URL_EU__: string | undefined;
declare const __FACTORY_APP_BASE_URL__: string | undefined;
declare const __FACTORY_DOWNLOADS_BUCKET__: string | undefined;
declare const __FACTORY_DOWNLOADS_PREFIX__: string | undefined;
declare const __FACTORY_AUTO_UPDATE_ENABLED__: boolean | undefined;
declare const __FACTORY_AIRGAP_ENABLED__: boolean | undefined;

const BUILD_DEFINES = {
  env: typeof __FACTORY_ENV__ !== 'undefined' ? __FACTORY_ENV__ : undefined,
  deploymentEnv:
    typeof __FACTORY_DEPLOYMENT_ENV__ !== 'undefined'
      ? __FACTORY_DEPLOYMENT_ENV__
      : undefined,
  apiBaseUrl:
    typeof __FACTORY_API_BASE_URL__ !== 'undefined'
      ? __FACTORY_API_BASE_URL__
      : undefined,
  apiBaseUrlEu:
    typeof __FACTORY_API_BASE_URL_EU__ !== 'undefined'
      ? __FACTORY_API_BASE_URL_EU__
      : undefined,
  appBaseUrl:
    typeof __FACTORY_APP_BASE_URL__ !== 'undefined'
      ? __FACTORY_APP_BASE_URL__
      : undefined,
  downloadsBucket:
    typeof __FACTORY_DOWNLOADS_BUCKET__ !== 'undefined'
      ? __FACTORY_DOWNLOADS_BUCKET__
      : undefined,
  downloadsPrefix:
    typeof __FACTORY_DOWNLOADS_PREFIX__ !== 'undefined'
      ? __FACTORY_DOWNLOADS_PREFIX__
      : undefined,
  autoUpdateEnabled:
    typeof __FACTORY_AUTO_UPDATE_ENABLED__ !== 'undefined'
      ? __FACTORY_AUTO_UPDATE_ENABLED__
      : undefined,
  airgapEnabled:
    typeof __FACTORY_AIRGAP_ENABLED__ !== 'undefined'
      ? __FACTORY_AIRGAP_ENABLED__
      : undefined,
} satisfies Record<string, string | boolean | undefined>;

function isTestRuntime(source: NodeJS.ProcessEnv): boolean {
  return source.NODE_ENV === 'test' || source.VITEST_WORKER_ID != null;
}

function getTestDefault(name: EnvironmentVariableName): string | undefined {
  switch (name) {
    case EnvironmentVariable.FACTORY_API_BASE_URL:
      return TEST_DEFAULTS.apiBaseUrl;
    case EnvironmentVariable.FACTORY_API_BASE_URL_EU:
      return TEST_DEFAULTS.apiBaseUrlEu;
    case EnvironmentVariable.FACTORY_APP_BASE_URL:
      return TEST_DEFAULTS.appBaseUrl;
    case EnvironmentVariable.FACTORY_DOWNLOADS_BUCKET:
      return TEST_DEFAULTS.downloadsBucket;
    case EnvironmentVariable.FACTORY_DOWNLOADS_PREFIX:
      return TEST_DEFAULTS.downloadsPathPrefix;
    default:
      return undefined;
  }
}

function resolveValue(options: {
  source: NodeJS.ProcessEnv;
  name: EnvironmentVariableName;
  define?: string;
  fallback?: string;
}): string | undefined {
  const { source, name, define, fallback } = options;
  const value = source[name] ?? define;
  if (value) return value;

  if (isTestRuntime(source)) {
    const testDefault = getTestDefault(name);
    if (testDefault !== undefined) return testDefault;
  }

  return fallback;
}

/**
 * Whether this process is a published release build rather than a source
 * checkout (`npm run dev:cli`, `droid-dev`, tests). Only the published
 * artifacts inject the `__FACTORY_*` defines (`scripts/build-sea.ts` for the
 * SEA binaries, `scripts/bundle.ts` for the npm bundle), so their presence is
 * the signal. A source checkout still carries `package.json`'s last release
 * version, which must not be mistaken for the code actually running.
 */
export function isReleaseBuild(
  buildDefines: Partial<typeof BUILD_DEFINES> = BUILD_DEFINES
): boolean {
  return buildDefines.env !== undefined;
}

/**
 * Whether this build was compiled with auto-update off
 * (`__FACTORY_AUTO_UPDATE_ENABLED__` is false), as every SEA built without
 * `build-sea --auto-update` is. The environment can still re-enable it at
 * runtime.
 */
export function isAutoUpdateCompiledOut(
  buildDefines: Partial<typeof BUILD_DEFINES> = BUILD_DEFINES
): boolean {
  return buildDefines.autoUpdateEnabled === false;
}

/**
 * Whether a boolean-ish environment variable reads as enabled.
 */
export function isEnvFlagEnabled(raw: string | undefined): boolean {
  return raw === 'true' || raw === '1';
}

function resolveAutoUpdateEnabled(
  source: NodeJS.ProcessEnv,
  buildDefines: Partial<typeof BUILD_DEFINES>
): boolean {
  const envValue =
    source[EnvironmentVariable.FACTORY_DROID_AUTO_UPDATE_ENABLED];
  if (envValue === 'false' || envValue === '0') return false;
  if (isEnvFlagEnabled(envValue)) return true;
  return buildDefines.autoUpdateEnabled ?? true;
}

function isAirgapRequested(source: NodeJS.ProcessEnv): boolean {
  return isEnvFlagEnabled(
    (
      resolveValue({
        source,
        name: EnvironmentVariable.FACTORY_AIRGAP_ENABLED,
        fallback: '',
      }) ?? ''
    ).toLowerCase()
  );
}

/**
 * Resolves airgap mode. A build compiled with `--airgap`
 * (`__FACTORY_AIRGAP_ENABLED__`) is the airgap distribution and is always
 * airgapped. Every other release build reports usage to Factory, so the
 * FACTORY_AIRGAP_ENABLED flag turns airgap on only in a source checkout (dev
 * runs, tests). Pure and cheap, so pre-render surfaces (the Header snapshot)
 * may call it directly; `environment.ts` consumes the same resolution,
 * keeping the two views identical by construction.
 */
export function resolveAirgapEnabled(
  source: NodeJS.ProcessEnv,
  buildDefines: Partial<typeof BUILD_DEFINES> = BUILD_DEFINES
): boolean {
  if (buildDefines.airgapEnabled === true) return true;
  return !isReleaseBuild(buildDefines) && isAirgapRequested(source);
}

/**
 * Refuses FACTORY_AIRGAP_ENABLED on a build that cannot honor it: starting
 * anyway would run with the usage reporting the operator asked to turn off.
 * The process entry and the environment load both call this.
 */
export function assertAirgapSupported(
  source: NodeJS.ProcessEnv,
  buildDefines: Partial<typeof BUILD_DEFINES> = BUILD_DEFINES
): void {
  if (
    isAirgapRequested(source) &&
    !resolveAirgapEnabled(source, buildDefines)
  ) {
    throw new EnvironmentError(
      'FACTORY_AIRGAP_ENABLED is set, but this build of Droid does not support Airgap Mode: standard builds always report usage to Factory. Unset FACTORY_AIRGAP_ENABLED, or install the Factory airgap distribution if your organization is licensed for airgap deployments.'
    );
  }
}

/**
 * Pure resolution of the CLI's environment values from an explicit source
 * plus build-time defines (env wins over defines; test defaults fill gaps
 * under a test runtime). Resolution only: it caches nothing, validates
 * nothing, and seeds no shared package state — `environment.ts` is the only
 * composition root that parses this output through the schema and owns the
 * process-wide instance.
 */
export function resolveCliEnvironment({
  source,
  buildDefines = BUILD_DEFINES,
}: {
  source: NodeJS.ProcessEnv;
  buildDefines?: Partial<typeof BUILD_DEFINES>;
}) {
  const airgapEnabled = resolveAirgapEnabled(source, buildDefines);
  return {
    isCi: source.GITHUB_ACTIONS === 'true' || isEnvFlagEnabled(source.CI),
    isEvaluationTrial: isEnvFlagEnabled(
      source[EnvironmentVariable.FACTORY_EVALUATION_TRIAL]
    ),
    factoryEnv: source[EnvironmentVariable.FACTORY_ENV] ?? buildDefines.env,
    deploymentEnv:
      source[EnvironmentVariable.FACTORY_DEPLOYMENT_ENV] ??
      buildDefines.deploymentEnv,
    apiBaseUrl: resolveValue({
      source,
      name: EnvironmentVariable.FACTORY_API_BASE_URL,
      define: buildDefines.apiBaseUrl,
    }),
    apiBaseUrlEu: resolveValue({
      source,
      name: EnvironmentVariable.FACTORY_API_BASE_URL_EU,
      define: buildDefines.apiBaseUrlEu,
    }),
    appBaseUrl: resolveValue({
      source,
      name: EnvironmentVariable.FACTORY_APP_BASE_URL,
      define: buildDefines.appBaseUrl,
    }),
    downloadsBucket: resolveValue({
      source,
      name: EnvironmentVariable.FACTORY_DOWNLOADS_BUCKET,
      define: buildDefines.downloadsBucket,
    }),
    downloadsPathPrefix:
      resolveValue({
        source,
        name: EnvironmentVariable.FACTORY_DOWNLOADS_PREFIX,
        define: buildDefines.downloadsPrefix,
        fallback: '',
      }) ?? '',
    featureFlagsSnapshotPath: resolveValue({
      source,
      name: EnvironmentVariable.FACTORY_FEATURE_FLAGS_SNAPSHOT_PATH,
    }),
    featureFlagsOverrides: resolveValue({
      source,
      name: EnvironmentVariable.FACTORY_FEATURE_FLAGS_OVERRIDES,
    }),
    telemetryIngestBaseUrl: resolveValue({
      source,
      name: EnvironmentVariable.FACTORY_TELEMETRY_INGEST_BASE_URL,
    }),
    publicDownloadsBaseUrl: resolveValue({
      source,
      name: EnvironmentVariable.FACTORY_PUBLIC_DOWNLOADS_BASE_URL,
    }),
    autoUpdateEnabled: resolveAutoUpdateEnabled(source, buildDefines),
    tuiDebug:
      resolveValue({
        source,
        name: EnvironmentVariable.FACTORY_TUI_DEBUG,
      }) === 'true',
    runtimeAuth: {
      workosBaseUrl: resolveValue({
        source,
        name: EnvironmentVariable.FACTORY_WORKOS_BASE_URL,
      }),
      apiKey: resolveValue({
        source,
        name: EnvironmentVariable.FACTORY_API_KEY,
      }),
      testingBypassTokenPassword: isTestRuntime(source)
        ? resolveValue({
            source,
            name: EnvironmentVariable.TESTING_BYPASS_TOKEN_PASSWORD,
          })
        : undefined,
      disableKeyring: isEnvFlagEnabled(
        (
          resolveValue({
            source,
            name: EnvironmentVariable.FACTORY_DISABLE_KEYRING,
            fallback: '',
          }) ?? ''
        ).toLowerCase()
      ),
      airgapEnabled,
      attentionPublishingDisabled: isEnvFlagEnabled(
        (
          resolveValue({
            source,
            name: EnvironmentVariable.FACTORY_DISABLE_ATTENTION_PUBLISHING,
            fallback: '',
          }) ?? ''
        ).toLowerCase()
      ),
      attentionTestHarness:
        source[EnvironmentVariable.E2E_MOCK_LLM] === 'true' &&
        !isEnvFlagEnabled(
          (
            source[
              EnvironmentVariable.FACTORY_E2E_ALLOW_ATTENTION_PUBLISHING
            ] ?? ''
          ).toLowerCase()
        ),
    },
  };
}

/**
 * Projects resolved environment values into the shape
 * `@factory/runtime/auth` consumes. Pure; the caller decides when to seed
 * the runtime auth package with it.
 */
export function createRuntimeAuthConfig(environment: {
  apiBaseUrl: string;
  apiBaseUrlEu?: string;
  runtimeAuth: Omit<RuntimeAuthConfig, 'apiBaseUrl' | 'apiBaseUrlEu'>;
}): RuntimeAuthConfig {
  return {
    apiBaseUrl: environment.apiBaseUrl,
    apiBaseUrlEu: environment.apiBaseUrlEu,
    ...environment.runtimeAuth,
  };
}
