import {
  SdkError,
  SdkErrorCode,
  SdkHttpError,
  StreamableHTTPClientTransport,
} from '@modelcontextprotocol/client';

import { HttpStatusCode } from '@factory/logging/errors';

import {
  connectHttpClientWithOAuthDriver,
  createAuthenticationRequiredError,
  createConnectionMetaError,
  createMcpOAuthFetch,
  getTransportOptions,
} from '@/mcp/clients/http/shared';
import type {
  ConnectedHttpClient,
  HttpClientTransport,
  StreamableHttpConnectionArgs,
} from '@/mcp/clients/http/types';
import {
  MCP_LEGACY_HANDSHAKE_REJECTION_STATUSES,
  MCP_SERVER_CONNECT_TIMEOUT_MS,
} from '@/mcp/constants';
import { createSandboxedMcpFetch } from '@/mcp/sandbox';
import type { McpOAuthDriver } from '@/services/mcp/oauth/core/driver';

import type { FetchLike } from '@modelcontextprotocol/client';

interface StreamableHttpResponseTracker {
  firstFailedResponseStatus?: number;
  authRequiredResponseStatus?: number;
}

function normalizePathname(pathname: string): string {
  return pathname.length > 1 && pathname.endsWith('/')
    ? pathname.slice(0, -1)
    : pathname;
}

function isTrackedConnectionRequest(
  requestUrl: URL,
  connectionUrl: URL
): boolean {
  return (
    requestUrl.origin === connectionUrl.origin &&
    normalizePathname(requestUrl.pathname) ===
      normalizePathname(connectionUrl.pathname)
  );
}

function isRedirectStatus(status: number): boolean {
  return status >= 300 && status < 400;
}

function isAuthRequiredStatus(status: number): boolean {
  return (
    status === HttpStatusCode.Unauthorized ||
    status === HttpStatusCode.Forbidden
  );
}

/**
 * Records the first failed status the transport receives for the connection
 * endpoint. It wraps the composed fetch, not the OAuth fetch: the sandbox
 * follows redirects itself, so the OAuth fetch sees each hop under the hop's
 * own URL and none after a cross-origin hop, while the transport sees only
 * the final response to the endpoint it requested.
 */
function trackFirstFailedResponse(
  fetchFn: FetchLike,
  connectionUrl: URL,
  responseTracker: StreamableHttpResponseTracker
): FetchLike {
  return async (input, init) => {
    const response = await fetchFn(input, init);
    if (
      !response.ok &&
      // A 3xx the fetch did not follow is not the endpoint's failure.
      !isRedirectStatus(response.status) &&
      responseTracker.firstFailedResponseStatus === undefined &&
      isTrackedConnectionRequest(
        new URL(typeof input === 'string' ? input : input.href),
        connectionUrl
      )
    ) {
      responseTracker.firstFailedResponseStatus = response.status;
    }
    return response;
  };
}

/**
 * A 202 acknowledges a notification or a response. To `server/discover` it
 * carries none of the result the request needs, and the SDK would wait for
 * one until the connect timeout. Thrown as the transport's unexpected-content
 * error, it reaches negotiation as an unusable reply, which an auto probe
 * takes for a 2025 server. The SDK sets `Mcp-Method` from the body, and only
 * on requests carrying a protocol-version envelope, so `initialize`,
 * notifications and OAuth requests never match.
 */
function rejectAcceptedDiscover(fetchFn: FetchLike): FetchLike {
  return async (input, init) => {
    const response = await fetchFn(input, init);
    if (
      response.status !== HttpStatusCode.Accepted ||
      init?.method !== 'POST' ||
      new Headers(init.headers).get('mcp-method') !== 'server/discover'
    ) {
      return response;
    }
    await response.body?.cancel().catch(() => {});
    throw new SdkError(
      SdkErrorCode.ClientHttpUnexpectedContent,
      'The server answered server/discover with HTTP 202 and no result',
      { status: response.status }
    );
  };
}

function createStreamableHttpTransport({
  serverName,
  url,
  headers,
  oauthDriver,
}: {
  serverName: string;
  url: URL;
  headers?: Record<string, string>;
  oauthDriver?: McpOAuthDriver;
}): {
  responseTracker: StreamableHttpResponseTracker;
  transport: StreamableHTTPClientTransport;
} {
  const responseTracker: StreamableHttpResponseTracker = {};
  const oauthFetch = createMcpOAuthFetch({
    serverName,
    oauthDriver,
    onResponse: (requestUrl, response) => {
      if (
        isTrackedConnectionRequest(requestUrl, url) &&
        isAuthRequiredStatus(response.status) &&
        responseTracker.authRequiredResponseStatus === undefined
      ) {
        responseTracker.authRequiredResponseStatus = response.status;
      }
    },
  });
  const sandboxedFetch = createSandboxedMcpFetch({
    serverName,
    connectionUrl: url,
    baseFetch: oauthFetch,
  });

  return {
    responseTracker,
    transport: new StreamableHTTPClientTransport(url, {
      ...getTransportOptions({
        headers,
      }),
      fetch: rejectAcceptedDiscover(
        trackFirstFailedResponse(
          sandboxedFetch ?? oauthFetch,
          url,
          responseTracker
        )
      ),
    }),
  };
}

function createExplicitSseHintMessage(): string {
  return 'Failed to connect to MCP server. The remote endpoint rejected streamable HTTP. If this server uses SSE, configure it with `type: "sse"` or add it with `--type sse`.';
}

function shouldHintExplicitSseConfiguration(
  responseTracker: StreamableHttpResponseTracker
): boolean {
  return (
    responseTracker.firstFailedResponseStatus ===
    HttpStatusCode.MethodNotAllowed
  );
}

const SERVER_REJECTION_REASON_MAX_LENGTH = 200;

function parseJsonErrorReason(body: string): string | undefined {
  if (!body.startsWith('{')) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  if (!parsed || typeof parsed !== 'object') {
    return undefined;
  }
  for (const key of ['error_description', 'message', 'error']) {
    const value: unknown = Reflect.get(parsed, key);
    if (typeof value === 'string' && value.trim()) {
      return value;
    }
  }
  return undefined;
}

/**
 * The SDK's SdkHttpError carries the HTTP status and the raw response body.
 * Servers that accept the OAuth token but reject the user (e.g. Glean's "Not
 * enough user permissions") only explain themselves there, so keep a short,
 * sanitized copy for the user-facing error.
 */
function getServerRejection(
  error: unknown
): { status: number; reason: string } | undefined {
  if (!(error instanceof SdkHttpError)) {
    return undefined;
  }
  const { status } = error;
  if (!Number.isInteger(status) || status < 400 || status > 599) {
    return undefined;
  }
  const text: unknown = error.data.text;
  const body = (
    typeof text === 'string'
      ? text
      : error.message.replace(/^Error POSTing to endpoint: /, '')
  ).trim();
  // Control characters (terminal escapes included) never belong in a UI string.
  const reason = Array.from(parseJsonErrorReason(body) ?? body, (char) => {
    const code = char.charCodeAt(0);
    return code < 0x20 || code === 0x7f ? ' ' : char;
  })
    .join('')
    .replace(/\s+/g, ' ')
    .trim();
  // An HTML error page is noise, not a reason.
  if (!reason || reason.startsWith('<')) {
    return undefined;
  }
  return {
    status,
    reason:
      reason.length > SERVER_REJECTION_REASON_MAX_LENGTH
        ? `${reason.slice(0, SERVER_REJECTION_REASON_MAX_LENGTH)}…`
        : reason,
  };
}

function createConnectionFailureMessage(
  error: unknown,
  responseTracker: StreamableHttpResponseTracker
): string | undefined {
  if (shouldHintExplicitSseConfiguration(responseTracker)) {
    return createExplicitSseHintMessage();
  }
  const rejection = getServerRejection(error);
  if (!rejection) {
    return undefined;
  }
  return `Failed to connect to MCP server. The server responded with HTTP ${rejection.status}: ${rejection.reason}`;
}

function createStreamableHttpConnectionError({
  serverName,
  error,
  responseTracker,
  oauthDriver,
}: {
  serverName: string;
  error: unknown;
  responseTracker: StreamableHttpResponseTracker;
  oauthDriver?: McpOAuthDriver;
}) {
  if (oauthDriver && responseTracker.authRequiredResponseStatus !== undefined) {
    return createAuthenticationRequiredError(serverName, error);
  }

  return createConnectionMetaError(
    serverName,
    error,
    createConnectionFailureMessage(error, responseTracker)
  );
}

export async function initializeStreamableHttpClientConnection({
  serverArgs,
  logger,
  clientInfo,
  oauthDriver,
  onAuthFlowCompleted,
  onSessionRenewalSettled,
  connectionUrl,
  plan,
  budget,
}: StreamableHttpConnectionArgs): Promise<
  ConnectedHttpClient<HttpClientTransport>
> {
  const { name: serverName, headers, serverIdentity } = serverArgs;
  const connectTimeoutMs = budget.claimRemainingMs();
  const { responseTracker, transport } = createStreamableHttpTransport({
    serverName,
    url: connectionUrl,
    headers,
    oauthDriver,
  });

  // The SDK opens its notification stream beside the first request after
  // `initialize`, so a cold connect needs two sockets; warm the second one
  // during the initialize round trip instead of on the first turn's path.
  // Sandbox policy applies; OAuth and the response tracker do not, so a
  // refused OPTIONS never counts as the connection's first failure.
  const MCP_OPTIONS_PREWARM_MAX_BYTES = 64 * 1024;
  void (async () => {
    const prewarmFetch =
      createSandboxedMcpFetch({ serverName, connectionUrl }) ??
      globalThis.fetch;
    const signal = AbortSignal.timeout(
      Math.min(connectTimeoutMs, MCP_SERVER_CONNECT_TIMEOUT_MS)
    );
    const response = await prewarmFetch(connectionUrl, {
      method: 'OPTIONS',
      signal,
    });
    const reader = response.body?.getReader();
    if (!reader) return;
    try {
      signal.throwIfAborted();
      let bytesRead = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        bytesRead += value.byteLength;
        if (bytesRead > MCP_OPTIONS_PREWARM_MAX_BYTES) {
          await reader.cancel();
          break;
        }
      }
    } catch (error) {
      if (signal.aborted) await reader.cancel().catch(() => {});
      throw error;
    } finally {
      reader.releaseLock();
    }
  })().catch(() => {});

  const connection = await connectHttpClientWithOAuthDriver({
    transport,
    logger,
    serverName,
    transportType: 'http',
    connectionUrl,
    serverIdentity,
    connectTimeoutMs,
    clientInfo,
    plan,
    oauthDriver,
    onAuthFlowCompleted,
    budget,
    reconnect: () =>
      initializeStreamableHttpClientConnection({
        serverArgs,
        logger,
        clientInfo,
        oauthDriver,
        onAuthFlowCompleted,
        onSessionRenewalSettled,
        connectionUrl,
        plan,
        budget,
      }),
    createConnectionError: (error) =>
      createStreamableHttpConnectionError({
        serverName,
        error,
        responseTracker,
        oauthDriver,
      }),
  });
  if (connection.transport === transport) {
    const { client } = connection;
    // A 2025 server that forgets a session (restart, idle expiry, a gateway
    // forcing re-authentication) answers 404 to its `Mcp-Session-Id`, and the
    // spec has the client start a new one. Every request on the dead session
    // waits on this one renewal, so the connect timeout bounds it rather than
    // any one caller's deadline.
    transport.onsessionexpired = () =>
      client.renewSession({ timeout: connectTimeoutMs }).then(
        () => onSessionRenewalSettled?.(undefined),
        (error: unknown) => {
          onSessionRenewalSettled?.({
            status: error instanceof SdkHttpError ? error.status : undefined,
          });
          throw error;
        }
      );
  }
  // The SDK reads any probe status but 401, 403 and 5xx as a 2025 server and
  // initializes in place; only a 400, 404 or 405 is a reply a 2025 server
  // gives instead of an answer. A 401 reconnect reports for itself.
  const firstFailedStatus = responseTracker.firstFailedResponseStatus;
  return connection.transport === transport &&
    connection.client.getProtocolEra() === 'legacy' &&
    firstFailedStatus !== undefined &&
    !MCP_LEGACY_HANDSHAKE_REJECTION_STATUSES.has(firstFailedStatus)
    ? { ...connection, eraInconclusive: true }
    : connection;
}
