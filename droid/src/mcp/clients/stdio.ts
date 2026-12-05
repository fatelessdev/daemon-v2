import {
  ReadBuffer,
  SdkError,
  SdkErrorCode,
  serializeMessage,
} from '@modelcontextprotocol/client';
import { getDefaultEnvironment } from '@modelcontextprotocol/client/stdio';

import { MetaError } from '@factory/logging/errors';
import { findErrorCause, toError } from '@factory/utils/errors';

import type { McpClient } from '@/mcp/clients/McpClient';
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
import { spawnStdioFamily } from '@/mcp/clients/stdioFamily';
import {
  MCP_SERVER_TEARDOWN_BOUND_MS,
  MCP_STDIO_SERVER_CONNECT_TIMEOUT_MS,
  McpEraPlans,
} from '@/mcp/constants';
import {
  McpEraEvidence,
  McpEraNegotiation,
  McpProbeTransport,
  McpStdioStartupFailureReason,
} from '@/mcp/enums';
import { ILogger } from '@/mcp/types';
import type {
  McpEraConnection,
  McpEraPlan,
  McpProtocolEraContext,
  StdioFamily,
  StdioFamilySpec,
} from '@/mcp/types';
import { mcpCommandBasename } from '@/mcp/utils';
import { ProcessSource } from '@/services/enums';
import { processTracker } from '@/services/ProcessTracker';
import { readProcessStartToken } from '@/utils/processTable';

import type {
  Implementation,
  JSONRPCMessage,
  PriorDiscovery,
  Transport,
} from '@modelcontextprotocol/client';

interface StdioServerArgs {
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
  /** Original configured command when `command` is a host launcher wrapper. */
  targetCommand?: string;
  /** Stable transport fingerprint for telemetry (see mcpServerIdentity). */
  serverIdentity?: string;
  /**
   * Configured `connectTimeout` (mcp.json): the relative connect budget.
   * See McpConnectBudget and mcpProtocolProbeTimeoutMs for when a probe
   * runs before it and how a caller `deadline` replaces it.
   */
  connectTimeoutMs?: number;
}

/**
 * Speaks MCP over a stdio server family's stdin and stdout. Closing releases
 * the family before anything is awaited, so a caller that stops waiting
 * cannot leak it; the close then waits, bounded, for the root to exit so a
 * replacement never overlaps it. Defining no `_dispose` keeps the SDK's era
 * probe on this connection instead of a sibling process it spawns itself.
 */
export class McpStdioTransport implements Transport {
  onclose?: Transport['onclose'];

  onerror?: Transport['onerror'];

  onmessage?: Transport['onmessage'];

  /** With `pid`, makes the SDK classify this transport as stdio. */
  readonly stderr = null;

  // The 2025 client read messages of any size; the SDK's default cap would
  // close the connection on a large tool result and restart the server.
  private readonly buffer = new ReadBuffer({
    maxBufferSize: Number.POSITIVE_INFINITY,
  });

  private family: StdioFamily | undefined;

  /** Ends the family's memory attribution, recorded at spawn. */
  private releaseOwnership: (() => void) | undefined;

  /** Settles once the root exited and its stdout closed. */
  private ended: Promise<void> | undefined;

  private closing: Promise<void> | undefined;

  private closed = false;

  private exitedBeforeClose = false;

  private readonly spec: StdioFamilySpec;

  constructor(spec: StdioFamilySpec) {
    this.spec = spec;
  }

  get pid(): number | null {
    return this.family?.pid ?? null;
  }

  /** Whether the root exited on its own, before any close began. */
  get exitedUnprompted(): boolean {
    return this.exitedBeforeClose;
  }

  async start(): Promise<void> {
    if (this.family) throw new MetaError('McpStdioTransport already started');
    const family = spawnStdioFamily(this.spec);
    this.family = family;
    if (family.pid !== undefined) {
      // Retained past release while the group has members, so descendants
      // still dying after the root stay attributed to MCP.
      this.releaseOwnership = processTracker.recordOwnership(
        ProcessSource.Mcp,
        family.pid,
        {
          startToken: readProcessStartToken(family.pid),
          processGroup: true,
          retainWhileGroupAlive: true,
        }
      );
    }
    family.stdin.on('error', (error) => this.onerror?.(error));
    family.stdout.on('error', (error) => this.onerror?.(error));
    family.stdout.on('data', (chunk: Buffer) => {
      this.buffer.append(chunk);
      this.readMessages();
    });
    const exited = family.exited.then(() => {
      if (!this.closing) this.exitedBeforeClose = true;
    });
    const stdoutClosed = new Promise<void>((resolve) => {
      family.stdout.once('close', resolve);
    });
    this.ended = Promise.all([exited, stdoutClosed]).then(() => this.finish());
    await family.spawned;
  }

  send(message: JSONRPCMessage): Promise<void> {
    return new Promise((resolve, reject) => {
      const stdin = this.family?.stdin;
      if (!stdin || this.closing || this.exitedBeforeClose) {
        reject(new SdkError(SdkErrorCode.NotConnected, 'Not connected'));
        return;
      }
      if (stdin.write(serializeMessage(message))) resolve();
      else stdin.once('drain', resolve);
    });
  }

  /** Idempotent and never rejects. */
  close(): Promise<void> {
    this.closing ??= this.stop();
    return this.closing;
  }

  private async stop(): Promise<void> {
    this.family?.release();
    if (this.ended) {
      let timer: NodeJS.Timeout | undefined;
      await Promise.race([
        this.ended,
        new Promise<void>((resolve) => {
          timer = setTimeout(resolve, MCP_SERVER_TEARDOWN_BOUND_MS);
          timer.unref();
        }),
      ]);
      clearTimeout(timer);
    }
    this.finish();
  }

  /**
   * A process that left the family's group can still hold the server's
   * stdio, so the streams are destroyed here rather than left to its exit.
   */
  private finish(): void {
    if (this.closed) return;
    this.closed = true;
    this.family?.stdin.destroy();
    this.family?.stdout.destroy();
    this.buffer.clear();
    this.releaseOwnership?.();
    this.onclose?.();
  }

  private readMessages(): void {
    for (;;) {
      try {
        const message = this.buffer.readMessage();
        if (message === null) return;
        this.onmessage?.(message);
      } catch (error) {
        this.onerror?.(toError(error));
      }
    }
  }
}

/**
 * Returns the allowlisted stdio startup failure reason when an error (or a
 * cause in its chain) carries verified startup-boundary classification.
 */
export function getMcpStdioStartupFailureReason(
  error: unknown
): McpStdioStartupFailureReason | undefined {
  const match = findErrorCause(
    error,
    (cause) =>
      cause instanceof MetaError &&
      cause.metadata?.reason === McpStdioStartupFailureReason.MissingExecutable
  );
  return match !== undefined
    ? McpStdioStartupFailureReason.MissingExecutable
    : undefined;
}

interface StdioSession {
  client: McpClient;
  transport: McpStdioTransport;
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
  spawnTransport: () => McpStdioTransport;
  serverName: string;
  clientInfo?: Implementation;
  probeTimeoutMs: number;
  signal?: AbortSignal;
}): Promise<
  | { session: StdioSession; conclusive?: undefined }
  | { session?: undefined; conclusive: boolean }
> {
  const transport = spawnTransport();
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
    // Measured before the close, which waits for the child to exit.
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
    if (!adopted) await transport.close();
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
}): Promise<
  McpEraConnection & { client: McpClient; transport: McpStdioTransport }
> {
  const {
    name: serverName,
    command,
    args,
    env,
    cwd,
    targetCommand,
    serverIdentity,
  } = serverArgs;
  // Absolute command paths embed usernames/home dirs; telemetry gets the
  // executable basename only.
  const commandBasename = mcpCommandBasename(targetCommand ?? command);
  try {
    signal?.throwIfAborted();
    const spec: StdioFamilySpec = {
      command,
      args,
      env: { ...getDefaultEnvironment(), ...env },
      ...(cwd ? { cwd } : {}),
      ...(targetCommand ? { targetCommand } : {}),
    };

    // The handlers go on before the client connects, which chains them; a
    // probe child may become the session.
    const spawnTransport = () => {
      const transport = new McpStdioTransport(spec);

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
      const transport = spawnTransport();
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
        await transport.close();
        throw error;
      }
      session = { client, transport };
    }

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
}): Promise<StdioSession> {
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
