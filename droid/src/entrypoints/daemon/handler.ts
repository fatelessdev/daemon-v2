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

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { RelayCloseCode, ServiceName } from '@factory/common/shared';
import { DaemonCore } from '@factory/daemon-core';
import {
  LOCAL_MACHINE_ID,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  EnvironmentVariable,
  resolveEnvAsPositiveInt,
} from '@factory/environment';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { SpanAttribute } from '@factory/logging/tracing';
import { StartupPhase } from '@factory/logging/tracing/startup';
import { getCustomerPremOrigin } from '@factory/runtime/auth';
import { getFactoryHome } from '@factory/runtime/cli';
import { hasComputerRegistration } from '@factory/runtime/computer';
import { fetchFeatureFlags, getFlag } from '@factory/runtime/feature-flags';
import { getHostIdentityService } from '@factory/runtime/host';
import {
  loadShellEnvironment,
  isFactorydCgroupIsolationAdmitted,
  SHELL_ENV_FROM_PARENT_ENV_VAR,
  SHELL_ENV_TIMEOUT_MS,
} from '@factory/runtime/shell';
import { UpdateOutcome } from '@factory/updater';
import { getFactoryDirName } from '@factory/utils/environment';

import packageJson from '../../../package.json';
import { BackendClient } from '@/api/BackendClient';
import { daemonBootstrapProgress } from '@/entrypoints/daemon/bootstrapProgress';
import {
  DAEMON_BOOTSTRAP_STEP_TIMEOUT_MS,
  DAEMON_READY_MESSAGE_TYPE,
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
  getDaemonMachineType,
} from '@/environment';
import { isReleaseBuild } from '@/environmentResolution';
import { getI18n } from '@/i18n';
import type { McpCatalogPrewarmCounts } from '@/mcp/types';
import {
  failCurrentInProcessAgent,
  setAgentEnvironmentVariable,
} from '@/runtime/agent/AgentRuntimeScope';
import { stripWholeProcessSandboxBridgeEnv } from '@/sandbox/env';
import { prepareWholeProcessDescendantLaunch } from '@/sandbox/wholeProcessDescendantLaunch';
import {
  discoverConfigInstructions,
  pullConfigurations,
} from '@/services/config-sync/ConfigItemService';
import { resolveDaemonAgentHostFactory } from '@/services/daemon/daemonAgentExecutionConfig';
import {
  isSystemdNotifyEnabled,
  notifyReady,
  notifyStopping,
} from '@/services/daemon/notifyReady';
import { backfillMissionMetadataToCloud } from '@/services/mission/MissionMetadataBackfillService';
import { shouldRetainSessionForTaskWork } from '@/services/task-invocations/sessionRetention';
import { getUpdateService } from '@/services/update/getUpdateService';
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

function createParentIpcDisconnectedError(): CommanderError {
  return new CommanderError(
    1,
    'droid.daemon.ipc-disconnected',
    '--listen ipc parent IPC channel disconnected before daemon startup completed'
  );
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
  if (options.remoteAccess && getCustomerPremOrigin(getRuntimeAuthConfig())) {
    throw new CommanderError(
      1,
      'droid.daemon.customer-remote-access',
      'Customer deployments support local daemons only.'
    );
  }
  const ipcOnly = options.listen === DaemonListenMode.Ipc;
  let parentIpcDisconnected = false;
  let removeParentIpcDisconnectListener: (() => void) | undefined;
  let shutdown: ((closeCode?: RelayCloseCode) => Promise<void>) | undefined;
  let idleUpdateInFlight: Promise<UpdateOutcome> | undefined;
  let idleUpdateRestartPending = false;

  const assertParentIpcChannelConnected = (): void => {
    if (!ipcOnly) {
      return;
    }
    if (parentIpcDisconnected || !isParentIpcChannelConnected()) {
      throw createParentIpcDisconnectedError();
    }
  };

  const shutdownAfterParentIpcDisconnect = (): void => {
    parentIpcDisconnected = true;
    logInfo('Parent IPC channel disconnected, shutting down...');
    if (shutdown) {
      void shutdown();
      return;
    }
    void exitWithCode(0);
  };

  const env = getEnv();
  const runtimeAuthConfig = getRuntimeAuthConfig();
  const factoryDir = path.join(getFactoryHome(), getFactoryDirName());
  const logsDir = path.join(factoryDir, 'logs');

  if (ipcOnly) {
    if (typeof process.send !== 'function') {
      throw new CommanderError(
        1,
        'droid.daemon.ipc-unavailable',
        '--listen ipc requires the daemon to be spawned with an inherited IPC channel'
      );
    }
    if (process.connected === false) {
      throw createParentIpcDisconnectedError();
    }
    if (options.remoteAccess) {
      throw new CommanderError(
        1,
        'droid.daemon.ipc-remote-access',
        '--listen ipc cannot be combined with --remote-control'
      );
    }
    process.once('disconnect', shutdownAfterParentIpcDisconnect);
    removeParentIpcDisconnectListener = () => {
      process.removeListener('disconnect', shutdownAfterParentIpcDisconnect);
    };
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
      if (error instanceof CommanderError) {
        writeStderr(error.message);
        throw error;
      }

      const message = error instanceof Error ? error.message : String(error);
      writeStderr(message);
      throw new CommanderError(1, 'droid.daemon.remote-access', message);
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
  assertParentIpcChannelConnected();

  // Shutdown resolver - allows the keep-alive promise to resolve on signal
  let shutdownResolver: (() => void) | undefined;
  let isShuttingDown = false;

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
    agentHostFactory: await resolveDaemonAgentHostFactory(),
    discoverConfigInstructions,
    areSettingsWritesProhibited,

    // From CLI environment extras (properly resolved via @factory/environment)
    shell: env.extras.shell,
    homeDir: env.extras.homeDir,
    softwareFactoryWorkstream: options.softwareFactoryWorkstream,
    machineId,
    machineType,
    scmCredentialMode: env.extras.scmCredentialMode,
    scmCredentialPremOrigin: env.extras.scmCredentialPremOrigin,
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
    managedCgroupIsolation: () =>
      isFactorydCgroupIsolationAdmitted({
        providerType: computerProviderType,
        machineType,
        gateEnabled: getFlag(FactoryFeatureFlags.DaemonCgroupIsolation),
        override: getDaemonCgroupIsolationOverride(),
      }),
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

    // E2E testing: let the host app resolve an optional droid-session
    // timeout override so daemon-core itself stays env-agnostic. Applies
    // to both Local and Computer machine types.
    sessionTimeoutMsOverride: resolveEnvAsPositiveInt({
      name: EnvironmentVariable.OVERRIDE_DROID_SESSION_TIMEOUT_MS,
    }),

    // Delegation is silent from a parent's side: it looks idle for as long as
    // its Task tree works, and again while a finished background child's
    // result is still owed to it. daemon-core cannot see either obligation,
    // so the host answers from the durable Task ledger and transcripts.
    shouldRetainSessionForCleanup: shouldRetainSessionForTaskWork,

    // On Computers, stage idle auto-updates, then exit so the supervisor
    // restarts the daemon on the updated binary without racing the bound port.
    // Calls the updater directly (not runConditionalUpdate), so the
    // env/build auto-update gate must be honored here: an idle update
    // restarts the daemon, dropping the relay and any live session streams,
    // which FACTORY_DROID_AUTO_UPDATE_ENABLED=false exists to prevent.
    onIdleUpdate:
      machineType === MachineType.Computer && getEnv().extras.autoUpdateEnabled
        ? async (isCurrentlyIdle: () => boolean) => {
            if (!idleUpdateRestartPending) {
              const update =
                idleUpdateInFlight ??
                getUpdateService().runAutoUpdate({
                  launchUpdatedAsChild: false,
                  // The supervisor immediately launches the updated daemon.
                  warmAfterInstall: false,
                });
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
            await shutdown?.(RelayCloseCode.DaemonUpdating);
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
  };
  const daemon = await runBlockingStartupPhase(
    StartupPhase.DaemonCoreCreate,
    async () => new DaemonCore(daemonConfig)
  );

  logInfo('[daemon] DaemonCore created');

  // Every path into here ends the process, so shutting-down is the right
  // default. Tearing down the relay connection alone does not come through
  // this closure and must not report it.
  shutdown = async (
    closeCode: RelayCloseCode = RelayCloseCode.DaemonShuttingDown
  ) => {
    if (isShuttingDown) return;
    isShuttingDown = true;
    // Synchronous, before the first await: no connector catalog request may
    // start or publish behind the exit, including while a session is still
    // draining inside daemon.stop(). The shutdown coordinator's hook aborts
    // the same handle again at exit, after that drain.
    startup.catalog.abort();
    removeParentIpcDisconnectListener?.();
    removeParentIpcDisconnectListener = undefined;

    logInfo('Shutting down daemon...');

    // Tell systemd we're shutting down so it doesn't treat the imminent
    // exit as a crash (relevant under Type=notify).
    if (isSystemdNotifyEnabled()) {
      await notifyStopping();
    }

    // Resolve the keep-alive promise first
    if (shutdownResolver) {
      const resolver = shutdownResolver;
      shutdownResolver = undefined;
      resolver();
    }

    try {
      await daemon.stop(closeCode);
    } catch (error) {
      logException(error, 'Error stopping daemon');
    } finally {
      await exitWithCode(0);
    }
  };

  // Not passed directly: Node hands handlers the signal name, which would
  // land in the closeCode parameter.
  const shutdownOnSignal = (): void => {
    void shutdown?.();
  };
  process.on('SIGINT', shutdownOnSignal);
  process.on('SIGTERM', shutdownOnSignal);
  process.on('SIGHUP', shutdownOnSignal);

  // Catch unhandled errors in daemon mode to ensure cleanup runs.
  // Write a concise failure to stderr synchronously so the desktop-side
  // capture has a useful message even if telemetry fails to flush.
  // The process-level handler in daemon/run.ts has already routed an
  // attributable error to its agent; the daemon must keep serving the rest.
  process.on('uncaughtException', (error) => {
    if (failCurrentInProcessAgent(error)) return;
    writeStderr(`[daemon] Uncaught exception: ${formatStartupError(error)}`);
    logException(error, '[daemon] Uncaught exception in daemon');
    try {
      void CliTelemetryClient.getInstance()
        .forceFlush()
        .catch(() => {})
        .then(() => shutdown());
    } catch {
      void shutdown();
    }
  });
  process.on('unhandledRejection', (reason) => {
    if (failCurrentInProcessAgent(reason)) return;
    const error = reason instanceof Error ? reason : new Error(String(reason));
    writeStderr(`[daemon] Unhandled rejection: ${formatStartupError(error)}`);
    logException(error, '[daemon] Unhandled rejection in daemon');
    try {
      void CliTelemetryClient.getInstance()
        .forceFlush()
        .catch(() => {})
        .then(() => shutdown());
    } catch {
      void shutdown();
    }
  });

  if (isShuttingDown || parentIpcDisconnected) return;

  // Sessions consume the cached policy and local files while Pull runs. Its
  // shared-policy hydration and revision checks must not hold daemon readiness.
  startBackgroundStartupTask(
    StartupPhase.DaemonConfigPull,
    () => pullConfigurations(() => !isShuttingDown && !parentIpcDisconnected),
    { outcome: (outcome) => outcome }
  );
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
    assertParentIpcChannelConnected();
    await runBlockingStartupPhase(StartupPhase.DaemonStart, () =>
      daemon.start()
    );
  } catch (err) {
    isShuttingDown = true;
    removeParentIpcDisconnectListener?.();
    removeParentIpcDisconnectListener = undefined;
    if (ipcOnly && (parentIpcDisconnected || process.connected === false)) {
      logInfo(
        'Parent IPC channel disconnected before daemon startup completed, exiting'
      );
      await exitWithCode(0);
      return;
    }
    const error = err instanceof Error ? err : new Error(String(err));
    writeStderr(`[daemon] daemon.start() failed: ${formatStartupError(error)}`);
    logException(err, '[daemon] daemon.start() failed');
    await exitWithCode(1);
    return;
  }
  const daemonStartDurationMs = Date.now() - daemonStartBeganAt;
  daemonBootstrapProgress(
    ipcOnly
      ? 'daemon.start() completed -- ipc transport ready'
      : 'daemon.start() completed -- health endpoint live'
  );
  if (ipcOnly && !isParentIpcChannelConnected()) {
    logInfo(
      'Parent IPC channel disconnected before daemon ready message, shutting down...'
    );
    await shutdown();
    return;
  }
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

  logInfo('Daemon started', {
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
