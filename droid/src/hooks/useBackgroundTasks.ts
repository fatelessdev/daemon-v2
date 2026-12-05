import { useCallback, useEffect, useRef, useState } from 'react';

import { SessionStateEvent } from '@factory/daemon-sdk/session';
import { ToolExecutionLifecyclePhase } from '@factory/droid-sdk-core/protocol/droid';

import { BackgroundTaskItemType } from '@/hooks/enums';
import type {
  BackgroundTaskCalls,
  BackgroundTaskItem,
  HistoryMessage,
  ToolExecution,
  UseBackgroundTasksParams,
  UseBackgroundTasksResult,
} from '@/hooks/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';
import { getSessionService } from '@/services/SessionService';
import type { ToolExecution as UiToolExecution } from '@/types/types';
import { getSanitizedExecuteCommand } from '@/utils/executeCommandDisplay';
import { sanitizeTerminalDisplayText } from '@/utils/sanitizeTerminalDisplayText';
import { isLiveToolExecutionForTranscript } from '@/utils/transcriptLiveness';

function selectBackgroundTaskCalls(
  uiMessages: ReadonlyArray<HistoryMessage | UiToolExecution>
): BackgroundTaskCalls {
  // A repeated id keeps its first position and its last row.
  const lastRowById = new Map<string, UiToolExecution>();
  for (const item of uiMessages) {
    if ('toolName' in item && 'toolInput' in item) {
      lastRowById.set(item.id, item as UiToolExecution);
    }
  }
  const live = new Map<string, ToolExecution>();
  const commandByRun = new Map<string, string>();
  const runsOnACommand = new Set<string>();
  for (const [id, te] of lastRowById) {
    const isLive = isLiveToolExecutionForTranscript(te);
    const run = te.scriptExecution?.outerToolUseId;
    // A run is named by a command it is running, else by the last one it
    // ran: a call that was refused, or one rebuilt from history, names
    // none. A fire-and-forget command never names its run.
    if (
      run !== undefined &&
      te.toolName === 'Execute' &&
      te.toolInput.fireAndForget !== true &&
      (isLive ||
        (te.executionPhase ===
          ToolExecutionLifecyclePhase.SettledAfterExecution &&
          !runsOnACommand.has(run)))
    ) {
      const command = getSanitizedExecuteCommand(te.toolInput);
      if (command !== null) {
        commandByRun.set(run, command);
        if (isLive) runsOnACommand.add(run);
      }
    }
    if (!isLive) {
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
  return { live, commandByRun };
}

/**
 * The panel polls every 2 s, so project the transcript once per snapshot
 * rather than once per poll.
 */
export function createBackgroundTaskCallsGetter(
  uiMessages: ReadonlyArray<HistoryMessage | UiToolExecution>
): () => BackgroundTaskCalls {
  let calls: BackgroundTaskCalls | undefined;
  return () => {
    calls ??= selectBackgroundTaskCalls(uiMessages);
    return calls;
  };
}

function collectBackgroundTasks(
  getCalls: UseBackgroundTasksParams['getCalls']
): { items: BackgroundTaskItem[]; snapshot: string } {
  const sessionId = getSessionService().getCurrentSessionId();
  const { live, commandByRun } = getCalls();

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
        label:
          (proc.toolUseId ? commandByRun.get(proc.toolUseId) : undefined) ??
          sanitizeTerminalDisplayText(proc.command, { stripSgr: true }),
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
  for (const [toolId, execution] of live) {
    if (
      execution.name === 'Execute' &&
      execution.input?.fireAndForget === true &&
      !processToolIds.has(toolId)
    ) {
      result.push({
        id: `exec-${toolId}`,
        type: BackgroundTaskItemType.Execute,
        label: getSanitizedExecuteCommand(execution.input) ?? '',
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
  getCalls,
}: UseBackgroundTasksParams): UseBackgroundTasksResult {
  // Collected on mount, not after the first refresh: a panel that mounts
  // focused hands focus back while it has no tasks.
  const [initial] = useState(() => collectBackgroundTasks(getCalls));
  const [items, setItems] = useState<BackgroundTaskItem[]>(initial.items);
  const prevSnapshotRef = useRef<string>(initial.snapshot);

  const refresh = useCallback(() => {
    const { items: next, snapshot } = collectBackgroundTasks(getCalls);
    // Only update state if items changed to avoid unnecessary re-renders
    if (snapshot !== prevSnapshotRef.current) {
      prevSnapshotRef.current = snapshot;
      setItems(next);
    }
  }, [getCalls]);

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
