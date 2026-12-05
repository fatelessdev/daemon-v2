import {
  createDaemonRequestCore,
  createDroidCapability,
  createManagementCapability,
  createSettingsCapability,
  DaemonIpcConnectionServer,
  getSessionHostLockDir,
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
import { ClientUiSurface } from '@factory/logging/tracing';
import {
  getFreshCredentialSnapshot,
  TokenSourceType,
  type RuntimeAuthConfig,
} from '@factory/runtime/auth';

import packageJson from '../../../package.json';
import { BackendClient } from '@/api/BackendClient';
import { getClientRequestAttribution } from '@/api/config';
import { authFailureMessage } from '@/commands/authHelpers';
import {
  areSettingsWritesProhibited,
  getDaemonMachineType,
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
import {
  createConfigPullStartup,
  discoverConfigInstructions,
} from '@/services/config-sync/ConfigItemService';
import {
  getDaemonAgentHostFactory,
  listSubagentSessionIds,
} from '@/services/daemon/daemonAgentExecutionConfig';
import { getSessionHostAdmission } from '@/services/daemon/sessionHostExclusion';
import type {
  CreateSameProcessDaemonClientOptions,
  SameProcessDaemonClientHandle,
  SameProcessDaemonConnection,
} from '@/services/daemon/types';
import { classifyCliClientSurface } from '@/telemetry/system/cliClientSurface';

import type { DaemonUser } from '@factory/daemon-core/same-process';
import type { JsonRpcMessage } from '@factory/droid-sdk-core/protocol/shared';

const LOGIN_REQUIRED =
  'Authentication failed. Please log in using /login or set a valid FACTORY_API_KEY environment variable.';

function assertValidInheritedUser(user: DaemonUser): void {
  if (!user || !user.userId || !user.orgId) {
    throw new AuthenticationError(LOGIN_REQUIRED, {
      code: JsonRpcErrorCode.AUTHENTICATION_ERROR,
      reason: 'missing_authed_user_or_org',
      value: {
        hasUserId: !!user?.userId,
        hasOrgId: !!user?.orgId,
      },
    });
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
      snapshot?.user === null
        ? authFailureMessage(snapshot.reason, LOGIN_REQUIRED)
        : LOGIN_REQUIRED,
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
      ? {
          apiKey: snapshot.token.token,
          // As a dialed daemon records it, so Workstream Access never checks
          // a service account's own key as a person.
          ...(user.principalKind && { principalKind: user.principalKind }),
        }
      : { token: snapshot.token.token }),
  };
}

/**
 * Build a daemon core inside this process, authenticated as the logged-in
 * user, for surfaces that host their own daemon instead of dialing one. The
 * core shares the admission of the process it is built in, which an exec or
 * ACP process has named before this runs.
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
  let stopped = false;
  const startConfigPull = createConfigPullStartup(() => !stopped);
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
    sessionHostLockDir:
      getDaemonMachineType(env.extras) === MachineType.Computer
        ? getSessionHostLockDir(env.extras.homeDir)
        : undefined,
    hostAdmission: getSessionHostAdmission(),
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
        listSubagentSessionIds,
      }),
      createSettingsCapability({
        startConfigPull,
        discoverConfigInstructions,
        areSettingsWritesProhibited,
        testCustomModel: async (request) =>
          (await import('@/services/daemon/customModelTest')).testCustomModel(
            request
          ),
      }),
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
  const shutdownCore = (phase: 'rollback' | 'shutdown'): Promise<void> => {
    stopped = true;
    return core.shutdown().catch((error) => {
      logWarn('[Daemon] Same-process daemon core shutdown threw', {
        state: phase,
        cause: error,
      });
    });
  };

  try {
    ipcServer = new DaemonIpcConnectionServer({
      connectionHandler,
      enableParentIpc: false,
      onActivity: () => {},
    });
    ipcServer.start();
    core.startCronRuntime();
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

/**
 * The connection options of the TUI's own same-process daemon client. The
 * connection authenticates as it opens and ignores the controller's later
 * authenticate, so the TUI surface has to be named here; without it the
 * daemon reads a load with no origin hint as coming from no client. Worker,
 * `droid exec` and ACP processes reuse the same adapter and stay unnamed.
 */
export function getTuiSameProcessConnectionOptions(): CreateSameProcessDaemonClientOptions['connection'] {
  return classifyCliClientSurface() === ClientUiSurface.CliTui
    ? { tracingMetadata: { app: ClientUiSurface.CliTui } }
    : undefined;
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
    getRequestAttribution: getClientRequestAttribution,
    admitRequest: opts.admitRequest,
  });

  return {
    client,
    dispose: () => transport.disconnect(),
  };
}
