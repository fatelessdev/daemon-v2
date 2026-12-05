import { normalizeAutomationScheduleInput } from '@factory/common/api/v0/automations';
import { MetaError } from '@factory/logging/errors';

import type { LocalAutomationRunRecord } from '@/services/automations/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

import type { AutomationCreationSource } from '@factory/common/automations';
import type {
  AutomationEntry,
  DaemonDispatchAutomationRunResult,
} from '@factory/droid-sdk-core/protocol/daemon';

interface CreateLocalAutomationParams {
  id: string;
  name: string;
  instructions?: string;
  schedule: string;
  visualDescription?: string;
  memoryStrategy?: string;
  /** Model id persisted into HEARTBEAT.md frontmatter. */
  model?: string;
  /** Reasoning effort persisted into HEARTBEAT.md frontmatter. */
  reasoningEffort?: string;
  paused?: boolean;
  workstreamId?: string;
  /** Surface the creation originated from, persisted into frontmatter. */
  creationSource?: AutomationCreationSource;
  /** Session whose agent created the automation, persisted into frontmatter. */
  creationSessionId?: string;
  /** Existing session every run is delivered into, persisted into frontmatter. */
  targetSessionId?: string;
}

/**
 * `machineId` names a remote droid's machine whose own automations these
 * are; without one they are this machine's.
 */
export async function listLocalAutomations(
  machineId?: string
): Promise<AutomationEntry[]> {
  const controller =
    await getTuiDaemonAdapter().controllerForMachine(machineId);
  const { automations } = await controller.listAutomations();
  return automations.filter((automation) => automation.path !== '');
}

export async function getLocalAutomationHistory(
  id: string,
  machineId?: string,
  limit = 5
): Promise<LocalAutomationRunRecord[]> {
  const controller =
    await getTuiDaemonAdapter().controllerForMachine(machineId);
  const result = await controller.getAutomationHistory(id, limit);
  return result.runs;
}

export async function pauseLocalAutomation(
  id: string,
  machineId?: string
): Promise<void> {
  const controller =
    await getTuiDaemonAdapter().controllerForMachine(machineId);
  const result = await controller.pauseAutomation(id);
  if (!result.success) {
    throw new MetaError(result.error ?? 'Failed to pause automation', {
      reason: 'pause_local_automation_failed',
    });
  }
}

export async function resumeLocalAutomation(
  id: string,
  machineId?: string
): Promise<void> {
  const controller =
    await getTuiDaemonAdapter().controllerForMachine(machineId);
  const result = await controller.resumeAutomation(id);
  if (!result.success) {
    throw new MetaError(result.error ?? 'Failed to resume automation', {
      reason: 'resume_local_automation_failed',
    });
  }
}

export async function getLocalAutomation(
  id: string
): Promise<AutomationEntry | null> {
  const automations = await listLocalAutomations();
  // ListAutomations and the create and edit results lead with an
  // automation's uuid when it has one, so a lookup takes either.
  return (
    automations.find((automation) => automation.id === id) ??
    automations.find((automation) => automation.uuid === id) ??
    null
  );
}

/**
 * Whether a run handed to the local controller lands on a standalone daemon
 * that will own it after this session ends. False inside a plain TUI or exec,
 * where the controller is a daemon core hosted for this session alone.
 */
export function isOwningDaemonAvailable(): boolean {
  return getTuiDaemonAdapter().isHostedByStandaloneDaemon();
}

/**
 * Start a headless run of a local automation on the daemon hosting this
 * session, by slug or UUID. A `not_found` refusal and `dispatch_failed` come
 * back in the result rather than as errors.
 */
export async function dispatchLocalAutomationRun(
  id: string
): Promise<DaemonDispatchAutomationRunResult> {
  const controller =
    await getTuiDaemonAdapter().ensureConnectedAndGetController();
  return await controller.dispatchAutomationRun(id);
}

export async function deleteLocalAutomation(id: string): Promise<void> {
  const controller =
    await getTuiDaemonAdapter().ensureConnectedAndGetController();
  const result = await controller.deleteAutomation({
    automationId: id,
    automationDirName: id,
  });
  if (!result.success) {
    throw new MetaError(result.error ?? 'Failed to delete automation', {
      reason: 'delete_local_automation_failed',
    });
  }
}

/**
 * A daemon that predates shared-session delivery strips `targetSessionId`
 * from the create request and stores an ordinary automation, which would
 * start a new session on every run. Reads the automation back and deletes it
 * unless the read confirms the target persisted, including when the read
 * itself fails and the outcome is unknown.
 */
async function assertTargetSessionPersisted({
  id,
  targetSessionId,
}: {
  id: string;
  targetSessionId: string;
}): Promise<void> {
  let readError: unknown;
  try {
    const created = await getLocalAutomation(id);
    if (created?.targetSessionId === targetSessionId) return;
  } catch (cause) {
    readError = cause;
  }
  const unverified = readError !== undefined;
  const problem = unverified
    ? 'Could not confirm that the droid daemon kept the target session for the new automation'
    : 'The running droid daemon does not support delivering runs into a session';
  const retry = unverified
    ? 'try again.'
    : 'update droid and restart its daemon, then try again.';
  const reason = unverified
    ? 'local_automation_target_session_unverified'
    : 'local_daemon_target_session_unsupported';
  try {
    await deleteLocalAutomation(id);
  } catch (cause) {
    throw new MetaError(
      `${problem}, and removing the automation failed. Delete automation ${id}, then ${retry}`,
      { reason, cause: readError ?? cause }
    );
  }
  throw new MetaError(
    `${problem}, so the automation was removed. Please ${retry}`,
    { reason, ...(unverified ? { cause: readError } : {}) }
  );
}

export async function createLocalAutomation(
  params: CreateLocalAutomationParams,
  machineId?: string
): Promise<void> {
  // The daemon stores the schedule as sent, so a user-authored schedule is
  // admitted and written in the form every reader runs here, as every other
  // write is.
  const schedule = normalizeAutomationScheduleInput(params.schedule);
  if (schedule === null) {
    throw new MetaError(
      `Invalid schedule: "${params.schedule}". Enter a cron expression, or daily, weekly, or monthly.`,
      { reason: 'create_local_automation_invalid_schedule' }
    );
  }
  const controller =
    await getTuiDaemonAdapter().controllerForMachine(machineId);
  const result = await controller.createAutomation({
    id: params.id,
    name: params.name,
    schedule,
    instructions: params.instructions,
    visualDescription: params.visualDescription,
    memoryStrategy: params.memoryStrategy,
    ...(params.model ? { model: params.model } : {}),
    ...(params.reasoningEffort
      ? { reasoningEffort: params.reasoningEffort }
      : {}),
    ...(params.paused ? { paused: true } : {}),
    ...(params.workstreamId ? { workstreamId: params.workstreamId } : {}),
    creationSource: params.creationSource,
    ...(params.creationSessionId
      ? { creationSessionId: params.creationSessionId }
      : {}),
    ...(params.targetSessionId
      ? { targetSessionId: params.targetSessionId }
      : {}),
  });
  if (!result.success) {
    throw new MetaError(result.error ?? 'Failed to create automation', {
      reason: 'create_local_automation_failed',
    });
  }
  if (params.targetSessionId) {
    await assertTargetSessionPersisted({
      id: params.id,
      targetSessionId: params.targetSessionId,
    });
  }
}

interface EditLocalAutomationParams {
  id: string;
  name?: string;
  prompt?: string;
  /** New model id for HEARTBEAT.md frontmatter; empty string clears the pin. */
  model?: string;
  /** New cron or natural-language cadence for HEARTBEAT.md frontmatter. */
  schedule?: string;
  status?: 'active' | 'paused';
}

export async function editLocalAutomation(
  params: EditLocalAutomationParams
): Promise<void> {
  const controller =
    await getTuiDaemonAdapter().ensureConnectedAndGetController();
  if (params.name !== undefined) {
    const result = await controller.renameAutomation({
      automationId: params.id,
      automationDirName: params.id,
      newName: params.name,
    });
    if (!result.success) {
      throw new MetaError(result.error ?? 'Failed to rename automation', {
        reason: 'rename_local_automation_failed',
      });
    }
  }
  if (params.prompt !== undefined) {
    const result = await controller.updateAutomationPrompt({
      automationId: params.id,
      automationDirName: params.id,
      prompt: params.prompt,
    });
    if (!result.success) {
      throw new MetaError(
        result.error ?? 'Failed to update automation prompt',
        { reason: 'update_local_automation_prompt_failed' }
      );
    }
  }
  if (params.model !== undefined) {
    const result = await controller.updateAutomationModel({
      automationId: params.id,
      automationDirName: params.id,
      // The RPC clears the frontmatter key on null; an empty string from the
      // edit tool means "unpin back to the default model".
      model: params.model || null,
    });
    if (!result.success) {
      throw new MetaError(result.error ?? 'Failed to update automation model', {
        reason: 'update_local_automation_model_failed',
      });
    }
  }
  if (params.schedule !== undefined) {
    const result = await controller.updateAutomationSchedule({
      automationId: params.id,
      automationDirName: params.id,
      schedule: params.schedule,
    });
    if (!result.success) {
      throw new MetaError(
        result.error ?? 'Failed to update automation schedule',
        { reason: 'update_local_automation_schedule_failed' }
      );
    }
  }
  if (params.status === 'paused') {
    await pauseLocalAutomation(params.id);
  } else if (params.status === 'active') {
    await resumeLocalAutomation(params.id);
  }
}
