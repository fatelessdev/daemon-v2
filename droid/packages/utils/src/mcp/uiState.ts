import {
  canSignInMcpServer,
  McpServerStatus,
  McpServerType,
} from '@factory/droid-sdk-core/protocol/droid';

import { McpServerAuthUiState } from './enums';

import type {
  GetMcpServerUiStateOptions,
  McpServerUiStateInfo,
  McpServerUiStateSource,
} from './types';

function hasPendingAuthentication(server: McpServerUiStateSource): boolean {
  return Boolean(
    server.pendingAuthUrl ||
    server.pendingAuthMessage ||
    server.pendingAuthState
  );
}

function hasAuthenticationRequiredError(
  server: McpServerUiStateSource
): boolean {
  return server.error?.includes('Authentication required') === true;
}

function isRemoteMcpServer(server: McpServerUiStateSource): boolean {
  return (
    server.serverType === McpServerType.Http ||
    server.serverType === McpServerType.Sse
  );
}

/**
 * Whether a failed remote server is failing *because* it needs
 * authentication. `requiresAuth` only records that OAuth discovery succeeded
 * for the server, not why the current attempt failed, so it is deliberately
 * ignored here: an OAuth-backed server that fails on a network or provider
 * error must not be reported as needing a reconnect. `hasAuthTokens` is also
 * ignored, because expired stored tokens still fail with the same error.
 */
export function doesMcpServerFailureRequireAuthentication(
  server: McpServerUiStateSource
): boolean {
  return (
    isRemoteMcpServer(server) &&
    (hasPendingAuthentication(server) || hasAuthenticationRequiredError(server))
  );
}

export function doesMcpServerRequireAuthentication(
  server: McpServerUiStateSource
): boolean {
  const requiresAuthentication =
    hasPendingAuthentication(server) ||
    server.requiresAuth === true ||
    (server.requiresAuth === undefined &&
      hasAuthenticationRequiredError(server));

  return (
    isRemoteMcpServer(server) &&
    requiresAuthentication &&
    server.hasAuthTokens !== true
  );
}

export function getMcpServerAuthUiState(
  server: McpServerUiStateSource
): McpServerAuthUiState {
  const isRemoteServer =
    server.serverType === McpServerType.Http ||
    server.serverType === McpServerType.Sse;
  const isDisabled =
    server.status === McpServerStatus.Disabled ||
    server.blockedByPolicy === true;
  const isConnected =
    server.status === McpServerStatus.Connected && !isDisabled;

  if (isRemoteServer && isConnected && server.hasAuthTokens === true) {
    return McpServerAuthUiState.Authenticated;
  }

  if (
    isRemoteServer &&
    !isConnected &&
    !isDisabled &&
    doesMcpServerRequireAuthentication(server)
  ) {
    return McpServerAuthUiState.NeedsAuth;
  }

  return McpServerAuthUiState.NotApplicable;
}

export function getMcpServerUiState(
  server: McpServerUiStateSource,
  options: GetMcpServerUiStateOptions = {}
): McpServerUiStateInfo {
  const isRemoteServer =
    server.serverType === McpServerType.Http ||
    server.serverType === McpServerType.Sse;
  const isDisabled =
    server.status === McpServerStatus.Disabled ||
    server.blockedByPolicy === true;
  const isConnected =
    server.status === McpServerStatus.Connected && !isDisabled;
  const isConnecting =
    !isDisabled &&
    (options.isConnecting === true ||
      server.status === McpServerStatus.Connecting);
  const authState = getMcpServerAuthUiState(server);
  const isAuthenticated = authState === McpServerAuthUiState.Authenticated;
  const needsAuth = authState === McpServerAuthUiState.NeedsAuth;
  const canSignIn = canSignInMcpServer(server);

  return {
    canAuthenticate:
      isRemoteServer && needsAuth && canSignIn && !isConnecting && !isDisabled,
    isAuthenticated,
    isConnected,
    isConnecting,
    isDisabled,
    needsAuth,
    needsAccountConnection: needsAuth && !canSignIn,
    shouldShowError: Boolean(server.error) && !isConnecting && !isDisabled,
  };
}
