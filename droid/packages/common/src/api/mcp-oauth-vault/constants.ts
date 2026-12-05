/** Longest authorization code a callback accepts. */
export const MCP_OAUTH_VAULT_AUTHORIZATION_CODE_MAX_LENGTH = 4096;

/** Longest OAuth `state` a callback accepts. */
export const MCP_OAUTH_VAULT_STATE_MAX_LENGTH = 512;

/** Longest RFC 9207 `iss` a callback accepts. */
export const MCP_OAUTH_VAULT_ISSUER_MAX_LENGTH = 2048;

/** Longest redirect URI a connect accepts. */
export const MCP_OAUTH_VAULT_REDIRECT_URI_MAX_LENGTH = 2048;

/**
 * Starts the nonce in the `state` of a vault connect. A desktop delivery
 * adds its own prefix in front, through `encodeDeliveryState`.
 */
export const MCP_OAUTH_VAULT_STATE_PREFIX = 'vault.';

/**
 * Query a client sends to have the vault server list include the member's
 * user servers (cloud). Clients from before `origin` omit it, so they still
 * get only organization servers and never show a user server as one.
 */
export const MCP_OAUTH_VAULT_INCLUDE_PERSONAL_QUERY = 'includePersonal=true';

/** Longest client ID an organization OAuth client accepts. */
export const MCP_OAUTH_CLIENT_ID_MAX_LENGTH = 2048;

/** Longest client secret an organization OAuth client accepts. */
export const MCP_OAUTH_CLIENT_SECRET_MAX_LENGTH = 4096;

/** Most scopes an organization OAuth client requests. */
export const MCP_OAUTH_CLIENT_SCOPES_MAX_COUNT = 100;

/** Longest scope an organization OAuth client requests. */
export const MCP_OAUTH_CLIENT_SCOPE_MAX_LENGTH = 256;

/** Longest principal ID an admin revoke accepts. */
export const MCP_OAUTH_VAULT_PRINCIPAL_ID_MAX_LENGTH = 256;

/**
 * A token fetch refreshes a grant whose access token expires this soon, so a
 * machine that asks again inside this window gets a fresh token.
 */
export const MCP_OAUTH_VAULT_REFRESH_WINDOW_MS = 5 * 60 * 1000;
