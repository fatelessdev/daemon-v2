import {
  DEFAULT_REQUEST_TIMEOUT_MSEC,
  ProtocolError,
} from '@modelcontextprotocol/client';
import { CallToolResultSchema } from '@modelcontextprotocol/core';
import _ from 'lodash';
import treeKill from 'tree-kill';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { McpAuthOutcome } from '@factory/droid-sdk-core/protocol/droid';
import {
  EnvironmentVariable,
  resolveEnvAsPositiveInt,
} from '@factory/environment';
import { Metrics } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { getFlag } from '@factory/runtime/feature-flags';
import { assertNever, toError } from '@factory/utils/errors';
import {
  canonicalizeMcpServerNameMap,
  isMcpToolAllowedByConfig,
} from '@factory/utils/mcp';

import { initializeHttpClient } from '@/mcp/clients/http';
import { McpRemoteTransport } from '@/mcp/clients/http/enums';
import { mcpProtocolProbeTimeoutMs } from '@/mcp/clients/shared';
import { initializeStdioClient } from '@/mcp/clients/stdio';
import {
  MCP_CALL_TOOL_TIMEOUT_MS,
  MCP_HEADER_MISMATCH_ERROR_CODE,
  MCP_LIST_TOOLS_TIMEOUT_MS,
  MCP_SERVER_CONNECT_TIMEOUT_MS,
  MCP_SERVER_KILL_GRACE_MS,
  MCP_SERVER_TEARDOWN_BOUND_MS,
  MCP_STDIO_SERVER_CONNECT_TIMEOUT_MS,
  MCP_TOOLS_LIST_FAILURE_TTL_MS,
} from '@/mcp/constants';
import {
  CallToolCaller,
  ClosedStdioTransportPhase,
  McpProbeTransport,
  MCPNotificationMethods,
  McpServerStartType,
} from '@/mcp/enums';
import { McpStdioTransportClosedError } from '@/mcp/errors';
import {
  digestMcpCatalog,
  mcpCatalogKey,
  mcpProtocolEraKey,
} from '@/mcp/McpCatalogStore';
import { McpListenStream } from '@/mcp/McpListenStream';
import { requestMcpToolList } from '@/mcp/McpToolList';
import type { McpProtocolEraStore } from '@/mcp/protocolEra';
import { resolveMcpSecretReferences } from '@/mcp/resolveMcpSecretReferences';
import {
  assertMcpNetworkAccess,
  prepareSandboxedMcpStdioServerArgs,
} from '@/mcp/sandbox';
import { MCPServerNotification, ResourceChange } from '@/mcp/schema';
import {
  GetOAuthDriver,
  ILogger,
  McpCatalog,
  McpHubCatalogOptions,
  McpReloadResult,
  McpReloadServerSettleCallback,
  McpSubserver,
  McpToolCallAuthFailureCallback,
  McpToolListing,
  McpToolsListChangedCallback,
  type McpDeadlineRequestOptions,
  type McpProtocolEraContext,
  type McpStdioProcessStartedCallback,
  type McpToolList,
} from '@/mcp/types';
import {
  buildServerToolLlmIdResolver,
  classifyClosedStdioTransport,
  isLikelyMcpToolCallAuthFailure,
  isTextResourceContents,
  mcpCommandBasename,
  redactMcpUrlForTelemetry,
  settleUnlessAborted,
  toMcpInputRequiredError,
  withMcpRequestDeadline,
} from '@/mcp/utils';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { prepareToolChildProcessEnv } from '@/sandbox/env';
import { ProcessSource } from '@/services/enums';
import { ExitEnvelopeKind } from '@/services/exitCourier/enums';
import { ExitSpool } from '@/services/exitCourier/ExitSpool';
import { computeMcpServerIdentity } from '@/services/mcp/mcpServerIdentity';
import type { McpAuthCompletedInfo } from '@/services/mcp/types';
import { processTracker } from '@/services/ProcessTracker';

import type { McpServerConfig } from '@factory/common/settings';
import type {
  BlobResourceContents,
  CallToolResult,
  Client,
  Implementation,
  Resource,
  ResourceTemplateType as ResourceTemplate,
  TextResourceContents,
  Tool,
  Transport,
} from '@modelcontextprotocol/client';

// Resolved per fetch so tests can override the deadline via env. Exported so
// settle-wait callers (McpService.waitForStartupSettled) bound themselves by
// the same window that bounds each in-flight tools/list refresh.
export function getMcpListToolsTimeoutMs(): number {
  return (
    resolveEnvAsPositiveInt({
      name: EnvironmentVariable.FACTORY_MCP_LIST_TOOLS_TIMEOUT_MS,
    }) ?? MCP_LIST_TOOLS_TIMEOUT_MS
  );
}

/**
 * Whether a connect of `config` may negotiate the 2026-07-28 revision. SSE
 * cannot carry it, so its flag is never read.
 */
function sampleEraNegotiation(config: McpServerConfig): boolean {
  return config.type !== 'sse' && getFlag(FactoryFeatureFlags.Mcp20260728);
}

/**
 * A connection tool calls may join, and whether it negotiates the
 * 2026-07-28 revision: sampled once when the slot opens, so the connect and
 * the settlement bound read the same answer.
 */
interface PendingConnection {
  resolvers: PromiseWithResolvers<void>;
  eraNegotiation: boolean;
}

const isProcessRunning = (pid: number): boolean => {
  try {
    // Signal 0 checks whether a PID is reachable without actually terminating it.
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code =
      typeof error === 'object' && error !== null && 'code' in error
        ? String(error.code)
        : undefined;
    return code === 'EPERM';
  }
};

const getTransportPid = (transport: Transport): number | null => {
  if (!('pid' in transport)) {
    return null;
  }

  const pidValue = transport.pid;
  if (typeof pidValue !== 'number' || pidValue <= 0) {
    return null;
  }

  return pidValue;
};

const MAX_SKIPPED_TOOL_SAMPLES = 5;

function createNullPrototypeRecord<T>(): Record<string, T> {
  return Object.create(null) as Record<string, T>;
}

/** The fetch state of a server's next tools/list. */
type ToolsListCacheEntry =
  | { state: 'loading'; promise: Promise<McpToolList> }
  | { state: 'ready'; list: McpToolList }
  | { state: 'failed'; error: unknown; retryAt: number };

/**
 * Transport identity fields for telemetry. Server names are user-chosen and
 * collide across users, so failure events also carry the transport type, the
 * url (remote, redacted to origin+pathname) or command executable basename
 * (stdio), and the stable transport fingerprint (`serverIdentity`, the same
 * one that gates MCP tool permissions) which disambiguates servers whose
 * redacted forms collide. Args, url query/userinfo, and command directories
 * are never logged -- they can carry secrets or PII.
 */
function describeServerConfig(config: McpServerConfig): {
  type: 'stdio' | 'http' | 'sse';
  serverIdentity: string;
  url?: string;
  command?: string;
} {
  const serverIdentity = computeMcpServerIdentity(config);
  if (config.type === 'http' || config.type === 'sse') {
    return {
      type: config.type,
      serverIdentity,
      url: redactMcpUrlForTelemetry(config.url),
    };
  }
  return {
    type: 'stdio',
    serverIdentity,
    command: mcpCommandBasename(config.command),
  };
}

/**
 * Low-cardinality failure reason for the start-latency metric so dashboards
 * can split expected auth prompts from real connect failures.
 */
export function classifyStartFailureReason(error: unknown): string {
  if (!(error instanceof Error)) {
    return 'unknown';
  }
  if (error.message === 'Authentication required') {
    return 'auth_required';
  }
  if (error.message.startsWith('MCP server connection timed out')) {
    return 'connect_timeout';
  }
  if (error.message.startsWith('Failed to connect to MCP server')) {
    return 'connect_failed';
  }
  if (
    error.message.startsWith(
      'MCP server credential references an unset environment variable'
    )
  ) {
    return 'missing_env_var';
  }
  if (error.message.endsWith('cannot be parsed as a URL.')) {
    return 'invalid_url';
  }
  return error.name && error.name !== 'Error' ? error.name : 'other';
}

/**
 * Aggregates multiple MCP servers into a single server-like instance.
 *
 * Emits events following the MCPServerNotificationSchema
 */
export class McpHub {
  private logger?: ILogger;

  private readonly catalog: McpHubCatalogOptions | undefined;

  private clientInfo?: Implementation;

  private getOAuthDriver?: GetOAuthDriver;

  private onAuthFlowCompleted?: (params: McpAuthCompletedInfo) => void;

  private onToolsListChanged?: McpToolsListChangedCallback;

  private onToolCallAuthFailure?: McpToolCallAuthFailureCallback;

  /** Default MCP servers independent of the user config, such as our own CLI MCP server. */
  private systemMcpConfigs: Record<string, McpServerConfig> =
    createNullPrototypeRecord();

  /** User-provided configs (only envs provided by user included), keyed by server name. */
  private userMcpConfigs: Record<string, McpServerConfig> =
    createNullPrototypeRecord();

  /** Track the clients and transports for running servers. */
  private servers: Record<string, McpSubserver> = createNullPrototypeRecord();

  /**
   * An exit on schedule may stop waiting before `closeAllServers` ends every
   * server; the courier ends the ones still running once this process is
   * gone, with the grace `killServerProcessTree` gives.
   */
  private readonly removeExitSpoolSource = ExitSpool.addSource((spool) => {
    for (const { pid } of Object.values(this.servers)) {
      if (pid === null || !isProcessRunning(pid)) continue;
      spool.append({
        kind: ExitEnvelopeKind.Reap,
        pid,
        processGroup: false,
        graceMs: MCP_SERVER_KILL_GRACE_MS,
      });
    }
  });

  /**
   * Connections a tool call may join instead of failing on a server missing
   * from {@link servers}: one per server being connected, opened as early as
   * its seed (remote servers connect one at a time, so a seeded server's
   * tools are callable well before its own attempt begins). Settles with the
   * connection, or rejects when the seed is dropped without one.
   */
  private pendingConnections = new Map<string, PendingConnection>();

  /**
   * A previous run's catalog for each server that is still connecting,
   * served by the tool-listing paths until the live connection replaces it.
   * Cleared when the connection settles either way.
   */
  private seeds = new Map<string, McpCatalog>();

  /**
   * Digest of the catalog on disk per store key, so a live list that matches
   * what is already persisted never rewrites the file.
   */
  private storedDigests = new Map<string, string>();

  /**
   * Track the resources available on each server. Updated on each call to `listResourcesForServer`.
   * serverName --> resourceUri --> resource. A server has an entry only once
   * its resources were listed.
   */
  private availableResources: Record<string, Record<string, Resource>> =
    createNullPrototypeRecord();

  /**
   * Sorted names of the tools each server's last listing skipped as invalid
   * or kept with an output schema that cannot compile, so their warnings
   * fire on state changes rather than on every refresh.
   */
  private invalidToolsFingerprints = new Map<
    string,
    Record<'skipped' | 'uncompilable', string>
  >();

  /**
   * Cache raw tool catalogs for the lifetime of each server connection.
   * Each entry has one explicit state: an in-flight request, a ready catalog,
   * or a failure cached until retryAt. A wedged server therefore costs one
   * bounded request per TTL instead of one per caller; entries clear on
   * removeServer, tools/list_changed, and config change exactly like positive
   * ones.
   */
  private toolsListCache = new Map<string, ToolsListCacheEntry>();

  /**
   * The last list each connected server settled, kept while a list change,
   * a reload, or a failed reload leaves {@link toolsListCache} without a
   * ready list, so calls made meanwhile validate against the definitions
   * the hub last served.
   */
  private settledTools = new Map<string, McpToolList>();

  /** Connections whose tools were listed while their listen stream was not live. */
  private listedWithoutStream = new WeakSet<Client>();

  private toolsListChangeRefreshes = new Map<string, Promise<void>>();

  private toolsListChangePendingRefreshes = new Set<string>();

  private readonly cwd: string | undefined;

  /** Where servers' protocol era verdicts are cached; unset means always probe. */
  private readonly protocolEras: McpProtocolEraStore | undefined;

  private readonly onStdioProcessStarted:
    | McpStdioProcessStartedCallback
    | undefined;

  /** Releases each connected stdio server's attribution-only ownership. */
  private readonly ownershipReleases = new Map<string, () => void>();

  /**
   * Aborted by {@link beginShutdown}, so a stdio connect in flight stops
   * instead of spawning its session process after the hub stopped. Its
   * `aborted` flag is the hub's shutting-down state.
   */
  private readonly shutdownController = new AbortController();

  private readonly connectSignal: AbortSignal;

  private readonly connectDeadline: number | undefined;

  /**
   * Teardown allowance of the (re)connect operation in flight or last begun:
   * {@link MCP_SERVER_TEARDOWN_BOUND_MS} when it stops a running server before
   * starting its replacement, else 0. Kept after the operation ends so a
   * settle waiter whose timer fires later still reads the budget that
   * operation needed, instead of one that forgot its stop phase.
   */
  private teardownBoundMs = 0;

  /**
   * Track notification callbacks registered by clients to instruct the McpHub how to push notifications to them.
   */
  private clientNotifiers: Record<
    string,
    (notification: MCPServerNotification) => Promise<void>
  > = {};

  /**
   * Track the client connections that are subscribed to each resource
   * serverName --> resourceUri --> client ID
   */
  private clientResourceSubscriptions: Record<
    string,
    Record<string, Set<string>>
  > = createNullPrototypeRecord();

  constructor({
    systemMcpConfigs = {},
    userMcpConfigs = {},
    logger,
    clientInfo,
    getOAuthDriver,
    onAuthFlowCompleted,
    onToolsListChanged,
    onToolCallAuthFailure,
    cwd,
    catalog,
    onStdioProcessStarted,
    protocolEras,
    connectSignal,
    connectDeadline,
  }: {
    systemMcpConfigs?: Record<string, McpServerConfig>;
    userMcpConfigs?: Record<string, McpServerConfig>;
    logger?: ILogger;
    clientInfo?: Implementation;
    getOAuthDriver?: GetOAuthDriver;
    onAuthFlowCompleted?: (params: McpAuthCompletedInfo) => void;
    onToolsListChanged?: McpToolsListChangedCallback;
    onToolCallAuthFailure?: McpToolCallAuthFailureCallback;
    cwd?: string;
    /** Omitted when the session has no resolved principal: nothing is seeded or persisted. */
    catalog?: McpHubCatalogOptions;
    onStdioProcessStarted?: McpStdioProcessStartedCallback;
    protocolEras?: McpProtocolEraStore;
    /** Abandons every stdio connect in flight, alongside hub shutdown. */
    connectSignal?: AbortSignal;
    /**
     * Epoch ms by which every server's connect must finish, all of its
     * startup included; replaces each connect timeout as that budget.
     */
    connectDeadline?: number;
  }) {
    this.systemMcpConfigs = canonicalizeMcpServerNameMap(systemMcpConfigs);
    this.userMcpConfigs = canonicalizeMcpServerNameMap(userMcpConfigs);
    this.logger = logger;
    this.catalog = catalog;
    this.clientInfo = clientInfo;
    this.getOAuthDriver = getOAuthDriver;
    this.onAuthFlowCompleted = onAuthFlowCompleted;
    this.onToolsListChanged = onToolsListChanged;
    this.onToolCallAuthFailure = onToolCallAuthFailure;
    this.cwd = cwd;
    this.onStdioProcessStarted = onStdioProcessStarted;
    this.protocolEras = protocolEras;
    this.connectSignal = connectSignal
      ? AbortSignal.any([this.shutdownController.signal, connectSignal])
      : this.shutdownController.signal;
    this.connectDeadline = connectDeadline;
  }

  getServers(): Record<string, McpSubserver> {
    return this.servers;
  }

  /**
   * Whether {@link callTool} can reach this server without waiting on
   * anything but its own connection: it is running, or a connection it joins
   * is in flight (including a seeded server still queued behind others).
   */
  hasConnection(serverName: string): boolean {
    return (
      serverName in this.servers || this.pendingConnections.has(serverName)
    );
  }

  getUserMcpConfigs(): Record<string, McpServerConfig> {
    return this.userMcpConfigs;
  }

  /** Update the user MCP configurations. Reloads the servers. */
  async setUserMcpConfigs(
    newConfigs: Record<string, McpServerConfig>
  ): Promise<McpReloadResult> {
    this.userMcpConfigs = canonicalizeMcpServerNameMap(newConfigs);
    return await this.reloadServers();
  }

  /**
   * Upper bound on how long one {@link reloadServers} (or {@link retryServer},
   * or {@link restartStdioServers}) can take to stop the servers it replaces,
   * then connect and list every configured server, from the configs and
   * sequencing that start uses:
   * remote servers start one after another (their OAuth callbacks cannot
   * overlap), stdio servers in parallel, and each connect is followed by one
   * tools/list. The stop phase, which runs before any connect, counts only
   * when the latest operation had one ({@link teardownBoundMs}). Floored at
   * one default stdio connect plus one list so a hub with no configured
   * server still bounds a waiter. Settle waiters bound themselves by this so
   * a configured `connectTimeout` past the transport default, several remote
   * servers in sequence, or a replaced server's teardown cannot outlive them.
   */
  startupSettlementBoundMs(): number {
    const listMs = getMcpListToolsTimeoutMs();
    let remoteMs = 0;
    let stdioMs = 0;
    for (const [serverName, config] of Object.entries({
      ...this.systemMcpConfigs,
      ...this.userMcpConfigs,
    })) {
      if (config.disabled) continue;
      if (config.type === 'http' || config.type === 'sse') {
        remoteMs +=
          (config.connectTimeout ?? MCP_SERVER_CONNECT_TIMEOUT_MS) + listMs;
      } else {
        const connectMs =
          config.connectTimeout ?? MCP_STDIO_SERVER_CONNECT_TIMEOUT_MS;
        // A stdio era probe is a grace before the connect timeout, and its
        // sibling process is torn down before the session spawns. A failed
        // session is torn down instead of listed.
        // The answer an attempt already holds: its slot's while it connects,
        // its connection's once connected (the slot closes before the first
        // listing ends). Only a server with neither samples afresh.
        const eraNegotiation =
          this.pendingConnections.get(serverName)?.eraNegotiation ??
          this.servers[serverName]?.eraNegotiation ??
          sampleEraNegotiation(config);
        const probeMs = eraNegotiation
          ? mcpProtocolProbeTimeoutMs(McpProbeTransport.Stdio, connectMs) +
            MCP_SERVER_TEARDOWN_BOUND_MS
          : 0;
        stdioMs = Math.max(
          stdioMs,
          probeMs + connectMs + Math.max(listMs, MCP_SERVER_TEARDOWN_BOUND_MS)
        );
      }
    }
    return Math.max(
      this.teardownBoundMs + remoteMs + stdioMs,
      MCP_STDIO_SERVER_CONNECT_TIMEOUT_MS + listMs
    );
  }

  /** Update the user MCP configurations without reloading servers. */
  setUserMcpConfigsWithoutReload(
    newConfigs: Record<string, McpServerConfig>
  ): void {
    this.userMcpConfigs = canonicalizeMcpServerNameMap(newConfigs);
  }

  /**
   * Reload MCP servers based on the current configuration.
   *
   * If `force` is true, all servers will be reloaded regardless of their current state.
   * Otherwise, only servers with changed configurations will be reloaded.
   *
   * Stops currently running servers that are no longer part of the configuration.
   *
   * If `onServerSettled` is provided, it will be awaited once per server as it
   * finishes its stop or start attempt. Callers can use this to push incremental
   * state updates without waiting for the whole reload to complete, which matters
   * when one server (e.g. a stalled remote host) takes far longer than the others.
   * */
  async reloadServers(opts?: {
    force?: boolean;
    excludeSystem?: boolean;
    onServerSettled?: McpReloadServerSettleCallback;
  }): Promise<McpReloadResult> {
    const onServerSettled = opts?.onServerSettled;
    const notifySettled = async (
      event: Parameters<McpReloadServerSettleCallback>[0]
    ): Promise<void> => {
      if (!onServerSettled) {
        return;
      }
      try {
        await onServerSettled(event);
      } catch (error) {
        this.logger?.error('onServerSettled callback threw', {
          error,
          name: event.serverName,
          phase: event.phase,
        });
      }
    };
    const erroredServers = new Set<string>();
    const startErroredServers = new Set<string>();
    const stopErroredServers = new Set<string>();
    const unchangedServers = new Set<string>();
    const serverErrors = new Map<string, Error>();

    // Calculate the servers that need to be stopped. Unless `force` is true, these are servers
    // that are no longer part of the configuration or servers with updated configs
    const serversToStop = Object.entries(this.servers).filter(
      ([serverName, { config }]) => {
        if (opts?.force) {
          return true;
        }

        if (
          serverName in this.systemMcpConfigs &&
          _.isEqual(config, this.systemMcpConfigs[serverName])
        ) {
          // Existing system server that hasn't been updated
          unchangedServers.add(serverName);
          return false;
        }

        if (
          serverName in this.userMcpConfigs &&
          _.isEqual(config, this.userMcpConfigs[serverName])
        ) {
          // Existing user server that hasn't been updated
          unchangedServers.add(serverName);
          return false;
        }

        return true;
      }
    );

    this.teardownBoundMs =
      serversToStop.length > 0 ? MCP_SERVER_TEARDOWN_BOUND_MS : 0;

    this.logger?.info(`Stopping stale MCP servers...`, {
      count: serversToStop.length,
    });
    await Promise.all(
      serversToStop.map(async ([serverName]) => {
        try {
          await this.removeServer(serverName);
          await notifySettled({
            phase: 'stop',
            serverName,
            success: true,
          });
        } catch (error) {
          this.logger?.error(`Error stopping MCP server`, {
            error,
            name: serverName,
          });
          erroredServers.add(serverName);
          stopErroredServers.add(serverName);
          const wrapped = toError(error);
          serverErrors.set(serverName, wrapped);
          await notifySettled({
            phase: 'stop',
            serverName,
            success: false,
            error: wrapped,
          });
        }
      })
    );

    // Start all configured servers that are not already running.
    const serversToStart = Object.entries({
      ...this.systemMcpConfigs,
      ...this.userMcpConfigs,
    }).filter(([serverName]) => !(serverName in this.servers));
    this.logger?.info(`Starting new MCP servers...`, {
      count: serversToStart.length,
    });
    const startingNames = new Set(serversToStart.map(([name]) => name));
    for (const serverName of [...this.seeds.keys()]) {
      if (!startingNames.has(serverName)) {
        this.dropSeed(
          serverName,
          new MetaError('Server configuration not found', { name: serverName })
        );
      }
    }

    // Separate remote and stdio servers
    const remoteServersToStart = serversToStart.filter(
      ([, config]) => config.type === 'http' || config.type === 'sse'
    );
    const stdioServersToStart = serversToStart.filter(
      ([, config]) => config.type !== 'http' && config.type !== 'sse'
    );

    // Servers skipped or discarded because the hub began shutting down. Their
    // failures are expected (the owning agent is going away), so they are
    // neither reported as started nor as errored.
    const abandonedServers = new Set<string>();
    const startServer = async (
      serverName: string,
      config: McpServerConfig
    ): Promise<void> => {
      try {
        await this.addServer(serverName, config);
        await notifySettled({
          phase: 'start',
          serverName,
          success: true,
        });
      } catch (error) {
        if (this.shutdownController.signal.aborted) {
          abandonedServers.add(serverName);
          return;
        }
        this.logger?.warn(`Error starting MCP server`, {
          error,
          name: serverName,
          ...describeServerConfig(config),
        });
        erroredServers.add(serverName);
        startErroredServers.add(serverName);
        const wrapped = toError(error);
        serverErrors.set(serverName, wrapped);
        await notifySettled({
          phase: 'start',
          serverName,
          success: false,
          error: wrapped,
        });
      }
    };

    // Start remote servers sequentially to avoid OAuth callback conflicts
    // (multiple OAuth flows can't share the same callback server simultaneously)
    for (const [serverName, config] of remoteServersToStart) {
      await startServer(serverName, config);
    }

    // Start stdio servers in parallel (no OAuth conflicts)
    await Promise.all(
      stdioServersToStart.map(([serverName, config]) =>
        startServer(serverName, config)
      )
    );

    const result: McpReloadResult = {
      stoppedServers: serversToStop
        .map(([name]) => name)
        .filter((name) => !erroredServers.has(name)),
      startedServers: serversToStart
        .map(([name]) => name)
        .filter(
          (name) => !erroredServers.has(name) && !abandonedServers.has(name)
        ),
      erroredServers: Array.from(erroredServers),
      unchangedServers: Array.from(unchangedServers),
      serverErrors,
      startAttempts: serversToStart.length,
      stopAttempts: serversToStop.length,
      startErrors: startErroredServers.size,
      stopErrors: stopErroredServers.size,
    };

    // Broadcast updated tools to all clients.
    if (serversToStop.length === 0 && serversToStart.length === 0) {
      return result;
    }

    // Without any registered client, the broadcast below would only re-join a
    // possibly wedged tools/list fetch — the second full timeout of the
    // measured two-timeout reloads — to build a notification nobody receives.
    if (Object.keys(this.clientNotifiers).length === 0) {
      return result;
    }

    try {
      const listings = await this.listAllTools();
      const prefixedTools = Object.entries(listings).flatMap(
        ([serverName, { tools: serverTools }]) => {
          const llmIdFor = buildServerToolLlmIdResolver(
            serverName,
            serverTools.map((tool) => tool.name)
          );
          return serverTools.map((tool) => ({
            ...tool,
            name: llmIdFor(tool.name),
          }));
        }
      );

      this.logger?.info('Sending toolsChange notification to all clients', {
        count: prefixedTools.length,
        toolNames: prefixedTools.map((tool) => tool.name),
      });

      // Send notifications to all clients
      await this.notifyAll({
        method: MCPNotificationMethods.ToolsChange,
        params: {
          tools: prefixedTools,
        },
      });
    } catch (error) {
      this.logger?.error('Failed to broadcast toolsChange notification', {
        error,
      });
    }

    return result;
  }

  private async unsubscribeClientFromResource(
    assemblySessionId: string,
    serverName: string,
    uri: string
  ) {
    const logger = this.logger?.child({ clientId: assemblySessionId });
    const holders = this.clientResourceSubscriptions[serverName]?.[uri];
    if (!holders?.has(assemblySessionId)) {
      logger?.warn(
        `Client ${assemblySessionId} not subscribed to resource ${uri}`
      );
      return;
    }

    holders.delete(assemblySessionId);
    logger?.info(`Unsubscribed client from resource ${uri}`);
    if (holders.size > 0) {
      return;
    }

    logger?.info(`No more subscribers for ${serverName}:${uri}, cleaning up`);
    try {
      await this.unsubscribeFromServerResource(serverName, uri);
    } finally {
      // A subscriber may have joined while the server unsubscribe ran, and
      // a failed one must not leave an empty entry behind.
      const byUri = this.clientResourceSubscriptions[serverName];
      if (byUri?.[uri]?.size === 0) {
        delete byUri[uri];
      }
      if (byUri && Object.keys(byUri).length === 0) {
        delete this.clientResourceSubscriptions[serverName];
      }
    }
  }

  /**
   * Register a client with the MCPHub so it knows how to communicate notifications back to them.
   */
  addClient(
    clientId: string,
    notifier: (notification: MCPServerNotification) => Promise<void>
  ) {
    this.clientNotifiers[clientId] = notifier;
  }

  /**
   * Un-registers a client with the McpHub, cleaning up resources associated with that client.
   */
  async removeClient(clientId: string): Promise<void> {
    const logger = this.logger?.child({ clientId });
    logger?.info(`Removing client`, { clientId });

    // Remove client notifier
    delete this.clientNotifiers[clientId];

    // Clean up client resource subscriptions
    await Promise.all(
      Object.keys(this.clientResourceSubscriptions).flatMap((serverName) =>
        Object.keys(this.clientResourceSubscriptions[serverName])
          .filter((resourceUri) =>
            this.clientResourceSubscriptions[serverName][resourceUri].has(
              clientId
            )
          )
          .map((resourceUri) =>
            this.unsubscribeClientFromResource(
              clientId,
              serverName,
              resourceUri
            )
          )
      )
    );

    logger?.info(`Completed cleanup for client`, { clientId });
  }

  async subscribeClientToResources({
    clientSessionId,
    resources,
  }: {
    clientSessionId: string;
    resources: { server: string; uri: string }[];
  }) {
    const logger = this.logger?.child({
      clientId: clientSessionId,
    });
    await Promise.all(
      resources.map(async ({ server: serverName, uri }) => {
        const holders = this.clientResourceSubscriptions[serverName]?.[uri];
        // If this is the first subscriber, the McpHub needs to subscribe to the resource so it can
        // receive notifications to forward to clients.
        if (!holders || holders.size === 0) {
          logger?.info(
            'First client subscription to an MCP server resource; subscribing on the server',
            { name: serverName }
          );
          await this.subscribeToServerResource(serverName, uri);
          logger?.info(`Successfully subscribed self to MCP server resource`, {
            name: serverName,
          });
        }

        // Re-read: a concurrent last-holder unsubscribe may have removed
        // the entry while the server subscribe ran.
        this.clientResourceSubscriptions[serverName] ??=
          createNullPrototypeRecord();
        this.clientResourceSubscriptions[serverName][uri] ??= new Set();
        this.clientResourceSubscriptions[serverName][uri].add(clientSessionId);
        logger?.info(`successfully subscribed client to resource`, {
          name: serverName,
        });
      })
    );
  }

  /**
   * Registers a previous run's catalog for every configured server that is
   * not running yet, so their tools are listed (and callable, joined to the
   * connection) before the reload that follows settles their connections.
   * Each seed is announced through the tools-list-changed path: it is simply
   * the first catalog this hub knows for the server. Returns which servers
   * were seeded and which had nothing persisted.
   */
  async seedServers(): Promise<{ seeded: string[]; unseeded: string[] }> {
    const pending = Object.entries({
      ...this.systemMcpConfigs,
      ...this.userMcpConfigs,
    }).filter(([serverName]) => !(serverName in this.servers));
    const outcomes = await Promise.all(
      pending.map(
        async ([serverName, config]) =>
          [serverName, await this.seedServer(serverName, config)] as const
      )
    );
    return {
      seeded: outcomes.filter(([, seeded]) => seeded).map(([name]) => name),
      unseeded: outcomes.filter(([, seeded]) => !seeded).map(([name]) => name),
    };
  }

  private async seedServer(
    serverName: string,
    config: McpServerConfig
  ): Promise<boolean> {
    const key = this.catalogKeyFor(serverName, config);
    if (!key || !this.catalog) {
      return false;
    }
    const seed = await this.catalog.store.read(key);
    if (
      !seed ||
      this.shutdownController.signal.aborted ||
      serverName in this.servers
    ) {
      return false;
    }
    this.seeds.set(serverName, seed);
    this.storedDigests.set(key, seed.digest);
    this.openPendingConnection(serverName, config);
    this.logger?.info('Seeded MCP server tools from the persisted catalog', {
      name: serverName,
      count: seed.tools.length,
    });
    await this.handleToolsListChanged(serverName);
    return true;
  }

  private openPendingConnection(
    serverName: string,
    config: McpServerConfig
  ): PendingConnection {
    let pending = this.pendingConnections.get(serverName);
    if (!pending) {
      pending = {
        resolvers: Promise.withResolvers<void>(),
        eraNegotiation: sampleEraNegotiation(config),
      };
      // Only callers that join the connection observe its failure; the slot
      // itself must not surface it as an unhandled rejection.
      pending.resolvers.promise.catch(() => {});
      this.pendingConnections.set(serverName, pending);
    }
    return pending;
  }

  /**
   * Withdraws a seed whose server will not be connected by the hub after all
   * (shutdown, or a configuration change before its start). Calls holding on
   * the seed fail with the reason.
   */
  private dropSeed(serverName: string, reason: Error): void {
    if (!this.seeds.delete(serverName)) {
      return;
    }
    const pending = this.pendingConnections.get(serverName);
    if (pending) {
      this.pendingConnections.delete(serverName);
      pending.resolvers.reject(reason);
    }
    // Announced like any list change: the owner re-lists, finds no server
    // and no seed, and unregisters what the seed had put in the registry.
    this.handleToolsListChanged(serverName).catch((error: unknown) => {
      this.logger?.warn('Failed to announce a withdrawn MCP seed', {
        error,
        name: serverName,
      });
    });
  }

  private protocolEraFor(
    name: string,
    config: McpServerConfig
  ): McpProtocolEraContext | undefined {
    return this.protocolEras
      ? {
          store: this.protocolEras,
          key: mcpProtocolEraKey({
            serverName: name,
            config,
            cwd: this.cwd ?? getAgentWorkingDirectory(),
          }),
        }
      : undefined;
  }

  private catalogKeyFor(
    serverName: string,
    config: McpServerConfig
  ): string | undefined {
    // The directory a stdio server is spawned in: the hub's cwd, or the
    // agent's own when the transport inherits it.
    return this.catalog
      ? mcpCatalogKey({
          scope: this.catalog.scope,
          serverName,
          config,
          cwd: this.cwd ?? getAgentWorkingDirectory(),
        })
      : undefined;
  }

  /** Records a settled live list for the next start; rewritten only on change. */
  private persistCatalog(
    serverName: string,
    config: McpServerConfig,
    tools: Tool[]
  ): void {
    const key = this.catalogKeyFor(serverName, config);
    if (!key || !this.catalog) {
      return;
    }
    const digest = digestMcpCatalog(tools);
    if (this.storedDigests.get(key) === digest) {
      return;
    }
    this.catalog.store.write(key, { serverName, digest, tools });
    this.storedDigests.set(key, digest);
  }

  /**
   * A server that failed to connect or to list its tools must not seed the
   * next start: whatever it last offered is no longer known to be reachable
   * by this principal.
   */
  private discardCatalog(serverName: string, config: McpServerConfig): void {
    const key = this.catalogKeyFor(serverName, config);
    if (!key || !this.catalog) {
      return;
    }
    this.storedDigests.delete(key);
    this.catalog.store.delete(key).catch((error: unknown) => {
      this.logger?.warn('Failed to delete persisted MCP tool catalog', {
        error,
        name: serverName,
      });
    });
  }

  /**
   * Initialize and connect to a configured MCP server. The in-flight
   * connection is joinable by tool calls, and a seed served meanwhile ends
   * with it: a connected server lists live, a failed one keeps nothing.
   */
  private async addServer(
    name: string,
    config: McpServerConfig
  ): Promise<void> {
    const pending = this.openPendingConnection(name, config);
    try {
      await this.connectServer(name, config, pending.eraNegotiation);
      pending.resolvers.resolve();
    } catch (error) {
      if (!this.shutdownController.signal.aborted) {
        this.discardCatalog(name, config);
      }
      pending.resolvers.reject(error);
      throw error;
    } finally {
      this.seeds.delete(name);
      if (this.pendingConnections.get(name) === pending) {
        this.pendingConnections.delete(name);
      }
    }
  }

  private async connectServer(
    name: string,
    config: McpServerConfig,
    eraNegotiation: boolean
  ): Promise<void> {
    const start = performance.now();
    const serverKind =
      config.type === 'http' || config.type === 'sse'
        ? McpServerStartType.Remote
        : McpServerStartType.Stdio;
    if (this.shutdownController.signal.aborted) {
      throw new MetaError('MCP hub is shut down', { name });
    }
    let outcome = 'success';
    let failureReason: string | undefined;

    try {
      const existingServer = this.servers[name];

      if (existingServer) {
        // A stale server entry exists (e.g., from a failed removal during SSE disconnect).
        // Clean it up before proceeding to avoid leaving the hub in a broken state.
        this.logger?.warn(
          'MCP server already exists in hub state; removing stale entry before re-adding',
          {
            name,
            pid: existingServer.pid,
            type: existingServer.config.type,
          }
        );
        try {
          await this.removeServer(name);
        } catch (error) {
          // removeServer already guarantees cleanup of this.servers[name] in its finally block,
          // so we can safely proceed even if the removal itself had transport errors.
          this.logger?.warn(
            'Error removing stale MCP server entry (proceeding with add)',
            {
              error,
              name,
              found: Boolean(this.servers[name]),
            }
          );
        }
      }

      // Initialize client based on transport type
      let client: Client;
      let transport: Transport;

      if (config.type !== 'http' && config.type !== 'sse') {
        const configuredEnv = resolveMcpSecretReferences({
          serverName: name,
          values: config.env,
        });

        // Merge process and configured server env.
        const mergedEnv = prepareToolChildProcessEnv({
          ...process.env,
          ...(configuredEnv ?? {}),
        });

        // Filter out undefined values and ensure all env values are strings
        const sanitizedEnv = mergedEnv
          ? Object.fromEntries(
              Object.entries(mergedEnv || {})
                .filter(([, v]) => v !== undefined)
                .map(([k, v]) => [k, String(v)])
            )
          : undefined;
        const sandboxedServerArgs = await prepareSandboxedMcpStdioServerArgs({
          name,
          command: config.command,
          args: config.args ?? [],
          env: sanitizedEnv,
          configuredEnvKeys: Object.keys(configuredEnv ?? {}),
        });

        ({ client, transport } = await initializeStdioClient({
          serverArgs: {
            ...sandboxedServerArgs,
            ...(this.cwd ? { cwd: this.cwd } : {}),
            serverIdentity: computeMcpServerIdentity(config),
            connectTimeoutMs: config.connectTimeout,
            onProcessStarted: this.onStdioProcessStarted,
          },
          logger: this.logger?.child({ name }),
          clientInfo: this.clientInfo,
          protocolEra: this.protocolEraFor(name, config),
          eraNegotiation,
          signal: this.connectSignal,
          deadline: this.connectDeadline,
        }));
      } else {
        // config.type === 'http' || config.type === 'sse'
        assertMcpNetworkAccess({
          serverName: name,
          url: config.url,
          phase: `${config.type} transport startup`,
        });
        const oauthDriver = this.getOAuthDriver?.(name, config);

        this.logger?.info('OAuth driver check', {
          name,
          state: !oauthDriver
            ? 'no-driver'
            : oauthDriver.enableInteractiveAuth
              ? 'interactive'
              : 'non-interactive',
        });

        ({ client, transport } = await initializeHttpClient({
          serverArgs: {
            name,
            url: config.url,
            serverIdentity: computeMcpServerIdentity(config),
            headers: resolveMcpSecretReferences({
              serverName: name,
              values: config.headers,
            }),
            connectTimeoutMs: config.connectTimeout,
          },
          transportKind:
            config.type === 'sse'
              ? McpRemoteTransport.Sse
              : McpRemoteTransport.StreamableHttp,
          logger: this.logger?.child({ name }),
          oauthDriver,
          clientInfo: this.clientInfo,
          protocolEra: this.protocolEraFor(name, config),
          eraNegotiation,
          deadline: this.connectDeadline,
          onAuthFlowCompleted: (result: {
            outcome: McpAuthOutcome;
            message: string;
          }) => {
            this.onAuthFlowCompleted?.({ serverName: name, ...result });
          },
        }));
      }

      this.servers[name] = {
        name,
        config,
        client,
        transport,
        eraNegotiation,
        pid: getTransportPid(transport),
      };
      const serverPid = this.servers[name].pid;
      if (serverPid !== null) {
        this.ownershipReleases.set(
          name,
          processTracker.recordOwnership(ProcessSource.Mcp, serverPid)
        );
      }

      // closeAllServers may already have run while this server was connecting;
      // registering it now would leave a live connection nobody closes.
      if (this.shutdownController.signal.aborted) {
        try {
          await this.removeServer(name);
        } catch (error) {
          this.logger?.warn('Error closing MCP server', {
            error,
            name,
          });
        }
        throw new MetaError('MCP hub shut down while the server was starting', {
          name,
        });
      }

      const serverInfo = client.getServerVersion();
      this.logger?.info('MCP server connected', {
        name,
        ...describeServerConfig(config),
        protocolVersion: client.getNegotiatedProtocolVersion(),
        version: serverInfo?.version,
        serverImplementation: serverInfo?.name,
      });

      // Forward notifications to Factory clients. A 2025 server sends them
      // unsolicited. A 2026-07-28 server sends only what the listen stream
      // opened below asks for, which is tools list changes, so on those
      // connections the resource handlers never fire.
      client.setNotificationHandler(
        'notifications/resources/updated',
        async (notification) => {
          this.logger?.info(
            `Received ResourceUpdatedNotification from MCP server`,
            { name }
          );
          await this.handleResourceUpdate(name, notification.params.uri);
        }
      );

      client.setNotificationHandler(
        'notifications/resources/list_changed',
        async (notification) => {
          this.logger?.info(`Received ResourceListChanged from MCP server`, {
            name,
          });

          // We have custom metadata in the CLI MCP server to communicate the assemblySessionId, so
          // use it if it exists.
          const assemblySessionId: unknown =
            notification.params?._meta?.assemblySessionId;
          await this.handleResourceListChanged(
            name,
            typeof assemblySessionId === 'string'
              ? assemblySessionId
              : undefined
          );
        }
      );

      client.setNotificationHandler(
        'notifications/tools/list_changed',
        async () => {
          this.logger?.info('Received ToolListChanged from MCP server', {
            name,
          });
          await this.handleToolsListChanged(name);
        }
      );

      // Notifications are best-effort: the server stays usable without
      // them. Only tools list changes are listened for; resource
      // subscriptions are refused on 2026-07-28 connections.
      if (
        client.getProtocolEra() === 'modern' &&
        client.getServerCapabilities()?.tools?.listChanged === true
      ) {
        const listenStream = new McpListenStream(
          client,
          name,
          this.logger?.child({ name }),
          (reopened) => {
            this.resyncAfterStreamOpen(name, client, reopened);
          }
        );
        this.servers[name].listenStream = listenStream;
        listenStream.start();
      }
    } catch (error) {
      outcome = 'error';
      failureReason = classifyStartFailureReason(error);
      throw error;
    } finally {
      Metrics.addToCounter(
        Metric.MCP_SERVER_START_LATENCY_MS,
        performance.now() - start,
        { outcome, type: serverKind, serverName: name, reason: failureReason }
      );
    }
  }

  /**
   * A listen stream delivers only notifications sent after it opens, so a
   * tools list taken without a live stream may already be stale: one that
   * outran the first stream's acknowledgment, and on a reopen anything the
   * dropped stream would have announced. A list never taken needs no
   * resync, so a connect whose first listing waited for the stream lists
   * once.
   */
  private resyncAfterStreamOpen(
    serverName: string,
    client: Client,
    reopened: boolean
  ): void {
    // A stream outliving its connection must not refresh the successor's.
    if (this.servers[serverName]?.client !== client) {
      return;
    }
    const listedWithoutStream = this.listedWithoutStream.delete(client);
    const listed =
      this.toolsListCache.has(serverName) || this.settledTools.has(serverName);
    if (!listed || (!reopened && !listedWithoutStream)) {
      return;
    }
    this.handleToolsListChanged(serverName).catch((error: unknown) => {
      this.logger?.warn(
        'Failed to resync MCP tools after its notification stream opened',
        { name: serverName, cause: error }
      );
    });
  }

  private async handleToolsListChanged(serverName: string): Promise<void> {
    this.toolsListCache.delete(serverName);
    const inFlightRefresh = this.toolsListChangeRefreshes.get(serverName);
    if (inFlightRefresh) {
      this.toolsListChangePendingRefreshes.add(serverName);
      return await inFlightRefresh;
    }

    const refreshWork = (async () => {
      do {
        this.toolsListChangePendingRefreshes.delete(serverName);
        await this.onToolsListChanged?.(serverName);
      } while (this.toolsListChangePendingRefreshes.has(serverName));
    })();
    const trackedRefresh = refreshWork.finally(() => {
      this.toolsListChangePendingRefreshes.delete(serverName);
      if (this.toolsListChangeRefreshes.get(serverName) === trackedRefresh) {
        this.toolsListChangeRefreshes.delete(serverName);
      }
    });
    this.toolsListChangeRefreshes.set(serverName, trackedRefresh);
    return await trackedRefresh;
  }

  /**
   * Remove/stop a specific MCP server.
   * @param name - The name of the server to remove
   */
  async removeServer(name: string): Promise<void> {
    if (!this.servers[name]) {
      throw new MetaError('Server does not exist', { name });
    }

    const server = this.servers[name];
    const transport = server.transport;
    const transportPid = server.pid;
    const transportErrors: unknown[] = [];
    let cleanupError: unknown;

    try {
      server.listenStream?.close();
      if (transport && typeof transport.close === 'function') {
        try {
          await transport.close();
          this.logger?.info(`Successfully stopped MCP server: ${name}`);
        } catch (error) {
          transportErrors.push(error);
        }

        if (transportPid !== null) {
          const shouldKill =
            transportErrors.length > 0 || isProcessRunning(transportPid);
          if (shouldKill) {
            await this.killServerProcessTree(transportPid, name);
          }
        }
      } else {
        this.logger?.warn(
          `Cannot stop MCP server ${name}: transport not available or missing close method`
        );
      }
    } catch (error) {
      transportErrors.push(error);
    } finally {
      // Always remove the server entry first to prevent "Server already exists" errors
      // during subsequent addServer/reload calls, even if subscription cleanup fails.
      delete this.servers[name];
      this.ownershipReleases.get(name)?.();
      this.ownershipReleases.delete(name);
      delete this.availableResources[name];
      this.invalidToolsFingerprints.delete(name);
      this.toolsListCache.delete(name);
      this.settledTools.delete(name);

      try {
        // Clean up client resource subscriptions (best-effort)
        const subscriptions = this.clientResourceSubscriptions[name];
        if (subscriptions) {
          await Promise.all(
            Object.keys(subscriptions).flatMap((resourceUri) =>
              Array.from(subscriptions[resourceUri]).map((clientId) =>
                this.unsubscribeClientFromResource(clientId, name, resourceUri)
              )
            )
          );
        }
      } catch (error) {
        cleanupError = error;
        this.logger?.warn('Failed to cleanup MCP server state', {
          error: cleanupError,
          name,
        });
      }
    }

    const allErrors = cleanupError
      ? [...transportErrors, cleanupError]
      : transportErrors;

    if (allErrors.length > 0) {
      throw new AggregateError(
        allErrors,
        `Failed to remove MCP server: ${name}`
      );
    }
  }

  private async killServerProcessTree(
    pid: number,
    serverName: string
  ): Promise<void> {
    const sendSignal = async (
      signal: NodeJS.Signals
    ): Promise<NodeJS.ErrnoException | null> =>
      new Promise((resolve) => {
        treeKill(pid, signal, (error) => {
          resolve((error ?? null) as NodeJS.ErrnoException | null);
        });
      });

    const termError = await sendSignal('SIGTERM');
    if (termError) {
      if (termError.code === 'ESRCH' || termError.code === 'ENOENT') {
        this.logger?.debug('MCP server process already exited', {
          name: serverName,
          pid,
        });
        return;
      }

      this.logger?.warn('Failed to send SIGTERM to MCP server process', {
        name: serverName,
        pid,
        signal: 'SIGTERM',
        error: termError.message,
      });
    }

    const killGraceMs = MCP_SERVER_KILL_GRACE_MS;
    await new Promise((resolve) => {
      setTimeout(resolve, killGraceMs);
    });

    if (!isProcessRunning(pid)) {
      return;
    }

    this.logger?.warn(
      'MCP server still running after SIGTERM; sending SIGKILL',
      {
        name: serverName,
        pid,
        signal: 'SIGKILL',
        timeout: killGraceMs,
      }
    );

    const killError = await sendSignal('SIGKILL');
    if (killError) {
      if (killError.code === 'ESRCH' || killError.code === 'ENOENT') {
        this.logger?.debug('MCP server process already exited', {
          name: serverName,
          pid,
        });
      } else {
        this.logger?.warn('Failed to send SIGKILL to MCP server process', {
          name: serverName,
          pid,
          signal: 'SIGKILL',
          error: killError.message,
        });
      }
    }
  }

  /**
   * Stop starting servers. A reload in flight skips servers it has not started
   * yet and closes any that finish connecting afterwards. Terminal: the hub
   * never starts servers again.
   */
  beginShutdown(): void {
    if (!this.shutdownController.signal.aborted) {
      this.shutdownController.abort(new MetaError('MCP hub is shutting down'));
    }
    for (const serverName of [...this.seeds.keys()]) {
      this.dropSeed(
        serverName,
        new MetaError('MCP hub is shutting down', { name: serverName })
      );
    }
  }

  /**
   * Close all MCP servers and clean up resources.
   * Should be called when shutting down the McpHub.
   */
  async closeAllServers(): Promise<void> {
    this.beginShutdown();
    // The exit spool's static registry holds this hub, and through it the
    // owning agent's scope, until the source is removed.
    try {
      const serverNames = Object.keys(this.servers);
      if (serverNames.length === 0) {
        return;
      }

      this.logger?.info(`Closing all MCP servers...`, {
        count: serverNames.length,
      });

      await Promise.all(
        serverNames.map(async (serverName) => {
          try {
            await this.removeServer(serverName);
          } catch (error) {
            this.logger?.error(`Error closing MCP server`, {
              error,
              name: serverName,
            });
          }
        })
      );

      this.logger?.info(`All MCP servers closed`);
    } finally {
      this.removeExitSpoolSource();
    }
  }

  /**
   * Restart all running stdio servers so they re-spawn under the current
   * sandbox state. Remote (http/sse) servers are left running. The restarts
   * run in parallel, as {@link reloadServers} starts stdio servers, so the
   * operation fits the bound {@link startupSettlementBoundMs} promises.
   *
   * `onServerSettled`, if provided, is awaited once per server (as in
   * {@link reloadServers}) so callers can reconcile tool/error state; a failed
   * restart reports `success: false`. Returns the attempted server names.
   */
  async restartStdioServers(opts?: {
    onServerSettled?: McpReloadServerSettleCallback;
  }): Promise<string[]> {
    const onServerSettled = opts?.onServerSettled;
    const notifySettled = async (
      event: Parameters<McpReloadServerSettleCallback>[0]
    ): Promise<void> => {
      if (!onServerSettled) return;
      try {
        await onServerSettled(event);
      } catch (error) {
        this.logger?.error('onServerSettled callback threw', {
          error,
          name: event.serverName,
          phase: event.phase,
        });
      }
    };

    const stdioServerNames = Object.entries(this.servers)
      .filter(
        ([, { config }]) => config.type !== 'http' && config.type !== 'sse'
      )
      .map(([name]) => name);

    await Promise.all(
      stdioServerNames.map(async (name) => {
        try {
          await this.retryServer(name);
          await notifySettled({
            phase: 'start',
            serverName: name,
            success: true,
          });
        } catch (error) {
          this.logger?.warn(
            'Error restarting stdio MCP server after sandbox change',
            { error, name }
          );
          await notifySettled({
            phase: 'start',
            serverName: name,
            success: false,
            error: error instanceof Error ? error : new Error(String(error)),
          });
        }
      })
    );

    return stdioServerNames;
  }

  /**
   * Retry connecting to a specific MCP server.
   * Stops the server if it exists and restarts it.
   */
  async retryServer(name: string): Promise<void> {
    const config =
      this.userMcpConfigs[name] ?? this.systemMcpConfigs[name] ?? null;

    if (!config) {
      throw new MetaError('Server configuration not found', { name });
    }

    // Stop the server if it exists
    if (this.servers[name]) {
      this.teardownBoundMs = MCP_SERVER_TEARDOWN_BOUND_MS;
      this.logger?.info(`Stopping MCP server for retry: ${name}`);
      await this.removeServer(name);
    }

    // Restart the server
    this.logger?.info(`Restarting MCP server: ${name}`);
    await this.addServer(name, config);
  }

  async listToolsForServer(
    serverName: string,
    opts?: { includeDisabled?: boolean }
  ): Promise<McpToolListing> {
    return await withMcpRequestDeadline(
      { timeoutMs: getMcpListToolsTimeoutMs() },
      ({ signal }) => this.listServerTools(serverName, opts, signal, false)
    );
  }

  /**
   * A caller whose listing a newer one superseded follows the newer ones,
   * since a burst of list changes ends with a listing that is stored. The
   * caller's own listing is bounded by its request timeout, and `deadline`,
   * one tools-list timeout from the caller's start, bounds every listing it
   * follows, so the whole wait stays within that one timeout. A caller still
   * superseded at the deadline gets the newest stored list instead of its
   * own, or fails when the server has replaced that one too.
   */
  private async listServerTools(
    serverName: string,
    opts: { includeDisabled?: boolean } | undefined,
    deadline: AbortSignal,
    following: boolean
  ): Promise<McpToolListing> {
    if (!this.servers[serverName]) {
      const seed = this.seeds.get(serverName);
      if (!seed) {
        throw new MetaError('Server does not exist', { name: serverName });
      }
      return {
        tools: this.applyToolConfig(serverName, seed.tools, opts),
        seeded: true,
      };
    }

    let entry = this.toolsListCache.get(serverName);
    if (entry?.state === 'failed' && Date.now() >= entry.retryAt) {
      this.toolsListCache.delete(serverName);
      entry = undefined;
    }
    if (!entry) {
      const { config } = this.servers[serverName];
      const loadingEntry: Extract<ToolsListCacheEntry, { state: 'loading' }> = {
        state: 'loading',
        promise: this.requestToolsList(serverName),
      };
      this.toolsListCache.set(serverName, loadingEntry);
      // Transition exactly once when the fetch settles. Later callers only
      // read the resulting state, so polling cannot extend a failure TTL.
      // The identity guards keep a request from an old connection from
      // overwriting a newer entry after reconnect, in memory and on disk:
      // the current live list is the catalog of record, so a settled one is
      // persisted for the next start and a failed one withdraws it.
      void loadingEntry.promise.then(
        (list) => {
          if (this.toolsListCache.get(serverName) === loadingEntry) {
            this.toolsListCache.set(serverName, {
              state: 'ready',
              list,
            });
            this.settledTools.set(serverName, list);
            this.persistCatalog(serverName, config, list.tools);
          }
        },
        (error: unknown) => {
          if (this.toolsListCache.get(serverName) === loadingEntry) {
            this.toolsListCache.set(serverName, {
              state: 'failed',
              error,
              retryAt: Date.now() + MCP_TOOLS_LIST_FAILURE_TTL_MS,
            });
            this.discardCatalog(serverName, config);
          }
        }
      );
      entry = loadingEntry;
    }

    let tools: Tool[];
    switch (entry.state) {
      case 'loading': {
        const loadingEntry = entry;
        const outcome = loadingEntry.promise.then(
          (list) => ({ list }),
          (error: unknown) => ({ error })
        );
        const settled = following
          ? await settleUnlessAborted(outcome, deadline).catch(() => undefined)
          : await outcome;
        // The settle handler above stored this outcome unless a newer
        // listing (a list change, a reconnect) superseded it while it ran.
        // A superseded list is a catalog the server already replaced, and
        // returning it would let this caller register older tools over a
        // newer refresh.
        const current = this.toolsListCache.get(serverName);
        const stored =
          settled !== undefined &&
          ('list' in settled
            ? current?.state === 'ready' && current.list === settled.list
            : current?.state === 'failed' && current.error === settled.error);
        if (!settled || !stored) {
          if (!deadline.aborted) {
            return await this.listServerTools(serverName, opts, deadline, true);
          }
          // Every list a caller received was stored first, so the newest
          // stored one is never older than what any caller registered. With
          // no ready entry, the settled list is one the server has since
          // replaced; failing keeps a permission check from trusting its
          // annotations.
          const newest = current?.state === 'ready' ? current.list : undefined;
          if (!newest) {
            throw new MetaError(
              'MCP tools listing kept being superseded by newer listings',
              { name: serverName }
            );
          }
          tools = newest.tools;
          break;
        }
        if ('error' in settled) {
          throw settled.error;
        }
        tools = settled.list.tools;
        break;
      }
      case 'ready':
        tools = entry.list.tools;
        break;
      case 'failed':
        throw entry.error;
      default:
        return assertNever(entry);
    }

    return {
      tools: this.applyToolConfig(serverName, tools, opts),
      seeded: false,
    };
  }

  private applyToolConfig(
    serverName: string,
    tools: Tool[],
    opts?: { includeDisabled?: boolean }
  ): Tool[] {
    if (opts?.includeDisabled) {
      return tools;
    }

    const config =
      this.userMcpConfigs[serverName] ?? this.systemMcpConfigs[serverName];
    return tools.filter((tool) =>
      isMcpToolAllowedByConfig(serverName, tool.name, config)
    );
  }

  private async requestToolsList(serverName: string): Promise<McpToolList> {
    const { client, listenStream } = this.servers[serverName];
    let timeoutMs = getMcpListToolsTimeoutMs();
    if (listenStream && !listenStream.live) {
      // A list taken before the stream is acknowledged can miss a change
      // announced in between, so the first listing waits for it, but for
      // at most half the listing timeout so the request keeps the rest.
      const waitStartedAt = performance.now();
      await withMcpRequestDeadline(
        { timeoutMs: Math.floor(timeoutMs / 2) },
        ({ signal }) => settleUnlessAborted(listenStream.firstAttempt, signal)
      ).catch(() => {});
      timeoutMs = Math.max(
        1,
        Math.floor(timeoutMs - (performance.now() - waitStartedAt))
      );
      if (!listenStream.live) {
        this.listedWithoutStream.add(client);
      }
    }
    const list = await requestMcpToolList(client, { serverName, timeoutMs });
    // A strict listing that succeeds skips nothing.
    this.logInvalidToolsTransition(serverName, list.skipped ?? []);
    this.logUncompilableOutputSchemasTransition(
      serverName,
      list.uncompilableOutputSchemas
    );
    return list;
  }

  /** Whether `names` differ from the `kind` set last seen for the server. */
  private toolSetChanged(
    serverName: string,
    kind: 'skipped' | 'uncompilable',
    names: string[]
  ): boolean {
    const fingerprint = [...names].sort().join(',');
    const previous = this.invalidToolsFingerprints.get(serverName) ?? {
      skipped: '',
      uncompilable: '',
    };
    if (previous[kind] === fingerprint) {
      return false;
    }
    this.invalidToolsFingerprints.set(serverName, {
      ...previous,
      [kind]: fingerprint,
    });
    return true;
  }

  private logUncompilableOutputSchemasTransition(
    serverName: string,
    toolNames: string[]
  ): void {
    if (!this.toolSetChanged(serverName, 'uncompilable', toolNames)) {
      return;
    }
    if (toolNames.length === 0) {
      this.logger?.info(
        'MCP server no longer returns tools whose output schema cannot compile',
        { name: serverName }
      );
      return;
    }
    this.logger?.warn(
      'MCP server returned tools whose output schema cannot compile; their output is not validated',
      {
        name: serverName,
        count: toolNames.length,
        toolNames: toolNames.slice(0, MAX_SKIPPED_TOOL_SAMPLES),
      }
    );
  }

  /**
   * The definition a call to `toolName` on `client` carries, from the
   * server's last listed tools (see {@link McpToolList.callDefinitions}).
   * The hub's list is the only source of a call's output validation and
   * header mirroring, so a call validates against the catalog the hub
   * serves, and a call during a reload keeps the validation it had. A list
   * from an earlier connection is ignored: its definitions were derived for
   * that connection's era. Undefined when nothing is listed on this
   * connection yet, or the list has no such tool; the SDK then calls
   * without a definition.
   */
  private callDefinitionFor(
    serverName: string,
    client: Client,
    toolName: string
  ): Tool | undefined {
    const list = this.settledTools.get(serverName);
    return list?.client === client
      ? list.callDefinitions.get(toolName)
      : undefined;
  }

  /**
   * The definition a call to `toolName` on `client` carries. A 2026-07-28
   * call never goes out without the hub's: the SDK would otherwise mirror
   * headers and recover from `HeaderMismatch` by re-sending the call from its
   * own listing, which can repeat work. When the connection has listed
   * nothing yet (a seeded server's first call, or one right after a
   * reconnect) the call first joins the listing under its own deadline, and
   * it fails before anything is sent when that listing fails or leaves no
   * definition for the tool on this connection.
   */
  private async awaitCallDefinition(
    serverName: string,
    client: Client,
    toolName: string,
    signal: AbortSignal
  ): Promise<Tool | undefined> {
    if (client.getProtocolEra() !== 'modern') {
      return this.callDefinitionFor(serverName, client, toolName);
    }
    if (this.settledTools.get(serverName)?.client !== client) {
      await settleUnlessAborted(this.listToolsForServer(serverName), signal);
    }
    const definition = this.callDefinitionFor(serverName, client, toolName);
    if (!definition) {
      throw new MetaError(
        'The MCP server has not listed this tool on its current connection',
        { name: serverName, toolName }
      );
    }
    return definition;
  }

  /**
   * Lists the server's tools again after a call failed with
   * `HeaderMismatch`, so the catalog and the next call carry the server's
   * current definitions. The refresh stays inside the failed call's deadline;
   * a listing that fails is logged by the catalog refresh, and the call
   * still fails with its own error.
   */
  private async refreshToolsAfterHeaderMismatch(
    serverName: string,
    signal: AbortSignal
  ): Promise<void> {
    this.handleToolsListChanged(serverName).catch((error: unknown) => {
      this.logger?.warn('Failed to refresh MCP tools after a header mismatch', {
        name: serverName,
        cause: error,
      });
    });
    try {
      await settleUnlessAborted(this.listToolsForServer(serverName), signal);
    } catch (error) {
      if (signal.aborted) {
        throw error;
      }
    }
  }

  /**
   * Invalid tools are server state, not events: logging per occurrence would
   * re-emit identical warnings on every refresh and let a misbehaving server
   * amplify log volume with a huge tools array. Emit one bounded summary when
   * the skipped set changes, and one info line when it clears.
   */
  private logInvalidToolsTransition(
    serverName: string,
    skipped: { name: string; issuePaths: string }[]
  ): void {
    if (
      !this.toolSetChanged(
        serverName,
        'skipped',
        skipped.map((tool) => tool.name)
      )
    ) {
      return;
    }

    if (skipped.length === 0) {
      this.logger?.info(
        'MCP server no longer returns tools that fail schema validation',
        { name: serverName }
      );
      return;
    }

    this.logger?.warn('Skipping MCP tools that failed schema validation', {
      name: serverName,
      count: skipped.length,
      toolNames: skipped
        .slice(0, MAX_SKIPPED_TOOL_SAMPLES)
        .map((tool) => tool.name),
      paths: skipped
        .slice(0, MAX_SKIPPED_TOOL_SAMPLES)
        .map((tool) => tool.issuePaths),
    });
  }

  async listAllTools({
    onListFailure,
    ...opts
  }: {
    includeDisabled?: boolean;
    /** Receives each failed server's listing error; failures are otherwise only logged. */
    onListFailure?: (serverName: string, error: unknown) => void;
  } = {}): Promise<Record<string, McpToolListing>> {
    const serverNames = [
      ...new Set([...Object.keys(this.servers), ...this.seeds.keys()]),
    ];
    const results = await Promise.allSettled(
      serverNames.map((serverName) => this.listToolsForServer(serverName, opts))
    );

    const listingsByServer: Record<string, McpToolListing> =
      createNullPrototypeRecord();
    results.forEach((result, index) => {
      const serverName = serverNames[index];
      if (result.status === 'fulfilled') {
        listingsByServer[serverName] = result.value;
      } else {
        const config =
          this.userMcpConfigs[serverName] ?? this.systemMcpConfigs[serverName];
        this.logger?.error('Failed to list tools for MCP server', {
          name: serverName,
          ...(config ? describeServerConfig(config) : {}),
          error: result.reason,
        });
        onListFailure?.(serverName, result.reason);
      }
    });

    return listingsByServer;
  }

  /** Fetch the list of resources for a specific server. */
  async listResourcesForServer(
    serverName: string,
    assemblySessionId?: string
  ): Promise<Resource[]> {
    if (!this.servers[serverName]) {
      throw new MetaError('Server does not exist', { name: serverName });
    }
    const { client } = this.servers[serverName];
    // One request, as the 2025 client sent it, whatever the server's
    // advertised capabilities or pagination.
    const result = await client.request({
      method: 'resources/list',
      params: { _meta: { assemblySessionId } },
    });
    if (!result.resources) {
      throw new MetaError('Server did not return resources', {
        name: serverName,
      });
    }

    const resourcesByUri = createNullPrototypeRecord<Resource>();
    for (const resource of result.resources) {
      resourcesByUri[resource.uri] = resource;
    }
    // A late answer from a replaced connection must not overwrite the list
    // its successor tracks.
    if (this.servers[serverName]?.client === client) {
      this.availableResources[serverName] = resourcesByUri;
    }
    return result.resources;
  }

  async listAllResources(
    assemblySessionId?: string,
    servers?: string[]
  ): Promise<Record<string, Resource[]>> {
    const serversToQuery = servers || Object.keys(this.servers);
    serversToQuery.forEach((serverName) => {
      if (!this.servers[serverName]) {
        throw new MetaError('Server  does not exist', { name: serverName });
      }
    });
    const resourcesByServer = createNullPrototypeRecord<Resource[]>();
    const serverResources = await Promise.all(
      serversToQuery.map(
        async (serverName) =>
          [
            serverName,
            await this.listResourcesForServer(serverName, assemblySessionId),
          ] as const
      )
    );
    for (const [serverName, resources] of serverResources) {
      resourcesByServer[serverName] = resources;
    }
    return resourcesByServer;
  }

  async listResourceTemplatesForServer(
    serverName: string
  ): Promise<ResourceTemplate[]> {
    if (!this.servers[serverName]) {
      throw new MetaError('Server  does not exist', { name: serverName });
    }
    const result = await this.servers[serverName].client.request({
      method: 'resources/templates/list',
    });
    if (!result.resourceTemplates) {
      throw new MetaError('Server  did not return resource templates', {
        name: serverName,
      });
    }
    return result.resourceTemplates;
  }

  async listAllResourceTemplates(): Promise<
    Record<string, ResourceTemplate[]>
  > {
    const templatesByServer = createNullPrototypeRecord<ResourceTemplate[]>();
    const serverTemplates = await Promise.all(
      Object.keys(this.servers).map(
        async (name) =>
          [name, await this.listResourceTemplatesForServer(name)] as const
      )
    );
    for (const [serverName, templates] of serverTemplates) {
      templatesByServer[serverName] = templates;
    }
    return templatesByServer;
  }

  /**
   * Return the content of the resource with an exact match for the given URI.
   */
  async readResource(
    serverName: string,
    resourceUri: string,
    { signal }: { signal?: AbortSignal } = {}
  ): Promise<TextResourceContents | BlobResourceContents> {
    if (!this.servers[serverName]) {
      throw new MetaError('Server  does not exist', { name: serverName });
    }

    // TODO: try/catch the MCP error -32603: Invalid URL if the resource doesn't exist
    const { client } = this.servers[serverName];
    // A 2025 read is one request under the SDK default; `input_required`
    // continuations share that single budget instead of each getting it.
    const result = await withMcpRequestDeadline(
      {
        timeoutMs: DEFAULT_REQUEST_TIMEOUT_MSEC,
        signal,
        mapError: (error) =>
          toMcpInputRequiredError(error, serverName, 'resources/read') ?? error,
      },
      (request) =>
        client.readResource(
          { uri: resourceUri },
          // Always read live: a resource update must observe new contents,
          // and a cached body must never cross principals.
          { cacheMode: 'bypass', ...request }
        )
    );
    if (!result.contents || result.contents.length === 0) {
      throw new MetaError('Server did not return resource contents', {
        name: serverName,
      });
    }
    if (result.contents.length > 1) {
      throw new MetaError('Server returned multiple resources:', {
        name: serverName,
        paths: result.contents.map((content) => content.uri),
      });
    }

    return result.contents[0];
  }

  async callTool(
    serverName: string,
    toolName: string,
    args: Record<string, unknown>,
    assemblySessionId: string = 'unknown-session',
    caller: CallToolCaller = CallToolCaller.AGENT,
    signal: AbortSignal | undefined = undefined
  ): Promise<CallToolResult> {
    let server = this.servers[serverName];
    if (!server) {
      // A seeded server's tools are callable before it connects: the call
      // joins the connection, whose own timeout bounds the wait, and fails
      // with the connection's error if that never comes.
      const pending = this.pendingConnections.get(serverName);
      if (!pending) {
        throw new MetaError('Server does not exist', { name: serverName });
      }
      await settleUnlessAborted(pending.resolvers.promise, signal);
      server = this.servers[serverName];
      if (!server) {
        throw new MetaError('Server does not exist', { name: serverName });
      }
    }

    const isRemoteServer =
      server.config.type === 'http' || server.config.type === 'sse';
    const timeout = server.config.timeout ?? MCP_CALL_TOOL_TIMEOUT_MS;
    const { client } = server;
    let dispatched = false;
    let sentWhileAttached = false;
    let budget: AbortSignal | undefined;
    const callWith = (
      toolDefinition: Tool | undefined,
      request: McpDeadlineRequestOptions
    ) => {
      dispatched = true;
      sentWhileAttached ||= client.transport !== undefined;
      return client.callTool(
        {
          name: toolName,
          arguments: args,
          _meta: { assemblySessionId, caller },
        },
        { ...request, ...(toolDefinition ? { toolDefinition } : {}) }
      );
    };
    const toCallError = (error: unknown): unknown => {
      const inputRequiredError = toMcpInputRequiredError(
        error,
        serverName,
        'tools/call'
      );
      if (inputRequiredError) {
        return inputRequiredError;
      }
      if (isRemoteServer) {
        const message = error instanceof Error ? error.message : String(error);
        if (isLikelyMcpToolCallAuthFailure(message)) {
          this.notifyToolCallAuthFailureInBackground(serverName);
        }
        return error;
      }
      const phase = classifyClosedStdioTransport(error, {
        attached: server.client.transport !== undefined,
        sentWhileAttached,
      });
      if (!phase) {
        return error;
      }
      if (!dispatched) {
        // tools/call never went out, so a call whose connection is gone was
        // not sent, whichever error its listing failed with first. One out
        // of time keeps its own error, so it is not re-issued.
        return budget?.aborted
          ? error
          : new McpStdioTransportClosedError(
              serverName,
              toolName,
              ClosedStdioTransportPhase.NotSent,
              error
            );
      }
      return new McpStdioTransportClosedError(
        serverName,
        toolName,
        phase,
        error
      );
    };
    // `input_required` continuations each get `timeout`; the whole call
    // keeps the single budget it always had, which also covers the listing
    // a call joins and the tools/list refresh after a `HeaderMismatch`.
    const result = await withMcpRequestDeadline(
      { timeoutMs: timeout, signal, mapError: toCallError },
      async (request) => {
        budget = request.signal;
        const toolDefinition = await this.awaitCallDefinition(
          serverName,
          client,
          toolName,
          request.signal
        );
        try {
          return await callWith(toolDefinition, request);
        } catch (error) {
          // The spec says a client SHOULD list tools again and retry the
          // original request. The SDK runs `input_required` legs inside this
          // one call, so a mismatch on a later leg looks the same as one on
          // the first, and re-sending would run the first leg's work again.
          // The hub refreshes and fails the call instead.
          if (
            toolDefinition &&
            client.getProtocolEra() === 'modern' &&
            error instanceof ProtocolError &&
            error.code === MCP_HEADER_MISMATCH_ERROR_CODE
          ) {
            await this.refreshToolsAfterHeaderMismatch(
              serverName,
              request.signal
            );
          }
          throw error;
        }
      }
    );

    const parseResult = CallToolResultSchema.safeParse(result);
    if (!parseResult.success) {
      throw new MetaError('Invalid CallToolResult', {
        name: serverName,
        errorMessage: JSON.stringify(parseResult.error.issues),
      });
    }

    if (
      isRemoteServer &&
      parseResult.data.isError === true &&
      parseResult.data.content.some(
        (content) =>
          content.type === 'text' &&
          isLikelyMcpToolCallAuthFailure(content.text)
      )
    ) {
      this.notifyToolCallAuthFailureInBackground(serverName);
    }

    return parseResult.data;
  }

  private notifyToolCallAuthFailureInBackground(serverName: string): void {
    if (!this.onToolCallAuthFailure) {
      return;
    }

    try {
      void Promise.resolve(this.onToolCallAuthFailure({ serverName })).catch(
        (error) => {
          this.logger?.warn('MCP tool-call auth failure handler rejected', {
            name: serverName,
            error,
          });
        }
      );
    } catch (error) {
      this.logger?.warn('MCP tool-call auth failure handler threw', {
        name: serverName,
        error,
      });
    }
  }

  public async notify(clients: string[], notification: MCPServerNotification) {
    await Promise.all(
      clients.map(async (clientId) => {
        if (clientId in this.clientNotifiers) {
          const notifier = this.clientNotifiers[clientId];
          await notifier(notification);
        } else {
          this.logger?.warn(`[notify] no notifier registered for client`, {
            clientId,
          });
        }
      })
    );
  }

  public async notifyAll(notification: MCPServerNotification) {
    await this.notify(Object.keys(this.clientNotifiers), notification);
  }

  // ============================================================================
  // Private methods
  // ============================================================================
  private async subscribeToServerResource(serverName: string, uri: string) {
    const server = this.servers[serverName];
    if (!server) {
      throw new MetaError('Server does not exist', { name: serverName });
    }

    // `resources/subscribe` exists only in the 2025 revision, and Droid
    // does not listen for resource updates on 2026-07-28 connections.
    if (server.client.getProtocolEra() === 'modern') {
      throw new MetaError(
        'Resource subscriptions are not supported on 2026-07-28 MCP connections',
        { name: serverName }
      );
    }
    await server.client.subscribeResource({ uri });
  }

  /**
   * Unsubscribe from a server resource when no clients are subscribed to it anymore
   */
  private async unsubscribeFromServerResource(serverName: string, uri: string) {
    const server = this.servers[serverName];
    if (!server) {
      this.logger?.warn(
        `Cannot unsubscribe: Server ${serverName} does not exist`
      );
      return;
    }

    // A 2026-07-28 connection never subscribed, so there is nothing to undo.
    if (server.client.getProtocolEra() === 'modern') {
      return;
    }
    await server.client.unsubscribeResource({ uri });
    this.logger?.info(
      `Unsubscribed from resource ${uri} on server ${serverName}`
    );
  }

  /**
   * When we receive a resource update notification from an MCP server, fetch the new contents
   * and forward the update to all clients subscribed to this resource.
   */
  private async handleResourceUpdate(serverName: string, uri: string) {
    // Get all clients subscribed to this resource
    const subscribedClients = Array.from(
      this.clientResourceSubscriptions[serverName]?.[uri] || []
    );

    if (!subscribedClients || subscribedClients.length === 0) {
      return;
    }

    const client = this.servers[serverName]?.client;
    const resourceContent = await this.readResource(serverName, uri, {
      signal: this.shutdownController.signal,
    });
    if (this.servers[serverName]?.client !== client) {
      return;
    }
    this.logger?.info(`successfully read updated resource`, {
      name: serverName,
    });

    const resource = this.availableResources[serverName]?.[uri];

    const resourceChangeData: ResourceChange = {
      type: 'upsert',
      resource: {
        server: serverName,
        uri,
        name: resource.name,
        title: resource.title,
        description: resource.description,
        icons: resource.icons,
        mimeType: resourceContent.mimeType ?? 'text/plain',
        content: isTextResourceContents(resourceContent)
          ? resourceContent.text
          : resourceContent.blob,
      },
    };

    await this.notify(subscribedClients, {
      method: MCPNotificationMethods.ResourceChange,
      params: resourceChangeData,
    });
  }

  /**
   * When we receive a resource list changed notification from an MCP server, fetch the new list of
   * resources and determine which resources have been added or removed. Broadcast these updates to
   * all clients, regardless of subscription status.
   */
  private async handleResourceListChanged(
    serverName: string,
    assemblySessionId?: string
  ) {
    const logger = this.logger?.child({
      name: serverName,
      sessionId: assemblySessionId,
    });

    const client = this.servers[serverName]?.client;
    // Copy the old list of resources so we can compare it to the new list
    const oldResources = { ...this.availableResources[serverName] };
    const newResources = Object.fromEntries(
      (await this.listResourcesForServer(serverName, assemblySessionId)).map(
        (r) => [r.uri, r]
      )
    );
    // Changes seen on a connection that has since been replaced are stale.
    // Every forwarding job starts synchronously after this check, so only an
    // added resource's read can outlive it.
    if (this.servers[serverName]?.client !== client) {
      return;
    }

    const oldResourceUris = new Set(Object.keys(oldResources));
    const newResourceUris = new Set(Object.keys(newResources));

    // First send 'delete' notifications for any deleted resources
    const deletedResourceUris = oldResourceUris.difference(newResourceUris);
    logger?.info('[handleResourceListChanged] detected deleted resources', {
      count: deletedResourceUris.size,
    });

    // If we received an assemblySessionId, only notify the client for that
    // session. Contents are read only for a change some client will receive.
    let recipients = Object.keys(this.clientNotifiers);
    if (assemblySessionId) {
      recipients =
        assemblySessionId in this.clientNotifiers ? [assemblySessionId] : [];
      if (recipients.length === 0) {
        logger?.warn(
          `[handleResourceListChanged] no notifier registered for client`
        );
      }
    }

    const forward = async (
      change: ResourceChange['type'],
      jobs: Array<() => Promise<void>>
    ) => {
      const outcomes = await Promise.allSettled(jobs.map((job) => job()));
      const failures = outcomes.filter(
        (outcome) => outcome.status === 'rejected'
      );
      for (const { reason } of failures) {
        // Server errors can quote the resource URI, so only the error type
        // is logged.
        logger?.warn(
          '[handleResourceListChanged] failed to forward a resource change',
          {
            reason: change,
            errorName: reason instanceof Error ? reason.name : typeof reason,
          }
        );
      }
      if (failures.length > 0) {
        logger?.warn(
          '[handleResourceListChanged] some resource changes were not forwarded',
          {
            reason: change,
            errorCount: failures.length,
            totalCount: jobs.length,
          }
        );
      }
    };

    // Next, fetch the contents for any new resources and send 'upsert' notifications
    const addedResourceUris = newResourceUris.difference(oldResourceUris);
    logger?.info('[handleResourceListChanged] detected added resources', {
      count: addedResourceUris.size,
    });

    // Deletes and upserts stay independent, so a slow notifier on one does
    // not hold back the other.
    await Promise.all([
      forward(
        'delete',
        recipients.length === 0
          ? []
          : Array.from(deletedResourceUris, (uri) => async () => {
              const r = oldResources[uri];
              await this.notify(recipients, {
                method: MCPNotificationMethods.ResourceChange,
                params: {
                  type: 'delete',
                  resource: { server: serverName, uri: r.uri, name: r.name },
                },
              });
            })
      ).then(() =>
        logger?.info(
          `[handleResourceListChanged] notified clients of deleted resources`
        )
      ),
      forward(
        'upsert',
        recipients.length === 0
          ? []
          : Array.from(addedResourceUris, (uri) => async () => {
              const r = newResources[uri];
              const resourceContent = await this.readResource(
                serverName,
                r.uri,
                { signal: this.shutdownController.signal }
              );
              if (this.servers[serverName]?.client !== client) {
                return;
              }
              await this.notify(recipients, {
                method: MCPNotificationMethods.ResourceChange,
                params: {
                  type: 'upsert',
                  resource: {
                    server: serverName,
                    uri: r.uri,
                    name: r.name,
                    title: r.title,
                    description: r.description,
                    icons: r.icons,
                    mimeType: resourceContent.mimeType ?? 'text/plain',
                    content: isTextResourceContents(resourceContent)
                      ? resourceContent.text
                      : resourceContent.blob,
                  },
                },
              });
            })
      ).then(() =>
        logger?.info(
          `[handleResourceListChanged] notified clients of added resources`
        )
      ),
    ]);
  }
}
