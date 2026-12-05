import { z } from 'zod';

import { FactoryRegion } from '../../../../shared/enums';
import {
  PREM_WORKFLOW_PLACEMENT_BATCH_MAX,
  WORKFLOW_LOOP_KEY_MAX_LENGTH,
  WORKFLOW_LOOP_RENEW_DUE_MAX_MS,
} from './constants';
import {
  AdminPremWorkflowSmokeAction,
  PremWorkflowKey,
  PremWorkflowSurface,
  WorkflowRuntime,
} from './enums';

const OrganizationIdSchema = z.string().min(1).max(256);
const RunIdSchema = z.string().min(1).max(256);
const LoopKeySchema = z.string().min(1).max(WORKFLOW_LOOP_KEY_MAX_LENGTH);
const LoopTokenSchema = z.string().min(1).max(512);

/** The two hosted runtimes, which the backend places runs and loops on. */
const HostedWorkflowRuntimeSchema = z.enum([
  WorkflowRuntime.BackendVercel,
  WorkflowRuntime.PremVercel,
]);

/**
 * A run the backend placed: the hosted runtime it lives on, its SDK run ID,
 * and, on Prem, the host it was started through. Private runs are never
 * addressed through a reference, so only the two hosted runtimes are named.
 */
export const WorkflowRunRefSchema = z.object({
  runtime: HostedWorkflowRuntimeSchema,
  runId: RunIdSchema,
  baseHost: z.string().optional(),
});

/** Arguments are validated against `PREM_WORKFLOWS` by the receiving system. */
export const PremWorkflowStartRequestSchema = z.object({
  organizationId: OrganizationIdSchema,
  workflowKey: z.nativeEnum(PremWorkflowKey),
  args: z.unknown(),
  expectedDeploymentVersion: z.string().min(1).max(256).optional(),
});

export const PremWorkflowStartResponseSchema = z.object({
  runId: z.string(),
  deploymentVersion: z.string().optional(),
});

export const PremWorkflowRunRequestSchema = z.object({
  organizationId: OrganizationIdSchema,
  runId: RunIdSchema,
});

export const PremWorkflowCancelResponseSchema = z.object({
  cancelled: z.boolean(),
});

/** `null` when the system has no run with that ID. */
export const PremWorkflowStatusResponseSchema = z.object({
  status: z.string().nullable(),
});

export const WorkflowLoopKeySchema = z.object({
  organizationId: OrganizationIdSchema,
  surface: z.nativeEnum(PremWorkflowSurface),
  loopKey: LoopKeySchema,
});

export const WorkflowLoopSchema = z.object({
  organizationId: z.string(),
  surface: z.string(),
  loopKey: z.string(),
  workflowKey: z.string(),
  runtime: z.string().nullable(),
  runId: z.string().nullable(),
  token: z.string().nullable(),
  definitionVersion: z.string().optional(),
  /** Build that confirmed this run, distinct from the registry policy revision. */
  deploymentVersion: z.string().optional(),
  state: z.string(),
  updatedAt: z.number(),
  // Run lease, in epoch milliseconds of the database clock. A run works only
  // while it holds the lease; a token change freezes the outgoing run's lease
  // into `previousLeaseExpiresAt`, which the next run waits out.
  leaseExpiresAt: z.number().nullable().optional(),
  previousLeaseExpiresAt: z.number().nullable().optional(),
  renewDueBy: z.number().nullable().optional(),
});

export const WorkflowLoopReadResponseSchema = z.object({
  loop: WorkflowLoopSchema.nullable(),
});

/**
 * Creates a loop record if absent and arms it on `placement`, which the
 * backend has already resolved. `backendDefinitionVersion` lets Prem record
 * which definition a loop it arms on the backend runs.
 */
export const WorkflowLoopPutRequestSchema = WorkflowLoopKeySchema.extend({
  workflowKey: z.nativeEnum(PremWorkflowKey),
  placement: HostedWorkflowRuntimeSchema,
  backendDefinitionVersion: z.string().min(1),
  backendDeploymentVersion: z.string().min(1).max(256).optional(),
});

/** One release pass, scoped to the runtime that just became current. */
export const WorkflowLoopReleaseRequestSchema = z.object({
  runtime: HostedWorkflowRuntimeSchema,
  deploymentVersion: z.string().min(1).max(256),
});

/**
 * Renews the run lease of the loop armed with `token`. `renewDueInMs` is how
 * soon the run promises its next renewal; past it, the reconciler restarts
 * the loop. A run at its lifetime limit renews with `0` to be restarted on
 * the next reconciler pass; that renewal ends its lease, so the successor
 * starts without waiting it out.
 */
export const WorkflowLoopRenewRequestSchema = WorkflowLoopKeySchema.extend({
  workflowKey: z.nativeEnum(PremWorkflowKey),
  token: LoopTokenSchema,
  renewDueInMs: z.number().int().min(0).max(WORKFLOW_LOOP_RENEW_DUE_MAX_MS),
});

/**
 * `outcome` is a `WorkflowLoopLeaseOutcome`. A reader treats a value it does
 * not know as superseded, so a run never works without a lease. `until` is
 * set for `wait`, in epoch milliseconds.
 */
export const WorkflowLoopRenewResponseSchema = z.object({
  outcome: z.string(),
  until: z.number().optional(),
});

export const WorkflowLoopMutationResponseSchema = z.object({
  loop: WorkflowLoopSchema,
});

/** Counts from one pass of Prem's workflow loop reconciler cron. */
export const WorkflowLoopReconcileResponseSchema = z.object({
  liveRun: z.boolean(),
  scanned: z.number(),
  handedOff: z.number(),
  rearmed: z.number(),
  skipped: z.number(),
  failed: z.number(),
  /** The pass stopped at its page or time budget with due loops left. */
  truncated: z.boolean(),
});

export const WorkflowPlacementRequestSchema = z.object({
  /** Prem's configured hosting region can differ from the Global API ingress. */
  factoryRegion: z.nativeEnum(FactoryRegion).optional(),
  entries: z
    .array(
      z.object({
        organizationId: OrganizationIdSchema,
        surface: z.nativeEnum(PremWorkflowSurface),
      })
    )
    .min(1)
    .max(PREM_WORKFLOW_PLACEMENT_BATCH_MAX),
});

/**
 * One placement per requested entry. `placement` is `null` when the backend
 * could not decide, and the caller must leave that organization alone;
 * `retryable` marks a null caused by a transient failure (an organization
 * read or a flag provider), which a retry may resolve.
 * `definitionVersions` holds the backend registry's definition version for
 * each workflow the backend can run.
 */
export const WorkflowPlacementResponseSchema = z.object({
  definitionVersions: z.record(z.string(), z.string()),
  deploymentVersion: z.string().optional(),
  /** Trusted regional alias used to verify a local Prem build before activation. */
  premBaseHost: z.string().optional(),
  placements: z.array(
    z.object({
      organizationId: z.string(),
      surface: z.string(),
      placement: z.string().nullable(),
      retryable: z.boolean().optional(),
    })
  ),
});

/** Body of the backend's Factory-internal Prem workflow smoke endpoint. */
export const AdminPremWorkflowSmokeRequestSchema = z.discriminatedUnion(
  'action',
  [
    z.object({ action: z.literal(AdminPremWorkflowSmokeAction.Start) }),
    z.object({
      action: z.literal(AdminPremWorkflowSmokeAction.Status),
      runRef: WorkflowRunRefSchema,
    }),
    z.object({
      action: z.literal(AdminPremWorkflowSmokeAction.Cancel),
      runRef: WorkflowRunRefSchema,
    }),
    z.object({
      action: z.literal(AdminPremWorkflowSmokeAction.StartLoop),
      loopKey: LoopKeySchema,
    }),
    z.object({
      action: z.literal(AdminPremWorkflowSmokeAction.StopLoop),
      loopKey: LoopKeySchema,
    }),
    z.object({
      action: z.literal(AdminPremWorkflowSmokeAction.ReadLoop),
      loopKey: LoopKeySchema,
    }),
  ]
);
