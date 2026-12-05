import { Box, Text } from 'ink';
import { useState } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { MouseTargetBox } from '@/components/common/MouseTargetBox';
import type { SelectableListProps } from '@/components/types';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';

const DEFAULT_VISIBLE_COUNT = 6;

export function SelectableList({
  items,
  selectedIndex,
  helpText,
  width,
  minWidth = 78,
  marginTop = 1,
  fullWidth = false,
  children,
  minVisibleCount,
  visibleCount,
  noBorder = false,
  truncateItems = false,
  anchorRow = 3,
  onItemPress,
  onItemHover,
}: SelectableListProps) {
  const { t } = useTranslation();
  const { width: terminalWidth } = useTerminalDimensions();
  const resolvedWidth = fullWidth
    ? terminalWidth
    : width
      ? Math.min(width, terminalWidth)
      : undefined;
  const resolvedMinWidth = Math.min(minWidth, resolvedWidth ?? terminalWidth);
  const effectiveVisibleCount = visibleCount ?? DEFAULT_VISIBLE_COUNT;

  // A row a hovering pointer picked, and the window it was picked in. It
  // lasts while that row stays selected: once a key or a filter moves the
  // selection off it, coming back re-anchors as any key move does.
  const [hoverPick, setHoverPick] = useState<{
    index: number;
    value: string | number;
    windowStart: number;
  }>();
  const held =
    hoverPick?.index === selectedIndex &&
    hoverPick.value === items[selectedIndex]?.value
      ? hoverPick
      : undefined;
  if (hoverPick && !held) setHoverPick(undefined);

  // Compute windowStart synchronously during render (no useEffect)
  // to avoid a flash where the selection appears on the wrong row.
  const computeWindowStart = () => {
    if (selectedIndex < 0 || selectedIndex >= items.length) return 0;
    const maxStart = Math.max(0, items.length - effectiveVisibleCount);
    // Re-anchoring on a hovered row would slide another row under the
    // pointer, which it would then pick, scrolling the list on its own.
    if (
      held &&
      held.windowStart <= Math.min(selectedIndex, maxStart) &&
      selectedIndex < held.windowStart + effectiveVisibleCount
    ) {
      return held.windowStart;
    }
    const idealStart = selectedIndex - anchorRow;
    return Math.max(0, Math.min(idealStart, maxStart));
  };
  const windowStart = computeWindowStart();

  // Calculate visible slice
  const visibleSlice = items.slice(
    windowStart,
    windowStart + effectiveVisibleCount
  );
  const showPagination = items.length > effectiveVisibleCount;

  return (
    <Box
      flexDirection="column"
      width={resolvedWidth}
      minWidth={resolvedMinWidth}
      marginTop={marginTop}
    >
      <Box
        borderStyle={noBorder ? undefined : 'round'}
        borderColor={noBorder ? undefined : COLORS.border}
        paddingX={noBorder ? 0 : 1}
        marginLeft={noBorder ? 2 : 0}
      >
        <Box flexDirection="column">
          {children}
          {visibleSlice.map((item, index) => {
            const globalIndex = windowStart + index;
            const isSelected = globalIndex === selectedIndex;
            const getColor = (overrideDefault?: string) => {
              if (isSelected) {
                return item.selectedColor ?? COLORS.primary;
              }
              if (item.dimmed) {
                return COLORS.text.muted;
              }
              return overrideDefault ?? item.defaultColor;
            };
            const row = (
              <Text
                key={`item-${item.value}`}
                bold={isSelected}
                wrap={truncateItems ? 'truncate-end' : 'wrap'}
              >
                <Text color={getColor()}>
                  {isSelected ? (item.selectedPrefix ?? '> ') : '  '}
                </Text>
                {/* Use structured fileDisplay if available, otherwise fall back to label parsing */}
                {item.fileDisplay ? (
                  <>
                    {/* Filename part - use selected color or default */}
                    <Text color={getColor()}>{item.fileDisplay.filename}</Text>
                    {/* Path part if present */}
                    {item.fileDisplay.path && (
                      <>
                        {/* Separator */}
                        <Text color={getColor(COLORS.text.muted)}>{'  '}</Text>
                        {/* Path - use muted color when not selected */}
                        <Text color={getColor(COLORS.text.muted)}>
                          {item.fileDisplay.path}
                        </Text>
                      </>
                    )}
                  </>
                ) : item.label.includes('  ') ? (
                  <>
                    {/* Legacy: Filename part - use selected color or default */}
                    <Text color={getColor()}>
                      {item.label.substring(0, item.label.indexOf('  '))}
                    </Text>
                    {/* Separator */}
                    <Text color={getColor(COLORS.text.muted)}>{'  '}</Text>
                    {/* Path part - use muted color when not selected */}
                    <Text color={getColor(COLORS.text.muted)}>
                      {item.label.substring(item.label.indexOf('  ') + 2)}
                    </Text>
                  </>
                ) : (
                  /* No path separator - render label normally */
                  <Text color={getColor()}>{item.label}</Text>
                )}
                {/* Suffix if any */}
                <Text color={getColor(item.suffixColor)}>
                  {item.suffix || ''}
                </Text>
              </Text>
            );
            return onItemPress ? (
              <MouseTargetBox
                key={`item-${item.value}`}
                onPress={() => {
                  onItemPress(globalIndex);
                }}
                onHover={
                  onItemHover &&
                  (() => {
                    setHoverPick({
                      index: globalIndex,
                      value: item.value,
                      windowStart,
                    });
                    onItemHover(globalIndex);
                  })
                }
              >
                {row}
              </MouseTargetBox>
            ) : (
              row
            );
          })}
          {minVisibleCount &&
            visibleSlice.length < minVisibleCount &&
            Array.from(
              { length: minVisibleCount - visibleSlice.length },
              (_, i) => <Text key={`pad-${i}`}> </Text>
            )}
        </Box>
      </Box>
      {helpText && (
        <Box marginLeft={3}>
          <Text color={COLORS.text.muted}>
            {helpText}
            {showPagination &&
              ` • ${t('common:selectableList.showing', { start: windowStart + 1, end: Math.min(windowStart + effectiveVisibleCount, items.length), total: items.length })}`}
          </Text>
        </Box>
      )}
    </Box>
  );
}
