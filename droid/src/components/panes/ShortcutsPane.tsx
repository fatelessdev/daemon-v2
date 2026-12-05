import { Box, Text, measureElement, type DOMElement } from 'ink';
import { useContext, useLayoutEffect, useRef } from 'react';

import { COLORS } from '@/components/chat/themedColors';
import { ScrollableViewport } from '@/components/common/ScrollableViewport';
import { HelpPopup } from '@/components/HelpPopup';
import { KeypressLayer } from '@/contexts/enums';
import { useKeypressHandler } from '@/hooks/useKeypressHandler';
import { getI18n } from '@/i18n';
import { matchKeyboardChord } from '@/keyboard/keyboardChords';
import { plainChar } from '@/keyboard/keyEventMatcher';
import { PaneCloseReason, PaneKind } from '@/panes/enums';
import { PaneContentReportContext } from '@/panes/PaneContentReportContext';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `?` keyboard-shortcuts cheatsheet. Renders the rich `HelpPopup` (bordered
 * sections with orange-accented keys, the getting-started guide, and the
 * Modes/Autonomy boxes; two columns on wide terminals, stacked when narrow)
 * inside a bounded, scrollable viewport so all of it is reachable within the
 * pane's height budget. The viewport owns arrow/page/home/end at the Overlay
 * layer so it wins those keys before `PaneHost` swallows them; Esc is left for
 * `PaneHost` to close the pane. `?` and Ctrl+/, which open it, close it too.
 * It reports its natural rows, so a modal frame fits them.
 */
export function ShortcutsPane({
  payload,
  width,
  height,
  footerVisible,
  onClose,
}: PaneComponentProps<PaneKind.Shortcuts>): ReactElement {
  const {
    interactionMode,
    autonomyLevel,
    canStashDraft,
    ctrlO,
    transcriptKeys,
    workstreamControl,
  } = payload ?? {};

  const footerRows = footerVisible ? 1 : 0;
  const viewportHeight = Math.max(2, height - footerRows);
  const t = getI18n().t;

  useKeypressHandler(
    (event) => {
      if (
        plainChar(event) !== '?' &&
        !matchKeyboardChord(event, 'ctrl-slash')
      ) {
        return false;
      }
      onClose(PaneCloseReason.User);
      return true;
    },
    { layer: KeypressLayer.Overlay }
  );

  const report = useContext(PaneContentReportContext);
  const contentRef = useRef<DOMElement | null>(null);
  useLayoutEffect(() => {
    const node = contentRef.current;
    report?.(node ? measureElement(node).height + footerRows : undefined);
  });

  return (
    <Box flexDirection="column" width={width} height={height}>
      <ScrollableViewport
        height={viewportHeight}
        layer={KeypressLayer.Overlay}
        isActive
        wheel
      >
        <Box ref={contentRef} flexDirection="column" flexShrink={0}>
          <HelpPopup
            interactionMode={interactionMode}
            autonomyLevel={autonomyLevel}
            width={width}
            canStashDraft={canStashDraft}
            ctrlO={ctrlO}
            transcriptKeys={transcriptKeys}
            workstreamControl={workstreamControl}
          />
        </Box>
      </ScrollableViewport>
      {footerVisible ? (
        <Text color={COLORS.text.muted}>{t('common:helpPopup.scroll')}</Text>
      ) : null}
    </Box>
  );
}
