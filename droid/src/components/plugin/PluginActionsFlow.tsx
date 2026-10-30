import { Box, Text } from 'ink';
import { useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException } from '@factory/logging';
import { formatPluginInstallPath } from '@factory/utils/settings';

import { COLORS } from '@/components/chat/themedColors';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { PluginDroidModelFixFlow } from '@/components/droids/PluginDroidModelFixFlow';
import { PLUGIN_CONTENT_HEIGHT } from '@/components/plugin/constants';
import { usePluginBackend } from '@/components/plugin/pluginBackend';
import {
  isPluginManaged,
  pluginDisabledStatusLabel,
  sanitizePluginText,
  scopeShortLabel,
} from '@/components/plugin/pluginDisplay';
import {
  PluginActionMenuPage,
  PluginInfoPage,
  PluginProgressPage,
  PluginResultPage,
  useDismissKeys,
} from '@/components/plugin/PluginListRow';
import type { InstalledPluginInfo } from '@/hooks/types';
import { getI18n } from '@/i18n';

interface PluginActionsFlowProps {
  plugin: InstalledPluginInfo;
  onComplete: () => void;
  onCancel: () => void;
}

type Step =
  | 'menu'
  | 'info'
  | 'confirm-uninstall'
  | 'processing'
  | 'fix-droids'
  | 'result';
type Action = 'info' | 'update' | 'uninstall' | 'back';

const ACTION_OPTIONS: { action: Action }[] = [
  { action: 'info' },
  { action: 'update' },
  { action: 'uninstall' },
  { action: 'back' },
];

const CONFIRM_OPTIONS = [{ confirm: true }, { confirm: false }];

const GIT_SHA_PATTERN = /^[0-9a-f]{40}$/i;

function formatDate(isoString: string): string {
  try {
    const locale = getI18n().language;
    return new Date(isoString).toLocaleDateString(locale);
  } catch {
    return isoString;
  }
}

function formatVersion(version: string): string {
  return GIT_SHA_PATTERN.test(version) ? version.substring(0, 7) : version;
}

export function PluginActionsFlow({
  plugin,
  onComplete,
  onCancel,
}: PluginActionsFlowProps) {
  const { t } = useTranslation();
  const backend = usePluginBackend();
  const displayId = sanitizePluginText(plugin.id);
  const displaySource = sanitizePluginText(plugin.source);

  const actionLabelMap: Record<Action, string> = {
    info: t('common:plugins.info'),
    update: t('common:plugins.update'),
    uninstall: t('common:plugins.uninstall'),
    back: t('common:droids.back'),
  };

  const isOrganizationInstall = plugin.scope === SettingsLevel.Org;
  const isOrganizationManaged = isPluginManaged(plugin.managed, plugin.scope);
  // Org installs follow org settings, so both mutating actions are hidden.
  const actionOptions = ACTION_OPTIONS.filter(
    ({ action }) =>
      !isOrganizationInstall || action === 'info' || action === 'back'
  );

  const [step, setStep] = useState<Step>('menu');
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState(false);
  const [actionLabel, setActionLabel] = useState<string>('');

  const warnings = useMemo(
    () =>
      (backend.getPluginLoadWarnings().get(plugin.id) ?? []).map(
        ({ component, error: loadError }) => ({
          component: sanitizePluginText(component),
          error: sanitizePluginText(loadError),
        })
      ),
    [backend, plugin.id]
  );

  // A whole-plugin warning already explains itself and what to do, so show it
  // instead of the generic "some components failed" line.
  const blockedWarnings = warnings.filter(
    ({ component }) => component === 'plugin'
  );

  /**
   * Updating the marketplace checkout alone leaves the installed plugin cache
   * on the old code, so this refreshes the installed copy through the runtime's
   * update path.
   */
  const handleUpdate = async () => {
    setStep('processing');
    setActionLabel(t('common:plugins.actionUpdating'));
    setError(null);

    try {
      const result = await backend.updatePlugin(plugin.id, plugin.scope);

      if (result?.success) {
        setSuccess(true);
        setActionLabel(t('common:plugins.actionUpdated'));
        // Resolve any plugin droids tied to a model the org blocks. A remote
        // droid's plugin droids live on its own machine, out of reach of the
        // local droid loader.
        setStep(backend.isRemote ? 'result' : 'fix-droids');
        return;
      }
      setError(
        result?.error
          ? sanitizePluginText(result.error)
          : t('common:plugins.unknownError')
      );
      setStep('result');
    } catch (err) {
      logException(err, 'Failed to update plugin');
      setError(t('common:plugins.failedToUpdatePlugin'));
      setStep('result');
    }
  };

  const handleUninstall = async () => {
    setStep('processing');
    setActionLabel(t('common:plugins.actionUninstalling'));
    setError(null);

    try {
      const result = await backend.uninstallPlugin(plugin.id, plugin.scope);

      if (result.success) {
        setSuccess(true);
        setActionLabel(t('common:plugins.actionUninstalled'));
      } else {
        setError(
          result.error
            ? sanitizePluginText(result.error)
            : t('common:plugins.couldNotUninstallMayBeRemoved')
        );
      }
    } catch (err) {
      logException(err, 'Failed to uninstall plugin');
      setError(t('common:plugins.couldNotUninstallRetry'));
    } finally {
      setStep('result');
    }
  };

  const { selectedIndex: menuIndex } = useMenuListSelection({
    rows: actionOptions,
    rowKey: (option) => option.action,
    onSelect: (selected) => {
      switch (selected.action) {
        case 'info':
          setStep('info');
          break;
        case 'update':
          void handleUpdate();
          break;
        case 'uninstall':
          setStep('confirm-uninstall');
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

  const { selectedIndex: confirmIndex } = useMenuListSelection({
    rows: CONFIRM_OPTIONS,
    rowKey: (option) => (option.confirm ? 'confirm' : 'cancel'),
    // Default to "No, cancel" (rowKey of CONFIRM_OPTIONS[1]).
    anchorKey: 'cancel',
    onSelect: (selected) => {
      if (selected.confirm) {
        void handleUninstall();
      } else {
        setStep('menu');
      }
    },
    onCancel: () => setStep('menu'),
    isActive: step === 'confirm-uninstall',
  });

  useDismissKeys(() => setStep('menu'), step === 'info');
  useDismissKeys(onComplete, step === 'result');

  if (step === 'menu') {
    return (
      <PluginActionMenuPage
        title={displayId}
        labels={actionOptions.map(({ action }) => actionLabelMap[action])}
        selectedIndex={menuIndex}
      />
    );
  }

  if (step === 'info') {
    return (
      <PluginInfoPage
        title={t('common:plugins.pluginInfoTitle', { id: displayId })}
        helpText={t('common:plugins.helpBack')}
        fields={[
          { label: t('common:plugins.idLabel'), value: displayId },
          {
            label: t('common:plugins.statusLabel'),
            value: plugin.active
              ? t('common:plugins.statusEnabled')
              : pluginDisabledStatusLabel(
                  t,
                  plugin.reason,
                  plugin.managed,
                  plugin.scope,
                  plugin.blockedByPolicyLevel
                ),
            note: isOrganizationManaged
              ? t('common:plugins.managedToggleNotice')
              : undefined,
          },
          {
            label: t('common:plugins.scopeLabel'),
            value: scopeShortLabel(plugin.scope, t),
          },
          {
            label: t('common:plugins.versionLabel'),
            value: sanitizePluginText(formatVersion(plugin.version)),
          },
          { label: t('common:plugins.sourceLabel'), value: displaySource },
          plugin.category !== undefined && {
            label: t('common:plugins.categoryLabel'),
            value: sanitizePluginText(plugin.category),
          },
          {
            label: t('common:plugins.installedLabel'),
            value: formatDate(plugin.installedAt),
          },
          {
            label: t('common:plugins.lastUpdatedLabel'),
            value: formatDate(plugin.lastUpdated),
          },
          {
            label: t('common:plugins.pathLabel'),
            value: formatPluginInstallPath(plugin.installPath),
          },
        ]}
        description={
          plugin.description
            ? sanitizePluginText(plugin.description)
            : undefined
        }
      >
        {warnings.length > 0 && (
          <Box marginTop={1} flexDirection="column">
            {blockedWarnings.length > 0 ? (
              blockedWarnings.map((warning) => (
                <Text key={warning.error} color={COLORS.warning}>
                  {warning.error}
                </Text>
              ))
            ) : (
              <>
                <Text color={COLORS.warning}>
                  {t('common:plugins.loadWarning')}
                </Text>
                {warnings.map((warning, index) => (
                  <Text key={index} color={COLORS.text.muted}>
                    {'  '}
                    {warning.component}: {warning.error}
                  </Text>
                ))}
              </>
            )}
          </Box>
        )}
      </PluginInfoPage>
    );
  }

  if (step === 'confirm-uninstall') {
    return (
      <MenuContainer
        title={t('common:plugins.confirmUninstallTitle', { id: displayId })}
        helpText={t('common:plugins.helpNavigate')}
        minContentHeight={PLUGIN_CONTENT_HEIGHT}
      >
        <Box flexDirection="column">
          <Text color={COLORS.warning}>
            {t('common:plugins.confirmUninstall', { id: displayId })}
          </Text>
          <Box marginTop={1} flexDirection="column">
            {CONFIRM_OPTIONS.map((option, index) => {
              const isSelected = index === confirmIndex;
              return (
                <Text
                  key={option.confirm ? 'confirm' : 'cancel'}
                  color={isSelected ? COLORS.primary : COLORS.text.primary}
                >
                  {isSelected ? '> ' : '  '}
                  {option.confirm
                    ? t('common:plugins.yesUninstall')
                    : t('common:plugins.noCancel')}
                </Text>
              );
            })}
          </Box>
        </Box>
      </MenuContainer>
    );
  }

  if (step === 'processing') {
    return (
      <PluginProgressPage
        title={displayId}
        text={t('common:plugins.processing', {
          action: actionLabel,
          id: displayId,
        })}
      />
    );
  }

  if (step === 'fix-droids') {
    return (
      <PluginDroidModelFixFlow
        pluginId={plugin.id}
        onComplete={() => setStep('result')}
      />
    );
  }

  return (
    <PluginResultPage
      title={displayId}
      success={success}
      successText={t('common:plugins.successAction', {
        action: actionLabel.toLowerCase(),
        id: displayId,
      })}
      errorText={t('common:plugins.failedAction', { error })}
    />
  );
}
