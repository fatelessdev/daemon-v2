import { Box, Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import { ScrollableDetailView } from '@/components/common/ScrollableDetailView';
import type { InfoPaneKind } from '@/components/panes/types';
import { KeypressLayer } from '@/contexts/enums';
import { getI18n } from '@/i18n';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

interface InfoPaneProps {
  /** Heading rendered inside the border, above the scrollable body. */
  title: string;
  /** Pre-split body: each entry renders as exactly one (truncated) row. */
  lines: string[];
  width: number;
  /** Total rows the pane occupies (from PaneHost's height budget). */
  height: number;
  /** False on degraded terminals, where the footer hint row is dropped. */
  footerVisible: boolean;
  /** Whether the internal scroll keypress handler is wired. */
  isActive?: boolean;
}

const BORDER_ROWS = 2;
const TITLE_ROWS = 1;

/**
 * Shared frame for read-only info panes (§4 Info variant). The body is a flat
 * list of pre-formatted rows windowed by a fixed-height viewport, so the outer
 * geometry is a pure function of `height` (never of content) and a
 * loading-state row count can swap to a larger content row count without any
 * reflow (RENDER-011). Scroll keys are handled at the Overlay layer so a child
 * viewport wins them before PaneHost routes them to the pane.
 */
export function InfoPane({
  title,
  lines,
  width,
  height,
  footerVisible,
  isActive = true,
}: InfoPaneProps): ReactElement {
  const footerRows = footerVisible ? 1 : 0;
  const viewportRows = Math.max(
    1,
    height - BORDER_ROWS - TITLE_ROWS - footerRows
  );
  const overflowing = lines.length > viewportRows;
  const t = getI18n().t;
  const footerText = overflowing
    ? t('common:infoPane.scroll')
    : t('common:infoPane.close');

  return (
    <Box
      flexDirection="column"
      width={width}
      height={height}
      borderStyle="round"
      borderColor={COLORS.text.muted}
      paddingX={1}
    >
      <Text bold color={COLORS.text.primary}>
        {title}
      </Text>
      <ScrollableDetailView
        lines={lines.map((text) => ({ text }))}
        viewportHeight={viewportRows}
        isActive={isActive}
        layer={KeypressLayer.Overlay}
        wrap="truncate"
        preserveAnsi
      />
      {footerVisible ? (
        <Text color={COLORS.text.muted}>{footerText}</Text>
      ) : null}
    </Box>
  );
}

/**
 * Factory for the read-only "info" panes whose only job is to render a
 * `payload.lines` string list under a fixed title (e.g. /cost, /status, /help,
 * /bug, /settings-debug). Collapses that repeated payload read + <InfoPane/>
 * wiring into one definition. `resolveTitle` is invoked on render so i18n
 * titles pick up the active locale.
 */
export function makeLinesInfoPane(
  resolveTitle: () => string
): (props: PaneComponentProps<InfoPaneKind>) => ReactElement {
  return function LinesInfoPane({
    payload,
    width,
    height,
    footerVisible,
  }: PaneComponentProps<InfoPaneKind>): ReactElement {
    const { lines = [] } = payload ?? {};
    return (
      <InfoPane
        title={resolveTitle()}
        lines={lines}
        width={width}
        height={height}
        footerVisible={footerVisible}
      />
    );
  };
}
