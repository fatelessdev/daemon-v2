import {
  BlobResourceContents,
  ProtocolError,
  ProtocolErrorCode,
  SdkError,
  SdkErrorCode,
  TextResourceContents,
} from '@modelcontextprotocol/client';

import {
  disambiguateToolNameForProvider,
  sanitizeToolNameForProvider,
} from '@factory/droid-core/llms/client/tool-call-ids';
import { logException, logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import packageJson from '../../package.json';
import { MCP_INPUT_REQUIRED_MAX_ROUNDS } from '@/mcp/constants';
import {
  ClosedStdioTransportPhase,
  McpInputKind,
  type McpToolListRejection,
} from '@/mcp/enums';
import { McpInvalidToolListError } from '@/mcp/errors';
import type { ILogger, McpDeadlineRequestOptions } from '@/mcp/types';

import type { FactoryTool } from '@factory/droid-core/tools/types';
import type { LogMetadata } from '@factory/logging';
import type { Implementation } from '@modelcontextprotocol/client';

/** How this process identifies itself to every MCP server it connects to. */
export function getMcpClientInfo(): Implementation {
  return {
    name: 'factory-cli',
    title: 'Factory CLI',
    version: packageJson.version,
    websiteUrl: 'https://factory.ai/',
  };
}

/** Logging shim between our Factory logging utilities and the MCP logging interface. */
export function createMcpLogger(
  name: string,
  context: LogMetadata = {}
): ILogger {
  const messageWithName = (message: string) => `[${name}] ${message}`;
  return {
    debug: () => {}, // TODO: We don't have a debug logging implementation and info would be noisy
    info: (message, metadata) => {
      logInfo(messageWithName(message), { ...context, ...metadata });
    },
    warn: (message, metadata) => {
      logWarn(messageWithName(message), { ...context, ...metadata });
    },
    error: (message, metadata) => {
      if (metadata && 'error' in metadata) {
        logException(metadata.error, messageWithName(message), {
          ...context,
          ...metadata,
        });
      } else {
        // TODO: update ILogger.error to better match logException
        logException(
          new MetaError('Placeholder error'),
          messageWithName(message),
          {
            ...context,
            ...metadata,
          }
        );
      }
    },
    child: (metadata) => createMcpLogger(name, { ...context, ...metadata }),
  };
}

export function isTextResourceContents(
  content: TextResourceContents | BlobResourceContents
): content is TextResourceContents {
  return (content as TextResourceContents).text !== undefined;
}

/**
 * Format a tool name with server prefix using the standard separator
 * @param serverName The name of the server
 * @param toolName The name of the tool
 * @returns The formatted tool name with server prefix
 */
export function formatToolName(serverName: string, toolName: string): string {
  return sanitizeToolNameForProvider(`${serverName}___${toolName}`);
}

export function selectMcpTools(
  tools: FactoryTool[],
  selectors: Array<{ serverName: string; toolName?: string }>
): FactoryTool[] {
  return tools.filter((tool) => {
    if (!tool.isMcpTool || typeof tool.toolkit !== 'string') {
      return false;
    }

    const serverName =
      tool.mcpIdentity?.serverName ??
      (tool.toolkit.toLowerCase().startsWith('mcp:')
        ? tool.toolkit.slice('mcp:'.length)
        : undefined);
    if (serverName === undefined) {
      return false;
    }

    return selectors.some(
      (selector) =>
        serverName.toLowerCase() === selector.serverName.trim().toLowerCase() &&
        (selector.toolName === undefined ||
          tool.mcpIdentity?.toolName === selector.toolName)
    );
  });
}

/**
 * Reduce a user-configured MCP URL to origin + pathname for telemetry.
 * `URL.origin` drops userinfo, and query/hash are dropped because they can
 * embed tokens. Returns undefined when the value does not parse as a URL so a
 * malformed config string is never logged raw.
 * Set includePath to false for reports: path segments can contain credentials.
 */
export function redactMcpUrlForTelemetry(
  url: string,
  { includePath = true }: { includePath?: boolean } = {}
): string | undefined {
  try {
    const parsed = new URL(url);
    return includePath ? `${parsed.origin}${parsed.pathname}` : parsed.origin;
  } catch {
    return undefined;
  }
}

const MCP_TOOL_AUTH_ERROR_PATTERNS = [
  /\buser token not found or expired\b/i,
  /\binvalid access token\b/i,
  /\binvalid_token\b/i,
  /\b(?:access\s+)?token (?:is |has |was )?(?:expired|invalid|revoked|not found)\b/i,
  /\bauthentication (?:is )?(?:required|failed|expired)\b/i,
  /\b(?:401\s+)?unauthorized\b/i,
];

/**
 * Identifies authentication failures embedded in otherwise successful MCP responses.
 *
 * Use only on error results or thrown request errors from remote MCP servers.
 */
export function isLikelyMcpToolCallAuthFailure(message: string): boolean {
  return MCP_TOOL_AUTH_ERROR_PATTERNS.some((pattern) => pattern.test(message));
}

/**
 * Classifies a failed stdio tool call first by the client's transport state,
 * then by the SDK's pre-send sentinel message.
 *
 * With the transport `attached` the error came from the server, whatever its
 * message says (`null`). The SDK's `Protocol._onclose` detaches the transport
 * before rejecting in-flight requests, and a request issued after that throws
 * `Error('Not connected')` before anything is written. That message proves
 * the call never reached the server (`'not_sent'`) only when no leg of it was
 * issued while the transport was attached (`sentWhileAttached`): an
 * `input_required` call is several requests, and a later leg refused after
 * the transport closed follows one the server already received. Anything
 * else may have reached it (`'in_flight'`).
 */
export function classifyClosedStdioTransport(
  error: unknown,
  transport: { attached: boolean; sentWhileAttached: boolean }
): ClosedStdioTransportPhase | null {
  if (transport.attached) return null;
  if (
    !transport.sentWhileAttached &&
    error instanceof Error &&
    error.message === 'Not connected'
  ) {
    return ClosedStdioTransportPhase.NotSent;
  }
  return ClosedStdioTransportPhase.InFlight;
}

// Bounds the cause walk so a cyclic chain cannot loop forever.
const MAX_CAUSE_DEPTH = 8;

/**
 * Why a tools/list failure was an invalid response, or undefined for any
 * other failure. Follows the `cause` chain, so a caller's own wrapping does
 * not hide it.
 */
export function getMcpToolListRejection(
  error: unknown
): McpToolListRejection | undefined {
  let current = error;
  for (let depth = 0; depth < MAX_CAUSE_DEPTH; depth += 1) {
    if (current instanceof McpInvalidToolListError) {
      return current.rejection;
    }
    if (!(current instanceof Error)) {
      return undefined;
    }
    current = current.cause;
  }
  return undefined;
}

/**
 * Final path segment of a configured stdio command. Absolute command paths
 * embed usernames/home dirs, so telemetry gets the executable basename only,
 * matching the process-identity guidance in the @factory/logging metadata
 * registry.
 */
export function mcpCommandBasename(command: string): string {
  const segments = command.split(/[\\/]/);
  return segments[segments.length - 1] || command;
}

/**
 * Build a toolName -> provider-safe llmId resolver for a server's tool list.
 *
 * MCP tool names may contain characters the providers reject (the MCP spec
 * recommends allowing `.` for namespacing), so llmIds are sanitized. Distinct
 * raw names can collide after sanitization (`plugin.tool` vs `plugin_tool`);
 * when that happens the tool whose name is already provider-safe keeps the
 * clean llmId and each mutated sibling gets a deterministic hash suffix
 * derived from its raw llmId, so llmIds stay unique per server and stable
 * across sessions and tool-list orderings.
 */
export function buildServerToolLlmIdResolver(
  serverName: string,
  toolNames: string[]
): (toolName: string) => string {
  const sanitizedCounts = new Map<string, number>();
  for (const toolName of new Set(toolNames)) {
    const sanitized = formatToolName(serverName, toolName);
    sanitizedCounts.set(sanitized, (sanitizedCounts.get(sanitized) ?? 0) + 1);
  }

  return (toolName: string): string => {
    const rawLlmId = `${serverName}___${toolName}`;
    const sanitized = formatToolName(serverName, toolName);
    const collides =
      (sanitizedCounts.get(sanitized) ?? 0) > 1 && rawLlmId !== sanitized;
    return collides
      ? disambiguateToolNameForProvider(sanitized, rawLlmId)
      : sanitized;
  };
}

/**
 * Waits for shared work on behalf of one caller, rejecting with the signal's
 * reason as soon as that caller is aborted (the same rejection the SDK gives
 * an aborted request, so post-abort error mapping applies unchanged). The
 * work itself keeps running for everyone else waiting on it.
 */
export async function settleUnlessAborted<T>(
  work: Promise<T>,
  signal: AbortSignal | undefined
): Promise<T> {
  if (!signal) {
    return await work;
  }
  signal.throwIfAborted();
  return new Promise<T>((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(resolve, reject).finally(() => {
      signal.removeEventListener('abort', onAbort);
    });
  });
}

const MCP_INPUT_KIND_BY_REQUEST_METHOD: Readonly<Record<string, McpInputKind>> =
  {
    'elicitation/create': McpInputKind.Elicitation,
    'sampling/createMessage': McpInputKind.Sampling,
    'roots/list': McpInputKind.Roots,
  };

const MCP_INPUT_KINDS: ReadonlySet<string> = new Set(
  Object.values(McpInputKind)
);

function inputRequiredError(
  serverName: string,
  method: string,
  inputKinds: readonly McpInputKind[],
  cause: unknown
): MetaError {
  return new MetaError(
    `The MCP server needs client input (${inputKinds.join(', ')}) to complete ${method}, which Droid does not support yet`,
    { name: serverName, method, cause }
  );
}

function dataField(data: unknown, key: string): unknown {
  return typeof data === 'object' && data !== null
    ? Reflect.get(data, key)
    : undefined;
}

/**
 * Explains a failed `method` call that needed client input (elicitation,
 * sampling, or roots), which Droid does not provide yet, or returns
 * undefined for every other error:
 * - a compliant server rejects up front with -32021 naming the input
 *   capabilities it requires;
 * - a server that sends an embedded input request anyway hits the SDK's
 *   missing-handler error;
 * - continuations past the round cap hit the SDK's round limit.
 * A malformed `input_required` result stays the SDK's `InvalidResult`.
 */
export function toMcpInputRequiredError(
  error: unknown,
  serverName: string,
  method: string
): MetaError | undefined {
  if (
    error instanceof ProtocolError &&
    error.code === ProtocolErrorCode.MissingRequiredClientCapability
  ) {
    const required = dataField(error.data, 'requiredCapabilities');
    const inputKinds =
      typeof required === 'object' && required !== null
        ? Object.keys(required).filter((kind): kind is McpInputKind =>
            MCP_INPUT_KINDS.has(kind)
          )
        : [];
    return inputKinds.length > 0
      ? inputRequiredError(serverName, method, inputKinds, error)
      : undefined;
  }
  if (!(error instanceof SdkError)) {
    return undefined;
  }
  if (error.code === SdkErrorCode.CapabilityNotSupported) {
    // Only the SDK's embedded-request dispatch reports an `inputRequests`
    // key; a server capability the client asserted locally carries none.
    const inputMethod = dataField(error.data, 'method');
    const inputKind =
      typeof dataField(error.data, 'key') === 'string' &&
      typeof inputMethod === 'string'
        ? MCP_INPUT_KIND_BY_REQUEST_METHOD[inputMethod]
        : undefined;
    return inputKind
      ? inputRequiredError(serverName, method, [inputKind], error)
      : undefined;
  }
  if (error.code === SdkErrorCode.InputRequiredRoundsExceeded) {
    // Continuations past the round cap are abandoned, not retried forever.
    const rounds = dataField(error.data, 'rounds');
    const maxRounds =
      typeof rounds === 'number' ? rounds : MCP_INPUT_REQUIRED_MAX_ROUNDS;
    return new MetaError(
      `The MCP server did not complete ${method} within ${maxRounds} continuation rounds`,
      { name: serverName, method, cause: error }
    );
  }
  return undefined;
}

/**
 * Runs SDK requests under one deadline. The SDK's `timeout` and
 * `maxTotalTimeout` bound each request on its own, so work spanning several
 * requests (a paginated listing, a lenient re-request, a recovery that
 * relists and retries, `input_required` continuations) also gets an abort
 * signal that keeps the total budget; every request `run` sends takes
 * `request` as its options. The deadline's reason is the SDK's own timeout
 * error, which it rethrows as is, so callers see the usual `RequestTimeout`.
 * The SDK reports an abort of the caller's `signal` as a request timeout
 * too, so that abort rejects with the signal's reason instead; any other
 * failure goes through `mapError`.
 */
export async function withMcpRequestDeadline<T>(
  {
    timeoutMs,
    signal,
    mapError,
  }: {
    timeoutMs: number;
    signal?: AbortSignal;
    mapError?: (error: unknown) => unknown;
  },
  run: (request: McpDeadlineRequestOptions) => Promise<T>
): Promise<T> {
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort(
      new SdkError(SdkErrorCode.RequestTimeout, 'Request timed out', {
        timeout: timeoutMs,
      })
    );
  }, timeoutMs);
  try {
    return await run({
      timeout: timeoutMs,
      maxTotalTimeout: timeoutMs,
      signal: signal
        ? AbortSignal.any([signal, controller.signal])
        : controller.signal,
    });
  } catch (error) {
    if (signal?.aborted) {
      throw signal.reason;
    }
    throw mapError ? mapError(error) : error;
  } finally {
    clearTimeout(timer);
  }
}
