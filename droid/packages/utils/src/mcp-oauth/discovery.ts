import { discoverAuthorizationServerMetadata } from '@modelcontextprotocol/sdk/client/auth.js';
import { OAuthMetadataSchema } from '@modelcontextprotocol/sdk/shared/auth.js';

import {
  MCP_OAUTH_CLIENT_METADATA,
  MCP_OAUTH_CLIENT_NAME,
  MCP_OAUTH_CLIENT_URI,
  McpOAuthAuthorizationResponseIssuerFailure,
} from '@factory/common/mcp-oauth';
import { McpOAuthTokenEndpointAuthMethod } from '@factory/droid-sdk-core/protocol/mcp-oauth';

import { isRecord } from '../json/records';

import type { McpOAuthAuthorizationChallenge } from '@factory/common/mcp-oauth';
import type { AuthorizationResponseIssuerParameter } from '@factory/droid-sdk-core/protocol/droid';
import type {
  AuthorizationServerMetadata,
  OAuthClientMetadata,
  OAuthProtectedResourceMetadata,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';

// Discovery and client selection rules shared by every MCP OAuth client. The
// caller owns network policy (through `fetchFn`), feature gates, logging and
// the errors it shows, so this module must not import any of them.

/**
 * One auth-param (RFC 9110 section 11.2). It is read before anything else,
 * because a token68 such as "realm=" can look like one.
 */
const AUTH_PARAM =
  /^([!#$%&'*+.^`|~\w-]+)\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^\s,"]*))/;
/** A new challenge: its auth-scheme, then spaces and its first element. */
const AUTH_SCHEME_START = /^([!#$%&'*+.^`|~\w-]+)\s+(?=[^\s,])/;
/** Any other list element: a token68, a bare auth-scheme or stray text. */
const OTHER_ELEMENT = /^(?:"(?:[^"\\]|\\.)*"?|[^\s,"]+)/;
const LIST_SEPARATOR = /^[\s,]+/;
/** The only auth-param form the CLI read before this parser. */
const CLI_PARAM_FORM = /^[a-z_]+="/;

/**
 * Parses the Bearer challenge fields used by MCP OAuth discovery and retries.
 * The header can list several challenges, and a gateway can add a Bearer
 * challenge of its own before the MCP server's, so each field comes from the
 * last Bearer challenge that has it, as the CLI read it before. An element
 * that is neither an auth-param nor a new challenge, such as a token68, keeps
 * the current challenge, because the CLI read the fields after it too. A
 * value in the form the CLI read wins over a value in any other form.
 */
export function parseAuthorizationChallenge(
  headerValue: string | null
): McpOAuthAuthorizationChallenge | undefined {
  const params = new Map<string, string>();
  const cliFormParams = new Map<string, string>();
  let scheme: string | undefined;
  let sawBearer = false;
  let rest = (headerValue ?? '').replace(LIST_SEPARATOR, '');
  while (rest) {
    const param = AUTH_PARAM.exec(rest);
    const start = param ? null : AUTH_SCHEME_START.exec(rest);
    let element: string;
    if (param) {
      const [whole, name, quoted, token] = param;
      if (scheme === 'bearer' && name !== undefined) {
        const value = quoted?.replaceAll(/\\(.)/g, '$1') ?? token ?? '';
        params.set(name.toLowerCase(), value);
        if (CLI_PARAM_FORM.test(whole)) cliFormParams.set(name, value);
      }
      element = whole;
    } else if (start) {
      scheme = start[1]?.toLowerCase();
      element = start[0];
    } else {
      element = OTHER_ELEMENT.exec(rest)?.[0] ?? rest;
      // A bare auth-scheme, as in "Basic realm=x, Bearer".
      if (scheme === undefined || element.toLowerCase() === 'bearer') {
        scheme = element.toLowerCase();
      }
    }
    sawBearer ||= scheme === 'bearer';
    rest = rest.slice(element.length).replace(LIST_SEPARATOR, '');
  }
  if (!sawBearer) {
    return undefined;
  }

  const field = (name: string) => cliFormParams.get(name) ?? params.get(name);
  return {
    resourceMetadataUrl: field('resource_metadata'),
    scope: field('scope'),
    error: field('error'),
  };
}

/**
 * The protected resource metadata URL a challenge names, only when it is an
 * HTTP(S) URL on the MCP server's own origin.
 */
export function resourceMetadataDiscoveryOptions(
  serverUrl: string,
  challenge?: McpOAuthAuthorizationChallenge
): { resourceMetadataUrl: URL } | undefined {
  if (!challenge?.resourceMetadataUrl) {
    return undefined;
  }

  if (!URL.canParse(challenge.resourceMetadataUrl)) {
    return undefined;
  }
  const resourceMetadataUrl = new URL(challenge.resourceMetadataUrl);

  if (
    resourceMetadataUrl.origin !== new URL(serverUrl).origin ||
    (resourceMetadataUrl.protocol !== 'https:' &&
      resourceMetadataUrl.protocol !== 'http:')
  ) {
    return undefined;
  }

  return { resourceMetadataUrl };
}

/** RFC 7009 revocation fields, validated as RFC 8414 metadata would be. */
const RevocationMetadataSchema = OAuthMetadataSchema.pick({
  revocation_endpoint: true,
  revocation_endpoint_auth_methods_supported: true,
});

/**
 * The SDK's OpenID Connect discovery schema strips fields it does not list,
 * including RFC 9207 `authorization_response_iss_parameter_supported` and the
 * revocation fields. Without the flag, an OIDC-only server that requires
 * `iss` could omit it unnoticed, and without the revocation endpoint no token
 * is revoked, so both are read from the raw response the SDK parsed.
 */
export async function discoverAuthorizationServerMetadataWithIssuerParameter(
  authorizationServerUrl: string | URL,
  fetchFn: FetchLike | undefined
): Promise<AuthorizationServerMetadata | undefined> {
  const baseFetch = fetchFn ?? globalThis.fetch;
  let body: unknown;
  const observingFetch: FetchLike = async (input, init) => {
    const response = await baseFetch(input, init);
    if (response.ok) {
      // The SDK returns the first successful response, so the last one
      // observed is the one it parsed.
      body = await response
        .clone()
        .json()
        .catch(() => undefined);
    }
    return response;
  };
  const metadata = await discoverAuthorizationServerMetadata(
    authorizationServerUrl,
    { fetchFn: observingFetch }
  );
  if (!metadata) return metadata;
  return {
    ...metadata,
    ...RevocationMetadataSchema.safeParse(body).data,
    ...(isRecord(body) &&
      body.authorization_response_iss_parameter_supported === true && {
        authorization_response_iss_parameter_supported: true,
      }),
  };
}

/**
 * `withSlash` is `withoutSlash` plus `/`, and that `/` is the whole path:
 * the normalized URL of `withoutSlash` is exactly `withSlash`, so the two
 * share scheme, host and port, with no path, query or fragment.
 */
function differsOnlyByRootSlash(
  withSlash: string,
  withoutSlash: string
): boolean {
  return (
    withSlash === `${withoutSlash}/` &&
    URL.canParse(withoutSlash) &&
    new URL(withoutSlash).href === withSlash
  );
}

/**
 * The issuer and, when it has one, its spelling with or without the slash of
 * an empty path. Discovery accepts either spelling for an advertised issuer,
 * so grants stored under both can belong to one authorization server.
 */
export function issuerRootSlashSpellings(issuer: string): string[] {
  const other = issuer.endsWith('/') ? issuer.slice(0, -1) : `${issuer}/`;
  return differsOnlyByRootSlash(issuer, other) ||
    differsOnlyByRootSlash(other, issuer)
    ? [issuer, other]
    : [issuer];
}

/**
 * RFC 9207 compares the authorization response's `iss` with this issuer, so
 * it must be the URL the client dialed (RFC 8414 §3.3). A document that names
 * another issuer could claim an honest server's name while keeping the
 * endpoints that receive the code.
 *
 * An identifier advertised as a string (protected resource metadata) must
 * match exactly, as RFC 8414 §3.3 requires, with one exception: a trailing
 * `/` for an empty path, which RFC 3986 treats as the same URL. Google
 * (`https://accounts.google.com/`) and Box (`https://api.box.com/`)
 * advertise that form while their metadata names the issuer without it. A
 * URL the client built itself, whose spelling no server published, is
 * compared after URL normalization. A document whose issuer is empty or not
 * a URL names no issuer the client dialed, so it is a mismatch too.
 */
export function authorizationServerIssuerMatches(
  authorizationServerUrl: string | URL,
  metadata: AuthorizationServerMetadata
): boolean {
  if (typeof authorizationServerUrl !== 'string')
    return (
      URL.canParse(metadata.issuer) &&
      new URL(metadata.issuer).href === authorizationServerUrl.href
    );
  return (
    metadata.issuer === authorizationServerUrl ||
    differsOnlyByRootSlash(authorizationServerUrl, metadata.issuer) ||
    differsOnlyByRootSlash(metadata.issuer, authorizationServerUrl)
  );
}

/**
 * The challenge scope wins, then the resource's, then the authorization
 * server's. With none advertised the request omits `scope` (RFC 6749 §3.3)
 * so the server applies its defaults; invented scopes get rejected by
 * servers like Statsig (`invalid_scope`).
 */
export function determineScopes(
  resourceMetadata?: OAuthProtectedResourceMetadata,
  authServerMetadata?: AuthorizationServerMetadata,
  challenge?: McpOAuthAuthorizationChallenge
): string[] | undefined {
  if (challenge?.scope) {
    return challenge.scope.split(/\s+/).filter(Boolean);
  }
  if (resourceMetadata?.scopes_supported?.length) {
    return resourceMetadata.scopes_supported;
  }
  if (authServerMetadata?.scopes_supported?.length) {
    return authServerMetadata.scopes_supported;
  }
  return undefined;
}

/** Whether the metadata advertises RFC 9207 `iss` in authorization responses. */
export function isAuthorizationResponseIssParameterSupported(
  authServerMetadata: AuthorizationServerMetadata | undefined
): boolean {
  return (
    !!authServerMetadata &&
    'authorization_response_iss_parameter_supported' in authServerMetadata &&
    authServerMetadata.authorization_response_iss_parameter_supported === true
  );
}

/**
 * MCP 2026-07-28 "Authorization Response Validation" (RFC 9207 §2.4). A
 * present `iss` is compared even when the server does not advertise it.
 */
export function authorizationResponseIssuerFailure({
  issuerParameter,
  expectedIssuer,
  authServerMetadata,
}: {
  issuerParameter: AuthorizationResponseIssuerParameter;
  expectedIssuer: string;
  authServerMetadata: AuthorizationServerMetadata | undefined;
}): McpOAuthAuthorizationResponseIssuerFailure | undefined {
  if (issuerParameter.iss !== undefined) {
    return issuerParameter.iss === expectedIssuer
      ? undefined
      : McpOAuthAuthorizationResponseIssuerFailure.Mismatch;
  }
  return isAuthorizationResponseIssParameterSupported(authServerMetadata)
    ? McpOAuthAuthorizationResponseIssuerFailure.Missing
    : undefined;
}

/**
 * The token endpoint auth method a new client asks for: a public client
 * prefers `none`, a client with a secret prefers `client_secret_basic`.
 */
export function selectTokenEndpointAuthMethod({
  supportedMethods,
  hasClientSecret,
}: {
  supportedMethods: string[] | undefined;
  hasClientSecret: boolean;
}): McpOAuthTokenEndpointAuthMethod {
  const methods: McpOAuthTokenEndpointAuthMethod[] = hasClientSecret
    ? [
        McpOAuthTokenEndpointAuthMethod.ClientSecretBasic,
        McpOAuthTokenEndpointAuthMethod.ClientSecretPost,
        McpOAuthTokenEndpointAuthMethod.None,
      ]
    : [
        McpOAuthTokenEndpointAuthMethod.None,
        McpOAuthTokenEndpointAuthMethod.ClientSecretBasic,
        McpOAuthTokenEndpointAuthMethod.ClientSecretPost,
      ];

  for (const method of methods) {
    if (supportedMethods?.includes(method)) {
      return method;
    }
  }

  return hasClientSecret
    ? McpOAuthTokenEndpointAuthMethod.ClientSecretPost
    : McpOAuthTokenEndpointAuthMethod.None;
}

/** The RFC 7591 metadata Factory registers a dynamic client with. */
export function dynamicClientMetadata({
  redirectUris,
  tokenEndpointAuthMethod,
  scope,
}: {
  redirectUris: string[];
  tokenEndpointAuthMethod: OAuthClientMetadata['token_endpoint_auth_method'];
  scope: string | undefined;
}): OAuthClientMetadata {
  return {
    client_name: MCP_OAUTH_CLIENT_NAME,
    client_uri: MCP_OAUTH_CLIENT_URI,
    logo_uri: MCP_OAUTH_CLIENT_METADATA.logo_uri,
    redirect_uris: [...new Set(redirectUris)],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: tokenEndpointAuthMethod,
    scope,
  };
}
