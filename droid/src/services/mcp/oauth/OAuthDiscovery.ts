import {
  discoverOAuthProtectedResourceMetadata,
  discoverAuthorizationServerMetadata,
} from '@modelcontextprotocol/sdk/client/auth.js';

import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import type {
  OAuthAuthorizationChallenge,
  OAuthDiscoveryResult,
} from '@/services/mcp/oauth/types';
import { getUrlOrigin } from '@/services/mcp/oauth/url';

import type {
  OAuthProtectedResourceMetadata,
  AuthorizationServerMetadata,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';

/**
 * Handles OAuth discovery for MCP servers to determine authentication requirements
 * and retrieve server metadata for proper OAuth configuration.
 */
export class OAuthDiscovery {
  /**
   * Parses the Bearer challenge fields used by MCP OAuth discovery and retries.
   */
  static parseAuthorizationChallenge(
    headerValue: string | null
  ): OAuthAuthorizationChallenge | undefined {
    if (!headerValue?.toLowerCase().startsWith('bearer')) {
      return undefined;
    }

    const params = new Map<string, string>();
    for (const match of headerValue.matchAll(/([a-zA-Z_]+)="([^"]*)"/g)) {
      params.set(match[1], match[2]);
    }

    return {
      resourceMetadataUrl: params.get('resource_metadata'),
      scope: params.get('scope'),
      error: params.get('error'),
    };
  }

  // Some authorization servers (e.g. Vercel) host their metadata on a
  // sub-origin while keeping the canonical issuer on the parent domain, so
  // RFC 8414 §3.3's strict equality check rejects them. Log the divergence
  // and trust metadata.issuer for downstream credential keying so those
  // servers remain connectable.
  private static validateAuthorizationServerIssuer(
    authorizationServerUrl: string | URL,
    metadata: AuthorizationServerMetadata | undefined
  ): void {
    if (
      metadata?.issuer &&
      new URL(metadata.issuer).href !== new URL(authorizationServerUrl).href
    ) {
      logWarn('OAuth authorization server issuer differs from discovery URL', {
        url: getUrlOrigin(authorizationServerUrl.toString()),
      });
    }
  }

  private static async discoverDirectFallback(
    serverUrl: string,
    resourceMetadata?: OAuthProtectedResourceMetadata,
    fetchFn?: FetchLike
  ): Promise<OAuthDiscoveryResult> {
    const baseUrl = new URL('/', serverUrl);
    try {
      const authServerMetadata = await discoverAuthorizationServerMetadata(
        baseUrl,
        { fetchFn }
      );
      this.validateAuthorizationServerIssuer(baseUrl, authServerMetadata);

      if (!authServerMetadata) {
        logInfo('OAuth not advertised by MCP server', {
          url: getUrlOrigin(serverUrl),
          reason: 'no_oauth_metadata',
        });
        return { requiresAuth: false };
      }

      logInfo('OAuth discovery succeeded (direct fallback)', {
        url: getUrlOrigin(serverUrl),
        baseUrl: getUrlOrigin(authServerMetadata.issuer ?? baseUrl.href),
        reason: 'direct_fallback',
      });
      return {
        requiresAuth: true,
        resourceMetadata,
        authServerMetadata,
        scopes: this.determineScopes(resourceMetadata, authServerMetadata),
      };
    } catch (error) {
      if (error instanceof MetaError) {
        throw error;
      }
      logInfo('Authorization server discovery failed (direct fallback)', {
        url: getUrlOrigin(serverUrl),
        reason: 'auth_server_discovery_failed',
        cause: error,
      });
      return { requiresAuth: false };
    }
  }

  private static resourceMetadataDiscoveryOptions(
    serverUrl: string,
    challenge?: OAuthAuthorizationChallenge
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

  private static async probeResourceMetadataChallenge(
    serverUrl: string,
    fetchFn?: FetchLike
  ): Promise<OAuthAuthorizationChallenge | undefined> {
    try {
      const response = await (fetchFn ?? globalThis.fetch)(serverUrl, {
        redirect: 'manual',
      });
      try {
        const effectiveUrl = response.url || serverUrl;
        if (new URL(effectiveUrl).origin !== new URL(serverUrl).origin) {
          return undefined;
        }
        if (response.status !== 401 && response.status !== 403) {
          return undefined;
        }
        return this.parseAuthorizationChallenge(
          response.headers.get('www-authenticate')
        );
      } finally {
        await response.body?.cancel();
      }
    } catch (error) {
      logInfo('OAuth resource challenge probe failed', {
        url: getUrlOrigin(serverUrl),
        reason: 'resource_challenge_probe_failed',
        cause: error,
      });
      return undefined;
    }
  }

  /**
   * Determines appropriate scopes from server metadata
   */
  private static determineScopes(
    resourceMetadata?: OAuthProtectedResourceMetadata,
    authServerMetadata?: AuthorizationServerMetadata,
    challenge?: OAuthAuthorizationChallenge
  ): string[] | undefined {
    if (challenge?.scope) {
      return challenge.scope.split(/\s+/).filter(Boolean);
    }

    // Resource metadata takes precedence
    if (resourceMetadata?.scopes_supported?.length) {
      return resourceMetadata.scopes_supported;
    }

    // Then check authorization server metadata
    if (authServerMetadata?.scopes_supported?.length) {
      return authServerMetadata.scopes_supported;
    }

    // No scopes advertised anywhere: per RFC 6749 §3.3, omit scope from the
    // authorization request so the server applies its own defaults. Inventing
    // scopes here gets rejected outright by servers like Statsig
    // (invalid_scope).
    return undefined;
  }

  /**
   * Check if a server requires OAuth and get its metadata.
   */
  static async discoverOAuthSupport(
    serverUrl: string,
    {
      challenge,
      fetchFn,
    }: {
      challenge?: OAuthAuthorizationChallenge;
      fetchFn?: FetchLike;
    } = {}
  ): Promise<OAuthDiscoveryResult> {
    let resourceMetadata: OAuthProtectedResourceMetadata | undefined;
    let authServerMetadata: AuthorizationServerMetadata | undefined;
    let effectiveChallenge = challenge;
    let resourceMetadataOptions = this.resourceMetadataDiscoveryOptions(
      serverUrl,
      effectiveChallenge
    );

    if (!resourceMetadataOptions) {
      const probedChallenge = await this.probeResourceMetadataChallenge(
        serverUrl,
        fetchFn
      );
      if (probedChallenge) {
        effectiveChallenge = {
          ...challenge,
          ...probedChallenge,
          scope: challenge?.scope ?? probedChallenge.scope,
          error: challenge?.error ?? probedChallenge.error,
        };
        resourceMetadataOptions = this.resourceMetadataDiscoveryOptions(
          serverUrl,
          effectiveChallenge
        );
      }
    }

    // Try to discover protected resource metadata
    try {
      resourceMetadata = await discoverOAuthProtectedResourceMetadata(
        serverUrl,
        resourceMetadataOptions,
        fetchFn
      );

      // If we have authorization servers, get their metadata
      if (resourceMetadata?.authorization_servers?.length) {
        const authServerUrl = resourceMetadata.authorization_servers[0];
        try {
          authServerMetadata = await discoverAuthorizationServerMetadata(
            authServerUrl,
            { fetchFn }
          );
          this.validateAuthorizationServerIssuer(
            authServerUrl,
            authServerMetadata
          );
        } catch (error) {
          if (error instanceof MetaError) {
            throw error;
          }
          // Continue without auth server metadata
          logInfo(
            'Authorization server discovery failed (from resource metadata)',
            {
              url: getUrlOrigin(authServerUrl),
              reason: 'auth_server_discovery_failed',
              cause: error,
            }
          );
        }

        if (authServerMetadata) {
          logInfo('OAuth discovery succeeded (resource metadata)', {
            url: getUrlOrigin(serverUrl),
            baseUrl: getUrlOrigin(authServerMetadata.issuer ?? authServerUrl),
            reason: 'resource_metadata',
          });
        }
        return {
          requiresAuth: true,
          resourceMetadata,
          authServerMetadata,
          scopes: this.determineScopes(
            resourceMetadata,
            authServerMetadata,
            effectiveChallenge
          ),
        };
      }

      const fallback = await this.discoverDirectFallback(
        serverUrl,
        resourceMetadata,
        fetchFn
      );
      if (!fallback.requiresAuth) {
        return fallback;
      }
      return {
        ...fallback,
        scopes: this.determineScopes(
          fallback.resourceMetadata,
          fallback.authServerMetadata,
          effectiveChallenge
        ),
      };
    } catch (error) {
      if (error instanceof MetaError) {
        throw error;
      }
      logInfo('OAuth protected resource discovery failed', {
        url: getUrlOrigin(serverUrl),
        reason: 'resource_discovery_failed',
        cause: error,
      });

      const fallback = await this.discoverDirectFallback(
        serverUrl,
        undefined,
        fetchFn
      );
      if (!fallback.requiresAuth) {
        return fallback;
      }
      return {
        ...fallback,
        scopes: this.determineScopes(
          fallback.resourceMetadata,
          fallback.authServerMetadata,
          effectiveChallenge
        ),
      };
    }
  }
}
