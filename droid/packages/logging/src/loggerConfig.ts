import { DeploymentEnv } from '@factory/common/environment';
import { MetaError } from '@factory/common/errors';
import { resolveDeploymentEnv } from '@factory/environment/factory';

import type {
  LoggerConfig,
  LoggerConfigInput,
  LogToConsoleFunction,
} from './types';

const TRUTHY_VALUES = new Set(['true', '1', 'yes', 'on']);
const FALSY_VALUES = new Set(['false', '0', 'no', 'off']);

function parseBoolean(
  value: boolean | string | undefined
): boolean | undefined {
  if (typeof value === 'boolean') {
    return value;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim().toLowerCase();
  if (TRUTHY_VALUES.has(normalized)) return true;
  if (FALSY_VALUES.has(normalized)) return false;
  return undefined;
}

function parseString(value: string | undefined): string | undefined {
  return value && value.length > 0 ? value : undefined;
}

const DEPLOYMENT_ENV_VALUES = new Set(Object.values(DeploymentEnv));

function assertOptionalString(
  value: unknown,
  field: keyof LoggerConfigInput
): asserts value is string | undefined {
  if (value !== undefined && typeof value !== 'string') {
    throw new MetaError('Invalid logger config field type', {
      allowedValues: ['string'],
      source: field,
    });
  }
}

function assertOptionalBooleanOrString(
  value: unknown,
  field: keyof LoggerConfigInput
): asserts value is boolean | string | undefined {
  if (
    value !== undefined &&
    typeof value !== 'boolean' &&
    typeof value !== 'string'
  ) {
    throw new MetaError('Invalid logger config field type', {
      allowedValues: ['boolean', 'string'],
      source: field,
    });
  }
}

/**
 * Config literals are the only sanctioned input. Requiring a plain object
 * rejects Date/Map/Set/Promise (and array) inputs that a bare
 * `typeof === 'object'` guard would silently admit as an all-defaults config.
 */
function isPlainObject(value: unknown): boolean {
  if (typeof value !== 'object' || value === null) {
    return false;
  }
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function buildLoggerConfig(input: LoggerConfigInput): LoggerConfig {
  if (!isPlainObject(input)) {
    throw new MetaError('Invalid logger config', {
      allowedValues: ['object'],
      source: 'loggerConfig',
    });
  }
  // Read every field exactly once: a getter-backed input cannot swap values
  // between validation and the returned config.
  const {
    deploymentEnv,
    sentryEnabled,
    backendApiHost,
    githubSha,
    nextRuntime,
    logTimestamps,
    disableConsoleLogsInTests,
    logToConsole,
  } = input;
  if (
    deploymentEnv !== undefined &&
    !DEPLOYMENT_ENV_VALUES.has(deploymentEnv)
  ) {
    throw new MetaError('Invalid logger config field value', {
      allowedValues: Object.values(DeploymentEnv),
      source: 'deploymentEnv',
    });
  }
  assertOptionalString(sentryEnabled, 'sentryEnabled');
  assertOptionalString(backendApiHost, 'backendApiHost');
  assertOptionalString(githubSha, 'githubSha');
  assertOptionalString(nextRuntime, 'nextRuntime');
  assertOptionalBooleanOrString(logTimestamps, 'logTimestamps');
  assertOptionalBooleanOrString(
    disableConsoleLogsInTests,
    'disableConsoleLogsInTests'
  );
  if (logToConsole !== undefined && typeof logToConsole !== 'function') {
    throw new MetaError('Invalid logger config field type', {
      allowedValues: ['function'],
      source: 'logToConsole',
    });
  }

  return {
    deploymentEnv: deploymentEnv ?? DeploymentEnv.Localhost,
    sentryEnabled,
    backendApiHost,
    githubSha,
    nextRuntime,
    logTimestamps,
    disableConsoleLogsInTests,
    logToConsole,
  };
}

let seededConfig: LoggerConfig | null = null;

function buildLoggerConfigFromProcessEnv(): LoggerConfig {
  return buildLoggerConfig({
    deploymentEnv: resolveDeploymentEnv(
      // eslint-disable-next-line factory/no-direct-process-env -- seeded DI config file
      process.env.NEXT_PUBLIC_ENV ??
        // eslint-disable-next-line factory/no-direct-process-env -- seeded DI config file
        process.env.VERCEL_ENV ??
        // eslint-disable-next-line factory/no-direct-process-env -- seeded DI config file
        process.env.VITE_VERCEL_ENV,
      { aliases: { dev: DeploymentEnv.Development } }
    ),
    sentryEnabled:
      // eslint-disable-next-line factory/no-direct-process-env -- seeded DI config file
      process.env.LOGGING_SENTRY_ENABLED ?? process.env.BACKEND_SENTRY_ENABLED,
    backendApiHost:
      // eslint-disable-next-line factory/no-direct-process-env -- seeded DI config file
      process.env.LOGGING_BACKEND_API_HOST ?? process.env.VITE_BACKEND_API_HOST,
    // eslint-disable-next-line factory/no-direct-process-env -- seeded DI config file
    githubSha: process.env.GITHUB_SHA,
    // eslint-disable-next-line factory/no-direct-process-env -- seeded DI config file
    nextRuntime: process.env.NEXT_RUNTIME,
    // eslint-disable-next-line factory/no-direct-process-env -- seeded DI config file
    logTimestamps: process.env.LOG_TIMESTAMPS,
    // eslint-disable-next-line factory/no-direct-process-env -- seeded DI config file
    disableConsoleLogsInTests: process.env.DISABLE_CONSOLE_LOGS_IN_TESTS,
  });
}

function getLoggerConfig(): LoggerConfig {
  if (!seededConfig) {
    seededConfig = buildLoggerConfigFromProcessEnv();
  }
  return seededConfig;
}

/**
 * Seed the package-level logger configuration. Call once at the composition
 * root of each app (apps/web, apps/cli, apps/backend, …). Mirrors
 * `setFirebaseConfig`, `setStripeConfig`, etc. from `packages/services`.
 */
export function setLoggerConfig(input: LoggerConfigInput): void {
  seededConfig = buildLoggerConfig(input);
}

/**
 * Install or replace the custom `logToConsole` sink on the seeded config.
 * Use this when the telemetry client is created AFTER the app's initial
 * `setLoggerConfig(...)` call (e.g. CLI/desktop initialize the
 * NodeTelemetryClient lazily at module load time). If the config hasn't
 * been seeded yet, the process.env fallback is materialized first.
 */
export function setLogToConsole(fn: LogToConsoleFunction): void {
  const current = getLoggerConfig();
  seededConfig = { ...current, logToConsole: fn };
}

// ---- Derived predicates (replace the old Logger interface methods) ----

export function isSentryEnabledFromConfig(): boolean {
  const c = getLoggerConfig();
  const sentryOverride = parseString(c.sentryEnabled);
  return c.deploymentEnv !== DeploymentEnv.Localhost || Boolean(sentryOverride);
}

export function isProductionDeployment(): boolean {
  return getLoggerConfig().deploymentEnv === DeploymentEnv.Production;
}

export function shouldLogTimestamps(): boolean {
  return parseBoolean(getLoggerConfig().logTimestamps) ?? false;
}

export function shouldDisableConsoleLogsInTests(): boolean {
  const c = getLoggerConfig();
  return (
    c.deploymentEnv === DeploymentEnv.Localhost &&
    (parseBoolean(c.disableConsoleLogsInTests) ?? false)
  );
}

export function getGithubSha(): string | undefined {
  return parseString(getLoggerConfig().githubSha);
}

/**
 * INTERNAL: returns just the override `logToConsole` from the seeded config
 * (without pulling in the default pino-backed sink). Callers that need the
 * fallback should use `./getLogToConsole.ts` instead.
 */
export function getSeededLogToConsole(): LogToConsoleFunction | undefined {
  return getLoggerConfig().logToConsole;
}
