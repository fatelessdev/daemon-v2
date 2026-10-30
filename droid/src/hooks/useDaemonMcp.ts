import { useState } from 'react';

import { DroidEvent, deriveMcpStatusFromSummary } from '@factory/daemon-sdk';
import {
  McpStatus,
  type McpStatusChangedNotification,
} from '@factory/droid-sdk-core/protocol/droid';
import { findGitRoot } from '@factory/runtime/shell';

import { useMountEffect } from '@/hooks/useMountEffect';
import { getAgentWorkingDirectory } from '@/runtime/agent/AgentRuntimeScope';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getMcpConfigPresenceSync } from '@/services/mcp/mcpConfigPresence';

interface UseDaemonMcpResult {
  status: McpStatus;
  retry: () => Promise<void>;
}

function getInitialMcpStatus(): McpStatus {
  try {
    return getMcpConfigPresenceSync(findGitRoot(getAgentWorkingDirectory()))
      .hasEnabled
      ? McpStatus.Initializing
      : McpStatus.NotInitialized;
  } catch {
    return McpStatus.NotInitialized;
  }
}

/**
 * Derives MCP status from daemon notifications instead of
 * initializing a local MCPService. Used in daemon mode where MCP
 * is managed by the daemon process.
 *
 * Notifications are tracked per emitting session: subagent hosts spawned by
 * the Task tool bulk-load their own MCP servers and stream MCP_STATUS_CHANGED
 * through the same controller, so applying them unfiltered would repaint the
 * footer with a child session's Connecting/Failed state (CLI-1239). Only the
 * active session's last-known status is surfaced.
 */
export function useDaemonMcp(
  activeSessionId: string | null
): UseDaemonMcpResult {
  const [initialStatus] = useState<McpStatus>(getInitialMcpStatus);
  const [statusBySession, setStatusBySession] = useState<
    ReadonlyMap<string, McpStatus>
  >(() => new Map());

  const status =
    (activeSessionId ? statusBySession.get(activeSessionId) : undefined) ??
    initialStatus;

  useMountEffect(() => {
    // Aggregated across daemons so a remote droid's status reaches the footer.
    const events = getTuiDaemonAdapter().getControllerEvents();
    const handleStatusChanged = (
      _machineId: string,
      params: { sessionId: string } & Pick<
        McpStatusChangedNotification,
        'summary'
      >
    ) => {
      const derived = deriveMcpStatusFromSummary(params.summary);
      setStatusBySession((previous) => {
        if (previous.get(params.sessionId) === derived) {
          return previous;
        }
        return new Map(previous).set(params.sessionId, derived);
      });
    };
    events.on(DroidEvent.McpStatusChanged, handleStatusChanged);
    return () => {
      events.off(DroidEvent.McpStatusChanged, handleStatusChanged);
    };
  });

  const retry = async () => {
    // In daemon mode, retry is a no-op — the daemon manages MCP lifecycle
  };

  return { status, retry };
}
