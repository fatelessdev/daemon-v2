import { Box } from 'ink';
import { useContext } from 'react';

import { DroidsOverlay } from '@/components/droids/DroidsOverlay';
import { ManagerPanesContext } from '@/components/panes/ManagerPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/droids` manager as a tall manager bottom pane (architecture §4 Manager
 * variant). The overlay is driven by the `useDroidsMenu` hook controller (which
 * owns its flow/sub-view + Esc), surfaced via {@link ManagerPanesContext}; the
 * host mirrors the controller's `show` onto pane open/close via effect-sync.
 */
export function DroidsPane({
  width,
  height,
}: PaneComponentProps<PaneKind.Droids>): ReactElement {
  const wiring = useContext(ManagerPanesContext);
  if (!wiring) {
    return <Box />;
  }
  return (
    <DroidsOverlay
      width={width}
      paneHeight={height}
      controller={wiring.droidsMenu}
    />
  );
}
