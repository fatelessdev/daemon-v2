import {
  createDaemonRequestCore,
  createDroidCapability,
  createManagementCapability,
  createSettingsCapability,
  createSoftwareFactoryCapability,
  DaemonIpcConnectionServer,
  initializeApiClient,
  SameProcessTransport,
} from '@factory/daemon-core/same-process';
import {
  DaemonClient,
  InProcessDaemonClientTransport,
} from '@factory/daemon-sdk';
import {
  LOCAL_MACHINE_ID,
  MachineType,
} from '@factory/droid-sdk-core/protocol/daemon';
import { JsonRpcErrorCode } from '@factory/droid-sdk-core/protocol/shared';
import {
  EnvironmentVariable,
  resolveEnvAsPositiveInt,
} from '@factory/environment';
import { logWarn } from '@factory/logging';
import { AuthenticationError } from '@factory/logging/errors';
import {
  getFreshCredentialSnapshot,
  TokenSourceType,
  type RuntimeAuthConfig,
} from '@factory/runtime/auth';

import packageJson from '../../../package.json';
import { BackendClient } from '@/api/BackendClient';
import {
  areSettingsWritesProhibited,
  getEnv,
  getRuntimeAuthConfig,
} from '@/environment';
import { isReleaseBuild } from '@/environmentResolution';
import {
  getAgentRuntimeScope,
  runInAgentRuntimeScope,
  runOutsideAgentRuntimeScope,
} from '@/runtime/agent/AgentRuntimeScope';
import { prepareWholeProcessDescendantLaunch } from '@/sandbox/wholeProcessDescendantLaunch';
import { discoverConfigInstructions } from '@/services/config-sync/ConfigItemService';
import { getDaemonAgentHostFactory } from '@/services/daemon/daemonAgentExecutionConfig';
import type {
  CreateSameProcessDaemonClientOptions,
  SameProcessDaemonClientHandle,
  SameProcessDaemonConnection,
} from '@/services/daemon/types';

import type { DaemonUser } from '@factory/daemon-core/same-process';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

function assertValidInheritedUser(user: DaemonUser): void {
  if (!user || !user.userId || !user.orgId) {
    throw new AuthenticationError(
      'Authentication failed. Please log in using /login or set a valid FACTORY_API_KEY environment variable.',
      {
        code: JsonRpcErrorCode.AUTHENTICATION_ERROR,
        reason: 'missing_authed_user_or_org',
        value: {
          hasUserId: !!user?.userId,
          hasOrgId: !!user?.orgId,
        },
      }
    );
  }
}

/**
 * The identity the hosted daemon runs as, from one login: the credential,
 * its organization, and its user all come from one snapshot, so a sign-in
 * landing mid-read cannot pair one login's user with another's token.
 */
async function resolveInheritedDaemonUser(
  runtimeAuthConfig: RuntimeAuthConfig
): Promise<DaemonUser> {
  const snapshot = await getFreshCredentialSnapshot(runtimeAuthConfig);
  const user = snapshot?.user;
  const orgId = snapshot?.activeOrganizationId ?? user?.orgId;
  if (!snapshot || !user?.userId || !orgId) {
    throw new AuthenticationError(
      'Authentication failed. Please log in using /login or set a valid FACTORY_API_KEY environment variable.',
      {
        code: JsonRpcErrorCode.AUTHENTICATION_ERROR,
        reason: 'missing_authed_user_or_org',
        value: {
          hasUserId: !!user?.userId,
          hasOrgId: !!orgId,
        },
      }
    );
  }
  return {
    userId: user.userId,
    orgId,
    ...(snapshot.token.type === TokenSourceType.ApiKey
      ? { apiKey: snapshot.token.token }
      : { token: snapshot.token.token }),
  };
}

/**
 * Build a daemon core inside this process, authenticated as the logged-in
 * user, for surfaces that host their own daemon instead of dialing one.
 */
export async function buildSameProcessDaemonConnection(
  connectionLabel: string
): Promise<SameProcessDaemonConnection> {
  const env = getEnv();
  const runtimeAuthConfig = getRuntimeAuthConfig();
  const user = await resolveInheritedDaemonUser(runtimeAuthConfig);

  // Populate daemon-core's module-global API client (not just the core env):
  // utils/settings.ts reads it via getApiClient() when resolving
  // feature-flag-gated models for getDefaultSettings.
  const backendClient = new BackendClient();
  const apiClient = initializeApiClient(
    runtimeAuthConfig,
    backendClient.resolveOperation.bind(backendClient)
  );

  let ipcServer: DaemonIpcConnectionServer | null = null;
  const { core, connectionHandler } = await createDaemonRequestCore({
    machineId: LOCAL_MACHINE_ID,
    machineType: MachineType.Local,
    apiBaseUrl: runtimeAuthConfig.apiBaseUrl,
    deploymentEnv: env.deploymentEnv,
    isDevelopment: !env.isProductionTier,
    droidExecPath: undefined,
    runtimeAuthConfig,
    apiClient,
    homeDir: env.extras.homeDir,
    shell: env.extras.shell,
    sessionTimeoutMsOverride: resolveEnvAsPositiveInt({
      name: EnvironmentVariable.OVERRIDE_DROID_SESSION_TIMEOUT_MS,
    }),
    cliVersion: packageJson.version,
    releaseVersion: isReleaseBuild() ? packageJson.version : undefined,
    resolveRipgrepPath: async () => {
      const { requireRipgrepPath } = await import('@/utils/grep-utils');
      return requireRipgrepPath();
    },
    connectionLabel,
    capabilities: [
      createDroidCapability({
        attachChildIpc: (params) => ipcServer?.attachChildProcess(params),
        prepareDroidChildLaunch: prepareWholeProcessDescendantLaunch,
        agentHostFactory: await getDaemonAgentHostFactory(),
      }),
      createSettingsCapability({
        discoverConfigInstructions,
        areSettingsWritesProhibited,
      }),
      createSoftwareFactoryCapability(),
      createManagementCapability(),
    ],
    debug: false,
  });

  const stopIpcServer = (phase: 'rollback' | 'shutdown'): void => {
    try {
      ipcServer?.stop();
    } catch (error) {
      logWarn('[Daemon] Same-process IPC server stop threw', {
        state: phase,
        cause: error,
      });
    }
    ipcServer = null;
  };
  const shutdownCore = (phase: 'rollback' | 'shutdown'): Promise<void> =>
    core.shutdown().catch((error) => {
      logWarn('[Daemon] Same-process daemon core shutdown threw', {
        state: phase,
        cause: error,
      });
    });

  try {
    ipcServer = new DaemonIpcConnectionServer({
      connectionHandler,
      enableParentIpc: false,
      onActivity: () => {},
    });
    ipcServer.start();
  } catch (error) {
    stopIpcServer('rollback');
    await shutdownCore('rollback');
    throw error;
  }

  let shutdownPromise: Promise<void> | null = null;
  return {
    connectionHandler,
    user,
    shutdown: () => {
      shutdownPromise ??= (() => {
        stopIpcServer('shutdown');
        return shutdownCore('shutdown');
      })();
      return shutdownPromise;
    },
  };
}

export function createSameProcessDaemonClient(
  opts: CreateSameProcessDaemonClientOptions
): SameProcessDaemonClientHandle {
  let clientOnMessage: ((frame: JsonRpcMessage) => void) | undefined;
  let server: SameProcessTransport | null = null;
  const ownerScope = getAgentRuntimeScope();

  const transport = new InProcessDaemonClientTransport({
    connect: async () => {
      const { connectionHandler, user } = await opts.connect();
      assertValidInheritedUser(user);
      server = new SameProcessTransport({
        user,
        connectionHandler,
        deliverToClient: (frame) => {
          if (ownerScope) {
            if (!ownerScope.isActive) return;
            runInAgentRuntimeScope(ownerScope, () => clientOnMessage?.(frame));
          } else {
            runOutsideAgentRuntimeScope(() => clientOnMessage?.(frame));
          }
        },
        ...opts.connection,
      });
      server.start();
    },
    disconnect: () => {
      server?.stop();
      server = null;
    },
    sendMessage: (frame) => server?.handleInboundFrame(frame),
    onMessage: (handler) => {
      clientOnMessage = handler;
      return () => {
        clientOnMessage = undefined;
      };
    },
  });

  const client = new DaemonClient({
    machineType: MachineType.Local,
    requestTimeout: opts.requestTimeout,
    transport,
  });

  return {
    client,
    dispose: () => transport.disconnect(),
  };
}
