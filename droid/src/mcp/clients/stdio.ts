import {
  getDefaultEnvironment,
  StdioClientTransport,
  type StdioServerParameters,
} from '@modelcontextprotocol/client/stdio';

import { MetaError } from '@factory/logging/errors';
import { wrapWorkloadCommand } from '@factory/runtime/shell';

import {
  classifyEraFailure,
  connectWithProtocolEra,
} from '@/mcp/clients/protocolEraConnect';
import {
  connectClientWithTimeout,
  createMcpClient,
  isMcpServerConnectTimeoutError,
  McpConnectBudget,
  mcpProtocolProbeTimeoutMs,
  registerMcpLoggingHandler,
} from '@/mcp/clients/shared';
import {
  MCP_STDIO_SERVER_CONNECT_TIMEOUT_MS,
  McpEraPlans,
} from '@/mcp/constants';
import {
  McpEraEvidence,
  McpEraNegotiation,
  McpProbeTransport,
  McpStdioProcessRole,
} from '@/mcp/enums';
import { ILogger } from '@/mcp/types';
import type {
  McpEraConnection,
  McpEraPlan,
  McpProtocolEraContext,
  McpStdioProcessHandle,
  McpStdioProcessStartedCallback,
} from '@/mcp/types';
import { mcpCommandBasename } from '@/mcp/utils';

import type {
  Client,
  Implementation,
  PriorDiscovery,
} from '@modelcontextprotocol/client';

interface StdioServerArgs {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Stable transport fingerprint for telemetry (see mcpServerIdentity). */
  serverIdentity?: string;
  /**
   * Configured `connectTimeout` (mcp.json): the relative connect budget.
   * See McpConnectBudget and mcpProtocolProbeTimeoutMs for when a probe
   * runs before it and how a caller `deadline` replaces it.
   */
  connectTimeoutMs?: number;
  onProcessStarted?: McpStdioProcessStartedCallback;
}

/**
 * Reports its child's PID as soon as it is spawned and runs the caller's
 * release before any close of a child that never finished connecting, since
 * the SDK closes a transport whose negotiation failed before rethrowing.
 * Being a subclass also makes the SDK probe on this connection itself
 * instead of on a sibling process it spawns out of sight.
 */
class ReportingStdioTransport extends StdioClientTransport {
  private handle: McpStdioProcessHandle | undefined;

  private closing: Promise<void> | undefined;

  private spawned = false;

  private exitedBeforeClose = false;

  constructor(
    parameters: StdioServerParameters,
    private readonly onSpawned:
      | ((pid: number) => McpStdioProcessHandle | void)
      | undefined,
    private readonly logger: ILogger | undefined,
    private readonly serverName: string
  ) {
    // The 2025 client read messages of any size; the SDK's default cap would
    // close the connection on a large tool result and restart the server.
    super({ ...parameters, maxBufferSize: Number.POSITIVE_INFINITY });
  }

  override async start(): Promise<void> {
    const startup = super.start();
    try {
      if (this.pid !== null) {
        this.spawned = true;
        this.handle = this.onSpawned?.(this.pid) ?? undefined;
      }
    } finally {
      await startup;
    }
  }

  /**
   * Idempotent: the SDK, the connect timeout, and the client all close an
   * abandoned connect, and each must await the same exit.
   */
  override close(): Promise<void> {
    if (!this.closing) {
      this.exitedBeforeClose = this.spawned && this.pid === null;
      this.closing = this.releaseProcess().then(() => super.close());
    }
    return this.closing;
  }

  /** Whether the child exited on its own, before any close began. */
  get exitedUnprompted(): boolean {
    return this.closing
      ? this.exitedBeforeClose
      : this.spawned && this.pid === null;
  }

  /** A connected child's close belongs to the caller, without a release. */
  keepConnected(): void {
    const keep = this.handle?.keep;
    this.handle = undefined;
    keep?.();
  }

  private async releaseProcess(): Promise<void> {
    const release = this.handle?.release;
    this.handle = undefined;
    if (!release) return;
    try {
      await release();
    } catch (error) {
      this.logger?.warn('MCP stdio process release failed before close', {
        name: this.serverName,
        cause: error,
      });
    }
  }

  /** Closes the client and the transport, releasing the child first. */
  async teardown(client: Client): Promise<void> {
    await Promise.allSettled([this.close(), client.close()]);
  }
}

function reportAs(
  onProcessStarted: McpStdioProcessStartedCallback | undefined,
  role: McpStdioProcessRole
) {
  return onProcessStarted && ((pid: number) => onProcessStarted(pid, role));
}

interface StdioSession {
  client: Client;
  transport: ReportingStdioTransport;
}

/**
 * Settles a stdio server's era on a child of its own, with a production
 * client pinned to the 2026-07-28 revision. A server that negotiates it is
 * connected, so that client and child become the session. Otherwise the
 * child is released and closed here and the session connects as legacy. In
 * pin mode the SDK reports a reply, its own probe timeout, and a child that
 * exited alike, so that verdict is conclusive only when the probe ended
 * before its window ran out and with the child still running: silence and
 * an exit without a reply prove no era.
 */
async function probeStdioEra({
  spawnTransport,
  serverName,
  clientInfo,
  probeTimeoutMs,
  signal,
}: {
  spawnTransport: (role: McpStdioProcessRole) => ReportingStdioTransport;
  serverName: string;
  clientInfo?: Implementation;
  probeTimeoutMs: number;
  signal?: AbortSignal;
}): Promise<
  | { session: StdioSession; conclusive?: undefined }
  | { session?: undefined; conclusive: boolean }
> {
  const transport = spawnTransport(McpStdioProcessRole.Probe);
  const startedAt = performance.now();
  const client = createMcpClient({
    clientInfo,
    plan: { ...McpEraPlans.probe, negotiation: McpEraNegotiation.Pinned },
    probeTimeoutMs,
  });
  let adopted = false;
  try {
    await connectClientWithTimeout({
      client,
      transport,
      serverName,
      timeoutMs: probeTimeoutMs,
      signal,
    });
    signal?.throwIfAborted();
    adopted = true;
    return { session: { client, transport } };
  } catch (error) {
    // Measured before teardown, which waits for the child to exit.
    const timedOut =
      isMcpServerConnectTimeoutError(error) ||
      performance.now() - startedAt >= probeTimeoutMs;
    // A probe child reaped by a cancelled caller looks like a 2025 server
    // that exited on the probe; cancellation must win.
    signal?.throwIfAborted();
    if (
      classifyEraFailure(error, {
        transport: McpProbeTransport.Stdio,
        negotiation: McpEraNegotiation.Pinned,
      }) === McpEraEvidence.LegacyFallback
    ) {
      return { conclusive: !timedOut && !transport.exitedUnprompted };
    }
    throw error;
  } finally {
    if (!adopted) await transport.teardown(client);
  }
}

async function connectStdioClient({
  serverArgs,
  logger,
  clientInfo,
  plan,
  budget,
  signal,
}: {
  serverArgs: StdioServerArgs;
  logger?: ILogger;
  clientInfo?: Implementation;
  plan: McpEraPlan;
  budget: McpConnectBudget;
  signal?: AbortSignal;
}): Promise<McpEraConnection & { transport: StdioClientTransport }> {
  const {
    name: serverName,
    command,
    args,
    env,
    cwd,
    serverIdentity,
    onProcessStarted,
  } = serverArgs;
  // Absolute command paths embed usernames/home dirs; telemetry gets the
  // executable basename only.
  const commandBasename = mcpCommandBasename(command);
  try {
    signal?.throwIfAborted();
    const parameters: StdioServerParameters = {
      ...wrapWorkloadCommand(command, args, {
        cwd,
        // The SDK spawns with this environment, so the executable preflight
        // searches the PATH the child gets.
        env: { ...getDefaultEnvironment(), ...env },
      }),
      env,
      ...(cwd ? { cwd } : {}),
      stderr: 'ignore', // Direct output from the MCP servers isn't very useful/actionable currently.
    };

    // The handlers go on before the client connects, which chains them; a
    // probe child may become the session.
    const spawnTransport = (role: McpStdioProcessRole) => {
      const transport = new ReportingStdioTransport(
        parameters,
        reportAs(onProcessStarted, role),
        logger,
        serverName
      );

      transport.onerror = (error: Error) => {
        logger?.warn(`Error in MCP server`, {
          name: serverName,
          type: 'stdio',
          command: commandBasename,
          serverIdentity,
          cause: error,
        });
      };

      transport.onmessage = (message) => {
        logger?.debug(`Received message from MCP server`, {
          name: serverName,
          method: 'method' in message ? message.method : undefined,
        });
      };

      transport.onclose = () => {
        logger?.info(`MCP server closed`, {
          name: serverName,
          type: 'stdio',
          command: commandBasename,
          serverIdentity,
        });
      };
      return transport;
    };

    // The probe only peeks at the connect budget: the session and any retry
    // or rescue share the whole timeout after it, and a caller deadline
    // bounds the probe as well.
    const probed =
      plan.negotiation === McpEraNegotiation.Auto
        ? await probeStdioEra({
            spawnTransport,
            serverName,
            clientInfo,
            probeTimeoutMs: mcpProtocolProbeTimeoutMs(
              McpProbeTransport.Stdio,
              budget.peekRequiredMs()
            ),
            signal,
          })
        : undefined;
    let session = probed?.session;
    if (!session) {
      signal?.throwIfAborted();
      const timeoutMs = budget.claimRemainingMs();
      const transport = spawnTransport(McpStdioProcessRole.Session);
      // The session probes only when pinned (a rescue, in place on a child
      // that may still be starting), so its probe gets the whole remaining
      // budget.
      const client = createMcpClient({
        clientInfo,
        plan,
        probeTimeoutMs: timeoutMs,
      });
      const prior: PriorDiscovery | undefined = probed
        ? { kind: 'legacy' }
        : undefined;
      try {
        await connectClientWithTimeout({
          client,
          transport,
          serverName,
          timeoutMs,
          signal,
          ...(prior ? { connectOptions: { prior } } : {}),
        });
      } catch (error) {
        // Wait for the child to exit, so a retry never overlaps it.
        await transport.teardown(client);
        throw error;
      }
      session = { client, transport };
    }
    session.transport.keepConnected();

    registerMcpLoggingHandler(session.client, logger, serverName);

    return probed?.conclusive === false
      ? { ...session, eraInconclusive: true }
      : session;
  } catch (error) {
    if (isMcpServerConnectTimeoutError(error) || signal?.aborted) {
      throw error;
    }

    throw new MetaError('Failed to connect to MCP server', {
      name: serverName,
      type: 'stdio',
      command: commandBasename,
      serverIdentity,
      cause: error,
    });
  }
}

export async function initializeStdioClient({
  serverArgs,
  logger,
  clientInfo,
  protocolEra,
  eraNegotiation,
  signal,
  deadline,
}: {
  serverArgs: StdioServerArgs;
  logger?: ILogger;
  clientInfo?: Implementation;
  /** Where this server's era verdict is cached; omitted means always probe. */
  protocolEra?: McpProtocolEraContext;
  /** Whether this attempt may negotiate the 2026-07-28 revision. */
  eraNegotiation: boolean;
  /** Abandons the connect; no process is spawned once it aborts. */
  signal?: AbortSignal;
  /**
   * Epoch ms by which the connect, probes included, must finish; replaces
   * the connect timeout.
   */
  deadline?: number;
}): Promise<{
  client: Client;
  transport: StdioClientTransport;
}> {
  const timeoutMs =
    serverArgs.connectTimeoutMs ?? MCP_STDIO_SERVER_CONNECT_TIMEOUT_MS;
  // One budget after the probe's grace: session, and any retry or rescue,
  // all fit in the connect timeout. A caller's deadline includes the probe.
  const budget = new McpConnectBudget(serverArgs.name, timeoutMs, deadline);
  const { client, transport } = await connectWithProtocolEra({
    serverName: serverArgs.name,
    logger,
    protocolEra,
    transport: McpProbeTransport.Stdio,
    eraNegotiation,
    budget,
    signal,
    connect: (plan) =>
      connectStdioClient({
        serverArgs,
        logger,
        clientInfo,
        plan,
        budget,
        signal,
      }),
  });
  return { client, transport };
}
