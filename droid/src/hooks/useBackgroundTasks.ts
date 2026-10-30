import { useCallback, useEffect, useRef, useState } from 'react';

import { SessionStateEvent } from '@factory/daemon-sdk/session';

import { BackgroundTaskItemType, ToolCallStatus } from '@/hooks/enums';
import type {
  BackgroundTaskItem,
  HistoryMessage,
  ToolExecution,
  UseBackgroundTasksParams,
  UseBackgroundTasksResult,
} from '@/hooks/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';
import type { ToolExecution as UiToolExecution } from '@/types/types';

function selectLiveToolExecutions(
  uiMessages: ReadonlyArray<HistoryMessage | UiToolExecution>
): Map<string, ToolExecution> {
  // A repeated id keeps its first position and its last row.
  const lastRowById = new Map<string, UiToolExecution>();
  for (const item of uiMessages) {
    if ('toolName' in item && 'toolInput' in item) {
      lastRowById.set(item.id, item as UiToolExecution);
    }
  }
  const live = new Map<string, ToolExecution>();
  for (const [id, te] of lastRowById) {
    if (
      te.status !== ToolCallStatus.Executing &&
      te.status !== ToolCallStatus.Pending
    ) {
      continue;
    }
    live.set(id, {
      id: te.id,
      name: te.toolName,
      status: te.status,
      input: te.toolInput,
      result: te.result,
      startTime: te.startTime,
      endTime: te.endTime,
      progressUpdates: te.progressUpdates,
      lastUpdateAt: te.lastUpdateAt,
    });
  }
  return live;
}

/**
 * The panel lists only pending and executing tool calls and polls every 2 s,
 * so project them once per transcript snapshot rather than once per poll.
 */
export function createLiveToolExecutionsGetter(
  uiMessages: ReadonlyArray<HistoryMessage | UiToolExecution>
): () => Map<string, ToolExecution> {
  let live: Map<string, ToolExecution> | undefined;
  return () => {
    live ??= selectLiveToolExecutions(uiMessages);
    return live;
  };
}

function collectBackgroundTasks(
  getToolExecutions: UseBackgroundTasksParams['getToolExecutions']
): { items: BackgroundTaskItem[]; snapshot: string } {
  const sessionId = getSessionService().getCurrentSessionId();
  const toolExecutions = getToolExecutions();

  const result: BackgroundTaskItem[] = [];
  const processToolIds = new Set<string>();

  // Background processes (fire-and-forget shell commands), as reported by the
  // machine running the session. Its PIDs and files may not be this machine's.
  const adapter = getTuiDaemonAdapter();
  const state = sessionId
    ? adapter
        .getSessionStateManager()
        .getSessionManager(sessionId)
        ?.getStore()
        .getBackgroundProcesses()
    : undefined;
  if (sessionId && state) {
    const isRemote = adapter.isRemoteSession(sessionId);
    for (const proc of state.processes) {
      if (proc.toolUseId) processToolIds.add(proc.toolUseId);
      result.push({
        id: `proc-${proc.id}`,
        type: BackgroundTaskItemType.Process,
        label: proc.command,
        pid: proc.pid,
        processId: proc.id,
        // On this machine's clock, whatever the session machine's clock says.
        startTime: state.receivedAtMs - (state.capturedAtMs - proc.startedAtMs),
        outputFile: isRemote ? undefined : proc.outputFile,
      });
    }
  }

  // Task subagents show in the session roster; tool executions here are
  // limited to fire-and-forget Execute tools.
  for (const [toolId, execution] of toolExecutions) {
    if (
      execution.status !== ToolCallStatus.Executing &&
      execution.status !== ToolCallStatus.Pending
    ) {
      continue;
    }

    if (
      execution.name === 'Execute' &&
      execution.input?.fireAndForget === true &&
      !processToolIds.has(toolId)
    ) {
      const command = (execution.input?.command as string) || '';
      result.push({
        id: `exec-${toolId}`,
        type: BackgroundTaskItemType.Execute,
        label: command,
        detail: 'fire-and-forget',
        toolId,
        startTime: execution.startTime,
        progressUpdates: execution.progressUpdates,
      });
    }
  }

  const snapshot = JSON.stringify(
    result.map((r) => ({
      id: r.id,
      type: r.type,
      label: r.label,
      progressCount: r.progressUpdates?.length ?? 0,
      lastProgress:
        r.progressUpdates?.[r.progressUpdates.length - 1]?.text ??
        r.progressUpdates?.[r.progressUpdates.length - 1]?.details,
    }))
  );
  return { items: result, snapshot };
}

export function useBackgroundTasks({
  getToolExecutions,
}: UseBackgroundTasksParams): UseBackgroundTasksResult {
  // Collected on mount, not after the first refresh: a panel that mounts
  // focused hands focus back while it has no tasks.
  const [initial] = useState(() => collectBackgroundTasks(getToolExecutions));
  const [items, setItems] = useState<BackgroundTaskItem[]>(initial.items);
  const prevSnapshotRef = useRef<string>(initial.snapshot);

  const refresh = useCallback(() => {
    const { items: next, snapshot } = collectBackgroundTasks(getToolExecutions);
    // Only update state if items changed to avoid unnecessary re-renders
    if (snapshot !== prevSnapshotRef.current) {
      prevSnapshotRef.current = snapshot;
      setItems(next);
    }
  }, [getToolExecutions]);

  useEffect(() => {
    refresh();
    const interval = setInterval(refresh, 2000);
    const unsubscribe = getTuiDaemonAdapter()
      .getSessionStateManager()
      .subscribeToSessionEvents(
        [SessionStateEvent.SessionMetadataUpdated],
        (_event, payload) => {
          if (payload.sessionId === getSessionService().getCurrentSessionId()) {
            refresh();
          }
        }
      );
    return () => {
      clearInterval(interval);
      unsubscribe();
    };
  }, [refresh]);

  return { items, refresh };
}
