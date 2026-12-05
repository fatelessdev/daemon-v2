import { Box, type DOMElement, Text } from 'ink';
import {
  type Dispatch,
  type ReactNode,
  type SetStateAction,
  useRef,
  useState,
} from 'react';

import { COLORS } from '@/components/chat/themedColors';
import { ReportRows } from '@/components/common/ReportRows';
import { ScrollableViewport } from '@/components/common/ScrollableViewport';
import type { HiddenRows } from '@/components/common/types';
import { FooterNoticeTone } from '@/components/enums';
import { useFullscreenMouse } from '@/components/fullscreen-chat/useFullscreenMouse';
import { MouseSelectionAreaKind } from '@/components/mouse/enums';
import type {
  MouseSelectionArea,
  MouseSelectionAreas,
} from '@/components/mouse/types';
import { MousePointerHover } from '@/components/mouse/useMouseHover';
import { MouseSelectionRedraw } from '@/components/mouse/useMouseSelection';
import type { FooterNotice } from '@/components/types';

interface FullscreenDetailScreenProps {
  width: number;
  height: number;
  /** What it shows, scrolled in the rows above the footer. */
  children: ReactNode;
  /** What stays at the bottom, such as the return hint. */
  footer: ReactNode;
  /** Shows a short notice in the footer, such as where a copy went, or hides it. */
  setNotice: Dispatch<SetStateAction<FooterNotice | undefined>>;
}

/**
 * A details screen in the fullscreen display, which has no terminal history
 * to print a long screen into: its content scrolls above `footer` with the
 * wheel, PgUp/PgDn and the arrows, a click on a link opens it, and a drag
 * selects text and copies it.
 */
export function FullscreenDetailScreen({
  width,
  height,
  children,
  footer,
  setNotice,
}: FullscreenDetailScreenProps) {
  const viewRef = useRef<DOMElement>(null);
  const [viewBoxRows, setViewBoxRows] = useState<number>();
  // The view's last row says how far it is scrolled.
  const viewRows = Math.max(1, (viewBoxRows ?? height) - 1);
  const [offset, setOffset] = useState(0);
  const [hiddenRows, setHiddenRows] = useState<HiddenRows>({
    above: 0,
    below: 0,
  });
  const maxOffset = hiddenRows.above + hiddenRows.below;
  const scrollBack = (rows: number) => {
    setOffset((current) =>
      Math.max(0, Math.min(maxOffset, Math.min(current, maxOffset) - rows))
    );
  };

  // Rows are keyed by their place in the content, so a selection follows
  // them as the view scrolls. The keys follow the offset this render draws:
  // the view reports `hiddenRows` a render later, and a held drag captures
  // the frame in between.
  const drawnAbove = Math.min(offset, maxOffset);
  const getDetailsArea = (): MouseSelectionArea => ({
    kind: MouseSelectionAreaKind.Details,
    left: 0,
    top: 0,
    width,
    rows: viewRows,
    rowKeys: Array.from({ length: viewRows }, (_, row) =>
      String(drawnAbove + row)
    ),
    keys: Array.from({ length: maxOffset + viewRows }, (_, row) => String(row)),
    scroll: scrollBack,
    rejoins: false,
    clippedAt: drawnAbove < maxOffset ? viewRows : undefined,
  });
  let detailsArea: MouseSelectionArea | undefined;
  const selectionAreas: MouseSelectionAreas = {
    at: (column, row) =>
      column >= 0 && column < width && row >= 0 && row < viewRows
        ? MouseSelectionAreaKind.Details
        : undefined,
    get: (kind) => {
      if (kind !== MouseSelectionAreaKind.Details) return undefined;
      detailsArea ??= getDetailsArea();
      return detailsArea;
    },
  };
  const mouse = useFullscreenMouse({
    areas: selectionAreas,
    onWheel: scrollBack,
    setNotice,
  });

  const position = [
    hiddenRows.above > 0 ? `↑ ${hiddenRows.above}` : null,
    hiddenRows.below > 0 ? `↓ ${hiddenRows.below}` : null,
  ]
    .filter(Boolean)
    .join(' ');

  return (
    <Box
      width={width}
      height={height}
      flexDirection="column"
      paintCells={mouse.paint}
    >
      <MousePointerHover hover={mouse.hover} />
      <MouseSelectionRedraw selection={mouse.selection} />
      <Box
        ref={viewRef}
        flexGrow={1}
        flexBasis={0}
        flexDirection="column"
        overflow="hidden"
      >
        <Box flexGrow={1} flexDirection="column">
          <ScrollableViewport
            height={viewRows}
            offsetState={[offset, setOffset]}
            onHiddenRowsChange={setHiddenRows}
          >
            {children}
          </ScrollableViewport>
        </Box>
        <Box height={1} flexShrink={0} justifyContent="flex-end">
          <Text color={COLORS.text.muted} wrap="truncate">
            {position}
          </Text>
        </Box>
      </Box>
      <ReportRows target={viewRef} onRows={setViewBoxRows} />
      <Box flexShrink={0} width="100%">
        {footer}
      </Box>
    </Box>
  );
}

/** A details screen's return hint, or the notice that replaces it for a while. */
export function FullscreenDetailHint({
  width,
  text,
  tone,
}: {
  width: number;
  text: string;
  tone: FooterNoticeTone;
}) {
  return (
    <Box flexShrink={0} width={width} justifyContent="center" paddingY={1}>
      <Text
        color={
          tone === FooterNoticeTone.Warning ? COLORS.warning : COLORS.text.muted
        }
        wrap="truncate"
      >
        {text}
      </Text>
    </Box>
  );
}
