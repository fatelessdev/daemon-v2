import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';
import {
  PluginMarketplaceManager,
  SettingsManager,
} from '@factory/runtime/settings';

import { useMenuListSelection } from '@/components/common/menuListSelection';
import {
  sanitizedMarketplaceSource,
  sanitizePluginText,
  scopeShortLabel,
} from '@/components/plugin/pluginDisplay';
import {
  MarketplaceMenuStepPage,
  PluginProgressPage,
  PluginResultPage,
  useDismissKeys,
} from '@/components/plugin/PluginListRow';
import type { MissingMarketplaceInfo } from '@/hooks/types';
import { useEscapeHandler } from '@/hooks/useEscapeHandler';

interface MissingMarketplaceActionsFlowProps {
  missing: MissingMarketplaceInfo;
  onComplete: () => void;
  onCancel: () => void;
  /** Reports the busy step, during which nothing here handles Esc. */
  onBusyChange?: (busy: boolean) => void;
  /** Rows the enclosing pane leaves; undefined outside one. */
  bodyRows?: number;
}

type Step = 'menu' | 'adding' | 'result';
type Action = 'add' | 'back';

const ACTION_OPTIONS: { action: Action }[] = [
  { action: 'add' },
  { action: 'back' },
];

/**
 * Install prompt for a marketplace that settings declare but the local
 * registry lacks. Unlike the generic add flow, the source is already known;
 * failed installs are persisted as failure records so they can be retried
 * from FailedMarketplaceActionsFlow.
 */
export function MissingMarketplaceActionsFlow({
  missing,
  onComplete,
  onCancel,
  onBusyChange,
  bodyRows,
}: MissingMarketplaceActionsFlowProps) {
  const { t } = useTranslation();
  const displayName = sanitizePluginText(missing.name);

  const actionLabelMap: Record<Action, string> = {
    add: t('common:marketplace.add'),
    back: t('common:droids.back'),
  };

  const [step, setStep] = useState<Step>('menu');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);

  const handleAdd = async () => {
    setStep('adding');
    onBusyChange?.(true);
    setError(null);

    const manager = PluginMarketplaceManager.getInstance();
    const recordFailure = (errorMsg: string) => {
      setError(errorMsg);
      manager.addFailedMarketplaceInstall({
        name: missing.name,
        source: missing.source,
        scope: missing.scope,
        error: errorMsg,
        timestamp: new Date().toISOString(),
      });
    };

    let added = false;
    try {
      const result = await manager.addMarketplace(missing.source, {
        name: missing.name,
        persistToUserSettings: false,
      });
      added = result.success;
      if (!added) {
        recordFailure(
          result.error
            ? sanitizePluginText(result.error)
            : t('common:marketplace.couldNotAdd')
        );
      }
    } catch (err) {
      logException(err, 'Failed to install marketplace');
      recordFailure(t('common:marketplace.couldNotAddRetry'));
    }

    if (added) {
      setSuccess(true);
      // The marketplace is registered at this point; follow-up refresh and
      // plugin installs are best-effort and must not report the add as failed.
      try {
        manager.clearFailedMarketplaceInstall(missing.name);
        SettingsManager.getInstance().refresh({ scope: 'local' });
        await manager.autoInstallMissingPlugins(await manager.readOrgPolicy());
      } catch (err) {
        logException(err, 'Refresh after adding a missing marketplace failed');
      }
    }
    setStep('result');
    onBusyChange?.(false);
  };

  const { selectedIndex } = useMenuListSelection({
    rows: ACTION_OPTIONS,
    rowKey: (option) => option.action,
    onSelect: (selected) => {
      switch (selected.action) {
        case 'add':
          void handleAdd();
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

  // Overlay, not Navigation: the app's Esc handler, which closes /plugins,
  // is subscribed ahead of any view opened after the pane.
  useEscapeHandler(step === 'result' ? onComplete : onCancel, {
    isActive: step === 'menu' || step === 'result',
  });
  useDismissKeys(onComplete, step === 'result');

  if (step === 'menu') {
    return (
      <MarketplaceMenuStepPage
        title={displayName}
        source={sanitizedMarketplaceSource(missing.source)}
        scope={scopeShortLabel(missing.scope, t)}
        labels={ACTION_OPTIONS.map(({ action }) => actionLabelMap[action])}
        selectedIndex={selectedIndex}
        bodyRows={bodyRows}
      />
    );
  }

  if (step === 'adding') {
    return (
      <PluginProgressPage
        title={displayName}
        text={t('common:marketplace.addingName', { name: displayName })}
        bodyRows={bodyRows}
      />
    );
  }

  return (
    <PluginResultPage
      title={displayName}
      success={success}
      successText={t('common:marketplace.successAdd', { name: displayName })}
      errorText={t('common:plugins.failedAction', { error })}
      bodyRows={bodyRows}
    />
  );
}
