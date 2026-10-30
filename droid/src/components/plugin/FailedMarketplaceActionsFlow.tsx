import { Box, Text } from 'ink';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';
import { type FailedMarketplaceInstall } from '@factory/runtime/plugins';
import {
  PluginMarketplaceManager,
  SettingsManager,
} from '@factory/runtime/settings';

import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import {
  sanitizedMarketplaceSource,
  sanitizePluginText,
  scopeShortLabel,
} from '@/components/plugin/pluginDisplay';
import {
  PluginActionMenuPage,
  PluginProgressPage,
  PluginResultPage,
  useDismissKeys,
} from '@/components/plugin/PluginListRow';

interface FailedMarketplaceActionsFlowProps {
  failed: FailedMarketplaceInstall;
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
 * Retry/dismiss menu for a recorded failed marketplace install. A successful
 * retry clears the failure record, refreshes settings, and auto-installs the
 * marketplace's still-missing plugins; dismiss drops the record.
 */
export function FailedMarketplaceActionsFlow({
  failed,
  onComplete,
  onCancel,
}: FailedMarketplaceActionsFlowProps) {
  const { t } = useTranslation();
  const displayName = sanitizePluginText(failed.name);

  const actionLabelMap: Record<Action, string> = {
    retry: t('common:marketplace.retry'),
    dismiss: t('common:plugins.dismiss'),
    back: t('common:droids.back'),
  };

  const [step, setStep] = useState<Step>('menu');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const handleRetry = async () => {
    setStep('retrying');
    setError(null);

    const manager = PluginMarketplaceManager.getInstance();
    let added = false;
    try {
      const result = await manager.addMarketplace(failed.source, {
        name: failed.name,
        persistToUserSettings: false,
      });
      added = result.success;
      if (!added) {
        setError(
          result.error
            ? sanitizePluginText(result.error)
            : t('common:marketplace.couldNotAdd')
        );
      }
    } catch (err) {
      logException(err, 'Failed to retry adding marketplace');
      setError(t('common:marketplace.couldNotAddRetry'));
    }

    if (added) {
      setSuccess(true);
      // The marketplace is registered at this point; follow-up refresh and
      // plugin installs are best-effort and must not report the add as failed.
      try {
        manager.clearFailedMarketplaceInstall(failed.name);
        SettingsManager.getInstance().refresh({ scope: 'local' });
        await manager.autoInstallMissingPlugins(await manager.readOrgPolicy());
      } catch (err) {
        logException(err, 'Post-add marketplace refresh failed');
      }
    }
    setStep('result');
  };

  const handleDismiss = () => {
    const manager = PluginMarketplaceManager.getInstance();
    manager.dismissFailedMarketplaceInstall(failed.name);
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
        title={t('common:plugins.failedMarketplaceTitle', {
          name: displayName,
        })}
        labels={ACTION_OPTIONS.map(({ action }) => actionLabelMap[action])}
        selectedIndex={selectedIndex}
      >
        <Box marginBottom={1} flexDirection="column">
          <Text>
            <Text color={COLORS.text.muted}>
              {t('common:plugins.marketplaceSourceLabel')}
            </Text>
            {sanitizedMarketplaceSource(failed.source)}
          </Text>
          <Text>
            <Text color={COLORS.text.muted}>
              {t('common:plugins.marketplaceScopeLabel')}
            </Text>
            {scopeShortLabel(failed.scope, t)}
          </Text>
          <Text>
            <Text color={COLORS.text.muted}>
              {t('common:plugins.marketplaceErrorLabel')}
            </Text>
            <Text color={COLORS.error}>{sanitizePluginText(failed.error)}</Text>
          </Text>
        </Box>
      </PluginActionMenuPage>
    );
  }

  if (step === 'retrying') {
    return (
      <PluginProgressPage
        title={displayName}
        text={t('common:marketplace.addingName', { name: displayName })}
      />
    );
  }

  return (
    <PluginResultPage
      title={displayName}
      success={success}
      successText={t('common:marketplace.successAdd', { name: displayName })}
      errorText={t('common:plugins.failedAction', { error })}
    />
  );
}
