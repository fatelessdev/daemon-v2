import { z } from 'zod';

import {
  PR_AUTOFIX_BRANCH_BASE_REPOSITORY_LIMIT,
  PR_AUTOFIX_DELIVERY_LIMIT_OPTIONS,
  PR_AUTOFIX_MISSION_PR_URL_LIMIT,
} from './constants';
import { PrAutofixUnavailableReason } from './enums';

/** A delivery limit as read back; any positive count, so new choices still read. */
export const PrAutofixDeliveryLimitSchema = z.number().int().positive();

/** A delivery limit a caller may save: one of the offered choices. */
export const PrAutofixDeliveryLimitChoiceSchema = z
  .number()
  .int()
  .refine(
    (value) =>
      PR_AUTOFIX_DELIVERY_LIMIT_OPTIONS.some((option) => option === value),
    { message: 'Unsupported PR auto-fix delivery limit' }
  );

/**
 * Which kinds of PR activity auto-fix sends to the agent. A sub-option only
 * applies while its parent is on.
 */
export const PrAutofixUpdateTypesSchema = z.object({
  failedChecks: z.boolean(),
  /** Also failing checks that branch protection does not require (GitLab: jobs allowed to fail). */
  nonRequiredChecks: z.boolean(),
  reviewsAndComments: z.boolean(),
  /** Also reviews and comments from bot accounts. */
  botComments: z.boolean(),
  mergeConflicts: z.boolean(),
});

/** Body of `POST /api/v0/pr-autofix/subscriptions`. */
export const PrAutofixSubscriptionUpsertRequestSchema = z.object({
  sessionId: z.string().min(1),
  prUrl: z.string().url(),
  enabled: z.boolean(),
  /**
   * Set by the agent's automatic subscribe when it opens the PR. A PR that
   * already has a subscription keeps it unchanged, unless that one started
   * off for a write, and a new one starts from the mission's default, then
   * the owner's, instead of `enabled`.
   */
  initial: z.boolean().optional(),
});

/**
 * Body of `POST /api/v0/pr-autofix/write-subscriptions`: an agent's
 * automatic subscribe for a PR it wrote to but did not open, which starts
 * off. A PR that already has a subscription keeps it, unless that one also
 * started off for a write.
 */
export const PrAutofixWriteSubscriptionRequestSchema = z.object({
  sessionId: z.string().min(1),
  prUrl: z.string().url(),
});

/** One PR's auto-fix state as the session card shows it. */
export const PrAutofixSubscriptionSchema = z.object({
  prUrl: z.string(),
  enabled: z.boolean(),
  /** The subscription reached its delivery limit and sends nothing until re-enabled. */
  paused: z.boolean(),
  /**
   * Forwarded events after which it pauses, from its mission's or owner's
   * current choice. Absent from servers that predate the setting.
   */
  deliveryLimit: PrAutofixDeliveryLimitSchema.optional(),
});

/**
 * True when auto-fix is on for a local daemon's session but the machine it
 * runs on can't be reached: its owner has no computer registered on the
 * session's host, or that computer is off the relay because Remote Control
 * in the desktop app is off or the machine is offline. Updates reach the
 * session once it is back on the relay.
 */
const PrAutofixNeedsRemoteControlSchema = z.boolean().optional();

/**
 * Response of `POST /api/v0/pr-autofix/subscriptions`. Servers that predate
 * `needsRemoteControl` omit it, which says nothing about reachability.
 */
export const PrAutofixSubscriptionUpsertResponseSchema =
  PrAutofixSubscriptionSchema.extend({
    needsRemoteControl: PrAutofixNeedsRemoteControlSchema,
  });

/** Query of `GET /api/v0/pr-autofix/subscriptions`. */
export const PrAutofixSubscriptionListRequestSchema = z.object({
  sessionId: z.string().min(1),
});

/** Response of `GET /api/v0/pr-autofix/subscriptions`. */
export const PrAutofixSubscriptionListResponseSchema = z.object({
  subscriptions: z.array(PrAutofixSubscriptionSchema),
});

/** Query of `GET /api/v0/pr-autofix/branch-pull-requests`. */
export const PrAutofixBranchPullRequestsRequestSchema = z.object({
  sessionId: z.string().min(1),
  /** Web URL of the repository the session pushed the branch to. */
  repositoryUrl: z.string().url(),
  branch: z.string().min(1),
  /**
   * Web URLs of the checkout's other remotes, where a PR from a fork's
   * branch is opened.
   */
  baseRepositoryUrls: z
    .array(z.string().url())
    .max(PR_AUTOFIX_BRANCH_BASE_REPOSITORY_LIMIT),
});

/** Response of `GET /api/v0/pr-autofix/branch-pull-requests`. */
export const PrAutofixBranchPullRequestsResponseSchema = z.object({
  /** Open PRs whose head is the pushed branch; empty when there are none. */
  prUrls: z.array(z.string()),
});

/** Body of `PUT /api/v0/pr-autofix/defaults`. */
export const PrAutofixDefaultsUpdateRequestSchema = z.object({
  /** Whether PRs the owner's mission agents open start with auto-fix on, unless their mission says otherwise. */
  enabled: z.boolean(),
  /** The owner's delivery limit for their PRs, unless their mission says otherwise; absent leaves it unchanged. */
  deliveryLimit: PrAutofixDeliveryLimitChoiceSchema.optional(),
  /** The owner's update types for their PRs, unless their mission says otherwise; absent leaves them unchanged. */
  updateTypes: PrAutofixUpdateTypesSchema.optional(),
  /** Whether the owner's draft PRs start with auto-fix on, unless their mission says otherwise; absent leaves it unchanged. */
  includeDraftPrs: z.boolean().optional(),
});

/** Response of `GET` and `PUT` `/api/v0/pr-autofix/defaults`. */
export const PrAutofixDefaultsResponseSchema = z.object({
  /** Whether PRs the owner's mission agents open start with auto-fix on, unless their mission says otherwise. */
  enabled: z.boolean(),
  /**
   * The owner's delivery limit, applied to every PR whose mission has no
   * override, including PRs already subscribed. Absent from servers that
   * predate the setting.
   */
  deliveryLimit: PrAutofixDeliveryLimitSchema.optional(),
  /**
   * What the owner's PRs send, applied to every PR whose mission has no
   * override, including PRs already subscribed. Absent from servers that
   * predate the setting.
   */
  updateTypes: PrAutofixUpdateTypesSchema.optional(),
  /**
   * Whether a PR that is a draft when its agent opens it starts with auto-fix
   * on, for every PR whose mission has no override. When off, the PR starts
   * off and auto-fix turns on once it is marked ready for review. Absent from
   * servers that predate the setting.
   */
  includeDraftPrs: z.boolean().optional(),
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
  /**
   * Delivery limit for every PR the mission's agents opened or will open;
   * null follows the owner's default, absent leaves it unchanged.
   */
  deliveryLimitOverride:
    PrAutofixDeliveryLimitChoiceSchema.nullable().optional(),
  /**
   * Update types for every PR the mission's agents opened or will open; null
   * follows the owner's, absent leaves them unchanged.
   */
  updateTypesOverride: PrAutofixUpdateTypesSchema.nullable().optional(),
  /**
   * Whether draft PRs the mission's agents open start with auto-fix on; null
   * follows the owner's, absent leaves it unchanged.
   */
  includeDraftPrsOverride: z.boolean().nullable().optional(),
});

const PrAutofixUnavailableReasonSchema = z.nativeEnum(
  PrAutofixUnavailableReason
);

/** One requested pull request's auto-fix state for the caller. */
export const PrAutofixMissionPullRequestSchema =
  PrAutofixSubscriptionSchema.extend({
    /**
     * Agent session the PR's events go to; absent when nothing subscribed it,
     * when another user did, and while `startedOffForWrite`.
     */
    sessionId: z.string().optional(),
    /**
     * An agent subscribed the PR, off, because it wrote to the PR without
     * opening it, and nobody has changed it since. Such a PR reads as not set
     * up: only the user turns it on, for this mission's own agent.
     */
    startedOffForWrite: z.boolean().optional(),
    /**
     * While `startedOffForWrite`, the agent of the mission asked about that
     * wrote to the PR, which turning auto-fix on subscribes. Absent when the
     * write came from another mission, and from older servers.
     */
    writerSessionId: z.string().optional(),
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
  /**
   * The mission's own delivery limit; null follows `defaultDeliveryLimit`.
   * Absent, with `defaultDeliveryLimit`, from servers that predate the setting.
   */
  deliveryLimitOverride: PrAutofixDeliveryLimitSchema.nullable().optional(),
  /** The owner's delivery limit, which applies while `deliveryLimitOverride` is null. */
  defaultDeliveryLimit: PrAutofixDeliveryLimitSchema.optional(),
  /**
   * The mission's own update types; null follows `defaultUpdateTypes`.
   * Absent, with `defaultUpdateTypes`, from servers that predate the setting.
   */
  updateTypesOverride: PrAutofixUpdateTypesSchema.nullable().optional(),
  /** The owner's update types, which apply while `updateTypesOverride` is null. */
  defaultUpdateTypes: PrAutofixUpdateTypesSchema.optional(),
  /**
   * The mission's own draft PR choice; null follows `defaultIncludeDraftPrs`.
   * Absent, with `defaultIncludeDraftPrs`, from servers that predate the setting.
   */
  includeDraftPrsOverride: z.boolean().nullable().optional(),
  /** The owner's draft PR choice, which applies while `includeDraftPrsOverride` is null. */
  defaultIncludeDraftPrs: z.boolean().optional(),
  /** A reason that blocks auto-fix for every PR in the mission. A reason this build does not know is dropped. */
  unavailableReason:
    PrAutofixUnavailableReasonSchema.optional().catch(undefined),
  pullRequests: z.array(PrAutofixMissionPullRequestSchema),
});

/** Response of `PUT /api/v0/pr-autofix/missions`. */
export const PrAutofixMissionUpdateResponseSchema = z.object({
  override: z.boolean().nullable(),
  /** Absent from servers that predate the setting. */
  deliveryLimitOverride: PrAutofixDeliveryLimitSchema.nullable().optional(),
  /** Absent from servers that predate the setting. */
  updateTypesOverride: PrAutofixUpdateTypesSchema.nullable().optional(),
  /** Absent from servers that predate the setting. */
  includeDraftPrsOverride: z.boolean().nullable().optional(),
  /**
   * Set when this update turned auto-fix on for a mission whose local
   * orchestrator's machine can't be reached; absent from older servers.
   */
  needsRemoteControl: PrAutofixNeedsRemoteControlSchema,
});
