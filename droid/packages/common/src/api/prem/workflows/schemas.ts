import { z } from 'zod';

import { wireRole } from '@factory/droid-sdk-core/protocol/shared/wire-role';

import {
  PrivateWorkflowKey,
  WorkflowIntakeKind,
  WorkflowIntakeStatus,
} from './enums';

/** Identifies the synthetic run started by the Vercel workflow smoke route. */
export const WorkflowSmokeResponseSchema = z.object({
  runId: z.string(),
});

/** Unknown data versions are retained, not rewritten through the v1 parser. */
export const WorkflowIntakeEnvelopeSchema = z
  .object({
    schemaVersion: z.number().int().positive().safe(),
    kind: z.nativeEnum(WorkflowIntakeKind),
    source: z.string().min(1).max(128),
    eventId: z.string().min(1).max(128),
  })
  .passthrough();

export const WorkflowIntakeRequestSchema = z.discriminatedUnion('kind', [
  WorkflowIntakeEnvelopeSchema.extend({
    schemaVersion: z.literal(1),
    kind: z.literal(WorkflowIntakeKind.Start),
    workflow: z.literal(PrivateWorkflowKey.Qualification),
  }).strict(),
  WorkflowIntakeEnvelopeSchema.extend({
    schemaVersion: z.literal(1),
    kind: z.literal(WorkflowIntakeKind.Resume),
    dispatchId: z.string().uuid(),
    marker: z.literal('resume'),
  }).strict(),
]);

export const WorkflowIntakeResponseSchema = z
  .object({
    id: z.string().uuid(),
    status: z.nativeEnum(WorkflowIntakeStatus),
    dispatchId: z.string().uuid().optional(),
    duplicate: z.boolean(),
  })
  .strict();

/** Metadata-only projection. Never expose hook tokens or SDK checkpoints. */
export const WorkflowStatusResponseSchema = z
  .object({
    id: z.string().uuid(),
    status: z.nativeEnum(WorkflowIntakeStatus),
    dispatchId: z.string().uuid().optional(),
    runStatus: z.string().optional(),
    createdAt: z.string().datetime(),
  })
  .strict();

export const WorkflowScheduleRequestSchema = z
  .object({
    schemaVersion: z.literal(1),
    enabled: z.boolean(),
    timing: z.discriminatedUnion('kind', [
      z
        .object({
          kind: z.literal('once'),
          at: z.string().datetime({ offset: true }),
        })
        .strict(),
      // Same five-field UTC cron conventions as automation schedules.
      z
        .object({
          kind: z.literal('cron'),
          expression: z.string().min(1).max(256),
        })
        .strict(),
    ]),
  })
  .strict();

export const WorkflowScheduleResponseSchema = z
  .object({
    id: z.string().uuid(),
    revision: z.string().uuid(),
    enabled: z.boolean(),
    nextDueAt: z.string().datetime().optional(),
  })
  .strict();

export const WorkflowListResponseSchema = z
  .object({
    events: z.array(WorkflowStatusResponseSchema).max(50),
    schedules: z.array(WorkflowScheduleResponseSchema).max(50),
  })
  .strict();

/** What the installation operator reads to keep each draining build's workers. */
export const WorkflowBuildsStatusResponseSchema = wireRole(
  z.object({
    schemaVersion: z.literal(1),
    builds: z.array(
      z.object({
        buildDigest: z.string(),
        state: z.string(),
        /** Images whose workers registered the build, newest last. */
        imageDigests: z.array(z.string()),
        /** A build's recorded qualification progress and result, if available. */
        qualification: z
          .object({
            status: z.string(),
            reason: z.string().nullable(),
            finishedAt: z.string().nullable(),
          })
          .nullable(),
      })
    ),
  }),
  'write'
);
