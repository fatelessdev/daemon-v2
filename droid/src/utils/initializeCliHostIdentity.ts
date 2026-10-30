import { logInfo, logWarn } from '@factory/logging';
import { StartupPhase } from '@factory/logging/tracing/startup';
import { getAuthedUser } from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import {
  initializeLocalHostIdentityForFactoryDir,
  resolveHostIdentityRegistrationForFactoryDir,
} from '@factory/runtime/host';
import { getFactoryDirName } from '@factory/utils/environment';

import { getRuntimeAuthConfig, isCustomerPremSelected } from '@/environment';
import { setHostIdentityProvider } from '@/utils/cliTelemetryClient';
import {
  runBlockingStartupPhase,
  startBackgroundStartupOperation,
} from '@/utils/startupLatency';
import type {
  CliHostIdentityInitOptions,
  RegisteredCliHostIdentityInit,
} from '@/utils/types';

import type { ResolvedHostIdentity } from '@factory/droid-sdk-core/protocol/host';

/**
 * Local-only host identity leg: reads or creates the machine identity under
 * the factory dir without touching auth or the network. Safe on every
 * startup path, including logged-out and airgapped.
 */
export async function initializeCliHostIdentity(): Promise<ResolvedHostIdentity> {
  return initializeLocalHostIdentityForFactoryDir({
    factoryHome: getFactoryHome(),
    factoryDirName: getFactoryDirName(),
  });
}

/**
 * Auth-scoped registration leg: re-resolves the host identity against the
 * authed user, registering the host remotely when needed. Runs detached
 * behind {@link initializeCliHostIdentity}'s local leg (see
 * `initializeRegisteredCliHostIdentityTelemetry`); call it directly only
 * where a registered identity is a hard prerequisite, never on the blocking
 * startup path.
 */
export async function resolveCliHostIdentityRegistration(): Promise<ResolvedHostIdentity> {
  if (isCustomerPremSelected()) return await initializeCliHostIdentity();
  return resolveHostIdentityRegistrationForFactoryDir({
    factoryHome: getFactoryHome(),
    factoryDirName: getFactoryDirName(),
    getAuthedUser: () => getAuthedUser(getRuntimeAuthConfig()),
  });
}

type WrapCall = <T>(name: string, call: () => Promise<T>) => Promise<T>;

/**
 * Shared prelude: resolves the stable local host identity as a blocking
 * startup phase under the entrypoint's call wrapper. Both initializers trace
 * this symmetrically; when no startup root exists, the phase record simply
 * buffers.
 */
async function initializeLocalIdentity(
  options: CliHostIdentityInitOptions
): Promise<{ localIdentity: ResolvedHostIdentity; wrapCall: WrapCall }> {
  const wrapCall: WrapCall = options.wrapCall ?? ((_name, call) => call());
  const localIdentity = await runBlockingStartupPhase(
    StartupPhase.HostIdentityLocal,
    () => wrapCall('initLocalHostIdentity', () => initializeCliHostIdentity()),
    {
      operation: options.localStartupOperation,
      stateDigest: (identity) => identity,
    }
  );
  return { localIdentity, wrapCall };
}

/**
 * Local-only host-identity startup for lightweight bootstrap: it serves
 * short-lived commands, so telemetry is hostId-only by design and never
 * starts an authenticated registration call it would then have to drain.
 */
export async function initializeLocalCliHostIdentityTelemetry(
  options: CliHostIdentityInitOptions
): Promise<ResolvedHostIdentity> {
  const { localIdentity } = await initializeLocalIdentity(options);
  setHostIdentityProvider(() => ({ hostId: localIdentity.hostId }));
  return localIdentity;
}

/**
 * Full-entrypoint host-identity startup: joins only the stable local
 * identity, installs the telemetry host-identity provider, and resolves
 * auth-scoped registration detached — the provider exposes computerId as
 * soon as it arrives, and a registration failure is logged, never thrown
 * into startup. Entrypoints keep only their drain specifics.
 */
export async function initializeRegisteredCliHostIdentityTelemetry(
  options: CliHostIdentityInitOptions
): Promise<RegisteredCliHostIdentityInit> {
  const { localIdentity, wrapCall } = await initializeLocalIdentity(options);
  // The provider closes over the freshest identity: registration reassigns
  // it, so telemetry carries computerId from that moment on.
  let currentIdentity = localIdentity;
  setHostIdentityProvider(() => ({
    hostId: currentIdentity.hostId,
    computerId: currentIdentity.computerRegistration?.computerId,
  }));
  const registration = (options.registrationReady ?? Promise.resolve()).then(
    () =>
      startBackgroundStartupOperation(
        StartupPhase.HostIdentityRegistration,
        () =>
          wrapCall('resolveHostIdentityRegistration', () =>
            resolveCliHostIdentityRegistration()
          ),
        { stateDigest: (identity) => identity }
      )
  );
  const registrationSettled = registration
    .then((registeredIdentity) => {
      currentIdentity = registeredIdentity;
      logInfo('Host registration resolved', {
        source: options.entrypoint,
      });
    })
    .catch((error) => {
      logWarn('Host registration resolution failed', {
        source: options.entrypoint,
        cause: error,
      });
    });
  logInfo('Local host identity initialized', {
    source: options.entrypoint,
  });
  return { localIdentity, registration, registrationSettled };
}
