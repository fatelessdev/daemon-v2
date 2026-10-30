import { Box, Text } from 'ink';
import { ReactNode } from 'react';
import { useTranslation } from 'react-i18next';

import { COLORS } from '@/components/chat/themedColors';
import { StyledHelpText } from '@/components/common/StyledHelpText';
import { useTerminalDimensions } from '@/hooks/useTerminalDimensions';
import { displayWidth, truncateEndByDisplayWidth } from '@/utils/displayWidth';

interface MenuPagination {
  current: number;
  total: number;
  visibleCount: number;
}

interface MenuContainerProps {
  title?: string;
  titleBold?: boolean;
  titleColor?: string;
  children: ReactNode;
  helpText?: string;
  helpRight?: string;
  showDefaultHelp?: boolean;
  width?: number;
  minWidth?: number;
  marginTop?: number;
  paddingX?: number;
  paddingY?: number;
  pagination?: MenuPagination;
  headerRight?: ReactNode;
  headerTabs?: ReactNode;
  minContentHeight?: number;
}

const MENU_BORDER_WIDTH = 1;
const MENU_PADDING_X = 1;

/** Inner width available to children of a default-padded MenuContainer. */
export function getMenuContentWidth(menuWidth: number): number {
  return Math.max(1, menuWidth - 2 * (MENU_BORDER_WIDTH + MENU_PADDING_X));
}

/**
 * Standardized wrapper for CLI menu components.
 */
export function MenuContainer({
  title,
  titleBold = true,
  titleColor,
  children,
  helpText,
  helpRight,
  showDefaultHelp = true,
  width,
  minWidth = 78,
  marginTop = 1,
  paddingX = MENU_PADDING_X,
  paddingY = 0,
  pagination,
  headerRight,
  headerTabs,
  minContentHeight,
}: MenuContainerProps) {
  const { t } = useTranslation();
  const { width: terminalWidth } = useTerminalDimensions();

  const resolvedWidth =
    width && width > terminalWidth ? terminalWidth - 2 : width;

  const resolvedMinWidth = minWidth
    ? Math.min(minWidth, resolvedWidth ?? terminalWidth - 2)
    : undefined;

  const finalHelpText =
    helpText ??
    (showDefaultHelp ? t('common:menuContainer.defaultHelpText') : undefined);

  const paginationText = pagination
    ? t('common:menuContainer.paginationInfo', {
        start: pagination.current + 1,
        end: Math.min(
          pagination.current + pagination.visibleCount,
          pagination.total
        ),
        total: pagination.total,
      })
    : undefined;

  // The footer budgets ONE row (see the frame below). Reserve the right-hand
  // cells — pagination and helpRight — and truncate the help text into what
  // remains, so an over-long help line loses its own tail instead of pushing
  // "Showing X-Y of N" or helpRight past the clamp (localized help strings
  // reach this at widths the English copy clears).
  const footerWidth = (resolvedWidth ?? terminalWidth) - 4;
  const reservedWidth =
    (paginationText ? displayWidth(paginationText) + 3 : 0) +
    (helpRight ? displayWidth(helpRight) + 1 : 0);
  const clampedHelpText = finalHelpText
    ? truncateEndByDisplayWidth(
        finalHelpText,
        Math.max(0, footerWidth - reservedWidth)
      )
    : undefined;

  return (
    <Box flexDirection="column" marginTop={marginTop}>
      <Box
        borderStyle="round"
        borderColor={COLORS.border}
        paddingX={paddingX}
        paddingY={paddingY}
        width={resolvedWidth}
        minWidth={resolvedMinWidth}
      >
        <Box flexDirection="column" width="100%">
          {/* Header with optional tabs below title */}
          {(title || headerRight || headerTabs) && (
            <Box flexDirection="column" marginBottom={1}>
              {title && (
                <Text
                  bold={titleBold}
                  color={titleColor ?? COLORS.text.menuTitle}
                >
                  {title}
                </Text>
              )}
              {headerTabs && <Box marginTop={title ? 1 : 0}>{headerTabs}</Box>}
              {headerRight && (
                <Box marginTop={title || headerTabs ? 1 : 0}>{headerRight}</Box>
              )}
            </Box>
          )}

          {/* Main menu content */}
          <Box flexDirection="column" minHeight={minContentHeight}>
            {children}
          </Box>
        </Box>
      </Box>

      {/* Help text + pagination info below the menu. Every menu budgets this
          footer as ONE row in its chrome accounting, so the frame enforces
          that contract structurally: an over-long help line is clipped rather
          than wrapping and silently growing the dialog past its pane budget. */}
      {(finalHelpText || pagination || helpRight) && (
        <Box
          marginLeft={2}
          marginTop={0}
          justifyContent="space-between"
          width={(resolvedWidth ?? terminalWidth) - 4}
          height={1}
          overflow="hidden"
        >
          <Box>
            {clampedHelpText && <StyledHelpText text={clampedHelpText} />}
            {paginationText && (
              <Text color={COLORS.text.muted}>
                {clampedHelpText && ' • '}
                {paginationText}
              </Text>
            )}
          </Box>
          {helpRight && <Text color={COLORS.text.helpLabel}>{helpRight}</Text>}
        </Box>
      )}
    </Box>
  );
}
