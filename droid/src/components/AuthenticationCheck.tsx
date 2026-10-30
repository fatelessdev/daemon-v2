import { Box, Text } from 'ink';
import { useCallback, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException, logInfo } from '@factory/logging';
import {
  getCustomerPremOrigin,
  loginWithDeviceCode,
} from '@factory/runtime/auth';

import { COLORS } from '@/components/chat/themedColors';
import { CustomerDeploymentLogin } from '@/components/CustomerDeploymentLogin';
import { DeploymentSelector } from '@/components/DeploymentSelector';
import { Header } from '@/components/Header';
import { getRuntimeAuthConfig } from '@/environment';
import { useDoubleCtrlCExit } from '@/hooks/useDoubleCtrlCExit';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMountEffect } from '@/hooks/useMountEffect';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import { assertAuthChangesAllowed } from '@/services/auth/deployment';
import { exitWithCodeSync } from '@/utils/exitWithCode';
import { openBrowser } from '@/utils/openBrowser';

interface AuthenticationCheckProps {
  onAuthenticated: () => void | Promise<void>;
  width: number;
  message?: string | null;
}

type OAuthFlowState = 'notStarted' | 'waitingForBrowser' | 'error';

interface AuthResponseInfo {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
}

// Combined state interface to avoid race conditions
interface AuthState {
  selectedOption: number;
  oauthFlowState: OAuthFlowState;
  authResponse: AuthResponseInfo | null;
  errorMessage: string;
  pollingMessage: string;
}

export function AuthenticationCheck({
  onAuthenticated,
  width,
  message,
}: AuthenticationCheckProps) {
  const { t } = useTranslation();
  const customerOrigin = getCustomerPremOrigin(getRuntimeAuthConfig());
  const [choosingDeployment, setChoosingDeployment] = useState(false);

  // Single state object for all state variables
  const [state, setState] = useState<AuthState>({
    selectedOption: 1,
    oauthFlowState: 'notStarted',
    authResponse: null,
    errorMessage: '',
    pollingMessage: '',
  });

  const abortControllerRef = useRef<AbortController | null>(null);
  const flowRef = useRef<AsyncGenerator | null>(null);
  useMountEffect(() => () => {
    abortControllerRef.current?.abort();
    void flowRef.current?.return(undefined);
  });

  // Handle OAuth flow using loginWithDeviceCode
  const startAuthentication = useCallback(async () => {
    const abortController = new AbortController();
    abortControllerRef.current = abortController;

    try {
      assertAuthChangesAllowed();
      setState((prev) => ({ ...prev, oauthFlowState: 'waitingForBrowser' }));
      logInfo('Starting CLI authentication flow (auth check)');
      const flow = loginWithDeviceCode(getRuntimeAuthConfig());
      flowRef.current = flow;
      let browserOpened = false;

      for await (const status of flow) {
        if (abortController.signal.aborted) {
          return;
        }

        if (status.type === 'pending') {
          setState((prev) => ({
            ...prev,
            authResponse: {
              userCode: status.userCode,
              verificationUri: status.verificationUri,
              verificationUriComplete: status.verificationUriComplete,
            },
          }));
          logInfo('Device authorization initiated (auth check)');

          if (!browserOpened) {
            browserOpened = true;
            const opened = await openBrowser(status.verificationUriComplete, {
              sensitive: true,
            });
            if (opened) {
              logInfo('Browser opened for authentication (auth check)');
            } else {
              logInfo(
                'Browser not opened - manual URL visit required (auth check)'
              );
            }
          }
        } else if (status.type === 'polling') {
          setState((prev) => ({
            ...prev,
            pollingMessage: t('common:login.waitingForAuth'),
          }));
        }
      }

      // Flow completed successfully
      if (abortController.signal.aborted) return;
      logInfo('CLI authentication successful (auth check)');
      await onAuthenticated();
    } catch (error) {
      if (abortController.signal.aborted) {
        return;
      }
      logException(error, 'Authentication failed (auth check)');
      setState((prev) => ({
        ...prev,
        errorMessage:
          error instanceof Error
            ? error.message
            : t('common:login.authFailedDefault'),
        oauthFlowState: 'error',
      }));
    }
  }, [onAuthenticated]);

  useDoubleCtrlCExit();

  // Handle keyboard input
  useKeypressHandler((event) => {
    if (customerOrigin || choosingDeployment) return;

    // Retry after an error: Enter key resets flow
    if (state.oauthFlowState === 'error' && isKey(event, NamedKey.Return)) {
      setState((prev) => ({
        ...prev,
        oauthFlowState: 'notStarted',
        errorMessage: '',
        authResponse: null,
        pollingMessage: '',
      }));
      return;
    }

    // If OAuth flow is not started, handle option selection
    if (state.oauthFlowState === 'notStarted') {
      if (isKey(event, NamedKey.UpArrow) || isKey(event, NamedKey.DownArrow)) {
        setState((prev) => ({
          ...prev,
          selectedOption: isKey(event, NamedKey.DownArrow)
            ? prev.selectedOption === 3
              ? 1
              : prev.selectedOption + 1
            : prev.selectedOption === 1
              ? 3
              : prev.selectedOption - 1,
        }));
      } else if (isKey(event, NamedKey.Return)) {
        if (state.selectedOption === 1) {
          void startAuthentication();
        } else if (state.selectedOption === 2) {
          setChoosingDeployment(true);
        } else if (state.selectedOption === 3) {
          exitWithCodeSync(0);
        }
      }
    }

    // Allow ESC to cancel OAuth flow and return to options
    if (
      isKey(event, NamedKey.Escape) &&
      state.oauthFlowState === 'waitingForBrowser'
    ) {
      abortControllerRef.current?.abort();
      void flowRef.current?.return(undefined);
      setState((prev) => ({
        ...prev,
        oauthFlowState: 'notStarted',
        authResponse: null,
        pollingMessage: '',
      }));
    }
  });

  return (
    <Box flexDirection="column" width={width}>
      {/* DROID logo header */}
      <Header width={width} />

      <Box
        borderStyle="round"
        borderColor={COLORS.border}
        padding={1}
        flexDirection="column"
        marginBottom={1}
      >
        <Text bold color={COLORS.primary}>
          {t('common:onboarding.welcomeTitle')}
        </Text>
        <Text>{t('common:onboarding.welcomeDescription')}</Text>
      </Box>

      {choosingDeployment && (
        <DeploymentSelector onCancel={() => setChoosingDeployment(false)} />
      )}
      {customerOrigin && (
        <>
          {message && <Text color={COLORS.error}>{message}</Text>}
          <CustomerDeploymentLogin
            origin={customerOrigin}
            onboarding
            onClose={() => exitWithCodeSync(0)}
            onSuccess={onAuthenticated}
          />
        </>
      )}
      {!customerOrigin &&
        !choosingDeployment &&
        state.oauthFlowState === 'notStarted' && (
          <Box flexDirection="column" marginBottom={1}>
            {message && (
              <Box marginBottom={1}>
                <Text color={COLORS.error}>{message}</Text>
              </Box>
            )}
            <Text>{t('common:login.pleaseLogin')}</Text>
            <Box marginTop={1} flexDirection="column">
              <Text
                color={state.selectedOption === 1 ? COLORS.primary : undefined}
              >
                {state.selectedOption === 1 ? '> ' : '  '}
                {t('common:login.loginButton')}
              </Text>
              <Text
                color={state.selectedOption === 2 ? COLORS.primary : undefined}
              >
                {state.selectedOption === 2 ? '> ' : '  '}
                {t('common:deploymentLogin.signIntoPrivateDeployment')}
              </Text>
              <Text
                color={state.selectedOption === 3 ? COLORS.primary : undefined}
              >
                {state.selectedOption === 3 ? '> ' : '  '}
                {t('common:login.exitButton')}
              </Text>
            </Box>
          </Box>
        )}

      {!customerOrigin &&
        !choosingDeployment &&
        state.oauthFlowState === 'waitingForBrowser' &&
        state.authResponse && (
          <Box flexDirection="column">
            <Box marginBottom={1}>
              <Text>
                {t('common:login.browserPrompt')}{' '}
                <Text color={COLORS.primary} bold>
                  {state.authResponse.verificationUri}
                </Text>{' '}
                {t('common:login.enterCode')}{' '}
                <Text color={COLORS.primary} bold>
                  {state.authResponse.userCode}
                </Text>{' '}
                {t('common:login.toComplete')}
              </Text>
            </Box>

            {state.pollingMessage && (
              <Box marginBottom={1}>
                <Text color={COLORS.text.muted}>{state.pollingMessage}</Text>
              </Box>
            )}
          </Box>
        )}

      {!customerOrigin &&
        !choosingDeployment &&
        state.oauthFlowState === 'error' && (
          <Box flexDirection="column">
            <Text color={COLORS.error}>{t('common:login.authFailed')}</Text>
            <Text color={COLORS.text.muted}>{state.errorMessage}</Text>
            <Box marginTop={1}>
              <Text color={COLORS.primary}>
                {t('common:login.pressEnterRetry')}
              </Text>
            </Box>
          </Box>
        )}
    </Box>
  );
}
