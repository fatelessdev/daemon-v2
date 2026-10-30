import { MetaError } from '@factory/logging/errors';

import type {
  ClosedStdioTransportPhase,
  McpToolListRejection,
} from '@/mcp/enums';

import type { SdkErrorCode } from '@modelcontextprotocol/client';

/** A stdio tool call failed because the server process's transport closed. */
export class McpStdioTransportClosedError extends MetaError {
  constructor(
    readonly serverName: string,
    readonly toolName: string,
    readonly phase: ClosedStdioTransportPhase,
    cause: unknown
  ) {
    super('Stdio MCP server transport closed', {
      name: serverName,
      toolName,
      stage: phase,
      cause,
    });
    this.name = 'McpStdioTransportClosedError';
    Object.setPrototypeOf(this, McpStdioTransportClosedError.prototype);
  }
}

/**
 * A server answered tools/list with a response the client rejected, as
 * opposed to a request that failed (network, timeout, server error).
 *
 * It deliberately carries no `cause`: the SDK's error quotes server-chosen
 * values (an unsupported `resultType` verbatim), and logging ships the whole
 * cause chain to remote telemetry. Only the SDK's own error code is kept.
 */
export class McpInvalidToolListError extends MetaError {
  constructor(
    serverName: string,
    readonly rejection: McpToolListRejection,
    code?: SdkErrorCode
  ) {
    super('The MCP server returned an invalid tools/list result', {
      name: serverName,
      reason: rejection,
      ...(code === undefined ? {} : { code }),
    });
    this.name = 'McpInvalidToolListError';
    Object.setPrototypeOf(this, McpInvalidToolListError.prototype);
  }
}

/** A server connect did not finish within its connect timeout or deadline. */
export class McpServerConnectTimeoutError extends MetaError {
  constructor(serverName: string, timeoutMs: number) {
    super(`MCP server connection timed out after ${timeoutMs / 1000} seconds`, {
      name: serverName,
      timeout: timeoutMs,
    });
    this.name = 'McpServerConnectTimeoutError';
    Object.setPrototypeOf(this, McpServerConnectTimeoutError.prototype);
  }
}
