import { Box, Text } from 'ink';
import { useRef, useState, type ReactElement } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';
import {
  getValidAuthedUser,
  logout,
  PremCredentialStore,
  startPremDeviceAuthorization,
  type AuthedUser,
  type PremDeviceAuthorization,
  type PremLoginCandidate,
} from '@factory/runtime/auth';
import { assertNever } from '@factory/utils/errors';

import { ActiveOrganizationSelector } from '@/components/ActiveOrganizationSelector';
import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { ConfirmInterruptView } from '@/components/ConfirmInterruptView';
import { DeploymentSelector } from '@/components/DeploymentSelector';
import { getRuntimeAuthConfig } from '@/environment';
import { useConfirmInterrupt } from '@/hooks/useConfirmInterrupt';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useMountEffect } from '@/hooks/useMountEffect';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import { assertAuthChangesAllowed } from '@/services/auth/deployment';
import { openBrowser } from '@/utils/openBrowser';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

interface CustomerDeploymentLoginProps {
  origin: string;
  onClose: () => void;
  onSuccess?: () => void | Promise<void>;
  isAgentRunning?: () => boolean;
  onInterruptRun?: () => void | Promise<void>;
  onboarding?: boolean;
  organizationRequired?: boolean;
}

type LoginState =
  | 'menu'
  | 'deployment'
  | 'organizations'
  | 'active_organization'
  | 'saving'
  | 'authenticating'
  | 'waiting_for_browser'
  | 'error';

interface LoginAttempt {
  controller: AbortController;
  customer?: { store: PremCredentialStore; candidate: PremLoginCandidate };
  saving?: boolean;
}

export function CustomerDeploymentLogin({
  origin,
  onClose,
  onSuccess,
  isAgentRunning,
  onInterruptRun,
  onboarding = false,
  organizationRequired = false,
}: CustomerDeploymentLoginProps) {
  const { t } = useTranslation();
  const config = getRuntimeAuthConfig();
  const [state, setState] = useState<LoginState>('menu');
  const [authedUser, setAuthedUser] = useState<AuthedUser | null>(null);
  const [challenge, setChallenge] = useState<
    Pick<PremDeviceAuthorization, 'userCode' | 'verificationUri'> | undefined
  >();
  const [errorMessage, setErrorMessage] = useState('');
  const [confirmingLogin, setConfirmingLogin] = useState(false);
  const attemptRef = useRef<LoginAttempt | undefined>(undefined);
  const [menuAnchor, setMenuAnchor] = useState<string>();
  const confirmInterrupt = useConfirmInterrupt({
    isAgentRunning: () => isAgentRunning?.() ?? false,
    interrupt: async () => {
      await onInterruptRun?.();
    },
    openConfirm: () => setConfirmingLogin(true),
    closeConfirm: () => setConfirmingLogin(false),
  });

  const cancelAttempt = () => {
    const attempt = attemptRef.current;
    attempt?.controller.abort();
    attemptRef.current = undefined;
  };
  const showMenu = () => {
    cancelAttempt();
    setChallenge(undefined);
    setState('menu');
  };
  const failAttempt = (attempt: LoginAttempt, error: unknown) => {
    if (attempt.controller.signal.aborted) return;
    logException(error, 'Customer deployment authentication failed');
    setErrorMessage(
      error instanceof Error
        ? error.message
        : t('common:login.authFailedDefault')
    );
    setState('error');
  };
  const completeLogin = async () => {
    if (onSuccess) await onSuccess();
    else onClose();
  };
  const showChallenge = (
    authorization: Pick<
      PremDeviceAuthorization,
      'userCode' | 'verificationUri' | 'verificationUriComplete'
    >
  ) => {
    setChallenge(authorization);
    setState('waiting_for_browser');
    void openBrowser(
      authorization.verificationUriComplete ?? authorization.verificationUri,
      {
        sensitive: true,
      }
    );
  };
  const saveCustomerLogin = async (
    attempt: LoginAttempt,
    organizationId?: string
  ) => {
    const customer = attempt.customer;
    if (!customer || attempt.saving || attempt.controller.signal.aborted)
      return;
    attempt.saving = true;
    setState('saving');
    try {
      await customer.store.replace({
        ...customer.candidate,
        credentials: {
          ...customer.candidate.credentials,
          activeOrganizationId: organizationId,
        },
      });
      if (!attempt.controller.signal.aborted) await completeLogin();
    } catch (error) {
      failAttempt(attempt, error);
    } finally {
      attempt.saving = false;
    }
  };
  const startAuthentication = async () => {
    cancelAttempt();
    const attempt: LoginAttempt = { controller: new AbortController() };
    attemptRef.current = attempt;
    const { signal } = attempt.controller;
    setErrorMessage('');
    setState('authenticating');
    try {
      assertAuthChangesAllowed();
      const store = new PremCredentialStore(origin, {
        disableKeyring: config.disableKeyring,
      });
      const authorization = await startPremDeviceAuthorization(store, {
        config: {
          origin,
          airgapEnabled: config.airgapEnabled,
        },
        signal,
      });
      signal.throwIfAborted();
      showChallenge(authorization);
      const candidate = await authorization.complete();
      signal.throwIfAborted();
      attempt.customer = { store, candidate };
      if (candidate.credentials.identity.organizationGrants.length > 1) {
        setState('organizations');
      } else {
        await saveCustomerLogin(
          attempt,
          candidate.credentials.activeOrganizationId
        );
      }
    } catch (error) {
      failAttempt(attempt, error);
    }
  };

  useMountEffect(() => {
    let active = true;
    if (!onboarding) {
      void getValidAuthedUser(config).then(
        (user) => {
          if (!active) return;
          setAuthedUser(user);
        },
        (error: unknown) => {
          logException(
            error,
            'Failed to check customer deployment authentication'
          );
        }
      );
    }
    return () => {
      active = false;
      cancelAttempt();
    };
  });

  const menuVisible = state === 'menu';
  const menuItems = [
    ...(organizationRequired
      ? [
          {
            id: 'organizations',
            label: t('common:deploymentLogin.selectOrganization'),
            action: () => setState('active_organization'),
          },
        ]
      : []),
    {
      id: 'login',
      label: t(
        organizationRequired
          ? 'common:deploymentLogin.signInAgain'
          : authedUser
            ? 'common:login.reauthenticate'
            : 'common:login.loginButton'
      ),
      action: () => confirmInterrupt.request(startAuthentication),
    },
    {
      id: 'deployment',
      label: t('common:deploymentLogin.switchDeployment'),
      action: () => setState('deployment'),
    },
    ...(organizationRequired
      ? [
          {
            id: 'logout',
            label: t('common:deploymentLogin.logout'),
            action: () => {
              setState('saving');
              void (async () => {
                try {
                  assertAuthChangesAllowed();
                  await logout(config);
                  onClose();
                } catch (error) {
                  logException(error, 'Failed to log out');
                  setErrorMessage(
                    error instanceof Error
                      ? error.message
                      : t('commands:slashMessages.logoutError')
                  );
                  setState('error');
                }
              })();
            },
          },
        ]
      : []),
    {
      id: 'close',
      label: t(onboarding ? 'common:login.exitButton' : 'common:login.close'),
      action: onClose,
    },
  ];
  const { selectedIndex } = useMenuListSelection({
    rows: menuItems,
    rowKey: (item) => item.id,
    anchorKey: menuAnchor,
    epoch: state,
    isActive: menuVisible && !confirmingLogin,
    enableCharKeys: false,
    onSelect: (item) => {
      setMenuAnchor(item.id);
      item.action();
    },
  });
  const grants =
    attemptRef.current?.customer?.candidate.credentials.identity
      .organizationGrants ?? [];
  const { selectedIndex: organizationIndex } = useMenuListSelection({
    rows: grants,
    rowKey: (grant) => grant.organizationId,
    isActive: state === 'organizations',
    onSelect: (grant) => {
      if (attemptRef.current)
        void saveCustomerLogin(attemptRef.current, grant.organizationId);
    },
  });
  useKeypressHandler(
    (event) => {
      if (state === 'saving') return true;
      if (confirmingLogin) {
        if (isKey(event, NamedKey.Escape)) confirmInterrupt.cancel();
        if (isKey(event, NamedKey.Return)) {
          void confirmInterrupt.accept().catch((error: unknown) => {
            logException(error, 'Failed to interrupt for authentication');
            setErrorMessage(
              error instanceof Error
                ? error.message
                : t('common:login.authFailedDefault')
            );
            setState('error');
          });
        }
        return true;
      }
      if (isKey(event, NamedKey.Escape)) {
        if (menuVisible) onClose();
        else showMenu();
        return true;
      }
      if (state === 'error' && isKey(event, NamedKey.Return)) {
        showMenu();
        return true;
      }
    },
    { isActive: state !== 'deployment' && state !== 'active_organization' }
  );

  if (confirmingLogin) return <ConfirmInterruptView />;
  const renderState = (): ReactElement | null => {
    switch (state) {
      case 'deployment':
        return (
          <DeploymentSelector
            onCancel={showMenu}
            isAgentRunning={isAgentRunning}
            onInterruptRun={onInterruptRun}
          />
        );
      case 'active_organization':
        return (
          <ActiveOrganizationSelector
            onCancel={showMenu}
            onSelectComplete={completeLogin}
          />
        );

      case 'menu':
        return (
          <>
            {authedUser && (
              <Text>
                {t('common:login.authenticatedAs')}:{' '}
                {sanitizeTerminalDisplayText(
                  authedUser.email ?? authedUser.userId,
                  { stripSgr: true }
                )}
              </Text>
            )}
            {menuItems.map((item, index) => (
              <Text
                key={item.id}
                color={index === selectedIndex ? COLORS.primary : undefined}
              >
                {index === selectedIndex ? '> ' : '  '}
                {item.label}
              </Text>
            ))}
          </>
        );
      case 'authenticating':
        return <Text>{t('common:login.initiating')}</Text>;
      case 'waiting_for_browser':
        return challenge ? (
          <>
            <Text>
              {t('common:deploymentLogin.open', {
                url: sanitizeTerminalDisplayText(challenge.verificationUri, {
                  stripSgr: true,
                }),
              })}
            </Text>
            <Text>
              {t('common:deploymentLogin.code', {
                code: sanitizeTerminalDisplayText(challenge.userCode, {
                  stripSgr: true,
                }),
              })}
            </Text>
            <Text>{t('common:login.waitingForAuth')}</Text>
          </>
        ) : null;
      case 'organizations':
        return (
          <>
            <Text>{t('common:deploymentLogin.selectOrganization')}</Text>
            {grants.map((grant, index) => (
              <Text
                key={grant.organizationId}
                color={index === organizationIndex ? COLORS.primary : undefined}
              >
                {index === organizationIndex ? '> ' : '  '}
                {sanitizeTerminalDisplayText(grant.organizationId, {
                  stripSgr: true,
                })}
              </Text>
            ))}
          </>
        );
      case 'saving':
        return <Text>{t('common:deploymentLogin.saving')}</Text>;
      case 'error':
        return (
          <>
            <Text color={COLORS.error}>
              {sanitizeTerminalDisplayText(errorMessage, { stripSgr: true })}
            </Text>
            <Text>{t('common:deploymentLogin.returnToMenu')}</Text>
          </>
        );
      default:
        return assertNever(state);
    }
  };

  if (state === 'deployment' || state === 'active_organization')
    return renderState();

  return (
    <Box
      borderStyle="round"
      borderColor={COLORS.border}
      paddingX={1}
      marginTop={1}
      flexDirection="column"
    >
      <Text color={COLORS.text.muted}>
        {t('common:deploymentLogin.deployment', {
          origin: sanitizeTerminalDisplayText(origin, { stripSgr: true }),
        })}
      </Text>
      {renderState()}
      {state !== 'saving' && (
        <Text color={COLORS.text.muted}>
          {t(
            menuVisible
              ? 'common:login.navigationAuth'
              : 'common:login.navigationWaiting'
          )}
        </Text>
      )}
    </Box>
  );
}
