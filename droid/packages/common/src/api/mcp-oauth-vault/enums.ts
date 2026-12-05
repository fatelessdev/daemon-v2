/**
 * A member's connection to one organization MCP server, as Prem reports it.
 * Readers treat a value they do not know as `NotConnected`.
 */
export enum McpOAuthVaultConnectionStatus {
  NotConnected = 'not_connected',
  Connected = 'connected',
  /** The provider refused the stored refresh token; the member connects again. */
  NeedsReconnect = 'needs_reconnect',
  /** A refresh was sent but its result is unknown, so the grant is quarantined. */
  RefreshOutcomeUnknown = 'refresh_outcome_unknown',
  /** Prem cannot hold a grant for this server; machines keep local sign-in. */
  Ineligible = 'ineligible',
}

/**
 * Where a server in the member's catalog comes from. Readers treat a value
 * they do not know as absent.
 */
export enum McpOAuthVaultServerOrigin {
  /** The organization catalog. */
  Org = 'org',
  /** One of the member's user servers (cloud). */
  Personal = 'personal',
}

export enum McpOAuthVaultPath {
  Token = '/api/mcp/vault/token',
  Servers = '/api/mcp/vault/servers',
  Connect = '/api/mcp/vault/connect',
  Callback = '/api/mcp/vault/callback',
  Disconnect = '/api/mcp/vault/disconnect',
}

export enum McpOAuthClientPath {
  /** The OAuth client an organization admin set for one organization server. */
  OrgServer = '/api/organization/mcp-servers/:serverKey/oauth-client',
}

/** Where the provider callback of a connect goes after the browser receives it. */
export enum McpOAuthVaultConnectDelivery {
  /** The web callback page posts the code to Prem. */
  Web = 'web',
  /** The web callback page hands the code to the desktop app, which posts it. */
  Desktop = 'desktop',
}

/**
 * The `code` of a refused connect, callback or disconnect request. Readers
 * treat a code they do not know as a generic failure.
 */
export enum McpOAuthVaultErrorCode {
  ServerNotInCatalog = 'server_not_in_catalog',
  NoClientPath = 'no_client_path',
  EgressRefused = 'egress_refused',
  /** The protected resource metadata names a resource for another server. */
  ResourceMismatch = 'resource_mismatch',
  /** The connect attempt expired, was used, or belongs to another member. */
  AttemptNotFound = 'attempt_not_found',
  /**
   * The authorization server metadata names another issuer than the URL it
   * came from, or the RFC 9207 `iss` of the callback is not the attempt's
   * issuer.
   */
  IssuerMismatch = 'issuer_mismatch',
  /** The provider refused the client; a connect with `freshClient` registers a new one. */
  ClientRejected = 'client_rejected',
  /**
   * The provider refused the organization OAuth client an admin set; an admin
   * checks it. A connect with `freshClient` skips it until an admin saves it
   * again.
   */
  OrgClientRejected = 'org_client_rejected',
  /**
   * The authorization server is not the one the organization OAuth client
   * was first used with; an admin saves the client again.
   */
  ClientIssuerMismatch = 'client_issuer_mismatch',
  /**
   * An organization OAuth client write named a server URL that is no longer
   * the catalog URL of that server name; the admin reloads and checks it.
   */
  ServerChanged = 'server_changed',
  ExchangeFailed = 'exchange_failed',
  RedirectUriNotAllowed = 'redirect_uri_not_allowed',
  /**
   * Prem could not reach the authorization server and did not send the code;
   * the same callback can be sent again.
   */
  ProviderUnreachable = 'provider_unreachable',
  /**
   * The MCP server offers no client Factory can use (no organization OAuth
   * client, no CIMD, and no or a refused DCR); an organization admin adds an
   * OAuth client.
   */
  NeedsAdminSetup = 'needs_admin_setup',
}

/** Why Prem answers `Ineligible` for a server. */
export enum McpOAuthVaultIneligibleReason {
  /** The authorization server supports no pre-registered, CIMD or DCR client. */
  NoClientPath = 'no_client_path',
  /** An OAuth endpoint failed the egress guard. */
  EgressRefused = 'egress_refused',
  /** The provider issued no refresh token, so no lasting grant exists. */
  NoRefreshToken = 'no_refresh_token',
  /** The organization uses CMEK, which the vault key does not support. */
  Cmek = 'cmek',
}
