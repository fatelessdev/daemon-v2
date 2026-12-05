import { startAuthorization } from '@modelcontextprotocol/sdk/client/auth.js';
import {
  checkResourceAllowed,
  resourceUrlFromServerUrl,
} from '@modelcontextprotocol/sdk/shared/auth-utils.js';

import {
  McpOAuthAuthorizationRequestAnswer,
  McpOAuthAuthorizationResponseIssuerFailure,
  McpOAuthGrantRefreshPhase,
  McpOAuthRefreshFailureReason,
} from '@factory/common/mcp-oauth';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import { encodeDeliveryState, splitCallbackDelivery } from '@factory/utils/mcp';
import {
  authorizationRequestAnswer,
  authorizationResponseIssuerFailure,
  dynamicClientMetadata,
  exchangeAuthorizationCode,
  normalizeIssuer,
  parseAuthorizationChallenge,
  readGrantSnapshot,
  refreshGrant,
  registerClientWithRedirectFallback,
  selectTokenEndpointAuthMethod,
  toStoredTokens,
  VerbatimResourceUrl,
} from '@factory/utils/mcp-oauth';

import { MCP_OAUTH_AUTHORIZATION_TIMEOUT_MS } from '@/mcp/constants';
import {
  assertMcpNetworkAccess,
  followSandboxedMcpRedirects,
} from '@/mcp/sandbox';
import { fetchWithMcpToolDispatchGuard } from '@/mcp/utils';
import type { McpVaultBinding } from '@/services/mcp/credentials/types';
import { SettledOAuthFlowReason } from '@/services/mcp/enums';
import type { OAuthCallbackServer } from '@/services/mcp/oauth/CallbackServer';
import {
  MCP_OAUTH_CALLBACK_MAX_PORT_ATTEMPTS,
  MCP_OAUTH_CALLBACK_START_PORT,
  MCP_OAUTH_CLIENT_METADATA_URL,
  MCP_OAUTH_CLIENT_REDIRECT_URIS,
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
  McpOAuthDriverStorage,
  McpRequestCredential,
} from '@/services/mcp/oauth/core/types';
import { OAuthDiscovery } from '@/services/mcp/oauth/OAuthDiscovery';
import type {
  AuthorizationResponseIssuerValidator,
  OAuthDiscoveryResult,
} from '@/services/mcp/oauth/types';
import { getUrlOrigin } from '@/services/mcp/oauth/url';
import { openBrowser } from '@/utils/openBrowser';

import type {
  McpOAuthAuthorizationChallenge,
  McpOAuthGrantIdentity,
  McpOAuthServerCredential,
  McpOAuthServerCredentialSnapshot,
} from '@factory/common/mcp-oauth';
import type { McpOAuthTokenEndpointAuthMethod } from '@factory/droid-sdk-core/protocol/mcp-oauth';
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';

/**
 * How long before `expiresAt` a stored token counts as expired. It covers
 * clock skew and the time a request is in flight; a 401 covers the rest.
 */
const MCP_OAUTH_EXPIRED_TOKEN_WINDOW_MS = 60_000;

function isKnownExpiredToken(
  credential: McpOAuthServerCredential | undefined
): credential is McpOAuthServerCredential {
  const tokens = credential?.tokens;
  return (
    tokens?.refresh_token !== undefined &&
    tokens.expiresAt !== undefined &&
    tokens.expiresAt <= Date.now() + MCP_OAUTH_EXPIRED_TOKEN_WINDOW_MS
  );
}

/**
 * Whether a local token can still authorize a request: it has not expired,
 * or a refresh can replace it. An expired token with no refresh token can
 * only get a 401, so it does not keep the vault from answering.
 */
function hasUsableLocalToken(
  credential: McpOAuthServerCredential | undefined
): boolean {
  const tokens = credential?.tokens;
  if (!tokens?.access_token) return false;
  return (
    Boolean(tokens.refresh_token) ||
    typeof tokens.expiresAt !== 'number' ||
    tokens.expiresAt > Date.now()
  );
}

function fetchInputToUrl(input: string | URL | Request): string {
  if (typeof input === 'string') {
    return input;
  }
  if (input instanceof URL) {
    return input.toString();
  }
  return input.url;
}

const MCP_OAUTH_CLIENT_REDIRECT_URI_SET = new Set<string>(
  MCP_OAUTH_CLIENT_REDIRECT_URIS
);

const AUTHORIZE_PREFLIGHT_TIMEOUT_MS = 5_000;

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
  // RFC 8252 §7.3 allows variable ports for loopback IP literals, not localhost.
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

function withBearer(
  init: RequestInit | undefined,
  credential: McpRequestCredential
): RequestInit {
  const headers = requestHeaders(init);
  const token =
    'lease' in credential
      ? credential.lease.accessToken
      : credential.stored?.tokens?.access_token;
  if (token) headers.set('Authorization', `Bearer ${token}`);
  return cloneRequestInitWithHeaders(init, headers);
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

function authorizationResponseIssuerGuidance(
  failure: McpOAuthAuthorizationResponseIssuerFailure
): string {
  const causes = {
    [McpOAuthAuthorizationResponseIssuerFailure.Mismatch]:
      'The authorization response named a different authorization server than the one this sign-in started with.',
    [McpOAuthAuthorizationResponseIssuerFailure.Missing]:
      'The authorization server declares that it names itself in authorization responses, but this response did not.',
  } satisfies Record<McpOAuthAuthorizationResponseIssuerFailure, string>;
  const cause = causes[failure];
  return (
    `${cause} The authorization code was not used, to prevent a mix-up attack. ` +
    `Re-run authentication in a fresh browser session; if this keeps happening, contact the MCP server operator.`
  );
}

export class McpOAuthDriver {
  private readonly serverName: string;

  private readonly serverUrl: string;

  private readonly storage: McpOAuthDriverStorage;

  private readonly callbackServer: OAuthCallbackServer;

  private readonly onNotification?: (message: string) => void;

  private readonly onAuthRequired?: McpOAuthDriverOptions['onAuthRequired'];

  private readonly onAuthorizationReceived?: () => void;

  private readonly autoOpenBrowser: boolean;

  private readonly configuredScopes?: string[];

  private readonly configuredResource?: string | false;

  private readonly configuredClientInformation?: McpOAuthDriverOptions['configuredClientInformation'];

  private readonly configuredAuthorizationServerIssuer?: string;

  /** As configured, for RFC 9207's exact string comparison. */
  private readonly configuredAuthorizationServerIssuerIdentifier?: string;

  private readonly configuredClientMetadataUrl?: string;

  private readonly configuredTokenEndpointAuthMethod?: McpOAuthTokenEndpointAuthMethod;

  private readonly configuredUseLocalhostCallback: boolean;

  private readonly skipOfflineAccessConsentPrompt: boolean;

  private readonly remoteCallbackUri?: string;

  private warnedAboutRemoteCallback = false;

  private readonly discoveredMetadata?: McpOAuthDriverMetadata;

  private readonly replaceClientOnConnect: boolean;

  private readonly authorizationTimeoutMs: number;

  private lastRefreshFailure?:
    | McpOAuthRefreshFailureReason.InvalidClient
    | McpOAuthRefreshFailureReason.InvalidGrant;

  private observedChallenge?: McpOAuthAuthorizationChallenge;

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

  private readonly vault?: McpVaultBinding;

  private readonly assertLive: () => void;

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
    configuredUseLocalhostCallback = false,
    skipOfflineAccessConsentPrompt = false,
    remoteCallbackUri,
    discoveredMetadata,
    initialAuthorizationChallenge,
    replaceClientOnConnect = false,
    authorizationTimeoutMs = MCP_OAUTH_AUTHORIZATION_TIMEOUT_MS,
    isClientMetadataUrlRejected,
    onClientMetadataUrlRejected,
    vault,
    assertLive = () => {},
  }: McpOAuthDriverOptions) {
    this.vault = vault;
    this.assertLive = assertLive;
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
    this.configuredAuthorizationServerIssuerIdentifier =
      configuredAuthorizationServerIssuer || undefined;
    this.configuredClientMetadataUrl = configuredClientMetadataUrl;
    this.configuredTokenEndpointAuthMethod = configuredTokenEndpointAuthMethod;
    this.configuredUseLocalhostCallback = configuredUseLocalhostCallback;
    this.skipOfflineAccessConsentPrompt = skipOfflineAccessConsentPrompt;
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
      this.remoteCallbackUri ??
        this.callbackServer.getRedirectUri({
          useLocalhost: this.configuredUseLocalhostCallback,
        })
    );
  }

  get redirectUrl(): string {
    return this.callbackUri.redirectUri;
  }

  get isRemoteSession(): boolean {
    return Boolean(this.remoteCallbackUri);
  }

  get authorizationChallenge(): McpOAuthAuthorizationChallenge | undefined {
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
        const response = await fetchWithMcpToolDispatchGuard(input, init);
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
    const challenge = parseAuthorizationChallenge(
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
    // Every local sign-in starts here. A server that only the vault may hold
    // a credential for gets the guidance instead, before any listener,
    // discovery, or registration.
    this.assertLive();
    this.vault?.checkLocalSignIn();
    // The redirect URI is fixed here, at the start of the flow: client
    // reuse, registration metadata, and the authorization request below all
    // read it, so the loopback listener must be bound before any of them.
    if (!this.isRemoteSession) {
      await this.callbackServer.start({
        useLocalhost: this.configuredUseLocalhostCallback,
      });
    } else if (
      this.configuredUseLocalhostCallback &&
      !this.warnedAboutRemoteCallback
    ) {
      this.warnedAboutRemoteCallback = true;
      logWarn('Ignoring useLocalhostCallback for relayed MCP OAuth sign-in', {
        name: this.serverName,
      });
    }
    const discovery = await this.resolveDiscovery();
    const { authorizationServerIssuer, issuerIdentifier } =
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
        issuerIdentifier,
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
      // A refused URL client is demoted only once a fallback client exists:
      // without one (no registration endpoint, no stored client) the
      // demotion would strand later connects in this process on a
      // registration that cannot succeed. The local flag alone steers
      // resolveClientInformation away from the URL client meanwhile.
      if (demotionReason === 'cimd_client_rejected') {
        this.clientMetadataUrlRejected = true;
      } else {
        this.markClientMetadataUrlRejected();
      }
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
      try {
        clientInformation = await this.resolveClientInformation({
          authorizationServerIssuer,
          discovery,
          replaceClient,
        });
      } catch (fallbackError) {
        this.clientMetadataUrlRejected = false;
        throw fallbackError;
      }
      this.markClientMetadataUrlRejected();
      exchanged = await this.authorizeAndExchange({
        authorizationServerIssuer,
        issuerIdentifier,
        discovery,
        clientInformation,
        scope,
        resource,
      });
    }
    clientInformation = exchanged.clientInformation;

    let didWrite = false;
    try {
      // The storage revision check below does not see a replaced connection.
      this.assertLive();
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
    issuerIdentifier,
    discovery,
    clientInformation,
    scope,
    resource,
  }: {
    authorizationServerIssuer: string;
    issuerIdentifier: string;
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
        // Backported to @modelcontextprotocol/sdk 1.32.1 by
        // patches/@modelcontextprotocol+sdk+1.32.1.patch from
        // modelcontextprotocol/typescript-sdk#2877, which no release has yet.
        skipOfflineAccessConsentPrompt: this.skipOfflineAccessConsentPrompt,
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

    const validateIssuer = await this.authorizationResponseIssuerValidator({
      discovery,
      expectedIssuer: issuerIdentifier,
    });
    // No prompt for a connection replaced while the sign-in started.
    this.assertLive();
    const pendingCode = this.waitForAuthorizationCode(state, validateIssuer);
    try {
      this.notifyAuthorizationRequired({
        authorizationUrl,
        state,
        cimdFallbackAvailable:
          isUrlClientId(clientInformation.client_id) &&
          this.configuredClientInformation === undefined &&
          discovery.authServerMetadata?.registration_endpoint !== undefined,
      });
      const code = await pendingCode;
      // The callback wait can outlast the connection that started it, and
      // a code exchanged for a replaced connection mints a grant no
      // connection may hold.
      this.assertLive();
      this.onAuthorizationReceived?.();
      const exchanged = await exchangeAuthorizationCode({
        authorizationServerIssuer,
        authServerMetadata: discovery.authServerMetadata,
        clientInformation,
        authorizationCode: code,
        codeVerifier,
        redirectUri: this.redirectUrl,
        resource,
        fetchFn: this.buildSandboxedFetch('oauth token exchange'),
        configuredTokenEndpointAuthMethod:
          this.configuredTokenEndpointAuthMethod,
        onClientSecretBasicRejected: () => {
          logWarn(
            'Retrying MCP OAuth code exchange with client_secret_post authentication',
            {
              name: this.serverName,
              url: getUrlOrigin(this.serverUrl),
              baseUrl: getUrlOrigin(authorizationServerIssuer),
              reason: 'client_secret_basic_rejected',
            }
          );
        },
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
    const replaceClient =
      this.lastRefreshFailure === McpOAuthRefreshFailureReason.InvalidClient;
    this.lastRefreshFailure = undefined;
    await this.authenticate({ replaceClient });
  }

  async refreshCredential(
    credential?: McpOAuthServerCredential
  ): Promise<boolean> {
    this.assertLive();
    const candidate = credential ?? (await this.readMatchingCredential());
    if (!candidate?.tokens?.refresh_token) {
      return false;
    }

    return await refreshGrant(
      {
        grantStore: this.storage,
        refreshCoordinator: this.storage,
        transport: { fetchFor: (phase) => this.buildSandboxedFetch(phase) },
        observer: {
          onClientSecretBasicRejected: (authorizationServerIssuer) => {
            logWarn(
              'Retrying MCP OAuth token refresh with client_secret_post authentication',
              {
                name: this.serverName,
                url: getUrlOrigin(this.serverUrl),
                baseUrl: getUrlOrigin(authorizationServerIssuer),
                reason: 'client_secret_basic_rejected',
              }
            );
          },
          onRefreshed: () => {
            logInfo('MCP OAuth token refresh successful', {
              name: this.serverName,
              url: getUrlOrigin(this.serverUrl),
            });
          },
          onRefreshFailed: (reason, error) => {
            logWarn('MCP OAuth token refresh failed', {
              name: this.serverName,
              url: getUrlOrigin(this.serverUrl),
              reason,
              errorMessage:
                error instanceof Error ? error.message : String(error),
              cause: error,
            });
          },
        },
      },
      {
        grant: this.grantIdentity,
        candidateAccessToken: candidate.tokens.access_token,
        knownAuthServerMetadata: this.discoveredMetadata?.authServerMetadata,
        configuredClientInformation: this.configuredClientInformation,
        configuredResource: this.configuredResource,
        configuredTokenEndpointAuthMethod:
          this.configuredTokenEndpointAuthMethod,
        onGrantRejected: (reason) => {
          this.lastRefreshFailure = reason;
        },
      }
    );
  }

  private async fetchWithCredential(
    input: Parameters<FetchLike>[0],
    init?: Parameters<FetchLike>[1]
  ): Promise<Response> {
    const response = await this.sendWithCredential(input, init);
    const challenged =
      response.status === 401 ||
      (response.status >= 400 && response.headers.has('www-authenticate'));
    if (!challenged || !this.vault) return response;
    // A kept 401, or a challenge such as a 403 insufficient_scope, would lead
    // to a sign-in on this device, which a vault-only server never gets: only
    // its connection in the Factory account can meet the challenge.
    try {
      this.vault.checkLocalSignIn();
    } catch (error) {
      await response.body?.cancel();
      throw error;
    }
    return response;
  }

  private async sendWithCredential(
    input: Parameters<FetchLike>[0],
    init?: Parameters<FetchLike>[1]
  ): Promise<Response> {
    const gatedFetch = this.buildSandboxedFetch('oauth transport');
    const sent = await this.pickCredential(input);
    this.assertLive();
    const response = await gatedFetch(input, withBearer(init, sent));
    if (response.status !== 401) return response;

    let next: McpRequestCredential | undefined;
    try {
      next = await this.recover(sent);
    } catch (error) {
      await response.body?.cancel();
      throw error;
    }
    if (!next) return response;
    await response.body?.cancel();
    this.assertLive();
    const retry = await gatedFetch(input, withBearer(init, next));
    if (retry.status === 401 && 'lease' in next && this.vault) {
      try {
        await this.vault.refused(next.lease);
      } catch (error) {
        await retry.body?.cancel();
        throw error;
      }
    }
    return retry;
  }

  /**
   * The credential of one request, chosen once: a usable local grant for the
   * exact server URL, else the vault's lease for a request to the server's
   * origin (a token, or none for a vault-only server), else the local grant
   * if any. The store key holds the exact server URL, so a grant for another
   * URL never counts, and reading it makes no network call. A vault token
   * never reaches the local grant store or its refresh, and a vault-only
   * server never gets the local grant: a server of the same name and URL
   * signed in here before leaves one that must not stand in for the vault.
   */
  private async pickCredential(
    input: Parameters<FetchLike>[0]
  ): Promise<McpRequestCredential> {
    this.assertLive();
    const found = await this.readMatchingCredential();
    const stored = found?.tokens && this.vault?.vaultOnly ? undefined : found;
    if (
      this.vault &&
      !hasUsableLocalToken(stored) &&
      new URL(fetchInputToUrl(input)).origin === new URL(this.serverUrl).origin
    ) {
      const lease = await this.vault.answer();
      if (lease) return { lease };
    }
    if (!isKnownExpiredToken(stored)) return { stored };

    logInfo('MCP OAuth stored token is expired; refreshing before request', {
      name: this.serverName,
      url: getUrlOrigin(this.serverUrl),
    });
    try {
      await this.refreshCredential(stored);
    } catch (error) {
      return {
        stored: await this.readMatchingCredential(),
        expiryRefreshError: error,
      };
    }
    return { stored: await this.readMatchingCredential() };
  }

  /**
   * After a 401, the credential to send once more, or undefined to keep the
   * 401: a refreshed local grant, or the vault's answer to the token this
   * request carried.
   */
  private async recover(
    sent: McpRequestCredential
  ): Promise<McpRequestCredential | undefined> {
    this.assertLive();
    if ('lease' in sent) {
      // A request without a token has nothing the vault could replace; its
      // 401 ends in fetchWithCredential with the guidance.
      if (!sent.lease.accessToken) return undefined;
      const lease = await this.vault?.refused(sent.lease);
      return lease ? { lease } : undefined;
    }
    const { stored, expiryRefreshError } = sent;
    if (!stored?.tokens?.refresh_token) return undefined;
    // A refresh that failed in transit can still have rotated the refresh
    // token at the provider, so a second attempt in this request could
    // spend a dead token and clear the grant. Fail as a 401 refresh would.
    if (expiryRefreshError !== undefined) throw expiryRefreshError;
    if (!(await this.refreshCredential(stored))) return undefined;
    return { stored: await this.readMatchingCredential() };
  }

  private async readMatchingCredential(): Promise<
    McpOAuthServerCredential | undefined
  > {
    return (await this.readMatchingCredentialSnapshot()).credential;
  }

  private get grantIdentity(): McpOAuthGrantIdentity {
    return {
      serverName: this.serverName,
      serverUrl: this.serverUrl,
      authorizationServerIssuer: this.configuredAuthorizationServerIssuer,
    };
  }

  private async readMatchingCredentialSnapshot(): Promise<McpOAuthServerCredentialSnapshot> {
    return await readGrantSnapshot(this.storage, this.grantIdentity);
  }

  /**
   * Probes the authorization endpoint before sending the user's browser
   * there; {@link authorizationRequestAnswer} owns which answers refuse the
   * client. An inconclusive answer keeps CIMD: a fallback registers a DCR
   * client that sticks around. The probe runs before the
   * authorization-callback timeout exists, so it carries its own bound.
   */
  private async authorizationUrlAccepted(
    authorizationUrl: URL,
    discovery: OAuthDiscoveryResult
  ): Promise<boolean> {
    const { answer, transportFailure } = await authorizationRequestAnswer({
      authorizationUrl,
      fetchFn: this.buildSandboxedFetch('oauth authorization preflight'),
      registrationAvailable: Boolean(
        discovery.authServerMetadata?.registration_endpoint
      ),
      signal: AbortSignal.timeout(AUTHORIZE_PREFLIGHT_TIMEOUT_MS),
    });
    if (transportFailure) {
      logInfo('MCP OAuth authorization preflight got no response', {
        name: this.serverName,
        reason: transportFailure,
      });
    }
    return answer !== McpOAuthAuthorizationRequestAnswer.Refused;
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

    return selectTokenEndpointAuthMethod({
      supportedMethods:
        authServerMetadata?.token_endpoint_auth_methods_supported,
      hasClientSecret:
        this.configuredClientInformation?.client_secret !== undefined,
    });
  }

  private clientMetadata(
    discovery?: OAuthDiscoveryResult
  ): OAuthClientMetadata {
    return dynamicClientMetadata({
      // Keep DCR coverage independent of the compact CIMD document to avoid
      // re-registration churn when callback ports drift. Include the active
      // URI for configured ports or remote callbacks outside the default set.
      redirectUris: [
        ...MCP_OAUTH_DYNAMIC_CLIENT_REDIRECT_URIS,
        this.redirectUrl,
      ],
      tokenEndpointAuthMethod: this.getTokenEndpointAuthMethod(
        discovery?.authServerMetadata
      ),
      scope: this.resolveScope(discovery),
    });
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

  private async registerDynamicClient(
    authorizationServerIssuer: string,
    discovery: OAuthDiscoveryResult
  ): Promise<OAuthClientInformationMixed> {
    return await registerClientWithRedirectFallback({
      authorizationServerIssuer,
      authServerMetadata: discovery.authServerMetadata,
      clientMetadata: this.clientMetadata(discovery),
      activeRedirectUri: this.redirectUrl,
      fetchFn: this.buildSandboxedFetch('oauth client registration'),
      onRedirectSetRejected: (error) => {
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
      },
    });
  }

  private async resolveDiscovery(): Promise<OAuthDiscoveryResult> {
    const localMetadata = this.discoveredMetadata;
    if (localMetadata?.authServerMetadata || localMetadata?.resourceMetadata) {
      return {
        requiresAuth: true,
        resourceMetadata: localMetadata.resourceMetadata,
        authServerMetadata: localMetadata.authServerMetadata,
        scopes: localMetadata.scopes,
      };
    }

    return await OAuthDiscovery.discoverOAuthSupport(this.serverUrl, {
      challenge: this.observedChallenge,
      fetchFn: this.buildSandboxedFetch(McpOAuthGrantRefreshPhase.Discovery),
    });
  }

  /**
   * Returns the normalized issuer that routes and stores credentials, and the
   * identifier as published or configured, which RFC 9207 compares by exact
   * string with the authorization response's `iss`.
   */
  private resolveAuthorizationServerIssuer(discovery: OAuthDiscoveryResult): {
    authorizationServerIssuer: string;
    issuerIdentifier: string;
  } {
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
    return {
      authorizationServerIssuer: normalized,
      issuerIdentifier:
        discovery.authServerMetadata?.issuer ??
        this.configuredAuthorizationServerIssuerIdentifier ??
        issuer,
    };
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

  /**
   * Undefined unless the opt-in `mcp_oauth_iss_validation_enabled` gate is
   * on; without it, repeated `iss` parameters also go through.
   */
  private async authorizationResponseIssuerValidator({
    discovery,
    expectedIssuer,
  }: {
    discovery: OAuthDiscoveryResult;
    expectedIssuer: string;
  }): Promise<AuthorizationResponseIssuerValidator | undefined> {
    if (!(await OAuthDiscovery.isIssuerValidationEnabled())) {
      return undefined;
    }
    return (issuerParameter) => {
      // A relayed code with no observation is treated as a response without
      // `iss`: the gate turns on only after every supported sender forwards it.
      const failure = authorizationResponseIssuerFailure({
        issuerParameter: issuerParameter ?? {},
        expectedIssuer,
        authServerMetadata: discovery.authServerMetadata,
      });
      if (!failure) return undefined;
      return new McpOAuthGuidanceError(
        'MCP OAuth authorization response failed issuer validation',
        {
          name: this.serverName,
          url: getUrlOrigin(this.serverUrl),
          baseUrl: getUrlOrigin(expectedIssuer),
          reason: failure,
          errorMessage: authorizationResponseIssuerGuidance(failure),
        }
      );
    };
  }

  private async waitForAuthorizationCode(
    state: string,
    validateIssuer: AuthorizationResponseIssuerValidator | undefined
  ): Promise<string> {
    const waitParams = {
      state,
      serverName: this.serverName,
      validateIssuer,
    };
    const pendingCode = this.isRemoteSession
      ? this.callbackServer.waitForSubmittedCodeWithState(waitParams)
      : this.callbackServer.waitForCallbackWithState(waitParams);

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

      return result.code;
    } finally {
      if (timeoutHandle) {
        clearTimeout(timeoutHandle);
      }
    }
  }
}
