import { z } from 'zod';

import { BackendRoute } from '@factory/common/api/backend';
import { WhoamiResponseSchema } from '@factory/common/api/cli';
import { CloudSyncLaneValueSchema } from '@factory/common/api/prem';
import { tolerantPinnedOptional } from '@factory/droid-sdk-core/protocol/shared';
import { OrgSettingsDiskCacheSchema } from '@factory/runtime/settings/schemas';

import { CloudSyncOperation } from '@/services/enums';
import {
  ExitDeliveryOutcome,
  ExitDestination,
  ExitEnvelopeKind,
  ExitSpoolOperation,
} from '@/services/exitCourier/enums';

const [statusLaneValue, titleLaneValue, settingsLaneValue] =
  CloudSyncLaneValueSchema.options;

/**
 * A status, title or settings lane value as a writer knows it. The manual
 * flag an automatic title kept, which it cannot know, is omitted and
 * matches whatever the lane holds there. A spool written before the flag
 * could be unknown reads as one that knows it.
 */
export const KnownLaneValueSchema = z.discriminatedUnion('type', [
  statusLaneValue,
  titleLaneValue.partial({ isManuallySet: true }),
  settingsLaneValue,
]);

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
  /**
   * For a status, title or settings write: the value the exiting process
   * last confirmed in the write's lane, so a courier whose write is refused
   * can tell whether another writer set the lane since.
   */
  confirmed: tolerantPinnedOptional(KnownLaneValueSchema.optional()),
  /**
   * The values the exiting process sent to that lane without hearing their
   * answers, so a courier refused while the lane holds one of them knows the
   * write it lost to was its process's own.
   */
  unanswered: tolerantPinnedOptional(z.array(KnownLaneValueSchema).optional()),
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

/** Factory's own collectors, which Factory telemetry consent governs. */
const FactoryDestinationSchema = z.enum([
  ExitDestination.FactoryEvents,
  ExitDestination.FactoryTraces,
  ExitDestination.FactoryMetrics,
  ExitDestination.ProductMetrics,
]);

/** The customer collector, which managed settings or the environment name. */
const CustomerDestinationSchema = z.enum([
  ExitDestination.CustomerTraces,
  ExitDestination.CustomerMetrics,
]);

/**
 * What `resolveCustomerSinkSource` names as configuring a customer sink:
 * an `OrgSettingsSourceRef`, or the environment. A kind this build does
 * not know fails the parse, so its request is never delivered.
 */
export const CustomerSinkSourceSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('api'),
    identity: OrgSettingsDiskCacheSchema.pick({
      orgId: true,
      userId: true,
      origin: true,
    }),
  }),
  z.object({ kind: z.literal('system-managed') }),
  z.object({ kind: z.literal('local-path'), path: z.string() }),
  z.object({ kind: z.literal('custom-url'), urlSha256: z.string() }),
  z.object({ kind: z.literal('environment') }),
]);

/** One line of a spool file. */
export const ExitEnvelopeSchema = z.discriminatedUnion('kind', [
  ExitEnvelopeStampSchema.extend({
    kind: z.literal(ExitEnvelopeKind.Http),
    destination: FactoryDestinationSchema,
    /** Base64, so binary and text payloads travel alike. */
    bodyBase64: z.string(),
  }),
  ExitEnvelopeStampSchema.extend({
    kind: z.literal(ExitEnvelopeKind.CustomerHttp),
    destination: CustomerDestinationSchema,
    bodyBase64: z.string(),
    /**
     * What configured the collector the exiting process sent to, named when
     * its client was built. The courier delivers the request only while
     * the same source configures the collector in its own process.
     */
    source: CustomerSinkSourceSchema,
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
    /**
     * The root's start token; with the pid it identifies the root. Absent
     * when its owner could not read one, and from an earlier CLI's reap.
     */
    startToken: z.string().optional(),
    /**
     * The descendants its owner recorded, in the group the pid leads or not:
     * the courier's own read decides which the group signal reaches. Absent
     * from an earlier CLI's reap.
     */
    descendants: z
      .array(
        z.object({ pid: z.number().int().positive(), startToken: z.string() })
      )
      .optional(),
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
