import { DroidExecutionStatus } from '@factory/common/session';
import {
  LOCAL_MACHINE_ID,
  SessionLoadState,
} from '@factory/droid-sdk-core/protocol/daemon';
import {
  AgentTurnCompletionReason,
  TaskInvocationStatus,
  TERMINAL_TASK_INVOCATION_STATUSES,
  type ToolStreamingUpdate,
} from '@factory/droid-sdk-core/protocol/droid';
import {
  MessageContentBlockType,
  MessageRole,
  type FactoryDroidMessage,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  buildSubagentSessionTitle,
  isBackgroundTaskLaunchResult,
  isMissionV2AgentSession,
} from '@factory/utils/session';

import { BackgroundTaskStatus } from '@/hooks/enums';
import type { MissionAgentRosterEntry } from '@/services/mission-v2/types';
import { getTaskCompletionCategoryFromReason } from '@/services/task-invocations/completion';
import { TaskCompletionCategory } from '@/services/task-invocations/enums';
import {
  findTaskInvocationChildSessionIdsByPrefix,
  getLatestTaskInvocationsForParent,
  getTaskInvocationByChildSessionId,
  getTaskInvocationsForParent,
  isResumableTaskInvocationStatus,
} from '@/services/task-invocations/taskInvocationStore';
import type { TaskInvocationState } from '@/services/task-invocations/types';
import type { SessionBackedTask } from '@/services/types';
import {
  readSessionFinalTextFromState,
  readSessionProgressFromState,
} from '@/utils/sessionStateProgress';

import type {
  MultiSessionStateManager,
  SessionStateManager,
} from '@factory/daemon-sdk/session';

// One cache per session view, so a retired agent's view takes its start times
// with it.
const sessionBackedTaskStartTimes = new WeakMap<
  MultiSessionStateManager,
  Map<string, number>
>();
// Past this size a view drops the start times of sessions it no longer holds.
const MAX_CACHED_START_TIMES = 1_000;

function cacheStartTime(
  sessionStateManager: MultiSessionStateManager,
  taskId: string,
  startTime: number
): void {
  let startTimes = sessionBackedTaskStartTimes.get(sessionStateManager);
  if (!startTimes) {
    startTimes = new Map();
    sessionBackedTaskStartTimes.set(sessionStateManager, startTimes);
  }
  startTimes.set(taskId, startTime);
  if (startTimes.size <= MAX_CACHED_START_TIMES) return;
  // A Task the view still holds keeps its start, so its duration never moves.
  // The start just recorded stays too: a launch records it before the child
  // loads.
  for (const cachedTaskId of startTimes.keys()) {
    if (
      cachedTaskId !== taskId &&
      !sessionStateManager.getSessionManager(cachedTaskId)
    ) {
      startTimes.delete(cachedTaskId);
    }
  }
}

/** Cache a session-backed Task's launch time for elapsed-time displays. */
export function rememberSessionBackedTaskStartTime({
  sessionStateManager,
  taskId,
  startTime,
}: {
  sessionStateManager: MultiSessionStateManager;
  taskId: string;
  startTime: number;
}): void {
  cacheStartTime(sessionStateManager, taskId, startTime);
}

/**
 * Drop cached start time once the Task's session is released. A delivered or
 * stopped Task can stay loaded, and forgetting it then would re-derive a later
 * start from its first message and shorten its finished duration.
 */
export function forgetSessionBackedTaskTimes({
  sessionStateManager,
  taskId,
}: {
  sessionStateManager: MultiSessionStateManager;
  taskId: string;
}): void {
  sessionBackedTaskStartTimes.get(sessionStateManager)?.delete(taskId);
}

function getSessionStartTime(
  sessionStateManager: MultiSessionStateManager,
  manager: SessionStateManager,
  taskId: string
): number {
  const cachedStartTime = sessionBackedTaskStartTimes
    .get(sessionStateManager)
    ?.get(taskId);
  if (cachedStartTime !== undefined) return cachedStartTime;
  const startTime = manager.getMessages()[0]?.createdAt ?? Date.now();
  cacheStartTime(sessionStateManager, taskId, startTime);
  return startTime;
}
/**
 * Map an agent-turn completion reason to the Task status shown for a
 * session-backed Task. Use this (not ad-hoc reason checks) wherever a child's
 * terminal state is surfaced as a Task status; a child without a completion
 * reason is still Running and should not reach this mapping.
 */
export function getSessionBackedTaskStatusFromReason(
  completionReason: AgentTurnCompletionReason
): BackgroundTaskStatus {
  switch (getTaskCompletionCategoryFromReason(completionReason)) {
    case TaskCompletionCategory.Cancelled:
      return BackgroundTaskStatus.Stopped;
    case TaskCompletionCategory.Completed:
      return BackgroundTaskStatus.Completed;
    case TaskCompletionCategory.Failed:
    default:
      return BackgroundTaskStatus.Error;
  }
}

function getSessionBackedTaskStatusFromInvocationStatus(
  status: TaskInvocationStatus
): BackgroundTaskStatus {
  switch (status) {
    case TaskInvocationStatus.Completed:
      return BackgroundTaskStatus.Completed;
    case TaskInvocationStatus.Cancelled:
      return BackgroundTaskStatus.Stopped;
    case TaskInvocationStatus.Failed:
    default:
      return BackgroundTaskStatus.Error;
  }
}

function getSessionBackedTaskStatusFromInvocation(
  invocation: TaskInvocationState
): BackgroundTaskStatus {
  return invocation.completionReason
    ? getSessionBackedTaskStatusFromReason(invocation.completionReason)
    : getSessionBackedTaskStatusFromInvocationStatus(invocation.status);
}

/**
 * Build a TaskOutput-compatible view of a terminal background Task from its
 * durable invocation record (task-invocations.json). This is the read path
 * for children whose client-side session state is already gone: a completed
 * child is closed after its result is delivered, and SESSION_CLOSED wipes the
 * local session state. The child process persists its completion metadata at
 * turn completion, so the durable record survives independently of any
 * client. The record is metadata-only; callers that need the output read it
 * from the child's session `.jsonl` transcript
 * (`readSessionFinalTextFromTranscript`).
 */
export function getSessionBackedTaskFromInvocation(
  invocation: TaskInvocationState | undefined
): SessionBackedTask | undefined {
  if (
    !invocation?.runInBackground ||
    isResumableTaskInvocationStatus(invocation.status)
  ) {
    return undefined;
  }

  const endTime =
    invocation.durationMs !== undefined
      ? invocation.createdAt + invocation.durationMs
      : invocation.updatedAt;
  const title = buildSubagentSessionTitle({
    subagentType: invocation.subagentType ?? '',
    taskTitle: invocation.description,
  });
  const completionReason = invocation.completionReason;

  return {
    taskId: invocation.childSessionId,
    sessionId: invocation.childSessionId,
    parentSessionId: invocation.parentSessionId,
    toolCallId: invocation.parentToolUseId,
    cwd: invocation.cwd,
    status: getSessionBackedTaskStatusFromInvocation(invocation),
    completionReason,
    title,
    subagentType: invocation.subagentType,
    description: invocation.description,
    startTime: invocation.createdAt,
    endTime,
    progressUpdates: [],
  };
}

function getTaskMetadataFromTitle(title: string | null): {
  subagentType?: string;
  description?: string;
} {
  if (!title) {
    return {};
  }
  const separatorIndex = title.indexOf(': ');
  if (separatorIndex === -1) {
    return { subagentType: title };
  }
  return {
    subagentType: title.slice(0, separatorIndex),
    description: title.slice(separatorIndex + 2),
  };
}

/** Text of the tool result recorded for a tool use, when one is present. */
function findToolResultText(
  messages: readonly FactoryDroidMessage[],
  toolUseId: string
): string | undefined {
  for (const message of messages) {
    if (message.role !== MessageRole.Tool) continue;
    for (const block of message.content) {
      if (
        block.type === MessageContentBlockType.ToolResult &&
        block.toolUseId === toolUseId &&
        typeof block.content === 'string'
      ) {
        return block.content;
      }
    }
  }
  return undefined;
}

/**
 * Whether a child Task session was launched in the background. Reads the
 * durable invocation ledger first and falls back to the Task result recorded
 * in the parent's transcript.
 */
export function isSessionBackedTaskBackground({
  sessionStateManager,
  taskId,
}: {
  sessionStateManager: MultiSessionStateManager | null | undefined;
  taskId: string;
}): boolean {
  const invocation = getTaskInvocationByChildSessionId(taskId);
  if (invocation) return invocation.runInBackground;

  const taskManager = sessionStateManager?.getSessionManager(taskId);
  if (!taskManager) return false;

  const store = taskManager.getStore() as {
    getCallingSessionId?: () => string | null | undefined;
    getCallingToolUseId?: () => string | null | undefined;
  };
  if (
    typeof store.getCallingSessionId !== 'function' ||
    typeof store.getCallingToolUseId !== 'function'
  ) {
    return false;
  }
  const parentSessionId = store.getCallingSessionId();
  const toolCallId = store.getCallingToolUseId();
  if (!parentSessionId || !toolCallId) return false;

  const parentManager = sessionStateManager?.getSessionManager(parentSessionId);
  if (!parentManager) return false;

  return isBackgroundTaskLaunchResult(
    findToolResultText(parentManager.getMessages(), toolCallId)
  );
}

/** Read normalized progress updates from a session-backed Task. */
export function readSessionBackedTaskProgress({
  sessionStateManager,
  taskId,
}: {
  sessionStateManager: MultiSessionStateManager | null | undefined;
  taskId: string;
}): ToolStreamingUpdate[] {
  const progress =
    readSessionProgressFromState({
      sessionId: taskId,
      sessionStateManager,
    }) ?? [];
  return progress.map((update) => ({
    ...update,
    subagentSessionId: update.subagentSessionId ?? taskId,
  }));
}

function resolveSessionBackedTaskStatus(
  store: ReturnType<SessionStateManager['getStore']>,
  taskId: string
): {
  status: BackgroundTaskStatus;
  completionReason: AgentTurnCompletionReason | undefined;
  terminalInvocation: TaskInvocationState | undefined;
} {
  const liveCompletionReason =
    store.getAgentTurnCompletionReason?.() ?? undefined;
  const invocation = liveCompletionReason
    ? undefined
    : getTaskInvocationByChildSessionId(taskId);
  // Different daemon clients can retain the same child session independently.
  // If the client that ran the child closes it, another client's loaded state
  // may never receive the completion reason. The invocation ledger is shared
  // across those clients, so use its terminal state to reconcile that stale
  // live copy. A Pending/Running record remains authoritative during resume.
  const terminalInvocation =
    invocation && !isResumableTaskInvocationStatus(invocation.status)
      ? invocation
      : undefined;
  const completionReason =
    liveCompletionReason ?? terminalInvocation?.completionReason;
  let status = BackgroundTaskStatus.Running;
  if (liveCompletionReason) {
    status = getSessionBackedTaskStatusFromReason(liveCompletionReason);
  } else if (terminalInvocation) {
    status = getSessionBackedTaskStatusFromInvocation(terminalInvocation);
  }
  return { status, completionReason, terminalInvocation };
}

/**
 * Mission workers and Missions 2.0 agents record the session that started them
 * as their caller, but they are mission participants, not that session's Tasks.
 */
function isMissionParticipant(
  store: ReturnType<SessionStateManager['getStore']>
): boolean {
  return (
    Boolean(store.getDecompSessionType()) ||
    isMissionV2AgentSession(store.getTags() ?? undefined)
  );
}

/**
 * Parent that currently owns a session-backed Task. Resuming a Task from another
 * parent records a new ledger invocation, while the child's stored calling
 * session keeps its original parent, so the latest invocation wins.
 */
function getSessionBackedTaskParentSessionId(
  store: ReturnType<SessionStateManager['getStore']>,
  taskId: string
): string | null {
  return (
    getTaskInvocationByChildSessionId(taskId)?.parentSessionId ??
    store.getCallingSessionId()
  );
}

/** Build a TaskOutput-compatible task view from daemon session state. */
export function getSessionBackedTaskFromState(
  sessionStateManager: MultiSessionStateManager | null | undefined,
  taskId: string
): SessionBackedTask | undefined {
  if (!sessionStateManager) return undefined;
  const manager = sessionStateManager.getSessionManager(taskId);
  if (!manager) return undefined;

  const store = manager.getStore();
  if (isMissionParticipant(store)) {
    return undefined;
  }
  const parentSessionId = getSessionBackedTaskParentSessionId(store, taskId);
  const toolCallId = store.getCallingToolUseId();
  const title = store.getTitle?.() ?? undefined;
  const metadata = getTaskMetadataFromTitle(title ?? null);
  const { status, completionReason } = resolveSessionBackedTaskStatus(
    store,
    taskId
  );
  const startTime = getSessionStartTime(sessionStateManager, manager, taskId);
  // A finished Task ends at its last message, which shares a clock with
  // startTime; the ledger's createdAt + durationMs does not, since the
  // invocation is recorded before the child loads and durationMs spans only
  // its transcript. It never ends before it started: a child first seen
  // before its transcript hydrated keeps that later start, and one that
  // finished without a message ends at its start.
  let endTime: number | undefined;
  if (status !== BackgroundTaskStatus.Running) {
    const lastMessage = store.getLastMessage();
    endTime = Math.max(
      startTime,
      lastMessage?.updatedAt || lastMessage?.createdAt || 0
    );
  }

  return {
    taskId,
    sessionId: taskId,
    parentSessionId: parentSessionId ?? '',
    toolCallId: toolCallId ?? '',
    cwd: store.getCwd() ?? undefined,
    status,
    completionReason,
    title,
    subagentType: metadata.subagentType,
    description: metadata.description,
    startTime,
    ...(endTime !== undefined && { endTime }),
    progressUpdates: readSessionBackedTaskProgress({
      sessionStateManager,
      taskId,
    }),
  };
}

/**
 * Names of the tool calls whose latest results are errors, read from the most
 * recent tool-result message of a session-backed Task. Used to explain a
 * PermissionRejected turn (the rejected tools carry an error tool result).
 */
export function readSessionBackedTaskRejectedToolNames({
  sessionStateManager,
  taskId,
}: {
  sessionStateManager: MultiSessionStateManager | null | undefined;
  taskId: string;
}): string[] {
  const manager = sessionStateManager?.getSessionManager(taskId);
  if (!manager) return [];

  const messages = manager.getMessages();
  const toolNameById = new Map<string, string>();
  for (const message of messages) {
    if (message.role !== MessageRole.Assistant) continue;
    for (const block of message.content) {
      if (block.type === MessageContentBlockType.ToolUse) {
        toolNameById.set(block.id, block.name);
      }
    }
  }

  const lastToolMessage = [...messages]
    .reverse()
    .find((message) => message.role === MessageRole.Tool);
  if (!lastToolMessage) return [];

  const names: string[] = [];
  for (const block of lastToolMessage.content) {
    if (block.type !== MessageContentBlockType.ToolResult || !block.isError) {
      continue;
    }
    names.push(toolNameById.get(block.toolUseId) ?? block.toolUseId);
  }
  return Array.from(new Set(names));
}

/**
 * Ids of the session-backed Tasks loaded in the session state manager, in
 * manager order, without building their views.
 */
export function listSessionBackedTaskIds(
  sessionStateManager: MultiSessionStateManager | null | undefined
): string[] {
  if (!sessionStateManager) return [];
  return sessionStateManager.getAllSessionIds().filter((sessionId) => {
    const manager = sessionStateManager.getSessionManager(sessionId);
    if (!manager) return false;
    const store = manager.getStore();
    if (isMissionParticipant(store)) return false;
    const parentSessionId = getSessionBackedTaskParentSessionId(
      store,
      sessionId
    );
    // Fix the start time on first sight, as getSessionBackedTaskFromState
    // does, so later views keep the same elapsed time.
    getSessionStartTime(sessionStateManager, manager, sessionId);
    return Boolean(parentSessionId);
  });
}

/**
 * Resolve a possibly-truncated task id to its full child session id. Models
 * frequently pass back only a prefix of the UUID the Task tool returned, so
 * a prefix that unambiguously identifies one task (live or durable) resolves
 * to that task. Returns the input unchanged when it is an exact id, matches
 * nothing, or is ambiguous.
 */
export function resolveSessionBackedTaskId(
  sessionStateManager: MultiSessionStateManager | null | undefined,
  taskId: string,
  discoverableTaskIds?: ReadonlySet<string>
): string {
  if (
    sessionStateManager?.getSessionManager(taskId) ||
    getTaskInvocationByChildSessionId(taskId)
  ) {
    return taskId;
  }
  const candidates = new Set<string>([
    ...listSessionBackedTaskIds(sessionStateManager).filter(
      (candidateId) =>
        candidateId.startsWith(taskId) &&
        (!discoverableTaskIds || discoverableTaskIds.has(candidateId))
    ),
    ...findTaskInvocationChildSessionIdsByPrefix(taskId).filter(
      (candidateId) =>
        !discoverableTaskIds || discoverableTaskIds.has(candidateId)
    ),
  ]);
  const [match] = candidates;
  return candidates.size === 1 && match ? match : taskId;
}

/**
 * Task IDs safe to reveal through prefix expansion and error suggestions.
 * Exact IDs remain accepted by TaskOutput/TaskStop. A Script-owned child only
 * becomes discoverable after an ordinary outer ToolResult or stable automatic
 * Script completion message contains its exported handle.
 */
export async function getDiscoverableSessionBackedTaskIds(
  parentSessionId: string
): Promise<Set<string>> {
  const candidates = getTaskInvocationsForParent(parentSessionId);
  // Load the Script coordinator only on control-tool use. Its Task adapter
  // already depends on this module through completion rendering.
  const { getParentDeliveryEligibleTaskInvocationIds } =
    await import('@/repl/ScriptRuns');
  const eligibleInvocationIds =
    await getParentDeliveryEligibleTaskInvocationIds(
      parentSessionId,
      candidates
    );
  return new Set(
    candidates.flatMap((invocation) =>
      eligibleInvocationIds.has(invocation.taskInvocationId)
        ? [invocation.childSessionId]
        : []
    )
  );
}

/**
 * The session whose Task runs `sessionId` as this client's session state
 * lists it, which holds what a remote parent's ledger records: a loaded
 * child's calling session, else the parent its launch or a remote parent's
 * load named. Undefined for a mission participant.
 */
export function getSessionStateTaskParentId(
  sessionStateManager: MultiSessionStateManager,
  sessionId: string
): string | undefined {
  const store = sessionStateManager.getSessionManager(sessionId)?.getStore();
  if (store && isMissionParticipant(store)) return undefined;
  return (
    store?.getCallingSessionId() ??
    sessionStateManager.getSubagentInvocationParentId(sessionId)
  );
}

/**
 * The session whose Task subagents show alongside `sessionId`: its parent
 * when it is a Task subagent, else itself.
 */
export function getTaskRosterLeadId(
  sessionStateManager: MultiSessionStateManager,
  sessionId: string
): string {
  const store = sessionStateManager.getSessionManager(sessionId)?.getStore();
  if (!store || isMissionParticipant(store)) return sessionId;
  return getSessionBackedTaskParentSessionId(store, sessionId) || sessionId;
}

function toRosterStatus(running: boolean): DroidExecutionStatus {
  return running ? DroidExecutionStatus.Running : DroidExecutionStatus.Idle;
}

function toRosterTitle(
  subagentType: string | undefined,
  description: string | undefined
): string | null {
  return subagentType
    ? buildSubagentSessionTitle({ subagentType, taskTitle: description })
    : description || null;
}

/** The other machine a loaded session runs on, or null for this machine. */
function getRemoteComputerId(
  sessionStateManager: MultiSessionStateManager,
  sessionId: string
): string | null {
  const machineId = sessionStateManager
    .getSessionManager(sessionId)
    ?.getMachineId();
  return machineId && machineId !== LOCAL_MACHINE_ID ? machineId : null;
}

/**
 * A parent's Task subagents, foreground or background, running or done, as
 * roster rows: each child whose latest invocation this parent made, as the
 * ledger records it, then loaded children the ledger lacks, then, for a
 * parent on another machine, whose ledger this TUI lacks, the subagents its
 * launches and load named. A loaded child's live state outranks its row.
 */
export function listSessionTaskAgents(
  sessionStateManager: MultiSessionStateManager,
  parentSessionId: string
): MissionAgentRosterEntry[] {
  const agents = new Map<string, MissionAgentRosterEntry>();
  for (const invocation of getLatestTaskInvocationsForParent(parentSessionId)) {
    const taskId = invocation.childSessionId;
    agents.set(taskId, {
      sessionId: taskId,
      title: toRosterTitle(invocation.subagentType, invocation.description),
      status: toRosterStatus(
        isResumableTaskInvocationStatus(invocation.status)
      ),
      waitingOn: null,
      createdAt: invocation.createdAt,
      updatedAt: invocation.updatedAt,
      computerId: null,
      pullRequestArtifacts: [],
      cwd: invocation.cwd ?? null,
    });
  }
  for (const taskId of sessionStateManager
    .getSubagentSessionIdsForParent(parentSessionId)
    .values()) {
    const manager = sessionStateManager.getSessionManager(taskId);
    if (agents.has(taskId) || !manager) continue;
    const store = manager.getStore();
    if (
      isMissionParticipant(store) ||
      getSessionBackedTaskParentSessionId(store, taskId) !== parentSessionId
    ) {
      continue;
    }
    const summary = sessionStateManager.getSubagentInvocationSummary(taskId);
    agents.set(taskId, {
      sessionId: taskId,
      // A child registered at launch has no title until it loads.
      title:
        store.getTitle()?.trim() ||
        toRosterTitle(summary?.subagentType, summary?.description),
      status: toRosterStatus(
        resolveSessionBackedTaskStatus(store, taskId).status ===
          BackgroundTaskStatus.Running
      ),
      waitingOn: null,
      createdAt: getSessionStartTime(sessionStateManager, manager, taskId),
      updatedAt: null,
      computerId: getRemoteComputerId(sessionStateManager, taskId),
      pullRequestArtifacts: [],
      cwd: store.getCwd() ?? null,
    });
  }
  const parentComputerId = getRemoteComputerId(
    sessionStateManager,
    parentSessionId
  );
  if (parentComputerId === null) return [...agents.values()];
  for (const summary of sessionStateManager.getSubagentInvocationSummariesForParent(
    parentSessionId
  )) {
    const taskId = summary.childSessionId;
    // A failed launch never updates a pending summary; a launch that
    // succeeds notifies this client, which lists the child then.
    if (agents.has(taskId) || summary.status === TaskInvocationStatus.Pending) {
      continue;
    }
    agents.set(taskId, {
      sessionId: taskId,
      title: toRosterTitle(summary.subagentType, summary.description),
      status: toRosterStatus(
        !TERMINAL_TASK_INVOCATION_STATUSES.has(summary.status)
      ),
      waitingOn: null,
      createdAt: null,
      updatedAt: null,
      computerId: parentComputerId,
      pullRequestArtifacts: [],
      cwd: null,
    });
  }
  return [...agents.values()];
}

/**
 * Whether this TUI's loaded copy of a Task child is current. Another client
 * can finish a child this one keeps loaded, and the copy then never sees the
 * completion: the ledger's terminal record outranks it, as for the Task's
 * status, unless the copy has a message newer than that record.
 */
export function isLoadedTaskStateCurrent(
  sessionStateManager: MultiSessionStateManager,
  taskId: string
): boolean {
  const manager = sessionStateManager.getSessionManager(taskId);
  if (manager?.getLoadState() !== SessionLoadState.Loaded) return false;
  const store = manager.getStore();
  const { terminalInvocation } = resolveSessionBackedTaskStatus(store, taskId);
  return (
    !terminalInvocation ||
    (store.getLastMessage()?.updatedAt ?? 0) > terminalInvocation.updatedAt
  );
}

/** Read the latest assistant response from a session-backed Task. */ export function readSessionBackedTaskFinalOutput({
  sessionStateManager,
  taskId,
  afterMessageId,
}: {
  sessionStateManager: MultiSessionStateManager | null | undefined;
  taskId: string;
  afterMessageId?: string;
}): string {
  return readSessionFinalTextFromState({
    sessionId: taskId,
    sessionStateManager,
    afterMessageId,
  });
}
