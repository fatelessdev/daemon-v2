import { McpOAuthTokenEndpointAuthMethod } from '@factory/droid-sdk-core/protocol/mcp-oauth';

export const MCP_OAUTH_CALLBACK_START_PORT = 54621;
export const MCP_OAUTH_CALLBACK_MAX_PORT_ATTEMPTS = 100;

/**
 * Public HTTPS client identifier served as Factory Droid's CIMD document.
 * Deliberately not under `/.well-known/`: RFC 8615 reserves that prefix for
 * IANA-registered suffixes, and the CIMD spec only requires an HTTPS URL.
 */
export const MCP_OAUTH_CLIENT_METADATA_URL =
  'https://api.factory.ai/mcp/oauth-client';
export const MCP_OAUTH_CLIENT_NAME = 'Factory Droid';
export const MCP_OAUTH_CLIENT_URI = 'https://app.factory.ai';
/** Token authentication method published by Factory Droid's public client. */
export const MCP_OAUTH_PUBLIC_CLIENT_TOKEN_ENDPOINT_AUTH_METHOD =
  McpOAuthTokenEndpointAuthMethod.None;
const MCP_OAUTH_CLIENT_LOGO_URI = 'https://app.factory.ai/logo-180.png';

const MCP_OAUTH_LOOPBACK_REDIRECT_URIS = [
  'http://127.0.0.1/callback',
  `http://127.0.0.1:${MCP_OAUTH_CALLBACK_START_PORT}/callback`,
  `http://127.0.0.1:${MCP_OAUTH_CALLBACK_START_PORT + 1}/callback`,
  `http://127.0.0.1:${MCP_OAUTH_CALLBACK_START_PORT + 2}/callback`,
] as const;

const MCP_OAUTH_HOSTED_CALLBACK_BASE_URLS = [
  'https://dev.app.factory.ai',
  'https://staging.app.factory.ai',
  'https://preprod.app.factory.ai',
  'https://app.factory.ai',
  'https://dev.app.eu.factory.ai',
  'https://staging.app.eu.factory.ai',
  'https://preprod.app.eu.factory.ai',
  'https://app.eu.factory.ai',
  'http://localhost:3002',
  'http://127.0.0.1:3002',
] as const;

const MCP_OAUTH_WEB_REDIRECT_URIS = MCP_OAUTH_HOSTED_CALLBACK_BASE_URLS.map(
  (baseUrl) => `${baseUrl}/mcp/oauth/callback`
);

/** Redirect URI allow-list published by Factory Droid's CIMD document. */
export const MCP_OAUTH_CLIENT_REDIRECT_URIS = [
  ...MCP_OAUTH_LOOPBACK_REDIRECT_URIS,
  ...MCP_OAUTH_WEB_REDIRECT_URIS,
] as const;

/**
 * DCR redirects cover every callback port so stored clients remain reusable
 * on servers that require exact redirect matching, independent of CIMD limits.
 */
export const MCP_OAUTH_DYNAMIC_CLIENT_REDIRECT_URIS = [
  ...Array.from(
    { length: MCP_OAUTH_CALLBACK_MAX_PORT_ATTEMPTS },
    (_, offset) =>
      `http://127.0.0.1:${MCP_OAUTH_CALLBACK_START_PORT + offset}/callback`
  ),
  ...MCP_OAUTH_WEB_REDIRECT_URIS,
] as const;

/** Public OAuth client metadata served from MCP_OAUTH_CLIENT_METADATA_URL. */
export const MCP_OAUTH_CLIENT_METADATA = {
  client_id: MCP_OAUTH_CLIENT_METADATA_URL,
  client_name: MCP_OAUTH_CLIENT_NAME,
  client_uri: MCP_OAUTH_CLIENT_URI,
  logo_uri: MCP_OAUTH_CLIENT_LOGO_URI,
  redirect_uris: MCP_OAUTH_CLIENT_REDIRECT_URIS,
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method:
    MCP_OAUTH_PUBLIC_CLIENT_TOKEN_ENDPOINT_AUTH_METHOD,
} as const;
