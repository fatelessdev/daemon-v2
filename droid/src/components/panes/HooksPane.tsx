import { Box } from 'ink';
import { useContext } from 'react';

import { HooksOverlay } from '@/components/hooks/HooksOverlay';
import { ManagerPanesContext } from '@/components/panes/ManagerPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/hooks` manager as a tall manager bottom pane (architecture §4 Manager
 * variant). Driven by the `useHooksManager` hook controller (owns flow/scope +
 * Esc) from {@link ManagerPanesContext}; the host mirrors `show` onto pane
 * open/close via effect-sync. Hook toggles apply in-pane.
 */
export function HooksPane({
  width,
  height,
}: PaneComponentProps<PaneKind.Hooks>): ReactElement {
  const wiring = useContext(ManagerPanesContext);
  if (!wiring) {
    return <Box />;
  }
  return (
    <HooksOverlay
      width={width}
      paneHeight={height}
      controller={wiring.hooksManager}
      addEphemeralSystemMessage={wiring.addEphemeralSystemMessage}
      onTranscriptRenderChanged={wiring.onSettingsTranscriptRenderChanged}
    />
  );
}
