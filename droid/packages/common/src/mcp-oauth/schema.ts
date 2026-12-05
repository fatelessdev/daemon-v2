import { z } from 'zod';

/** Authorization server metadata as a grant stores it; read back through the MCP SDK schemas. */
export const AuthorizationServerMetadataSchema = z.record(
  z.string(),
  z.unknown()
);

const McpOAuthClientInformationSchema = z.object({
  client_id: z.string().min(1),
  client_secret: z.string().optional(),
  client_id_issued_at: z.number().optional(),
  client_secret_expires_at: z.number().optional(),
  redirect_uris: z.array(z.string().url()).optional(),
  token_endpoint_auth_method: z.string().optional(),
  grant_types: z.array(z.string()).optional(),
  response_types: z.array(z.string()).optional(),
});

const McpOAuthStoredTokensSchema = z.object({
  access_token: z.string().min(1),
  token_type: z.string().default('Bearer'),
  refresh_token: z.string().optional(),
  expiresAt: z.number().int().positive().optional(),
  scope: z.string().optional(),
});

export const McpOAuthServerCredentialSchema = z.object({
  serverName: z.string().min(1),
  serverUrl: z.string().url(),
  authorizationServerIssuer: z.string().url().optional(),
  authorizationServerMetadata: AuthorizationServerMetadataSchema.optional(),
  clientInformation: McpOAuthClientInformationSchema,
  resource: z.string().url().optional(),
  tokens: McpOAuthStoredTokensSchema.optional(),
});

export type McpOAuthClientInformation = z.infer<
  typeof McpOAuthClientInformationSchema
>;

export type McpOAuthStoredTokens = z.infer<typeof McpOAuthStoredTokensSchema>;

export type McpOAuthServerCredential = z.infer<
  typeof McpOAuthServerCredentialSchema
>;
