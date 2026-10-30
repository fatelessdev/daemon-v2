import { Box } from 'ink';
import { useContext } from 'react';

import { ManagerPanesContext } from '@/components/panes/ManagerPanesContext';
import { PluginOverlay } from '@/components/plugin/PluginOverlay';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/plugins` manager as a tall manager bottom pane (architecture §4 Manager
 * variant). Driven by the `usePluginMenu` hook controller (owns tab/flow +
 * Esc) from {@link ManagerPanesContext}; the host mirrors `show` onto pane
 * open/close via effect-sync.
 */
export function PluginsPane({
  width,
  height,
}: PaneComponentProps<PaneKind.Plugins>): ReactElement {
  const wiring = useContext(ManagerPanesContext);
  if (!wiring) {
    return <Box />;
  }
  return (
    <PluginOverlay
      width={width}
      paneHeight={height}
      controller={wiring.pluginMenu}
      remoteSessionId={wiring.remoteSessionId}
    />
  );
}
