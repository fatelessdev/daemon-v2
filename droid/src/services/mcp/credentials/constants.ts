import { McpVaultCacheState } from '@/services/mcp/credentials/enums';
import type { McpVaultGuidanceState } from '@/services/mcp/credentials/types';

/** How long a connect or request waits for Prem before it gives up. */
export const MCP_VAULT_TOKEN_FETCH_TIMEOUT_MS = 5_000;

/** How long "no grant" and "connect again" answers stand before Prem is asked again. */
export const MCP_VAULT_ANSWER_TTL_MS = 30_000;

/** How long a token is used when Prem gives no expiry for it. */
export const MCP_VAULT_UNKNOWN_EXPIRY_MS = 5 * 60_000;

/** The first wait after Prem fails to answer; it doubles with each failure. */
export const MCP_VAULT_OUTAGE_BACKOFF_BASE_MS = 5_000;

/** The longest wait after Prem fails to answer, Retry-After included. */
export const MCP_VAULT_OUTAGE_BACKOFF_MAX_MS = 5 * 60_000;

/** Guidance that ends a request when Prem holds the grant but gives no token. */
export const MCP_VAULT_GUIDANCE_MESSAGES: Record<
  McpVaultGuidanceState,
  string
> = {
  [McpVaultCacheState.Unavailable]:
    'Factory cannot get a new token for this server. Try again later.',
  [McpVaultCacheState.Reconnect]:
    'Reconnect this server on the web, or sign in here with /mcp.',
};

/** The `reason` of the guidance error for each state, for telemetry and callers. */
export const MCP_VAULT_GUIDANCE_REASONS: Record<McpVaultGuidanceState, string> =
  {
    [McpVaultCacheState.Unavailable]: 'vault_unavailable',
    [McpVaultCacheState.Reconnect]: 'vault_reconnect',
  };

/**
 * The Reconnect guidance for a request to a connected server, whose /mcp
 * menu offers no sign-in.
 */
export const MCP_VAULT_RECONNECT_ON_WEB_MESSAGE =
  'Reconnect this server on the web.';

/**
 * Guidance when the vault holds no grant for a server that exists only in
 * the member's Factory account. Only the vault may hold its credential: a
 * device sign-in would leave a token that outlives the account entry.
 */
export const MCP_VAULT_CONNECT_IN_ACCOUNT_MESSAGE =
  'Connect this server in your Factory account.';

export const MCP_VAULT_CONNECT_IN_ACCOUNT_REASON = 'vault_connect_in_account';

/**
 * Guidance when Prem refuses the vault itself to the member, as when the
 * organization turns MCP Cloud off. A server that exists only in the
 * member's Factory account then gets no request at all, not one without a
 * token.
 */
export const MCP_VAULT_NOT_SERVED_MESSAGE =
  'Factory does not serve the servers in your Factory account here right now.';

export const MCP_VAULT_NOT_SERVED_REASON = 'vault_not_served';

/** The Reconnect guidance for such a server, which offers no sign-in here. */
export const MCP_VAULT_RECONNECT_IN_ACCOUNT_MESSAGE =
  'Reconnect this server in your Factory account.';
