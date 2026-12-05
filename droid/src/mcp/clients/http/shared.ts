import { SdkHttpError, UnauthorizedError } from '@modelcontextprotocol/client';

import { McpAuthOutcome } from '@factory/droid-sdk-core/protocol/droid';
import { HttpStatusCode, MetaError } from '@factory/logging/errors';
import { findErrorCause } from '@factory/utils/errors';

import type {
  ConnectedHttpClient,
  HttpClientTransport,
  OnAuthFlowCompleted,
} from '@/mcp/clients/http/types';
import { hasRefusalFallback } from '@/mcp/clients/protocolEraConnect';
import {
  connectClientWithTimeout,
  createMcpClient,
  isMcpServerConnectTimeoutError,
  mcpProtocolProbeTimeoutMs,
  registerMcpLoggingHandler,
} from '@/mcp/clients/shared';
import type { McpConnectBudget } from '@/mcp/clients/shared';
import { McpProbeTransport } from '@/mcp/enums';
import { followSandboxedMcpRedirects } from '@/mcp/sandbox';
import type { ILogger, McpEraPlan } from '@/mcp/types';
import { mcpToolDispatchGuard } from '@/mcp/utils';
import { getAgentRuntimeScope } from '@/runtime/agent/AgentRuntimeScope';
import type { McpOAuthDriver } from '@/services/mcp/oauth/core/driver';
import { McpOAuthGuidanceError } from '@/services/mcp/oauth/core/errors';

import type {
  Client,
  FetchLike,
  Implementation,
} from '@modelcontextprotocol/client';

// Streamable HTTP reports a 401 (including a rejected era probe) as an
// SdkHttpError; SSE reports it as an SseError whose numeric `code` is the status.
function isAuthRequiredError(error: unknown): boolean {
  if (error instanceof UnauthorizedError) {
    return true;
  }
  if (error instanceof SdkHttpError) {
    return error.status === HttpStatusCode.Unauthorized;
  }
  return Boolean(
    error &&
    typeof error === 'object' &&
    'code' in error &&
    Number(error.code) === HttpStatusCode.Unauthorized
  );
}

function authOutcomeFor(error: unknown): McpAuthOutcome {
  const message = error instanceof Error ? error.message : String(error);
  return message.toLowerCase().includes('cancel')
    ? McpAuthOutcome.Cancelled
    : McpAuthOutcome.Failed;
}

// The MCP manager only appends a completion detail when it is non-generic, so
// pass actionable guidance (e.g. "configure a pre-registered client") verbatim
// instead of a bare "Authentication failed" that the UI would discard.
function authCompletionFailureMessage(
  error: unknown,
  outcome: McpAuthOutcome
): string {
  if (outcome === McpAuthOutcome.Cancelled) {
    return 'Authentication cancelled';
  }
  if (
    error instanceof McpOAuthGuidanceError &&
    typeof error.metadata?.errorMessage === 'string'
  ) {
    return error.metadata.errorMessage;
  }
  return 'Authentication failed';
}

export function createMcpOAuthFetch({
  serverName,
  oauthDriver,
  onResponse,
}: {
  serverName: string;
  oauthDriver?: McpOAuthDriver;
  onResponse?: (requestUrl: URL, response: Response) => void;
}): FetchLike {
  return async (input, init) => {
    const requestUrl = new URL(typeof input === 'string' ? input : input.href);
    // Native fetch follows redirects internally. For an admitted tool call,
    // use the existing per-hop owner so a later POST rechecks its authority.
    const fetchImpl =
      oauthDriver?.createFetch() ??
      (mcpToolDispatchGuard.getStore()
        ? followSandboxedMcpRedirects({
            serverName,
            baseUrl: requestUrl,
            preserveUnsandboxedPolicy: true,
            phases: {
              request: 'tool call',
              effective: 'tool call response',
              redirect: 'tool call redirect',
            },
          })
        : globalThis.fetch);
    const response = await fetchImpl(input, init);
    oauthDriver?.observeAuthorizationChallenge?.(response);
    onResponse?.(requestUrl, response);
    return response;
  };
}

export function getTransportOptions({
  headers,
}: {
  headers?: Record<string, string>;
}) {
  return {
    requestInit: headers
      ? {
          headers,
        }
      : undefined,
    // Redirects stay with the fetch, as before the v2 SDK: the sandbox fetch
    // enforces its policy on every hop and explains a refusal, which it
    // cannot do for the SDK's manual-redirect requests.
    redirectPolicy: 'follow' as const,
  };
}

function setTransportHandlers<
  TTransport extends {
    onerror?: ((error: Error) => void) | null;
    onclose?: (() => void) | null;
    close(): Promise<void>;
  },
>(
  transport: TTransport,
  logger: ILogger | undefined,
  serverName: string,
  identity: { type: 'http' | 'sse'; url: string; serverIdentity?: string }
): void {
  const ownerScope = getAgentRuntimeScope();
  let closedForDisposedOwner = false;

  transport.onerror = (error: Error) => {
    // A disposed in-process agent can no longer use or close this transport,
    // and SSE's EventSource would otherwise retry (and log) forever.
    if (ownerScope && !ownerScope.isActive) {
      if (!closedForDisposedOwner) {
        closedForDisposedOwner = true;
        logger?.info('Closing MCP transport of a disposed agent', {
          name: serverName,
          type: identity.type,
          serverIdentity: identity.serverIdentity,
        });
        void transport.close().catch((closeError: unknown) => {
          logger?.warn('Error closing MCP transport of a disposed agent', {
            name: serverName,
            type: identity.type,
            serverIdentity: identity.serverIdentity,
            cause: closeError,
          });
        });
      }
      return;
    }
    logger?.warn(`Error in MCP server`, {
      name: serverName,
      type: identity.type,
      url: identity.url,
      serverIdentity: identity.serverIdentity,
      cause: error,
    });
  };

  transport.onclose = () => {
    logger?.info(`MCP server closed`, {
      name: serverName,
      type: identity.type,
      url: identity.url,
      serverIdentity: identity.serverIdentity,
    });
  };
}

export function createConnectionMetaError(
  serverName: string,
  error: unknown,
  message = 'Failed to connect to MCP server'
): MetaError {
  return new MetaError(message, {
    name: serverName,
    cause: error,
  });
}

function isSandboxBlockedMcpError(error: unknown): error is Error {
  return (
    error instanceof Error && error.message.startsWith('Sandbox blocked MCP')
  );
}

export function createAuthenticationRequiredError(
  serverName: string,
  error: unknown
): MetaError {
  return new MetaError('Authentication required', {
    name: serverName,
    cause: error,
  });
}

async function closeConnectionBeforeRetry({
  client,
  transport,
  logger,
  serverName,
}: {
  client: Client;
  transport: { close(): Promise<void> };
  logger?: ILogger;
  serverName: string;
}): Promise<void> {
  await transport.close();
  const closeResult = await Promise.allSettled([client.close()]);
  if (closeResult[0]?.status === 'rejected') {
    logger?.warn('Error closing old client during OAuth retry', {
      name: serverName,
      cause: closeResult[0].reason,
    });
  }
}

// A connection that failed to start never reaches McpHub, so nothing else will
// close it. An SSE transport left open keeps its EventSource reconnecting.
async function closeAbandonedConnection({
  client,
  transport,
  logger,
  serverName,
}: {
  client: Client;
  transport: { close(): Promise<void> };
  logger?: ILogger;
  serverName: string;
}): Promise<void> {
  const results = await Promise.allSettled([transport.close(), client.close()]);
  const failure = results.find((result) => result.status === 'rejected');
  if (failure) {
    logger?.warn('Error closing abandoned MCP connection', {
      name: serverName,
      cause: failure.reason,
    });
  }
}

/**
 * Runs the user-initiated authorization a driver asks for ahead of the
 * connect (`shouldAuthenticateBeforeConnect`). Callers run it once, before
 * any era attempt starts the connect clock, so a browser wait never spends
 * the connect budget and a fallback attempt never reopens the flow. Returns
 * whether it ran. A failure is reported once and thrown wrapped the way a
 * failed connect wraps it; it is never retried as an unauthorized connect.
 */
export async function authenticateBeforeConnect({
  oauthDriver,
  onAuthFlowCompleted,
  logger,
  serverName,
}: {
  oauthDriver?: McpOAuthDriver;
  onAuthFlowCompleted?: OnAuthFlowCompleted;
  logger?: ILogger;
  serverName: string;
}): Promise<boolean> {
  if (!oauthDriver?.shouldAuthenticateBeforeConnect()) {
    return false;
  }
  try {
    await oauthDriver.authenticateBeforeConnect();
  } catch (authError) {
    const outcome = authOutcomeFor(authError);
    logger?.warn('MCP OAuth flow failed', {
      name: serverName,
      reason: McpOAuthGuidanceError.failureReason(authError, outcome),
      cause: authError,
    });
    onAuthFlowCompleted?.({
      outcome,
      message: authCompletionFailureMessage(authError, outcome),
    });
    if (
      isSandboxBlockedMcpError(authError) ||
      isMcpServerConnectTimeoutError(authError) ||
      authError instanceof McpOAuthGuidanceError
    ) {
      throw authError;
    }
    if (isAuthRequiredError(authError)) {
      throw createAuthenticationRequiredError(serverName, authError);
    }
    throw createConnectionMetaError(serverName, authError);
  }
  return true;
}

async function maybeAuthenticateAndReconnect<TResult>({
  error,
  oauthDriver,
  onAuthFlowCompleted,
  logger,
  serverName,
  transport,
  client,
  budget,
  reconnect,
}: {
  error: unknown;
  oauthDriver?: McpOAuthDriver;
  onAuthFlowCompleted?: OnAuthFlowCompleted;
  logger?: ILogger;
  serverName: string;
  transport: { close(): Promise<void> };
  client: Client;
  budget: McpConnectBudget;
  reconnect: () => Promise<TResult>;
}): Promise<TResult | null> {
  if (!isAuthRequiredError(error) || !oauthDriver?.enableInteractiveAuth) {
    return null;
  }

  logger?.info('Starting MCP OAuth authorization', { name: serverName });

  try {
    // The browser wait is off a relative connect clock; a caller deadline
    // keeps running through it and stops the reconnect once it has passed.
    await budget.excludingWait(() =>
      oauthDriver.authenticateAfterUnauthorized()
    );
  } catch (authError) {
    const outcome = authOutcomeFor(authError);
    logger?.warn('MCP OAuth flow failed', {
      name: serverName,
      reason: McpOAuthGuidanceError.failureReason(authError, outcome),
      cause: authError,
    });
    onAuthFlowCompleted?.({
      outcome,
      message: authCompletionFailureMessage(authError, outcome),
    });
    throw authError;
  }

  await closeConnectionBeforeRetry({ client, transport, logger, serverName });

  try {
    const connection = await reconnect();
    onAuthFlowCompleted?.({
      outcome: McpAuthOutcome.Success,
      message: 'Authentication successful',
    });
    return connection;
  } catch (reconnectError) {
    logger?.error('Authenticated reconnect failed', {
      name: serverName,
      error:
        reconnectError instanceof Error
          ? reconnectError.message
          : String(reconnectError),
    });
    onAuthFlowCompleted?.({
      outcome: McpAuthOutcome.Failed,
      message: authCompletionFailureMessage(
        reconnectError,
        McpAuthOutcome.Failed
      ),
    });
    throw reconnectError;
  }
}

export async function connectHttpClientWithOAuthDriver<
  TTransport extends HttpClientTransport,
>({
  transport,
  logger,
  serverName,
  transportType,
  connectionUrl,
  serverIdentity,
  connectTimeoutMs,
  clientInfo,
  plan,
  oauthDriver,
  onAuthFlowCompleted,
  budget,
  reconnect,
  createConnectionError,
}: {
  transport: TTransport;
  logger?: ILogger;
  serverName: string;
  transportType: 'http' | 'sse';
  connectionUrl: URL;
  serverIdentity?: string;
  /** What this attempt claimed of `budget`. */
  connectTimeoutMs: number;
  clientInfo?: Implementation;
  plan: McpEraPlan;
  oauthDriver?: McpOAuthDriver;
  onAuthFlowCompleted?: OnAuthFlowCompleted;
  /** Keeps a 401's interactive authorization off the connect clock. */
  budget: McpConnectBudget;
  reconnect: () => Promise<ConnectedHttpClient<TTransport>>;
  createConnectionError?: (error: unknown) => MetaError;
}): Promise<ConnectedHttpClient<TTransport>> {
  setTransportHandlers(transport, logger, serverName, {
    type: transportType,
    // origin+pathname only: userinfo, query, and hash can embed credentials.
    url: `${connectionUrl.origin}${connectionUrl.pathname}`,
    serverIdentity,
  });

  const probeTimeoutMs = mcpProtocolProbeTimeoutMs(
    McpProbeTransport.Http,
    connectTimeoutMs
  );
  const client = createMcpClient({
    clientInfo,
    plan,
    probeTimeoutMs,
    connectSessionAttempts: hasRefusalFallback(plan) ? 1 : undefined,
  });

  try {
    await connectClientWithTimeout({
      client,
      transport,
      serverName,
      // An HTTP probe that times out fails the connection instead of
      // falling back, so the probe and any `initialize` fallback share the
      // one budget a 2025 connect had.
      timeoutMs: connectTimeoutMs,
    });
  } catch (error) {
    // OAuth misconfigurations (missing client registration, configured-issuer
    // mismatch, authorization timeout, ...) are not transient connect failures.
    // Surface their actionable guidance verbatim instead of collapsing it into
    // "Failed to connect to MCP server".
    // The SDK wraps a failure of its protocol probe request in its own
    // error, so guidance thrown while the probe sends arrives as a cause.
    const guidance = findErrorCause(
      error,
      (cause) => cause instanceof McpOAuthGuidanceError
    );
    const isTerminalError =
      isSandboxBlockedMcpError(error) ||
      isMcpServerConnectTimeoutError(error) ||
      Boolean(guidance);

    let oauthRetry: ConnectedHttpClient<TTransport> | null = null;
    try {
      if (!isTerminalError) {
        oauthRetry = await maybeAuthenticateAndReconnect({
          error,
          oauthDriver,
          onAuthFlowCompleted,
          logger,
          serverName,
          transport,
          client,
          budget,
          reconnect,
        });
      }
    } finally {
      // connectClientWithTimeout already tore down a timed-out connection.
      if (!oauthRetry && !isMcpServerConnectTimeoutError(error)) {
        await closeAbandonedConnection({
          client,
          transport,
          logger,
          serverName,
        });
      }
    }

    if (oauthRetry) {
      return oauthRetry;
    }

    if (isTerminalError) {
      throw guidance ?? error;
    }

    if (isAuthRequiredError(error) && oauthDriver) {
      throw createAuthenticationRequiredError(serverName, error);
    }

    throw (
      createConnectionError?.(error) ??
      createConnectionMetaError(serverName, error)
    );
  }

  registerMcpLoggingHandler(client, logger, serverName);
  return { client, transport };
}
