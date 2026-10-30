import { z } from 'zod';

import { PR_AUTOFIX_MISSION_PR_URL_LIMIT } from './constants';
import { PrAutofixUnavailableReason } from './enums';

/** Body of `POST /api/v0/pr-autofix/subscriptions`. */
export const PrAutofixSubscriptionUpsertRequestSchema = z.object({
  sessionId: z.string().min(1),
  prUrl: z.string().url(),
  enabled: z.boolean(),
  /**
   * Set by the agent's automatic subscribe when it opens the PR. A PR that
   * already has a subscription keeps it unchanged, and a new one starts from
   * the mission's default, then the owner's, instead of `enabled`.
   */
  initial: z.boolean().optional(),
});

/** One PR's auto-fix state as the session card shows it. */
export const PrAutofixSubscriptionSchema = z.object({
  prUrl: z.string(),
  enabled: z.boolean(),
  /** The subscription reached its delivery limit and sends nothing until re-enabled. */
  paused: z.boolean(),
});

/** Query of `GET /api/v0/pr-autofix/subscriptions`. */
export const PrAutofixSubscriptionListRequestSchema = z.object({
  sessionId: z.string().min(1),
});

/** Response of `GET /api/v0/pr-autofix/subscriptions`. */
export const PrAutofixSubscriptionListResponseSchema = z.object({
  subscriptions: z.array(PrAutofixSubscriptionSchema),
});

/** Body of `PUT /api/v0/pr-autofix/defaults`. */
export const PrAutofixDefaultsUpdateRequestSchema = z.object({
  /** Whether PRs the owner's mission agents open start with auto-fix on, unless their mission says otherwise. */
  enabled: z.boolean(),
});

/** Response of `GET` and `PUT` `/api/v0/pr-autofix/defaults`. */
export const PrAutofixDefaultsResponseSchema = z.object({
  /** Whether PRs the owner's mission agents open start with auto-fix on, unless their mission says otherwise. */
  enabled: z.boolean(),
});

/** Query of `GET /api/v0/pr-autofix/missions`. */
export const PrAutofixMissionRequestSchema = z.object({
  /** The orchestrator's session id. */
  missionId: z.string().min(1),
  /** Pull requests to report on; the response covers no others. */
  prUrls: z.array(z.string().url()).max(PR_AUTOFIX_MISSION_PR_URL_LIMIT),
});

/** Body of `PUT /api/v0/pr-autofix/missions`. */
export const PrAutofixMissionUpdateRequestSchema = z.object({
  /** The orchestrator's session id. */
  missionId: z.string().min(1),
  /** Auto-fix for PRs the mission's agents open from now on; null follows the owner's default. */
  override: z.boolean().nullable(),
});

const PrAutofixUnavailableReasonSchema = z.nativeEnum(
  PrAutofixUnavailableReason
);

/** One requested pull request's auto-fix state for the caller. */
export const PrAutofixMissionPullRequestSchema =
  PrAutofixSubscriptionSchema.extend({
    /** Agent session the PR's events go to; absent when nothing subscribed it. */
    sessionId: z.string().optional(),
    /** Why auto-fix cannot run for this PR, absent when it can. A reason this build does not know reads as not set up. */
    unavailableReason: PrAutofixUnavailableReasonSchema.optional().catch(
      PrAutofixUnavailableReason.NotSetUp
    ),
  });

/** Response of `GET /api/v0/pr-autofix/missions`. */
export const PrAutofixMissionResponseSchema = z.object({
  /** The mission's own choice for PRs its agents open from now on; null follows `defaultEnabled`. */
  override: z.boolean().nullable(),
  /** The owner's default, which applies while `override` is null. */
  defaultEnabled: z.boolean(),
  /** A reason that blocks auto-fix for every PR in the mission. A reason this build does not know is dropped. */
  unavailableReason:
    PrAutofixUnavailableReasonSchema.optional().catch(undefined),
  pullRequests: z.array(PrAutofixMissionPullRequestSchema),
});

/** Response of `PUT /api/v0/pr-autofix/missions`. */
export const PrAutofixMissionUpdateResponseSchema = z.object({
  override: z.boolean().nullable(),
});
