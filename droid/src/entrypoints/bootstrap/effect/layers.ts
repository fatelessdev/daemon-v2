import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';
import * as Semaphore from 'effect/Semaphore';

import { configureFactoryApi } from '@factory/droid-core/api/config';
import { logException, logInfo, logWarn } from '@factory/logging';
import { Metric } from '@factory/logging/metrics/enums';
import {
  configureCredentialsStorage,
  getAuthToken,
  getAuthedUser,
} from '@factory/runtime/auth';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import { getFactoryApiConfig } from '@/api/config';
import { StartupTaskError } from '@/entrypoints/bootstrap/effect/errors.js';
import {
  Auth,
  BootstrapHost,
  BootstrapOptions,
  Certs,
  Credentials,
  Env,
  FactoryApi,
  FeatureFlags,
  HostIdentity,
  I18n,
  Logging,
  OrgIdentity,
} from '@/entrypoints/bootstrap/effect/services.js';
import type { RuntimeAuthConfigValue } from '@/entrypoints/bootstrap/effect/types';
import {
  getEnv,
  getRuntimeAuthConfig,
  initializeEnvironment,
} from '@/environment';
import { initI18nFromLocalSettings } from '@/i18n/localeDetection';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import { getEmbeddedKeytar } from '@/utils/keytarEmbedded';
import {
  getPendingWindowsUpdateLabels,
  withStartupLatency,
} from '@/utils/startupLatency';
import { loadSystemCertificates } from '@/utils/systemCertificates';

import type { MetricLabels } from '@factory/logging/metrics/types';

// This module is only reached through a dynamic import that runs after
// lightweight.ts loads dotenv, so the static imports above see the user's
// .env values in any module-init process.env reads. Modules that only some
// commands need (auth-only layers, the Windows updater) stay lazy so skipAuth
// commands never evaluate them.
//
// Timing goes through the process-wide StartupTraceRecorder
// (withStartupLatency) rather than a layer-level stopwatch: the recorder owns
// the frozen cli_startup_* metrics and their spans, and a second clock would
// measure the same duration twice.
//
// Every layer that can log requires Logging (which requires Env), so nothing
// writes before the telemetry sink is installed.

// ---------------------------------------------------------------------------
// BootstrapHost: the only place that touches process-wide state.
// ---------------------------------------------------------------------------

function measureStartup<A, E>(
  metric: Metric,
  effect: Effect.Effect<A, E>,
  labels?: (result: A) => MetricLabels
): Effect.Effect<A, E> {
  return Effect.suspend(() => {
    // The recorder marks a phase failed only when the operation rejects, so a
    // failed exit is thrown for the recorder and then replayed as-is.
    let failure: Exit.Exit<A, E> | undefined;
    return Effect.flatten(
      Effect.promise(() =>
        withStartupLatency(
          metric,
          async () => {
            const exit = await Effect.runPromiseExit(effect);
            if (Exit.isSuccess(exit)) return exit.value;
            failure = exit;
            throw Cause.squash(exit.cause);
          },
          labels
        ).then(
          (value): Exit.Exit<A, E> => Exit.succeed(value),
          (error: unknown) => {
            if (failure) return failure;
            throw error;
          }
        )
      )
    );
  });
}

const loadFeatureFlagsModule = () => import('@factory/runtime/feature-flags');

export const BootstrapHostLive = Layer.succeed(
  BootstrapHost,
  BootstrapHost.of({
    platform: process.platform,
    measure: measureStartup,
    logInfo: (message, metadata) =>
      Effect.sync(() => logInfo(message, metadata)),
    logWarn: (message, metadata) =>
      Effect.sync(() => logWarn(message, metadata)),
    logException: (error, message) =>
      Effect.sync(() => logException(error, message)),
    initializeEnvironment: Effect.sync(() => initializeEnvironment()),
    env: Effect.sync(() => getEnv()),
    authConfig: Effect.sync(() => getRuntimeAuthConfig()),
    // Until the telemetry client owns the sink, the default pino sink writes
    // JSON records to stdout.
    initializeTelemetry: Effect.sync(() => {
      try {
        CliTelemetryClient.initializeSync();
        return CliTelemetryClient.getInstance();
      } catch {
        // Non-fatal: telemetry is optional for lightweight commands.
        return undefined;
      }
    }),
    configureFactoryApi: Effect.sync(() => {
      const apiConfig = getFactoryApiConfig();
      configureFactoryApi(apiConfig);
      return apiConfig;
    }),
    configureCredentialsStorage: Effect.sync(() =>
      configureCredentialsStorage({ keytarLoader: getEmbeddedKeytar })
    ),
    initializeI18n: Effect.promise(() => initI18nFromLocalSettings()),
    loadSystemCertificates: Effect.promise(() => loadSystemCertificates()),
    readAuthToken: (config: RuntimeAuthConfigValue) =>
      Effect.promise(() => getAuthToken(config)),
    readAuthedUser: (config: RuntimeAuthConfigValue) =>
      Effect.promise(() => getAuthedUser(config)),
    initializeHostIdentity: Effect.promise(async () => {
      const { initializeLocalCliHostIdentityTelemetry } =
        await import('@/utils/initializeCliHostIdentity');
      return initializeLocalCliHostIdentityTelemetry({
        entrypoint: 'bootstrap',
      });
    }),
    registerOrgIdentityProviders: Effect.promise(async () => {
      const { registerOrgIdentityProviders } =
        await import('@/entrypoints/bootstrap/auth');
      registerOrgIdentityProviders();
    }),
    loadFeatureFlags: Effect.asVoid(Effect.promise(loadFeatureFlagsModule)),
    fetchFeatureFlags: Effect.tryPromise({
      try: async () => {
        const { fetchFeatureFlags } = await loadFeatureFlagsModule();
        await fetchFeatureFlags();
      },
      catch: (cause) =>
        new StartupTaskError({ task: 'feature-flag-fetch', cause }),
    }),
    resetFeatureFlagCache: Effect.promise(async () => {
      const { resetFeatureFlagCache } = await loadFeatureFlagsModule();
      resetFeatureFlagCache();
    }),
    getFlag: (flag, options) =>
      Effect.promise(async () => {
        const { getFlag } = await loadFeatureFlagsModule();
        return getFlag(flag, options);
      }),
    applyPendingWindowsUpdate: Effect.promise(async () => {
      const { Updater } = await import('@factory/updater');
      return Updater.applyPendingWindowsUpdate();
    }),
    cleanupStalePreservedBinaries: Effect.tryPromise({
      try: async () => {
        const { cleanupStalePreservedBinaries } =
          await import('@factory/updater');
        await cleanupStalePreservedBinaries();
      },
      catch: (cause) =>
        new StartupTaskError({ task: 'preserved-binary-cleanup', cause }),
    }),
  })
);

// ---------------------------------------------------------------------------
// Layer implementations — one per bootstrap concern. Each one only orders and
// combines BootstrapHost operations.
// ---------------------------------------------------------------------------

export const EnvLive = Layer.effect(
  Env,
  Effect.gen(function* () {
    const host = yield* BootstrapHost;
    yield* host.initializeEnvironment;
    return Env.of({ get: host.env, authConfig: host.authConfig });
  })
);

export const LoggingLive = Layer.effect(
  Logging,
  Effect.gen(function* () {
    const host = yield* BootstrapHost;
    yield* Env;
    const client = yield* host.initializeTelemetry;
    return Logging.of({ client: Effect.succeed(client) });
  })
);

export const FactoryApiLive = Layer.effect(
  FactoryApi,
  Effect.gen(function* () {
    const host = yield* BootstrapHost;
    yield* Logging;
    const config = yield* host.configureFactoryApi;
    return FactoryApi.of({ config: Effect.succeed(config) });
  })
);

export const CredentialsLive = Layer.effect(
  Credentials,
  Effect.gen(function* () {
    const host = yield* BootstrapHost;
    yield* Logging;
    yield* host.configureCredentialsStorage;
  })
);

export const I18nLive = Layer.effect(
  I18n,
  Effect.gen(function* () {
    const host = yield* BootstrapHost;
    yield* Logging;
    const instance = yield* host.initializeI18n;
    return I18n.of({ instance: Effect.succeed(instance) });
  })
);

export const PlatformCleanupLive = Layer.effectDiscard(
  Effect.gen(function* () {
    const host = yield* BootstrapHost;
    yield* Logging;
    if (host.platform === 'win32') {
      const pendingResult = yield* host.measure(
        Metric.CLI_STARTUP_PENDING_UPDATE_APPLY_LATENCY,
        host.applyPendingWindowsUpdate,
        getPendingWindowsUpdateLabels
      );
      if (pendingResult.applied) {
        yield* host.logInfo('[bootstrap] Applied pending Windows update', {
          version: pendingResult.version,
        });
      } else if (pendingResult.error) {
        yield* host.logWarn(
          '[bootstrap] Failed to apply pending Windows update',
          {
            cause: pendingResult.error,
          }
        );
      }
    } else {
      // Detached like the eager flag fetch: startup does not wait for the
      // cleanup, and closing the graph's scope does not interrupt it.
      yield* Effect.forkDetach(
        host.cleanupStalePreservedBinaries.pipe(
          Effect.catchTag('StartupTaskError', ({ cause }) =>
            host.logException(
              cause,
              '[bootstrap] cleanupStalePreservedBinaries failed'
            )
          )
        )
      );
    }
  })
);

export const CertsLive = Layer.effect(
  Certs,
  Effect.gen(function* () {
    const host = yield* BootstrapHost;
    yield* Logging;
    yield* host.measure(
      Metric.CLI_STARTUP_CERTIFICATES_LATENCY,
      host.loadSystemCertificates
    );
  })
);

export const AuthLive = Layer.effect(
  Auth,
  Effect.gen(function* () {
    const host = yield* BootstrapHost;
    const env = yield* Env;
    const logging = yield* Logging;
    yield* Credentials;
    yield* Certs;
    yield* FactoryApi;

    // Token reads through this service run one at a time, so a read that
    // lands while a refresh is in flight waits for it and then sees the
    // refreshed token instead of refreshing (and persisting) a second time.
    // Callers of the global getAuthToken() still bypass this lock.
    const refreshLock = yield* Semaphore.make(1);
    const readToken = (
      read: (config: RuntimeAuthConfigValue) => Effect.Effect<string | null>
    ) => refreshLock.withPermits(1)(Effect.flatMap(env.authConfig, read));

    const auth = Auth.of({
      token: readToken(host.readAuthToken),
      authedUser: Effect.flatMap(env.authConfig, host.readAuthedUser),
    });

    const client = yield* logging.client;
    yield* Effect.sync(() =>
      client?.setAuthTokenGetter(() => Effect.runPromise(auth.token))
    );

    const token = yield* readToken((config) =>
      host.measure(
        Metric.CLI_STARTUP_AUTH_TOKEN_LATENCY,
        host.readAuthToken(config),
        (result) => ({ status: result ? 'present' : 'missing' })
      )
    );
    if (!token) {
      yield* host.logWarn('[bootstrap] Invalid auth');
    } else {
      yield* host.logInfo('[bootstrap] Valid auth');
    }
    return auth;
  })
);

// Local-only: short-lived commands install a hostId-only telemetry provider
// and never start the authenticated registration they would have to drain.
// It still waits for Auth because resolving the host identity can read the
// authed user, and doing that while the startup token refresh is in flight
// refreshes and persists the token a second time.
export const HostIdentityLive = Layer.effect(
  HostIdentity,
  Effect.gen(function* () {
    const host = yield* BootstrapHost;
    yield* Logging;
    yield* Auth;
    const identity = yield* host.initializeHostIdentity;
    yield* host.logInfo('[bootstrap] Host identity initialized');
    return HostIdentity.of({ hostId: Effect.succeed(identity.hostId) });
  })
);

export const OrgIdentityLive = Layer.effect(
  OrgIdentity,
  Effect.gen(function* () {
    const host = yield* BootstrapHost;
    yield* host.registerOrgIdentityProviders;
  })
);

export const FeatureFlagsLive = Layer.effect(
  FeatureFlags,
  Effect.gen(function* () {
    const host = yield* BootstrapHost;
    const { blockOnFeatureFlags = false } = yield* BootstrapOptions;
    yield* Logging;
    // Auth already waits for certificates and the Factory API; the fetch
    // also reuses the token it resolved instead of racing a second refresh.
    yield* Auth;
    // Flags are keyed by principal, so the providers must be registered
    // before the first fetch.
    yield* OrgIdentity;
    // The fetch imports the flags module itself; loading it first keeps that
    // import out of the measured warm latency.
    yield* host.loadFeatureFlags;

    const logFailure = (fetch: Effect.Effect<void, StartupTaskError>) =>
      fetch.pipe(
        Effect.catchTag('StartupTaskError', ({ cause }) =>
          host.logWarn('[bootstrap] Failed to eagerly fetch feature flags', {
            reason: getErrorKind(cause),
          })
        )
      );
    const warm = logFailure(
      host.measure(
        Metric.CLI_STARTUP_FEATURE_FLAGS_WARM_LATENCY,
        host.fetchFeatureFlags
      )
    );

    if (blockOnFeatureFlags) {
      // A command that enforces flag-gated policy exits before a
      // stale-while-revalidate refresh could correct the snapshot, so it
      // waits for one authoritative remote fetch.
      yield* host.resetFeatureFlagCache;
      yield* warm;
    } else {
      // The fetch has no timeout, so awaiting it would stall every
      // lightweight command on a slow network. A detached fiber belongs to the
      // global scope, so closing the graph's scope does not interrupt it; it
      // outlives the graph build the same way the pre-Effect floating promise
      // did.
      yield* Effect.forkDetach(warm);
    }

    return FeatureFlags.of({
      get: host.getFlag,
      refresh: Effect.andThen(
        host.resetFeatureFlagCache,
        logFailure(host.fetchFeatureFlags)
      ),
    });
  })
);
