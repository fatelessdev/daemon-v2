import { BackendRoute } from '@factory/common/api/backend';
import { logInfo } from '@factory/logging';
import { getErrorKind } from '@factory/utils/errors/errorCode';

import {
  getMcpBackendClient,
  readMcpAccountPrincipal,
} from '@/services/mcp/credentials/PremVaultSource';

import type { UserCloudMcpServersAnswer } from '@factory/runtime/settings';

/**
 * Asks Prem for the signed-in member's user servers (cloud), keyed by the
 * same organization and user as the vault's principal. Without a member or
 * a Prem that serves the list, no user server (cloud) applies.
 */
export async function requestUserCloudMcpServers(
  signal: AbortSignal
): Promise<UserCloudMcpServersAnswer> {
  const principal = await readMcpAccountPrincipal();
  if (!principal) return { principal: null };
  const client = getMcpBackendClient();
  if (
    !client.isRouteAvailable(BackendRoute.UserMcpServersList) ||
    !(await client.resolvePremBaseHost())
  ) {
    return { principal: null };
  }
  let response: Response;
  try {
    response = await client.request({
      route: BackendRoute.UserMcpServersList,
      identity: principal.identity,
      requireCredentials: true,
      init: { throwOnHttpError: false, signal },
    });
  } catch (error) {
    logInfo('[MCP] User servers (cloud) list request failed', {
      reason: getErrorKind(error),
    });
    return { principal: principal.key, response: undefined };
  }
  const body: unknown = await response.json().catch(() => undefined);
  return {
    principal: principal.key,
    response: { status: response.status, body },
  };
}
