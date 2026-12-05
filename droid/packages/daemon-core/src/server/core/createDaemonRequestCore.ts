import { DaemonDroidEvent } from '@factory/droid-sdk-core/protocol/daemon';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  formatDroidCommandForShell,
  resolveDroidCommand,
} from '@factory/runtime/cli';

import { DROID_METHOD_SET } from '../../capabilities/constants';
import { DroidRegistry } from '../../droid/droid-registry';
import { getMaxDaemonSessions } from '../../utils/settings';
import {
  PENDING_DAEMON_REQUEST_MAX_RESEND_ATTEMPTS,
  PENDING_DAEMON_REQUEST_TTL_MS,
  PENDING_ELICITATION_MAX_AGE_MS,
} from '../constants/constants';
import { DaemonConnectionHandler } from '../daemon-connection-handler';
import { PendingDaemonRequestStore } from '../handlers/pending-daemon-request-store';
import { RequestDispatcher } from '../request-dispatcher';

import type { DroidCapability } from '../../capabilities/droid/types';
import type { BaseRequestHandler } from '../handlers/base-request-handler';
import type { ConnectionCleanupHook } from '../types';
import type {
  CapabilityToolbox,
  DaemonCapability,
  DaemonRequestCore,
  DaemonRequestCoreConfig,
  DaemonRequestCoreEnv,
} from './types';

/**
 * A turn waiting on the user's answer sends nothing, so the silence is the
 * user's, not the session's: the session stays while its worker is blocked on
 * a prompt that is still worth answering.
 */
function isWaitingOnUser(
  pendingRequests: PendingDaemonRequestStore,
  sessionId: string
): boolean {
  const waiting = pendingRequests.hasPromptBlockingWorker(
    sessionId,
    Date.now() - PENDING_ELICITATION_MAX_AGE_MS
  );
  if (waiting) {
    logInfo(
      '[Daemon] Retaining inactive session for a prompt waiting on the user',
      {
        sessionId,
      }
    );
  }
  return waiting;
}

function isDroidCapability(
  capability: DaemonCapability
): capability is DroidCapability {
  return capability.methods.some((method) => DROID_METHOD_SET.has(method));
}

export async function createDaemonRequestCore(
  config: DaemonRequestCoreConfig
): Promise<{
  core: DaemonRequestCore;
  connectionHandler: DaemonConnectionHandler;
}> {
  let connectionHandler: DaemonConnectionHandler | undefined;

  const pendingRequests = new PendingDaemonRequestStore({
    defaultTtlMs: PENDING_DAEMON_REQUEST_TTL_MS,
    defaultMaxResendAttempts: PENDING_DAEMON_REQUEST_MAX_RESEND_ATTEMPTS,
    noTimeoutMethods: [
      DaemonDroidEvent.ASK_USER,
      DaemonDroidEvent.PICK_OPTIONS,
      DaemonDroidEvent.REQUEST_PERMISSION,
    ],
  });

  const canReclaim = config.canReclaimSession;
  const registry = new DroidRegistry(config.machineId, config.machineType, {
    readMaxSessions: () => getMaxDaemonSessions(config.maxSessions),
    sessionHostLockDir: config.sessionHostLockDir,
    hostAdmission: config.hostAdmission,
    sessionTimeoutMsOverride: config.sessionTimeoutMsOverride,
    shouldRetainSessionForCleanup: async (params) =>
      isWaitingOnUser(pendingRequests, params.sessionId) ||
      ((await config.shouldRetainSessionForCleanup?.(params)) ?? false),
    canReclaimSession:
      canReclaim &&
      (async (params) =>
        !isWaitingOnUser(pendingRequests, params.sessionId) &&
        canReclaim(params)),
    broadcastToAuthenticatedConnections: (message, isRecipient) => {
      if (!connectionHandler) {
        logWarn(
          '[Daemon] Daemon connection handler not ready - skipping broadcast to authenticated connections'
        );
        return;
      }
      connectionHandler.broadcastToAuthenticatedConnections(
        message,
        isRecipient
      );
    },
  });

  const env: DaemonRequestCoreEnv = {
    apiClient: config.apiClient,
    runtimeAuthConfig: config.runtimeAuthConfig,
    apiBaseUrl: config.apiBaseUrl,
    deploymentEnv: config.deploymentEnv,
    isDevelopment: config.isDevelopment,
    machineId: config.machineId,
    machineType: config.machineType,
    homeDir: config.homeDir,
    shell: config.shell,
    loginShellEnv: config.loginShellEnv,
    getChildEnvironment: config.getChildEnvironment,
    droidExecPath: config.droidExecPath,
    releaseVersion: config.releaseVersion,
    resolveRipgrepPath: config.resolveRipgrepPath,
    getRelayComputerId: config.getRelayComputerId,
  };

  // Per-connection cleanup seam: the terminal capability installs a hook to
  // release PTYs for a connection that dropped or that a re-verify left a
  // viewer's. Reads `connectionHandler` at call time, after it is assigned
  // below.
  const setConnectionCleanup = (hook: ConnectionCleanupHook): void => {
    if (!connectionHandler) {
      throw new MetaError(
        'setConnectionCleanup called before the connection handler was wired'
      );
    }
    connectionHandler.setConnectionCleanup(hook);
  };

  const toolbox: CapabilityToolbox = {
    env,
    registry,
    pendingRequests,
    getConnectionHandler: () => {
      if (!connectionHandler) {
        throw new MetaError(
          'Daemon connection handler is unavailable before core initialization'
        );
      }
      return connectionHandler;
    },
    setConnectionCleanup,
  };

  const loadedHandlers = new Set<BaseRequestHandler>();

  const droidCapability = config.capabilities.find(isDroidCapability);
  if (!droidCapability) {
    throw new MetaError(
      'createDaemonRequestCore requires the droid capability to be enabled'
    );
  }
  const droidHandler = await droidCapability.load(
    droidCapability.buildDeps(toolbox)
  );

  const requestDispatcher = new RequestDispatcher(
    config.debug ?? false,
    droidHandler
  );

  // The command sessions launch with, so clients can have an agent run this
  // droid rather than whichever one is on PATH.
  const droidCommand = config.droidExecPath
    ? { execPath: config.droidExecPath, prefixArgs: [] }
    : resolveDroidCommand(config.isDevelopment);

  connectionHandler = new DaemonConnectionHandler({
    droidRegistry: registry,
    droidHandler,
    requestDispatcher,
    cliVersion: config.cliVersion,
    droidCommand: formatDroidCommandForShell(droidCommand),
    runtimeAuthConfig: config.runtimeAuthConfig,
    homeDir: config.homeDir,
    machineType: config.machineType,
    connectionLabel: config.connectionLabel,
    onAuthenticatedConnection: config.onAuthenticatedConnection,
  });

  requestDispatcher.bind(droidCapability.methods, async () => droidHandler);
  loadedHandlers.add(droidHandler);

  for (const capability of config.capabilities) {
    if (capability === droidCapability) {
      continue;
    }
    requestDispatcher.bind(capability.methods, async () => {
      const handler = await capability.load(capability.buildDeps(toolbox));
      loadedHandlers.add(handler);
      return handler;
    });
  }

  const core: DaemonRequestCore = {
    registry,
    pendingRequests,
    getActiveAutomationRuns: () => droidHandler.getActiveAutomationRuns(),
    isDispatchWithheldByBackend: (automationId) =>
      droidHandler.isDispatchWithheldByBackend(automationId),
    isOwnedByAnotherHost: (automationId) =>
      droidHandler.isOwnedByAnotherHost(automationId),
    isAwaitingOwnershipAnswer: (automationId) =>
      droidHandler.isAwaitingOwnershipAnswer(automationId),
    syncBeforeRun: () => droidHandler.syncBeforeRun(),
    isAutomationsProductEnabled: () =>
      droidHandler.isAutomationsProductEnabled(),
    getResumeSettleRemainingMs: () => droidHandler.getResumeSettleRemainingMs(),
    probeForDarkWake: () => droidHandler.probeForDarkWake(),
    isSessionLoadedOrLoading: (sessionId) =>
      registry.hasDroidClient(sessionId) ||
      droidHandler.isSessionLoadPending(sessionId),
    startCronRuntime: () => droidHandler.startCronRuntime(),
    shutdown: async () => {
      // Before the registry teardown closes sessions, so tracked automation
      // runs it kills stamp `daemon_restarted` (AUT-2068).
      droidHandler.notifyShutdownBegin();
      // An interrupt here would persist a pending prompt's call as a user
      // cancellation. Without it, the restarted worker re-executes the calls
      // it can resume, and the next owner records the others as interrupted.
      await registry.shutdown(
        new Set(pendingRequests.getSessionIdsWithPendingRequests())
      );
      // The teardown stamped its close-time attributions fire-and-forget;
      // bound-wait for those terminal writes so this graceful shutdown does
      // not exit before the daemon_restarted records exist (AUT-2068).
      await droidHandler.drainAutomationTerminalWrites();
      // The teardown's session cleanups parked the resumable prompts for the
      // next load and dropped the rest; give the attention events those
      // drops raised one bounded attempt to reach the backend.
      await droidHandler.drainAttentionEvents();
      for (const handler of loadedHandlers) {
        handler.shutdown();
      }
      await connectionHandler!.shutdown();
    },
  };

  return { core, connectionHandler };
}
