import z from 'zod';

import {
  JsonRpcBaseNotificationSchema,
  JsonRpcBaseRequestSchema,
} from '../../shared';
import { readableListSchema } from '../../shared/schemas';
import { MachineType } from '../enums';
import { DaemonDroidMethod, DaemonCronEvent } from './enums';
import { SessionGoalSchema } from './session-goals';

/**
 * `held` is retired: no daemon writes it any more, clients normalize it to
 * `paused` when an older daemon still returns it, and the daemon answers the
 * hold/resume session-cron requests as no-ops. The value, the
 * `heldAt`/`holdReason` fields, `runPolicy.whenSessionInactive` and both
 * requests stay on the wire only because shipped protocol surface cannot be
 * removed (see apps/scripts/src/protocol-manifest/README.md).
 */
export const CronStatusSchema = z.enum([
  'active',
  'held',
  'paused',
  'running',
  'error',
  'expired',
  'cancelled',
]);

export const CronKindSchema = z.enum(['session_prompt']);

const CronSourceSchema = z.enum([
  'loop_command',
  'cron_tool',
  'automation',
  'migration',
]);

/**
 * Workspace sandboxes have no Computer record to wake for scheduled runs. A
 * machine type this table does not list cannot schedule crons until it is
 * classified here.
 */
const MACHINE_SCHEDULES_CRONS: Record<MachineType, boolean> = {
  [MachineType.Local]: true,
  [MachineType.Computer]: true,
  [MachineType.Ephemeral]: false,
};

export function canMachineScheduleCrons(machineType: MachineType): boolean {
  return MACHINE_SCHEDULES_CRONS[machineType] === true;
}

const UserUpdatableCronStatusSchema = z.enum(['active', 'paused']);

export const CronScopeSchema = z.object({
  type: z.literal('session'),
  sessionId: z.string(),
  sessionCwd: z.string(),
  storageDir: z.string(),
});

export const CronCreateScopeSchema = z.object({
  type: z.literal('session'),
  sessionId: z.string(),
  sessionCwd: z.string(),
});

export const CronPayloadSchema = z.object({
  type: z.literal('prompt'),
  prompt: z.string().trim().min(1),
  target: z.object({
    type: z.literal('same_session'),
  }),
});

const CronRecordBaseSchema = z.object({
  version: z.literal(1),
  id: z.string(),
  status: CronStatusSchema,
  source: CronSourceSchema,
  schedule: z.object({
    expression: z.string().trim().min(1),
    recurring: z.boolean(),
    nextRunAt: z.string().optional(),
    firstFireGuardUntil: z.string().optional(),
    timezone: z.literal('UTC'),
  }),
  stats: z.object({
    fireCount: z.number().int().nonnegative(),
    lastRunAt: z.string().optional(),
    lastCompletedAt: z.string().optional(),
    lastError: z.string().optional(),
  }),
  createdAt: z.string(),
  updatedAt: z.string(),
  /**
   * When the cron expires on its own. Set for recurring session crons other
   * than standing automations on a Computer, which wakes for every boundary,
   * and renewed when the user resumes, reschedules, or edits the cron; absent,
   * the cron runs until it is stopped.
   */
  expiresAt: z.string().optional(),
  heldAt: z.string().optional(),
  holdReason: z.string().optional(),
});

export const CronRecordSchema = CronRecordBaseSchema.extend({
  kind: z.literal('session_prompt'),
  scope: CronScopeSchema,
  // Compatibility-only: the runtime no longer holds a cron when its session
  // is inactive. A tick with no live client is skipped and the cron waits
  // for its next boundary; nothing reads this field.
  runPolicy: z.object({
    whenSessionInactive: z.literal('hold'),
  }),
  payload: CronPayloadSchema,
});

export const DaemonListCronsRequestParamsSchema = z.object({
  sessionId: z.string().optional(),
  includeInactive: z.boolean().optional(),
});

export const DaemonListCronsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.LIST_CRONS),
  params: DaemonListCronsRequestParamsSchema,
});

export const DaemonListCronsResultSchema = z.object({
  crons: readableListSchema(CronRecordSchema),
  /**
   * The goal of the session the request names, when it has one the caller
   * may see. A daemon older than goals sends none.
   */
  goal: SessionGoalSchema.optional(),
});

export const DaemonCreateCronRequestParamsSchema = z.object({
  kind: z.literal('session_prompt'),
  source: CronSourceSchema,
  scope: CronCreateScopeSchema,
  schedule: z.object({
    expression: z.string().trim().min(1),
    recurring: z.boolean(),
  }),
  runImmediately: z.boolean().optional(),
  runPolicy: z
    .object({
      whenSessionInactive: z.literal('hold'),
    })
    .optional(),
  payload: CronPayloadSchema,
});

const CronUpdatePayloadPatchSchema = z
  .object({
    prompt: z.string().trim().min(1).optional(),
  })
  .strict();

export const DaemonUpdateCronRequestParamsSchema = z.object({
  cronId: z.string(),
  status: UserUpdatableCronStatusSchema.optional(),
  schedule: z
    .object({
      expression: z.string().trim().min(1),
      recurring: z.boolean(),
    })
    .optional(),
  payload: CronUpdatePayloadPatchSchema.optional(),
});

export const DaemonUpdateCronRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.UPDATE_CRON),
  params: DaemonUpdateCronRequestParamsSchema,
});

export const DaemonUpdateCronResultSchema = z.object({
  cron: CronRecordSchema.nullable(),
});

export const DaemonCreateCronRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.CREATE_CRON),
  params: DaemonCreateCronRequestParamsSchema,
});

export const DaemonCreateCronResultSchema = z.object({
  cron: CronRecordSchema,
});

export const DaemonDeleteCronRequestParamsSchema = z.object({
  cronId: z.string(),
  sessionId: z.string().optional(),
});

export const DaemonDeleteCronRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonDroidMethod.DELETE_CRON),
  params: DaemonDeleteCronRequestParamsSchema,
});

export const DaemonDeleteCronResultSchema = z.object({
  deleted: z.boolean(),
});

/**
 * Hold and resume are served as no-ops (`heldCount`/`resumedCount` 0): the
 * `held` state no longer exists, and older clients still send both on
 * session leave and load.
 */
export const DaemonHoldSessionCronsRequestParamsSchema = z.object({
  sessionId: z.string(),
  reason: z.string(),
});

export const DaemonHoldSessionCronsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.HOLD_SESSION_CRONS),
    params: DaemonHoldSessionCronsRequestParamsSchema,
  });

export const DaemonHoldSessionCronsResultSchema = z.object({
  heldCount: z.number().int().nonnegative(),
});

export const DaemonResumeSessionCronsRequestParamsSchema = z.object({
  sessionId: z.string(),
});

export const DaemonResumeSessionCronsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonDroidMethod.RESUME_SESSION_CRONS),
    params: DaemonResumeSessionCronsRequestParamsSchema,
  });

export const DaemonResumeSessionCronsResultSchema = z.object({
  resumedCount: z.number().int().nonnegative(),
});

export const DaemonCronStateChangedNotificationParamsSchema = z.object({
  reason: z.enum(['created', 'updated', 'deleted']),
  cronIds: z.array(z.string()),
  crons: readableListSchema(CronRecordSchema).optional().catch(undefined),
  /**
   * Session whose loop or goal state changed when no `crons` snapshot is
   * carried. Scopes shared-session delivery and session views without a
   * separate event.
   */
  sessionId: z.string().optional(),
});

export const DaemonCronStateChangedNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DaemonCronEvent.STATE_CHANGED),
    params: DaemonCronStateChangedNotificationParamsSchema,
  });
