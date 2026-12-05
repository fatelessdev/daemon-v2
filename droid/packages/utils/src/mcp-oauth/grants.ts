import { discoverAuthorizationServerMetadata } from '@modelcontextprotocol/sdk/client/auth.js';
import {
  OAuthMetadataSchema,
  OpenIdProviderDiscoveryMetadataSchema,
} from '@modelcontextprotocol/sdk/shared/auth.js';

import {
  McpOAuthGrantRefreshPhase,
  McpOAuthRefreshFailureReason,
} from '@factory/common/mcp-oauth';

import {
  refreshAuthorizationTokens,
  refreshFailureReason,
  resolveRefreshResource,
} from './endpoints';

import type {
  McpOAuthGrantIdentity,
  McpOAuthGrantRefreshDependencies,
  McpOAuthGrantRefreshRequest,
  McpOAuthGrantStore,
  McpOAuthServerCredentialSnapshot,
  McpOAuthStoredTokens,
} from '@factory/common/mcp-oauth';
import type {
  AuthorizationServerMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';

export function normalizeIssuer(issuer: string): string {
  return new URL(issuer).href;
}

export function toStoredTokens(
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

function isUnexpired(tokens: McpOAuthStoredTokens | undefined): boolean {
  return tokens?.expiresAt === undefined || tokens.expiresAt > Date.now();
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

/**
 * Reads the grant for one server. A grant without an issuer, or from an
 * issuer other than the configured one, reads as absent; the revision is
 * kept so a later write still compares against what is stored.
 */
export async function readGrantSnapshot(
  grantStore: McpOAuthGrantStore,
  { serverName, serverUrl, authorizationServerIssuer }: McpOAuthGrantIdentity
): Promise<McpOAuthServerCredentialSnapshot> {
  const snapshot = await grantStore.readServerCredentialSnapshot(
    serverName,
    serverUrl
  );
  const credential = snapshot.credential;
  if (!credential?.authorizationServerIssuer) {
    return { revision: snapshot.revision };
  }
  if (
    authorizationServerIssuer &&
    normalizeIssuer(credential.authorizationServerIssuer) !==
      authorizationServerIssuer
  ) {
    return { revision: snapshot.revision };
  }
  return snapshot;
}

async function clearTokensIfCurrent(
  grantStore: McpOAuthGrantStore,
  snapshot: McpOAuthServerCredentialSnapshot | undefined
): Promise<void> {
  if (!snapshot?.credential?.tokens) {
    return;
  }

  await grantStore.overwriteServerCredentialIfCurrent({
    credential: {
      ...snapshot.credential,
      tokens: undefined,
    },
    expectedRevision: snapshot.revision,
  });
}

/**
 * Spends the stored refresh token once and stores the result. Returns true
 * when storage holds a usable access token afterwards, including one another
 * holder of the coordinator wrote first. A rejected grant or client clears
 * the stored tokens and returns false; other failures are thrown.
 */
export async function refreshGrant(
  {
    grantStore,
    refreshCoordinator,
    transport,
    observer,
  }: McpOAuthGrantRefreshDependencies,
  {
    grant,
    candidateAccessToken,
    knownAuthServerMetadata,
    configuredClientInformation,
    configuredResource,
    configuredTokenEndpointAuthMethod,
    onGrantRejected,
  }: McpOAuthGrantRefreshRequest
): Promise<boolean> {
  const { serverName, serverUrl } = grant;
  const releaseRefreshLock = await refreshCoordinator.acquireRefreshLock({
    serverName,
    serverUrl,
  });

  let currentSnapshot: McpOAuthServerCredentialSnapshot | undefined;

  try {
    currentSnapshot = await readGrantSnapshot(grantStore, grant);
    const current = currentSnapshot.credential;
    if (!current?.tokens?.refresh_token) {
      return false;
    }
    // Another process can replace the bearer without rotating the refresh token.
    if (
      candidateAccessToken !== current.tokens.access_token &&
      isUnexpired(current.tokens)
    ) {
      return true;
    }

    const authorizationServerIssuer = current.authorizationServerIssuer;
    if (!authorizationServerIssuer) {
      return false;
    }
    const authServerMetadata: AuthorizationServerMetadata | undefined =
      knownAuthServerMetadata ??
      parseStoredAuthorizationServerMetadata(
        current.authorizationServerMetadata
      ) ??
      (await discoverAuthorizationServerMetadata(authorizationServerIssuer, {
        fetchFn: transport.fetchFor(McpOAuthGrantRefreshPhase.Discovery),
      }));
    if (!authServerMetadata?.token_endpoint) {
      return false;
    }
    const refreshed = await refreshAuthorizationTokens({
      authorizationServerIssuer,
      authServerMetadata,
      clientInformation:
        configuredClientInformation ?? current.clientInformation,
      refreshToken: current.tokens.refresh_token,
      resource: resolveRefreshResource({
        configuredResource,
        storedResource: current.resource,
        serverUrl,
      }),
      fetchFn: transport.fetchFor(McpOAuthGrantRefreshPhase.TokenRefresh),
      configuredTokenEndpointAuthMethod,
      onClientSecretBasicRejected: () => {
        observer?.onClientSecretBasicRejected?.(authorizationServerIssuer);
      },
    });
    const tokens = refreshed.tokens;

    // Retain an omitted refresh token for interoperability. MCP requires
    // public-client servers to rotate; tolerating omission is not conformance.
    const effectiveTokens: OAuthTokens =
      tokens.refresh_token === undefined ||
      tokens.refresh_token === current.tokens.refresh_token
        ? { ...tokens, refresh_token: current.tokens.refresh_token }
        : tokens;

    const didWrite = await grantStore.overwriteServerCredentialIfCurrent({
      credential: {
        ...current,
        authorizationServerMetadata: authServerMetadata,
        clientInformation:
          configuredClientInformation &&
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
    observer?.onRefreshed?.();
    return true;
  } catch (error) {
    const reason = refreshFailureReason(error);
    observer?.onRefreshFailed?.(reason, error);
    if (
      reason === McpOAuthRefreshFailureReason.InvalidClient ||
      reason === McpOAuthRefreshFailureReason.InvalidGrant
    ) {
      onGrantRejected?.(reason, error);
      await clearTokensIfCurrent(grantStore, currentSnapshot);
      return false;
    }
    throw error;
  } finally {
    await releaseRefreshLock();
  }
}
