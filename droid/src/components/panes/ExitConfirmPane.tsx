import { Box, Text } from 'ink';
import { useContext } from 'react';
import { useTranslation } from 'react-i18next';

import { logException } from '@factory/logging';

import { COLORS } from '@/components/chat/themedColors';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import {
  formatDroidNames,
  summarizeRemoteDroids,
} from '@/components/droids-view/utils';
import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';
import { displayWidth } from '@/utils/displayWidth';

import type { ReactElement } from 'react';

/** Border and horizontal padding around the pane's text. */
const EXIT_CONFIRM_CHROME_COLUMNS = 4;

/**
 * Asks before an exit that would stop droids working or waiting on this
 * machine or cancel droids still starting on a new cloud computer, and names
 * the remote droids that keep running. Enter on Stop and exit (or Ctrl+C,
 * handled by the app) runs the exit; Esc or Cancel keeps the TUI open. Its
 * counts follow droids that finish starting while it is open. Once
 * confirmed, it stays up while starting droids cancel.
 */
export function ExitConfirmPane({
  width,
  footerVisible,
}: PaneComponentProps<PaneKind.ExitConfirm>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  const { t } = useTranslation('common');
  const exiting = wiring?.droidsExiting ?? false;
  const cancel = () => wiring?.onDroidsExitCancel();
  const options = [
    {
      label: t('droidsView.exitStop'),
      run: () => {
        if (!wiring) return;
        void Promise.resolve(wiring.onDroidsExitConfirm()).catch((error) => {
          logException(error, 'Failed to exit after stopping droids');
        });
      },
    },
    { label: t('droidsView.exitCancel'), run: cancel },
  ];
  const { selectedIndex } = useMenuListSelection({
    rows: options,
    rowKey: (option) => option.label,
    wrapAround: true,
    enableCharKeys: false,
    isActive: Boolean(wiring) && !exiting,
    onCancel: cancel,
    onSelect: (option) => option.run(),
  });

  if (!wiring) {
    return <Box />;
  }
  const { stopping, remote, starting } = wiring.droidsExitImpact;
  const textWidth = Math.max(1, width - EXIT_CONFIRM_CHROME_COLUMNS);
  const line = (
    key: 'exitLocalStop' | 'exitRemoteKeep',
    count: number,
    machine: string,
    droids: Parameters<typeof formatDroidNames>[0]
  ): string => {
    const prefix = t(`droidsView.${key}`, { count, machine, names: '' });
    return t(`droidsView.${key}`, {
      count,
      machine,
      names: formatDroidNames(droids, {
        width: textWidth - displayWidth(prefix),
      }),
    });
  };
  const kept = summarizeRemoteDroids(remote);

  return (
    <Box
      borderStyle="round"
      borderColor={COLORS.border}
      paddingX={1}
      flexDirection="column"
    >
      <Text bold color={COLORS.highlightDanger} wrap="truncate-end">
        {t('droidsView.exitTitle')}
      </Text>
      {stopping.length > 0 ? (
        <Text color={COLORS.text.primary} wrap="truncate-end">
          {line('exitLocalStop', stopping.length, '', stopping)}
        </Text>
      ) : null}
      {starting > 0 ? (
        <Text color={COLORS.text.primary} wrap="truncate-end">
          {exiting
            ? t('droidsView.exitCancelling', { count: starting })
            : t('droidsView.exitStarting', { count: starting })}
        </Text>
      ) : null}
      {kept.droids.length > 0 ? (
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {line(
            'exitRemoteKeep',
            kept.droids.length,
            kept.machines,
            kept.droids
          )}
        </Text>
      ) : null}
      <Box marginTop={1} flexDirection="column">
        {options.map(({ label }, index) => (
          <Text
            key={label}
            color={
              index === selectedIndex ? COLORS.text.primary : COLORS.text.muted
            }
            bold={index === selectedIndex}
            wrap="truncate-end"
          >
            {index === selectedIndex ? '› ' : '  '}
            {label}
          </Text>
        ))}
      </Box>
      <Box marginTop={1}>
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {t('droidsView.exitFooter')}
        </Text>
      </Box>
      {footerVisible ? (
        <Text color={COLORS.text.muted} wrap="truncate-end">
          {t('droidsView.exitHint')}
        </Text>
      ) : null}
    </Box>
  );
}
