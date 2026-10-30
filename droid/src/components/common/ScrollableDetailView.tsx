import { Box, Text } from 'ink';

import type { DetailLine } from '@/components/common/types';
import type { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { useScrollOffset } from '@/hooks/useScrollOffset';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';

import type { TextProps } from 'ink';

interface ScrollableDetailViewProps {
  lines: DetailLine[];
  viewportHeight: number;
  isActive?: boolean;
  /**
   * Keypress layer the scroll handler subscribes on. Left undefined by default
   * so useKeypressHandler applies its own default; InfoPane passes Overlay so a
   * child viewport wins scroll keys before PaneHost routes them to the pane.
   */
  layer?: KeypressLayer;
  /**
   * Ink wrap mode for each row. Defaults to Ink's 'wrap'; InfoPane passes
   * 'truncate' so every source line stays exactly one row (its height budget
   * counts one row per line).
   */
  wrap?: TextProps['wrap'];
  /**
   * Keep SGR color sequences so pre-styled ANSI content (e.g. /cost, /stats
   * rendered with chalk) keeps its colors. Every other escape sequence (OSC
   * clipboard/title/hyperlink, cursor/screen CSI, ...) and corrupting control
   * byte is always stripped. Off by default so untrusted preview content
   * (skills/droids) is fully de-ANSI'd.
   */
  preserveAnsi?: boolean;
}

/**
 * Renders a list of pre-wrapped styled lines inside a fixed-height viewport
 * with arrow/page key scrolling. Used for read-only detail panes (e.g. the
 * skills/droids preview) where content can exceed the visible area but the
 * terminal's native scrollback is unreachable while Ink owns stdin.
 *
 * The parent is expected to remount this component when the underlying
 * source object changes (e.g. by passing a stable `key`) so the scroll
 * offset resets to the top automatically.
 */
export function ScrollableDetailView({
  lines,
  viewportHeight,
  isActive = true,
  layer,
  wrap,
  preserveAnsi = false,
}: ScrollableDetailViewProps) {
  const safeViewport = Math.max(1, viewportHeight);
  const maxOffset = Math.max(0, lines.length - safeViewport);

  const { clampedOffset, handleScrollKey } = useScrollOffset({
    maxOffset,
    pageSize: safeViewport,
  });

  useKeypressHandler(handleScrollKey, {
    isActive,
    layer,
  });

  const startIndex = clampedOffset;
  const visible = lines.slice(startIndex, startIndex + safeViewport);

  return (
    <Box flexDirection="column" height={safeViewport}>
      {visible.map((line, i) => {
        const text = sanitizeTerminalDisplayText(line.text, {
          stripSgr: !preserveAnsi,
        });
        return (
          <Text
            key={`detail-line-${startIndex + i}`}
            color={line.color}
            bold={line.bold}
            wrap={wrap}
          >
            {text.length === 0 ? ' ' : text}
          </Text>
        );
      })}
    </Box>
  );
}
