import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import { WhoamiResponseSchema } from '@factory/common/api/cli';

import { CloudSyncOperation } from '@/services/enums';
import {
  ExitDeliveryOutcome,
  ExitDestination,
  ExitEnvelopeKind,
  ExitSpoolOperation,
} from '@/services/exitCourier/enums';

export const CloudSyncRequestSchema = z.object({
  operation: z.nativeEnum(CloudSyncOperation),
  sessionId: z.string(),
  route: z.nativeEnum(BackendRoute),
  body: z.string(),
  /** When the write was queued: each write ages out on its own clock. */
  createdAtMs: z.number(),
  /**
   * The account the write's session is bound to, when known. Replay sends
   * it only as that account.
   */
  userId: z.string().optional(),
});

/** Stamped by the spool on every envelope. */
const ExitEnvelopeStampSchema = z.object({
  createdAtMs: z.number(),
  /**
   * The organization the writing process was signed into, null without
   * one. Account-bound work is delivered only under the same organization.
   */
  organizationId: z.string().nullable(),
});

/** One line of a spool file. */
export const ExitEnvelopeSchema = z.discriminatedUnion('kind', [
  ExitEnvelopeStampSchema.extend({
    kind: z.literal(ExitEnvelopeKind.Http),
    destination: z.nativeEnum(ExitDestination),
    /** Base64, so binary and text payloads travel alike. */
    bodyBase64: z.string(),
  }),
  ExitEnvelopeStampSchema.extend({
    kind: z.literal(ExitEnvelopeKind.CloudSync),
    requests: z.array(CloudSyncRequestSchema),
    /** The whoami answer the exiting process routed by, once it had one. */
    whoami: WhoamiResponseSchema.optional(),
  }),
  ExitEnvelopeStampSchema.extend({
    kind: z.literal(ExitEnvelopeKind.Reap),
    pid: z.number().int().positive(),
    /** The pid leads a process group of its own, signalled as a whole. */
    processGroup: z.boolean(),
    /** How long the tree gets between SIGTERM and SIGKILL. */
    graceMs: z.number().nonnegative(),
    /**
     * When the root was spawned. On Windows it bounds which children of an
     * exited root were its own; without it none are reaped.
     */
    startedAtMs: z.number().optional(),
  }),
]);

export const ExitSpoolRequestSchema = z.discriminatedUnion('operation', [
  z.object({
    operation: z.literal(ExitSpoolOperation.Seal),
    envelopes: z.array(ExitEnvelopeSchema).min(1),
  }),
  z.object({ operation: z.literal(ExitSpoolOperation.DispatchOrphans) }),
]);

/** What one courier run did, left in the spool for the next session to log. */
export const ExitCourierReportSchema = z.object({
  /** Lines no envelope schema accepts, such as a spool from another CLI. */
  unparseable: z.number().int().nonnegative(),
  tallies: z.array(
    z.object({
      kind: z.nativeEnum(ExitEnvelopeKind),
      outcome: z.nativeEnum(ExitDeliveryOutcome),
      count: z.number().int().positive(),
    })
  ),
});
