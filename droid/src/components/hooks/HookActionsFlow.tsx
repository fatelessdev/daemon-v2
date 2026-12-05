import { Box, Text } from 'ink';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { formatShellCommand } from '@factory/utils/git';

import { COLORS } from '@/components/chat/themedColors';
import { STANDARD_FILTERABLE_MENU_CONTENT_HEIGHT } from '@/components/common/constants';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { sanitizeHookDisplayText } from '@/components/hooks/sanitizeHookDisplayText';
import {
  describeHooksSaveError,
  getHooksManagerService,
} from '@/services/HooksManagerService';
import type { HookCommandRecord } from '@/services/types';

import type { HookSettings } from '@factory/common/settings';

interface HookActionsFlowProps {
  record: HookCommandRecord;
  onEdit: () => void;
  onComplete: (copies: HookSettings) => void;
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
  const source = sanitizeHookDisplayText(
    record.settingsFile
      ? `${record.sourceLabel} ${record.settingsFile}`
      : record.sourceLabel
  );
  const actions: Action[] = record.readOnly
    ? ['back']
    : ['edit', 'delete', 'back'];

  const deleteHook = async () => {
    if (record.readOnly) return;
    try {
      onComplete(await getHooksManagerService().deleteHook(record));
    } catch (deleteError) {
      setError(
        describeHooksSaveError(deleteError, t, 'Failed to delete hook command')
      );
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
        {t('common:hooksManager.scopeLabel')}: {source}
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
      {record.args && (
        <Text>
          {t('common:hooksManager.argsLabel')}:{' '}
          {sanitizeHookDisplayText(formatShellCommand(record.args))}
        </Text>
      )}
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
      {record.readOnly && (
        <Text color={COLORS.text.muted}>
          {record.scope === 'plugins'
            ? t('common:hooksManager.pluginsReadOnly')
            : record.scope === 'effective'
              ? t('common:hooksManager.effectiveReadOnly')
              : record.shadowed
                ? t('common:hooksManager.shadowedReadOnly', {
                    event: record.eventName,
                    source,
                  })
                : t('common:hooksManager.settingsFileReadOnly', { source })}
        </Text>
      )}
    </MenuContainer>
  );
}
