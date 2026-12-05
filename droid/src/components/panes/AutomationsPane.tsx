import { Box } from 'ink';
import { useContext } from 'react';

import { AutomationsModal } from '@/components/AutomationsModal';
import { FlowPanesContext } from '@/components/panes/FlowPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/automations` local-automations manager as a bottom pane (architecture
 * §4 Wizard/flow variant). The automations list reloads while open, so the live
 * list + callbacks come from {@link FlowPanesContext}. `AutomationsModal` owns
 * its own keypress handler (Esc steps back through sub-views then cancels), so
 * the registry entry sets `ownsInput`. The PaneHost-computed `height` sizes the
 * internal lists so they honor the budget.
 */
export function AutomationsPane({
  width,
  height,
}: PaneComponentProps<PaneKind.Automations>): ReactElement {
  const wiring = useContext(FlowPanesContext);
  if (!wiring) {
    return <Box />;
  }
  return (
    <AutomationsModal
      width={width}
      automations={wiring.automations}
      sessionTimers={wiring.scheduledTasks}
      onTimersChanged={wiring.onLoopChanged}
      isLoading={wiring.automationsLoading}
      paneHeight={height}
      onCancel={wiring.onAutomationsCancel}
      onChanged={wiring.onAutomationsChanged}
      onOpenSession={wiring.onAutomationSessionSelect}
      machine={wiring.automationsMachine}
    />
  );
}
