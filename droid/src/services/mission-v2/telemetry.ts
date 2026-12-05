import { performance } from 'node:perf_hooks';

import {
  MissionV2SessionKind,
  WorkstreamTaskStatus,
} from '@factory/common/session';
import {
  ConnectionClosedError,
  RequestTimeoutError,
} from '@factory/daemon-sdk';
import { ConnectionFailureError } from '@factory/daemon-sdk/session';
import { MissionMachineTargetKind } from '@factory/droid-sdk-core/protocol/session';
import {
  TOOL_LLM_ID_INTERRUPT_AGENT,
  TOOL_LLM_ID_SEND_MESSAGE,
  type TASK_WRITE_TOOL_LLM_IDS,
} from '@factory/droid-sdk-core/protocol/tools';
import { Metrics, type MetricLabels } from '@factory/logging';
import { ToolAbortError } from '@factory/logging/errors';
import { Metric } from '@factory/logging/metrics/enums';
import { isRecord } from '@factory/utils/json';

import { DroidExecutionLocation } from '@/services/droids-view/enums';
import { MISSION_AGENT_SPAWN_STALL_MS } from '@/services/mission-v2/constants';
import {
  MissionAgentMachineKinds,
  MissionAgentSpawnFailureReason,
  MissionAgentSpawnPhase,
  MissionMachineUnavailableReason,
  MissionMessageDeliveryFailureReason,
  MissionToolOutcome,
  type MissionV2StartTrigger,
} from '@/services/mission-v2/enums';
import { getMissionLocalComputerId } from '@/services/mission-v2/machines';
import { getMissionStorageMode } from '@/services/mission-v2/mode';
import type {
  MissionAgentSpawnProgress,
  MissionMessageDeliveryProgress,
} from '@/services/mission-v2/types';

import type {
  MissionV2SessionTagMetadata,
  WorkstreamTask,
} from '@factory/common/session';

type MissionMessageToolName =
  | typeof TOOL_LLM_ID_SEND_MESSAGE
  | typeof TOOL_LLM_ID_INTERRUPT_AGENT;

type TaskWriteToolName = (typeof TASK_WRITE_TOOL_LLM_IDS)[number];

/** The `reason` a MetaError-style error carries in its metadata, if any. */
function getErrorReason(error: unknown): string | undefined {
  if (!(error instanceof Error) || !('metadata' in error)) return undefined;
  const { metadata } = error;
  return isRecord(metadata) && typeof metadata.reason === 'string'
    ? metadata.reason
    : undefined;
}

function isAborted(error: unknown, signal: AbortSignal | undefined): boolean {
  return error instanceof ToolAbortError || signal?.aborted === true;
}

function summarizeAgentMachineKinds(
  identity: Extract<
    MissionV2SessionTagMetadata,
    { kind: MissionV2SessionKind.Orchestrator }
  >
): MissionAgentMachineKinds {
  const kinds = new Set(
    identity.machines?.map((machine) => machine.target.kind)
  );
  const computer = kinds.has(MissionMachineTargetKind.Computer);
  const template = kinds.has(MissionMachineTargetKind.Template);
  if (computer && template) return MissionAgentMachineKinds.Mixed;
  if (computer) return MissionAgentMachineKinds.Computer;
  if (template) return MissionAgentMachineKinds.Template;
  return MissionAgentMachineKinds.Local;
}

/** Counts a session that just became a mission's orchestrator; any other session is ignored. */
export function reportMissionV2Started({
  identity,
  surface,
  trigger,
}: {
  identity: MissionV2SessionTagMetadata | undefined;
  /** The platform of the client that started the session. */
  surface: string | undefined;
  trigger: MissionV2StartTrigger;
}): void {
  if (identity?.kind !== MissionV2SessionKind.Orchestrator) return;
  Metrics.addToCounter(Metric.MISSION_V2_STARTED_COUNT, 1, {
    ...(surface ? { surface } : {}),
    type: getMissionStorageMode(identity, () => identity),
    executionLocation: summarizeAgentMachineKinds(identity),
    count: identity.machines?.length ?? 0,
    triggerSource: trigger,
  });
}

const SPAWN_FAILURE_BY_REASON = new Map<string, MissionAgentSpawnFailureReason>(
  [
    ['no_mission_machines', MissionAgentSpawnFailureReason.InvalidTarget],
    ['unknown_machine_label', MissionAgentSpawnFailureReason.InvalidTarget],
    ['removed_machine_label', MissionAgentSpawnFailureReason.InvalidTarget],
    ['one_machine_workstream', MissionAgentSpawnFailureReason.InvalidTarget],
    [
      'orchestrator_remote_access_disabled',
      MissionAgentSpawnFailureReason.OrchestratorUnroutable,
    ],
    [
      MissionMachineUnavailableReason.Deleted,
      MissionAgentSpawnFailureReason.ComputerUnusable,
    ],
    [
      MissionMachineUnavailableReason.MissingRelayUrl,
      MissionAgentSpawnFailureReason.ComputerUnusable,
    ],
    [
      'invalid_computer_response',
      MissionAgentSpawnFailureReason.ProvisionFailed,
    ],
    [
      'computer_provisioning_timeout',
      MissionAgentSpawnFailureReason.ProvisionTimeout,
    ],
    [
      'agent_opening_prompt_undelivered',
      MissionAgentSpawnFailureReason.OpeningPromptUndelivered,
    ],
    ['task_id_required', MissionAgentSpawnFailureReason.TaskRequired],
    ['task_not_found', MissionAgentSpawnFailureReason.TaskNotFound],
  ]
);

/** Names a failed spawn from the error's reason, else from the phase it failed in. */
export function classifyMissionAgentSpawnFailure(
  error: unknown,
  phase: MissionAgentSpawnPhase,
  targetKind: MissionMachineTargetKind | undefined
): MissionAgentSpawnFailureReason {
  const reason = getErrorReason(error);
  // Thrown both for an existing computer in the Error state and for a
  // template computer that never became active.
  if (reason === MissionMachineUnavailableReason.ProvisioningFailed) {
    return targetKind === MissionMachineTargetKind.Template
      ? MissionAgentSpawnFailureReason.ProvisionFailed
      : MissionAgentSpawnFailureReason.ComputerUnusable;
  }
  const byReason = reason ? SPAWN_FAILURE_BY_REASON.get(reason) : undefined;
  if (byReason) return byReason;
  switch (phase) {
    case MissionAgentSpawnPhase.Provision:
      return targetKind === MissionMachineTargetKind.Template
        ? MissionAgentSpawnFailureReason.ProvisionFailed
        : MissionAgentSpawnFailureReason.ComputerUnusable;
    case MissionAgentSpawnPhase.Connect:
      return MissionAgentSpawnFailureReason.ConnectFailed;
    case MissionAgentSpawnPhase.SessionInit:
      return MissionAgentSpawnFailureReason.SessionInitFailed;
    case MissionAgentSpawnPhase.OpeningPrompt:
      return MissionAgentSpawnFailureReason.OpeningPromptUndelivered;
    default:
      return MissionAgentSpawnFailureReason.Unknown;
  }
}

/**
 * Runs one agent spawn, timing each phase on this process's monotonic clock,
 * and reports its outcome once. A spawn still running after
 * MISSION_AGENT_SPAWN_STALL_MS is also reported as stalled.
 */
export async function trackMissionAgentSpawn<T>(
  {
    agentSessionId,
    signal,
    hasTaskId,
  }: {
    agentSessionId: string;
    signal: AbortSignal | undefined;
    hasTaskId: boolean;
  },
  spawn: (progress: MissionAgentSpawnProgress) => Promise<T>
): Promise<T> {
  const startedAt = performance.now();
  let phase = MissionAgentSpawnPhase.Resolve;
  let phaseStartedAt = startedAt;
  const phaseDurations: [MissionAgentSpawnPhase, number][] = [];
  let targetKind: MissionMachineTargetKind | undefined;
  const labels = (): MetricLabels => ({
    ...(targetKind ? { executionLocation: targetKind } : {}),
    missionWorkerSessionId: agentSessionId,
    hasTaskId,
  });
  const stallTimer = setTimeout(() => {
    Metrics.addToCounter(Metric.MISSION_V2_AGENT_SPAWN_STALLED_COUNT, 1, {
      ...labels(),
      phase,
    });
  }, MISSION_AGENT_SPAWN_STALL_MS);
  stallTimer.unref?.();
  const endPhase = (): number => {
    const now = performance.now();
    phaseDurations.push([phase, now - phaseStartedAt]);
    phaseStartedAt = now;
    return now;
  };
  const settle = (
    outcome: MissionToolOutcome,
    errorType?: MissionAgentSpawnFailureReason
  ): void => {
    clearTimeout(stallTimer);
    const endedAt = endPhase();
    const settled: MetricLabels = {
      ...labels(),
      outcome,
      ...(errorType ? { errorType } : {}),
    };
    Metrics.addToCounter(Metric.MISSION_V2_AGENT_SPAWN_COUNT, 1, {
      ...settled,
      phase,
    });
    for (const [measured, durationMs] of phaseDurations) {
      Metrics.recordHistogram(
        Metric.MISSION_V2_AGENT_SPAWN_DURATION_MS,
        durationMs,
        { ...settled, phase: measured }
      );
    }
    Metrics.recordHistogram(
      Metric.MISSION_V2_AGENT_SPAWN_DURATION_MS,
      endedAt - startedAt,
      { ...settled, phase: MissionAgentSpawnPhase.Total }
    );
  };
  try {
    const result = await spawn({
      enter: (next) => {
        endPhase();
        phase = next;
      },
      setTarget: (kind) => {
        targetKind = kind;
      },
    });
    settle(MissionToolOutcome.Success);
    return result;
  } catch (error) {
    if (isAborted(error, signal)) {
      settle(MissionToolOutcome.Aborted);
    } else {
      settle(
        MissionToolOutcome.Failure,
        classifyMissionAgentSpawnFailure(error, phase, targetKind)
      );
    }
    throw error;
  }
}

const DELIVERY_FAILURE_BY_REASON = new Map<
  string,
  MissionMessageDeliveryFailureReason
>([
  ['ambiguous_agent', MissionMessageDeliveryFailureReason.UnknownAgent],
  [
    'agent_recipient_not_orchestrator',
    MissionMessageDeliveryFailureReason.Forbidden,
  ],
  ['task_id_unavailable', MissionMessageDeliveryFailureReason.Forbidden],
  [
    MissionMachineUnavailableReason.Deleted,
    MissionMessageDeliveryFailureReason.AgentComputerUnusable,
  ],
  [
    MissionMachineUnavailableReason.MissingRelayUrl,
    MissionMessageDeliveryFailureReason.AgentComputerUnusable,
  ],
  [
    MissionMachineUnavailableReason.ProvisioningFailed,
    MissionMessageDeliveryFailureReason.AgentComputerUnusable,
  ],
]);

/**
 * Names a failed delivery. A reason that already is a delivery failure
 * reason passes through; otherwise known error reasons and transport errors
 * map onto one.
 */
export function classifyMissionMessageDeliveryFailure(
  error: unknown
): MissionMessageDeliveryFailureReason {
  const reason = getErrorReason(error);
  if (reason !== undefined) {
    const own = Object.values(MissionMessageDeliveryFailureReason).find(
      (value) => value === reason
    );
    if (own) return own;
    const mapped = DELIVERY_FAILURE_BY_REASON.get(reason);
    if (mapped) return mapped;
  }
  if (error instanceof ConnectionFailureError) {
    return MissionMessageDeliveryFailureReason.AgentUnreachable;
  }
  // The tool cannot tell a dial that closed from a send that closed, so both
  // read as possibly delivered.
  if (
    error instanceof ConnectionClosedError ||
    error instanceof RequestTimeoutError
  ) {
    return MissionMessageDeliveryFailureReason.DeliveryUncertain;
  }
  return MissionMessageDeliveryFailureReason.Unknown;
}

async function resolveRecipientLocation(
  computerId: string | null
): Promise<DroidExecutionLocation | undefined> {
  if (!computerId) return DroidExecutionLocation.Local;
  try {
    return computerId === (await getMissionLocalComputerId())
      ? DroidExecutionLocation.Local
      : DroidExecutionLocation.Remote;
  } catch {
    // Without this host's computer id the label is left off; delivery
    // itself reports any real failure.
    return undefined;
  }
}

/**
 * Counts a message the mission gate refused before any delivery started, such
 * as an agent addressing another agent. Nothing was sent, so no duration.
 */
export function reportMissionMessageForbidden(
  toolName: MissionMessageToolName
): void {
  Metrics.addToCounter(Metric.MISSION_V2_MESSAGE_DELIVERY_COUNT, 1, {
    toolName,
    outcome: MissionToolOutcome.Failure,
    errorType: MissionMessageDeliveryFailureReason.Forbidden,
  });
}

/**
 * Wraps a SendMessage or InterruptAgent body so each run reports its outcome
 * and duration, measured on this process's monotonic clock.
 */
export function trackMissionMessageDelivery<T>(
  {
    toolName,
    signal,
    hasTaskId,
  }: {
    toolName: MissionMessageToolName;
    signal: AbortSignal | undefined;
    /** Whether the message hands over a workstream task; SendMessage only. */
    hasTaskId?: boolean;
  },
  deliver: (
    sender: MissionV2SessionTagMetadata,
    progress: MissionMessageDeliveryProgress
  ) => Promise<T>
): (identity: MissionV2SessionTagMetadata) => Promise<T> {
  return async (identity) => {
    const startedAt = performance.now();
    let agentSessionId: string | undefined;
    let location: Promise<DroidExecutionLocation | undefined> | undefined;
    const settle = async (
      outcome: MissionToolOutcome,
      errorType?: MissionMessageDeliveryFailureReason
    ): Promise<void> => {
      const durationMs = performance.now() - startedAt;
      const executionLocation = await location;
      const labels: MetricLabels = {
        toolName,
        outcome,
        ...(hasTaskId !== undefined ? { hasTaskId } : {}),
        ...(errorType ? { errorType } : {}),
        ...(executionLocation ? { executionLocation } : {}),
        ...(agentSessionId ? { missionWorkerSessionId: agentSessionId } : {}),
      };
      Metrics.addToCounter(Metric.MISSION_V2_MESSAGE_DELIVERY_COUNT, 1, labels);
      Metrics.recordHistogram(
        Metric.MISSION_V2_MESSAGE_DELIVERY_DURATION_MS,
        durationMs,
        labels
      );
    };
    try {
      const result = await deliver(identity, {
        setRecipient: ({ sessionId, computerId }) => {
          agentSessionId =
            sessionId === identity.missionId ? undefined : sessionId;
          location = resolveRecipientLocation(computerId);
        },
      });
      await settle(MissionToolOutcome.Success);
      return result;
    } catch (error) {
      await (isAborted(error, signal)
        ? settle(MissionToolOutcome.Aborted)
        : settle(
            MissionToolOutcome.Failure,
            classifyMissionMessageDeliveryFailure(error)
          ));
      throw error;
    }
  };
}

const TASK_STATUSES: ReadonlySet<string> = new Set(
  Object.values(WorkstreamTaskStatus)
);

/** The link kinds a task write counts, each named by the key that marks it. */
const TASK_LINK_KINDS = ['pr_url', 'session_id', 'document', 'url'] as const;

/**
 * Counts one task write by outcome. After a write that leaves a task, also
 * records its status and how many links of each kind it holds. Labels carry
 * only enums and the task id, never a title, notes or URL.
 */
function reportTaskWrite({
  toolName,
  outcome,
  taskId,
  task,
}: {
  toolName: TaskWriteToolName;
  outcome: MissionToolOutcome;
  taskId: string | undefined;
  task: WorkstreamTask | undefined;
}): void {
  const labels: MetricLabels = { toolName, outcome };
  if (taskId !== undefined) labels.taskId = taskId;
  if (task)
    labels.status = TASK_STATUSES.has(task.status) ? task.status : 'other';
  Metrics.addToCounter(Metric.MISSION_V2_TASK_WRITE_COUNT, 1, labels);
  if (!task) return;
  for (const kind of TASK_LINK_KINDS) {
    const count = task.links.filter((link) => kind in link).length;
    Metrics.addToCounter(Metric.MISSION_V2_TASK_LINK_COUNT, count, {
      toolName,
      kind,
      taskId: task.id,
    });
  }
}

/**
 * Runs one task write and reports its outcome once. `writtenTask` names the
 * task a successful write leaves, if any; a delete leaves none. A create has
 * no `taskId` until its write picks one, so its failures carry none.
 */
export async function trackTaskWrite<T>(
  {
    toolName,
    taskId,
    signal,
  }: {
    toolName: TaskWriteToolName;
    taskId?: string;
    signal: AbortSignal | undefined;
  },
  write: () => Promise<T>,
  writtenTask: (result: T) => WorkstreamTask | undefined
): Promise<T> {
  try {
    const result = await write();
    reportTaskWrite({
      toolName,
      outcome: MissionToolOutcome.Success,
      taskId: writtenTask(result)?.id ?? taskId,
      task: writtenTask(result),
    });
    return result;
  } catch (error) {
    reportTaskWrite({
      toolName,
      outcome: isAborted(error, signal)
        ? MissionToolOutcome.Aborted
        : MissionToolOutcome.Failure,
      taskId,
      task: undefined,
    });
    throw error;
  }
}
