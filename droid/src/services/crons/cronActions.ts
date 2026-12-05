import { SESSION_GOAL_ID_PREFIX } from '@factory/droid-sdk-core/protocol/daemon';

import { intervalToCron } from '@/services/crons/loopSchedule';
import type {
  CreateSessionCronParams,
  EditCronParams,
} from '@/services/crons/types';
import { getTuiDaemonAdapter } from '@/services/daemon/TuiDaemonAdapter';

import type { DaemonSessionController } from '@factory/daemon-sdk';
import type { CronRecord } from '@factory/droid-sdk-core/protocol/daemon';

export async function createSessionCron(
  params: CreateSessionCronParams
): Promise<CronRecord> {
  const c = await getTuiDaemonAdapter().getCronControllerForSession(
    params.sessionId
  );
  const { cron } = await c.createCron({
    kind: 'session_prompt',
    source: 'loop_command',
    scope: {
      type: 'session',
      sessionId: params.sessionId,
      sessionCwd: params.sessionCwd,
    },
    schedule: {
      expression: intervalToCron(params.intervalMs),
      recurring: true,
    },
    runImmediately: true,
    runPolicy: { whenSessionInactive: 'hold' },
    payload: {
      type: 'prompt',
      prompt: params.prompt,
      target: { type: 'same_session' },
    },
  });
  return cron;
}

export async function editCron(
  params: EditCronParams
): Promise<CronRecord | null> {
  const c = await getTuiDaemonAdapter().getCronControllerForSession(
    params.sessionId
  );
  const { cron } = await c.updateCron({
    cronId: params.cronId,
    schedule: {
      expression: intervalToCron(params.intervalMs),
      recurring: true,
    },
    payload: {
      prompt: params.prompt,
    },
  });
  return cron;
}

/**
 * The session's loops on its machine, stopped ones included. Stays scoped to
 * the session: a machine-wide listing keeps every cancelled loop and can run
 * to megabytes, which stalls a relayed connection while it drains.
 */
export async function listSessionCrons(
  sessionId: string
): Promise<CronRecord[]> {
  const c = await getTuiDaemonAdapter().getCronControllerForSession(sessionId);
  const { crons } = await c.listCrons({ sessionId, includeInactive: true });
  return crons;
}

export async function pauseCron(
  cronId: string,
  sessionId?: string | null
): Promise<CronRecord | null> {
  const c = await getTuiDaemonAdapter().getCronControllerForSession(sessionId);
  const { cron } = await c.updateCron({ cronId, status: 'paused' });
  return cron;
}

export async function resumeCron(
  cronId: string,
  sessionId?: string | null
): Promise<CronRecord | null> {
  const c = await getTuiDaemonAdapter().getCronControllerForSession(sessionId);
  const { cron } = await c.updateCron({ cronId, status: 'active' });
  return cron;
}

export async function deleteCronAction(
  cronId: string,
  sessionId: string
): Promise<void> {
  const c = await getTuiDaemonAdapter().getCronControllerForSession(sessionId);
  await c.deleteCron({ cronId, sessionId });
}

/**
 * Cancels the timer or the goal a session has under an id, and says whether
 * it had one. Only a goal's id has the prefix, so the id alone says which.
 */
export async function cancelLoop(
  c: DaemonSessionController,
  sessionId: string,
  loopId: string
): Promise<boolean> {
  return loopId.startsWith(SESSION_GOAL_ID_PREFIX)
    ? (await c.cancelSessionGoal({ sessionId, goalId: loopId })).cancelled
    : (await c.deleteCron({ cronId: loopId, sessionId })).deleted;
}
