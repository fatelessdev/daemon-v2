import { useRef, useState } from 'react';

import { logException } from '@factory/logging';
import { getAuthIdentity, getAuthToken } from '@factory/runtime/auth';

import { authFailureMessage } from '@/commands/authHelpers';
import { getRuntimeAuthConfig } from '@/environment';
import { AuthStatus } from '@/hooks/enums';
import { factoryApiValidationFailedMessage } from '@/i18n/authMessages';

type AuthState =
  | { status: Exclude<AuthStatus, AuthStatus.ApiKeyUnverified> }
  | { status: AuthStatus.ApiKeyUnverified; message: string };

/**
 * Custom hook that handles authentication checking logic.
 *
 * Delegates to runtime/auth's getAuthIdentity() which decodes the JWT
 * and, if orgId is missing, queries the backend to resolve org membership.
 *
 * @returns Current auth state, and a refresh function that resolves with the
 * status it found. The refresh calls `beforeCommit` with that status ahead of
 * the render the new status causes.
 */
export function useAuthentication(): [
  AuthState,
  (beforeCommit?: (status: AuthStatus) => void) => Promise<AuthStatus>,
] {
  const [auth, setAuth] = useState<AuthState>({ status: AuthStatus.Checking });

  const authCheckStarted = useRef(false);

  const refreshStatus = async (
    beforeCommit?: (status: AuthStatus) => void
  ): Promise<AuthStatus> => {
    const settle = (state: AuthState): AuthStatus => {
      beforeCommit?.(state.status);
      setAuth(state);
      return state.status;
    };
    let authConfig: ReturnType<typeof getRuntimeAuthConfig>;

    try {
      authConfig = getRuntimeAuthConfig();
    } catch (error) {
      logException(error, 'Failed to load runtime auth config');
      return settle({ status: AuthStatus.NeedsAuth });
    }

    if (authConfig.airgapEnabled) {
      return settle({ status: AuthStatus.Authenticated });
    }

    // A throw is no answer about the key, so it never reads as a rejection.
    const identity = await getAuthIdentity(authConfig).catch(() => null);

    if (identity?.authenticated) {
      return settle({
        status: identity.user.orgId
          ? AuthStatus.Authenticated
          : AuthStatus.AuthenticatedWithoutOrg,
      });
    }

    // A FACTORY_API_KEY that did not verify takes strict precedence
    // (getTokenWithSource), so interactive login cannot take effect: exit
    // with why it did not verify instead.
    if (authConfig.apiKey?.trim()) {
      return settle({
        status: AuthStatus.ApiKeyUnverified,
        message: identity
          ? authFailureMessage(identity.reason)
          : factoryApiValidationFailedMessage(),
      });
    }

    // Fallback: accept stored login tokens so offline / test scenarios still
    // authenticate. API keys must verify via getAuthIdentity() above.
    const token =
      authConfig.deployment?.kind === 'customer-prem'
        ? null
        : await getAuthToken(authConfig);
    return settle({
      status: token ? AuthStatus.Authenticated : AuthStatus.NeedsAuth,
    });
  };

  if (!authCheckStarted.current && auth.status === AuthStatus.Checking) {
    authCheckStarted.current = true;

    void refreshStatus();
  }

  return [auth, refreshStatus];
}
