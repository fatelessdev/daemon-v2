import { discoverOAuthProtectedResourceMetadata } from '@modelcontextprotocol/sdk/client/auth.js';

import { FactoryFeatureFlags } from '@factory/common/feature-flags';
import { logInfo, logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  fetchFeatureFlags,
  getFlag,
  waitForFeatureFlagsRefresh,
} from '@factory/runtime/feature-flags';
import {
  authorizationServerIssuerMatches,
  determineScopes,
  discoverAuthorizationServerMetadataWithIssuerParameter,
  parseAuthorizationChallenge,
  resourceMetadataDiscoveryOptions,
} from '@factory/utils/mcp-oauth';

import { McpOAuthGuidanceError } from '@/services/mcp/oauth/core/errors';
import type { OAuthDiscoveryResult } from '@/services/mcp/oauth/types';
import { getUrlOrigin } from '@/services/mcp/oauth/url';

import type { McpOAuthAuthorizationChallenge } from '@factory/common/mcp-oauth';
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
   * Reads the opt-in `mcp_oauth_iss_validation_enabled` gate after joining
   * the flag fetch in flight, so a one-shot sign-in that starts on a cold
   * cache still sees a gate the operator turned on. A failed fetch falls back
   * to the cached value, so a blocked flag request cannot turn the checks off.
   */
  static async isIssuerValidationEnabled(): Promise<boolean> {
    await fetchFeatureFlags()
      .then(() => waitForFeatureFlagsRefresh())
      .catch((error: unknown) => {
        logWarn(
          'Failed to refresh feature flags before MCP OAuth issuer validation',
          { cause: error }
        );
      });
    return getFlag(FactoryFeatureFlags.McpOAuthIssValidationEnabled);
  }

  // The direct fallback dials a URL it built from the server URL, so it
  // passes a URL; an issuer from protected resource metadata is a string.
  private static async validateAuthorizationServerIssuer(
    serverUrl: string,
    authorizationServerUrl: string | URL,
    metadata: AuthorizationServerMetadata | undefined
  ): Promise<void> {
    if (
      metadata === undefined ||
      authorizationServerIssuerMatches(authorizationServerUrl, metadata)
    ) {
      return;
    }
    const url = getUrlOrigin(serverUrl);
    const baseUrl = getUrlOrigin(authorizationServerUrl.toString());
    if (!(await this.isIssuerValidationEnabled())) {
      logWarn('OAuth authorization server issuer differs from discovery URL', {
        url: baseUrl,
      });
      return;
    }
    throw new McpOAuthGuidanceError(
      'OAuth authorization server metadata names a different issuer',
      {
        name: url,
        url,
        baseUrl,
        reason: 'authorization_server_issuer_mismatch',
        errorMessage:
          `The authorization server metadata fetched from ${baseUrl} names a different issuer (${getUrlOrigin(metadata.issuer)}). ` +
          'Sign-in stopped before any authorization request, to prevent a mix-up attack. Contact the MCP server operator.',
      }
    );
  }

  private static async discoverDirectFallback(
    serverUrl: string,
    resourceMetadata?: OAuthProtectedResourceMetadata,
    fetchFn?: FetchLike
  ): Promise<OAuthDiscoveryResult> {
    const baseUrl = new URL('/', serverUrl);
    try {
      const authServerMetadata =
        await discoverAuthorizationServerMetadataWithIssuerParameter(
          baseUrl,
          fetchFn
        );
      await this.validateAuthorizationServerIssuer(
        serverUrl,
        baseUrl,
        authServerMetadata
      );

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
        scopes: determineScopes(resourceMetadata, authServerMetadata),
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

  private static async probeResourceMetadataChallenge(
    serverUrl: string,
    fetchFn?: FetchLike
  ): Promise<McpOAuthAuthorizationChallenge | undefined> {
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
        return parseAuthorizationChallenge(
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
   * Check if a server requires OAuth and get its metadata.
   */
  static async discoverOAuthSupport(
    serverUrl: string,
    {
      challenge,
      fetchFn,
    }: {
      challenge?: McpOAuthAuthorizationChallenge;
      fetchFn?: FetchLike;
    } = {}
  ): Promise<OAuthDiscoveryResult> {
    let resourceMetadata: OAuthProtectedResourceMetadata | undefined;
    let authServerMetadata: AuthorizationServerMetadata | undefined;
    let effectiveChallenge = challenge;
    let resourceMetadataOptions = resourceMetadataDiscoveryOptions(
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
        resourceMetadataOptions = resourceMetadataDiscoveryOptions(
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
          authServerMetadata =
            await discoverAuthorizationServerMetadataWithIssuerParameter(
              authServerUrl,
              fetchFn
            );
          await this.validateAuthorizationServerIssuer(
            serverUrl,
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
          scopes: determineScopes(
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
        scopes: determineScopes(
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
        scopes: determineScopes(
          fallback.resourceMetadata,
          fallback.authServerMetadata,
          effectiveChallenge
        ),
      };
    }
  }
}
