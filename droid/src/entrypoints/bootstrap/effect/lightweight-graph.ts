// Subpath imports: the `effect` barrel evaluates every module in the package,
// which roughly doubles the import cost on the startup path.
import * as Cause from 'effect/Cause';
import * as Effect from 'effect/Effect';
import * as Exit from 'effect/Exit';
import * as Layer from 'effect/Layer';

import {
  AuthLive,
  BootstrapHostLive,
  CertsLive,
  CredentialsLive,
  EnvLive,
  FactoryApiLive,
  FeatureFlagsLive,
  HostIdentityLive,
  I18nLive,
  LoggingLive,
  OrgIdentityLive,
  PlatformCleanupLive,
} from '@/entrypoints/bootstrap/effect/layers.js';
import {
  type BootstrapHost,
  BootstrapOptions,
} from '@/entrypoints/bootstrap/effect/services.js';
import type { LightweightServices } from '@/entrypoints/bootstrap/effect/types';
import type { BootstrapLightweightOptions } from '@/entrypoints/bootstrap/types';

// ---------------------------------------------------------------------------
// DAG wiring
//
// Each layer is provided exactly the dependencies its body declares (via
// `yield* Tag`), so a layer starts as soon as ITS OWN deps are ready — there
// are no tier barriers serializing unrelated work. Layer memoization is by
// reference: the shared Wired constants below build exactly once per graph
// build no matter how many consumers reference them. Each build uses its own
// memo map (see resolveLightweight), so a second build reruns every layer.
//
// Dependency edges (mirrors the `yield*` declarations in layers.ts):
//
//   Env              (no deps; environment)
//   Logging          ← Env (telemetry log sink)
//   FactoryApi       ← Logging
//   Credentials      ← Logging
//   I18n             ← Logging
//   PlatformCleanup  ← Logging (task; provides nothing)
//   Certs            ← Logging
//   OrgIdentity      (no deps; registers lazy providers, no network)
//   Auth             ← Env, Logging, Credentials, Certs,     [auth]
//                      FactoryApi
//   HostIdentity     ← Logging, Auth                         [auth]
//   FeatureFlags     ← Logging, Auth, OrgIdentity,           [auth]
//                      BootstrapOptions
//
// Every layer also requires BootstrapHost, which owns all process-wide side
// effects. makeLightweightLive provides one shared host to the whole graph.
//
// Auth runs the startup token refresh while it builds, so everything that can
// read the token waits for it and the refresh runs once. `[auth]` layers are
// omitted under `skipAuth`.
// ---------------------------------------------------------------------------

const LoggingWired = LoggingLive.pipe(Layer.provide(EnvLive));
const FactoryApiWired = FactoryApiLive.pipe(Layer.provide(LoggingWired));
const CredentialsWired = CredentialsLive.pipe(Layer.provide(LoggingWired));
const I18nWired = I18nLive.pipe(Layer.provide(LoggingWired));
const PlatformCleanupWired = PlatformCleanupLive.pipe(
  Layer.provide(LoggingWired)
);
const CertsWired = CertsLive.pipe(Layer.provide(LoggingWired));

const AuthWired = AuthLive.pipe(
  Layer.provide(
    Layer.mergeAll(
      EnvLive,
      LoggingWired,
      CredentialsWired,
      CertsWired,
      FactoryApiWired
    )
  )
);
const HostIdentityWired = HostIdentityLive.pipe(
  Layer.provide(Layer.mergeAll(LoggingWired, AuthWired))
);
const FeatureFlagsWired = FeatureFlagsLive.pipe(
  Layer.provide(Layer.mergeAll(LoggingWired, AuthWired, OrgIdentityLive))
);

const CoreLive = Layer.mergeAll(
  EnvLive,
  LoggingWired,
  CredentialsWired,
  FactoryApiWired,
  I18nWired,
  PlatformCleanupWired,
  CertsWired,
  OrgIdentityLive
);

type BootstrapHostLayer = Layer.Layer<typeof BootstrapHost.Identifier>;

/**
 * Build the lightweight bootstrap graph for one invocation. Merging the DAG
 * leaves materializes every interior layer through the wiring above.
 */
export function makeLightweightLive(
  options: BootstrapLightweightOptions,
  host: BootstrapHostLayer = BootstrapHostLive
): Layer.Layer<LightweightServices> {
  const graph = options.skipAuth
    ? CoreLive
    : Layer.mergeAll(
        CoreLive,
        AuthWired,
        HostIdentityWired,
        FeatureFlagsWired.pipe(
          Layer.provide(Layer.succeed(BootstrapOptions, options))
        )
      );
  return Layer.provide(graph, host);
}

/**
 * Build the lightweight bootstrap graph and run `program` inside it, so the
 * program reads the graph's services instead of process globals. Failures
 * reject with the original error rather than Effect's FiberFailure wrapper,
 * so callers see the same errors the imperative bootstrap threw.
 */
export async function runLightweightProgram<A, E>(
  options: BootstrapLightweightOptions,
  program: Effect.Effect<A, E, LightweightServices>,
  host: BootstrapHostLayer = BootstrapHostLive
): Promise<A> {
  // `local` builds with a fresh memo map. Without it, a build that runs
  // inside a fiber that already carries a memo map reuses layers built there
  // and skips their side effects.
  const exit = await Effect.runPromiseExit(
    Effect.provide(program, makeLightweightLive(options, host), {
      local: true,
    })
  );
  if (Exit.isFailure(exit)) throw Cause.squash(exit.cause);
  return exit.value;
}
