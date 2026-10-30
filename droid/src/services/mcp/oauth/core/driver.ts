import {
  discoverAuthorizationServerMetadata,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from '@modelcontextprotocol/sdk/client/auth.js';
import {
  InvalidClientError,
  InvalidGrantError,
  InvalidRequestError,
  UnauthorizedClientError,
} from '@modelcontextprotocol/sdk/server/auth/errors.js';
import {
  checkResourceAllowed,
  resourceUrlFromServerUrl,
} from '@modelcontextprotocol/sdk/shared/auth-utils.js';
import {
  OAuthMetadataSchema,
  OpenIdProviderDiscoveryMetadataSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js';

import { MCP_OAUTH_CLIENT_METADATA } from '@factory/common/mcp-oauth';
import { McpOAuthTokenEndpointAuthMethod } from '@factory/droid-sdk-core/protocol/mcp-oauth';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { encodeDeliveryState, splitCallbackDelivery } from '@factory/utils/mcp';

import { MCP_OAUTH_AUTHORIZATION_TIMEOUT_MS } from '@/mcp/constants';
import {
  assertMcpNetworkAccess,
  followSandboxedMcpRedirects,
} from '@/mcp/sandbox';
import { SettledOAuthFlowReason } from '@/services/mcp/enums';
import type { OAuthCallbackServer } from '@/services/mcp/oauth/CallbackServer';
import {
  MCP_OAUTH_CALLBACK_MAX_PORT_ATTEMPTS,
  MCP_OAUTH_CALLBACK_START_PORT,
  MCP_OAUTH_CLIENT_METADATA_URL,
  MCP_OAUTH_CLIENT_NAME,
  MCP_OAUTH_CLIENT_REDIRECT_URIS,
  MCP_OAUTH_CLIENT_URI,
  MCP_OAUTH_DYNAMIC_CLIENT_REDIRECT_URIS,
  MCP_OAUTH_PUBLIC_CLIENT_TOKEN_ENDPOINT_AUTH_METHOD,
} from '@/services/mcp/oauth/constants';
import {
  McpCimdClientRejectedError,
  McpClientRegistrationUnavailableError,
  McpOAuthFlowCancelledError,
  McpOAuthGuidanceError,
} from '@/services/mcp/oauth/core/errors';
import type {
  AuthenticateOAuthParams,
  McpOAuthDriverMetadata,
  McpOAuthDriverOptions,
} from '@/services/mcp/oauth/core/types';
import { OAuthDiscovery } from '@/services/mcp/oauth/OAuthDiscovery';
import type {
  OAuthAuthorizationChallenge,
  OAuthDiscoveryResult,
} from '@/services/mcp/oauth/types';
import { getUrlOrigin, VerbatimResourceUrl } from '@/services/mcp/oauth/url';
import { openBrowser } from '@/utils/openBrowser';

import type {
  McpOAuthCredentialStore,
  McpOAuthServerCredential,
  McpOAuthStoredTokens,
} from '@factory/runtime/auth';
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';

function fetchInputToUrl(input: string | URL | Request): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

function toStoredTokens(
  tokens: OAuthTokens,
  fallbackScope: string | undefined
): McpOAuthStoredTokens {
  return {
    access_token: tokens.access_token,
    refresh_token: tokens.refresh_token,
    token_type: tokens.token_type,
    expiresAt:
      tokens.expires_in !== undefined
        ? Date.now() + tokens.expires_in * 1000
        : undefined,
    scope: tokens.scope ?? fallbackScope,
  };
}

const MCP_OAUTH_CLIENT_REDIRECT_URI_SET = new Set<string>(
  MCP_OAUTH_CLIENT_REDIRECT_URIS
);

const AUTHORIZE_PREFLIGHT_TIMEOUT_MS = 5_000;

function isUnexpired(tokens: McpOAuthStoredTokens | undefined): boolean {
  return tokens?.expiresAt === undefined || tokens.expiresAt > Date.now();
}

function normalizeIssuer(issuer: string): string {
  return new URL(issuer).href;
}

function isUrlClientId(clientId: string): boolean {
  return URL.canParse(clientId);
}

function isPublishedClientRedirectUri(redirectUrl: string): boolean {
  if (MCP_OAUTH_CLIENT_REDIRECT_URI_SET.has(redirectUrl)) {
    return true;
  }
  if (!URL.canParse(redirectUrl)) {
    return false;
  }

  const redirectUri = new URL(redirectUrl);
  const port = Number(redirectUri.port);
  return (
    redirectUri.protocol === 'http:' &&
    redirectUri.hostname === '127.0.0.1' &&
    redirectUri.pathname === '/callback' &&
    redirectUri.search === '' &&
    redirectUri.hash === '' &&
    port >= MCP_OAUTH_CALLBACK_START_PORT &&
    port < MCP_OAUTH_CALLBACK_START_PORT + MCP_OAUTH_CALLBACK_MAX_PORT_ATTEMPTS
  );
}

function requestHeaders(init: RequestInit | undefined): Headers {
  return new Headers(init?.headers);
}

function cloneRequestInitWithHeaders(
  init: RequestInit | undefined,
  headers: Headers
): RequestInit {
  return { ...(init ?? {}), headers };
}

function oauthErrorCode(error: unknown): string | undefined {
  if (!error || typeof error !== 'object' || !('errorCode' in error)) {
    return undefined;
  }
  return String((error as { errorCode: unknown }).errorCode);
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

function hasClientSecret(
  clientInformation: OAuthClientInformationMixed
): boolean {
  return clientInformation.client_secret !== undefined;
}

function isClientAuthMethod(
  method: unknown
): method is McpOAuthTokenEndpointAuthMethod {
  return (
    method === McpOAuthTokenEndpointAuthMethod.ClientSecretBasic ||
    method === McpOAuthTokenEndpointAuthMethod.ClientSecretPost ||
    method === McpOAuthTokenEndpointAuthMethod.None
  );
}

function selectClientAuthMethod(
  clientInformation: OAuthClientInformationMixed,
  authServerMetadata?: AuthorizationServerMetadata
): McpOAuthTokenEndpointAuthMethod {
  const supportedMethods =
    authServerMetadata?.token_endpoint_auth_methods_supported ?? [];
  const configuredMethod =
    'token_endpoint_auth_method' in clientInformation
      ? clientInformation.token_endpoint_auth_method
      : undefined;

  if (
    isClientAuthMethod(configuredMethod) &&
    (supportedMethods.length === 0 ||
      supportedMethods.includes(configuredMethod))
  ) {
    return configuredMethod;
  }

  if (supportedMethods.length === 0) {
    return hasClientSecret(clientInformation)
      ? McpOAuthTokenEndpointAuthMethod.ClientSecretBasic
      : McpOAuthTokenEndpointAuthMethod.None;
  }

  if (
    hasClientSecret(clientInformation) &&
    supportedMethods.includes(McpOAuthTokenEndpointAuthMethod.ClientSecretBasic)
  ) {
    return McpOAuthTokenEndpointAuthMethod.ClientSecretBasic;
  }
  if (
    hasClientSecret(clientInformation) &&
    supportedMethods.includes(McpOAuthTokenEndpointAuthMethod.ClientSecretPost)
  ) {
    return McpOAuthTokenEndpointAuthMethod.ClientSecretPost;
  }
  if (supportedMethods.includes(McpOAuthTokenEndpointAuthMethod.None)) {
    return McpOAuthTokenEndpointAuthMethod.None;
  }

  return hasClientSecret(clientInformation)
    ? McpOAuthTokenEndpointAuthMethod.ClientSecretPost
    : McpOAuthTokenEndpointAuthMethod.None;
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
): (
  headers: Headers,
  params: URLSearchParams,
  tokenUrl: string | URL,
  metadata?: AuthorizationServerMetadata
) => void {
  return (headers, params) => {
    headers.delete('Authorization');
    params.set('client_id', clientInformation.client_id);
    if (clientInformation.client_secret !== undefined) {
      params.set('client_secret', clientInformation.client_secret);
    }
  };
}

function refreshFailureReason(error: unknown): string {
  if (isOAuthInvalidClientError(error)) {
    return 'invalid_client';
  }
  if (isOAuthInvalidGrantError(error)) {
    return 'invalid_grant';
  }
  return 'unexpected';
}

function configuredIssuerMismatchGuidance(
  configuredIssuer: string,
  discoveredIssuer: string
): string {
  return (
    `The configured oauth.authorizationServerIssuer (${configuredIssuer}) does not match ` +
    `this server's authorization server (${discoveredIssuer}). Update or remove ` +
    `oauth.authorizationServerIssuer in its MCP config so it matches the server.`
  );
}

function issuerUnavailableGuidance(): string {
  return (
    `Could not determine this server's OAuth authorization server from discovery. The server ` +
    `may not support OAuth, or you can set oauth.authorizationServerIssuer in its MCP config to ` +
    `point at the authorization server. If this server uses a static bearer or API token instead ` +
    `of OAuth, configure its Authorization header and set oauth to false, or add it with ` +
    '`droid mcp add --type http <name> <url> --header "Authorization: Bearer <token>" --no-oauth`.'
  );
}

function authorizationTimeoutGuidance(timeoutMs: number): string {
  const seconds = Math.max(1, Math.round(timeoutMs / 1000));
  return (
    `Authorization was not completed within ${seconds}s. Re-run authentication and approve ` +
    `access in the opened browser tab. On a remote or SSH session, open the printed URL in a ` +
    `local browser and paste the resulting code back.`
  );
}

// Surface-neutral (CLI and desktop) hint shown alongside a CIMD URL client
// authorization when DCR is available as a fallback.
function cimdFallbackHint(): string {
  return (
    `If the browser shows an error page instead of an approval screen, cancel this ` +
    `authorization and re-run it. Factory will register a dedicated OAuth client for ` +
    `this server instead.`
  );
}

function cimdRerunGuidance(
  reason: 'cimd_authorization_cancelled' | 'cimd_authorization_timeout'
): string {
  const lead =
    reason === 'cimd_authorization_cancelled'
      ? 'Authorization was cancelled.'
      : 'Authorization was not completed in time.';
  return (
    `${lead} If the browser showed an error page instead of an approval ` +
    `screen, the authorization server likely does not accept Factory's shared client ID. ` +
    `Re-run authentication for this server; Factory will register a dedicated OAuth client ` +
    `instead.`
  );
}

const CIMD_DEMOTION_LOG_MESSAGES = {
  cimd_client_rejected:
    'MCP OAuth URL client ID rejected by authorization server',
  cimd_authorization_timeout:
    'MCP OAuth URL client ID demoted after authorization callback timeout',
  cimd_authorization_cancelled:
    'MCP OAuth URL client ID demoted after user cancellation',
} as const;

type CimdDemotionReason = keyof typeof CIMD_DEMOTION_LOG_MESSAGES;

function resourceMismatchGuidance(
  declaredResource: string,
  serverUrl: string
): string {
  return (
    `The server's protected resource metadata declares a resource identifier ` +
    `(${declaredResource}) that does not cover this server URL (${serverUrl}). ` +
    `This usually means the MCP server's OAuth configuration is broken; contact ` +
    `the server operator.`
  );
}

function stateMismatchGuidance(): string {
  return (
    `The authorization response did not match the request (a stale browser tab, a reused link, ` +
    `or possible CSRF). Re-run authentication and complete it in a single, fresh browser session.`
  );
}

function parseStoredAuthorizationServerMetadata(
  value: unknown
): AuthorizationServerMetadata | undefined {
  const oauthMetadata = OAuthMetadataSchema.safeParse(value);
  if (oauthMetadata.success) {
    return oauthMetadata.data;
  }

  const openIdMetadata = OpenIdProviderDiscoveryMetadataSchema.safeParse(value);
  return openIdMetadata.success ? openIdMetadata.data : undefined;
}

export class McpOAuthDriver {
  private readonly serverName: string;

  private readonly serverUrl: string;

  private readonly storage: McpOAuthCredentialStore;

  private readonly callbackServer: OAuthCallbackServer;

  private readonly onNotification?: (message: string) => void;

  private readonly onAuthRequired?: McpOAuthDriverOptions['onAuthRequired'];

  private readonly onAuthorizationReceived?: () => void;

  private readonly autoOpenBrowser: boolean;

  private readonly configuredScopes?: string[];

  private readonly configuredResource?: string | false;

  private readonly configuredClientInformation?: McpOAuthDriverOptions['configuredClientInformation'];

  private readonly configuredAuthorizationServerIssuer?: string;

  private readonly configuredClientMetadataUrl?: string;

  private readonly configuredTokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod;

  private readonly remoteCallbackUri?: string;

  private readonly discoveredMetadata?: McpOAuthDriverMetadata;

  private readonly replaceClientOnConnect: boolean;

  private readonly authorizationTimeoutMs: number;

  private lastRefreshFailure?: 'invalid_client' | 'invalid_grant';

  private observedChallenge?: OAuthAuthorizationChallenge;

  /**
   * Set when the authorization server rejected a CIMD URL client ID despite
   * advertising support: at the authorization preflight, by never delivering
   * a callback (some servers render the rejection client-side behind a
   * login, invisible to the preflight), or when the user cancelled a URL
   * client attempt. Client selection then proceeds as if CIMD were not
   * advertised: stored DCR clients become reusable and new registrations go
   * through DCR. Demotions from other driver instances are consulted live
   * via isClientMetadataUrlRejectedExternally (drivers are recreated per
   * attempt and a demotion can settle after the next driver is built), and
   * this driver's own demotions are reported back via
   * onClientMetadataUrlRejected.
   */
  private clientMetadataUrlRejected = false;

  private readonly isClientMetadataUrlRejectedExternally?: () => boolean;

  private readonly onClientMetadataUrlRejected?: () => void;

  constructor({
    serverName,
    serverUrl,
    storage,
    callbackServer,
    onNotification,
    onAuthRequired,
    onAuthorizationReceived,
    autoOpenBrowser = false,
    configuredScopes,
    configuredResource,
    configuredClientInformation,
    configuredAuthorizationServerIssuer,
    configuredClientMetadataUrl,
    configuredTokenEndpointAuthMethod,
    remoteCallbackUri,
    discoveredMetadata,
    initialAuthorizationChallenge,
    replaceClientOnConnect = false,
    authorizationTimeoutMs = MCP_OAUTH_AUTHORIZATION_TIMEOUT_MS,
    isClientMetadataUrlRejected,
    onClientMetadataUrlRejected,
  }: McpOAuthDriverOptions) {
    this.serverName = serverName;
    this.serverUrl = serverUrl;
    this.storage = storage;
    this.callbackServer = callbackServer;
    this.onNotification = onNotification;
    this.onAuthRequired = onAuthRequired;
    this.onAuthorizationReceived = onAuthorizationReceived;
    this.autoOpenBrowser = autoOpenBrowser;
    this.isClientMetadataUrlRejectedExternally = isClientMetadataUrlRejected;
    this.onClientMetadataUrlRejected = onClientMetadataUrlRejected;
    this.configuredScopes = configuredScopes;
    this.configuredResource = configuredResource;
    this.configuredClientInformation = configuredClientInformation;
    this.configuredAuthorizationServerIssuer =
      configuredAuthorizationServerIssuer
        ? normalizeIssuer(configuredAuthorizationServerIssuer)
        : undefined;
    this.configuredClientMetadataUrl = configuredClientMetadataUrl;
    this.configuredTokenEndpointAuthMethod = configuredTokenEndpointAuthMethod;
    this.remoteCallbackUri = remoteCallbackUri;
    this.discoveredMetadata = discoveredMetadata;
    this.observedChallenge = initialAuthorizationChallenge;
    this.replaceClientOnConnect = replaceClientOnConnect;
    this.authorizationTimeoutMs = authorizationTimeoutMs;
  }

  get enableInteractiveAuth(): boolean {
    return this.autoOpenBrowser;
  }

  private get callbackUri(): ReturnType<typeof splitCallbackDelivery> {
    return splitCallbackDelivery(
      this.remoteCallbackUri ?? this.callbackServer.getRedirectUri()
    );
  }

  get redirectUrl(): string {
    return this.callbackUri.redirectUri;
  }

  get isRemoteSession(): boolean {
    return Boolean(this.remoteCallbackUri);
  }

  get authorizationChallenge(): OAuthAuthorizationChallenge | undefined {
    return this.observedChallenge
      ? {
          ...this.observedChallenge,
        }
      : undefined;
  }

  createFetch(): FetchLike {
    return async (input, init) => await this.fetchWithCredential(input, init);
  }

  /**
   * Builds a sandbox-gated fetch for the OAuth handshake (discovery, token,
   * registration, authorization preflight), gating every redirect hop via
   * {@link followSandboxedMcpRedirects}. No-ops when the sandbox is disabled. A
   * caller-supplied `redirect: 'manual'` is honored: only that hop is gated and
   * the redirect is not followed.
   */
  private buildSandboxedFetch(phase: string): FetchLike {
    const gatedFetch = followSandboxedMcpRedirects({
      serverName: this.serverName,
      baseUrl: new URL(this.serverUrl),
      phases: {
        request: phase,
        effective: `${phase} (effective endpoint)`,
        redirect: `${phase} (redirect target)`,
      },
    });
    return async (input, init) => {
      if (init?.redirect === 'manual') {
        assertMcpNetworkAccess({
          serverName: this.serverName,
          url: fetchInputToUrl(input),
          phase,
        });
        const response = await globalThis.fetch(input, init);
        assertMcpNetworkAccess({
          serverName: this.serverName,
          url: response.url || fetchInputToUrl(input),
          phase: `${phase} (effective endpoint)`,
        });
        return response;
      }
      return await gatedFetch(input, init);
    };
  }

  observeAuthorizationChallenge(response: Response): void {
    if (response.status !== 401 && response.status !== 403) {
      return;
    }
    const challenge = OAuthDiscovery.parseAuthorizationChallenge(
      response.headers.get('www-authenticate')
    );
    if (challenge) {
      this.observedChallenge = challenge;
    }
  }

  shouldAuthenticateBeforeConnect(): boolean {
    return this.replaceClientOnConnect && this.enableInteractiveAuth;
  }

  async authenticateBeforeConnect(): Promise<void> {
    await this.authenticate({ replaceClient: true });
  }

  async authenticate({
    replaceClient = false,
  }: AuthenticateOAuthParams = {}): Promise<void> {
    // The redirect URI is fixed here, at the start of the flow: client
    // reuse, registration metadata, and the authorization request below all
    // read it, so the loopback listener must be bound before any of them.
    if (!this.isRemoteSession) {
      await this.callbackServer.start();
    }
    const discovery = await this.resolveDiscovery();
    const authorizationServerIssuer =
      this.resolveAuthorizationServerIssuer(discovery);
    const startingSnapshot = await this.storage.readServerCredentialSnapshot(
      this.serverName,
      this.serverUrl
    );
    let clientInformation: OAuthClientInformationMixed;
    try {
      clientInformation = await this.resolveClientInformation({
        authorizationServerIssuer,
        discovery,
        replaceClient,
      });
    } catch (error) {
      const clientMetadataUrl =
        this.resolveClientMetadataUrlAfterRegistrationFailure(error, discovery);
      if (!clientMetadataUrl) {
        throw error;
      }
      logWarn(
        'MCP OAuth dynamic client registration failed, falling back to client metadata URL',
        {
          name: this.serverName,
          url: getUrlOrigin(this.serverUrl),
          baseUrl: getUrlOrigin(authorizationServerIssuer),
          reason: 'registration_failed_client_metadata_fallback',
          cause: error,
        }
      );
      clientInformation = { client_id: clientMetadataUrl };
    }
    const scope = this.resolveScope(discovery);
    const resource = this.resolveResource(discovery);

    let exchanged: {
      tokens: OAuthTokens;
      clientInformation: OAuthClientInformationMixed;
      state: string;
    };
    try {
      exchanged = await this.authorizeAndExchange({
        authorizationServerIssuer,
        discovery,
        clientInformation,
        scope,
        resource,
      });
    } catch (error) {
      const demotionReason = this.cimdDemotionReason(
        error,
        clientInformation,
        discovery
      );
      if (!demotionReason) {
        throw error;
      }
      this.markClientMetadataUrlRejected();
      logWarn(CIMD_DEMOTION_LOG_MESSAGES[demotionReason], {
        name: this.serverName,
        url: getUrlOrigin(this.serverUrl),
        baseUrl: getUrlOrigin(authorizationServerIssuer),
        reason: demotionReason,
      });
      // The preflight rejection is detected before any browser prompt opens,
      // so an immediate retry with a registered client costs the user
      // nothing. Cancellation and timeout both mean a browser prompt already
      // failed; opening another one unasked is hostile (and a timeout-driven
      // one races the authenticate RPC deadline), so surface re-run guidance
      // instead. The demotion is recorded, so the re-run starts at DCR.
      if (demotionReason !== 'cimd_client_rejected') {
        throw new McpOAuthGuidanceError(
          'MCP OAuth authorization failed during URL client attempt',
          {
            name: this.serverName,
            url: getUrlOrigin(this.serverUrl),
            baseUrl: getUrlOrigin(authorizationServerIssuer),
            reason: demotionReason,
            cause: error,
            errorMessage: cimdRerunGuidance(demotionReason),
          }
        );
      }
      clientInformation = await this.resolveClientInformation({
        authorizationServerIssuer,
        discovery,
        replaceClient,
      });
      exchanged = await this.authorizeAndExchange({
        authorizationServerIssuer,
        discovery,
        clientInformation,
        scope,
        resource,
      });
    }
    clientInformation = exchanged.clientInformation;

    let didWrite = false;
    try {
      didWrite = await this.storage.overwriteServerCredentialIfCurrent({
        credential: {
          serverName: this.serverName,
          serverUrl: this.serverUrl,
          authorizationServerIssuer,
          authorizationServerMetadata: discovery.authServerMetadata,
          clientInformation,
          resource: resource?.toString(),
          tokens: toStoredTokens(exchanged.tokens, scope),
        },
        expectedRevision: startingSnapshot.revision,
        allowUnreadable: true,
      });
    } finally {
      // A reload of the callback tab reports this, so sign-in only counts
      // as done once the credential is stored.
      this.callbackServer.recordAuthorizationOutcome(
        exchanged.state,
        didWrite
          ? SettledOAuthFlowReason.Succeeded
          : SettledOAuthFlowReason.Failed
      );
    }
    if (!didWrite) {
      throw new MetaError('MCP OAuth credential write was superseded', {
        name: this.serverName,
        url: getUrlOrigin(this.serverUrl),
        reason: 'credential_write_superseded',
      });
    }
    logInfo('MCP OAuth authorization completed', {
      name: this.serverName,
      url: getUrlOrigin(this.serverUrl),
      baseUrl: getUrlOrigin(authorizationServerIssuer),
      reason: replaceClient ? 'replace_client' : 'new_authorization',
    });
  }

  /**
   * Runs one full authorization attempt: fresh state, authorization URL,
   * preflight for URL client IDs, browser hand-off, callback wait, and code
   * exchange. Throws {@link McpCimdClientRejectedError} when the preflight
   * rejects a CIMD URL client so {@link authenticate} can demote CIMD and
   * retry with a DCR client.
   */
  private async authorizeAndExchange({
    authorizationServerIssuer,
    discovery,
    clientInformation,
    scope,
    resource,
  }: {
    authorizationServerIssuer: string;
    discovery: OAuthDiscoveryResult;
    clientInformation: OAuthClientInformationMixed;
    scope: string | undefined;
    resource: URL | undefined;
  }): Promise<{
    tokens: OAuthTokens;
    clientInformation: OAuthClientInformationMixed;
    state: string;
  }> {
    const state = encodeDeliveryState(
      this.callbackUri.delivery,
      crypto.randomUUID()
    );
    const { authorizationUrl, codeVerifier } = await startAuthorization(
      authorizationServerIssuer,
      {
        metadata: discovery.authServerMetadata,
        clientInformation,
        redirectUrl: this.redirectUrl,
        scope,
        state,
        resource,
      }
    );

    // Some authorization servers advertise CIMD support but reject URL
    // client IDs at the authorization endpoint. That failure renders in the
    // browser and never reaches the redirect URI, so without a preflight the
    // driver would block on the callback until timeout.
    if (
      isUrlClientId(clientInformation.client_id) &&
      !(await this.authorizationUrlAccepted(authorizationUrl, discovery))
    ) {
      throw new McpCimdClientRejectedError({
        name: this.serverName,
        url: getUrlOrigin(this.serverUrl),
        baseUrl: getUrlOrigin(authorizationServerIssuer),
      });
    }

    const pendingCode = this.waitForAuthorizationCode(state);
    try {
      this.notifyAuthorizationRequired({
        authorizationUrl,
        state,
        cimdFallbackAvailable:
          isUrlClientId(clientInformation.client_id) &&
          this.configuredClientInformation === undefined &&
          discovery.authServerMetadata?.registration_endpoint !== undefined,
      });
      const { code } = await pendingCode;
      this.onAuthorizationReceived?.();
      const exchanged = await this.exchangeAuthorizationWithClientAuthFallback({
        authorizationServerIssuer,
        authServerMetadata: discovery.authServerMetadata,
        clientInformation,
        authorizationCode: code,
        codeVerifier,
        redirectUri: this.redirectUrl,
        resource,
        fetchFn: this.buildSandboxedFetch('oauth token exchange'),
      });
      return { ...exchanged, state };
    } catch (error) {
      this.callbackServer.cancelPendingCallbackForState(state);
      // A no-op unless the code had arrived and its exchange failed.
      this.callbackServer.recordAuthorizationOutcome(
        state,
        SettledOAuthFlowReason.Failed
      );
      throw error;
    }
  }

  private markClientMetadataUrlRejected(): void {
    this.clientMetadataUrlRejected = true;
    this.onClientMetadataUrlRejected?.();
  }

  private clientMetadataUrlIsRejected(): boolean {
    return (
      this.clientMetadataUrlRejected ||
      this.isClientMetadataUrlRejectedExternally?.() === true
    );
  }

  /**
   * Decides whether a failed authorization attempt should demote the CIMD
   * URL client. The preflight rejection is a direct signal. A callback
   * timeout is an indirect one: servers like Stytch advertise CIMD but
   * render the rejection client-side behind a login with HTTP 200, so the
   * preflight passes and no callback ever arrives. A user cancellation is
   * the fast path for the same failure: the browser showed them the
   * rejection, so record the demotion (their retry then uses DCR) without
   * opening another prompt. Indirect signals demote only when the server
   * offers dynamic registration.
   */
  private cimdDemotionReason(
    error: unknown,
    clientInformation: OAuthClientInformationMixed,
    discovery: OAuthDiscoveryResult
  ): CimdDemotionReason | undefined {
    if (
      this.clientMetadataUrlIsRejected() ||
      this.configuredClientInformation !== undefined ||
      !isUrlClientId(clientInformation.client_id)
    ) {
      return undefined;
    }
    if (error instanceof McpCimdClientRejectedError) {
      return 'cimd_client_rejected';
    }
    if (discovery.authServerMetadata?.registration_endpoint === undefined) {
      return undefined;
    }
    if (error instanceof McpOAuthFlowCancelledError) {
      return 'cimd_authorization_cancelled';
    }
    if (
      error instanceof McpOAuthGuidanceError &&
      error.metadata?.reason === 'authorization_timeout'
    ) {
      return 'cimd_authorization_timeout';
    }
    return undefined;
  }

  async authenticateAfterUnauthorized(): Promise<void> {
    const replaceClient = this.lastRefreshFailure === 'invalid_client';
    this.lastRefreshFailure = undefined;
    await this.authenticate({ replaceClient });
  }

  private async clearTokensIfCurrent(
    snapshot:
      | { credential?: McpOAuthServerCredential; revision: number }
      | undefined
  ): Promise<void> {
    if (!snapshot?.credential?.tokens) {
      return;
    }

    await this.storage.overwriteServerCredentialIfCurrent({
      credential: {
        ...snapshot.credential,
        tokens: undefined,
      },
      expectedRevision: snapshot.revision,
    });
  }

  async refreshCredential(
    credential?: McpOAuthServerCredential
  ): Promise<boolean> {
    const candidate = credential ?? (await this.readMatchingCredential());
    if (!candidate?.tokens?.refresh_token) {
      return false;
    }

    const releaseRefreshLock = await this.storage.acquireRefreshLock({
      serverName: this.serverName,
      serverUrl: this.serverUrl,
    });

    let currentSnapshot:
      | { credential?: McpOAuthServerCredential; revision: number }
      | undefined;

    try {
      currentSnapshot = await this.readMatchingCredentialSnapshot();
      const current = currentSnapshot.credential;
      if (!current?.tokens?.refresh_token) {
        return false;
      }
      // Another process can replace the bearer without rotating the refresh token.
      if (
        candidate.tokens.access_token !== current.tokens.access_token &&
        isUnexpired(current.tokens)
      ) {
        return true;
      }

      const discovery = await this.resolveDiscovery({ allowNetwork: false });
      const authorizationServerIssuer = current.authorizationServerIssuer;
      if (!authorizationServerIssuer) {
        return false;
      }
      const authServerMetadata: AuthorizationServerMetadata | undefined =
        discovery?.authServerMetadata ??
        parseStoredAuthorizationServerMetadata(
          current.authorizationServerMetadata
        ) ??
        (await discoverAuthorizationServerMetadata(authorizationServerIssuer, {
          fetchFn: this.buildSandboxedFetch('oauth discovery'),
        }));
      if (!authServerMetadata?.token_endpoint) {
        return false;
      }
      const refreshClientInformation =
        this.configuredClientInformation ?? current.clientInformation;
      const refreshed = await this.refreshAuthorizationWithClientAuthFallback({
        authorizationServerIssuer,
        authServerMetadata,
        clientInformation: refreshClientInformation,
        refreshToken: current.tokens.refresh_token,
        // Config overrides win; otherwise replay the grant's stored resource.
        // Credentials without that field predate storage and used the server URL.
        resource: this.resolveRefreshResource(current.resource),
        fetchFn: this.buildSandboxedFetch('oauth token refresh'),
      });
      const tokens = refreshed.tokens;

      // Retain an omitted refresh token for interoperability. MCP requires
      // public-client servers to rotate; tolerating omission is not conformance.
      const effectiveTokens: OAuthTokens =
        tokens.refresh_token === undefined ||
        tokens.refresh_token === current.tokens.refresh_token
          ? { ...tokens, refresh_token: current.tokens.refresh_token }
          : tokens;

      const didWrite = await this.storage.overwriteServerCredentialIfCurrent({
        credential: {
          ...current,
          authorizationServerMetadata: authServerMetadata,
          clientInformation:
            this.configuredClientInformation &&
            refreshed.clientInformation.client_id !==
              current.clientInformation.client_id
              ? current.clientInformation
              : refreshed.clientInformation,
          tokens: toStoredTokens(effectiveTokens, current.tokens.scope),
        },
        expectedRevision: currentSnapshot.revision,
      });
      if (!didWrite) {
        return false;
      }
      logInfo('MCP OAuth token refresh successful', {
        name: this.serverName,
        url: getUrlOrigin(this.serverUrl),
      });
      return true;
    } catch (error) {
      const reason = refreshFailureReason(error);
      logWarn('MCP OAuth token refresh failed', {
        name: this.serverName,
        url: getUrlOrigin(this.serverUrl),
        reason,
        errorMessage: error instanceof Error ? error.message : String(error),
        cause: error,
      });
      if (reason === 'invalid_client') {
        this.lastRefreshFailure = 'invalid_client';
        await this.clearTokensIfCurrent(currentSnapshot);
        return false;
      }
      if (reason === 'invalid_grant') {
        this.lastRefreshFailure = 'invalid_grant';
        await this.clearTokensIfCurrent(currentSnapshot);
        return false;
      }
      throw error;
    } finally {
      await releaseRefreshLock();
    }
  }

  private async fetchWithCredential(
    input: Parameters<FetchLike>[0],
    init?: Parameters<FetchLike>[1]
  ): Promise<Response> {
    const gatedFetch = this.buildSandboxedFetch('oauth transport');
    const credential = await this.readMatchingCredential();
    const headers = requestHeaders(init);
    if (credential?.tokens?.access_token) {
      headers.set('Authorization', `Bearer ${credential.tokens.access_token}`);
    }

    const response = await gatedFetch(
      input,
      cloneRequestInitWithHeaders(init, headers)
    );
    if (response.status !== 401 || !credential?.tokens?.refresh_token) {
      return response;
    }

    const refreshed = await this.refreshCredential(credential);
    if (!refreshed) {
      return response;
    }

    await response.body?.cancel();
    const refreshedCredential = await this.readMatchingCredential();
    const retryHeaders = requestHeaders(init);
    if (refreshedCredential?.tokens?.access_token) {
      retryHeaders.set(
        'Authorization',
        `Bearer ${refreshedCredential.tokens.access_token}`
      );
    }

    return await gatedFetch(
      input,
      cloneRequestInitWithHeaders(init, retryHeaders)
    );
  }

  private async readMatchingCredential(): Promise<
    McpOAuthServerCredential | undefined
  > {
    return (await this.readMatchingCredentialSnapshot()).credential;
  }

  private async readMatchingCredentialSnapshot(): Promise<{
    credential?: McpOAuthServerCredential;
    revision: number;
  }> {
    const snapshot = await this.storage.readServerCredentialSnapshot(
      this.serverName,
      this.serverUrl
    );
    const credential = snapshot.credential;
    if (!credential?.authorizationServerIssuer) {
      return { revision: snapshot.revision };
    }
    const configuredIssuer = this.configuredAuthorizationServerIssuer;
    if (
      configuredIssuer &&
      normalizeIssuer(credential.authorizationServerIssuer) !== configuredIssuer
    ) {
      return { revision: snapshot.revision };
    }
    return snapshot;
  }

  /**
   * Probes the authorization endpoint with a redirect-suppressed GET before
   * sending the user's browser there. A valid request yields a redirect or a
   * rendered login page; a non-429 4xx means the authorization server
   * rejected the request outright (e.g. `Unknown client` for a CIMD URL
   * client ID), which it cannot deliver to the redirect URI of an unknown
   * client.
   *
   * A 500 from a DCR-capable authorization server also reports `false`.
   * Canva returns this before any user interaction for Factory's CIMD URL
   * client, while still advertising DCR as the standards-compliant fallback.
   * Rate limits, gateway/service-unavailable 5xx responses, timeouts, and
   * network failures are inconclusive and must not demote CIMD: a fallback
   * here registers a DCR client that sticks around, so an over-eager trigger
   * would quietly invalidate CIMD for the server and mask transient or
   * legitimate failures that should surface to the user instead. The probe
   * runs before the authorization-callback timeout exists, so it carries its
   * own bound; a stalled connection aborts into the catch and keeps CIMD.
   */
  private async authorizationUrlAccepted(
    authorizationUrl: URL,
    discovery: OAuthDiscoveryResult
  ): Promise<boolean> {
    try {
      const response = await this.buildSandboxedFetch(
        'oauth authorization preflight'
      )(authorizationUrl, {
        redirect: 'manual',
        signal: AbortSignal.timeout(AUTHORIZE_PREFLIGHT_TIMEOUT_MS),
      });
      await response.body?.cancel();
      if (response.status >= 400 && response.status < 500) {
        return response.status === 429;
      }
      if (
        response.status === 500 &&
        discovery.authServerMetadata?.registration_endpoint
      ) {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }

  /**
   * Resolves the RFC 8707 resource indicator for authorization and token
   * requests. The protected resource metadata's `resource` value is the
   * server's canonical identifier (RFC 9728) and is what the authorization
   * server validates as the audience, so it takes precedence over the
   * configured endpoint URL whenever it legitimately covers that URL
   * (e.g. Common Room declares `https://mcp.commonroom.io/` while serving
   * MCP at `/mcp`). An explicit config override takes precedence, including
   * `false` to omit the indicator for incompatible authorization servers.
   * Without metadata or an override, fall back to the server URL.
   */
  private resolveResource(discovery?: OAuthDiscoveryResult): URL | undefined {
    if (this.configuredResource === false) {
      return undefined;
    }
    if (this.configuredResource !== undefined) {
      return new VerbatimResourceUrl(this.configuredResource);
    }

    const defaultResource = resourceUrlFromServerUrl(this.serverUrl);
    const declaredResource = discovery?.resourceMetadata?.resource;
    if (declaredResource === undefined) {
      return defaultResource;
    }
    if (
      !checkResourceAllowed({
        requestedResource: defaultResource,
        configuredResource: declaredResource,
      })
    ) {
      throw new McpOAuthGuidanceError(
        'MCP OAuth protected resource metadata does not cover the server URL',
        {
          name: this.serverName,
          url: getUrlOrigin(this.serverUrl),
          reason: 'resource_metadata_mismatch',
          errorMessage: resourceMismatchGuidance(
            declaredResource,
            this.serverUrl
          ),
        }
      );
    }
    return new URL(declaredResource);
  }

  private resolveRefreshResource(
    storedResource: string | undefined
  ): URL | undefined {
    if (this.configuredResource === false) {
      return undefined;
    }
    if (this.configuredResource !== undefined) {
      return new VerbatimResourceUrl(this.configuredResource);
    }
    return storedResource
      ? new VerbatimResourceUrl(storedResource)
      : resourceUrlFromServerUrl(this.serverUrl);
  }

  private resolveScope(discovery?: OAuthDiscoveryResult): string | undefined {
    return (
      this.configuredScopes?.join(' ') ||
      discovery?.scopes?.join(' ') ||
      this.discoveredMetadata?.scopes?.join(' ') ||
      // No configured or advertised scopes: omit scope entirely so the
      // authorization server applies its own defaults (RFC 6749 §3.3).
      undefined
    );
  }

  private getTokenEndpointAuthMethod(
    authServerMetadata?: AuthorizationServerMetadata
  ): OAuthClientMetadata['token_endpoint_auth_method'] {
    if (this.configuredTokenEndpointAuthMethod) {
      return this.configuredTokenEndpointAuthMethod;
    }

    const supportedAuthMethods =
      authServerMetadata?.token_endpoint_auth_methods_supported;
    const hasConfiguredSecret =
      this.configuredClientInformation?.client_secret !== undefined;
    const methods: McpOAuthTokenEndpointAuthMethod[] = hasConfiguredSecret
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
      if (supportedAuthMethods?.includes(method)) {
        return method;
      }
    }

    return hasConfiguredSecret
      ? McpOAuthTokenEndpointAuthMethod.ClientSecretPost
      : McpOAuthTokenEndpointAuthMethod.None;
  }

  private canRetryClientSecretBasicAsPost({
    error,
    clientInformation,
    authServerMetadata,
  }: {
    error: unknown;
    clientInformation: OAuthClientInformationMixed;
    authServerMetadata?: AuthorizationServerMetadata;
  }): boolean {
    if (
      this.configuredTokenEndpointAuthMethod ===
      McpOAuthTokenEndpointAuthMethod.ClientSecretBasic
    ) {
      return false;
    }
    if (!hasClientSecret(clientInformation)) {
      return false;
    }
    if (
      !authServerMetadata?.token_endpoint_auth_methods_supported?.includes(
        McpOAuthTokenEndpointAuthMethod.ClientSecretPost
      )
    ) {
      return false;
    }
    if (
      selectClientAuthMethod(clientInformation, authServerMetadata) !==
      McpOAuthTokenEndpointAuthMethod.ClientSecretBasic
    ) {
      return false;
    }
    return isClientAuthenticationFailure(error);
  }

  private async exchangeAuthorizationWithClientAuthFallback({
    authorizationServerIssuer,
    authServerMetadata,
    clientInformation,
    authorizationCode,
    codeVerifier,
    redirectUri,
    resource,
    fetchFn,
  }: {
    authorizationServerIssuer: string;
    authServerMetadata?: AuthorizationServerMetadata;
    clientInformation: OAuthClientInformationMixed;
    authorizationCode: string;
    codeVerifier: string;
    redirectUri: string;
    resource: URL | undefined;
    fetchFn: FetchLike;
  }): Promise<{
    tokens: OAuthTokens;
    clientInformation: OAuthClientInformationMixed;
  }> {
    try {
      return {
        tokens: await exchangeAuthorization(authorizationServerIssuer, {
          metadata: authServerMetadata,
          clientInformation,
          authorizationCode,
          codeVerifier,
          redirectUri,
          resource,
          fetchFn,
        }),
        clientInformation,
      };
    } catch (error) {
      if (
        !this.canRetryClientSecretBasicAsPost({
          error,
          clientInformation,
          authServerMetadata,
        })
      ) {
        throw error;
      }
      logWarn(
        'Retrying MCP OAuth code exchange with client_secret_post authentication',
        {
          name: this.serverName,
          url: getUrlOrigin(this.serverUrl),
          baseUrl: getUrlOrigin(authorizationServerIssuer),
          reason: 'client_secret_basic_rejected',
        }
      );
      const postClientInformation =
        withClientSecretPostAuthMethod(clientInformation);
      return {
        tokens: await exchangeAuthorization(authorizationServerIssuer, {
          metadata: authServerMetadata,
          clientInformation: postClientInformation,
          authorizationCode,
          codeVerifier,
          redirectUri,
          resource,
          fetchFn,
          addClientAuthentication: addClientSecretPostAuthentication(
            postClientInformation
          ),
        }),
        clientInformation: postClientInformation,
      };
    }
  }

  private async refreshAuthorizationWithClientAuthFallback({
    authorizationServerIssuer,
    authServerMetadata,
    clientInformation,
    refreshToken,
    resource,
    fetchFn,
  }: {
    authorizationServerIssuer: string;
    authServerMetadata?: AuthorizationServerMetadata;
    clientInformation: OAuthClientInformationMixed;
    refreshToken: string;
    resource: URL | undefined;
    fetchFn: FetchLike;
  }): Promise<{
    tokens: OAuthTokens;
    clientInformation: OAuthClientInformationMixed;
  }> {
    try {
      return {
        tokens: await refreshAuthorization(authorizationServerIssuer, {
          metadata: authServerMetadata,
          clientInformation,
          refreshToken,
          resource,
          fetchFn,
        }),
        clientInformation,
      };
    } catch (error) {
      if (
        !this.canRetryClientSecretBasicAsPost({
          error,
          clientInformation,
          authServerMetadata,
        })
      ) {
        throw error;
      }
      logWarn(
        'Retrying MCP OAuth token refresh with client_secret_post authentication',
        {
          name: this.serverName,
          url: getUrlOrigin(this.serverUrl),
          baseUrl: getUrlOrigin(authorizationServerIssuer),
          reason: 'client_secret_basic_rejected',
        }
      );
      const postClientInformation =
        withClientSecretPostAuthMethod(clientInformation);
      return {
        tokens: await refreshAuthorization(authorizationServerIssuer, {
          metadata: authServerMetadata,
          clientInformation: postClientInformation,
          refreshToken,
          resource,
          fetchFn,
          addClientAuthentication: addClientSecretPostAuthentication(
            postClientInformation
          ),
        }),
        clientInformation: postClientInformation,
      };
    }
  }

  private clientMetadata(
    discovery?: OAuthDiscoveryResult
  ): OAuthClientMetadata {
    return {
      client_name: MCP_OAUTH_CLIENT_NAME,
      client_uri: MCP_OAUTH_CLIENT_URI,
      logo_uri: MCP_OAUTH_CLIENT_METADATA.logo_uri,
      // Keep DCR coverage independent of the compact CIMD document to avoid
      // re-registration churn when callback ports drift. Include the active
      // URI for configured ports or remote callbacks outside the default set.
      redirect_uris: [
        ...new Set([
          ...MCP_OAUTH_DYNAMIC_CLIENT_REDIRECT_URIS,
          this.redirectUrl,
        ]),
      ],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: this.getTokenEndpointAuthMethod(
        discovery?.authServerMetadata
      ),
      scope: this.resolveScope(discovery),
    };
  }

  private resolveClientMetadataUrl(
    discovery: OAuthDiscoveryResult
  ): string | undefined {
    if (this.clientMetadataUrlIsRejected()) {
      return undefined;
    }
    if (
      discovery.authServerMetadata?.client_id_metadata_document_supported !==
      true
    ) {
      return undefined;
    }

    if (
      this.getTokenEndpointAuthMethod(discovery.authServerMetadata) !==
      MCP_OAUTH_PUBLIC_CLIENT_TOKEN_ENDPOINT_AUTH_METHOD
    ) {
      return undefined;
    }

    if (this.configuredClientMetadataUrl) {
      return this.configuredClientMetadataUrl;
    }

    return isPublishedClientRedirectUri(this.redirectUrl)
      ? MCP_OAUTH_CLIENT_METADATA_URL
      : undefined;
  }

  private resolveClientMetadataUrlAfterRegistrationFailure(
    error: unknown,
    discovery: OAuthDiscoveryResult
  ): string | undefined {
    if (
      !(error instanceof McpClientRegistrationUnavailableError) ||
      error.metadata?.reason !== 'registration_failed'
    ) {
      return undefined;
    }

    if (this.configuredClientMetadataUrl) {
      return this.configuredClientMetadataUrl;
    }

    if (
      this.configuredTokenEndpointAuthMethod &&
      this.configuredTokenEndpointAuthMethod !==
        MCP_OAUTH_PUBLIC_CLIENT_TOKEN_ENDPOINT_AUTH_METHOD
    ) {
      return undefined;
    }

    return this.resolveClientMetadataUrl(discovery);
  }

  private canReuseStoredClientInformation(
    discovery: OAuthDiscoveryResult,
    clientInformation: OAuthClientInformationMixed | undefined
  ): boolean {
    if (!clientInformation?.client_id) {
      return false;
    }

    const redirectUris =
      'redirect_uris' in clientInformation &&
      Array.isArray(clientInformation.redirect_uris)
        ? clientInformation.redirect_uris
        : undefined;

    if (isUrlClientId(clientInformation.client_id)) {
      const clientMetadataUrl = this.resolveClientMetadataUrl(discovery);
      if (clientMetadataUrl) {
        return clientInformation.client_id === clientMetadataUrl;
      }
      if (
        clientInformation.client_id === this.configuredClientMetadataUrl ||
        clientInformation.client_id === MCP_OAUTH_CLIENT_METADATA_URL
      ) {
        return false;
      }
      return Boolean(redirectUris?.includes(String(this.redirectUrl)));
    }

    // DCR-registered clients stay reusable even when the server advertises
    // CIMD: re-authenticating through the shared URL client can dead-end on
    // servers that advertise support but reject the client (CLI-1170), and
    // replaceClient (after invalid_client) still bypasses reuse when the
    // stored registration has gone stale.
    if (redirectUris && !redirectUris.includes(String(this.redirectUrl))) {
      return false;
    }

    return true;
  }

  private async resolveClientInformation({
    authorizationServerIssuer,
    discovery,
    replaceClient,
  }: {
    authorizationServerIssuer: string;
    discovery: OAuthDiscoveryResult;
    replaceClient: boolean;
  }): Promise<OAuthClientInformationMixed> {
    if (this.configuredClientInformation) {
      if (
        this.configuredAuthorizationServerIssuer &&
        this.configuredAuthorizationServerIssuer !== authorizationServerIssuer
      ) {
        throw new McpOAuthGuidanceError(
          'Configured MCP OAuth credentials belong to a different authorization server',
          {
            name: this.serverName,
            url: getUrlOrigin(this.serverUrl),
            baseUrl: getUrlOrigin(authorizationServerIssuer),
            reason: 'configured_issuer_mismatch',
            errorMessage: configuredIssuerMismatchGuidance(
              this.configuredAuthorizationServerIssuer,
              authorizationServerIssuer
            ),
          }
        );
      }
      logInfo('MCP OAuth resolved configured client information', {
        name: this.serverName,
        url: getUrlOrigin(this.serverUrl),
        baseUrl: getUrlOrigin(authorizationServerIssuer),
        reason: 'configured_client',
      });
      return this.configuredClientInformation;
    }

    const storedCredential = await this.readMatchingCredential();
    if (
      !replaceClient &&
      storedCredential?.authorizationServerIssuer ===
        authorizationServerIssuer &&
      this.canReuseStoredClientInformation(
        discovery,
        storedCredential.clientInformation
      )
    ) {
      logInfo('MCP OAuth resolved stored client information', {
        name: this.serverName,
        url: getUrlOrigin(this.serverUrl),
        baseUrl: getUrlOrigin(authorizationServerIssuer),
        reason: 'stored_client',
      });
      return storedCredential.clientInformation;
    }

    const clientMetadataUrl = this.resolveClientMetadataUrl(discovery);
    if (clientMetadataUrl) {
      logInfo('MCP OAuth resolved client metadata URL', {
        name: this.serverName,
        url: getUrlOrigin(this.serverUrl),
        baseUrl: getUrlOrigin(authorizationServerIssuer),
        reason: this.configuredClientMetadataUrl
          ? 'configured_client_metadata'
          : 'published_client_metadata',
      });
      return { client_id: clientMetadataUrl };
    }

    logInfo('MCP OAuth registering client dynamically', {
      name: this.serverName,
      url: getUrlOrigin(this.serverUrl),
      baseUrl: getUrlOrigin(authorizationServerIssuer),
      reason: replaceClient ? 'replace_client' : 'no_client',
    });
    return await this.registerDynamicClient(
      authorizationServerIssuer,
      discovery
    ).catch((error: unknown) => {
      throw new McpClientRegistrationUnavailableError(
        authorizationServerIssuer,
        this.serverName,
        getUrlOrigin(this.serverUrl),
        error
      );
    });
  }

  /**
   * Registers with the full redirect-URI allow-list, retrying once with only
   * the active callback URI when the authorization server rejects the large
   * set during metadata validation. RFC 7591 permits redirect_uris arrays and
   * GitLab accepts all 110, but strictly-validating servers are an external
   * compatibility boundary we cannot enumerate; only a metadata rejection
   * (never transport, quota, or policy failures) earns the retry.
   */
  private async registerDynamicClient(
    authorizationServerIssuer: string,
    discovery: OAuthDiscoveryResult
  ): Promise<OAuthClientInformationMixed> {
    const fetchFn = this.buildSandboxedFetch('oauth client registration');
    try {
      return await registerClient(authorizationServerIssuer, {
        metadata: discovery.authServerMetadata,
        clientMetadata: this.clientMetadata(discovery),
        fetchFn,
      });
    } catch (error) {
      if (!isRedirectSetRejection(error)) {
        throw error;
      }
      logWarn(
        'MCP OAuth redirect-set registration rejected, retrying with the active callback URI',
        {
          name: this.serverName,
          url: getUrlOrigin(this.serverUrl),
          baseUrl: getUrlOrigin(authorizationServerIssuer),
          reason: 'registration_redirect_set_rejected',
          cause: error,
        }
      );
      return await registerClient(authorizationServerIssuer, {
        metadata: discovery.authServerMetadata,
        clientMetadata: {
          ...this.clientMetadata(discovery),
          redirect_uris: [this.redirectUrl],
        },
        fetchFn,
      });
    }
  }

  private async resolveDiscovery({
    allowNetwork = true,
  }: {
    allowNetwork?: boolean;
  } = {}): Promise<OAuthDiscoveryResult> {
    const localMetadata = this.discoveredMetadata;
    if (localMetadata?.authServerMetadata || localMetadata?.resourceMetadata) {
      return {
        requiresAuth: true,
        resourceMetadata: localMetadata.resourceMetadata,
        authServerMetadata: localMetadata.authServerMetadata,
        scopes: localMetadata.scopes,
      };
    }

    if (!allowNetwork) {
      return { requiresAuth: true };
    }

    return await OAuthDiscovery.discoverOAuthSupport(this.serverUrl, {
      challenge: this.observedChallenge,
      fetchFn: this.buildSandboxedFetch('oauth discovery'),
    });
  }

  private resolveAuthorizationServerIssuer(
    discovery: OAuthDiscoveryResult
  ): string {
    const discoveredIssuer =
      discovery.authServerMetadata?.issuer ??
      discovery.resourceMetadata?.authorization_servers?.[0];
    if (this.configuredAuthorizationServerIssuer && discoveredIssuer) {
      const normalizedDiscoveredIssuer = normalizeIssuer(discoveredIssuer);
      if (
        this.configuredAuthorizationServerIssuer !== normalizedDiscoveredIssuer
      ) {
        throw new McpOAuthGuidanceError(
          'Configured MCP OAuth credentials belong to a different authorization server',
          {
            name: this.serverName,
            url: getUrlOrigin(this.serverUrl),
            baseUrl: getUrlOrigin(normalizedDiscoveredIssuer),
            reason: 'configured_issuer_mismatch',
            errorMessage: configuredIssuerMismatchGuidance(
              this.configuredAuthorizationServerIssuer,
              normalizedDiscoveredIssuer
            ),
          }
        );
      }
    }
    const issuer = this.configuredAuthorizationServerIssuer ?? discoveredIssuer;
    if (!issuer) {
      throw new McpOAuthGuidanceError(
        'OAuth authorization server issuer is unavailable',
        {
          name: this.serverName,
          url: getUrlOrigin(this.serverUrl),
          reason: 'issuer_unavailable',
          errorMessage: issuerUnavailableGuidance(),
        }
      );
    }
    const issuerSource = this.configuredAuthorizationServerIssuer
      ? 'configured'
      : discovery.authServerMetadata?.issuer
        ? 'auth_server_metadata'
        : 'resource_metadata';
    const normalized = normalizeIssuer(issuer);
    logInfo('MCP OAuth resolved authorization server issuer', {
      name: this.serverName,
      url: getUrlOrigin(this.serverUrl),
      baseUrl: getUrlOrigin(normalized),
      reason: issuerSource,
    });
    return normalized;
  }

  private notifyAuthorizationRequired({
    authorizationUrl,
    state,
    cimdFallbackAvailable = false,
  }: {
    authorizationUrl: URL;
    state: string;
    cimdFallbackAvailable?: boolean;
  }): void {
    const urlString = authorizationUrl.toString();
    logInfo('OAuth authorization required', {
      name: this.serverName,
      origin: getUrlOrigin(this.serverUrl),
      url: getUrlOrigin(authorizationUrl),
      isEnabled: this.autoOpenBrowser,
    });

    if (this.autoOpenBrowser && !this.isRemoteSession && this.onNotification) {
      void openBrowser(urlString);
    }

    const fallbackHint = cimdFallbackAvailable
      ? `\n\n${cimdFallbackHint()}`
      : '';
    this.onNotification?.(
      `Authentication required for ${this.serverName}. If your browser doesn't open automatically, copy this URL manually:\n${urlString}\n\nReturn here after authenticating in your browser.${fallbackHint}`
    );

    this.onAuthRequired?.({
      serverName: this.serverName,
      authUrl: urlString,
      message: `Authentication required for ${this.serverName}${fallbackHint}`,
      state,
    });
  }

  private async waitForAuthorizationCode(
    state: string
  ): Promise<{ code: string }> {
    const pendingCode = this.isRemoteSession
      ? this.callbackServer.waitForSubmittedCodeWithState({
          state,
          serverName: this.serverName,
        })
      : this.callbackServer.waitForCallbackWithState({
          state,
          serverName: this.serverName,
        });

    // When the timeout below cancels the pending callback it rejects this
    // promise too; absorb that losing-race rejection so it never surfaces as an
    // unhandled rejection.
    pendingCode.catch(() => undefined);

    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      const result = await Promise.race([
        pendingCode,
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            this.callbackServer.cancelPendingCallbackForState(
              state,
              SettledOAuthFlowReason.Expired
            );
            reject(
              new McpOAuthGuidanceError(
                'Timed out waiting for MCP OAuth authorization callback',
                {
                  name: this.serverName,
                  url: getUrlOrigin(this.serverUrl),
                  timeout: this.authorizationTimeoutMs,
                  reason: 'authorization_timeout',
                  errorMessage: authorizationTimeoutGuidance(
                    this.authorizationTimeoutMs
                  ),
                }
              )
            );
          }, this.authorizationTimeoutMs);
        }),
      ]);

      if (result.state !== state) {
        throw new McpOAuthGuidanceError(
          'OAuth state mismatch: possible CSRF attack',
          {
            name: this.serverName,
            url: getUrlOrigin(this.serverUrl),
            reason: 'state_mismatch',
            errorMessage: stateMismatchGuidance(),
          }
        );
      }

      return { code: result.code };
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }
}
