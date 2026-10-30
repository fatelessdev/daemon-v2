import { Box } from 'ink';
import { useContext } from 'react';

import { LoopModal } from '@/components/LoopModal';
import { FlowPanesContext } from '@/components/panes/FlowPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The bare `/loop` scheduler as a bottom pane (architecture §4 Wizard/flow
 * variant). The scheduled-task list reloads while open (create/stop), so the
 * live lists + callbacks come from {@link FlowPanesContext}. `LoopModal` owns
 * its own keypress handler (Esc steps back through sub-views then cancels), so
 * the registry entry sets `ownsInput`. The PaneHost-computed `height` sizes the
 * scheduled-loop list so it windows within the budget instead of overflowing.
 */
export function LoopPane({
  width,
  height,
}: PaneComponentProps<PaneKind.Loop>): ReactElement {
  const wiring = useContext(FlowPanesContext);
  // /loop does not open the pane while a remote droid's folder is unknown.
  if (!wiring || wiring.loopSessionCwd === undefined) {
    return <Box />;
  }
  return (
    <LoopModal
      width={width}
      scheduledTasks={wiring.scheduledTasks}
      cronHistory={wiring.cronHistory}
      currentSessionId={wiring.loopSessionId}
      currentSessionCwd={wiring.loopSessionCwd}
      paneHeight={height}
      onCancel={wiring.onLoopCancel}
      onChanged={wiring.onLoopChanged}
      onCreated={wiring.onLoopCreated}
    />
  );
}
