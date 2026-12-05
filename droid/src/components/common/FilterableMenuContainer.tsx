import { Box, Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import {
  getMenuContentWidth,
  MenuContainer,
} from '@/components/common/MenuContainer';
import { TabHeader } from '@/components/common/TabHeader';
import { TextInput } from '@/components/common/TextInput';
import type { CharacterKeyEvent } from '@/keyboard/types';
import { getWrappedTextRowCount } from '@/utils/displayWidth';

import type { ReactNode } from 'react';

interface FilterableMenuTab<T extends string> {
  id: T;
  label: string;
  color?: string;
}

interface FilterableMenuContainerProps<T extends string> {
  title: string;
  children: ReactNode;
  helpText?: string;
  searchValue: string;
  onSearchChange: (value: string) => void;
  searchPlaceholder: string;
  /** Optional muted description rendered between the title and the search input. */
  description?: string;
  width?: number;
  marginTop?: number;
  titleBold?: boolean;
  tabs?: FilterableMenuTab<T>[];
  activeTab?: T;
  headerRight?: ReactNode;
  hideHeaderWhenSearching?: boolean;
  minContentHeight?: number;
  searchFocused?: boolean;
  /** Rows the search input may wrap to; needs `width` to take effect. */
  searchMaxVisibleRows?: number;
  shouldIgnoreSearchInput?: (event: CharacterKeyEvent) => boolean;
}

/**
 * The rows the menu lays out around its children, with the default top
 * margin, no tabs or header and a one-row search: the margin and border, the
 * title and description each with a row under it, the search with one, and
 * the help line.
 */
export function getFilterableMenuFrameRows({
  title,
  description,
  helpText,
  width,
}: Pick<
  FilterableMenuContainerProps<string>,
  'title' | 'description' | 'helpText' | 'width'
>): number {
  const textRows = (text: string) =>
    width === undefined
      ? 1
      : getWrappedTextRowCount(text, getMenuContentWidth(width));
  return (
    1 +
    2 +
    (title ? textRows(title) + 1 : 0) +
    (description ? textRows(description) + 1 : 0) +
    2 +
    (helpText ? 1 : 0)
  );
}

export function FilterableMenuContainer<T extends string>({
  title,
  children,
  helpText,
  searchValue,
  onSearchChange,
  searchPlaceholder,
  description,
  width,
  marginTop,
  titleBold = false,
  tabs,
  activeTab,
  headerRight,
  hideHeaderWhenSearching = false,
  minContentHeight,
  searchFocused = true,
  searchMaxVisibleRows,
  shouldIgnoreSearchInput,
}: FilterableMenuContainerProps<T>) {
  const isSearching = searchValue.trim().length > 0;
  const resolvedHeaderTabs =
    hideHeaderWhenSearching && isSearching ? undefined : tabs && activeTab ? (
      <TabHeader tabs={tabs} activeTab={activeTab} />
    ) : undefined;
  const resolvedHeaderRight = resolvedHeaderTabs ? undefined : headerRight;

  return (
    <MenuContainer
      title={title}
      titleBold={titleBold}
      width={width}
      marginTop={marginTop}
      headerRight={resolvedHeaderRight}
      headerTabs={resolvedHeaderTabs}
      helpText={helpText}
      minContentHeight={minContentHeight}
      showDefaultHelp={false}
    >
      {description && (
        <Box marginBottom={1}>
          <Text color={COLORS.text.muted}>{description}</Text>
        </Box>
      )}
      <Box marginBottom={1}>
        <TextInput
          key={searchFocused ? 'search-focused' : 'search-blurred'}
          value={searchValue}
          onChange={onSearchChange}
          placeholder={searchPlaceholder}
          focus={searchFocused}
          width={
            searchMaxVisibleRows === undefined || width === undefined
              ? undefined
              : getMenuContentWidth(width)
          }
          maxVisibleRows={searchMaxVisibleRows}
          shouldIgnoreInput={shouldIgnoreSearchInput}
        />
      </Box>
      {children}
    </MenuContainer>
  );
}
