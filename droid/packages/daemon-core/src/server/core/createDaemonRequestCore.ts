import { DaemonDroidEvent } from '@factory/droid-sdk-core/protocol/daemon';
import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { DROID_METHOD_SET } from '../../capabilities/constants';
import { DroidRegistry } from '../../droid/droid-registry';
import {
  PENDING_DAEMON_REQUEST_MAX_RESEND_ATTEMPTS,
  PENDING_DAEMON_REQUEST_TTL_MS,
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

  const registry = new DroidRegistry(config.machineId, config.machineType, {
    sessionTimeoutMsOverride: config.sessionTimeoutMsOverride,
    shouldRetainSessionForCleanup: config.shouldRetainSessionForCleanup,
    broadcastToAuthenticatedConnections: (message) => {
      if (!connectionHandler) {
        logWarn(
          '[Daemon] Daemon connection handler not ready - skipping broadcast to authenticated connections'
        );
        return;
      }
      connectionHandler.broadcastToAuthenticatedConnections(message);
    },
  });

  const pendingRequests = new PendingDaemonRequestStore({
    defaultTtlMs: PENDING_DAEMON_REQUEST_TTL_MS,
    defaultMaxResendAttempts: PENDING_DAEMON_REQUEST_MAX_RESEND_ATTEMPTS,
    noTimeoutMethods: [
      DaemonDroidEvent.ASK_USER,
      DaemonDroidEvent.PICK_OPTIONS,
      DaemonDroidEvent.REQUEST_PERMISSION,
    ],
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
  // release PTYs for a dropped connection. Reads `connectionHandler` at call time,
  // after it is assigned below.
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

  connectionHandler = new DaemonConnectionHandler({
    droidRegistry: registry,
    droidHandler,
    requestDispatcher,
    cliVersion: config.cliVersion,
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
    syncBeforeRun: () => droidHandler.syncBeforeRun(),
    isAutomationsProductEnabled: () =>
      droidHandler.isAutomationsProductEnabled(),
    getResumeSettleRemainingMs: () => droidHandler.getResumeSettleRemainingMs(),
    probeForDarkWake: () => droidHandler.probeForDarkWake(),
    shutdown: async () => {
      // Before the registry teardown closes sessions, so tracked automation
      // runs it kills stamp `daemon_restarted` (AUT-2068).
      droidHandler.notifyShutdownBegin();
      // The restarted worker re-executes pending elicitation tool calls. An
      // interrupt here would persist a user cancellation instead.
      await registry.shutdown(
        new Set(
          pendingRequests
            .getPendingElicitationRequests()
            .map((request) => request.sessionId)
        )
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
