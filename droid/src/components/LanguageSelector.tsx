import { Box, Text } from 'ink';

import {
  NATIVE_LOCALE_NAMES,
  SUPPORTED_LOCALES,
  type SupportedLocale,
} from '@factory/i18n';

import { COLORS } from '@/components/chat/themedColors';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useMenuListSelection } from '@/components/common/menuListSelection';
import { getI18n } from '@/i18n';
import { LANGUAGE_CHROME_ROWS } from '@/panes/constants';
import { getThemeEngine } from '@/theme/ThemeEngine';

import type { ReactElement } from 'react';

interface LanguageSelectorProps {
  onSelect: (locale: SupportedLocale) => void;
  onCancel: () => void;
  /**
   * Effective pane height budget from PaneHost. When provided, the locale list
   * is windowed against it so a short terminal never overflows the pane box;
   * omitted (rendered outside a pane) it shows the full, static list.
   */
  paneHeight?: number;
}

/** The /language picker: a bounded list of the CLI's supported locales. */
export function LanguageSelector({
  onSelect,
  onCancel,
  paneHeight,
}: LanguageSelectorProps): ReactElement {
  const accentColor = getThemeEngine().getColors().primary;
  const currentLocale = getI18n().language;

  const items = [...SUPPORTED_LOCALES];
  const currentIndex = items.findIndex(
    (locale) => locale === currentLocale || currentLocale.startsWith(locale)
  );
  const initialIndex = currentIndex >= 0 ? currentIndex : 0;

  const { selectedIndex } = useMenuListSelection<SupportedLocale>({
    rows: items,
    rowKey: (locale) => locale,
    anchorKey: items[initialIndex] ?? null,
    wrapAround: true,
    onSelect,
    onCancel,
  });

  // Window the (small, static) locale list to the pane's height budget so it
  // never overflows its box on very short terminals; falls back to the full
  // list when no budget is threaded in.
  const visibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows: LANGUAGE_CHROME_ROWS,
    fallbackRows: items.length,
    minRows: 1,
  });
  const { windowStart, visibleItems } = getWindowedListSlice({
    items,
    selectedIndex,
    visibleCount,
    anchorRow: Math.max(0, visibleCount - 1),
  });

  return (
    <MenuContainer title="Language" paddingY={0} helpText="Esc cancel">
      {visibleItems.map((locale, i) => {
        const index = windowStart + i;
        const isSelected = index === selectedIndex;
        const isCurrent = index === initialIndex;
        return (
          <Box key={locale} marginBottom={0}>
            <Box width={2}>
              <Text color={isCurrent ? accentColor : undefined}>
                {isCurrent ? '●' : ' '}
              </Text>
            </Box>
            <Text
              bold={isSelected}
              color={isSelected ? accentColor : undefined}
            >
              {NATIVE_LOCALE_NAMES[locale]}
            </Text>
            <Text color={COLORS.text.muted}> {locale}</Text>
          </Box>
        );
      })}
    </MenuContainer>
  );
}
