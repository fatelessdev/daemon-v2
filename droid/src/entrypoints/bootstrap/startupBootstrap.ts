/**
 * A process's authenticated startup: the whoami request that verifies its own
 * credential, sent in parallel with the requests for every remote answer
 * startup needs, and the connector catalog started behind that identity.
 * Shared by the daemon and the standalone exec entrypoints; each command
 * action sends the requests before importing its `run` module, and `run`
 * joins the answers on its own schedule.
 */
import { logException, logInfo, logWarn } from '@factory/logging';
import { FetchError, MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import {
  StartupOperationJoin,
  StartupPhase,
} from '@factory/logging/tracing/startup';
import {
  CliBootstrapPartName,
  configureCredentialsStorage,
  fetchCliBootstrap,
  getCachedUser,
  getFreshTokenWithSource,
  TokenSourceType,
} from '@factory/runtime/auth';
import {
  fetchFeatureFlags,
  requestFeatureFlags,
} from '@factory/runtime/feature-flags';
import { getManagedSettings } from '@factory/runtime/settings';
import { offerInitialLoad } from '@factory/utils/api';
import { assertNever } from '@factory/utils/errors';

import { getClientHeaders } from '@/api/config';
import { registerOrgIdentityProviders } from '@/entrypoints/bootstrap/auth';
import { CATALOG_PREPARATION_LOG } from '@/entrypoints/bootstrap/constants';
import type {
  CatalogPreparation,
  StartupBootstrap,
  StartupBootstrapOptions,
  StartupIdentity,
} from '@/entrypoints/bootstrap/types';
import { getRuntimeAuthConfig } from '@/environment';
import { requestConnectorToolsCatalog } from '@/tools/executors/client/connectors/client';
import { refuseHeldConnectorCatalogRequest } from '@/tools/executors/client/connectors/scope';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { getEmbeddedKeytar } from '@/utils/keytarEmbedded';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import {
  beginStartupMetricPhase,
  runBlockingStartupPhase,
  startBackgroundStartupOperation,
  withStartupLatency,
} from '@/utils/startupLatency';
import { loadSystemCertificates } from '@/utils/systemCertificates';

import type {
  CliBootstrapPartRequests,
  CliBootstrapPartResult,
  CliBootstrapPartValue,
  IdentityRequest,
  WhoamiResult,
} from '@factory/runtime/auth';
import type { OfferedLoad } from '@factory/utils/api';

/**
 * Each part's request exactly as its owner sends it, so a startup answer is
 * requested, validated, and bounded as the owner's own load would be.
 */
const PART_REQUESTS: CliBootstrapPartRequests = {
  [CliBootstrapPartName.FeatureFlags]: requestFeatureFlags,
  [CliBootstrapPartName.ManagedSettings]: getManagedSettings,
  [CliBootstrapPartName.ConnectorCatalog]: async (init, api) => {
    await refuseHeldConnectorCatalogRequest();
    return await requestConnectorToolsCatalog(
      { authenticatedOnly: true },
      init,
      api
    );
  },
};

/** The two entrypoints that share the authenticated startup bootstrap. */
type StartupEntrypoint = 'daemon' | 'exec';

/** The three offered answers, keyed by part. */
type OfferedParts = {
  [Name in CliBootstrapPartName]: OfferedLoad<CliBootstrapPartValue<Name>>;
};

function settleOffer(
  offers: OfferedParts,
  result: CliBootstrapPartResult
): void {
  switch (result.part) {
    case CliBootstrapPartName.FeatureFlags:
      if (result.ok) offers[result.part].resolve(result.value);
      else offers[result.part].reject(result.error);
      return;
    case CliBootstrapPartName.ManagedSettings:
      if (result.ok) offers[result.part].resolve(result.value);
      else offers[result.part].reject(result.error);
      return;
    case CliBootstrapPartName.ConnectorCatalog:
      if (result.ok) offers[result.part].resolve(result.value);
      else offers[result.part].reject(result.error);
      return;
    default:
      assertNever(result, 'Unknown CLI bootstrap part');
  }
}

function rejectOffers(offers: OfferedParts, reason: unknown): void {
  for (const offer of Object.values(offers)) offer.reject(reason);
}

function withdrawOffers(offers: OfferedParts): void {
  for (const offer of Object.values(offers)) offer.withdraw();
}

function offerParts(validity: AbortSignal): OfferedParts {
  return {
    [CliBootstrapPartName.FeatureFlags]: offerInitialLoad(validity),
    [CliBootstrapPartName.ManagedSettings]: offerInitialLoad(validity),
    [CliBootstrapPartName.ConnectorCatalog]: offerInitialLoad(validity),
  };
}

/**
 * The bootstrap the owners claim from. Flags are this root's own load: it
 * claims the flags answer so the settings hierarchy's dynamic config, and
 * every later reader, joins one committed result. Started behind
 * `remoteReady` so its principal read attaches to the identity populate.
 */
function assembleStartupBootstrap(
  offers: OfferedParts,
  remoteReady: Promise<void>,
  identity: Promise<StartupIdentity>
): StartupBootstrap {
  const flagsOffer = offers[CliBootstrapPartName.FeatureFlags];
  const featureFlags = remoteReady
    .then(() =>
      withStartupLatency(
        Metric.CLI_STARTUP_FEATURE_FLAGS_WARM_LATENCY,
        () => fetchFeatureFlags({ initial: flagsOffer.initial }),
        {},
        { stateDigest: (flags) => flags }
      )
    )
    .catch((error: unknown) => {
      logWarn('[startup-bootstrap] Failed to eagerly fetch feature flags', {
        cause: error,
      });
    })
    .finally(() => {
      flagsOffer.initial.finish();
    });

  return {
    remoteReady,
    identity,
    featureFlags,
    managedSettings: offers[CliBootstrapPartName.ManagedSettings].initial,
    connectorCatalog: offers[CliBootstrapPartName.ConnectorCatalog].initial,
  };
}

/** Settles each offer with its part as the part settles. */
async function consumeParts(
  parts: AsyncGenerator<CliBootstrapPartResult, void, undefined>,
  offers: OfferedParts
): Promise<void> {
  for await (const result of parts) settleOffer(offers, result);
}

/**
 * Starts the process's own whoami request, populating the auth cache as
 * any whoami would, and with it the requests whose answers the settings,
 * flags, and catalog owners claim. Must be the first identity populate in
 * the process: a populate that finds a warm or in-flight entry issues no
 * request and withdraws every offer. Two signals govern what it delivers.
 * The answers are valid for as long as the auth cache epoch that requested
 * them and the process both last; that validity is carried by every offer
 * through the owner's own publication, so an answer whose epoch ended
 * mid-load is never published. The part requests end with that validity,
 * and earlier once every owner has settled or finished its first load, so
 * the server stops upstream work no one is waiting for. Registered with the
 * shutdown coordinator in this same tick, before the first await.
 */
function startStartupBootstrap(): StartupBootstrap {
  const config = getRuntimeAuthConfig();
  const validity = new AbortController();
  const transport = new AbortController();
  getShutdownCoordinator().registerHook(
    'startup-bootstrap',
    async () => {
      validity.abort(new MetaError('Process is shutting down'));
    },
    { priority: SHUTDOWN_HOOK_PRIORITY.StartupPreparation }
  );
  const offers = offerParts(validity.signal);
  void Promise.all(Object.values(offers).map((offer) => offer.released)).then(
    () => {
      transport.abort(
        new MetaError(
          'Every CLI bootstrap part is settled or no longer awaited'
        )
      );
    }
  );

  // Credential resolution is measured from here to the request being in
  // flight, wherever `run()` later joins it; detached, so the join residual
  // stays with the owner that waits (the identity join).
  const authToken = beginStartupMetricPhase(
    Metric.CLI_STARTUP_AUTH_TOKEN_LATENCY,
    { join: StartupOperationJoin.Detached }
  );
  let resolveRemoteReady!: () => void;
  let rejectRemoteReady!: (reason: unknown) => void;
  const remoteReady = new Promise<void>((resolve, reject) => {
    resolveRemoteReady = resolve;
    rejectRemoteReady = reject;
  });
  // Never export a digest of credential material; presence is enough.
  const settleRemoteReady = (status: 'present' | 'missing'): void => {
    authToken.end({ status });
    resolveRemoteReady();
  };

  // The request's own settlement, once the populate issues it. The populate
  // may settle first: a stored session seeded from its persisted whoami pin
  // yields the decoded user while the request is still in flight.
  let answered: Promise<unknown> | undefined;
  let denied: number | undefined;
  let failure: unknown;
  const answer = async (
    params: Parameters<IdentityRequest>[0]
  ): Promise<WhoamiResult> => {
    // The populate's signal is the auth cache epoch that owns this identity;
    // the answers stop being valid the moment it ends.
    const epoch = params.signal;
    if (epoch) {
      if (epoch.aborted) validity.abort(epoch.reason);
      else {
        epoch.addEventListener(
          'abort',
          () => {
            validity.abort(epoch.reason);
          },
          { once: true }
        );
      }
    }
    settleRemoteReady('present');
    const signal = AbortSignal.any([validity.signal, transport.signal]);
    let result;
    try {
      result = await fetchCliBootstrap({
        ...params,
        signal,
        clientHeaders: getClientHeaders(),
        config,
        requests: PART_REQUESTS,
      });
    } catch (error) {
      failure = error;
      rejectOffers(offers, error);
      throw error;
    }
    if (!result.ok) {
      denied = result.status;
      rejectOffers(
        offers,
        new FetchError(
          `CLI bootstrap identity not verified (HTTP ${result.status})`,
          new Response(null, { status: result.status }),
          { requestUrl: params.baseUrl, isFactoryBackendApi: true }
        )
      );
      return result;
    }
    // The parts were evaluated for the user and organization the server
    // resolved. Each owner keys what it publishes by the principal it reads
    // itself, from a stored selection that can differ from the resolved one
    // (the user lost access to it, none is stored, or another process
    // switched it after this request named its own), so an owner keyed to
    // another principal is answered as if withdrawn and asks on its own.
    const principal = { userId: result.data.userId, orgId: result.data.orgId };
    for (const offer of Object.values(offers)) offer.answeredFor(principal);
    void consumeParts(result.parts, offers);
    return { ok: true, data: result.data };
  };
  const request: IdentityRequest = (params) => {
    const settlement = answer(params);
    answered = settlement;
    return settlement;
  };

  const identity: Promise<StartupIdentity> = (async () => {
    let tokenWithSource;
    try {
      tokenWithSource = await getFreshTokenWithSource(config);
    } catch (cause) {
      // The credential store itself failed; startup surfaces that through
      // `remoteReady`, the step that reads the credential.
      withdrawOffers(offers);
      authToken.end({}, { failed: true });
      rejectRemoteReady(cause);
      return { status: 'unauthenticated' };
    }
    if (!tokenWithSource) {
      withdrawOffers(offers);
      settleRemoteReady('missing');
      return { status: 'unauthenticated' };
    }
    // A customer deployment verifies no identity at startup; its owners load
    // the way they would without a bootstrap.
    if (tokenWithSource.type === TokenSourceType.Prem) {
      withdrawOffers(offers);
      settleRemoteReady('present');
      return { status: 'unverifiable' };
    }
    let populated;
    try {
      populated = await getCachedUser(tokenWithSource, config, request);
    } catch (cause) {
      if (!answered) withdrawOffers(offers);
      settleRemoteReady('present');
      return {
        status: 'rejected',
        credential: tokenWithSource.type,
        outcome: { cause },
      };
    }
    // A populate that needed no request of its own (a warm or in-flight
    // entry, the airgap identity, the failure cooldown, a vouched key, an
    // unreadable active organization) offers nothing; each owner loads the
    // way it would without a bootstrap. One that issued the request is
    // decided by the answer, which may still be in flight; its outcome lands
    // in `denied` or `failure`.
    if (!answered) withdrawOffers(offers);
    else await answered.catch(() => {});
    settleRemoteReady('present');
    // A stored session decodes to its user whatever the request answered, so
    // a non-OK or failed answer decides before the populated user does, and
    // a user no request confirmed is only the credential's own claim.
    if (populated && !answered) return { status: 'unverified' };
    if (populated && denied === undefined && failure === undefined) {
      return { status: 'verified' };
    }
    return {
      status: 'rejected',
      credential: tokenWithSource.type,
      outcome:
        denied !== undefined
          ? { statusCode: denied }
          : {
              cause:
                failure ?? new MetaError('Identity request did not answer'),
            },
    };
  })();

  return assembleStartupBootstrap(offers, remoteReady, identity);
}

/**
 * Opens the process's authenticated startup from the command action, before
 * the entrypoint's `run` module is imported, and returns once the startup
 * requests are in flight so their round trips overlap that module's
 * evaluation. In order: the log sink (every step below logs, and without it
 * `@factory/logging` falls back to stdout, which a Stream-JSONRPC worker
 * uses as its protocol channel), the embedded credential store, the
 * certificate store the requests' TLS handshakes trust, the principal
 * providers the flags load reads, then the requests themselves.
 * Callers run after the whole-process sandbox decision: the supervisor never
 * returns from it, and a sealed child must have its network guard and
 * credential broker installed before its first request.
 * The certificate load and the wait for the request to be in flight are the
 * two waits a caller may bound; see `StartupBootstrapOptions`.
 */
export async function beginStartupBootstrap({
  wrapStep = (_stepName, step) => step(),
}: StartupBootstrapOptions = {}): Promise<StartupBootstrap> {
  await runBlockingStartupPhase(StartupPhase.TelemetryInit, async () =>
    CliTelemetryClient.initializeSync()
  );
  configureCredentialsStorage({ keytarLoader: getEmbeddedKeytar });
  // A load released by its bound finishes in the background: the request
  // below may then leave before the system trust store applies and fail its
  // handshake, which the identity join reports as an unreachable API.
  await wrapStep('loadSystemCertificates', () =>
    withStartupLatency(Metric.CLI_STARTUP_CERTIFICATES_LATENCY, () =>
      loadSystemCertificates()
    )
  );
  // The flags load the bootstrap owns reads its principal through these.
  registerOrgIdentityProviders(getRuntimeAuthConfig);
  const bootstrap = startStartupBootstrap();
  // The run module evaluates synchronously up to its first top-level await,
  // which would hold the credential read's continuations (and so the
  // request) until then; a failed read surfaces at `run()`'s own join.
  await wrapStep('startupBootstrapRequest', () =>
    bootstrap.remoteReady.catch(() => {})
  );
  return bootstrap;
}

/**
 * The bootstrap of a process whose startup requests never started because a
 * step of `beginStartupBootstrap` threw. Shaped as a failing credential store:
 * no answer offered and `remoteReady` rejected with the cause, so `run()`
 * fails startup at its own identity join, after the work it guarantees
 * regardless (the daemon's auto-update) instead of before it. That join
 * reports the cause as the startup failure, so it is not logged here.
 */
export function failedStartupBootstrap(cause: unknown): StartupBootstrap {
  const offers = offerParts(new AbortController().signal);
  withdrawOffers(offers);
  return assembleStartupBootstrap(
    offers,
    Promise.reject(cause),
    Promise.resolve({ status: 'unauthenticated' })
  );
}

/**
 * The connector catalog's only remote prerequisite is the process's verified
 * identity, which the catalog owner awaits itself through the same cache the
 * rest of the bootstrap routes by. Started as soon as that identity is in
 * flight, its request overlaps flag and org-policy hydration instead of
 * following them. Detached from startup, traced over its actual interval,
 * never rejects; the owner logs failures.
 *
 * Every exit request in the process (signals, critical errors, startup
 * failure, the handler's own shutdown) runs through the shutdown
 * coordinator, so its hook is the one place an abort can be owned from the
 * moment the request exists, including the whole bootstrap window before a
 * handler takes the catalog over. Registered in this same tick, before the
 * first await; it lives for the process and is a no-op once the catalog
 * settled. The start is logged in that tick too: a daemon never joins this
 * preparation before ready, so a session can be measured while the outcome
 * is pending, and the harness reads this line as the daemon's declaration.
 */
export function startCatalogPreparation(
  bootstrap: StartupBootstrap,
  { entrypoint }: { entrypoint: StartupEntrypoint }
): CatalogPreparation {
  const abort = new AbortController();
  getShutdownCoordinator().registerHook(
    'startup-connector-catalog',
    async () => {
      abort.abort();
    },
    { priority: SHUTDOWN_HOOK_PRIORITY.StartupPreparation }
  );
  logInfo(CATALOG_PREPARATION_LOG.started, { source: entrypoint });
  // Hydration only: the catalog's tool definitions are compiled, memoized per
  // catalog array, by the first session that requests them, so that CPU work
  // never sits between startup and ready.
  const prepared = startBackgroundStartupOperation(
    StartupPhase.CatalogPrime,
    async () => {
      const [{ prepareHostedConnectorToolsCache }] = await Promise.all([
        import('@/tools/executors/client/connectors/reminder'),
        bootstrap.remoteReady,
      ]);
      const preparation = await prepareHostedConnectorToolsCache({
        signal: abort.signal,
        initial: bootstrap.connectorCatalog,
      });
      if ('skipped' in preparation) {
        logInfo(CATALOG_PREPARATION_LOG.skipped, {
          source: entrypoint,
          reason: preparation.skipped,
        });
        return;
      }
      logInfo(CATALOG_PREPARATION_LOG.prepared, {
        source: entrypoint,
        outcome: preparation.cacheStatus,
      });
    }
  )
    .catch((error: unknown) => {
      logException(error, CATALOG_PREPARATION_LOG.failed, {
        source: entrypoint,
      });
    })
    .finally(() => {
      bootstrap.connectorCatalog.finish();
    });

  return {
    prepared,
    abort: () => {
      abort.abort();
    },
  };
}
