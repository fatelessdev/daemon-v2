import { Box, Text } from 'ink';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { PluginDroidModelFixFlow } from '@/components/droids/PluginDroidModelFixFlow';
import { PLUGIN_CONTENT_HEIGHT } from '@/components/plugin/constants';
import { usePluginBackend } from '@/components/plugin/pluginBackend';
import { sanitizePluginText } from '@/components/plugin/pluginDisplay';
import {
  PluginActionMenuPage,
  PluginInfoPage,
  PluginProgressPage,
  PluginResultPage,
  useDismissKeys,
} from '@/components/plugin/PluginListRow';
import type { BrowsePluginInfo } from '@/hooks/types';

interface BrowsePluginActionsFlowProps {
  plugin: BrowsePluginInfo;
  onComplete: () => void;
  onCancel: () => void;
}

type Step = 'menu' | 'info' | 'scope' | 'installing' | 'fix-models' | 'result';
type Action = 'info' | 'install' | 'back';

const ACTION_OPTIONS: { action: Action }[] = [
  { action: 'info' },
  { action: 'install' },
  { action: 'back' },
];

interface ScopeOption {
  scope: SettingsLevel;
  labelKey: string;
  /** Home-shortened directory the scope's settings resolve to, when known. */
  target?: string;
}

/**
 * Owns the Available-tab plugin actions menu: the Info page, the Install
 * scope picker (user or project settings), and the post-install transition
 * through the plugin droid model-fix flow before the sticky result page.
 */
export function BrowsePluginActionsFlow({
  plugin,
  onComplete,
  onCancel,
}: BrowsePluginActionsFlowProps) {
  const { t } = useTranslation();
  const backend = usePluginBackend();
  const [step, setStep] = useState<Step>('menu');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const displayName = sanitizePluginText(plugin.name);
  const marketplaceDisplayName = sanitizePluginText(plugin.marketplace);
  const displayId = `${displayName}@${marketplaceDisplayName}`;

  const actionLabelMap: Record<Action, string> = {
    info: t('common:plugins.info'),
    install: t('common:plugins.install'),
    back: t('common:droids.back'),
  };

  const handleInstall = async (scope: SettingsLevel) => {
    setStep('installing');
    setError(null);

    try {
      const result = await backend.installPlugin(
        plugin.marketplace,
        plugin.name,
        scope
      );

      if (result.success) {
        setSuccess(true);
        // Resolve any plugin droids tied to a model the org blocks before
        // returning to the plugin tabs. A remote droid's plugin droids live
        // on its own machine, out of reach of the local droid loader.
        setStep(backend.isRemote ? 'result' : 'fix-models');
        return;
      }
      // Install errors can quote manifest-controlled values, so they get the
      // same escape stripping as any other marketplace text.
      setError(
        result.error
          ? sanitizePluginText(result.error)
          : t('common:plugins.unknownError')
      );
      setStep('result');
    } catch (err) {
      logException(err, 'Failed to install plugin');
      setError(t('common:plugins.couldNotInstall'));
      setStep('result');
    }
  };

  const pluginId = `${plugin.name}@${plugin.marketplace}`;

  const scopeOptions = useMemo<ScopeOption[]>(
    () =>
      backend.getInstallScopes().map(({ scope, target }) => ({
        scope,
        labelKey:
          scope === SettingsLevel.Project
            ? 'common:plugins.scopeProject'
            : 'common:plugins.scopeUser',
        target,
      })),
    [backend]
  );

  const { selectedIndex: menuIndex } = useMenuListSelection({
    rows: ACTION_OPTIONS,
    rowKey: (option) => option.action,
    onSelect: (selected) => {
      switch (selected.action) {
        case 'info':
          setStep('info');
          break;
        case 'install':
          setStep('scope');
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

  const { selectedIndex: scopeIndex } = useMenuListSelection({
    rows: scopeOptions,
    rowKey: (option) => option.scope,
    onSelect: (selected) => {
      void handleInstall(selected.scope);
    },
    onCancel: () => setStep('menu'),
    isActive: step === 'scope',
  });

  useDismissKeys(() => setStep('menu'), step === 'info');
  // The result screen stays until dismissed with Enter/Escape/q; flashing
  // it would hide install errors and the success confirmation.
  useDismissKeys(onComplete, step === 'result');

  if (step === 'menu') {
    return (
      <PluginActionMenuPage
        title={displayId}
        labels={ACTION_OPTIONS.map(({ action }) => actionLabelMap[action])}
        selectedIndex={menuIndex}
      />
    );
  }

  if (step === 'info') {
    const description = plugin.description
      ? sanitizePluginText(plugin.description)
      : undefined;
    const category = plugin.category
      ? sanitizePluginText(plugin.category)
      : undefined;

    return (
      <PluginInfoPage
        title={t('common:plugins.pluginInfoTitle', { id: displayId })}
        helpText={t('common:plugins.helpBack')}
        fields={[
          { label: t('common:plugins.idLabel'), value: displayId },
          plugin.marketplaceSource !== undefined && {
            label: t('common:plugins.sourceLabel'),
            value: plugin.marketplaceSource,
          },
          category !== undefined && {
            label: t('common:plugins.categoryLabel'),
            value: category,
          },
        ]}
        description={description}
      />
    );
  }

  if (step === 'scope') {
    return (
      <MenuContainer
        title={t('common:plugins.installTitle', { name: displayId })}
        helpText={t('common:plugins.helpNavigate')}
        minContentHeight={PLUGIN_CONTENT_HEIGHT}
      >
        <Box flexDirection="column">
          <Text color={COLORS.text.muted}>
            {t('common:plugins.selectScope')}
          </Text>
          <Box marginTop={1} flexDirection="column">
            {scopeOptions.map((option, index) => {
              const isSelected = index === scopeIndex;
              return (
                <Text
                  key={option.scope}
                  color={isSelected ? COLORS.primary : COLORS.text.primary}
                  wrap="truncate-end"
                >
                  {isSelected ? '> ' : '  '}
                  {t(option.labelKey)}
                  {option.target !== undefined && (
                    <Text
                      color={COLORS.text.muted}
                    >{`  ${option.target}`}</Text>
                  )}
                </Text>
              );
            })}
          </Box>
          {scopeOptions.length === 1 && (
            <Box marginTop={1}>
              <Text color={COLORS.text.muted}>
                {backend.isRemote
                  ? t('common:plugins.remoteInstallScopeNote')
                  : t('common:plugins.noProjectScope')}
              </Text>
            </Box>
          )}
        </Box>
      </MenuContainer>
    );
  }

  if (step === 'installing') {
    return (
      <PluginProgressPage
        title={t('common:plugins.installTitle', { name: displayId })}
        text={t('common:plugins.installing', {
          name: displayName,
          marketplace: marketplaceDisplayName,
        })}
      />
    );
  }

  if (step === 'fix-models') {
    return (
      <PluginDroidModelFixFlow
        pluginId={pluginId}
        onComplete={() => setStep('result')}
      />
    );
  }

  return (
    <PluginResultPage
      title={t('common:plugins.installTitle', { name: displayId })}
      success={success}
      successText={t('common:plugins.successInstall', {
        name: displayName,
        marketplace: marketplaceDisplayName,
      })}
      errorText={t('common:plugins.failedInstall', { error })}
    />
  );
}
