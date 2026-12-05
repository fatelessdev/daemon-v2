import { execFile, spawn } from 'child_process';
import dns from 'dns';
import fsPromises from 'fs/promises';
import https from 'https';
import net from 'net';
import os from 'os';
import path from 'path';
import { createInterface } from 'readline';
import tls from 'tls';

import * as Effect from 'effect/Effect';
import * as FetchHttpClient from 'effect/http/FetchHttpClient';
import * as Layer from 'effect/Layer';
import * as Queue from 'effect/Queue';

import { FactoryEnv } from '@factory/common/environment';
import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { MetaError } from '@factory/logging/errors';
import {
  getAcceptedRegion,
  getAuthIdentity,
  getInferenceRegion,
  getRegion,
  getSecureStorageFailure,
  getTokenWithSource,
  resolveCliApiBaseUrl,
} from '@factory/runtime/auth';
import {
  resolveDroidCommandWithSource,
  type DroidCommand,
} from '@factory/runtime/cli';
import { isTimeoutError, withTimeout } from '@factory/utils/function';

import { ConfigDiagnosticsLive, StdioLive } from '@/effect/layers';
import { Certs, Env } from '@/entrypoints/bootstrap/effect/services';
import {
  parseScutilProxyOutput,
  parseWindowsProxyRegistryOutput,
} from '@/entrypoints/doctor/checks/proxy';
import { WORKER_CLEANUP_TIMEOUT_MS } from '@/entrypoints/doctor/constants';
import {
  McpProbeSkipReason,
  McpServerSkipReason,
  WorkerCleanup,
} from '@/entrypoints/doctor/enums';
import {
  AuthVerificationError,
  BackendRequestError,
  CredentialStoreError,
  DnsLookupError,
  FileReadError,
  LoopbackError,
  ManagedLlmAccessError,
  McpConfigReadError,
  McpConnectError,
  McpDisconnectError,
  McpToolsListError,
  ResponseBodyError,
  SystemProxyReadError,
  TcpConnectError,
  TlsHandshakeError,
  WorkerSpawnError,
} from '@/entrypoints/doctor/errors';
import {
  BundledBinaryProbeLive,
  InstallationProbeLive,
  CustomModelProbeLive,
  GitProbeLive,
  killProcessFamily,
  UpdatePolicyProbeLive,
} from '@/entrypoints/doctor/installationLayers';
import { errorCode } from '@/entrypoints/doctor/probe';
import {
  AuthProbe,
  BundledBinaryProbe,
  DoctorChecks,
  DoctorHost,
  ExecWorker,
  FactoryBackend,
  GitProbe,
  ManagedLlmAccess,
  McpProbe,
  NetworkProbe,
  SystemProxy,
  InstallationProbe,
  CustomModelProbe,
  UpdatePolicyProbe,
} from '@/entrypoints/doctor/services';
import type {
  DiagnosticWorker,
  LoopbackEndpoint,
  McpAdmission,
  McpServerConnection,
  McpServerEntry,
  SystemProxyInfo,
  TlsChainLink,
  TlsHandshakeInfo,
  WorkerEvent,
} from '@/entrypoints/doctor/types';
import { MCP_SERVER_TEARDOWN_BOUND_MS } from '@/mcp/constants';
import { getMcpToolListRejection } from '@/mcp/utils';
import { OwnedFamilyReapOutcome } from '@/services/enums';
import { getCertificateCachePath } from '@/utils/certificates/getCertificateCachePath';
import { getUserFactoryDir } from '@/utils/factoryPaths';
import { isExitShown, readChildStartToken } from '@/utils/processTable';
import type { WindowsProcessIdentity } from '@/utils/types';

import type * as Context from 'effect/Context';
import type * as HttpClient from 'effect/http/HttpClient';
import type * as Scope from 'effect/Scope';

const SYSTEM_PROXY_PROBE_TIMEOUT_MS = 5_000;
const LOOPBACK_HOST = '127.0.0.1';
const MACOS_SCUTIL_PATH = '/usr/sbin/scutil';
const WINDOWS_REG_PATH = 'C:\\Windows\\System32\\reg.exe';
const WINDOWS_INTERNET_SETTINGS_KEY =
  'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings';
const MAX_WORKER_STDOUT_BYTES = 2 * 1024 * 1024;
/**
 * Doctor bounds its wait; the shared hub keeps its normal close lifecycle. A
 * stdio close settles within the teardown bound even when its root has not
 * exited, so a wait past it means the hub itself is stuck.
 */
const MCP_CLOSE_TIMEOUT_MS = MCP_SERVER_TEARDOWN_BOUND_MS + 1_000;

/**
 * How a stdio connect, and the cleanup after it, fit inside `budgetMs`. The
 * connect (its `server/discover` probe and every attempt) must finish by
 * `connectDeadline`, which leaves a reserve for closing the server after it:
 * one teardown bound, as attempts run one at a time and each child is closed
 * before the next starts. The reserve is at most a quarter of the budget so a
 * short budget still goes mostly to the connect. Below 24s the close may not
 * fit: the check then reports its own timeout, and the bounded close can
 * finish after the budget. The probe is bounded by the same deadline, so a
 * fast or skipped probe leaves its unused time to the session.
 */
function stdioConnectWithinMs(
  budgetMs: number,
  now: number
): { connectTimeout: number; connectDeadline: number } {
  const available = Math.max(
    1,
    budgetMs - Math.min(MCP_SERVER_TEARDOWN_BOUND_MS, Math.floor(budgetMs / 4))
  );
  return { connectTimeout: available, connectDeadline: now + available };
}

export const DoctorHostLive = Layer.succeed(
  DoctorHost,
  DoctorHost.of({
    env: Effect.sync(() => process.env),
    info: Effect.sync(() => ({
      platform: process.platform,
      arch: process.arch,
      osRelease: `${os.type()} ${os.release()}`,
      runtime: process.versions.bun
        ? `bun ${process.versions.bun}`
        : `node ${process.versions.node}`,
      cliVersion: process.env.CLI_VERSION ?? 'dev',
      uid: process.getuid?.(),
      cwd: process.cwd(),
      factoryDir: getUserFactoryDir(),
      certificateCachePath: getCertificateCachePath(),
    })),
    // loadSystemCertificates() (run during bootstrap) assigns the effective
    // CA list to the global agent, so this is what fetch/TLS trust.
    trustedCaCounts: Effect.sync(() => {
      const activeCa = https.globalAgent.options.ca;
      return {
        active: Array.isArray(activeCa) ? activeCa.length : activeCa ? 1 : 0,
        bundled: tls.rootCertificates.length,
      };
    }),
    readTextFile: (filePath) =>
      Effect.tryPromise({
        try: (signal) =>
          fsPromises.readFile(filePath, { encoding: 'utf-8', signal }),
        catch: (cause) =>
          new FileReadError({ path: filePath, code: errorCode(cause), cause }),
      }),
    ownerUid: (filePath) =>
      Effect.tryPromise({
        try: async () => (await fsPromises.lstat(filePath)).uid,
        catch: (cause) =>
          new FileReadError({ path: filePath, code: errorCode(cause), cause }),
      }),
    readable: (filePath) =>
      Effect.tryPromise({
        try: () => fsPromises.access(filePath, fsPromises.constants.R_OK),
        catch: (cause) =>
          new FileReadError({ path: filePath, code: errorCode(cause), cause }),
      }),
    readLink: (filePath) =>
      Effect.tryPromise({
        try: () => fsPromises.readlink(filePath),
        catch: (cause) =>
          new FileReadError({ path: filePath, code: errorCode(cause), cause }),
      }),
    listDirectory: (directory) =>
      Effect.tryPromise({
        try: () => fsPromises.readdir(directory),
        catch: (cause) =>
          new FileReadError({ path: directory, code: errorCode(cause), cause }),
      }),
  })
);

function collectPeerChain(socket: tls.TLSSocket): TlsChainLink[] {
  const chain: TlsChainLink[] = [];
  let certificate = socket.getPeerCertificate(true);
  const seen = new Set<string>();
  while (certificate && Object.keys(certificate).length > 0) {
    const fingerprint = certificate.fingerprint256 ?? certificate.fingerprint;
    if (fingerprint && seen.has(fingerprint)) {
      break;
    }
    if (fingerprint) {
      seen.add(fingerprint);
    }
    chain.push({
      subject: certificate.subject?.CN ?? certificate.subject?.O ?? '(unknown)',
      issuer: [certificate.issuer?.CN, certificate.issuer?.O]
        .filter(Boolean)
        .join(' / '),
      validTo: certificate.valid_to,
    });
    if (
      !certificate.issuerCertificate ||
      certificate.issuerCertificate === certificate
    ) {
      break;
    }
    certificate = certificate.issuerCertificate;
  }
  return chain;
}

/**
 * Opens a socket and settles on its first connect or error event. The socket
 * closes when the probe settles or is interrupted.
 */
function socketProbe<S extends net.Socket, A, E>({
  open,
  connectEvent,
  onConnect,
  onError,
}: {
  open: () => S;
  connectEvent: 'connect' | 'secureConnect';
  onConnect: (socket: S) => A;
  onError: (cause: Error) => E;
}): Effect.Effect<A, E> {
  return Effect.callback<A, E>((resume) => {
    const socket = open();
    socket.once(connectEvent, () => {
      const value = onConnect(socket);
      socket.destroy();
      resume(Effect.succeed(value));
    });
    socket.once('error', (cause: Error) => {
      socket.destroy();
      resume(Effect.fail(onError(cause)));
    });
    return Effect.sync(() => {
      socket.destroy();
    });
  });
}

export const NetworkProbeLive = Layer.succeed(
  NetworkProbe,
  NetworkProbe.of({
    lookup: (host) =>
      Effect.tryPromise({
        try: () => dns.promises.lookup(host, { all: true }),
        catch: (cause) => new DnsLookupError({ host, cause }),
      }).pipe(
        Effect.map((addresses) => addresses.map((entry) => entry.address))
      ),
    connectTcp: (host, port) =>
      socketProbe({
        open: () => net.connect({ host, port }),
        connectEvent: 'connect',
        onConnect: () => undefined,
        onError: (cause) => new TcpConnectError({ host, port, cause }),
      }),
    tlsHandshake: (host, port) =>
      socketProbe({
        open: () =>
          tls.connect({
            host,
            port,
            // SNI is only valid for hostnames; tls.connect throws for IPs.
            servername: net.isIP(host) === 0 ? host : undefined,
            rejectUnauthorized: false,
          }),
        connectEvent: 'secureConnect',
        onConnect: (socket): TlsHandshakeInfo => ({
          authorized: socket.authorized,
          authorizationError: socket.authorizationError
            ? String(socket.authorizationError)
            : undefined,
          protocol: socket.getProtocol() ?? undefined,
          chain: collectPeerChain(socket),
        }),
        onError: (cause) => new TlsHandshakeError({ host, cause }),
      }),
    loopbackEcho: Effect.callback<LoopbackEndpoint, LoopbackError>((resume) => {
      let client: net.Socket | undefined;
      let serverConnection: net.Socket | undefined;
      let hasSettled = false;

      const server = net.createServer();

      const cleanup = (): void => {
        client?.destroy();
        serverConnection?.destroy();
        server.close();
      };

      const settle = (
        result: Effect.Effect<LoopbackEndpoint, LoopbackError>
      ): void => {
        if (hasSettled) {
          return;
        }
        hasSettled = true;
        cleanup();
        resume(result);
      };

      const fail = (cause: unknown): void => {
        settle(Effect.fail(new LoopbackError({ cause })));
      };

      server.on('connection', (connection) => {
        serverConnection = connection;
        connection.once('error', fail);
        connection.pipe(connection);
      });

      server.once('error', fail);
      server.listen(0, LOOPBACK_HOST, () => {
        const address = server.address();
        if (!address || typeof address === 'string') {
          fail(new MetaError('could not determine listening port'));
          return;
        }
        const endpoint = { host: LOOPBACK_HOST, port: address.port };
        client = net.connect(endpoint.port, LOOPBACK_HOST, () => {
          client?.write('ping');
        });
        client.once('data', () => {
          settle(Effect.succeed(endpoint));
        });
        client.once('error', fail);
      });

      return Effect.sync(() => {
        if (hasSettled) {
          return;
        }
        hasSettled = true;
        cleanup();
      });
    }),
  })
);

function runProxyCommand(
  platform: NodeJS.Platform,
  file: string,
  args: string[]
): Effect.Effect<string, SystemProxyReadError> {
  return Effect.callback<string, SystemProxyReadError>((resume) => {
    const child = execFile(
      file,
      args,
      { timeout: SYSTEM_PROXY_PROBE_TIMEOUT_MS, windowsHide: true },
      (error, stdout) => {
        resume(
          error
            ? Effect.fail(new SystemProxyReadError({ platform, cause: error }))
            : Effect.succeed(stdout)
        );
      }
    );
    return Effect.sync(() => {
      child.kill();
    });
  });
}

const SystemProxyLive = Layer.succeed(
  SystemProxy,
  SystemProxy.of({
    read: Effect.suspend(
      (): Effect.Effect<SystemProxyInfo, SystemProxyReadError> => {
        switch (process.platform) {
          case 'darwin':
            return runProxyCommand('darwin', MACOS_SCUTIL_PATH, [
              '--proxy',
            ]).pipe(Effect.map(parseScutilProxyOutput));
          case 'win32':
            return runProxyCommand('win32', WINDOWS_REG_PATH, [
              'query',
              WINDOWS_INTERNET_SETTINGS_KEY,
            ]).pipe(Effect.map(parseWindowsProxyRegistryOutput));
          default:
            return Effect.succeed({
              platform: process.platform,
              supported: false,
            });
        }
      }
    ),
  })
);

const AuthProbeLive = Layer.succeed(
  AuthProbe,
  AuthProbe.of({
    storedToken: (config) =>
      Effect.tryPromise({
        try: () => getTokenWithSource(config),
        catch: (cause) => new CredentialStoreError({ cause }),
      }),
    secureStorageFailure: (config) =>
      Effect.sync(() => getSecureStorageFailure(config)),
    identity: (config) =>
      Effect.tryPromise({
        try: () => getAuthIdentity(config),
        catch: (cause) => new AuthVerificationError({ cause }),
      }),
    acceptedRegion: (config, deadline) =>
      Effect.tryPromise({
        try: () => getAcceptedRegion(config, deadline),
        catch: (cause) => new AuthVerificationError({ cause }),
      }),
  })
);

// The credential and model modules load only when the streaming probe runs.
const ManagedLlmAccessLive = Layer.succeed(
  ManagedLlmAccess,
  ManagedLlmAccess.of({
    authHeaders: Effect.tryPromise({
      try: async () => {
        const { getAuthHeaders } = await import('@/api/config');
        return getAuthHeaders();
      },
      catch: (cause) => new ManagedLlmAccessError({ cause }),
    }),
    region: (config) =>
      Effect.tryPromise({
        try: async () => {
          const region = await getRegion(config);
          return {
            region,
            inferenceRegion: await getInferenceRegion(config),
            baseUrl: resolveCliApiBaseUrl(config, region),
          };
        },
        catch: (cause) => new ManagedLlmAccessError({ cause }),
      }),
    modelIds: (inferenceRegion) =>
      Effect.tryPromise({
        try: async () => {
          const [{ getAllowedModelIds }, { getAvailableModels }] =
            await Promise.all([
              import('@/models/availability'),
              import('@/models/availabilityCore'),
            ]);
          // Org model policy applies before region and flag gates, so a model
          // the org blocks is never probed and reported as a proxy rejection.
          const allowedModelIds = getAllowedModelIds();
          return getAvailableModels(inferenceRegion).filter((modelId) =>
            allowedModelIds.has(modelId)
          );
        },
        catch: (cause) => new ManagedLlmAccessError({ cause }),
      }),
    // The first registry provider that the region and the blocked-provider
    // flag permit. This matches the client's routing when no org routing
    // order is cached, without starting a session service only to read a
    // routing claim.
    apiProvider: (modelId, inferenceRegion) =>
      Effect.promise(async () => {
        const [
          { getBlockedProvidersForModel, getFlag },
          { getAvailableProvidersForModel },
        ] = await Promise.all([
          import('@factory/runtime/feature-flags'),
          import('@factory/utils/llm'),
        ]);
        const blockedProviders = getBlockedProvidersForModel(modelId);
        return getAvailableProvidersForModel(
          modelId,
          inferenceRegion,
          getFlag
        ).find((provider) => !blockedProviders.has(provider));
      }),
    tokenMultiplier: (modelId) =>
      Effect.promise(async () => {
        const { getTokenMultiplier } = await import('@factory/utils/llm');
        return getTokenMultiplier(modelId);
      }),
  })
);

// fetchBackend applies the CLI's regional routing and client headers, so the
// startup probes take the same path as the requests they stand in for. It
// loads only when the startup checks run.
export const FactoryBackendLive = Layer.succeed(
  FactoryBackend,
  FactoryBackend.of({
    get: (endpoint, headers) =>
      Effect.acquireRelease(
        Effect.sync(() => new AbortController()),
        // Aborting the request also ends a body read in progress, which a
        // body cancel cannot do once the read has locked the stream.
        (controller) => Effect.sync(() => controller.abort())
      ).pipe(
        Effect.flatMap((controller) =>
          Effect.tryPromise({
            try: async (signal) => {
              signal.addEventListener('abort', () => controller.abort());
              const { fetchBackend } = await import('@/api/fetchBackend');
              return fetchBackend(endpoint, {
                headers,
                signal: controller.signal,
                redirect: 'error',
              });
            },
            catch: (cause) => new BackendRequestError({ endpoint, cause }),
          })
        ),
        Effect.map((response) => ({
          status: response.status,
          contentType: response.headers.get('content-type') ?? undefined,
          json: Effect.tryPromise({
            try: (): Promise<unknown> => response.json(),
            catch: (cause) => new ResponseBodyError({ cause }),
          }),
        }))
      ),
  })
);

// The MCP hub, settings, and credential modules load only when the MCP
// check runs.
export const McpProbeLive = Layer.sync(McpProbe, () => {
  // All server hubs share this sandbox. Initialize it once per doctor run,
  // before any hub starts, so later probes cannot reset an active manager.
  const initializeProbe = async () => {
    const [{ getSettingsService }, { getSandboxService }] = await Promise.all([
      import('@/services/SettingsService'),
      import('@/services/SandboxService'),
    ]);
    const settings = getSettingsService();
    await settings.initialize();
    await getSandboxService().initialize(
      settings.getSettings().general?.sandbox
    );
    const [
      { McpHub },
      { createMcpLogger, getMcpClientInfo },
      { createNonInteractiveOAuthDriver },
      { McpOAuthCredentialStore },
      { getFactoryHome },
      { getFactoryDirName },
    ] = await Promise.all([
      import('@/mcp/McpHub'),
      import('@/mcp/utils'),
      import('@/services/mcp/McpService'),
      import('@factory/runtime/auth'),
      import('@factory/runtime/cli'),
      import('@factory/utils/environment'),
    ]);
    return {
      McpHub,
      createMcpLogger,
      getMcpClientInfo,
      createNonInteractiveOAuthDriver,
      McpOAuthCredentialStore,
      getFactoryHome,
      getFactoryDirName,
    };
  };
  let initialization: ReturnType<typeof initializeProbe> | undefined;
  return McpProbe.of({
    admission: Effect.tryPromise({
      try: async (): Promise<McpAdmission> => {
        const [
          { McpSettingsManager, SettingsManager },
          { getFolderTrustService },
          { getSettingsService },
          { credentialModeOf },
          { normalizeServerName },
        ] = await Promise.all([
          import('@factory/runtime/settings'),
          import('@/services/FolderTrustService'),
          import('@/services/SettingsService'),
          import('@/services/mcp/McpService'),
          import('@factory/utils/mcp'),
        ]);
        // Without an authoritative org policy, an org-blocked server would
        // look allowed, so the check must not start any server.
        const settingsManager = SettingsManager.getInstance();
        await settingsManager.waitForOrgSettingsHydration();
        if (!settingsManager.isOrgPolicyAuthoritative()) {
          return {
            kind: 'not-admitted',
            reason: McpProbeSkipReason.OrgPolicyUnavailable,
          };
        }
        await getSettingsService().initialize();
        const mcpSettings = McpSettingsManager.getInstance();
        const {
          servers: all,
          mcpPolicy: policy,
          owners,
        } = await mcpSettings.getMcpServerIdentities();
        // Doctor cannot show the trust prompt, so like any non-interactive
        // start it does not run configuration from an untrusted folder.
        const folderUntrusted = getFolderTrustService().needsTrustDecision();
        const servers: McpServerEntry[] = [];
        const withheld: Array<
          McpServerEntry & { reason: McpServerSkipReason }
        > = [];
        for (const [name, config] of Object.entries(all)) {
          const owner = owners.get(normalizeServerName(name));
          const source = owner?.source;
          const entry: McpServerEntry = {
            name,
            config,
            credentialMode: credentialModeOf(name, owner),
            ...(source ? { source } : {}),
            ...(config.disabled ? { disabled: true } : {}),
          };
          const withhold = (reason: McpServerSkipReason) =>
            withheld.push({ ...entry, reason });
          if (!McpSettingsManager.isServerAllowedByPolicy(config, policy)) {
            withhold(McpServerSkipReason.BlockedByPolicy);
          } else if (
            folderUntrusted &&
            (source === SettingsLevel.Project ||
              source === SettingsLevel.Folder)
          ) {
            withhold(McpServerSkipReason.FolderUntrusted);
          } else {
            servers.push(entry);
          }
        }
        return { kind: 'admitted', servers, withheld };
      },
      catch: (cause) => new McpConfigReadError({ cause }),
    }),
    // One hub per server, so each server gets its own deadline and a slow
    // remote server does not delay the others. No catalog or auth callback
    // is attached, and the OAuth driver cannot start a sign-in.
    connect: ({ name, config, credentialMode }, timeoutMs) => {
      const deadline = Date.now() + timeoutMs;
      return Effect.gen(function* () {
        // Shared initialization must remain interruptible. Mask only the
        // synchronous hub acquisition, after it is safe to register cleanup.
        const {
          McpHub,
          createMcpLogger,
          getMcpClientInfo,
          createNonInteractiveOAuthDriver,
          McpOAuthCredentialStore,
          getFactoryHome,
          getFactoryDirName,
        } = yield* Effect.tryPromise({
          try: () => {
            initialization ??= initializeProbe();
            return initialization;
          },
          catch: (cause) =>
            new McpConnectError({ reason: 'initialization_failed', cause }),
        });
        if (Date.now() >= deadline) {
          return yield* new McpConnectError({
            reason: 'connect_timeout',
            cause: new MetaError('MCP initialization exceeded its deadline'),
          });
        }
        const connectAbort = new AbortController();
        return yield* Effect.acquireRelease(
          Effect.try({
            try: () => {
              const storage = new McpOAuthCredentialStore(
                path.join(getFactoryHome(), getFactoryDirName())
              );
              const now = Date.now();
              const { connectTimeout, connectDeadline } =
                config.type === 'http' || config.type === 'sse'
                  ? { connectTimeout: timeoutMs, connectDeadline: deadline }
                  : stdioConnectWithinMs(deadline - now, now);
              const hub = new McpHub({
                userMcpConfigs: {
                  [name]: { ...config, connectTimeout },
                },
                cwd: process.cwd(),
                logger: createMcpLogger('DoctorMcpProbe'),
                clientInfo: getMcpClientInfo(),
                connectSignal: connectAbort.signal,
                connectDeadline,
                getOAuthDriver: (serverName, serverConfig) =>
                  createNonInteractiveOAuthDriver({
                    serverName,
                    config: serverConfig,
                    mode: credentialMode,
                    storage,
                  }),
              });
              const reload = hub.reloadServers();
              let cleanup: Promise<void> | undefined;
              const disconnect = Effect.tryPromise({
                try: () => {
                  cleanup ??= (async () => {
                    // A connect still in flight must end as cancelled, so a
                    // probe stopped by the close below cannot read as a
                    // legacy verdict and start a session process.
                    connectAbort.abort();
                    await withTimeout(
                      hub.closeAllServers(),
                      MCP_CLOSE_TIMEOUT_MS
                    );
                    const reloadSettled = await withTimeout(
                      reload,
                      MCP_CLOSE_TIMEOUT_MS
                    ).then(
                      () => true,
                      (error: unknown) => !isTimeoutError(error)
                    );
                    if (!reloadSettled) {
                      throw new MetaError(
                        'MCP servers did not finish closing in time'
                      );
                    }
                  })();
                  return cleanup;
                },
                catch: (cause) => new McpDisconnectError({ cause }),
              });
              return { hub, reload, disconnect };
            },
            catch: (cause) =>
              new McpConnectError({ reason: 'initialization_failed', cause }),
          }),
          ({ disconnect }) => Effect.ignore(disconnect)
        ).pipe(
          Effect.flatMap(({ hub, reload, disconnect }) =>
            Effect.tryPromise({
              try: () => reload,
              catch: (cause) =>
                new McpConnectError({ reason: 'reload_failed', cause }),
            }).pipe(
              Effect.flatMap((result) => {
                const error = result.serverErrors.get(name);
                if (error || !result.startedServers.includes(name)) {
                  return Effect.promise(() => import('@/mcp/McpHub')).pipe(
                    Effect.flatMap(({ classifyStartFailureReason }) =>
                      Effect.fail(
                        new McpConnectError({
                          reason: error
                            ? error instanceof Error &&
                              (('code' in error &&
                                error.code === 'ERR_INVALID_URL') ||
                                (error instanceof TypeError &&
                                  error.message === 'Invalid URL'))
                              ? 'invalid_url'
                              : classifyStartFailureReason(error)
                            : 'not_started',
                          cause: error,
                        })
                      )
                    )
                  );
                }
                return Effect.succeed<McpServerConnection>({
                  disconnect,
                  toolCount: Effect.tryPromise({
                    try: async () =>
                      (
                        await hub.listToolsForServer(name, {
                          includeDisabled: true,
                        })
                      ).tools.length,
                    catch: (cause) => {
                      const rejection = getMcpToolListRejection(cause);
                      return new McpToolsListError(
                        rejection ? { cause, rejection } : { cause }
                      );
                    },
                  }),
                });
              }),
              Effect.catchTag('McpConnectError', (error) =>
                disconnect.pipe(
                  Effect.matchEffect({
                    onFailure: () =>
                      Effect.fail(
                        new McpConnectError({
                          reason: error.reason,
                          cause: error.cause,
                          cleanupUnconfirmed: true,
                        })
                      ),
                    onSuccess: () => Effect.fail(error),
                  })
                )
              )
            )
          )
        );
      });
    },
  });
});

/**
 * Starts `droid exec` in stream-jsonrpc mode. Worker output reaches the
 * doctor as events; stderr is drained and never retained.
 */
export function spawnDiagnosticWorker({
  command,
  cwd,
}: {
  command: DroidCommand;
  cwd: string;
}): Effect.Effect<DiagnosticWorker, WorkerSpawnError, Scope.Scope> {
  return Effect.acquireRelease(
    Effect.gen(function* () {
      const events = yield* Queue.unbounded<WorkerEvent>();
      const emit = (event: WorkerEvent): void => {
        Queue.offerUnsafe(events, event);
      };
      const tracker = yield* Effect.promise(
        async () => (await import('@/services/ProcessTracker')).processTracker
      );
      const startedAtMs = Date.now();
      const { child, startToken } = yield* Effect.try({
        try: () => {
          const spawned = spawn(
            command.execPath,
            [
              ...command.prefixArgs,
              'exec',
              '--input-format',
              'stream-jsonrpc',
              '--output-format',
              'stream-jsonrpc',
            ],
            {
              cwd,
              stdio: ['pipe', 'pipe', 'pipe'],
              windowsHide: true,
              detached: process.platform !== 'win32',
            }
          );
          // Read in the spawn's own task: the fiber can yield to the
          // scheduler between steps.
          return { child: spawned, startToken: readChildStartToken(spawned) };
        },
        catch: (cause) => new WorkerSpawnError({ cause }),
      });
      const { stdin, stdout, stderr } = child;
      if (!stdin || !stdout || !stderr) {
        child.kill('SIGKILL');
        return yield* new WorkerSpawnError({
          cause: new MetaError('worker stdio pipes were not available'),
        });
      }
      const registration =
        tracker && child.pid !== undefined
          ? tracker.registerProcess(`doctor:${child.pid}`, child.pid, {
              command: command.execPath,
              cwd,
              startTime: startedAtMs,
              startToken,
              exitShown: () => isExitShown(child),
              releasedByOwner: true,
              sampleFamilyPromptly: true,
              keepsIntervalSample: true,
              detachedProcessGroup: process.platform !== 'win32',
            })
          : undefined;
      const identity: WindowsProcessIdentity & { startedAtMs: number } = {
        startedAtMs,
        rootExited: false,
      };
      child.once('spawn', () => emit({ type: 'spawned' }));
      child.once('error', () => emit({ type: 'failed' }));
      child.once('exit', (code, signal) => {
        identity.rootExited = true;
        // A kill that already succeeded bounds the end earlier.
        identity.rootExitedAtMs ??= Date.now();
        emit({ type: 'exit', code, signal });
      });
      // A stream error without a listener is thrown. A pipe error is not a
      // verdict: the worker's exit, its output or the deadline decides.
      for (const pipe of [stdin, stdout, stderr]) pipe.on('error', () => {});
      stderr.resume();
      let stdoutBytes = 0;
      stdout.on('data', (data: Buffer) => {
        stdoutBytes += data.length;
        if (stdoutBytes > MAX_WORKER_STDOUT_BYTES) {
          emit({ type: 'output-limit' });
        }
      });
      const lines = createInterface({ input: stdout, crlfDelay: Infinity });
      lines.on('line', (line) => emit({ type: 'line', line }));

      let cleanup: Promise<WorkerCleanup> | undefined;
      return {
        pid: child.pid,
        cwd,
        next: Queue.take(events),
        send: (line: string) =>
          Effect.sync(() => {
            stdin.write(`${line}\n`);
          }),
        terminate: Effect.promise(() => {
          cleanup ??= (async () => {
            let beforeKill = WorkerCleanup.Confirmed;
            if (registration && process.platform !== 'win32') {
              // Freeze the worker before discovering detached hook groups.
              // Its existing owner can then reap them before group teardown.
              try {
                if (identity.rootExited || !child.kill('SIGSTOP'))
                  beforeKill = WorkerCleanup.Unconfirmed;
                // Use the existing sampler without changing its discovery
                // rules. Detached children that exit between reads can escape.
                const table = await withTimeout(
                  tracker.refreshOwnedFamilies(),
                  WORKER_CLEANUP_TIMEOUT_MS
                );
                if (!table || identity.rootExited || !table.has(child.pid!))
                  beforeKill = WorkerCleanup.Unconfirmed;
                const outcome = await withTimeout(
                  registration.reapOwnedFamily(),
                  WORKER_CLEANUP_TIMEOUT_MS
                );
                // A stopped parent cannot reap zombies. Recheck recorded
                // survivors after group teardown, but retain capture errors.
                if (outcome === OwnedFamilyReapOutcome.InspectionFailed)
                  beforeKill = WorkerCleanup.Unconfirmed;
              } catch (error) {
                beforeKill = isTimeoutError(error)
                  ? WorkerCleanup.TimedOut
                  : WorkerCleanup.Unconfirmed;
              }
            }
            lines.close();
            const result = await killProcessFamily(child, identity);
            if (!registration)
              return beforeKill !== WorkerCleanup.Confirmed
                ? beforeKill
                : result;
            const reap = registration
              .reapOwnedFamily()
              .finally(() => registration.unregister());
            try {
              const outcome = await withTimeout(
                reap,
                WORKER_CLEANUP_TIMEOUT_MS
              );
              return outcome === OwnedFamilyReapOutcome.Survivors ||
                outcome === OwnedFamilyReapOutcome.InspectionFailed
                ? WorkerCleanup.Unconfirmed
                : beforeKill !== WorkerCleanup.Confirmed
                  ? beforeKill
                  : result;
            } catch {
              return WorkerCleanup.TimedOut;
            }
          })();
          return cleanup;
        }),
      } satisfies DiagnosticWorker;
    }),
    (worker) => Effect.asVoid(worker.terminate)
  );
}

const ExecWorkerLive = Layer.effect(
  ExecWorker,
  Effect.gen(function* () {
    const env = yield* Env;
    const command = Effect.map(env.get, ({ env: factoryEnv }) =>
      resolveDroidCommandWithSource(factoryEnv === FactoryEnv.Development)
    );

    return ExecWorker.of({
      command,
      spawn: Effect.flatMap(command, (droid) =>
        spawnDiagnosticWorker({ command: droid.command, cwd: process.cwd() })
      ),
    });
  })
);

/** The services the check modules can require. */
type CheckServices = Context.Service.Identifier<
  | typeof Env
  | typeof DoctorHost
  | typeof NetworkProbe
  | typeof SystemProxy
  | typeof AuthProbe
  | typeof ManagedLlmAccess
  | typeof FactoryBackend
  | typeof ExecWorker
  | typeof McpProbe
  | typeof InstallationProbe
  | typeof CustomModelProbe
  | typeof UpdatePolicyProbe
  | typeof BundledBinaryProbe
  | typeof GitProbe
  | typeof HttpClient.HttpClient
>;

// Each check module loads only when its category runs, so a filtered or
// airgapped run never evaluates the modules that make hosted requests. A
// rejected import or check is a defect, which run.ts reports per category.
function fromCheckModule<M, A>(
  load: () => Promise<M>,
  run: (checks: M) => Effect.Effect<A>
): Effect.Effect<A> {
  return Effect.flatMap(Effect.promise(load), run);
}

const DoctorChecksLive = Layer.effect(
  DoctorChecks,
  Effect.gen(function* () {
    // The probes must see the system certificates that every other command
    // trusts, or a TLS failure here would not match the real failure.
    yield* Certs;
    const provideServices = Effect.provideContext(
      yield* Effect.context<CheckServices>()
    );

    return DoctorChecks.of({
      system: (ctx) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/installation'),
          (checks) => provideServices(checks.runSystemChecks(ctx))
        ),
      binaries: (ctx) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/binaries'),
          (checks) => provideServices(checks.runBundledBinaryChecks(ctx))
        ),
      updates: (ctx) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/installation'),
          (checks) => provideServices(checks.runUpdateChecks(ctx))
        ),
      filesystem: (ctx) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/filesystem'),
          (checks) => provideServices(checks.runFilesystemChecks(ctx))
        ),
      git: (ctx) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/git'),
          (checks) => provideServices(checks.runGitChecks(ctx))
        ),
      customModels: (ctx) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/installation'),
          (checks) => provideServices(checks.runCustomModelChecks(ctx))
        ),
      environment: fromCheckModule(
        () => import('@/entrypoints/doctor/checks/environment'),
        (checks) => provideServices(checks.runEnvironmentChecks())
      ),
      proxy: fromCheckModule(
        () => import('@/entrypoints/doctor/checks/proxy'),
        (checks) => provideServices(checks.runProxyChecks())
      ),
      certificates: fromCheckModule(
        () => import('@/entrypoints/doctor/checks/certificates'),
        (checks) => provideServices(checks.runCertificateChecks())
      ),
      connectivity: (ctx) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/connectivity'),
          (checks) => provideServices(checks.runConnectivityChecks(ctx))
        ),
      streaming: (ctx) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/streaming'),
          (checks) => provideServices(checks.runStreamingChecks(ctx))
        ),
      startup: (ctx) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/startup'),
          (checks) => provideServices(checks.runStartupDependencyChecks(ctx))
        ),
      exec: (ctx) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/exec'),
          (checks) => provideServices(checks.runExecChecks(ctx))
        ),
      mcp: (ctx) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/mcp'),
          (checks) => provideServices(checks.runMcpChecks(ctx))
        ),
      auth: (ctx, factoryApiReachability) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/auth'),
          (checks) =>
            provideServices(checks.runAuthChecks(ctx, factoryApiReachability))
        ),
      daemon: (ctx) =>
        fromCheckModule(
          () => import('@/entrypoints/doctor/checks/daemon'),
          (checks) => provideServices(checks.runDaemonChecks(ctx))
        ),
    });
  })
);

const CapabilitiesLive = Layer.mergeAll(
  DoctorHostLive,
  NetworkProbeLive,
  SystemProxyLive,
  AuthProbeLive,
  ManagedLlmAccessLive,
  FactoryBackendLive,
  ExecWorkerLive,
  McpProbeLive,
  InstallationProbeLive,
  CustomModelProbeLive,
  UpdatePolicyProbeLive,
  BundledBinaryProbeLive,
  GitProbeLive,
  FetchHttpClient.layer
);

export const DoctorLive = Layer.mergeAll(
  StdioLive,
  ConfigDiagnosticsLive,
  DoctorChecksLive
).pipe(Layer.provideMerge(CapabilitiesLive));
