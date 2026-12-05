import {
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  selectClientAuthMethod,
} from '@modelcontextprotocol/sdk/client/auth.js';
import {
  InvalidClientError,
  InvalidGrantError,
  InvalidRequestError,
  OAuthError,
  ServerError,
  UnauthorizedClientError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import { resourceUrlFromServerUrl } from '@modelcontextprotocol/sdk/shared/auth-utils.js';

import { McpOAuthRefreshFailureReason } from '@factory/common/mcp-oauth';
import { McpOAuthTokenEndpointAuthMethod } from '@factory/droid-sdk-core/protocol/mcp-oauth';

import { VerbatimResourceUrl } from './url';

import type {
  McpOAuthAuthorizationCodeExchange,
  McpOAuthClientRegistration,
  McpOAuthRefreshResourceSource,
  McpOAuthTokenEndpointRequest,
  McpOAuthTokenEndpointResult,
  McpOAuthTokenRefresh,
} from '@factory/common/mcp-oauth';
import type { AddClientAuthentication } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationFull,
  OAuthClientInformationMixed,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';

// Authorization server endpoint calls on the SDK's stateless helpers, plus the
// interoperability retries Factory layers on top. Callers own network policy
// (through `fetchFn`), credential storage, refresh serialization, callback
// handling and logging, so this module must not import any of them.

function oauthErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('errorCode' in error)) {
    return undefined;
  }
  return String(error.errorCode);
}

// A DCR rejection aimed at the client metadata itself. invalid_redirect_uri
// has no typed SDK error, so it surfaces as ServerError carrying the server's
// description text.
function isRedirectSetRejection(error: unknown): boolean {
  const code = oauthErrorCode(error);
  return (
    code === 'invalid_client_metadata' ||
    code === 'invalid_redirect_uri' ||
    (error instanceof Error && error.message.includes('redirect_uri'))
  );
}

function isOAuthInvalidClientError(error: unknown): boolean {
  if (
    oauthErrorCode(error) === 'invalid_client' ||
    oauthErrorCode(error) === 'unauthorized_client'
  ) {
    return true;
  }
  if (
    error instanceof InvalidClientError ||
    error instanceof UnauthorizedClientError
  ) {
    return true;
  }

  return (
    error instanceof Error &&
    /invalid_client|unauthorized_client/.test(error.message)
  );
}

function isOAuthInvalidGrantError(error: unknown): boolean {
  if (oauthErrorCode(error) === 'invalid_grant') {
    return true;
  }
  if (error instanceof InvalidGrantError) {
    return true;
  }

  return error instanceof Error && /invalid_grant/.test(error.message);
}

function isClientAuthenticationFailure(error: unknown): boolean {
  if (isOAuthInvalidClientError(error)) {
    return true;
  }
  if (
    error instanceof InvalidRequestError ||
    oauthErrorCode(error) === 'invalid_request'
  ) {
    const message = error instanceof Error ? error.message : String(error);
    return /client.*credential|authorization header|client authentication|client_secret|malformed/i.test(
      message
    );
  }
  return false;
}

function canRetryClientSecretBasicAsPost(
  error: unknown,
  {
    clientInformation,
    authServerMetadata,
    configuredTokenEndpointAuthMethod,
  }: McpOAuthTokenEndpointRequest
): boolean {
  if (
    configuredTokenEndpointAuthMethod ===
    McpOAuthTokenEndpointAuthMethod.ClientSecretBasic
  ) {
    return false;
  }
  if (clientInformation.client_secret === undefined) {
    return false;
  }
  const supportedMethods =
    authServerMetadata?.token_endpoint_auth_methods_supported;
  if (
    !supportedMethods?.includes(
      McpOAuthTokenEndpointAuthMethod.ClientSecretPost
    )
  ) {
    return false;
  }
  if (
    selectClientAuthMethod(clientInformation, supportedMethods) !==
    McpOAuthTokenEndpointAuthMethod.ClientSecretBasic
  ) {
    return false;
  }
  return isClientAuthenticationFailure(error);
}

function withClientSecretPostAuthMethod(
  clientInformation: OAuthClientInformationMixed
): OAuthClientInformationMixed {
  return {
    ...clientInformation,
    token_endpoint_auth_method:
      McpOAuthTokenEndpointAuthMethod.ClientSecretPost,
  };
}

function addClientSecretPostAuthentication(
  clientInformation: OAuthClientInformationMixed
): AddClientAuthentication {
  return (headers, params) => {
    headers.delete('Authorization');
    params.set('client_id', clientInformation.client_id);
    if (clientInformation.client_secret !== undefined) {
      params.set('client_secret', clientInformation.client_secret);
    }
  };
}

async function requestTokensWithClientSecretPostFallback(
  request: McpOAuthTokenEndpointRequest,
  send: (
    clientInformation: OAuthClientInformationMixed,
    addClientAuthentication?: AddClientAuthentication
  ) => Promise<OAuthTokens>
): Promise<McpOAuthTokenEndpointResult> {
  try {
    return {
      tokens: await send(request.clientInformation),
      clientInformation: request.clientInformation,
    };
  } catch (error) {
    if (canRetryClientSecretBasicAsPost(error, request)) {
      request.onClientSecretBasicRejected?.();
      const postClientInformation = withClientSecretPostAuthMethod(
        request.clientInformation
      );
      return {
        tokens: await send(
          postClientInformation,
          addClientSecretPostAuthentication(postClientInformation)
        ),
        clientInformation: postClientInformation,
      };
    }
    throw error;
  }
}

/**
 * Exchanges an authorization code. A server that rejects
 * `client_secret_basic` gets one retry with `client_secret_post`; the result
 * carries the client information that succeeded.
 */
export async function exchangeAuthorizationCode(
  request: McpOAuthAuthorizationCodeExchange
): Promise<McpOAuthTokenEndpointResult> {
  return await requestTokensWithClientSecretPostFallback(
    request,
    async (clientInformation, addClientAuthentication) =>
      await exchangeAuthorization(request.authorizationServerIssuer, {
        metadata: request.authServerMetadata,
        clientInformation,
        authorizationCode: request.authorizationCode,
        codeVerifier: request.codeVerifier,
        redirectUri: request.redirectUri,
        resource: request.resource,
        fetchFn: request.fetchFn,
        addClientAuthentication,
      })
  );
}

/**
 * Spends a refresh token once, with the same `client_secret_post` retry as
 * {@link exchangeAuthorizationCode}. Callers serialize refreshes of a grant.
 */
export async function refreshAuthorizationTokens(
  request: McpOAuthTokenRefresh
): Promise<McpOAuthTokenEndpointResult> {
  return await requestTokensWithClientSecretPostFallback(
    request,
    async (clientInformation, addClientAuthentication) =>
      await refreshAuthorization(request.authorizationServerIssuer, {
        metadata: request.authServerMetadata,
        clientInformation,
        refreshToken: request.refreshToken,
        resource: request.resource,
        fetchFn: request.fetchFn,
        addClientAuthentication,
      })
  );
}

/**
 * Registers with the full redirect-URI allow-list, retrying once with only
 * the active callback URI when the authorization server rejects the large
 * set during metadata validation. RFC 7591 permits redirect_uris arrays and
 * GitLab accepts all 110, but strictly-validating servers are an external
 * compatibility boundary we cannot enumerate; only a metadata rejection
 * (never transport, quota, or policy failures) earns the retry.
 */
export async function registerClientWithRedirectFallback({
  authorizationServerIssuer,
  authServerMetadata,
  clientMetadata,
  activeRedirectUri,
  fetchFn,
  onRedirectSetRejected,
}: McpOAuthClientRegistration): Promise<OAuthClientInformationFull> {
  try {
    return await registerClient(authorizationServerIssuer, {
      metadata: authServerMetadata,
      clientMetadata,
      fetchFn,
    });
  } catch (error) {
    if (isRedirectSetRejection(error)) {
      onRedirectSetRejected?.(error);
      return await registerClient(authorizationServerIssuer, {
        metadata: authServerMetadata,
        clientMetadata: {
          ...clientMetadata,
          redirect_uris: [activeRedirectUri],
        },
        fetchFn,
      });
    }
    throw error;
  }
}

/**
 * The RFC 8707 resource for a refresh. A configured override wins (`false`
 * omits it); otherwise the grant's stored resource is replayed verbatim.
 * Grants stored without one predate that field and used the server URL.
 */
export function resolveRefreshResource({
  configuredResource,
  storedResource,
  serverUrl,
}: McpOAuthRefreshResourceSource): URL | undefined {
  if (configuredResource === false) {
    return undefined;
  }
  if (configuredResource !== undefined) {
    return new VerbatimResourceUrl(configuredResource);
  }
  return storedResource
    ? new VerbatimResourceUrl(storedResource)
    : resourceUrlFromServerUrl(serverUrl);
}

/**
 * Classifies a failed code exchange from the structured OAuth error code or
 * SDK type only. Unlike {@link refreshFailureReason}, it never reads the
 * message, whose provider description can name another error code.
 */
export function exchangeFailureReason(
  error: unknown
): McpOAuthRefreshFailureReason {
  const code = oauthErrorCode(error);
  if (
    code === 'invalid_client' ||
    code === 'unauthorized_client' ||
    error instanceof InvalidClientError ||
    error instanceof UnauthorizedClientError
  ) {
    return McpOAuthRefreshFailureReason.InvalidClient;
  }
  if (code === 'invalid_grant' || error instanceof InvalidGrantError) {
    return McpOAuthRefreshFailureReason.InvalidGrant;
  }
  return McpOAuthRefreshFailureReason.Unexpected;
}

/**
 * The OAuth error code of a token endpoint error answer, from a bounded set.
 * The SDK answers ServerError for an unknown code or a body that is no OAuth
 * error, so that class names none.
 */
export function registeredOAuthErrorCode(error: unknown): string | undefined {
  return error instanceof OAuthError && !(error instanceof ServerError)
    ? error.errorCode
    : undefined;
}

export function refreshFailureReason(
  error: unknown
): McpOAuthRefreshFailureReason {
  if (isOAuthInvalidClientError(error)) {
    return McpOAuthRefreshFailureReason.InvalidClient;
  }
  if (isOAuthInvalidGrantError(error)) {
    return McpOAuthRefreshFailureReason.InvalidGrant;
  }
  return McpOAuthRefreshFailureReason.Unexpected;
}
