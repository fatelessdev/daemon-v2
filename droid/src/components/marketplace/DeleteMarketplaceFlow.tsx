import { Box, Text } from 'ink';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { PLUGIN_CONTENT_HEIGHT } from '@/components/plugin/constants';
import { usePluginBackend } from '@/components/plugin/pluginBackend';
import { sanitizePluginText } from '@/components/plugin/pluginDisplay';
import type { MarketplaceInfo } from '@/hooks/types';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { NamedKey } from '@/keyboard/enums';
import { isKey } from '@/keyboard/keyEventMatcher';

interface DeleteMarketplaceFlowProps {
  marketplace: MarketplaceInfo;
  onComplete: () => void;
  onCancel: () => void;
}

type FlowState = 'confirm' | 'deleting' | 'success' | 'error';

interface ConfirmOption {
  action: 'confirm' | 'cancel';
  label: string;
}

export function DeleteMarketplaceFlow({
  marketplace,
  onComplete,
  onCancel,
}: DeleteMarketplaceFlowProps) {
  const { t } = useTranslation();
  const backend = usePluginBackend();
  const [state, setState] = useState<FlowState>('confirm');
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const displayName = sanitizePluginText(marketplace.name);

  const confirmOptions: ConfirmOption[] = [
    { action: 'confirm', label: t('common:marketplace.yesDelete') },
    { action: 'cancel', label: t('common:marketplace.noGoBack') },
  ];

  const handleDelete = async () => {
    setState('deleting');
    setErrorMessage(null);

    try {
      const result = await backend.removeMarketplace(marketplace.name);

      if (result.success) {
        setState('success');
      } else {
        setErrorMessage(
          result.error
            ? sanitizePluginText(result.error)
            : t('common:marketplace.failedRemoveFallback')
        );
        setState('error');
      }
    } catch (err) {
      logException(err, 'Failed to remove marketplace');
      setErrorMessage(
        err instanceof Error
          ? sanitizePluginText(err.message)
          : t('common:marketplace.unknownError')
      );
      setState('error');
    }
  };

  const { selectedIndex } = useMenuListSelection({
    rows: confirmOptions,
    rowKey: (option) => option.action,
    anchorKey: 'cancel', // Default to "No, go back"
    onSelect: (option) => {
      if (option.action === 'confirm') {
        void handleDelete();
      } else {
        onCancel();
      }
    },
    onCancel,
    isActive: state === 'confirm',
  });

  useKeypressHandler(
    (event) => {
      if (state === 'success' || state === 'error') {
        if (isKey(event, NamedKey.Return) || isKey(event, NamedKey.Escape)) {
          onComplete();
        }
      }
    },
    { isActive: state === 'success' || state === 'error' }
  );

  if (state === 'deleting') {
    return (
      <MenuContainer
        title={t('common:marketplace.deleteTitle')}
        showDefaultHelp={false}
        minContentHeight={PLUGIN_CONTENT_HEIGHT}
      >
        <Text color={COLORS.text.muted}>
          {t('common:marketplace.deleting', { name: displayName })}
        </Text>
      </MenuContainer>
    );
  }

  if (state === 'success') {
    return (
      <MenuContainer
        title={t('common:marketplace.deleteTitle')}
        helpText={t('common:marketplace.helpContinue')}
        minContentHeight={PLUGIN_CONTENT_HEIGHT}
      >
        <Text color={COLORS.success}>
          {t('common:marketplace.successDelete', { name: displayName })}
        </Text>
      </MenuContainer>
    );
  }

  if (state === 'error') {
    return (
      <MenuContainer
        title={t('common:marketplace.deleteTitle')}
        helpText={t('common:marketplace.failedDeleteHelpBack')}
        minContentHeight={PLUGIN_CONTENT_HEIGHT}
      >
        <Text color={COLORS.error}>{t('common:marketplace.failedDelete')}</Text>
        <Text color={COLORS.text.muted}>{errorMessage}</Text>
      </MenuContainer>
    );
  }

  return (
    <MenuContainer
      title={t('common:marketplace.deleteTitle')}
      minContentHeight={PLUGIN_CONTENT_HEIGHT}
    >
      <Box flexDirection="column">
        <Text>
          {t('common:marketplace.deleteConfirm', { name: displayName })}
        </Text>
        <Text color={COLORS.text.muted}>
          {t('common:marketplace.deleteNote')}
        </Text>
        <Box marginTop={1} />
        {confirmOptions.map((option, idx) => {
          const isSelected = idx === selectedIndex;
          return (
            <Text
              key={option.action}
              color={isSelected ? COLORS.primary : COLORS.text.primary}
            >
              {isSelected ? '> ' : '  '}
              {option.label}
            </Text>
          );
        })}
      </Box>
    </MenuContainer>
  );
}
