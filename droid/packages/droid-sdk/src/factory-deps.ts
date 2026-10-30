import { DroidClientError } from '@factory/droid-sdk-ext/node';
import { EnvironmentVariable, resolveEnv } from '@factory/environment';
import { RUNTIME_SETTINGS_AUTHORITY_ENV_KEYS } from '@factory/environment/constants';
import { logException, logInfo, logWarn, Metrics } from '@factory/logging';
import { OtelTracing } from '@factory/logging/tracing';
import {
  getFactoryHome,
  resolveDroidCommand,
  stripFactoryCaBundlesFromEnv,
} from '@factory/runtime/cli';
import { getFactoryDirName } from '@factory/utils/environment';

import type { TraceContextMeta } from '@factory/droid-sdk-core/protocol/shared';
import type {
  CommandResolver,
  ExecCoreDeps,
  FactoryPathResolver,
  Logger,
  Metrics as MetricsInterface,
  RuntimeSettingsAuthority,
  Tracing,
} from '@factory/droid-sdk-ext/node';

type OtelContext = ReturnType<typeof OtelTracing.getCurrentContext>;

function isTraceContextMeta(meta: unknown): meta is TraceContextMeta {
  if (meta === null || typeof meta !== 'object') return false;
  const traceparent = 'traceparent' in meta ? meta.traceparent : undefined;
  const tracestate = 'tracestate' in meta ? meta.tracestate : undefined;
  return (
    (traceparent === undefined || typeof traceparent === 'string') &&
    (tracestate === undefined || typeof tracestate === 'string')
  );
}

function isOtelContext(context: unknown): context is OtelContext {
  return (
    context !== null &&
    typeof context === 'object' &&
    'getValue' in context &&
    typeof context.getValue === 'function' &&
    'setValue' in context &&
    typeof context.setValue === 'function' &&
    'deleteValue' in context &&
    typeof context.deleteValue === 'function'
  );
}

function createFactoryLogger(): Logger {
  return {
    info(message, metadata) {
      logInfo(message, metadata);
    },
    warn(message, metadata) {
      logWarn(message, metadata);
    },
    exception(error, message, metadata) {
      // Re-attach DroidClientError metadata that @factory/logging's
      // logException would auto-extract only from MetaError.
      const carried =
        error instanceof DroidClientError ? error.metadata : undefined;
      logException(error, message, { ...carried, ...metadata });
    },
  };
}

function createFactoryMetrics(): MetricsInterface {
  return {
    addToCounter(metric, value, tags) {
      Metrics.addToCounter(metric, value, tags);
    },
    recordDuration(metric, valueMs, tags) {
      // Preserve the historical counter emission for this metric so internal
      // Factory dashboards stay continuous; the customer-facing observability
      // seam separately maps durations to histogram/ms.
      Metrics.addToCounter(metric, valueMs, tags);
    },
  };
}

function createFactoryTracing(): Tracing {
  return {
    getCurrentContext() {
      return OtelTracing.getCurrentContext();
    },
    injectContext(meta, context) {
      // The core Tracing interface uses `unknown` for both the carrier and
      // context to stay OTel-free. This adapter bridges to the concrete types
      // OtelTracing expects after validating the shapes at runtime.
      const carrier: TraceContextMeta = isTraceContextMeta(meta) ? meta : {};
      const otelContext = isOtelContext(context)
        ? context
        : OtelTracing.getCurrentContext();
      OtelTracing.injectContext(carrier, otelContext);
      if (carrier !== meta) {
        Object.assign(meta, carrier);
      }
    },
  };
}

function createFactoryCommandResolver(): CommandResolver {
  return {
    resolveDroidCommand(isDevelopment) {
      return resolveDroidCommand(isDevelopment);
    },
  };
}

function createFactoryPathResolver(): FactoryPathResolver {
  return {
    getFactoryHome() {
      return getFactoryHome();
    },
    getFactoryDirName() {
      return getFactoryDirName();
    },
  };
}

/**
 * Resolve the `FACTORY_DROID_SDK_TRANSPORT_LOG` env var via the approved
 * `@factory/environment` seam.
 */
function resolveTransportLogEnvValue(): string | undefined {
  return resolveEnv({
    name: EnvironmentVariable.FACTORY_DROID_SDK_TRANSPORT_LOG,
  });
}

// Mirrors the canonical prefix in apps/cli/src/sandbox/env.ts. Kept here (not
// imported) because packages/droid-sdk cannot depend on the CLI app; this is
// the exec-core spawn seam where the CLI's own strip does not run.
const DROID_WHOLE_PROCESS_SANDBOX_ENV_PREFIX = 'DROID_WHOLE_PROCESS_SANDBOX_';

/**
 * Sanitize a spawned droid child's environment. Sandbox bridge material must
 * not cross into an unattested child, and Factory-managed CA bundles
 * must not be inherited and recursively amplified.
 */
function sanitizeFactorySpawnEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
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
function buildFactoryRuntimeSettingsAuthorityEnv(
  authority: RuntimeSettingsAuthority
): Record<string, string> {
  return {
    [EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_SOURCE]: authority.source,
    [EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_SHA256]: authority.sha256,
  };
}

function createFactoryExecCoreDeps(): ExecCoreDeps {
  return {
    logger: createFactoryLogger(),
    metrics: createFactoryMetrics(),
    tracing: createFactoryTracing(),
    commandResolver: createFactoryCommandResolver(),
    factoryPathResolver: createFactoryPathResolver(),
    environmentResolver: {
      resolveTransportLogEnvValue,
      sanitizeSpawnEnv: sanitizeFactorySpawnEnv,
      buildRuntimeSettingsAuthorityEnv: buildFactoryRuntimeSettingsAuthorityEnv,
    },
  };
}

/** Default exec-core dependencies wired to real @factory/* implementations. */
export const factoryExecCoreDeps = createFactoryExecCoreDeps();
