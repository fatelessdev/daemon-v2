import { Box } from 'ink';
import { useContext } from 'react';

import { McpManager } from '@/components/McpManager';
import { ManagerPanesContext } from '@/components/panes/ManagerPanesContext';
import { PaneKind } from '@/panes/enums';
import type { PaneComponentProps } from '@/panes/types';

import type { ReactElement } from 'react';

/**
 * The bare `/mcp` manager as a tall manager bottom pane (architecture §4
 * Manager variant). Backed by app-level `showMcpManager` state, mirrored onto
 * this pane and reverse-synced in `handlePaneClose` so a reserved-surface
 * preemption during MCP init cannot permanently evict it. `McpNavigator` owns
 * its own Esc/view-stack and calls back to `onClose` (which clears that flag);
 * the live session id, pending-auth info, and system-message sink come from
 * {@link ManagerPanesContext}. Server toggles apply in-pane.
 */
export function McpPane({
  height,
  onClose,
}: PaneComponentProps<PaneKind.Mcp>): ReactElement {
  const wiring = useContext(ManagerPanesContext);
  if (!wiring || !wiring.mcpSessionId) {
    return <Box />;
  }
  return (
    <McpManager
      sessionId={wiring.mcpSessionId}
      mcpAuthPending={wiring.mcpAuthPending}
      paneHeight={height}
      isAgentRunning={wiring.isAgentRunning}
      onClose={() => onClose()}
      addEphemeralSystemMessage={wiring.addEphemeralSystemMessage}
    />
  );
}
