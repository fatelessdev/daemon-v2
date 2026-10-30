import { Box, Text } from 'ink';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { SettingsLevel } from '@factory/droid-sdk-core/protocol/settings';
import { logException } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import { STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT } from '@/components/common/constants';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { sanitizeHookDisplayText } from '@/components/hooks/sanitizeHookDisplayText';
import { getHooksManagerService } from '@/services/HooksManagerService';
import type { HookCommandRecord } from '@/services/types';

interface HookActionsFlowProps {
  record: HookCommandRecord;
  onEdit: () => void;
  onComplete: () => void;
  onBack: () => void;
}

type Action = 'edit' | 'delete' | 'back';

export function HookActionsFlow({
  record,
  onEdit,
  onComplete,
  onBack,
}: HookActionsFlowProps) {
  const { t } = useTranslation();
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const editable =
    record.scope === SettingsLevel.User ||
    record.scope === SettingsLevel.Project;
  const actions: Action[] = editable ? ['edit', 'delete', 'back'] : ['back'];

  const deleteHook = async () => {
    if (
      record.scope !== SettingsLevel.User &&
      record.scope !== SettingsLevel.Project
    ) {
      return;
    }
    try {
      await getHooksManagerService().deleteHook(record.scope, record);
      onComplete();
    } catch (deleteError) {
      logException(deleteError, 'Failed to delete hook command');
      setError(t('common:hooksManager.failedToSave'));
      setConfirmDelete(false);
    }
  };

  const { selectedIndex } = useMenuListSelection<Action>({
    rows: actions,
    rowKey: (action) => action,
    anchorKey: actions[0] ?? null,
    onSelect: (action) => {
      if (action === 'edit') onEdit();
      else if (action === 'delete') setConfirmDelete(true);
      else onBack();
    },
    onCancel: onBack,
    isActive: !confirmDelete,
  });

  const confirmationOptions: Array<'confirm' | 'cancel'> = [
    'confirm',
    'cancel',
  ];
  const { selectedIndex: confirmationIndex } = useMenuListSelection<
    'confirm' | 'cancel'
  >({
    rows: confirmationOptions,
    rowKey: (option) => option,
    // Default to "cancel" so a bare Enter never deletes.
    anchorKey: confirmationOptions[1] ?? null,
    onSelect: (action) => {
      if (action === 'confirm') void deleteHook();
      else setConfirmDelete(false);
    },
    onCancel: () => setConfirmDelete(false),
    isActive: confirmDelete,
  });

  return (
    <MenuContainer
      title={t('common:hooksManager.detailsTitle')}
      helpText={
        confirmDelete
          ? t('common:hooksManager.helpConfirm')
          : t('common:hooksManager.helpActions')
      }
      showDefaultHelp={false}
      minContentHeight={STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT}
    >
      <Text bold color={COLORS.primary}>
        {record.eventName}
      </Text>
      <Text>
        {t('common:hooksManager.scopeLabel')}:{' '}
        {sanitizeHookDisplayText(record.sourceLabel)}
      </Text>
      <Text>
        {t('common:hooksManager.matcherLabel')}:{' '}
        {sanitizeHookDisplayText(record.matcher || '*')}
      </Text>
      {record.commandRegex && (
        <Text>
          {t('common:hooksManager.commandFilterLabel')}:{' '}
          {sanitizeHookDisplayText(record.commandRegex)}
        </Text>
      )}
      <Text>
        {t('common:hooksManager.commandLabel')}:{' '}
        {sanitizeHookDisplayText(record.command)}
      </Text>
      <Text>
        {t('common:hooksManager.timeoutLabel')}:{' '}
        {record.timeout ?? t('common:hooksManager.defaultTimeout')}
      </Text>
      <Box marginTop={1} flexDirection="column">
        {confirmDelete ? (
          <>
            <Text color={COLORS.error}>
              {t('common:hooksManager.deletePrompt')}
            </Text>
            {confirmationOptions.map((option, index) => (
              <Text
                key={option}
                color={index === confirmationIndex ? COLORS.primary : undefined}
              >
                {index === confirmationIndex ? '> ' : '  '}
                {t(`common:hooksManager.${option}`)}
              </Text>
            ))}
          </>
        ) : (
          actions.map((action, index) => (
            <Text
              key={action}
              color={index === selectedIndex ? COLORS.primary : undefined}
            >
              {index === selectedIndex ? '> ' : '  '}
              {t(`common:hooksManager.${action}`)}
            </Text>
          ))
        )}
      </Box>
      {error && <Text color={COLORS.error}>{error}</Text>}
      {!editable && (
        <Text color={COLORS.text.muted}>
          {record.scope === 'plugins'
            ? t('common:hooksManager.pluginsReadOnly')
            : t('common:hooksManager.effectiveReadOnly')}
        </Text>
      )}
    </MenuContainer>
  );
}
