import { Box, Text } from 'ink';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';
import { PluginMarketplaceManager } from '@factory/runtime/settings';

import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { sanitizePluginText } from '@/components/plugin/pluginDisplay';
import {
  PluginActionMenuPage,
  PluginProgressPage,
  PluginResultPage,
  useDismissKeys,
} from '@/components/plugin/PluginListRow';

import type { FailedPluginInstall } from '@factory/runtime/plugins';

interface FailedPluginActionsFlowProps {
  failed: FailedPluginInstall;
  onComplete: () => void;
  onCancel: () => void;
}

type Step = 'menu' | 'retrying' | 'result';
type Action = 'retry' | 'dismiss' | 'back';

const ACTION_OPTIONS: { action: Action }[] = [
  { action: 'retry' },
  { action: 'dismiss' },
  { action: 'back' },
];

/**
 * Retry/dismiss menu for a recorded failed plugin install. It acts on the
 * failure record kept by PluginMarketplaceManager, not on an installed
 * plugin; PluginActionsFlow owns actions for plugins that did install.
 */
export function FailedPluginActionsFlow({
  failed,
  onComplete,
  onCancel,
}: FailedPluginActionsFlowProps) {
  const { t } = useTranslation();

  const actionLabelMap: Record<Action, string> = {
    retry: t('common:plugins.retryInstallation'),
    dismiss: t('common:plugins.dismiss'),
    back: t('common:droids.back'),
  };

  const [step, setStep] = useState<Step>('menu');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const displayId = sanitizePluginText(failed.pluginId);
  const displayError = sanitizePluginText(failed.error);

  const handleRetry = async () => {
    setStep('retrying');
    setError(null);

    try {
      const manager = PluginMarketplaceManager.getInstance();
      const result = await manager.retryFailedPluginInstall(failed.pluginId);

      if (result.success) {
        setSuccess(true);
      } else {
        setError(
          result.error
            ? sanitizePluginText(result.error)
            : t('common:plugins.couldNotInstall')
        );
      }
    } catch (err) {
      logException(err, 'Failed to retry plugin installation');
      setError(t('common:plugins.couldNotInstallRetry'));
    } finally {
      setStep('result');
    }
  };

  const handleDismiss = () => {
    const manager = PluginMarketplaceManager.getInstance();
    manager.dismissFailedPluginInstall(failed.pluginId);
    onComplete();
  };

  const { selectedIndex } = useMenuListSelection({
    rows: ACTION_OPTIONS,
    rowKey: (option) => option.action,
    onSelect: (selected) => {
      switch (selected.action) {
        case 'retry':
          void handleRetry();
          break;
        case 'dismiss':
          handleDismiss();
          break;
        case 'back':
          onCancel();
          break;
        default:
          break;
      }
    },
    onCancel,
    isActive: step === 'menu',
  });

  useDismissKeys(onComplete, step === 'result');

  if (step === 'menu') {
    return (
      <PluginActionMenuPage
        title={t('common:plugins.failedTitle', { id: displayId })}
        labels={ACTION_OPTIONS.map(({ action }) => actionLabelMap[action])}
        selectedIndex={selectedIndex}
      >
        <Box marginBottom={1}>
          <Text color={COLORS.text.muted}>
            {t('common:plugins.errorPrefix', { error: displayError })}
          </Text>
        </Box>
      </PluginActionMenuPage>
    );
  }

  if (step === 'retrying') {
    return (
      <PluginProgressPage
        title={displayId}
        text={t('common:plugins.retrying', { id: displayId })}
      />
    );
  }

  return (
    <PluginResultPage
      title={displayId}
      success={success}
      successText={t('common:plugins.successInstalled', {
        id: displayId,
      })}
      errorText={t('common:plugins.failedAction', { error })}
    />
  );
}
