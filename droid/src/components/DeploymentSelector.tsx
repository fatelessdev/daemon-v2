import { Box, Text } from 'ink';
import { useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';
import {
  canonicalizePremOrigin,
  type AuthDeployment,
} from '@factory/runtime/auth';

import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { TextInput } from '@/components/common/TextInput';
import { ConfirmInterruptView } from '@/components/ConfirmInterruptView';
import { getRuntimeAuthConfig } from '@/environment';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';
import { restartForDeployment } from '@/services/auth/deployment';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

interface DeploymentSelectorProps {
  onCancel: () => void;
  isAgentRunning?: () => boolean;
  onInterruptRun?: () => void | Promise<void>;
}

export function DeploymentSelector({
  onCancel,
  isAgentRunning,
  onInterruptRun,
}: DeploymentSelectorProps) {
  const { t } = useTranslation();
  const current = getRuntimeAuthConfig().deployment;
  const initialStage = current?.kind === 'customer-prem' ? 'choose' : 'address';
  const [stage, setStage] = useState<
    'choose' | 'address' | 'confirm' | 'saving' | 'error'
  >(initialStage);
  const [pendingDeployment, setPendingDeployment] = useState<AuthDeployment>();
  const [address, setAddress] = useState(
    current?.kind === 'customer-prem' ? current.origin : ''
  );
  const [error, setError] = useState('');
  const saving = useRef(false);
  const switchDeployment = async (deployment: AuthDeployment) => {
    if (saving.current) return;
    saving.current = true;
    setError('');
    setStage('saving');
    try {
      await restartForDeployment(
        deployment,
        isAgentRunning?.() ? onInterruptRun : undefined
      );
      onCancel();
    } catch (cause) {
      logException(cause, 'Failed to switch deployment');
      setError(
        cause instanceof Error
          ? cause.message
          : t('common:deploymentLogin.switchFailed')
      );
      setStage('error');
    } finally {
      saving.current = false;
    }
  };
  const selectDeployment = (deployment: AuthDeployment) => {
    if (isAgentRunning?.()) {
      setPendingDeployment(deployment);
      setStage('confirm');
    } else {
      void switchDeployment(deployment);
    }
  };
  const rows = [
    {
      id: 'factory',
      label: t('common:deploymentLogin.factory'),
      action: () => selectDeployment({ kind: 'factory' }),
    },
    {
      id: 'customer',
      label: t('common:deploymentLogin.customer'),
      action: () => setStage('address'),
    },
    {
      id: 'back',
      label: t('common:deploymentLogin.back'),
      action: onCancel,
    },
  ];
  const { selectedIndex } = useMenuListSelection({
    rows,
    rowKey: (row) => row.id,
    isActive: stage === 'choose',
    enableCharKeys: false,
    onSelect: (row) => row.action(),
    onCancel,
  });
  useKeypressHandler(
    (event) => {
      if (saving.current) return true;
      if (isKey(event, NamedKey.Escape)) {
        if (
          stage === 'error' ||
          (stage === 'address' && initialStage === 'address')
        ) {
          onCancel();
        } else {
          setError('');
          setPendingDeployment(undefined);
          setStage(initialStage);
        }
        return true;
      }
      if (
        stage === 'confirm' &&
        isKey(event, NamedKey.Return) &&
        pendingDeployment
      ) {
        void switchDeployment(pendingDeployment);
        return true;
      }
      if (stage === 'error' && isKey(event, NamedKey.Return)) {
        setError('');
        setStage(initialStage);
        return true;
      }
    },
    { isActive: stage !== 'choose' }
  );

  if (stage === 'confirm') return <ConfirmInterruptView />;

  return (
    <Box flexDirection="column">
      <Text bold>
        {t(
          initialStage === 'choose'
            ? 'common:deploymentLogin.switchDeployment'
            : 'common:deploymentLogin.signIntoPrivateDeployment'
        )}
      </Text>
      {stage === 'choose' &&
        rows.map((row, index) => (
          <Text
            key={row.id}
            color={index === selectedIndex ? COLORS.primary : undefined}
          >
            {index === selectedIndex ? '> ' : '  '}
            {row.label}
          </Text>
        ))}
      {stage === 'address' && (
        <>
          <Text>{t('common:deploymentLogin.address')}</Text>
          <TextInput
            value={address}
            onChange={setAddress}
            onSubmit={() => {
              try {
                selectDeployment({
                  kind: 'customer-prem',
                  origin: canonicalizePremOrigin(address),
                });
              } catch (cause) {
                setError(
                  cause instanceof Error
                    ? cause.message
                    : t('common:deploymentLogin.switchFailed')
                );
              }
            }}
          />
        </>
      )}
      {stage === 'saving' && (
        <Text>{t('common:deploymentLogin.restarting')}</Text>
      )}
      {error && (
        <Text color={COLORS.error}>
          {sanitizeTerminalDisplayText(error, { stripSgr: true })}
        </Text>
      )}
      {stage === 'error' && (
        <Text>{t('common:deploymentLogin.switchRecovery')}</Text>
      )}
    </Box>
  );
}
