import { Client } from '@modelcontextprotocol/client';
import {
  addFormats,
  Ajv,
  AjvJsonSchemaValidator,
} from '@modelcontextprotocol/client/validators/ajv';

import { MetaError } from '@factory/logging/errors';

import {
  MCP_INPUT_REQUIRED_MAX_ROUNDS,
  MCP_MODERN_PROTOCOL_VERSION,
  MCP_SERVER_CONNECT_TIMEOUT_MS,
  MCP_STDIO_PROTOCOL_PROBE_TIMEOUT_MS,
} from '@/mcp/constants';
import { McpEraNegotiation, McpProbeTransport } from '@/mcp/enums';
import { McpServerConnectTimeoutError } from '@/mcp/errors';
import type { ILogger, McpEraPlan } from '@/mcp/types';
import { getMcpClientInfo } from '@/mcp/utils';

import type {
  ConnectOptions,
  Implementation,
  JsonSchemaType,
  jsonSchemaValidator,
  ProtocolEra,
  Transport,
} from '@modelcontextprotocol/client';

/**
 * One server connect's time budget, shared by every era attempt, so a
 * fallback or rescue never starts a fresh full timeout. By default the clock
 * starts with the first claim (the first attempt); a stdio probe only peeks,
 * so it runs before the clock and the session still gets the whole timeout.
 * A caller deadline (epoch ms) replaces the clock and bounds the probe too.
 */
export class McpConnectBudget {
  private deadline: number | undefined;

  private readonly callerDeadline: boolean;

  constructor(
    private readonly serverName: string,
    private readonly timeoutMs: number,
    deadline?: number
  ) {
    this.deadline = deadline;
    this.callerDeadline = deadline !== undefined;
  }

  /** The ms left, without starting the clock. */
  peekRemainingMs(): number {
    return this.deadline === undefined
      ? this.timeoutMs
      : Math.max(0, this.deadline - Date.now());
  }

  /**
   * {@link peekRemainingMs}, throwing the connect timeout instead of
   * returning nothing left.
   */
  peekRequiredMs(): number {
    const remaining = this.peekRemainingMs();
    if (remaining <= 0) {
      throw new McpServerConnectTimeoutError(this.serverName, this.timeoutMs);
    }
    return remaining;
  }

  /**
   * Runs an interactive authorization off the clock: a started clock's
   * deadline moves out by the time `wait` took, so the network time already
   * spent stays spent and a browser wait never spends the budget. A caller
   * deadline is absolute and keeps running.
   */
  async excludingWait<T>(wait: () => Promise<T>): Promise<T> {
    const pausedAt = this.callerDeadline ? undefined : this.deadline;
    if (pausedAt === undefined) {
      return await wait();
    }
    const startedAt = Date.now();
    try {
      return await wait();
    } finally {
      this.deadline = pausedAt + (Date.now() - startedAt);
    }
  }

  /**
   * The ms left for an attempt, starting the clock; throws the connect
   * timeout instead of starting an attempt with nothing left.
   */
  claimRemainingMs(): number {
    // One clock read: the first claim must get the whole timeout even when
    // the clock ticks during the call.
    const now = Date.now();
    this.deadline ??= now + this.timeoutMs;
    const remaining = this.deadline - now;
    if (remaining <= 0) {
      throw new McpServerConnectTimeoutError(this.serverName, this.timeoutMs);
    }
    return remaining;
  }
}

/** Identifies timeout failures that callers should preserve instead of wrapping. */
export function isMcpServerConnectTimeoutError(
  error: unknown
): error is MetaError {
  return error instanceof McpServerConnectTimeoutError;
}

/**
 * Applies the CLI startup budget to an MCP initialization handshake and tears
 * down a partially opened connection instead of relying on the SDK's general
 * request timeout. An abort of `signal` abandons the handshake the same way,
 * rejecting with the abort reason.
 *
 * Use for every transport whose `Client.connect` can wait on server input.
 */
export async function connectClientWithTimeout({
  client,
  transport,
  serverName,
  timeoutMs = MCP_SERVER_CONNECT_TIMEOUT_MS,
  connectOptions,
  signal,
}: {
  client: Client;
  transport: Transport;
  serverName: string;
  timeoutMs?: number;
  connectOptions?: ConnectOptions;
  signal?: AbortSignal;
}): Promise<void> {
  signal?.throwIfAborted();
  const connectAbort = new AbortController();
  let onAbort: (() => void) | undefined;
  let abandon!: (reason: unknown) => void;
  const abandoned = new Promise<{ reason: unknown }>((resolve) => {
    abandon = (reason) => resolve({ reason });
  });
  const timeoutHandle = setTimeout(
    () => abandon(new McpServerConnectTimeoutError(serverName, timeoutMs)),
    timeoutMs
  );
  if (signal) {
    onAbort = () => abandon(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
  }

  let outcome: { reason: unknown } | undefined;
  try {
    outcome = await Promise.race([
      client
        .connect(transport, { ...connectOptions, signal: connectAbort.signal })
        .then(() => undefined),
      abandoned,
    ]);
  } finally {
    clearTimeout(timeoutHandle);
    if (onAbort) signal?.removeEventListener('abort', onAbort);
  }
  if (!outcome) return;

  connectAbort.abort(outcome.reason);
  // Cleanup is best-effort because the timeout or abort remains the canonical
  // startup failure reported to the caller.
  void transport.close().catch(() => {});
  void client.close().catch(() => {});
  throw outcome.reason;
}

function createLegacyOutputSchemaEngine(): AjvJsonSchemaValidator {
  const ajv = new Ajv({
    strict: false,
    validateFormats: true,
    validateSchema: false,
    allErrors: true,
  });
  addFormats(ajv);
  return new AjvJsonSchemaValidator(ajv);
}

/**
 * The validator for tool output schemas on a connection whose era
 * `getEra` reports. 2025-era connections keep the draft-07 engine the
 * previous SDK used, so a legacy server's schemas compile and validate
 * exactly as before; 2026-07-28 connections use the SDK default, which
 * follows the spec's JSON Schema 2020-12 default and honors a declared
 * `$schema`.
 *
 * Every schema object compiles on an engine of its own. An AJV engine
 * resolves a schema by its `$id` before compiling, so a shared engine would
 * validate one server's output against another server's (or a refreshed
 * listing's) schema with the same `$id`. Engines are keyed weakly
 * by schema object: a definition the SDK compiles on every call reuses its
 * engine, and a replaced listing's engines are released with its schemas.
 */
export function createMcpOutputSchemaValidator(
  getEra: () => ProtocolEra | undefined
): jsonSchemaValidator {
  const engines = {
    legacy: new WeakMap<JsonSchemaType, AjvJsonSchemaValidator>(),
    modern: new WeakMap<JsonSchemaType, AjvJsonSchemaValidator>(),
  };
  return {
    getValidator: (schema) => {
      const isModern = getEra() === 'modern';
      const bySchema = isModern ? engines.modern : engines.legacy;
      let engine = bySchema.get(schema);
      if (!engine) {
        engine = isModern
          ? new AjvJsonSchemaValidator()
          : createLegacyOutputSchemaEngine();
        bySchema.set(schema, engine);
      }
      return engine.getValidator(schema);
    },
  };
}

/**
 * Creates the SDK client for one connection attempt. No client capabilities
 * are advertised and no elicitation, sampling, or roots handlers are
 * registered. The SDK still drives 2026-07-28 `input_required` results: a
 * `requestState`-only continuation is retried (echoing the state, on a new
 * request id) within the round cap, and an embedded input request fails
 * for lack of a handler (see `toMcpInputRequiredError`).
 */
export function createMcpClient({
  clientInfo,
  plan,
  probeTimeoutMs,
}: {
  clientInfo?: Implementation;
  plan: McpEraPlan;
  probeTimeoutMs: number;
}): Client {
  const client: Client = new Client(clientInfo ?? getMcpClientInfo(), {
    versionNegotiation:
      plan.negotiation === McpEraNegotiation.Legacy
        ? { mode: 'legacy' }
        : {
            mode:
              plan.negotiation === McpEraNegotiation.Pinned
                ? { pin: MCP_MODERN_PROTOCOL_VERSION }
                : 'auto',
            probe: { timeoutMs: probeTimeoutMs },
          },
    inputRequired: {
      autoFulfill: true,
      maxRounds: MCP_INPUT_REQUIRED_MAX_ROUNDS,
    },
    jsonSchemaValidator: createMcpOutputSchemaValidator(() =>
      client.getProtocolEra()
    ),
  });
  return client;
}

/**
 * The `server/discover` probe window when `remainingMs` of the connect
 * budget is left. A silent stdio probe means a legacy server (it runs on a
 * disposable child that must start first), so it gets at most half of what
 * is left, capped. It runs before the connect clock starts, so without a
 * caller deadline the `initialize` that follows still gets the whole connect
 * timeout; under a deadline it keeps the rest. An HTTP probe that times out
 * is a failed connection rather than an era verdict, so it gets the whole
 * budget to survive a cold start.
 */
export function mcpProtocolProbeTimeoutMs(
  transport: McpProbeTransport,
  remainingMs: number
): number {
  return transport === McpProbeTransport.Stdio
    ? Math.max(
        1,
        Math.min(
          MCP_STDIO_PROTOCOL_PROBE_TIMEOUT_MS,
          Math.floor(remainingMs / 2)
        )
      )
    : remainingMs;
}

/**
 * Forwards server `notifications/message` log entries to the CLI logger at
 * the matching level.
 */
export function registerMcpLoggingHandler(
  client: Client,
  logger: ILogger | undefined,
  serverName: string
): void {
  client.setNotificationHandler('notifications/message', (notification) => {
    const logData = {
      server: serverName,
      level: notification.params.level,
      logger: notification.params.logger,
      data: notification.params.data,
    };

    const uppercaseLevel = logData.level.toUpperCase();
    switch (logData.level) {
      case 'debug':
        logger?.debug(`[MCP ${uppercaseLevel}]`, logData);
        break;
      case 'info':
      case 'notice':
        logger?.info(`[MCP ${uppercaseLevel}]`, logData);
        break;
      case 'warning':
        logger?.warn(`[MCP ${uppercaseLevel}]`, logData);
        break;
      case 'error':
      case 'critical':
      case 'alert':
      case 'emergency':
        logger?.error(`[MCP ${uppercaseLevel}]`, logData);
        break;
      default:
        logger?.error(`[MCP UNKNOWN (${uppercaseLevel})]`, logData);
    }
  });
}
