import { z } from 'zod';

import {
  DYNAMIC_CONFIG_SCHEMAS,
  LOCAL_SIGNALS_CONFIG,
} from '../../../feature-flags/constants';
import { FactoryTier } from '../../../organization/enums';
import { InferenceRegion } from '../../../shared/enums';
import { LocalSignalsIssueTrackerSchema } from '../../v0/local-signals/schemas';
import { WorkflowRuntime } from '../workflows/placement/enums';
import { SIGNALS_ASYNC_POLICY_BATCH_MAX } from './constants';

const OrganizationIdSchema = z.string().min(1).max(256);

export const SignalsAsyncPolicyRequestSchema = z.object({
  organizationIds: z
    .array(OrganizationIdSchema)
    .min(1)
    .max(SIGNALS_ASYNC_POLICY_BATCH_MAX),
});

/**
 * Everything the Prem-hosted Signals Async loop takes from Global for one
 * organization, resolved the way Global's own engine resolves it: the
 * Statsig gates and `local_signals_config_v0`, the admission verdict and
 * admissible classifier ladder, the hidden service account the loop runs
 * as (created here, so Global stays its creator), the first-consent billing
 * boundary, and the spend-cap decision from Global's ledger. Prem evaluates
 * none of these itself; it plans and classifies from this snapshot.
 */
export const SignalsAsyncPremPolicySchema = z.object({
  organization: z.object({
    rootOrgId: z.string(),
    orgName: z.string(),
    // An unknown tier from a newer control plane reads as none.
    factoryTier: z
      .nativeEnum(FactoryTier)
      .nullable()
      .or(z.string().transform(() => null)),
    // A region a newer control plane added reads as null; the loop retires
    // rather than classify in a region this deployment cannot place.
    inferenceRegion: z.nativeEnum(InferenceRegion).nullable().catch(null),
  }),
  /** `getSignalsAsyncAdmission`: enabled, or the first refused gate. */
  admission: z.object({
    enabled: z.boolean(),
    reason: z.string().nullable(),
  }),
  gates: z.object({
    signalsAsyncReclassification: z.boolean(),
    signalsAsyncPaidBilling: z.boolean(),
  }),
  localSignals: DYNAMIC_CONFIG_SCHEMAS[LOCAL_SIGNALS_CONFIG],
  /** The rubrics a planned sweep runs, with the version it is planned at. */
  rubrics: z.array(z.object({ rubricId: z.string(), version: z.string() })),
  // An issue tracker a newer control plane added reads as none.
  issueTracker: LocalSignalsIssueTrackerSchema.nullable().catch(null),
  /** Null when the name is held by a customer account; the loop then pauses. */
  serviceAccountId: z.string().nullable(),
  /** Admissible ladder in order; empty when `admission` refused on the ladder. */
  classifierModelIds: z.array(z.string()),
  /** The organization's first Advanced Analytics consent, Unix ms; null when unproven. */
  consentFirstEnabledAtMs: z.number().int().nullable(),
  /**
   * Global's spend-cap decision for billed slices. Null when the cap is not
   * consulted: paid billing is off for the organization.
   */
  spend: z
    .object({
      capped: z.boolean(),
      usedRatio: z.number(),
      cappedAt: z.string().nullable(),
    })
    .nullable(),
});

/**
 * One entry per requested organization. `placement` is the hosted runtime
 * the organization's loop belongs on, as the workflow-placement route
 * answers it, or `null` when Global could not decide and Prem must leave
 * the organization alone. `policy` is resolved only for a loop placed on
 * Prem; an organization placed on the backend needs nothing further from
 * Global to be released.
 */
export const SignalsAsyncPolicyResponseSchema = z.object({
  policies: z.array(
    z.object({
      organizationId: z.string(),
      // A runtime a newer control plane added reads as undecided, so Prem
      // leaves the organization alone.
      placement: z
        .enum([WorkflowRuntime.BackendVercel, WorkflowRuntime.PremVercel])
        .nullable()
        .catch(null),
      policy: SignalsAsyncPremPolicySchema.nullable(),
    })
  ),
});

/**
 * One run of Prem's Signals Async reconciler: loop records ensured for the
 * consenting organizations, or one organization planned. `planned` counts
 * organizations whose job the run wrote (or, on a dry run, would write);
 * `queued` those with a loop record left for the workflow-loop reconciler to
 * arm; `released` the jobs this Prem no longer hosts. `skipReasons` breaks
 * `skipped` down by the reason each organization was left alone.
 */
export const SignalsAsyncPlannerResponseSchema = z.object({
  liveRun: z.boolean(),
  scanned: z.number().int().nonnegative(),
  planned: z.number().int().nonnegative(),
  queued: z.number().int().nonnegative(),
  released: z.number().int().nonnegative(),
  skipped: z.number().int().nonnegative(),
  failed: z.number().int().nonnegative(),
  skipReasons: z.record(z.string(), z.number().int().nonnegative()),
});
