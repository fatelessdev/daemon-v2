/**
 * `droid daemon` command - runs the Factory daemon server.
 *
 * This allows the CLI to operate in daemon mode, providing the same
 * functionality as the standalone `factoryd` binary but integrated
 * into a single `droid` binary.
 */
import { isIPv6 } from 'net';
import path from 'path';

import { CommanderError } from 'commander';

import { ComputerProviderType } from '@factory/common/api/v0/computers';
import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { SessionHostKind } from '@factory/common/session';
import { RelayCloseCode, ServiceName } from '@factory/common/shared';
import { DaemonCore } from '@factory/daemon-core';
import {
  DAEMON_READY_MESSAGE_TYPE,
  DAEMON_TEARDOWN_BUDGET_MS,
  LOCAL_MACHINE_ID,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  EnvironmentVariable,
  resolveEnvAsPositiveInt,
} from '@factory/environment';
import { logException, logInfo, logWarn } from '@factory/logging';
import { isFetchError, MetaError } from '@factory/logging/errors';
import { SpanAttribute } from '@factory/logging/tracing';
import { StartupPhase } from '@factory/logging/tracing/startup';
import {
  AuthStatusState,
  getAuthStatus,
  getCustomerPremOrigin,
  isConfiguredApiKeyDenied,
} from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import { hasComputerRegistration } from '@factory/runtime/computer';
import { fetchFeatureFlags, getFlag } from '@factory/runtime/feature-flags';
import { getHostIdentityService } from '@factory/runtime/host';
import {
  loadShellEnvironment,
  resolveFactorydToolsIsolation,
  SHELL_ENV_FROM_PARENT_ENV_VAR,
  SHELL_ENV_TIMEOUT_MS,
} from '@factory/runtime/shell';
import { UpdateOutcome } from '@factory/updater';
import { getFactoryDirName } from '@factory/utils/environment';
import { findErrorCause, getErrorKind } from '@factory/utils/errors';
import { sleep } from '@factory/utils/time';

import packageJson from '../../../package.json';
import { BackendClient } from '@/api/BackendClient';
import { getApiRejection } from '@/api/schemas';
import { materializeBunPtyLibrary } from '@/embed-native-libs';
import { daemonBootstrapProgress } from '@/entrypoints/daemon/bootstrapProgress';
import {
  DAEMON_BOOTSTRAP_STEP_TIMEOUT_MS,
  DAEMON_IPC_DISCONNECTED_ERROR_CODE,
  DAEMON_STARTED_LOG_MESSAGE,
  PERMANENT_AUTH_REJECTION_DETAILS,
  REMOTE_ACCESS_MISSING_CREDENTIAL_EXIT_DELAY_MS,
} from '@/entrypoints/daemon/constants';
import { DaemonListenMode } from '@/entrypoints/daemon/enums';
import {
  ensureRegisteredHostIdentityForRemoteAccess,
  readHostIdentity,
  resolveRelayConfig,
} from '@/entrypoints/daemon/remoteAccess';
import type {
  DaemonHostIdentityStartup,
  DaemonOptions,
  DaemonStartup,
} from '@/entrypoints/daemon/types';
import {
  areSettingsWritesProhibited,
  getRuntimeAuthConfig,
  getEnv,
  getDaemonCgroupIsolationOverride,
  getDaemonCgroupReserveOverride,
  getDaemonMachineType,
} from '@/environment';
import { isReleaseBuild } from '@/environmentResolution';
import { getI18n } from '@/i18n';
import type { McpCatalogPrewarmCounts } from '@/mcp/types';
import { setAgentEnvironmentVariable } from '@/runtime/agent/AgentRuntimeScope';
import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';
import { prepareWholeProcessDescendantLaunch } from '@/sandbox/wholeProcessDescendantLaunch';
import { backgroundProcessTracker } from '@/services/BackgroundProcessTracker';
import {
  discoverConfigInstructions,
  createConfigPullStartup,
} from '@/services/config-sync/ConfigItemService';
import {
  listSubagentSessionIds,
  resolveDaemonAgentHostFactory,
} from '@/services/daemon/daemonAgentExecutionConfig';
import {
  isSystemdNotifyEnabled,
  notifyReady,
  notifyStopping,
} from '@/services/daemon/notifyReady';
import {
  getSessionHostAdmission,
  nameSessionHost,
} from '@/services/daemon/sessionHostExclusion';
import { connectSharedSessionPeer } from '@/services/daemon/sharedSessionPeer';
import { backfillMissionMetadataToCloud } from '@/services/mission/MissionMetadataBackfillService';
import { shouldRetainSessionForTaskWork } from '@/services/task-invocations/sessionRetention';
import { getAdministratorDistributedOrigin } from '@/services/update/status';
import {
  finishUpdateBeforeFailedStartExit,
  runDaemonIdleUpdate,
} from '@/services/update/UpdateService';
import { withBootstrapTimeout } from '@/utils/bootstrapTimeout';
import { CliTelemetryClient } from '@/utils/cliTelemetryClient';
import { SHUTDOWN_HOOK_PRIORITY } from '@/utils/constants';
import { exitWithCode } from '@/utils/exitWithCode';
import { formatStartupError } from '@/utils/format';
import { getShutdownCoordinator } from '@/utils/shutdownCoordinator';
import {
  markStartupFailed,
  markStartupReady,
  runBlockingStartupPhase,
  setStartupComputerId,
  startBackgroundStartupOperation,
  startBackgroundStartupTask,
} from '@/utils/startupLatency';

import type {
  CustomModelTestRequest,
  DaemonCoreConfig,
} from '@factory/daemon-core';
import type { ResolvedHostIdentity } from '@factory/droid-sdk-core/protocol/host';

const DAEMON_BOOTSTRAP_STEP = {
  loadShellEnvironment: 'loadShellEnvironment',
  refreshHostIdentity: 'refreshHostIdentity',
  initCliTracing: 'initCliTracing',
  prewarmMcpCatalogs: 'prewarmMcpCatalogs',
} as const;

// stdout/stderr are best-effort: the parent (Electron on packaged Windows
// builds, or a developer's parent shell) can have already closed the pipe by
// the time we write, in which case Node emits 'error' (EPIPE) on the stream
// and -- absent a listener -- escalates to an uncaughtException that exits
// the daemon with code 1. Swallowing EPIPE here keeps the daemon running.
function writeStdout(message: string): void {
  try {
    process.stdout.write(`${message}\n`);
  } catch {
    // ignore write failures; the message is informational only
  }
}

async function refreshSessionIndexAfterFlagsReady(): Promise<void> {
  try {
    await fetchFeatureFlags();
    const { refreshSessionIndexInBackground } =
      await import('@factory/runtime/session-index');
    await refreshSessionIndexInBackground();
  } catch (error) {
    logWarn('[daemon] Session index background refresh failed', {
      cause: error,
    });
  }
}

function writeStderr(message: string): void {
  try {
    process.stderr.write(`${message}\n`);
  } catch {
    // ignore write failures; stderr is captured to a log file by the
    // desktop spawn, but in environments where the fd is closed we'd
    // rather lose the message than crash the process
  }
}

/**
 * Whether the start failed because Factory's backend refused this credential
 * with a 401 no retry clears. Its 401 carries no code, so the detail is the
 * verdict; any other detail (a missing token, an IdP outage) is not one.
 */
function isPermanentAuthRejection(error: unknown): boolean {
  const refusal = findErrorCause(
    error,
    (cause) => isFetchError(cause) && cause.response.status === 401
  );
  const detail = getApiRejection(refusal)?.detail;
  return detail !== undefined && PERMANENT_AUTH_REJECTION_DETAILS.has(detail);
}

/**
 * Holds a failed remote-access start that has no usable Factory credential
 * before it exits, so a service manager that restarts the daemon at once
 * spaces those restarts out: one with no credential at all, or one the server
 * refused for good (an API key its identity check denied, or a 401 naming a
 * dead credential). Someone at a terminal reads the error instead, and a stop
 * request ends the wait immediately.
 */
async function delayExitWithoutUsableCredential(error: unknown): Promise<void> {
  if (process.stdin.isTTY) return;
  const config = getRuntimeAuthConfig();
  const rejected =
    isConfiguredApiKeyDenied(config) || isPermanentAuthRejection(error);
  if (!rejected) {
    // Peeks without refreshing: an expired session that cannot reach auth
    // reads as Unknown, and a refresh here would repeat the one that just
    // failed.
    const status = await getAuthStatus(config);
    if (status.state !== AuthStatusState.Unauthenticated) return;
  }
  writeStderr(
    getI18n().t(
      rejected
        ? 'commands:daemon.remoteAccessWaitingForAcceptedCredential'
        : 'commands:daemon.remoteAccessWaitingForCredential',
      { seconds: REMOTE_ACCESS_MISSING_CREDENTIAL_EXIT_DELAY_MS / 1_000 }
    )
  );
  await sleep(
    REMOTE_ACCESS_MISSING_CREDENTIAL_EXIT_DELAY_MS,
    getShutdownCoordinator().exitSignal
  );
}

/** Convenience wrapper that wires up the daemon bootstrap progress + timeout. */
function daemonBootstrap<T>(
  stepName: string,
  fn: (signal: AbortSignal) => Promise<T>,
  ...fallback: [] | [T]
): Promise<T> {
  return withBootstrapTimeout(fn, {
    stepName,
    timeoutMs: DAEMON_BOOTSTRAP_STEP_TIMEOUT_MS,
    ...(fallback.length > 0 ? { fallback: fallback[0] } : {}),
    onProgress: daemonBootstrapProgress,
  });
}

/**
 * Fills the persisted MCP tool catalog for every remote server the daemon's
 * principal may use, so the first session seeds its tools before connecting
 * and finds a warm socket to each origin. Detached from readiness: the
 * transport opens and the ready message goes out whether or not a server
 * answers. Bounded like every other bootstrap step, with the live tally as
 * its fallback: at the deadline the phase ends with the counts gathered so
 * far and the signal stops the prewarm from starting servers, while a
 * connect already in flight ends on its own connect and list timeouts and
 * reaches only the log. A slow remote server is an expected outcome here,
 * not an exception to capture. Loaded lazily so the MCP client graph stays
 * off the handler import path.
 */
function startMcpCatalogPrewarm(): void {
  startBackgroundStartupTask(
    StartupPhase.DaemonMcpCatalogPrewarm,
    () => {
      const counts: McpCatalogPrewarmCounts = {
        admitted: 0,
        warmed: 0,
        failed: 0,
      };
      return daemonBootstrap(
        DAEMON_BOOTSTRAP_STEP.prewarmMcpCatalogs,
        async (signal) => {
          const { prewarmMcpCatalogs } =
            await import('@/mcp/prewarmMcpCatalogs');
          await prewarmMcpCatalogs({ signal, counts });
          return counts;
        },
        counts
      );
    },
    {
      attributes: ({ admitted, warmed, failed }) => ({
        [SpanAttribute.FACTORY_MCP_CATALOG_PREWARM_ADMITTED]: admitted,
        [SpanAttribute.FACTORY_MCP_CATALOG_PREWARM_WARMED]: warmed,
        [SpanAttribute.FACTORY_MCP_CATALOG_PREWARM_FAILED]: failed,
      }),
    }
  );
}

/**
 * Starts the login-shell environment load that daemon terminals and
 * sessions start from. Critical on machines
 * started by systemd where SHELL may be unset or /bin/sh: the resolved shell
 * (Linux default /bin/bash) finds init paths like nvm reliably. Never
 * rejects: failure or timeout resolves to the raw process environment, which
 * the consumer sanitizes exactly as it sanitizes a successful load.
 *
 * Runs off the ready path: run.ts starts it once settings init has applied
 * the org-managed env block the shell must inherit, and terminals and
 * sessions join the sanitized result when they start instead of daemon
 * readiness waiting here.
 *
 * The probe is a detached login shell running user startup scripts, so its
 * lifetime is bound to the daemon's: every exit request runs through the
 * shutdown coordinator, whose hook kills the probe's process group when the
 * daemon exits before it settles, as when `runDaemonAction` rejects the
 * options, relay registration fails, or a signal arrives. Without that, a
 * blocked startup script would run on until the probe's own deadline, or
 * outlive the daemon when the exit comes first. Registered in the same tick
 * as the spawn, so no exit can fall between them.
 *
 * A parent that already loaded the shell environment into our env (Desktop)
 * lets us skip a second, possibly slow, probe of the same shell. Its marker
 * is removed before the daemon spawns terminals or sessions, so they, and
 * any daemon started from them, still load their own shell environment.
 */
export function loadDaemonShellEnvironment(): Promise<NodeJS.ProcessEnv> {
  const inheritedShellEnvMarker = process.env[SHELL_ENV_FROM_PARENT_ENV_VAR];
  setAgentEnvironmentVariable(SHELL_ENV_FROM_PARENT_ENV_VAR, undefined);
  let shellEnvironment: Promise<NodeJS.ProcessEnv>;
  if (inheritedShellEnvMarker === '1') {
    logInfo('[daemon] Using shell environment loaded by parent process');
    shellEnvironment = Promise.resolve({ ...process.env });
  } else {
    const exit = new AbortController();
    getShutdownCoordinator().registerHook(
      'startup-shell-environment',
      async () => {
        exit.abort();
      },
      { priority: SHUTDOWN_HOOK_PRIORITY.StartupPreparation }
    );
    shellEnvironment = startBackgroundStartupOperation(
      StartupPhase.ShellEnvironment,
      () =>
        withBootstrapTimeout(
          (deadline) =>
            loadShellEnvironment(getEnv().extras.shell, {
              signal: AbortSignal.any([deadline, exit.signal]),
            }),
          {
            stepName: DAEMON_BOOTSTRAP_STEP.loadShellEnvironment,
            timeoutMs: SHELL_ENV_TIMEOUT_MS,
            fallback: { ...process.env },
            onProgress: daemonBootstrapProgress,
          }
        )
    );
  }
  if (inheritedShellEnvMarker === undefined) {
    return shellEnvironment;
  }
  // Bun's `delete process.env[...]` leaves the variable in the OS
  // environment, and bun-pty children inherit that environment beneath the
  // env passed to them. An explicit empty value masks the marker.
  return shellEnvironment.then((shellEnv) => ({
    ...shellEnv,
    [SHELL_ENV_FROM_PARENT_ENV_VAR]: '',
  }));
}

function isParentIpcChannelConnected(): boolean {
  return typeof process.send === 'function' && process.connected !== false;
}

/**
 * Build the daemon's host identity resolver.
 *
 * This is not a "read once" cache: every call attempts a fresh read so auth or
 * registration changes after daemon startup are observed. The cached value is
 * only the last-known-good fallback used when a fresh read fails or times out.
 * A successful read with no computerRegistration still replaces the cache,
 * because that means "not registered for the current auth context."
 */
function createHostIdentityResolver(
  startup: DaemonHostIdentityStartup
): () => Promise<ResolvedHostIdentity | null> {
  let cachedHostIdentity: ResolvedHostIdentity | null = startup.localIdentity;
  let startupRegistration: Promise<ResolvedHostIdentity> | undefined =
    startup.registration;

  return async () => {
    const hostIdentity = await daemonBootstrap(
      DAEMON_BOOTSTRAP_STEP.refreshHostIdentity,
      () => {
        const registration = startupRegistration;
        startupRegistration = undefined;
        return registration ?? readHostIdentity();
      },
      cachedHostIdentity
    );
    cachedHostIdentity = hostIdentity;
    return cachedHostIdentity;
  };
}

export async function runDaemonAction(
  options: DaemonOptions,
  startup: DaemonStartup
): Promise<void> {
  const hostIdentityStartup = startup.hostIdentity;
  const customerPrem = !!getCustomerPremOrigin(getRuntimeAuthConfig());
  // On a customer deployment only a provisioned OpenCompute computer runs
  // Relay; its provider is confirmed from Prem once the computer is read.
  const customerRemoteAccessRefused = () =>
    new CommanderError(
      1,
      'droid.daemon.customer-remote-access',
      'Customer deployments support local daemons only.'
    );
  if (
    options.remoteAccess &&
    customerPrem &&
    getDaemonMachineType(getEnv().extras) !== MachineType.Computer
  ) {
    throw customerRemoteAccessRefused();
  }
  const ipcOnly = options.listen === DaemonListenMode.Ipc;
  // Desktop's own daemon stays Desktop's whatever else it is asked to do.
  nameSessionHost(
    ipcOnly
      ? SessionHostKind.Desktop
      : options.remoteAccess
        ? SessionHostKind.Service
        : SessionHostKind.Terminal
  );
  let parentIpcDisconnected = false;
  let removeParentIpcDisconnectListener: (() => void) | undefined;
  let shutdown:
    | ((
        updateSessionHostPid?: (sessionId: string) => number | undefined
      ) => Promise<void>)
    | undefined;
  let idleUpdateInFlight: Promise<UpdateOutcome> | undefined;
  let idleUpdateRestartPending = false;

  const shutdownAfterParentIpcDisconnect = (): void => {
    parentIpcDisconnected = true;
    logInfo('Parent IPC channel disconnected, shutting down...');
    if (shutdown) {
      void shutdown();
      return;
    }
    void exitWithCode(0);
  };

  // A parent that leaves after the channel check at entry stops the daemon
  // however the daemon learns of it, never through the failed-start path:
  // that path waits for an update so a supervisor's restart runs it, and
  // nothing restarts a daemon whose parent left.
  const parentIpcGone = (): boolean => {
    if (!ipcOnly) return false;
    if (!parentIpcDisconnected && !isParentIpcChannelConnected()) {
      shutdownAfterParentIpcDisconnect();
    }
    return parentIpcDisconnected;
  };

  const env = getEnv();
  const runtimeAuthConfig = getRuntimeAuthConfig();
  const factoryDir = path.join(getFactoryHome(), getFactoryDirName());
  const logsDir = path.join(factoryDir, 'logs');

  // Before the first terminal request, which is when bun-pty loads it.
  try {
    materializeBunPtyLibrary(path.join(factoryDir, 'bin'));
  } catch (error) {
    // Errno only. An fs or dlopen error's message repeats the path it failed on.
    logWarn(
      "[daemon] Could not use a copy of the bundled terminal library; loading it through Bun's temp directory",
      { reason: getErrorKind(error) }
    );
  }

  if (ipcOnly) {
    if (typeof process.send !== 'function') {
      throw new CommanderError(
        1,
        'droid.daemon.ipc-unavailable',
        "The daemon has no IPC channel for --listen ipc. Have the parent process start the droid executable itself with an IPC channel (in Node, 'ipc' in stdio). A wrapper that does not pass the channel on, such as the npm package's JavaScript launcher, causes this error."
      );
    }
    // Bun opens the inherited channel when the first 'disconnect' listener
    // registers, so connectedness is read only after registering, before
    // anything yields. A descriptor this process never inherited then reads
    // as disconnected with no event, so the refusal says the channel was
    // unavailable rather than that the parent left.
    process.once('disconnect', shutdownAfterParentIpcDisconnect);
    removeParentIpcDisconnectListener = () => {
      process.removeListener('disconnect', shutdownAfterParentIpcDisconnect);
    };
    if (!isParentIpcChannelConnected()) {
      removeParentIpcDisconnectListener();
      throw new CommanderError(
        1,
        DAEMON_IPC_DISCONNECTED_ERROR_CODE,
        "The IPC channel for --listen ipc was unavailable before the daemon was ready. If the parent process closed the channel on purpose or was stopping, nothing needs to be done. Otherwise, have the parent process start the droid executable itself with an IPC channel (in Node, 'ipc' in stdio)."
      );
    }
    if (options.remoteAccess) {
      removeParentIpcDisconnectListener();
      throw new CommanderError(
        1,
        'droid.daemon.ipc-remote-access',
        '--listen ipc cannot be combined with --remote-control'
      );
    }
  }

  logInfo('[daemon] Starting daemon action', {
    port: options.port,
    host: options.host,
    platform: process.platform,
    pid: process.pid,
    // eslint-disable-next-line factory/no-nested-log-metadata -- daemon IPC/listen startup flags consumed as a unit
    value: {
      parentPid: options.parentPid,
      livenessFd: options.livenessFd,
      listen: options.listen,
      ipcOnly,
    },
  });

  const getHostIdentity = createHostIdentityResolver(hostIdentityStartup);

  // Resolve relay config only when --remote-access is explicitly requested
  let relay: Awaited<ReturnType<typeof resolveRelayConfig>> = null;
  let computerProviderType: string | undefined;
  if (options.remoteAccess) {
    try {
      const { hostIdentity: registeredHostIdentity, computer } =
        await runBlockingStartupPhase(StartupPhase.HostRegistration, () =>
          ensureRegisteredHostIdentityForRemoteAccess({
            getHostIdentity,
          })
        );
      if (
        customerPrem &&
        computer.providerType !== ComputerProviderType.OpenComputeV1
      ) {
        throw customerRemoteAccessRefused();
      }
      computerProviderType = computer.providerType;
      relay = await runBlockingStartupPhase(StartupPhase.RelayConfig, () =>
        resolveRelayConfig(
          registeredHostIdentity.computerRegistration,
          computer
        )
      );
      if (!relay) {
        throw new CommanderError(
          1,
          'droid.daemon.remote-access',
          getI18n().t('commands:daemon.remoteAccessRelayUrlRequired')
        );
      }
      const registeredComputerId =
        registeredHostIdentity.computerRegistration.computerId;
      // Before any session or terminal spawns, so every one inherits it.
      setAgentEnvironmentVariable(
        EnvironmentVariable.FACTORY_COMPUTER_ID,
        registeredComputerId
      );
      hostIdentityStartup.computerContext?.resolve(async () => {
        // Unlike telemetry's last-known-good resolver, overwrite admission
        // requires a fresh registration read and must fail closed.
        const identity = await readHostIdentity();
        if (
          !hasComputerRegistration(identity) ||
          identity.hostId !== registeredHostIdentity.hostId ||
          identity.computerRegistration.computerId !== registeredComputerId
        ) {
          throw new MetaError('Computer preference identity was retired');
        }
        return identity;
      });
    } catch (error) {
      hostIdentityStartup.computerContext?.reject(error);
      const failure =
        error instanceof CommanderError
          ? error
          : new CommanderError(
              1,
              'droid.daemon.remote-access',
              error instanceof Error ? error.message : String(error)
            );
      writeStderr(failure.message);
      await delayExitWithoutUsableCredential(error);
      throw failure;
    }
  }

  const machineId = env.extras.remoteMachineId ?? LOCAL_MACHINE_ID;
  const machineType = getDaemonMachineType(env.extras);

  CliTelemetryClient.getInstance().setMachineContext(machineId, machineType);
  const computerId =
    relay?.computerId ??
    hostIdentityStartup.localIdentity.computerRegistration?.computerId;

  // Registration is detached from startup: when no computerId was available
  // at tracing init (the relay path already provides one), stamp the
  // registered id on the startup root at close if it resolves in time.
  if (computerId === undefined) {
    void hostIdentityStartup.registration
      .then((identity) => {
        const registeredId = identity.computerRegistration?.computerId;
        if (registeredId) setStartupComputerId(registeredId);
      })
      .catch(() => {});
  }

  // Replace the CLI tracing client with factory.app=daemon. Runtime machine
  // identity belongs on the startup root so managed and local daemon startup
  // distributions can be segmented without joining through log records.
  await daemonBootstrap(
    DAEMON_BOOTSTRAP_STEP.initCliTracing,
    () =>
      runBlockingStartupPhase(StartupPhase.TracingInit, async () => {
        const { initCliTracing } =
          await import('@/telemetry/system/initCliTracing');
        await initCliTracing({
          serviceNameOverride: ServiceName.Daemon,
          rootAttributes: {
            [SpanAttribute.FACTORY_MACHINE_TYPE]: machineType,
            ...(computerId
              ? { [SpanAttribute.FACTORY_COMPUTER_ID]: computerId }
              : {}),
          },
        });
      }),
    undefined
  );
  if (parentIpcGone()) return;

  // Shutdown resolver - allows the keep-alive promise to resolve on signal
  let shutdownResolver: (() => void) | undefined;
  let isShuttingDown = false;
  const startConfigPull = createConfigPullStartup(
    () => !isShuttingDown && !parentIpcDisconnected
  );

  const backendClient = new BackendClient();
  const daemonConfig = {
    port: options.port,
    host: options.host,
    unix: options.unix,
    ipcOnly,
    debug: options.debug,
    // When --droid-path is explicitly provided, use it. Otherwise, let
    // DroidProcessManager.spawn() resolve the command via resolveDroidCommand().
    droidExecPath: options.droidPath,
    prepareDroidChildLaunch: prepareWholeProcessDescendantLaunch,
    agentHostFactory: resolveDaemonAgentHostFactory(),
    discoverConfigInstructions,
    startConfigPull,
    onAuthenticatedConnection: startup.onAuthenticatedConnection,
    areSettingsWritesProhibited,
    testCustomModel: async (request: CustomModelTestRequest) =>
      (await import('@/services/daemon/customModelTest')).testCustomModel(
        request
      ),
    connectSharedSessionPeer,
    listSubagentSessionIds,

    // From CLI environment extras (properly resolved via @factory/environment)
    shell: env.extras.shell,
    homeDir: env.extras.homeDir,
    machineId,
    machineType,
    hostAdmission: getSessionHostAdmission(),
    scmCredentialMode: env.extras.scmCredentialMode,
    scmCredentialPremOrigin: env.extras.scmCredentialPremOrigin,
    onScmCredentialsChanged: startup.onScmCredentialsChanged,
    // Not awaited here: terminals and sessions join this promise when they
    // start, off daemon readiness. Sanitize whatever resolves, not only the
    // fallback: a successful loadShellEnvironment() starts from raw
    // process.env and would otherwise forward bridge material into every
    // daemon PTY and session. loadDaemonShellEnvironment never rejects, so no
    // catch is needed.
    loginShellEnv: startup.shellEnvironment.then((shellEnv) =>
      Object.fromEntries(
        Object.entries(stripWholeProcessSandboxBridgeEnv(shellEnv)).filter(
          (entry): entry is [string, string] => entry[1] !== undefined
        )
      )
    ),
    resolveRipgrepPath: async () => {
      const { requireRipgrepPath } = await import('@/utils/grep-utils');
      return requireRipgrepPath();
    },

    // From CLI base environment
    isProductionTier: env.isProductionTier,
    apiBaseUrl: runtimeAuthConfig.apiBaseUrl,
    appBaseUrl: env.appBaseUrl,
    runtimeAuthConfig,
    resolveOperation: backendClient.resolveOperation.bind(backendClient),
    deploymentEnv: env.deploymentEnv,

    // CLI version as daemon version
    version: packageJson.version,
    toolsIsolation: () =>
      resolveFactorydToolsIsolation({
        providerType: computerProviderType,
        machineType,
        gateEnabled: getFlag(FactoryFeatureFlags.DaemonCgroupIsolation),
        override: getDaemonCgroupIsolationOverride(),
      }),
    managedCgroupReserveOverride: getDaemonCgroupReserveOverride(),
    // Only a release binary's package version describes the code running;
    // a source checkout carries the last release's number.
    releaseVersion: isReleaseBuild() ? packageJson.version : undefined,

    // Relay config (only for the explicit --remote-access path)
    relay: relay
      ? {
          relayUrl: relay.relayUrl,
          computerId: relay.computerId,
          resolveCredential: relay.resolveCredential,
        }
      : undefined,
    // Factory local daemons can enable relay on demand. Customer daemons
    // remain local-only even when launched over parent IPC.
    relayCapable: !getCustomerPremOrigin(runtimeAuthConfig),
    getHostIdentity,
    // The resolver above falls back to a cached identity; heartbeats must not.
    getFreshHostIdentity: readHostIdentity,
    getComputerIdentity: () => getHostIdentityService().getComputerIdentity(),

    // E2E testing: allow bypass token authentication
    testingBypassTokenPassword: runtimeAuthConfig.testingBypassTokenPassword,

    maxSessions: options.maxSessions,

    // E2E testing: let the host app resolve an optional droid-session
    // timeout override so daemon-core itself stays env-agnostic. Applies
    // to both Local and Computer machine types.
    sessionTimeoutMsOverride: resolveEnvAsPositiveInt({
      name: EnvironmentVariable.OVERRIDE_DROID_SESSION_TIMEOUT_MS,
    }),
    heartbeatIntervalMsOverride: resolveEnvAsPositiveInt({
      name: EnvironmentVariable.FACTORY_DAEMON_HEARTBEAT_INTERVAL_MS,
    }),
    checkInDelayMsOverride: resolveEnvAsPositiveInt({
      name: EnvironmentVariable.FACTORY_WORKSTREAM_CHECK_IN_DELAY_MS,
    }),

    // Delegation is silent from a parent's side: it looks idle for as long as
    // its Task tree works, and again while a finished background child's
    // result is still owed to it. daemon-core cannot see either obligation,
    // so the host answers from the durable Task ledger and transcripts.
    shouldRetainSessionForCleanup: async (params) =>
      (await shouldRetainSessionForTaskWork(params)) === true,
    canReclaimSession: async (params) =>
      (await shouldRetainSessionForTaskWork(params)) === false,

    // On Computers, stage idle auto-updates, then exit so the supervisor
    // restarts the daemon on the updated binary without racing the bound port.
    // Calls the updater directly (not runConditionalUpdate), so the
    // env/build auto-update gate must be honored here: an idle update
    // restarts the daemon, dropping the relay and any live session streams,
    // which FACTORY_DROID_AUTO_UPDATE_ENABLED=false exists to prevent. A
    // machine Prem did not provision gets Droid from its administrator. A
    // daemon on parent IPC installs none: no supervisor restarts it, so it
    // would keep running the old release and stay due for the same install
    // on every later idle stretch.
    onIdleUpdate:
      machineType === MachineType.Computer &&
      !ipcOnly &&
      getEnv().extras.autoUpdateEnabled &&
      getAdministratorDistributedOrigin() === undefined
        ? async (
            isCurrentlyIdle: () => boolean,
            getSessionHostPid: (sessionId: string) => number | undefined
          ) => {
            if (!idleUpdateRestartPending) {
              const update = idleUpdateInFlight ?? runDaemonIdleUpdate();
              idleUpdateInFlight = update;
              let outcome: UpdateOutcome;
              try {
                outcome = await update;
              } finally {
                if (idleUpdateInFlight === update) {
                  idleUpdateInFlight = undefined;
                }
              }
              if (outcome !== UpdateOutcome.Updated) {
                return;
              }
              idleUpdateRestartPending = true;
            }

            if (!isCurrentlyIdle()) {
              logInfo(
                '[daemon] Idle update applied; supervisor restart deferred until Computer is idle'
              );
              return;
            }

            logInfo(
              '[daemon] Idle update applied; exiting for supervisor restart'
            );
            await shutdown?.(getSessionHostPid);
          }
        : undefined,

    // Liveness pipe: daemon-core monitors the inherited fd and calls back
    // when the pipe closes (parent exited or crashed)
    livenessFd:
      options.livenessFd != null && options.livenessFd >= 0
        ? options.livenessFd
        : undefined,
    onLivenessPipeClosed: () => {
      logInfo('Parent process gone (liveness pipe closed), shutting down...');
      void shutdown?.();
    },

    // Parent PID polling: alternative to liveness pipe for platforms where
    // the pipe-based monitor triggers Bun runtime crashes (Windows).
    parentPid:
      options.parentPid != null && options.parentPid > 0
        ? options.parentPid
        : undefined,
    onParentPidGone: () => {
      logInfo('Parent process gone (PID no longer exists), shutting down...');
      void shutdown?.();
    },
  } satisfies DaemonCoreConfig;
  const daemon = await runBlockingStartupPhase(
    StartupPhase.DaemonCoreCreate,
    async () => new DaemonCore(daemonConfig)
  );

  logInfo('[daemon] DaemonCore created');

  // Every path into here ends the process, so shutting-down is the right
  // default. Tearing down the relay connection alone does not come through
  // this closure and must not report it. Only the update handler passes
  // `updateSessionHostPid`, which makes the exit that update's.
  shutdown = async (updateSessionHostPid) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    if (updateSessionHostPid) {
      // Here, not in the handler: an update that finds another shutdown
      // already owning the exit returned above, and marks nothing.
      try {
        backgroundProcessTracker.markUpdateStopUnderway(updateSessionHostPid);
      } catch (error) {
        // The update is installed, so the restart goes on; the sessions
        // of the commands it stops are then not told.
        logWarn(
          '[daemon] Failed to mark the background commands an update stops',
          { cause: error }
        );
      }
    }
    // Synchronous, before the first await: no connector catalog request may
    // start or publish behind the exit, including while a session is still
    // draining inside daemon.stop(). The shutdown coordinator's hook aborts
    // the same handle again at exit.
    startup.catalog.abort();
    removeParentIpcDisconnectListener?.();
    removeParentIpcDisconnectListener = undefined;

    // Parent loss (its IPC channel, liveness pipe or PID), an applied idle
    // update and a crash each log their own cause before calling this. An
    // exit the shutdown coordinator started, such as a signal or an exit
    // request, has logged nothing, so this line names its cause.
    const exitCause = getShutdownCoordinator().exitCause;
    logInfo(
      'Shutting down daemon...',
      exitCause === undefined ? undefined : { reason: exitCause }
    );

    // Resolve the keep-alive promise first
    if (shutdownResolver) {
      const resolver = shutdownResolver;
      shutdownResolver = undefined;
      resolver();
    }

    const closeCode = updateSessionHostPid
      ? RelayCloseCode.DaemonUpdating
      : RelayCloseCode.DaemonShuttingDown;
    // Started before any await: stop() ends the core's lifetime
    // synchronously, so a startup pass that settles while systemd is being
    // told cannot relaunch the daemon behind this shutdown.
    const stopped = daemon.stop(closeCode).catch((error: unknown) => {
      logException(error, 'Error stopping daemon');
    });
    const teardown = new Promise<void>((resolve) => {
      const budget = setTimeout(() => {
        logWarn('[daemon] Teardown did not finish before its deadline', {
          timeout: DAEMON_TEARDOWN_BUDGET_MS,
        });
        resolve();
      }, DAEMON_TEARDOWN_BUDGET_MS);
      void (async () => {
        try {
          // Tell systemd we're shutting down so it doesn't treat the imminent
          // exit as a crash (relevant under Type=notify).
          if (isSystemdNotifyEnabled()) {
            await notifyStopping();
          }
        } finally {
          await stopped;
          clearTimeout(budget);
          resolve();
        }
      })();
    });
    // The coordinator owns the exit and may already be running it for a
    // signal; held here, no exit request ends the process mid-drain, and the
    // budget keeps a stalled stop step from holding it past a supervisor's
    // SIGTERM grace. A parent IPC disconnect is bounded the same way: the
    // keep-alive above has resolved, so the CLI's natural exit commits the
    // process to exiting while this stop still runs.
    getShutdownCoordinator().deferExit(teardown);

    try {
      await teardown;
    } finally {
      await exitWithCode(0);
    }
  };

  // The coordinator owns the process's signals. The daemon stops whenever the
  // process commits to exiting, including before this point, whoever asked.
  // Not passed directly: the listener's event would land in
  // updateSessionHostPid.
  const shutdownOnExit = (): void => {
    void shutdown?.();
  };
  const { exitSignal } = getShutdownCoordinator();
  if (exitSignal.aborted) {
    shutdownOnExit();
  } else {
    exitSignal.addEventListener('abort', shutdownOnExit, { once: true });
  }

  // run.ts has already written the crash to stderr and the log, and its exit
  // request has started the stop, by the time it calls this; the flush does
  // not wait on the stop, so that report reaches telemetry even when stopping
  // the daemon stalls.
  startup.onFatalError(async () => {
    try {
      await CliTelemetryClient.getInstance().forceFlush();
    } catch (error) {
      logWarn('[daemon] Telemetry flush before a crash shutdown failed', {
        cause: error,
      });
    }
    await shutdown();
  });

  if (isShuttingDown || parentIpcGone()) return;

  // Transport readiness stays independent; automation-run workers
  // join this same Pull at their first turn, without holding initialization.
  void startConfigPull();
  // Telemetry around `daemon.start()` so we can verify in Axiom that
  // (a) `daemon.start()` resolves only after the relay handshake
  // completes when `--remote-access` is on, and (b) `notifyReady()`
  // fires after that. Pairing the start/end timestamps with whether
  // we have a `NOTIFY_SOCKET` makes it trivial to confirm the
  // `Type=notify` gate is actually engaged in production.
  const daemonStartBeganAt = Date.now();
  logInfo('[daemon] daemon.start() begin', {
    isEnabled: !!options.remoteAccess,
    hasState: isSystemdNotifyEnabled(),
  });

  // Org and managed settings were hydrated and the sandbox initialized by the
  // daemon bootstrap before this handler ran; the prewarm overlaps the
  // transport opening below and is never joined by it.
  startMcpCatalogPrewarm();

  daemonBootstrapProgress('daemon.start() calling');
  try {
    await runBlockingStartupPhase(StartupPhase.DaemonStart, () =>
      daemon.start()
    );
  } catch (err) {
    // Shutdown makes the start resolve, so this is a real failure even when
    // shutdown() began first; it is reported, and that shutdown owns the exit.
    const exitOwned = isShuttingDown;
    isShuttingDown = true;
    removeParentIpcDisconnectListener?.();
    removeParentIpcDisconnectListener = undefined;
    if (ipcOnly && (parentIpcDisconnected || process.connected === false)) {
      logInfo(
        'Parent IPC channel disconnected before daemon startup completed, exiting'
      );
      if (!exitOwned) await exitWithCode(0);
      return;
    }
    const error = err instanceof Error ? err : new Error(String(err));
    writeStderr(`[daemon] daemon.start() failed: ${formatStartupError(error)}`);
    logException(err, '[daemon] daemon.start() failed');
    if (!exitOwned) {
      await finishUpdateBeforeFailedStartExit();
      await exitWithCode(1);
    }
    return;
  }
  // A start that shutdown() overtook, including one parked behind a factoryd
  // relaunch, must not report readiness after STOPPING=1.
  if (isShuttingDown) return;
  const daemonStartDurationMs = Date.now() - daemonStartBeganAt;
  daemonBootstrapProgress(
    ipcOnly
      ? 'daemon.start() completed -- ipc transport ready'
      : 'daemon.start() completed -- health endpoint live'
  );
  if (parentIpcGone()) return;
  // Any parent holding an IPC channel learns readiness from this message
  // instead of probing the transport; only an IPC-only daemon depends on the
  // channel staying open.
  if (isParentIpcChannelConnected()) {
    try {
      const sentReadyMessage = process.send?.({
        type: DAEMON_READY_MESSAGE_TYPE,
        pid: process.pid,
        version: packageJson.version,
      });
      if (
        ipcOnly &&
        sentReadyMessage === false &&
        process.connected === false
      ) {
        logInfo(
          'Parent IPC channel disconnected while sending daemon ready message, shutting down...'
        );
        await shutdown();
        return;
      }
    } catch (error) {
      if (ipcOnly && process.connected === false) {
        await shutdown();
        logException(
          error,
          '[daemon] Failed to send IPC ready message after parent disconnect'
        );
        return;
      }
      logException(error, '[daemon] Failed to send IPC ready message');
    }
  }
  logInfo('[daemon] daemon.start() complete', {
    durationMs: daemonStartDurationMs,
    isEnabled: !!options.remoteAccess,
    hasState: isSystemdNotifyEnabled(),
  });

  // Signal systemd that the daemon is ready to accept work. With
  // `Type=notify` in the unit file, `systemctl start` blocks until
  // this fires, gating provisioning steps (e.g. install-deps) on
  // the daemon being actually registered with the relay rather
  // than just having been forked.
  const notifyBeganAt = Date.now();
  const systemdNotifyEnabled = isSystemdNotifyEnabled();
  const supervisorReady = !systemdNotifyEnabled || (await notifyReady());
  // Startup is complete only after the process has announced readiness to
  // its supervisor. This keeps the startup root aligned with what systemd,
  // Electron IPC, and provisioning observe rather than transport readiness
  // alone.
  if (supervisorReady) {
    markStartupReady();
  } else {
    markStartupFailed(new Error('systemd readiness notification failed'));
  }
  logInfo('[daemon] notifyReady() complete', {
    durationMs: Date.now() - notifyBeganAt,
    lifetimeMs: Date.now() - daemonStartBeganAt,
    hasState: isSystemdNotifyEnabled(),
  });

  // --port 0 binds an OS-assigned port, so advertise the bound one.
  const listeningPort = daemon.getPort() ?? options.port;
  const t = getI18n().t;
  writeStdout(t('commands:daemon.running'));
  writeStdout(t('commands:daemon.version', { version: packageJson.version }));
  writeStdout(t('commands:daemon.pid', { pid: process.pid }));
  writeStdout(t('commands:daemon.logs', { path: logsDir }));
  if (ipcOnly) {
    writeStdout('IPC transport: parent process');
  } else if (options.unix) {
    writeStdout(t('commands:daemon.unixSocket', { path: options.unix }));
  } else if (options.port != null) {
    writeStdout(
      t('commands:daemon.wsEndpoint', {
        host: isIPv6(options.host) ? `[${options.host}]` : options.host,
        port: listeningPort,
      })
    );
  }
  if (relay) {
    writeStdout(
      t('commands:daemon.relayNamed', {
        url: relay.relayUrl,
        name: relay.computerName,
        id: relay.computerId,
      })
    );
  }
  writeStdout(t('commands:daemon.pressCtrlCToStop'));

  logInfo(DAEMON_STARTED_LOG_MESSAGE, {
    host: ipcOnly ? 'ipc' : (options.unix ?? options.host),
    port: ipcOnly || options.unix ? undefined : listeningPort,
    version: packageJson.version,
  });
  void refreshSessionIndexAfterFlagsReady();
  void backfillMissionMetadataToCloud().catch((error) => {
    logWarn('Mission metadata backfill failed', {
      cause: error,
    });
  });

  // Wait for shutdown signal (resolved by shutdown handler)
  await new Promise<void>((resolve) => {
    shutdownResolver = resolve;
  });
}
