import { RequestError } from '@agentclientprotocol/sdk/unstable';

import type { AcpMcpServerInput } from '@/acp/types';

import type { InitializeSessionParams } from '@factory/droid-sdk-core/protocol/droid';

type SessionMcpServer = NonNullable<
  InitializeSessionParams['mcpServers']
>[number];

/**
 * Convert an ACP v1 or v2 MCP server to the daemon session's MCP server shape.
 * The daemon merges these with the filesystem MCP config of the session.
 */
export function convertAcpMcpServer(
  server: AcpMcpServerInput
): SessionMcpServer {
  if ('command' in server) {
    return {
      name: server.name,
      command: server.command,
      args: server.args ?? [],
      env: Object.fromEntries(
        (server.env ?? []).map((envVar) => [envVar.name, envVar.value])
      ),
    };
  }

  // MCP over ACP needs the client to carry MCP traffic; this agent does not
  // advertise the `mcpCapabilities.acp` capability for it.
  if (server.type === 'acp') {
    throw RequestError.invalidParams(
      { name: server.name },
      'MCP servers with the acp transport are not supported'
    );
  }

  return {
    type: server.type,
    name: server.name,
    url: server.url,
    headers: server.headers ?? [],
  };
}
