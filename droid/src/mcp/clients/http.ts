import { McpAuthOutcome } from '@factory/droid-sdk-core/protocol/droid';

import { McpRemoteTransport } from '@/mcp/clients/http/enums';
import { authenticateBeforeConnect } from '@/mcp/clients/http/shared';
import { initializeSseClientConnection } from '@/mcp/clients/http/sse';
import { initializeStreamableHttpClientConnection } from '@/mcp/clients/http/streamableHttp';
import type {
  HttpClientTransport,
  InitializeHttpClientArgs,
  OnAuthFlowCompleted,
} from '@/mcp/clients/http/types';
import type { McpClient } from '@/mcp/clients/McpClient';
import { connectWithProtocolEra } from '@/mcp/clients/protocolEraConnect';
import { McpConnectBudget } from '@/mcp/clients/shared';
import { MCP_SERVER_CONNECT_TIMEOUT_MS } from '@/mcp/constants';
import { McpProbeTransport } from '@/mcp/enums';

export async function initializeHttpClient({
  serverArgs,
  logger,
  clientInfo,
  oauthDriver,
  onAuthFlowCompleted,
  onSessionRenewalSettled,
  transportKind,
  protocolEra,
  eraNegotiation,
  deadline,
}: InitializeHttpClientArgs): Promise<{
  client: McpClient;
  transport: HttpClientTransport;
}> {
  const connectionUrl = new URL(serverArgs.url);
  const resolvedTransportKind =
    transportKind ?? McpRemoteTransport.StreamableHttp;

  if (!transportKind) {
    logger?.debug('No MCP transport specified; defaulting to streamable HTTP', {
      name: serverArgs.name,
      url: connectionUrl.toString(),
    });
  }

  // Before the budget's clock starts; a caller deadline still binds.
  const authenticatedBeforeConnect = await authenticateBeforeConnect({
    oauthDriver,
    onAuthFlowCompleted,
    logger,
    serverName: serverArgs.name,
  });
  // An attempt's 401 retry reports its outcome here, and only one outcome is
  // passed on once the era attempts settle: an authorization whose
  // reconnect failed on the probe may still connect on a 2025 fallback.
  let attemptAuthOutcome: Parameters<OnAuthFlowCompleted>[0] | undefined;
  const holdAuthOutcome: OnAuthFlowCompleted = (result) => {
    attemptAuthOutcome = result;
  };

  const isSse = resolvedTransportKind === McpRemoteTransport.Sse;
  const timeoutMs =
    serverArgs.connectTimeoutMs ?? MCP_SERVER_CONNECT_TIMEOUT_MS;
  const budget = new McpConnectBudget(serverArgs.name, timeoutMs, deadline);
  const connecting = connectWithProtocolEra<{
    client: McpClient;
    transport: HttpClientTransport;
  }>({
    serverName: serverArgs.name,
    logger,
    protocolEra,
    transport: McpProbeTransport.Http,
    legacyTransport: isSse,
    eraNegotiation,
    budget,
    // Each attempt, its in-place probe and any 401 reconnect included, gets
    // only what the earlier attempts left of the budget.
    connect: (plan) =>
      isSse
        ? initializeSseClientConnection({
            serverArgs,
            logger,
            clientInfo,
            oauthDriver,
            onAuthFlowCompleted: holdAuthOutcome,
            connectionUrl,
            plan,
            budget,
          })
        : initializeStreamableHttpClientConnection({
            serverArgs,
            logger,
            clientInfo,
            oauthDriver,
            onAuthFlowCompleted: holdAuthOutcome,
            onSessionRenewalSettled,
            connectionUrl,
            plan,
            budget,
          }),
  });

  let connection: { client: McpClient; transport: HttpClientTransport };
  try {
    connection = await connecting;
  } catch (error) {
    if (attemptAuthOutcome) {
      onAuthFlowCompleted?.(attemptAuthOutcome);
    }
    throw error;
  }
  // Any authorization, user-initiated or after a 401, reports completion
  // once the connect succeeds; otherwise the TUI never leaves the
  // "authentication required" screen.
  if (authenticatedBeforeConnect || attemptAuthOutcome) {
    onAuthFlowCompleted?.({
      outcome: McpAuthOutcome.Success,
      message: 'Authentication successful',
    });
  }
  return connection;
}
