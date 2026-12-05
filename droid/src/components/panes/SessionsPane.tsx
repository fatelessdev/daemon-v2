import { Box } from 'ink';
import { useContext } from 'react';

import { ManagerPanesContext } from '@/components/panes/ManagerPanesContext';
import { SessionList } from '@/components/SessionList';
import { useMachineEntries } from '@/hooks/useDroidsView';
import { useMissionAgentLabels } from '@/hooks/useMissionAgentLabels';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The `/sessions` list as a tall manager bottom pane (architecture §4 Manager
 * variant). The session list mutates while open (archive/rename reload it), so
 * the live data + apply callbacks come from {@link ManagerPanesContext}; the
 * host mirrors open/close via effect-sync and `SessionList` owns its own search
 * filtering and in-pane list actions. Enter loads the selected session; Esc
 * cancels (browse mode) or steps back a sub-view (rename/archive). The
 * PaneHost-computed `height` sizes the internal list so it honors the budget.
 */
export function SessionsPane({
  height,
}: PaneComponentProps<PaneKind.Sessions>): ReactElement {
  const wiring = useContext(ManagerPanesContext);
  const agentLabels = useMissionAgentLabels(wiring?.sessions ?? []);
  const machines = useMachineEntries(
    wiring?.sessions.some(({ elsewhere }) => elsewhere) ?? false
  );
  if (!wiring) {
    return <Box />;
  }
  return (
    <SessionList
      sessions={wiring.sessions}
      agentLabels={agentLabels}
      machines={machines}
      searchingElsewhere={wiring.sessionsSearchingElsewhere}
      currentSessionId={wiring.currentSessionId}
      onSelect={wiring.onSessionSelect}
      onCancel={wiring.onSessionCancel}
      onArchive={wiring.onSessionArchive}
      onRestore={wiring.onSessionRestore}
      onRename={wiring.onSessionRename}
      onModeChange={wiring.onSessionModeChange}
      onShowTree={wiring.onSessionShowTree}
      paneHeight={height}
      onRowCountChange={wiring.onSessionRowCountChange}
      notice={wiring.sessionNotice}
    />
  );
}
