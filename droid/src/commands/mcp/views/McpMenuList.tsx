import { Box, Text } from 'ink';

import type { McpMenuListProps } from '@/commands/mcp/views/types';
import { COLORS } from '@/components/chat/themedColors';
import {
  getBudgetedVisibleRowCount,
  getWindowedListSlice,
} from '@/components/common/getWindowedListSlice';
import { MenuContainer } from '@/components/common/MenuContainer';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';

const DEFAULT_VISIBLE_COUNT = 10;

// Rows the MenuContainer frame consumes outside the content box (margin +
// border, title header, help line): marginTop, top border, title, header
// marginBottom, bottom border, help line.
const MCP_MENU_OUTER_CHROME_ROWS = 6;
const MIN_MCP_MENU_ROWS = 3;

export function McpMenuList({
  title,
  helpText,
  helpRight,
  items,
  selectedIndex,
  visibleCount = DEFAULT_VISIBLE_COUNT,
  children,
  footer,
  minContentHeight,
  paneHeight,
  reservedContentRows = 0,
}: McpMenuListProps) {
  const { width: terminalWidth } = useTerminalDimensions();
  const budgetedVisibleCount = getBudgetedVisibleRowCount({
    paneHeight,
    chromeRows: MCP_MENU_OUTER_CHROME_ROWS + reservedContentRows,
    fallbackRows: visibleCount,
    minRows: MIN_MCP_MENU_ROWS,
  });
  const resolvedMinContentHeight =
    paneHeight !== undefined
      ? Math.max(MIN_MCP_MENU_ROWS, paneHeight - MCP_MENU_OUTER_CHROME_ROWS)
      : minContentHeight;
  const clampedSelectedIndex =
    items.length > 0
      ? Math.max(0, Math.min(selectedIndex, items.length - 1))
      : 0;
  const { windowStart, visibleItems } = getWindowedListSlice({
    items,
    selectedIndex,
    visibleCount: budgetedVisibleCount,
    anchorRow: 3,
  });

  const pagination =
    items.length > budgetedVisibleCount
      ? {
          current: windowStart,
          total: items.length,
          visibleCount: visibleItems.length,
        }
      : undefined;

  return (
    <MenuContainer
      title={title}
      titleBold={false}
      width={terminalWidth}
      helpText={helpText}
      helpRight={helpRight}
      showDefaultHelp={false}
      pagination={pagination}
      minContentHeight={resolvedMinContentHeight}
    >
      {children}
      <Box flexDirection="column">
        {visibleItems.map((item, index) => {
          const globalIndex = windowStart + index;
          const isSelected = globalIndex === clampedSelectedIndex;
          const labelColor = isSelected
            ? COLORS.text.primary
            : item.dimmed
              ? COLORS.text.muted
              : (item.labelColor ?? COLORS.text.muted);
          const suffixColor = isSelected
            ? COLORS.text.primary
            : item.dimmed
              ? COLORS.text.muted
              : (item.suffixColor ?? COLORS.text.secondary);

          return (
            // One item must render as exactly one physical row: the window is
            // counted in items, so any extra row here overflows the pane
            // budget and swallows a row mid-list (spacing belongs in explicit
            // one-row items, not margins). The clamp enforces the contract
            // even when an overlong label would otherwise wrap.
            // Only the suffix may shrink: a shrinking gutter shifts long rows
            // left of their neighbors.
            <Box key={item.key} height={1} overflow="hidden">
              <Box width={2} flexShrink={0}>
                <Text> </Text>
              </Box>
              <Box flexShrink={0}>
                <Text bold={isSelected} color={labelColor}>
                  {item.label}
                </Text>
              </Box>
              {item.suffix ? (
                <Text bold={isSelected} color={suffixColor} wrap="truncate-end">
                  {item.suffix}
                </Text>
              ) : null}
            </Box>
          );
        })}
      </Box>
      {footer}
    </MenuContainer>
  );
}
