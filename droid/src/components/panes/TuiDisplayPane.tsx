import { Box, Text } from 'ink';
import { useContext } from 'react';
import { useTranslation } from 'react-i18next';

import { TuiDisplay } from '@factory/common/cli';

import { COLORS } from '@/components/chat/themedColors';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { MouseTargetBox } from '@/components/common/MouseTargetBox';
import { PickerPanesContext } from '@/components/panes/PickerPanesContext';
import { formatTuiDisplay } from '@/components/SettingsList';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

const DISPLAYS = Object.values(TuiDisplay);

/**
 * The bare `/tui` picker as a bottom pane (architecture §4 Picker variant).
 * Enter or a click saves and switches the display as `/tui <display>` does,
 * then closes; Esc cancels with no change.
 */
export function TuiDisplayPane({
  payload,
  onClose,
}: PaneComponentProps<PaneKind.TuiDisplay>): ReactElement {
  const wiring = useContext(PickerPanesContext);
  const { t } = useTranslation();
  const current = payload?.current ?? TuiDisplay.Scrollback;
  const choose = (display: TuiDisplay) => {
    onClose();
    wiring?.onTuiDisplaySelect(display);
  };
  const { selectedIndex } = useMenuListSelection<TuiDisplay>({
    rows: DISPLAYS,
    rowKey: (display) => display,
    anchorKey: current,
    wrapAround: true,
    isActive: Boolean(wiring),
    onSelect: choose,
    onCancel: onClose,
  });

  if (!wiring) {
    return <Box />;
  }
  return (
    <MenuContainer title={t('common:settings.tuiDisplay')} paddingY={0}>
      {DISPLAYS.map((display, index) => {
        const isSelected = index === selectedIndex;
        const isCurrent = display === current;
        const fullscreen = display === TuiDisplay.Fullscreen;
        return (
          <MouseTargetBox
            key={display}
            onPress={() => {
              choose(display);
            }}
          >
            <Box>
              <Box width={2}>
                <Text color={isCurrent ? COLORS.primary : undefined}>
                  {isCurrent ? '●' : ' '}
                </Text>
              </Box>
              <Text
                bold={isSelected}
                color={isSelected ? COLORS.primary : undefined}
              >
                {formatTuiDisplay(display, t)}
              </Text>
            </Box>
            <Box marginLeft={2}>
              <Text color={COLORS.text.muted} wrap="truncate-end">
                {fullscreen
                  ? t('commands:slashMessages.tui.fullscreenDescription')
                  : t('commands:slashMessages.tui.scrollbackDescription')}
              </Text>
            </Box>
          </MouseTargetBox>
        );
      })}
    </MenuContainer>
  );
}
