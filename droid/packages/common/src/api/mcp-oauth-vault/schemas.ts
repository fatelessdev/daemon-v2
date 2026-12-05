import { z } from 'zod';

import { McpOAuthTokenEndpointAuthMethod } from '@factory/droid-sdk-core/protocol/mcp-oauth';
import {
  isPostgresText,
  readableListSchema,
} from '@factory/droid-sdk-core/protocol/shared';

import {
  ORG_MCP_SERVER_NAME_MAX_LENGTH,
  ORG_MCP_SERVER_URL_MAX_LENGTH,
} from '../organization/mcp-servers/constants';
import { PrincipalKindSchema } from '../service-accounts/schemas';
import {
  MCP_OAUTH_CLIENT_ID_MAX_LENGTH,
  MCP_OAUTH_CLIENT_SCOPE_MAX_LENGTH,
  MCP_OAUTH_CLIENT_SCOPES_MAX_COUNT,
  MCP_OAUTH_CLIENT_SECRET_MAX_LENGTH,
  MCP_OAUTH_VAULT_AUTHORIZATION_CODE_MAX_LENGTH,
  MCP_OAUTH_VAULT_ISSUER_MAX_LENGTH,
  MCP_OAUTH_VAULT_PRINCIPAL_ID_MAX_LENGTH,
  MCP_OAUTH_VAULT_REDIRECT_URI_MAX_LENGTH,
  MCP_OAUTH_VAULT_STATE_MAX_LENGTH,
} from './constants';
import {
  McpOAuthVaultConnectDelivery,
  McpOAuthVaultConnectionStatus,
  McpOAuthVaultIneligibleReason,
  McpOAuthVaultServerOrigin,
} from './enums';

/**
 * An unknown status reads as not connected: an older client then keeps its
 * local sign-in instead of using or dropping a token it does not understand.
 * Prem reads its stored status with the same rule.
 */
export const McpOAuthVaultConnectionStatusReadSchema = z
  .nativeEnum(McpOAuthVaultConnectionStatus)
  .catch(McpOAuthVaultConnectionStatus.NotConnected);

const IneligibleReasonReadSchema = z
  .nativeEnum(McpOAuthVaultIneligibleReason)
  .optional()
  .catch(undefined);

/** Unix milliseconds. */
const TimestampReadSchema = z
  .number()
  .int()
  .nonnegative()
  .optional()
  .catch(undefined);

/** Postgres text cannot hold NUL or an unpaired surrogate; a lookup with one fails. */
const ServerNameRequestSchema = z
  .string()
  .min(1)
  .max(ORG_MCP_SERVER_NAME_MAX_LENGTH)
  .refine(isPostgresText, 'Use a server name without NUL characters.');

/** Compared with the grant's server URL as the exact string. */
const ServerUrlRequestSchema = z
  .string()
  .url()
  .max(ORG_MCP_SERVER_URL_MAX_LENGTH)
  .refine(isPostgresText, 'Use a server URL without NUL characters.');

const McpOAuthVaultServerStatusResponseSchema = z.object({
  /** The organization catalog key of the server. */
  serverName: z.string().min(1),
  /**
   * The exact server URL of the grant, which each token fetch compares. It
   * is not the RFC 8707 resource indicator sent to the authorization server.
   */
  serverUrl: z.string().min(1),
  status: McpOAuthVaultConnectionStatusReadSchema,
  /** Only with `Ineligible`. */
  reason: IneligibleReasonReadSchema,
  /** When the stored access token expires. */
  accessExpiresAt: TimestampReadSchema,
  /** Absent from a Prem that lists only organization servers. */
  origin: z.nativeEnum(McpOAuthVaultServerOrigin).optional().catch(undefined),
});

/**
 * The caller's own connection to each server in their catalog: the
 * organization servers and their user servers (cloud).
 */
export const McpOAuthVaultStatusListResponseSchema = z.object({
  servers: readableListSchema(McpOAuthVaultServerStatusResponseSchema),
});

/** `includePersonal=true` adds the member's user servers (cloud). */
export const McpOAuthVaultServersQuerySchema = z.object({
  includePersonal: z.string().optional(),
});

export const McpOAuthVaultConnectStartRequestSchema = z.object({
  serverName: ServerNameRequestSchema,
  /**
   * The server URL the caller showed. Prem refuses the connect when its
   * catalog now has another URL under the name. Older clients omit it.
   */
  serverUrl: ServerUrlRequestSchema.optional(),
  /**
   * The web callback page URL of the caller's deployment. Prem refuses a URI
   * it does not allow and later exchanges the code with this exact URI.
   */
  redirectUri: z.string().url().max(MCP_OAUTH_VAULT_REDIRECT_URI_MAX_LENGTH),
  /** Defaults to `Web`. */
  delivery: z.nativeEnum(McpOAuthVaultConnectDelivery).optional(),
  /**
   * Registers a new dynamic client instead of reusing a stored one, after
   * the provider refused the stored client.
   */
  freshClient: z.boolean().optional(),
});

export const McpOAuthVaultConnectStartResponseSchema = z.object({
  /** The provider URL the browser opens, with `state`, PKCE and `resource`. */
  authorizationUrl: z.string().url(),
  /**
   * The `state` in `authorizationUrl`, so a client can match the callback to
   * this connect without parsing the provider URL.
   */
  state: z.string().min(1),
});

/** The code and state the web callback page received from the provider. */
export const McpOAuthVaultCallbackRequestSchema = z.object({
  state: z.string().min(1).max(MCP_OAUTH_VAULT_STATE_MAX_LENGTH),
  code: z.string().min(1).max(MCP_OAUTH_VAULT_AUTHORIZATION_CODE_MAX_LENGTH),
  /**
   * The RFC 9207 `iss` callback parameter, or null when the redirect had
   * none. Required, so a client that drops it cannot pass for a provider
   * that sends none.
   */
  iss: z.string().min(1).max(MCP_OAUTH_VAULT_ISSUER_MAX_LENGTH).nullable(),
});

export const McpOAuthVaultCallbackResponseSchema = z.object({
  serverName: z.string().min(1),
  status: McpOAuthVaultConnectionStatusReadSchema,
  reason: IneligibleReasonReadSchema,
});

/**
 * A machine asks for the caller's access token. The principal comes from the
 * authenticated identity; the request names none.
 */
export const McpOAuthVaultTokenRequestSchema = z.object({
  serverName: ServerNameRequestSchema,
  serverUrl: ServerUrlRequestSchema,
  /**
   * The grant ID of a token the MCP server refused with 401, sent with
   * `staleGrantVersion`. A reconnect gives the grant a new ID, so Prem then
   * returns the new token without a refresh.
   */
  staleGrantId: z.string().uuid().optional(),
  /**
   * The grant version of that token. Prem refreshes only while this ID and
   * this version are still the stored ones.
   */
  staleGrantVersion: z.number().int().nonnegative().optional(),
});

/**
 * A token only with `Connected`. A reader that gets `Connected` without a
 * token treats the server as not connected.
 */
export const McpOAuthVaultTokenResponseSchema = z.object({
  status: McpOAuthVaultConnectionStatusReadSchema,
  reason: IneligibleReasonReadSchema,
  accessToken: z.string().min(1).optional().catch(undefined),
  /** Machines drop the token at this time. */
  accessExpiresAt: TimestampReadSchema,
  /** Sent back as `staleGrantId` after a 401. */
  grantId: z.string().min(1).optional().catch(undefined),
  /** Sent back as `staleGrantVersion` after a 401. */
  grantVersion: z.number().int().nonnegative().optional().catch(undefined),
});

/**
 * Erases the caller's grant for one server name at one exact server URL. A
 * grant with the same name at another URL stays.
 */
export const McpOAuthVaultDisconnectRequestSchema = z.object({
  serverName: ServerNameRequestSchema,
  serverUrl: ServerUrlRequestSchema,
});

export const McpOAuthVaultDisconnectResponseSchema = z.object({
  /** False when the caller had no grant for this server name and URL. */
  disconnected: z.boolean(),
});

export const McpOAuthVaultAdminRevokeRequestSchema = z.object({
  serverName: ServerNameRequestSchema,
  /** Omitted to revoke the grants of every member for the server. */
  principal: z
    .object({
      kind: PrincipalKindSchema,
      id: z.string().min(1).max(MCP_OAUTH_VAULT_PRINCIPAL_ID_MAX_LENGTH),
    })
    .optional(),
});

export const McpOAuthVaultAdminRevokeResponseSchema = z.object({
  revokedCount: z.number().int().nonnegative(),
});

/** RFC 6749 section 3.3 `scope-token`. */
const ScopeRequestSchema = z
  .string()
  .min(1)
  .max(MCP_OAUTH_CLIENT_SCOPE_MAX_LENGTH)
  .regex(/^[\x21\x23-\x5B\x5D-\x7E]+$/, 'Use RFC 6749 scope characters.');

/** The path of one organization server's client; `serverKey` is the server name. */
export const McpOAuthClientParamsSchema = z.object({
  serverKey: ServerNameRequestSchema,
});

/**
 * The server URL the admin saw with the server name. A save or remove is
 * refused once the catalog lists another URL for that name, so a client
 * meant for one provider never lands on its replacement.
 */
export const McpOAuthClientQuerySchema = z.object({
  serverUrl: ServerUrlRequestSchema,
});

/**
 * Sets the OAuth client of one organization MCP server. A new client, or a
 * new client ID, needs `clientSecret`; without it the stored secret stays.
 */
export const SetMcpOAuthClientRequestSchema = z.object({
  clientId: z
    .string()
    .min(1)
    .max(MCP_OAUTH_CLIENT_ID_MAX_LENGTH)
    .refine(isPostgresText, 'Use a client ID without NUL characters.'),
  clientSecret: z
    .string()
    .min(1)
    .max(MCP_OAUTH_CLIENT_SECRET_MAX_LENGTH)
    .refine(isPostgresText, 'Use a client secret without NUL characters.')
    .optional(),
  /** Omitted to pick a method from the authorization server metadata. */
  tokenEndpointAuthMethod: z
    .enum([
      McpOAuthTokenEndpointAuthMethod.ClientSecretBasic,
      McpOAuthTokenEndpointAuthMethod.ClientSecretPost,
    ])
    .optional(),
  /** Omitted or empty to use the scopes the MCP server asks for. */
  scopes: z
    .array(ScopeRequestSchema)
    .max(MCP_OAUTH_CLIENT_SCOPES_MAX_COUNT)
    .optional(),
});

const OptionalStringReadSchema = z.string().optional().catch(undefined);

/** The client without its secret; malformed optional fields read as absent. */
const McpOAuthClientSummaryResponseSchema = z.object({
  clientId: z.string().min(1),
  tokenEndpointAuthMethod: OptionalStringReadSchema,
  scopes: z.array(z.string()).optional().catch(undefined),
  /** The authorization server the client was first used with. */
  issuer: OptionalStringReadSchema,
  /** Whether a secret is stored; the secret itself never leaves Prem. */
  hasClientSecret: z.boolean().catch(false),
  /** When the provider refused the client. */
  rejectedAt: TimestampReadSchema,
  /** When a member's connect last got no refresh token: its tokens do not refresh. */
  lastNoRefreshTokenAt: TimestampReadSchema,
  /** How many members' connections use the client. */
  connectionCount: z.number().int().nonnegative().catch(0),
  updatedAt: TimestampReadSchema,
});

export const McpOAuthClientResponseSchema = z.object({
  /** Null when the server has no client. */
  client: McpOAuthClientSummaryResponseSchema.nullable().catch(null),
  /** The redirect URIs this deployment sends; the provider app must list one. */
  redirectUris: readableListSchema(z.string()),
});

export const DeleteMcpOAuthClientResponseSchema = z.object({
  /** False when the server had no client. */
  deleted: z.boolean(),
});
