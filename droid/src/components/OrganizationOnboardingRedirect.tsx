import ansiEscapes from 'ansi-escapes';
import { Box, Text } from 'ink';
import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { BackendRoute } from '@factory/common/api/backend';
import {
  OnboardingEventCta,
  OnboardingEventOrigin,
  OnboardingEventStatus,
  OnboardingStage,
} from '@factory/common/organization-onboarding';
import { FactoryTelemetryConsent } from '@factory/common/shared';
import { logException, logWarn } from '@factory/logging';
import { getAuthedUser, type AuthedUser } from '@factory/runtime/auth';

import { BackendClient } from '@/api/BackendClient';
import { COLORS } from '@/components/chat/themedColors';
import { CustomerDeploymentLogin } from '@/components/CustomerDeploymentLogin';
import { DeploymentSelector } from '@/components/DeploymentSelector';
import { Header } from '@/components/Header';
import { getRuntimeAuthConfig, getEnv } from '@/environment';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import { signOut } from '@/services/auth/deployment';
import { waitForFactoryTelemetryConsent } from '@/telemetry/consent';
import { exitByUser } from '@/utils/exitWithCode';
import {
  sanitizeHyperlinkUrl,
  supportsTerminalHyperlinks,
} from '@/utils/hyperlinks';

const MENU_OPTIONS = 4;

async function recordReturnToCli(): Promise<void> {
  // Onboarding events are product analytics, so they follow telemetry consent.
  if (
    (await waitForFactoryTelemetryConsent()) !== FactoryTelemetryConsent.Allowed
  ) {
    return;
  }
  try {
    const response = await new BackendClient().request({
      route: BackendRoute.RecordOnboardingEvent,
      init: {
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          stage: OnboardingStage.NEXT_STEPS,
          status: OnboardingEventStatus.Completed,
          origin: OnboardingEventOrigin.Cli,
          metadata: { cta: OnboardingEventCta.ReturnCli },
        }),
      },
    });
    if (!response.ok) {
      logWarn('CLI onboarding return telemetry request failed', {
        reason: 'onboarding_event_request_failed',
      });
    }
  } catch (error) {
    logWarn('CLI onboarding return telemetry threw an error', { cause: error });
  }
}

interface OrganizationOnboardingRedirectProps {
  width: number;
  onCheckComplete: () => Promise<void> | void;
}

function FactoryOrganizationOnboarding({
  width,
  onCheckComplete,
}: OrganizationOnboardingRedirectProps) {
  const { t } = useTranslation();
  const [selectedOption, setSelectedOption] = useState(1);
  const [user, setUser] = useState<AuthedUser | null>(null);
  const [checking, setChecking] = useState(false);
  const [checkFailed, setCheckFailed] = useState(false);
  const [choosingDeployment, setChoosingDeployment] = useState(false);

  const onboardingUrl = `${getEnv().appBaseUrl}/cli-onboarding`;
  const sanitizedUrl = sanitizeHyperlinkUrl(onboardingUrl);
  const displayUrl =
    sanitizedUrl && supportsTerminalHyperlinks()
      ? ansiEscapes.link(onboardingUrl, sanitizedUrl)
      : onboardingUrl;

  // Load user async
  useEffect(() => {
    void getAuthedUser(getRuntimeAuthConfig()).then(setUser);
  }, []);

  useEffect(() => {
    // Automatically open the onboarding URL in the user's browser
    const openBrowser = async () => {
      try {
        const { default: open } = await import('open');
        await open(onboardingUrl);
      } catch (error) {
        logException(error, 'Failed to open browser for onboarding');
      }
    };

    void openBrowser();
  }, []);

  // Handle keyboard input
  useKeypressHandler(
    (event) => {
      if (checking) return;

      if (isKey(event, NamedKey.UpArrow)) {
        setSelectedOption((prev) => (prev > 1 ? prev - 1 : MENU_OPTIONS));
      } else if (isKey(event, NamedKey.DownArrow)) {
        setSelectedOption((prev) => (prev < MENU_OPTIONS ? prev + 1 : 1));
      } else if (isKey(event, NamedKey.Return)) {
        if (selectedOption === 1) {
          setChecking(true);
          setCheckFailed(false);
          void (async () => {
            try {
              await onCheckComplete();
              await recordReturnToCli();
            } catch {
              // refreshStatus handles its own errors
            } finally {
              setChecking(false);
              setCheckFailed(true);
            }
          })();
        } else if (selectedOption === 2) {
          exitByUser(0);
        } else if (selectedOption === 3) {
          void signOut(getRuntimeAuthConfig()).then(() => exitByUser(0));
        } else if (selectedOption === 4) {
          setChoosingDeployment(true);
        }
      }
    },
    { isActive: !choosingDeployment }
  );

  if (choosingDeployment)
    return <DeploymentSelector onCancel={() => setChoosingDeployment(false)} />;

  return (
    <Box flexDirection="column" width={width}>
      <Header width={width} />
      {user && (
        <Box marginBottom={1}>
          <Text>
            {t('common:onboarding.loggedInAs')}{' '}
            <Text bold color={COLORS.primary}>
              {user.email}
            </Text>
          </Text>
        </Box>
      )}
      <Box flexDirection="column" marginBottom={1}>
        <Text bold>{t('common:onboarding.noOrgTitle')}</Text>
        <Text> </Text>
        <Text>
          {t('common:onboarding.noOrgStep1')}{' '}
          <Text bold color={COLORS.primary}>
            {displayUrl}
          </Text>
        </Text>
        <Text>{t('common:onboarding.noOrgStep2')}</Text>
      </Box>
      {checkFailed && !checking && (
        <Box>
          <Text color={COLORS.text.muted}>
            {t('common:onboarding.checkFailed')}
          </Text>
        </Box>
      )}
      <Box marginTop={1} flexDirection="column">
        <Text color={selectedOption === 1 ? COLORS.primary : undefined}>
          {selectedOption === 1 ? '> ' : '  '}
          {checking
            ? t('common:onboarding.checking')
            : checkFailed
              ? t('common:onboarding.checkAgain')
              : t('common:onboarding.check')}
        </Text>
        <Text color={selectedOption === 2 ? COLORS.primary : undefined}>
          {selectedOption === 2 ? '> ' : '  '}
          {t('common:onboarding.exit')}
        </Text>
        <Text color={selectedOption === 3 ? COLORS.primary : undefined}>
          {selectedOption === 3 ? '> ' : '  '}
          {t('common:onboarding.logout')}
        </Text>
        <Text color={selectedOption === 4 ? COLORS.primary : undefined}>
          {selectedOption === 4 ? '> ' : '  '}
          {t('common:deploymentLogin.signIntoPrivateDeployment')}
        </Text>
      </Box>
    </Box>
  );
}

export function OrganizationOnboardingRedirect({
  width,
  onCheckComplete,
}: OrganizationOnboardingRedirectProps) {
  const { t } = useTranslation();
  const deployment = getRuntimeAuthConfig().deployment;
  return deployment?.kind === 'customer-prem' ? (
    <Box flexDirection="column" width={width}>
      <Header width={width} />
      <Text bold>{t('common:deploymentLogin.noOrganization')}</Text>
      <Text>{t('common:deploymentLogin.organizationHelp')}</Text>
      <CustomerDeploymentLogin
        origin={deployment.origin}
        onboarding
        organizationRequired
        onClose={() => exitByUser(0)}
        onSuccess={onCheckComplete}
      />
    </Box>
  ) : (
    <FactoryOrganizationOnboarding
      width={width}
      onCheckComplete={onCheckComplete}
    />
  );
}
