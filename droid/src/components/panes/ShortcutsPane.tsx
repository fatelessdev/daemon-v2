import { Box, Text } from 'ink';

import { COLORS } from '@/components/chat/themedColors';
import { ScrollableViewport } from '@/components/common/ScrollableViewport';
import { HelpPopup } from '@/components/HelpPopup';
import { KeypressLayer } from '@/contexts/enums';
import { getI18n } from '@/i18n';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `?` keyboard-shortcuts cheatsheet. Renders the rich `HelpPopup` (bordered
 * sections with orange-accented keys, the getting-started guide, and the
 * Modes/Autonomy boxes; two columns on wide terminals, stacked when narrow)
 * inside a bounded, scrollable viewport so all of it is reachable within the
 * pane's height budget. The viewport owns arrow/page/home/end at the Overlay
 * layer so it wins those keys before `PaneHost` swallows them; Esc is left for
 * `PaneHost` to close the pane.
 */
export function ShortcutsPane({
  payload,
  width,
  height,
  footerVisible,
}: PaneComponentProps<PaneKind.Shortcuts>): ReactElement {
  const { interactionMode, autonomyLevel } = payload ?? {};

  const footerRows = footerVisible ? 1 : 0;
  const viewportHeight = Math.max(2, height - footerRows);
  const t = getI18n().t;

  return (
    <Box flexDirection="column" width={width} height={height}>
      <ScrollableViewport
        height={viewportHeight}
        layer={KeypressLayer.Overlay}
        isActive
      >
        <HelpPopup
          interactionMode={interactionMode}
          autonomyLevel={autonomyLevel}
          width={width}
        />
      </ScrollableViewport>
      {footerVisible ? (
        <Text color={COLORS.text.muted}>{t('common:infoPane.scroll')}</Text>
      ) : null}
    </Box>
  );
}
