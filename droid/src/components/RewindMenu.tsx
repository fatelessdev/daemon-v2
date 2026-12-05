import { Box, Text } from 'ink';
import { useEffect, useMemo, useState } from 'react';
import { useTranslation } from 'react-i18next';

import { PromptTokenText } from '@/components/chat/promptTokenHighlight';
import { COLORS } from '@/components/chat/themedColors';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import type { RewindMenuProps } from '@/components/types';
import { REWIND_CHROME_ROWS, REWIND_VISIBLE_ROWS } from '@/panes/constants';

export function RewindMenu({
  options,
  onSelect,
  onCancel,
  paneHeight,
}: RewindMenuProps) {
  const { t } = useTranslation();
  const [windowStart, setWindowStart] = useState(0);

  // Derive the visible window from the pane-height budget (glitch fix): a
  // clamped budget must shrink the list, not overflow the frame. Falls back to
  // the fixed window when no budget is threaded in.
  const visibleCount =
    paneHeight === undefined
      ? REWIND_VISIBLE_ROWS
      : Math.max(
          1,
          Math.min(REWIND_VISIBLE_ROWS, paneHeight - REWIND_CHROME_ROWS)
        );

  const { selectedIndex } = useMenuListSelection({
    rows: options,
    rowKey: (option) => option.messageId,
    anchorKey: options[0]?.messageId ?? null,
    wrapAround: true,
    onSelect: (option) => {
      if (options.length > 0) {
        onSelect(option);
      }
    },
    onCancel,
  });

  useEffect(() => {
    if (selectedIndex < windowStart) {
      setWindowStart(selectedIndex);
    } else if (selectedIndex >= windowStart + visibleCount) {
      setWindowStart(selectedIndex - visibleCount + 1);
    }
  }, [selectedIndex, windowStart, visibleCount]);

  const visibleSlice = useMemo(() => {
    const end = Math.min(windowStart + visibleCount, options.length);
    return options.slice(windowStart, end);
  }, [options, windowStart, visibleCount]);

  if (options.length === 0) {
    return (
      <MenuContainer title={t('common:rewindMenu.title')}>
        <Text color={COLORS.warning}>{t('common:rewindMenu.noMessages')}</Text>
      </MenuContainer>
    );
  }

  const startDisplay = options.length === 0 ? 0 : windowStart + 1;
  const endDisplay = Math.min(windowStart + visibleCount, options.length);

  return (
    <MenuContainer
      title={t('common:rewindMenu.title')}
      helpText={t('common:rewindMenu.helpText', {
        start: startDisplay,
        end: endDisplay,
        total: options.length,
      })}
      showDefaultHelp={false}
    >
      <Box marginTop={1} marginBottom={1} flexDirection="row">
        <Box width={6}>
          <Text color={COLORS.text.muted}>
            {t('common:rewindMenu.columnNumber')}
          </Text>
        </Box>
        <Text color={COLORS.text.muted}>
          {t('common:rewindMenu.columnPreview')}
        </Text>
      </Box>
      {visibleSlice.map((option, index) => {
        const globalIndex = windowStart + index;
        const isSelected = globalIndex === selectedIndex;
        const color = isSelected ? COLORS.primary : undefined;

        return (
          <Box key={option.messageId} flexDirection="row">
            <Box width={6}>
              <Text color={color}>{isSelected ? '> ' : '  '}</Text>
              <Text color={color}>{option.historyIndex + 1}</Text>
            </Box>
            <Text color={color} wrap="truncate">
              {' '}
              {isSelected ? (
                option.preview
              ) : (
                <PromptTokenText text={option.preview} />
              )}
            </Text>
          </Box>
        );
      })}
    </MenuContainer>
  );
}
