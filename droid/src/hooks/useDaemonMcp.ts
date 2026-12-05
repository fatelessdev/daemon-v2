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

type McpStatusSummary = McpStatusChangedNotification['summary'];

interface UseDaemonMcpResult {
  status: McpStatus;
  /** The active session's last daemon summary; null until the daemon reports one. */
  summary: McpStatusSummary | null;
  retry: () => Promise<void>;
}

function getInitialMcpStatus(): McpStatus {
  try {
    return getMcpConfigPresenceSync(findGitRoot(getAgentWorkingDirectory()))
      .enabledCount > 0
      ? McpStatus.Initializing
      : McpStatus.NotInitialized;
  } catch {
    return McpStatus.NotInitialized;
  }
}

function isSameSummary(
  previous: McpStatusSummary | undefined,
  next: McpStatusSummary
): boolean {
  return (
    previous !== undefined &&
    previous.total === next.total &&
    previous.connected === next.connected &&
    previous.connecting === next.connecting &&
    previous.failed === next.failed &&
    previous.disabled === next.disabled &&
    previous.configError?.path === next.configError?.path &&
    previous.configError?.message === next.configError?.message
  );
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
 * active session's last-known summary is surfaced.
 */
export function useDaemonMcp(
  activeSessionId: string | null
): UseDaemonMcpResult {
  const [initialStatus] = useState<McpStatus>(getInitialMcpStatus);
  const [summaryBySession, setSummaryBySession] = useState<
    ReadonlyMap<string, McpStatusSummary>
  >(() => new Map());

  const summary =
    (activeSessionId ? summaryBySession.get(activeSessionId) : undefined) ??
    null;
  const status = summary ? deriveMcpStatusFromSummary(summary) : initialStatus;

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
      setSummaryBySession((previous) => {
        if (isSameSummary(previous.get(params.sessionId), params.summary)) {
          return previous;
        }
        return new Map(previous).set(params.sessionId, params.summary);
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

  return { status, summary, retry };
}
