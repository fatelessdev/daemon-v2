import { Box, Text } from 'ink';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException, logInfo } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getValidAuthedUser,
  loginWithDeviceCode,
  type AuthedUser,
} from '@factory/runtime/auth';

import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { ConfirmInterruptView } from '@/components/ConfirmInterruptView';
import { CustomerDeploymentLogin } from '@/components/CustomerDeploymentLogin';
import { DeploymentSelector } from '@/components/DeploymentSelector';
import { getRuntimeAuthConfig } from '@/environment';
import { useConfirmInterrupt } from '@/hooks/useConfirmInterrupt';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMountEffect } from '@/hooks/useMountEffect';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import { assertAuthChangesAllowed } from '@/services/auth/deployment';
import { CustomerMetrics } from '@/telemetry/customer/CustomerMetrics';
import {
  AttributeName,
  LoginMethod,
  MetricName,
} from '@/telemetry/customer/enums';
import { openBrowser } from '@/utils/openBrowser';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

interface LoginListProps {
  onClose: () => void;
  onSuccess?: () => void | Promise<void>;
  showContinueWithApiKey?: boolean;
  onContinueWithApiKey?: () => void;
  /**
   * Whether a run is in-flight. When it is, an account switch (login/reauth)
   * raises a confirm-interrupt before starting OAuth (architecture §4.2).
   */
  isAgentRunning?: () => boolean;
  /** Stop the in-flight run when the account-switch confirm-interrupt is accepted. */
  onInterruptRun?: () => void | Promise<void>;
}

type LoginState =
  | 'checking'
  | 'options'
  | 'authenticated'
  | 'prompt_reauth'
  | 'authenticating'
  | 'waiting_for_browser'
  | 'error';

interface AuthResponseInfo {
  userCode: string;
  verificationUri: string;
  verificationUriComplete: string;
}

interface LoginMenuItem {
  id: string;
  label: string;
  value: string;
  action: () => void;
  disabled: boolean;
}

function FactoryLoginList({
  onClose,
  onSuccess,
  showContinueWithApiKey,
  onContinueWithApiKey,
  isAgentRunning,
  onInterruptRun,
}: LoginListProps) {
  const { t } = useTranslation();
  const [state, setState] = useState<LoginState>('checking');
  const [authedUser, setAuthedUser] = useState<AuthedUser | null>(null);
  const [authResponse, setAuthResponse] = useState<AuthResponseInfo | null>(
    null
  );
  const [errorMessage, setErrorMessage] = useState<string>('');
  const [pollingMessage, setPollingMessage] = useState('');
  const [confirmingSwitch, setConfirmingSwitch] = useState(false);
  const [choosingDeployment, setChoosingDeployment] = useState(false);
  const abortControllerRef = useRef<AbortController | null>(null);
  const flowRef = useRef<AsyncGenerator | null>(null);

  const confirmInterrupt = useConfirmInterrupt({
    isAgentRunning: () => isAgentRunning?.() ?? false,
    interrupt: async () => {
      await onInterruptRun?.();
    },
    openConfirm: () => setConfirmingSwitch(true),
    closeConfirm: () => setConfirmingSwitch(false),
  });

  const startAuthentication = async () => {
    // Capture locally so a subsequent flow can't overwrite the reference mid-iteration
    const abortController = new AbortController();
    abortControllerRef.current = abortController;

    try {
      assertAuthChangesAllowed();
      setState('authenticating');
      logInfo('Starting CLI authentication flow (login list)');

      const flow = loginWithDeviceCode(getRuntimeAuthConfig());
      flowRef.current = flow;
      let browserOpened = false;

      for await (const status of flow) {
        // Check for cancellation
        if (abortController.signal.aborted) {
          return;
        }

        if (status.type === 'pending') {
          setAuthResponse({
            userCode: status.userCode,
            verificationUri: status.verificationUri,
            verificationUriComplete: status.verificationUriComplete,
          });
          setState('waiting_for_browser');
          logInfo('Device authorization initiated (login list)');

          // Open browser once when we get the pending status
          if (!browserOpened) {
            browserOpened = true;
            const opened = await openBrowser(status.verificationUriComplete, {
              sensitive: true,
            });
            if (opened) {
              logInfo('Browser opened for authentication (login list)');
            } else {
              logInfo(
                'Browser not opened - manual URL visit required (login list)'
              );
            }
          }
        } else if (status.type === 'polling') {
          setPollingMessage(t('common:login.waitingForAuth'));
        }
      }

      // Flow completed successfully - credentials are stored
      if (abortController.signal.aborted) return;
      const user = await getValidAuthedUser(getRuntimeAuthConfig());
      if (abortController.signal.aborted) return;
      if (!user) {
        throw new MetaError('Failed to retrieve authenticated user');
      }

      // Customer telemetry for successful login
      CustomerMetrics.addToCounter(MetricName.LOGIN_SUCCESS, 1, {
        [AttributeName.LOGIN_METHOD]: LoginMethod.SLASH_COMMAND,
      });

      logInfo('CLI authentication successful (login list)', {
        userId: user.userId,
      });

      // Skip the intermediate "authenticated" screen and go straight
      // to the main interface where the success message is shown.
      if (onSuccess) {
        await onSuccess();
      } else {
        onClose();
      }
    } catch (error) {
      if (abortController.signal.aborted) {
        return; // Cancelled, don't show error
      }
      logException(error, 'Authentication failed (login list)');
      setErrorMessage(
        error instanceof Error
          ? error.message
          : t('common:login.authFailedDefault')
      );
      setState('error');
    }
  };

  const handleReauthenticate = async () => {
    setAuthedUser(null);
    await startAuthentication();
  };

  // Check existing authentication on mount
  useMountEffect(() => {
    let active = true;
    const checkAuth = async () => {
      try {
        const user = await getValidAuthedUser(getRuntimeAuthConfig());
        if (!active) return;
        if (user) {
          setAuthedUser(user);
          setState('authenticated');
        } else {
          // Not authenticated – present options instead of auto-starting OAuth
          setState('options');
        }
      } catch (error) {
        logException(error, 'Failed to check authentication');
        if (active) setState('options');
      }
    };
    void checkAuth();
    return () => {
      active = false;
      abortControllerRef.current?.abort();
      void flowRef.current?.return(undefined);
    };
  });

  const deploymentOption: LoginMenuItem = {
    id: 'deployment',
    label: t('common:deploymentLogin.signIntoPrivateDeployment'),
    value: '',
    action: () => setChoosingDeployment(true),
    disabled: false,
  };
  const menuItems: LoginMenuItem[] =
    state === 'options'
      ? [
          {
            id: 'oauth-login',
            label: t('common:login.loginWithFactory'),
            value: '',
            action: () => confirmInterrupt.request(startAuthentication),
            disabled: false,
          },
          ...(showContinueWithApiKey
            ? [
                {
                  id: 'api-key',
                  label: t('common:login.continueWithApiKey'),
                  value: '',
                  action: () => {
                    if (onContinueWithApiKey) onContinueWithApiKey();
                    onClose();
                  },
                  disabled: false,
                },
              ]
            : []),
          deploymentOption,
          {
            id: 'cancel',
            label: t('common:login.cancel'),
            value: '',
            action: onClose,
            disabled: false,
          },
        ]
      : state === 'authenticated' && authedUser
        ? [
            {
              id: 'current-user',
              label: t('common:login.authenticatedAs'),
              value: authedUser.email ?? authedUser.userId,
              action: () => {},
              disabled: true,
            },
            {
              id: 'reauthenticate',
              label: t('common:login.reauthenticate'),
              value: '',
              action: () => confirmInterrupt.request(handleReauthenticate),
              disabled: false,
            },
            deploymentOption,
            {
              id: 'close',
              label: t('common:login.close'),
              value: '',
              action: onClose,
              disabled: false,
            },
          ]
        : state === 'checking'
          ? [deploymentOption]
          : state === 'waiting_for_browser' && authResponse
            ? [] // No interactive items while waiting – browser already opened
            : [];

  // Canonical menu-list selection over the login options. The anchor
  // preselects 'reauthenticate' on the authenticated screen (the old
  // setSelectedIndex(1)); state transitions re-anchor via epoch. Escape stays
  // in the handler below because it also aborts the OAuth flow.
  const { selectedIndex } = useMenuListSelection<LoginMenuItem>({
    rows: menuItems,
    isSelectable: (item) => !item.disabled,
    rowKey: (item) => item.id,
    epoch: state,
    anchorKey: state === 'authenticated' ? 'reauthenticate' : null,
    onSelect: (item) => item.action(),
    enableCharKeys: false,
    isActive:
      !confirmingSwitch &&
      !choosingDeployment &&
      (state === 'checking' ||
        state === 'options' ||
        state === 'authenticated'),
  });

  useKeypressHandler(
    (event) => {
      // The confirm-interrupt owns input while shown: Enter accepts (stop the
      // run, then switch), Esc dismisses ONLY (run untouched, back to the menu).
      // Every key is consumed so Esc never falls through to interrupt the run.
      if (confirmingSwitch) {
        if (isKey(event, NamedKey.Return)) {
          void confirmInterrupt.accept().catch((error: unknown) => {
            logException(error, 'Failed to switch account');
            setErrorMessage(
              error instanceof Error
                ? error.message
                : t('common:login.authFailedDefault')
            );
            setState('error');
          });
          return true;
        }
        if (isKey(event, NamedKey.Escape)) {
          confirmInterrupt.cancel();
          return true;
        }
        return true;
      }

      if (isKey(event, NamedKey.Escape)) {
        abortControllerRef.current?.abort();
        void flowRef.current?.return(undefined);
        onClose();
        return true;
      }
    },
    { isActive: !choosingDeployment }
  );

  if (choosingDeployment) {
    return (
      <DeploymentSelector
        onCancel={() => setChoosingDeployment(false)}
        isAgentRunning={isAgentRunning}
        onInterruptRun={onInterruptRun}
      />
    );
  }

  if (confirmingSwitch) {
    return <ConfirmInterruptView />;
  }

  return (
    <Box
      borderStyle="round"
      borderColor={COLORS.border}
      paddingX={1}
      marginTop={1}
    >
      <Box flexDirection="column">
        {state === 'checking' && (
          <>
            <Text color={COLORS.text.muted}>{t('common:login.checking')}</Text>
            <Text color={COLORS.primary}>
              {'> '}
              {deploymentOption.label}
            </Text>
          </>
        )}

        {state === 'authenticating' && (
          <Text color={COLORS.text.muted}>{t('common:login.initiating')}</Text>
        )}

        {state === 'options' && (
          <>
            {menuItems.map((item, index) => {
              const isSelected = index === selectedIndex;
              const color: string | undefined = item.disabled
                ? COLORS.text.muted
                : isSelected
                  ? COLORS.primary
                  : undefined;

              return (
                <Text key={item.id} color={color}>
                  {isSelected ? '> ' : '  '}
                  {item.label}
                </Text>
              );
            })}
          </>
        )}

        {state === 'waiting_for_browser' && authResponse && (
          <>
            <Box marginBottom={1}>
              <Text>
                {t('common:login.browserPrompt')}{' '}
                <Text color={COLORS.primary} bold>
                  {authResponse.verificationUri}
                </Text>{' '}
                {t('common:login.enterCode')}{' '}
                <Text color={COLORS.primary} bold>
                  {authResponse.userCode}
                </Text>{' '}
                {t('common:login.toComplete')}
              </Text>
            </Box>

            {pollingMessage && (
              <Box marginBottom={1}>
                <Text color={COLORS.text.muted}>{pollingMessage}</Text>
              </Box>
            )}
          </>
        )}

        {state === 'authenticated' && authedUser && (
          <>
            <Box marginBottom={1}>
              <Text>{t('common:login.successAuthenticated')}</Text>
            </Box>

            {menuItems.map((item, index) => {
              const isSelected = index === selectedIndex;
              const color: string | undefined = item.disabled
                ? COLORS.text.muted
                : isSelected
                  ? COLORS.primary
                  : undefined;

              return (
                <Text key={item.id} color={color}>
                  {isSelected && !item.disabled ? '> ' : '  '}
                  {item.label}
                  {item.value
                    ? `: ${sanitizeTerminalDisplayText(item.value, { stripSgr: true })}`
                    : ''}
                </Text>
              );
            })}
          </>
        )}

        {state === 'error' && (
          <Box flexDirection="column">
            <Text color={COLORS.error}>{t('common:login.authFailed')}</Text>
            <Text color={COLORS.text.muted}>
              {sanitizeTerminalDisplayText(errorMessage, { stripSgr: true })}
            </Text>
          </Box>
        )}

        <Box marginTop={1}>
          <Text color={COLORS.text.muted}>
            {state === 'authenticated' || state === 'options'
              ? t('common:login.navigationAuth')
              : state === 'waiting_for_browser'
                ? t('common:login.navigationWaiting')
                : t('common:login.navigationDefault')}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}

export function LoginList(props: LoginListProps) {
  const deployment = getRuntimeAuthConfig().deployment;
  return deployment?.kind === 'customer-prem' ? (
    <CustomerDeploymentLogin origin={deployment.origin} {...props} />
  ) : (
    <FactoryLoginList {...props} />
  );
}
