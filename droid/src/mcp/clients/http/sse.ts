import { SSEClientTransport } from '@modelcontextprotocol/client';

import {
  connectHttpClientWithOAuthDriver,
  createMcpOAuthFetch,
  getTransportOptions,
} from '@/mcp/clients/http/shared';
import type {
  ConnectedHttpClient,
  HttpConnectionArgs,
} from '@/mcp/clients/http/types';
import { createSandboxedMcpFetch } from '@/mcp/sandbox';
import { redactMcpUrlForTelemetry } from '@/mcp/utils';
import type { McpOAuthDriver } from '@/services/mcp/oauth/core/driver';

function createSseTransport({
  serverName,
  url,
  headers,
  oauthDriver,
}: {
  serverName: string;
  url: URL;
  headers?: Record<string, string>;
  oauthDriver?: McpOAuthDriver;
}): SSEClientTransport {
  const oauthFetch = createMcpOAuthFetch({ serverName, oauthDriver });
  const sandboxedFetch = createSandboxedMcpFetch({
    serverName,
    connectionUrl: url,
    baseFetch: oauthFetch,
  });

  return new SSEClientTransport(url, {
    ...getTransportOptions({
      headers,
    }),
    fetch: sandboxedFetch ?? oauthFetch,
  });
}

export async function initializeSseClientConnection({
  serverArgs,
  logger,
  clientInfo,
  oauthDriver,
  onAuthFlowCompleted,
  connectionUrl,
  plan,
  budget,
}: HttpConnectionArgs): Promise<ConnectedHttpClient<SSEClientTransport>> {
  const { name: serverName, url, headers, serverIdentity } = serverArgs;
  const connectTimeoutMs = budget.claimRemainingMs();
  logger?.info('Using SSE MCP transport', {
    name: serverName,
    url: redactMcpUrlForTelemetry(url),
  });

  const transport = createSseTransport({
    serverName,
    url: connectionUrl,
    headers,
    oauthDriver,
  });

  return connectHttpClientWithOAuthDriver({
    transport,
    logger,
    serverName,
    transportType: 'sse',
    connectionUrl,
    serverIdentity,
    connectTimeoutMs,
    clientInfo,
    plan,
    oauthDriver,
    onAuthFlowCompleted,
    budget,
    reconnect: () =>
      initializeSseClientConnection({
        serverArgs,
        logger,
        clientInfo,
        oauthDriver,
        onAuthFlowCompleted,
        connectionUrl,
        plan,
        budget,
      }),
  });
}
