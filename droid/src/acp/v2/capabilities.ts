import { getAcpAuthMethodCatalog } from '@/acp/AcpAgent';

import type {
  AgentCapabilities,
  AuthMethod,
  McpCapabilities,
} from '@agentclientprotocol/sdk/experimental/v2';

/**
 * MCP server transports supported by Droid on ACP v2.
 * SSE is removed in ACP v2; only stdio and Streamable HTTP are supported.
 */
export function buildV2McpCapabilities(): McpCapabilities {
  return {
    stdio: {},
    http: {},
  };
}

/**
 * Capabilities advertised by Droid on ACP v2 `initialize`.
 *
 * ACP v2's `capabilities.session` object signals support for the full baseline
 * session method set (including `session/resume`). Keep it omitted until all
 * baseline session methods are wired on the v2 adapter.
 */
export function buildV2AgentCapabilities(): AgentCapabilities {
  return {};
}

/**
 * Typed ACP v2 authentication methods advertised on `initialize`.
 * Derived from the shared ACP auth method catalog in `AcpAgent`.
 */
export function buildV2AuthMethods(): AuthMethod[] {
  return getAcpAuthMethodCatalog().map((method) => ({
    type: 'agent',
    methodId: method.id,
    name: method.name,
    description: method.description,
  }));
}
