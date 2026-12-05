import { z } from 'zod';

import {
  isPostgresText,
  readableListSchema,
  wireRole,
} from '@factory/droid-sdk-core/protocol/shared';

import { GIT_OBJECT_ID_PATTERN } from '../shared/constants';
import { RepeatedQueryValueSchema } from '../shared/schemas';
import {
  PULL_REQUEST_HUNKS_BATCH_SIZE,
  PULL_REQUEST_LEASE_REVISION_PAIR_MESSAGE,
  PULL_REQUEST_LIST_MAX_LIMIT,
  PULL_REQUEST_METADATA_MAX_URLS,
  PULL_REQUEST_READS_MAX_READS,
  PULL_REQUEST_REPOSITORY_PATH_MAX_LENGTH,
  PULL_REQUEST_SEARCH_BRANCH_MAX_LENGTH,
  PULL_REQUEST_SEARCH_MAX_VALUES,
  PULL_REQUEST_SEARCH_TEXT_MAX_LENGTH,
  PULL_REQUEST_SEARCH_VIEWER_LOGIN,
  PULL_REQUEST_WALKTHROUGH_LIMITS,
} from './constants';
import {
  PullRequestArchitectureEdgeKind,
  PullRequestArchitectureNodeChange,
  PullRequestArchitectureNodeKind,
  PullRequestCheckStatus,
  PullRequestCommentChangeAction,
  PullRequestCommentMode,
  PullRequestDiffSide,
  PullRequestDiffUnavailableReason,
  PullRequestFieldGroup,
  PullRequestInboxSection,
  PullRequestInternalChangeCategory,
  PullRequestIssueCommentAction,
  PullRequestLayerValidationStatus,
  PullRequestLayerManifestGenerationStatus,
  PullRequestMergeBlockerKind,
  PullRequestMergeConflictState,
  PullRequestMergeMethod,
  PullRequestMergeState,
  PullRequestParticipantKind,
  PullRequestPendingReviewAction,
  PullRequestListSort,
  PullRequestReactionContent,
  PullRequestReadKind,
  PullRequestRepositoryOptionKind,
  PullRequestReviewDecision,
  PullRequestReviewEvent,
  PullRequestSearchChecksState,
  PullRequestSearchMissingField,
  PullRequestSearchReviewState,
  PullRequestSearchState,
  PullRequestSearchStatus,
  PullRequestState,
  PullRequestStateAction,
  PullRequestValidationCommentKind,
  PullRequestWalkthroughChangeImpact,
} from './enums';

import type { PullRequestDiffSegment } from './types';

/**
 * PR-owned lifecycle fields encoded in existing session tag metadata.
 *
 * @deprecated Written only by the daemon's manual walkthrough run. The PR
 * review page no longer starts walkthrough runs; CI generates walkthroughs
 * with the `pull-request-layer-manifest` skill. Kept for older clients until
 * telemetry shows no remaining callers.
 */
export const PullRequestLayerManifestGenerationMetadataSchema = z.object({
  generationStatus: z.nativeEnum(PullRequestLayerManifestGenerationStatus),
  generationStartedAt: z.coerce.number().finite().positive(),
  generationEndedAt: z.coerce.number().finite().positive().optional(),
});

export const PullRequestMetadataRequestSchema = z.object({
  urls: z.array(z.string().url()).max(PULL_REQUEST_METADATA_MAX_URLS),
});

/** Query contract of `POST /api/v1/pull-requests/metadata`. */
export const PullRequestMetadataQuerySchema = z.object({
  /**
   * Only the literal string `'true'` adds the summary fields. They are
   * opt-in because older clients parse entries strictly and would reject
   * the unknown keys.
   */
  summary: z.string().optional(),
});

export const PullRequestCommentImageSchema = z.object({
  height: z.number().int().positive().optional(),
  id: z.string().regex(/^[0-9a-f]{64}$/),
  /**
   * Short-lived proof that the requesting member may load this image, sent
   * back with its image request so the backend can skip re-authorizing it.
   */
  grant: z.string().min(1).max(16384).optional(),
  sourceUrl: z.string().url().max(8192),
  width: z.number().int().positive().optional(),
});

/**
 * A code host label as a list row shows it. The writer sends `color` as six
 * hex digits without a leading `#`, and leaves it out otherwise.
 */
const PullRequestLabelReadSchema = z.object({
  name: z.string(),
  color: z.string().optional(),
  description: z.string().optional(),
});

/**
 * Response contract of `POST /api/v1/pull-requests/metadata`. A key this
 * client does not know is dropped, so the server can add an entry or envelope
 * field without failing the batch on clients that shipped before it.
 */
export const PullRequestMetadataResponseSchema = z.object({
  /** Transient provider failures do not revoke retained metadata or review data. */
  failedUrls: z
    .array(z.string().url().max(2048))
    .max(PULL_REQUEST_METADATA_MAX_URLS)
    .optional(),
  pullRequests: z
    .array(
      z.object({
        baseRefSha: z.string().optional(),
        baseSha: z.string().optional(),
        body: z.string().optional(),
        bodyImages: z.array(PullRequestCommentImageSchema).optional(),
        headSha: z.string().optional(),
        /** The provider marks the open request as a draft. */
        isDraft: z.boolean().optional(),
        /**
         * The provider's labels, by name. Absent where they were not read,
         * as for GitLab, stored fallback entries, and older servers.
         */
        labels: readableListSchema(PullRequestLabelReadSchema).optional(),
        openedAt: z.string(),
        state: z.nativeEnum(PullRequestState),
        title: z.string().min(1).max(500),
        /**
         * Provider-side last-modified timestamp. Moves on pushes, comments,
         * reviews, and label or state changes; absent for stored fallback
         * entries.
         */
        updatedAt: z.string().optional(),
        url: z.string().url().max(2048),

        // Summary fields, served for `?summary=true` when the provider reads
        // them. Absent for stored fallback entries and older servers, which
        // read no GitLab author.
        // Checks can change without moving `updatedAt`.
        additions: z.number().int().nonnegative().optional(),
        /** Provider login; absent for deleted accounts. */
        author: z.string().optional(),
        authorAvatarUrl: z.string().optional(),
        /** Rollup of the head commit's checks; absent when it has none. */
        checkStatus: z.nativeEnum(PullRequestCheckStatus).optional(),
        /** Conversation comments, excluding review threads. */
        commentCount: z.number().int().nonnegative().optional(),
        deletions: z.number().int().nonnegative().optional(),
        /** As the `stats` group's `resolvedThreadCount` describes. */
        resolvedThreadCount: z.number().int().nonnegative().optional(),
        reviewThreadCount: z.number().int().nonnegative().optional(),
        /** As the `stats` group's `totalCommentCount` describes. */
        totalCommentCount: z.number().int().nonnegative().optional(),
      })
    )
    .max(PULL_REQUEST_METADATA_MAX_URLS),
  unavailableUrls: z
    .array(z.string().url().max(2048))
    .max(PULL_REQUEST_METADATA_MAX_URLS),
});

// ── Pull request field groups ──────────────────────────────────────────────
//
// `GET /api/v1/pull-requests` and `POST /api/v1/pull-requests/batch-get`
// return `PullRequestEntry`, holding only the field groups the request named.
// The group schemas are response schemas: they carry no limits, and a group
// this client cannot read reads as absent instead of failing the entry.

function toPullRequestFieldGroup(
  value: string
): PullRequestFieldGroup | undefined {
  return Object.values(PullRequestFieldGroup).find((group) => group === value);
}

/**
 * Field groups a read asks for. A value this server does not know is dropped
 * rather than refused, so a newer client still reads the groups it shares
 * with an older server and treats the rest as not read.
 */
const PullRequestFieldGroupListSchema = z
  .array(z.string().max(32))
  .max(16)
  .transform((values) => [
    ...new Set(
      values.flatMap((value) => {
        const group = toPullRequestFieldGroup(value);
        return group === undefined ? [] : [group];
      })
    ),
  ]);

/** `fields` as a comma-separated query value, such as `core,stats`. */
const PullRequestFieldGroupsQueryValueSchema = z
  .string()
  .max(256)
  .transform((value) =>
    value
      .split(',')
      .map((part) => part.trim())
      .filter((part) => part.length > 0)
  )
  .pipe(PullRequestFieldGroupListSchema);

/** `core`: what a list row shows about a pull request. */
const PullRequestCoreFieldsSchema = z.object({
  title: z.string(),
  state: z.nativeEnum(PullRequestState),
  /**
   * The provider marks the open request as a draft. Absent where it was not
   * read, such as for stored entries.
   */
  isDraft: z.boolean().optional(),
  /** Provider login; absent for deleted accounts. */
  author: z.string().optional(),
  authorAvatarUrl: z.string().optional(),
  openedAt: z.string(),
  /**
   * Provider-side last-modified timestamp. Moves on pushes, comments,
   * reviews, and label or state changes; absent for stored entries.
   */
  updatedAt: z.string().optional(),
  /**
   * The head branch, which holds the changes. Absent where it was not read,
   * such as for stored entries, and from older servers.
   */
  branch: z.string().optional(),
  /**
   * The branch the pull request merges into. Absent where it was not read,
   * such as for stored entries, and from older servers.
   */
  baseBranch: z.string().optional(),
});

/** `revision`: the commits that key diff, hunk, and layer reads. */
const PullRequestRevisionFieldsSchema = z.object({
  headSha: z.string(),
  /** The base commit the provider diffs against, where it reports one. */
  baseSha: z.string().optional(),
  /** The target branch's tip, where the provider reports it. */
  baseRefSha: z.string().optional(),
});

/** `stats`: totals the provider computes for the pull request. */
const PullRequestStatsFieldsSchema = z.object({
  /** Absent where the provider could not count the diff, as GitLab may not. */
  additions: z.number().optional(),
  deletions: z.number().optional(),
  /** Conversation comments, excluding review threads. */
  commentCount: z.number(),
  reviewThreadCount: z.number(),
  /**
   * The provider's count of every comment. Adding or deleting one moves it
   * where the provider leaves `updatedAt` alone, as GitLab does for a
   * deletion. Absent from older servers and where the provider gives none.
   */
  totalCommentCount: z.number().optional(),
  /**
   * How many threads the provider counts resolved. Resolving or reopening
   * one moves it where the provider leaves `updatedAt` alone, as GitLab does
   * when a thread is reopened and GitHub does for both. GitHub's is counted
   * from the threads the `merge` group reads, so it is absent unless that
   * group was read too, and for a pull request with more threads than that
   * read holds. Absent from older servers.
   */
  resolvedThreadCount: z.number().optional(),
});

/**
 * `status`: what the checks and reviewers say. Checks can change without
 * moving `updatedAt`.
 */
const PullRequestStatusFieldsSchema = z.object({
  /** Rollup of the head commit's checks; absent when it has none. */
  checkStatus: z.nativeEnum(PullRequestCheckStatus).optional().catch(undefined),
  /** Absent when the base branch's rules require no review. */
  reviewDecision: z
    .nativeEnum(PullRequestReviewDecision)
    .optional()
    .catch(undefined),
});

/** `labels`: the provider's labels on the pull request, by name. */
const PullRequestLabelsFieldsSchema = z.object({
  labels: readableListSchema(PullRequestLabelReadSchema),
});

const PullRequestDescriptionImageSchema = z.object({
  height: z.number().optional(),
  id: z.string(),
  /** Short-lived proof that the user may load the image; see the image route. */
  grant: z.string().optional(),
  sourceUrl: z.string(),
  width: z.number().optional(),
});

/** `description`: the body as written and the images it embeds. */
const PullRequestDescriptionFieldsSchema = z.object({
  body: z.string(),
  bodyImages: readableListSchema(PullRequestDescriptionImageSchema).optional(),
});

/**
 * One base-branch rule a pull request does not meet yet. A kind from a newer
 * server does not parse, so a list read with `readableListSchema` skips it.
 */
const PullRequestMergeBlockerSchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal(PullRequestMergeBlockerKind.Approvals),
    /** Approving reviews that count toward the requirement. */
    approvals: z.number(),
    required: z.number(),
  }),
  z.object({
    kind: z.literal(PullRequestMergeBlockerKind.CodeOwnerReview),
    /**
     * Logins of the code owners whose review is still requested, a team's as
     * `org/team-slug`. Absent when the provider does not name them all.
     */
    owners: z.array(z.string()).optional().catch(undefined),
    /**
     * How many code owner review requests are still open, when `owners`
     * does not name them all. Absent beside `owners`, and from an older
     * server.
     */
    requests: z.number().optional().catch(undefined),
  }),
  z.object({
    kind: z.literal(PullRequestMergeBlockerKind.LatestPushApproval),
  }),
  z.object({
    kind: z.literal(PullRequestMergeBlockerKind.UnresolvedConversations),
    /** Absent when the provider listed more conversations than were read. */
    count: z.number().optional(),
  }),
  z.object({
    kind: z.literal(PullRequestMergeBlockerKind.RequiredChecksFailed),
  }),
  z.object({
    kind: z.literal(PullRequestMergeBlockerKind.RequiredChecksPending),
  }),
]);

/**
 * Auto-merge, which merges the pull request once its requirements pass:
 * whether it is on, the method it merges with, and whether the viewer may
 * turn it on or off. Read from metadata and from an auto-merge change.
 */
export const PullRequestAutoMergeSchema = wireRole(
  z.object({
    enabled: z.boolean(),
    /** Absent while auto-merge is off. */
    mergeMethod: z
      .nativeEnum(PullRequestMergeMethod)
      .optional()
      .catch(undefined),
    viewerCanEnable: z.boolean(),
    viewerCanDisable: z.boolean(),
  }),
  'read'
);

/**
 * `merge`: whether the provider would merge the pull request now, and the
 * merge-box details behind that. While the provider is still computing it,
 * the details read as unknown and `isMergeable` as false.
 */
const PullRequestMergeFieldsSchema = z.object({
  isMergeable: z.boolean(),
  conflicts: z
    .nativeEnum(PullRequestMergeConflictState)
    .catch(PullRequestMergeConflictState.Unknown),
  mergeState: z
    .nativeEnum(PullRequestMergeState)
    .catch(PullRequestMergeState.Unknown),
  /**
   * The review decision behind the verdict, which GitLab reports only
   * through it. Absent when the verdict names none, and from servers that
   * reported it only in `status`.
   */
  reviewDecision: z
    .nativeEnum(PullRequestReviewDecision)
    .optional()
    .catch(undefined),
  blockers: readableListSchema(PullRequestMergeBlockerSchema)
    .optional()
    .catch(undefined),
  /** Absent where the provider offers no auto-merge, and from older backends. */
  autoMerge: PullRequestAutoMergeSchema.optional().catch(undefined),
  /**
   * The merge methods the provider accepts for the pull request, in
   * merge-menu order: those its repository enables, narrowed by its base
   * branch's rules. A method from a newer server is skipped, which offers
   * fewer methods rather than one this client cannot name. Absent where they
   * could not be read, and from older servers.
   */
  mergeMethods: readableListSchema(z.nativeEnum(PullRequestMergeMethod))
    .optional()
    .catch(undefined),
});

/**
 * `checks`: the head commit's checks by progress. `pending` counts checks
 * not yet finished, `failed` finished failures, `succeeded` finished
 * successes, and `total` every check. `succeeded` is absent from older
 * backends.
 */
export const PullRequestChecksFieldsSchema = z.object({
  failed: z.number(),
  pending: z.number(),
  succeeded: z.number().optional().catch(undefined),
  total: z.number(),
});

/**
 * `requiredChecks`: how many differently named checks the base branch
 * requires have failed on the head commit, and how many are still running.
 * A required check that has not reported yet counts in neither, and one
 * running again after a failure counts as running.
 */
const PullRequestRequiredChecksFieldsSchema = z.object({
  failed: z.number(),
  pending: z.number(),
});

/** Where a pull request sits in its provider stack. */
export const PullRequestStackMembershipSchema = z.object({
  /** The provider's number for the stack. */
  number: z.number(),
  /** How many pull requests the stack holds. */
  size: z.number(),
  /** 1 for the bottom pull request, which merges first. */
  position: z.number(),
  /** The branch the bottom pull request targets, which the stack merges into. */
  baseBranch: z.string(),
});

/** `stack`: where the pull request sits in its provider stack. */
const PullRequestStackFieldsSchema = z.object({
  /** Absent when the pull request belongs to no stack. */
  membership: PullRequestStackMembershipSchema.optional().catch(undefined),
});

/** One pull request of a stack, with what its merge waits on. */
export const PullRequestStackEntrySchema = PullRequestCoreFieldsSchema.pick({
  title: true,
  state: true,
  isDraft: true,
}).extend({
  url: z.string(),
  number: z.number(),
  /** Its head branch. */
  branch: z.string(),
  /** 1 for the bottom pull request, which merges first. */
  position: z.number(),
  /** Same rule as the entry's `merge.isMergeable`; absent once it is not open. */
  isMergeable: z.boolean().optional(),
  mergeStatus: PullRequestMergeFieldsSchema.pick({
    conflicts: true,
    mergeState: true,
  })
    .extend(PullRequestStatusFieldsSchema.pick({ reviewDecision: true }).shape)
    .optional()
    .catch(undefined),
  checkStatus: PullRequestStatusFieldsSchema.shape.checkStatus,
});

/**
 * `stackEntries`: every pull request in the stack, bottom first. Empty when
 * the pull request belongs to no stack.
 */
const PullRequestStackEntriesFieldsSchema = z.object({
  entries: readableListSchema(PullRequestStackEntrySchema),
});

/**
 * One pull request with the field groups its read returned. An absent group
 * was not read, or the provider cannot report it. `url` identifies the pull
 * request; `core` is always read.
 */
export const PullRequestEntrySchema = z.object({
  url: z.string(),
  core: PullRequestCoreFieldsSchema.optional().catch(undefined),
  revision: PullRequestRevisionFieldsSchema.optional().catch(undefined),
  stats: PullRequestStatsFieldsSchema.optional().catch(undefined),
  status: PullRequestStatusFieldsSchema.optional().catch(undefined),
  labels: PullRequestLabelsFieldsSchema.optional().catch(undefined),
  description: PullRequestDescriptionFieldsSchema.optional().catch(undefined),
  merge: PullRequestMergeFieldsSchema.optional().catch(undefined),
  checks: PullRequestChecksFieldsSchema.optional().catch(undefined),
  requiredChecks:
    PullRequestRequiredChecksFieldsSchema.optional().catch(undefined),
  stack: PullRequestStackFieldsSchema.optional().catch(undefined),
  stackEntries: PullRequestStackEntriesFieldsSchema.optional().catch(undefined),
});

/**
 * Body of `POST /api/v1/pull-requests/batch-get`: the named field groups for
 * pull requests the user can read, by URL.
 */
export const PullRequestBatchGetRequestSchema = z.object({
  urls: z.array(z.string().url().max(2048)).max(PULL_REQUEST_METADATA_MAX_URLS),
  /** Groups to read besides `core`, which every read returns. */
  fields: PullRequestFieldGroupListSchema.optional(),
  /**
   * Answers a GitHub rate limit on a read of GitHub pull requests alone with
   * a 429 and GitHub's wait. Without it the read keeps the pull requests it
   * read and lists the rest in `failedUrls`, as released clients expect; an
   * older server ignores it and answers that way too.
   */
  surfaceRateLimit: z.boolean().optional(),
});

/** Response of `POST /api/v1/pull-requests/batch-get`, in request order. */
export const PullRequestBatchGetResponseSchema = z.object({
  pullRequests: readableListSchema(PullRequestEntrySchema),
  /** Pull requests the provider refused or the user cannot open in Factory. */
  unavailableUrls: z.array(z.string()),
  /** Transient provider failures; data already read for them stays valid. */
  failedUrls: z.array(z.string()).optional(),
});

export const PullRequestImageRequestSchema = z.object({
  prUrl: z.string().url().max(2048),
  commentId: z.string().min(1).max(128),
  /** The image's `grant`, when its listing carried one. */
  grant: z.string().min(1).max(16384).optional(),
  imageId: z.string().regex(/^[0-9a-f]{64}$/),
});

/** Query contract of `GET /api/v1/pull-requests/file-image`. */
export const PullRequestFileImageQuerySchema = z.object({
  url: z.string().url().max(2048),
  path: z.string().min(1).max(1024),
  side: z.nativeEnum(PullRequestDiffSide),
  expectedBaseSha: z.string().min(1).max(128),
  expectedHeadSha: z.string().min(1).max(128),
  /** The side's entry in the omitted file's `imageGrants`, when present. */
  grant: z.string().min(1).max(8192).optional(),
});

/**
 * The revision guards a diff, hunks or layers read takes, whether from its
 * own route or from `POST /api/v1/pull-requests/reads`.
 */
const PullRequestRevisionGuardShape = {
  expectedBaseRefSha: z.string().optional(),
  expectedBaseSha: z.string().optional(),
  expectedHeadSha: z.string().optional(),
};

/** A page's `nextCursor`, verbatim; absent for the first page. */
const PullRequestDiffCursorSchema = z
  .string()
  .regex(/^\d{1,7}$/)
  .optional();

const PullRequestHunksPathsSchema = z
  .array(z.string().min(1))
  .min(1)
  .max(PULL_REQUEST_HUNKS_BATCH_SIZE);

/** Query contract of `GET /api/v1/pull-requests/diff`. */
export const PullRequestDiffQuerySchema = z.object({
  url: z.string().url().max(2048),
  cursor: PullRequestDiffCursorSchema,
  /** Only the literal string `'true'` bypasses the diff snapshot cache. */
  refresh: z.string().optional(),
  ...PullRequestRevisionGuardShape,
});

/** Query contract of `GET /api/v1/pull-requests/layers`. */
export const PullRequestLayersQuerySchema = z.object({
  url: z.string().url().max(2048),
  /**
   * Only the literal string `'true'`: the client draws any architecture node
   * kind and change, including ones added after it was built, so it gets the
   * diagram as stored.
   */
  anyArchitectureValue: z.string().optional(),
  ...PullRequestRevisionGuardShape,
});

/** Query contract of `GET /api/v1/pull-requests/hunks`. */
export const PullRequestHunksQuerySchema = z.object({
  url: z.string().url().max(2048),
  paths: PullRequestHunksPathsSchema,
  ...PullRequestRevisionGuardShape,
});

/** A full commit SHA, as providers name a pull request's commits. */
const PullRequestCommitShaSchema = z.string().regex(GIT_OBJECT_ID_PATTERN);

/** Query contract of `GET /api/v1/pull-requests/commit-diff`. */
export const PullRequestCommitDiffQuerySchema = z.object({
  url: z.string().url().max(2048),
  /** One of the commits the pull request's commits feed lists. */
  sha: PullRequestCommitShaSchema,
  cursor: PullRequestDiffCursorSchema,
});

/** Query contract of `GET /api/v1/pull-requests/commit-hunks`. */
export const PullRequestCommitHunksQuerySchema = z.object({
  url: z.string().url().max(2048),
  sha: PullRequestCommitShaSchema,
  paths: PullRequestHunksPathsSchema,
});

/**
 * Query contract shared by
 * `GET /api/v1/pull-requests/{comments,threads,checks,participants,timeline,commits}`.
 */
export const PullRequestFeedQuerySchema = z.object({
  url: z.string().url().max(2048),
  /** Only the literal string `'true'` bypasses the feed snapshot cache. */
  refresh: z.string().optional(),
});

/** Query contract of `GET /api/v1/pull-requests/viewer-actions`. */
export const PullRequestViewerActionsQuerySchema = z.object({
  url: z.string().url().max(2048),
  /**
   * Only the literal string `'true'` answers for this pull request alone:
   * off, with `read_only`, for a viewer who may only read it. Without it the
   * answer is the viewer's identity on the code host, which clients that
   * predate this parameter share across every pull request on the host.
   */
  perPullRequest: z.string().optional(),
});

const PullRequestReadIdSchema = z.string().min(1).max(64);

function pullRequestFeedReadSchema<Kind extends PullRequestReadKind>(
  kind: Kind
) {
  return z.object({
    id: PullRequestReadIdSchema,
    kind: z.literal(kind),
    /** Bypasses the feed snapshot cache, like the route's `refresh=true`. */
    refresh: z.boolean().optional(),
  });
}

/**
 * One read of `POST /api/v1/pull-requests/reads`, with the parameters the
 * route named by its `kind` takes. `id` names its event in the response.
 */
export const PullRequestReadSchema = z.discriminatedUnion('kind', [
  z.object({
    id: PullRequestReadIdSchema,
    kind: z.literal(PullRequestReadKind.BatchGet),
    /** Groups to read besides `core`, as `batch-get` takes them. */
    fields: PullRequestFieldGroupListSchema.optional(),
    /** As `batch-get` takes it. */
    surfaceRateLimit: z.boolean().optional(),
  }),
  z.object({
    id: PullRequestReadIdSchema,
    kind: z.literal(PullRequestReadKind.Diff),
    /** Bypasses the diff snapshot cache, like the route's `refresh=true`. */
    refresh: z.boolean().optional(),
    ...PullRequestRevisionGuardShape,
  }),
  z.object({
    id: PullRequestReadIdSchema,
    kind: z.literal(PullRequestReadKind.Layers),
    /** Like the route's `anyArchitectureValue=true`. */
    anyArchitectureValue: z.boolean().optional(),
    ...PullRequestRevisionGuardShape,
  }),
  pullRequestFeedReadSchema(PullRequestReadKind.Comments),
  pullRequestFeedReadSchema(PullRequestReadKind.Threads),
  pullRequestFeedReadSchema(PullRequestReadKind.Checks),
  pullRequestFeedReadSchema(PullRequestReadKind.Participants),
  pullRequestFeedReadSchema(PullRequestReadKind.Timeline),
  pullRequestFeedReadSchema(PullRequestReadKind.Commits),
  z.object({
    id: PullRequestReadIdSchema,
    kind: z.literal(PullRequestReadKind.ViewerActions),
    /** Like the route's `perPullRequest=true`. */
    perPullRequest: z.boolean().optional(),
  }),
  z.object({
    id: PullRequestReadIdSchema,
    kind: z.literal(PullRequestReadKind.AutomationState),
  }),
]);

/** Body of `POST /api/v1/pull-requests/reads`: reads of one pull request. */
export const PullRequestReadsRequestSchema = z.object({
  url: z.string().url().max(2048),
  reads: z
    .array(PullRequestReadSchema)
    .min(1)
    .max(PULL_REQUEST_READS_MAX_READS)
    .refine(
      (reads) => new Set(reads.map((read) => read.id)).size === reads.length,
      { message: 'Read ids must be unique' }
    ),
});

/**
 * One event of the `POST /api/v1/pull-requests/reads` stream: a read's body
 * exactly as its own route answers it, or the status, public error body and
 * `Retry-After` wait that route would have failed with.
 */
export const PullRequestReadRecordSchema = z.discriminatedUnion('ok', [
  z.object({ id: z.string(), ok: z.literal(true), value: z.unknown() }),
  z.object({
    id: z.string(),
    ok: z.literal(false),
    status: z.number(),
    error: z.record(z.string(), z.unknown()).optional(),
    // Added after the stream shipped; a backend that predates it omits it.
    retryAfterSeconds: z.number().int().nonnegative().optional(),
  }),
]);

export const PullRequestAutomationStateRequestSchema = z.object({
  url: z.string().url().max(2048),
});

// ── Pull-request layer manifests ───────────────────────────────────────────
//
// Agent-emitted partition of a PR's diff into named slices, stored as
// coordinates only (paths + line ranges keyed by the diff's SHAs) — never
// patch content. The CLI validates Git coverage; reads diagnose provider gaps;
// see `@factory/utils/pull-requests` for the validator.

/**
 * One slice of a file's changed lines. Without a range the segment covers
 * every changed line of the file (on `side` when given, both sides
 * otherwise); with a range it covers the changed lines within
 * `startLine..endLine` on `side`, numbered in that side's file version.
 * Deleted files are addressed by their old path; renamed files by their new
 * path on both sides.
 */
export const PullRequestDiffSegmentSchema = z
  .object({
    path: z.string().min(1).max(1024),
    side: z.nativeEnum(PullRequestDiffSide).optional(),
    startLine: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
  })
  .superRefine((segment, ctx) => {
    if ((segment.startLine === undefined) !== (segment.endLine === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'startLine and endLine must be provided together',
      });
      return;
    }
    if (segment.startLine !== undefined && segment.side === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'side is required when a line range is given',
      });
      return;
    }
    if (
      segment.startLine !== undefined &&
      segment.endLine !== undefined &&
      segment.endLine < segment.startLine
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'endLine must be >= startLine',
      });
    }
  });

const MAX_SECTION_SEGMENTS = 2000;

/**
 * Stored and submitted layers strip keys this build does not know, so a newer
 * writer's optional field cannot fail the whole manifest. That includes the
 * sublayer `summary` that older CLIs still send and that manifests saved
 * before it was dropped still hold.
 */
export const PullRequestSublayerSchema = z.object({
  id: z.string().min(1).max(PULL_REQUEST_WALKTHROUGH_LIMITS.sectionId),
  /** Free-form display name ("HTTP contract", "Retry unit tests", ...). */
  name: z.string().min(1).max(PULL_REQUEST_WALKTHROUGH_LIMITS.sectionName),
  segments: z
    .array(PullRequestDiffSegmentSchema)
    .min(1)
    .max(MAX_SECTION_SEGMENTS),
});

export const PullRequestPrimaryLayerSchema = PullRequestSublayerSchema.extend({
  /** Short prose introduction shown on the layer's card. */
  summary: z
    .string()
    .max(PULL_REQUEST_WALKTHROUGH_LIMITS.layerSummary)
    .optional(),
  /** When present, at least two sublayers must exactly cover this layer. */
  sublayers: z.array(PullRequestSublayerSchema).min(2).max(50).optional(),
});

/**
 * A parent's claims are exactly the union of its sublayers', so they collapse
 * to whole-file segments where any sublayer claims the whole file.
 */
function unionSublayerSegments(
  sublayers: ReadonlyArray<{ segments: PullRequestDiffSegment[] }>
): PullRequestDiffSegment[] {
  const segments = sublayers.flatMap((sublayer) => sublayer.segments);
  const wholeFiles = new Set(
    segments
      .filter(
        (segment) =>
          segment.side === undefined && segment.startLine === undefined
      )
      .map((segment) => segment.path)
  );
  const seen = new Set<string>();
  const union: PullRequestDiffSegment[] = [];
  for (const segment of segments) {
    const whole = wholeFiles.has(segment.path);
    const key = whole
      ? `file:${segment.path}`
      : `range:${JSON.stringify([segment.path, segment.side, segment.startLine, segment.endLine])}`;
    if (seen.has(key)) continue;
    seen.add(key);
    union.push(whole ? { path: segment.path } : segment);
  }
  return union;
}

/** Submitted parents with sublayers may omit their segments, which are derived. */
const PullRequestLayerManifestPrimaryLayerSchema =
  PullRequestPrimaryLayerSchema.extend({
    summary: PullRequestPrimaryLayerSchema.shape.summary.unwrap().min(1),
    segments: z
      .array(PullRequestDiffSegmentSchema)
      .max(MAX_SECTION_SEGMENTS)
      .optional(),
  }).transform(({ segments, ...layer }, ctx) => {
    const resolved = segments?.length
      ? segments
      : unionSublayerSegments(layer.sublayers ?? []);
    if (resolved.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['segments'],
        message: 'a layer without sublayers needs at least one segment',
      });
      return z.NEVER;
    }
    if (resolved.length > MAX_SECTION_SEGMENTS) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['segments'],
        message: `the sublayers' segments union to ${resolved.length} parent segments, more than ${MAX_SECTION_SEGMENTS}`,
      });
      return z.NEVER;
    }
    return { ...layer, segments: resolved };
  });

// ── Walkthrough insights ──────────────────────────────────────────────────
//
// Optional manifest sections that explain what the PR changes for users and
// how its code fits together. Every claim points at code, never at PR prose.
// Stored manifests are read by older and newer servers, so the read shapes
// carry no limits, fall back on unknown enum values, and read every list,
// including refs, with `readableListSchema`; the Prem reader logs how many
// items it skipped. Submission shapes own the limits and structural rules.

/**
 * A code location backing a walkthrough claim. `side` defaults to `new`
 * (head commit); `old` addresses the base, which is how "before" behavior
 * and removed code are cited. Without `line` the ref cites the whole file;
 * `line` alone cites one line, and `line` through `endLine` a block. Lines
 * are 1-based in that side's file.
 */
export const PullRequestCodeRefSchema = z.object({
  path: z.string(),
  side: z.nativeEnum(PullRequestDiffSide).optional().catch(undefined),
  line: z.number().int().optional(),
  endLine: z.number().int().optional(),
  symbol: z.string().optional(),
});

const PullRequestCodeRefSubmissionSchema = z
  .object({
    path: z.string().min(1).max(1024),
    side: z.nativeEnum(PullRequestDiffSide).optional(),
    line: z.number().int().min(1).optional(),
    endLine: z.number().int().min(1).optional(),
    symbol: z
      .string()
      .min(1)
      .max(PULL_REQUEST_WALKTHROUGH_LIMITS.refSymbol)
      .optional(),
  })
  .superRefine((ref, ctx) => {
    if (ref.endLine === undefined) return;
    if (ref.line === undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endLine'],
        message: 'endLine needs line, the first line of the range',
      });
    } else if (ref.endLine <= ref.line) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['endLine'],
        message: `endLine ${ref.endLine} must come after line ${ref.line}; omit endLine to cite one line`,
      });
    }
  });

/**
 * One user-visible behavior change. `after` is the behavior at the head;
 * `before` is set only when the change alters behavior users already had.
 */
export const PullRequestProductChangeSchema = z.object({
  id: z.string(),
  title: z.string(),
  impact: z
    .nativeEnum(PullRequestWalkthroughChangeImpact)
    .catch(PullRequestWalkthroughChangeImpact.Minor),
  /** Where users meet the change: a page, command, API, or setting. */
  surface: z.string(),
  before: z.string().optional(),
  after: z.string(),
  refs: readableListSchema(PullRequestCodeRefSchema),
});

const PullRequestProductChangeSubmissionSchema = z.object({
  id: z.string().min(1).max(PULL_REQUEST_WALKTHROUGH_LIMITS.changeId),
  title: z.string().min(1).max(PULL_REQUEST_WALKTHROUGH_LIMITS.changeTitle),
  impact: z.nativeEnum(PullRequestWalkthroughChangeImpact),
  surface: z.string().min(1).max(PULL_REQUEST_WALKTHROUGH_LIMITS.changeSurface),
  before: z
    .string()
    .min(1)
    .max(PULL_REQUEST_WALKTHROUGH_LIMITS.changeText)
    .optional(),
  after: z.string().min(1).max(PULL_REQUEST_WALKTHROUGH_LIMITS.changeText),
  refs: z
    .array(PullRequestCodeRefSubmissionSchema)
    .min(1)
    .max(PULL_REQUEST_WALKTHROUGH_LIMITS.refsPerItem),
});

/**
 * One change users cannot notice that a reviewer, operator, or later change
 * still has to account for. `whyItMatters` names who is affected and how;
 * an unknown `category` reads as none.
 */
export const PullRequestInternalChangeSchema = z.object({
  id: z.string(),
  title: z.string(),
  category: z
    .nativeEnum(PullRequestInternalChangeCategory)
    .optional()
    .catch(undefined),
  impact: z
    .nativeEnum(PullRequestWalkthroughChangeImpact)
    .catch(PullRequestWalkthroughChangeImpact.Minor),
  summary: z.string(),
  whyItMatters: z.string(),
  refs: readableListSchema(PullRequestCodeRefSchema),
});

const PullRequestInternalChangeSubmissionSchema = z.object({
  id: z.string().min(1).max(PULL_REQUEST_WALKTHROUGH_LIMITS.changeId),
  title: z.string().min(1).max(PULL_REQUEST_WALKTHROUGH_LIMITS.changeTitle),
  category: z.nativeEnum(PullRequestInternalChangeCategory),
  impact: z.nativeEnum(PullRequestWalkthroughChangeImpact),
  summary: z.string().min(1).max(PULL_REQUEST_WALKTHROUGH_LIMITS.changeText),
  whyItMatters: z
    .string()
    .min(1)
    .max(PULL_REQUEST_WALKTHROUGH_LIMITS.changeText),
  refs: z
    .array(PullRequestCodeRefSubmissionSchema)
    .min(1)
    .max(PULL_REQUEST_WALKTHROUGH_LIMITS.refsPerItem),
});

export const PullRequestArchitectureNodeSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z
    .nativeEnum(PullRequestArchitectureNodeKind)
    .catch(PullRequestArchitectureNodeKind.Module),
  change: z
    .nativeEnum(PullRequestArchitectureNodeChange)
    .catch(PullRequestArchitectureNodeChange.Context),
  /** Band the node is drawn in, such as "Frontend" or "Backend". */
  group: z.string().optional(),
  description: z.string().optional(),
  /**
   * The declarations a node stands for, such as the components "Provider
   * cards" groups, or a route family's operations. A member that refs cite
   * with its name as `symbol` links to the walkthrough sections those refs
   * do.
   */
  members: readableListSchema(z.string()).optional(),
  refs: readableListSchema(PullRequestCodeRefSchema).optional(),
});

export const PullRequestArchitectureEdgeSchema = z.object({
  from: z.string(),
  to: z.string(),
  kind: z
    .nativeEnum(PullRequestArchitectureEdgeKind)
    .optional()
    .catch(undefined),
  label: z.string().optional(),
});

/** Components, routes, hooks, and services the PR touches, and their calls. */
export const PullRequestArchitectureSchema = z.object({
  nodes: readableListSchema(PullRequestArchitectureNodeSchema),
  edges: readableListSchema(PullRequestArchitectureEdgeSchema),
});

const PullRequestArchitectureSubmissionSchema = z.object({
  nodes: z
    .array(
      z.object({
        id: z
          .string()
          .min(1)
          .max(PULL_REQUEST_WALKTHROUGH_LIMITS.architectureNodeId),
        label: z
          .string()
          .min(1)
          .max(PULL_REQUEST_WALKTHROUGH_LIMITS.architectureNodeLabel),
        /** A kind this build does not know, such as a newer CLI's, is stored as a module. */
        kind: z
          .nativeEnum(PullRequestArchitectureNodeKind)
          .catch(PullRequestArchitectureNodeKind.Module),
        change: z.nativeEnum(PullRequestArchitectureNodeChange),
        group: z
          .string()
          .min(1)
          .max(PULL_REQUEST_WALKTHROUGH_LIMITS.architectureNodeGroup)
          .optional(),
        description: z
          .string()
          .min(1)
          .max(PULL_REQUEST_WALKTHROUGH_LIMITS.architectureNodeDescription)
          .optional(),
        members: z
          .array(
            z
              .string()
              .min(1)
              .max(PULL_REQUEST_WALKTHROUGH_LIMITS.architectureNodeMember)
          )
          .min(1)
          .max(PULL_REQUEST_WALKTHROUGH_LIMITS.architectureNodeMembers)
          .optional(),
        refs: z
          .array(PullRequestCodeRefSubmissionSchema)
          .max(PULL_REQUEST_WALKTHROUGH_LIMITS.refsPerItem)
          .optional(),
      })
    )
    .min(2)
    .max(PULL_REQUEST_WALKTHROUGH_LIMITS.architectureNodes),
  edges: z
    .array(
      z.object({
        from: z
          .string()
          .min(1)
          .max(PULL_REQUEST_WALKTHROUGH_LIMITS.architectureNodeId),
        to: z
          .string()
          .min(1)
          .max(PULL_REQUEST_WALKTHROUGH_LIMITS.architectureNodeId),
        /** A kind this build does not know, such as a newer CLI's, is dropped. */
        kind: z
          .nativeEnum(PullRequestArchitectureEdgeKind)
          .optional()
          .catch(undefined),
        label: z
          .string()
          .min(1)
          .max(PULL_REQUEST_WALKTHROUGH_LIMITS.architectureEdgeLabel),
      })
    )
    .max(PULL_REQUEST_WALKTHROUGH_LIMITS.architectureEdges),
});

/**
 * Messages locate items by path and never quote their ids or labels: the
 * backend logs validation errors, and those are user content.
 */
function validateWalkthroughInsights(
  manifest: {
    productChanges?: { id: string }[];
    internalChanges?: { id: string }[];
    architecture?: z.infer<typeof PullRequestArchitectureSubmissionSchema>;
  },
  ctx: z.RefinementCtx
): void {
  for (const [field, noun] of [
    ['productChanges', 'product change'],
    ['internalChanges', 'internal change'],
  ] as const) {
    const ids = new Set<string>();
    for (const [index, change] of (manifest[field] ?? []).entries()) {
      if (ids.has(change.id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: [field, index, 'id'],
          message: `duplicate ${noun} id`,
        });
      }
      ids.add(change.id);
    }
  }

  const architecture = manifest.architecture;
  if (!architecture) return;
  const nodeIds = new Set<string>();
  const groupNodes = new Map<string | undefined, number[]>();
  for (const [index, node] of architecture.nodes.entries()) {
    if (nodeIds.has(node.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['architecture', 'nodes', index, 'id'],
        message: 'duplicate architecture node id',
      });
    }
    nodeIds.add(node.id);
    const members = groupNodes.get(node.group) ?? [];
    members.push(index);
    groupNodes.set(node.group, members);
    // Changed nodes must link into the diff; context and external nodes may not exist in it.
    if (
      node.change !== PullRequestArchitectureNodeChange.Context &&
      node.kind !== PullRequestArchitectureNodeKind.External &&
      !node.refs?.length
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['architecture', 'nodes', index, 'refs'],
        message: 'changed architecture node needs at least one code ref',
      });
    }
  }
  if (
    architecture.nodes.every(
      (node) => node.change === PullRequestArchitectureNodeChange.Context
    )
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['architecture', 'nodes'],
      message: 'architecture must include at least one changed node',
    });
  }
  if (groupNodes.size > PULL_REQUEST_WALKTHROUGH_LIMITS.architectureGroups) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['architecture', 'nodes'],
      message: `architecture uses ${groupNodes.size} groups; use at most ${PULL_REQUEST_WALKTHROUGH_LIMITS.architectureGroups} (ungrouped nodes count as one group)`,
    });
  }
  const perGroup = PULL_REQUEST_WALKTHROUGH_LIMITS.architectureNodesPerGroup;
  for (const [group, members] of groupNodes) {
    // The first node past the limit locates the group without naming it.
    const overflow = members[perGroup];
    if (overflow === undefined) continue;
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['architecture', 'nodes', overflow, 'group'],
      message:
        group === undefined
          ? `${members.length} nodes have no group; use at most ${perGroup} ungrouped nodes`
          : `${members.length} nodes share this node's group; use at most ${perGroup} per group`,
    });
  }
  const edgeKeys = new Set<string>();
  for (const [index, edge] of architecture.edges.entries()) {
    for (const end of ['from', 'to'] as const) {
      if (!nodeIds.has(edge[end])) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['architecture', 'edges', index, end],
          message: `edge ${end} references an unknown node`,
        });
      }
    }
    if (edge.from === edge.to) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['architecture', 'edges', index],
        message: 'edge cannot connect a node to itself',
      });
    }
    const key = `${edge.from}\u0000${edge.to}`;
    if (edgeKeys.has(key)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['architecture', 'edges', index],
        message: 'duplicate edge: another edge has the same from and to',
      });
    }
    edgeKeys.add(key);
  }
  // An unconnected card says nothing about how the change fits together
  // and pushes the connected cards apart.
  const connected = new Set(
    architecture.edges.flatMap((edge) => [edge.from, edge.to])
  );
  for (const [index, node] of architecture.nodes.entries()) {
    if (!connected.has(node.id)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['architecture', 'nodes', index],
        message: 'architecture node has no edges; connect it or leave it out',
      });
    }
  }
}

/** Exact provider revision a manifest describes. */
export const PullRequestRevisionSchema = z.object({
  baseSha: z.string().min(1).max(64),
  headSha: z.string().min(1).max(64),
});

/**
 * Identifies one generation run. `leaseId` keeps its name from the retired
 * generation lease; `manifest-begin` mints it, and a submit carrying the same
 * pair as the accepted manifest is a replay.
 */
export const PullRequestLayerManifestLeaseIdentitySchema = z.object({
  sessionId: z.string().uuid(),
  leaseId: z.string().uuid(),
});

function validateUniqueLayerIds(
  manifest: {
    primaryLayers: {
      id: string;
      sublayers?: { id: string }[];
    }[];
  },
  ctx: z.RefinementCtx
): void {
  // Validation reports are keyed by layer/sublayer id, so ids must be
  // unique across the whole manifest.
  const seen = new Set<string>();
  for (const layer of manifest.primaryLayers) {
    for (const id of [
      layer.id,
      ...(layer.sublayers ?? []).map((sublayer) => sublayer.id),
    ]) {
      if (seen.has(id)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: `duplicate layer id: ${id}`,
        });
      }
      seen.add(id);
    }
  }
}

/**
 * Postgres cannot store NUL or an unpaired UTF-16 surrogate in JSONB text, so
 * a manifest containing either could never be saved.
 */
function rejectPostgresUnsupportedText(
  value: unknown,
  ctx: z.RefinementCtx,
  path: (string | number)[] = []
): void {
  if (typeof value === 'string') {
    if (!isPostgresText(value)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path,
        message:
          'text cannot contain NUL characters (\\u0000) or unpaired surrogates',
      });
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) =>
      rejectPostgresUnsupportedText(item, ctx, [...path, index])
    );
    return;
  }
  if (typeof value === 'object' && value !== null) {
    for (const [key, item] of Object.entries(value)) {
      rejectPostgresUnsupportedText(item, ctx, [...path, key]);
    }
  }
}

const PullRequestLayerManifestObjectSchema = PullRequestRevisionSchema.extend({
  prUrl: z.string().url().max(2048),
  /** Prose introduction to the whole layer manifest, shown before the layers. */
  overview: z.string().max(PULL_REQUEST_WALKTHROUGH_LIMITS.overview).optional(),
  /**
   * Legacy Mermaid source shown after the overview. Still read for manifests
   * written before `architecture` replaced it.
   */
  diagram: z.string().min(1).max(10_000).optional(),
  /** Before/after product behavior. Empty means the PR changes internals only. */
  productChanges: readableListSchema(PullRequestProductChangeSchema).optional(),
  /** Changes users cannot notice that still matter. Empty means none do. */
  internalChanges: readableListSchema(
    PullRequestInternalChangeSchema
  ).optional(),
  architecture: PullRequestArchitectureSchema.optional(),
  primaryLayers: z
    .array(PullRequestPrimaryLayerSchema)
    .min(1)
    .max(PULL_REQUEST_WALKTHROUGH_LIMITS.primaryLayers),
  /**
   * Legacy closing synthesis shown after the last layer. Older CLIs still
   * send it; the sectioned overview and architecture replaced it.
   */
  howItFitsTogether: z.string().max(4000).optional(),
});

/**
 * Stored/read shape, including manifests written before narration was
 * required. Strips keys a newer writer added.
 */
export const PullRequestLayerManifestSchema =
  PullRequestLayerManifestObjectSchema.superRefine(validateUniqueLayerIds);

/** Complete narrated layer manifest with its resolved or tool-bound PR target. */
export const PullRequestLayerManifestSubmissionSchema =
  PullRequestLayerManifestObjectSchema.extend({
    overview: PullRequestLayerManifestObjectSchema.shape.overview
      .unwrap()
      .min(1),
    productChanges: z
      .array(PullRequestProductChangeSubmissionSchema)
      .max(PULL_REQUEST_WALKTHROUGH_LIMITS.productChanges)
      .optional(),
    internalChanges: z
      .array(PullRequestInternalChangeSubmissionSchema)
      .max(PULL_REQUEST_WALKTHROUGH_LIMITS.internalChanges)
      .optional(),
    architecture: PullRequestArchitectureSubmissionSchema.optional(),
    primaryLayers: z
      .array(PullRequestLayerManifestPrimaryLayerSchema)
      .min(1)
      .max(PULL_REQUEST_WALKTHROUGH_LIMITS.primaryLayers),
  }).superRefine((manifest, ctx) => {
    validateUniqueLayerIds(manifest, ctx);
    rejectPostgresUnsupportedText(manifest, ctx);
    validateWalkthroughInsights(manifest, ctx);
  });

/** Agent submission content before the canonical PR target is attached. */
export const PullRequestLayerManifestContentSchema =
  PullRequestLayerManifestSubmissionSchema.innerType().omit({
    prUrl: true,
    baseSha: true,
    headSha: true,
  });

const PullRequestDiffLineRangeSchema = z
  .tuple([
    z.number().int().nonnegative().max(10_000_000),
    z.number().int().nonnegative().max(10_000_000),
  ])
  .refine(([start, end]) => end >= start, {
    message: 'range end must be >= range start',
  });

const PullRequestDiffCoverageFileSchema = z
  .object({
    path: z.string().min(1).max(1024),
    previousPath: z.string().min(1).max(1024).optional(),
    changeKind: z.enum(['added', 'deleted', 'modified', 'renamed']),
    oldRanges: z.array(PullRequestDiffLineRangeSchema).max(10_000),
    newRanges: z.array(PullRequestDiffLineRangeSchema).max(10_000),
  })
  .superRefine(
    ({ changeKind, newRanges, oldRanges, previousPath, path }, ctx) => {
      if (changeKind === 'renamed' && previousPath === undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['previousPath'],
          message: 'renamed files require a previous path',
        });
      }
      if (changeKind !== 'renamed' && previousPath !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['previousPath'],
          message: 'only renamed files can have a previous path',
        });
      }
      if (previousPath === path) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['previousPath'],
          message: 'previous path must differ from the current path',
        });
      }
      if (changeKind === 'added' && oldRanges.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['oldRanges'],
          message: 'added files cannot contain old-side changes',
        });
      }
      if (changeKind === 'deleted' && newRanges.length > 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['newRanges'],
          message: 'deleted files cannot contain new-side changes',
        });
      }
      if (oldRanges.length === 0 && newRanges.length === 0) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['oldRanges'],
          message: 'coverage files must contain a changed coordinate',
        });
      }
      for (const [key, ranges] of [
        ['oldRanges', oldRanges],
        ['newRanges', newRanges],
      ] as const) {
        let previousEnd = -1;
        for (const [index, [start, end]] of ranges.entries()) {
          if (start <= previousEnd) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: [key, index],
              message: 'ranges must be ordered and non-overlapping',
            });
          }
          previousEnd = end;
        }
      }
    }
  );

/**
 * Content-free inventory of every changed line in one exact PR revision.
 * Generated from the checkout's Git diff, the CLI's validation universe.
 */
export const PullRequestDiffCoverageSchema = z
  .object({
    files: z.array(PullRequestDiffCoverageFileSchema).max(10_000),
  })
  .superRefine(({ files }, ctx) => {
    const paths = new Set<string>();
    let changedLineCount = 0;
    let rangeCount = 0;
    let pathCharacterCount = 0;
    for (const [index, file] of files.entries()) {
      if (paths.has(file.path)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['files', index, 'path'],
          message: `duplicate coverage path: ${file.path}`,
        });
      }
      paths.add(file.path);
      rangeCount += file.oldRanges.length + file.newRanges.length;
      pathCharacterCount += file.path.length + (file.previousPath?.length ?? 0);
      for (const [start, end] of [...file.oldRanges, ...file.newRanges]) {
        changedLineCount += end - start + 1;
      }
    }
    if (rangeCount > 10_000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['files'],
        message: 'coverage exceeds 10,000 changed-line ranges',
      });
    }
    if (pathCharacterCount > 2_000_000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['files'],
        message: 'coverage exceeds 2,000,000 path characters',
      });
    }
    if (changedLineCount > 2_000_000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['files'],
        message: 'coverage exceeds 2,000,000 changed lines',
      });
    }
  });

/** Body of PUT /api/v1/pull-requests/layer-manifest. */
export const PullRequestLayerManifestPutRequestSchema =
  PullRequestLayerManifestLeaseIdentitySchema.extend({
    manifest: PullRequestLayerManifestSubmissionSchema,
    coverage: PullRequestDiffCoverageSchema,
  });

/** A contiguous run of changed lines on one side of one file. */
export const PullRequestLayerCoverageGapSchema = z.object({
  path: z.string(),
  side: z.nativeEnum(PullRequestDiffSide),
  startLine: z.number().int(),
  endLine: z.number().int(),
});

export const PullRequestLayerOverlapSchema =
  PullRequestLayerCoverageGapSchema.extend({
    /** Ids of every layer claiming a line in the range. */
    layerIds: z.array(z.string()),
  });

/** Partition issues of one primary layer's sublayers against their parent. */
export const PullRequestSublayerIssuesSchema = z.object({
  layerId: z.string(),
  /** Parent-layer lines no sublayer claims. */
  uncovered: z.array(PullRequestLayerCoverageGapSchema),
  /** Lines claimed by more than one sublayer. */
  overlaps: z.array(PullRequestLayerOverlapSchema),
  /** Sublayer lines outside the parent layer entirely. */
  outsideParent: z.array(PullRequestLayerOverlapSchema),
});

export const PullRequestLayerEmptySegmentSchema = z.object({
  layerId: z.string(),
  parentLayerId: z.string().optional(),
  /** Zero-based index in the layer's segments array. */
  segmentIndex: z.number().int().nonnegative(),
  segment: PullRequestDiffSegmentSchema,
  reason: z.enum(['path_not_in_diff', 'no_changed_lines']),
  /**
   * First and last changed coordinates, not a claimable contiguous range.
   * [0, 0] denotes a header-only change; claim it without a line range.
   * Bounds keep diagnostics bounded even when a file has thousands of hunks.
   */
  changedLineBounds: z.object({
    old: PullRequestDiffLineRangeSchema.optional(),
    new: PullRequestDiffLineRangeSchema.optional(),
  }),
});

export const PullRequestLayerValidationSchema = z.object({
  status: z.nativeEnum(PullRequestLayerValidationStatus),
  /** Changed lines of the diff no primary layer claims. */
  uncovered: z.array(PullRequestLayerCoverageGapSchema),
  /** Changed lines claimed by more than one primary layer. */
  overlaps: z.array(PullRequestLayerOverlapSchema),
  sublayerIssues: z.array(PullRequestSublayerIssuesSchema),
  /**
   * Layer/sublayer ids with at least one segment matching no changed line of
   * the live diff — the strongest hint that coordinates went stale.
   */
  layersWithEmptySegments: z.array(z.string()),
  /** Per-segment details, optional for compatibility with older responses. */
  emptySegments: z.array(PullRequestLayerEmptySegmentSchema).optional(),
  /** Legacy provider inventory diagnostics, no longer an acceptance gate. */
  coverageIssues: z.array(z.string()).optional(),
  /** Advisory leaf-section sizes; never invalidate coverage or block submission. */
  sectionSizeWarnings: z
    .array(
      z.object({
        layerId: z.string(),
        /** Additions plus deletions, excluding unchanged context. */
        changedLines: z.number(),
        /** New-side changed lines; older validators omit it. */
        additions: z.number().optional(),
        /** Old-side changed lines; older validators omit it. */
        deletions: z.number().optional(),
        /** Above the hard cap that only generated content may exceed. */
        exceedsHardCap: z.boolean().optional(),
      })
    )
    .optional(),
});

export const PullRequestLayerManifestPutResponseSchema = z.discriminatedUnion(
  'status',
  [
    z.object({
      status: z.literal('ok'),
      validation: PullRequestLayerValidationSchema,
    }),
    /** The manifest does not partition the live diff exactly; nothing stored. */
    z.object({
      status: z.literal('invalid'),
      validation: PullRequestLayerValidationSchema,
    }),
    /**
     * The manifest's SHAs do not match the live diff (the PR moved between
     * the agent computing the manifest and emitting it); nothing stored. The
     * live SHAs let the agent recompute against the right revisions.
     */
    z.object({
      status: z.literal('stale'),
      liveBaseSha: z.string(),
      liveHeadSha: z.string(),
    }),
    /** The diff needed for validation cannot be fetched from the provider. */
    z.object({
      status: z.literal('unavailable'),
      reason: z.nativeEnum(PullRequestDiffUnavailableReason),
    }),
  ]
);

// ── Walkthrough reads ───────────────────────────────────────────────────────
//
// GET /api/v1/pull-requests/layers as clients parse it. A newer server can
// add keys, raise limits, and add enum values, so these shapes strip unknown
// keys, carry no limits or refinements, and read unknown values without
// failing. They keep only the fields clients read.

const PullRequestDiffSegmentReadSchema = z.object({
  path: z.string(),
  side: z.nativeEnum(PullRequestDiffSide).optional().catch(undefined),
  startLine: z.number().int().optional().catch(undefined),
  endLine: z.number().int().optional().catch(undefined),
});

const PullRequestSublayerReadSchema = z.object({
  id: z.string(),
  name: z.string(),
  segments: readableListSchema(PullRequestDiffSegmentReadSchema),
});

const PullRequestLayersReadKnownResponseSchema = z.discriminatedUnion(
  'status',
  [
    z.object({
      status: z.literal('ok'),
      prUrl: z.string(),
      baseSha: z.string(),
      headSha: z.string(),
      layers: z
        .object({
          manifest: z.object({
            baseSha: z.string(),
            headSha: z.string(),
            overview: z.string().optional(),
            diagram: z.string().optional(),
            productChanges: readableListSchema(
              PullRequestProductChangeSchema
            ).optional(),
            internalChanges: readableListSchema(
              PullRequestInternalChangeSchema
            ).optional(),
            architecture: PullRequestArchitectureSchema.optional(),
            // Readers number layers as the page does, so skipping one
            // would give every later layer the wrong number; an unreadable
            // layer fails the read instead.
            primaryLayers: z.array(
              PullRequestSublayerReadSchema.extend({
                summary: z.string().optional(),
                sublayers: readableListSchema(
                  PullRequestSublayerReadSchema
                ).optional(),
              })
            ),
            howItFitsTogether: z.string().optional(),
          }),
          validation: z.object({
            uncovered: readableListSchema(PullRequestLayerCoverageGapSchema),
            sublayerIssues: readableListSchema(
              z.object({
                uncovered: readableListSchema(
                  PullRequestLayerCoverageGapSchema
                ),
              })
            ),
            /** Segments that match no changed line of the live diff. */
            emptySegments: readableListSchema(
              z.object({
                layerId: z.string(),
                segment: z.object({ path: z.string() }),
                reason: PullRequestLayerEmptySegmentSchema.shape.reason,
              })
            ).optional(),
          }),
        })
        .optional(),
    }),
    z.object({
      status: z.literal('unavailable'),
      /** A string, so a reason added after this build still reads. */
      reason: z.string(),
      prUrl: z.string().optional(),
    }),
  ]
);

/**
 * Client read shape of `PullRequestLayersResponse`. A response this build
 * cannot read, such as one with a status added after it, reads as
 * `unreadable` with the status it named, so readers report it instead of
 * failing.
 */
export const PullRequestLayersReadResponseSchema = z.union([
  PullRequestLayersReadKnownResponseSchema,
  z.object({ status: z.string() }).transform(({ status }) => ({
    status: 'unreadable' as const,
    receivedStatus: status,
  })),
]);

/**
 * Body of POST pr-merge endpoints. Change-scoped callers additionally require
 * the URL to be one of the change's own PR URLs.
 */
export const PullRequestMergeRequestSchema = z.object({
  url: z.string().url(),
  method: z.nativeEnum(PullRequestMergeMethod),
  expectedHeadSha: PullRequestRevisionSchema.shape.headSha,
  /**
   * How many pull requests the viewer chose to merge: this one and every open
   * one below it in its stack, which the provider merges with it. The server
   * refuses a merge that would take a different number. Absent means one, so
   * clients send it only for a stack merge, which older servers cannot do.
   */
  expectedMergeCount: z.number().int().min(1).max(100).optional(),
});

/**
 * Body of POST pr-unstack endpoints. The server refuses when the pull request
 * no longer sits in `expectedStackNumber`, so a stale view never dissolves
 * another stack.
 */
export const PullRequestUnstackRequestSchema = z.object({
  url: z.string().url(),
  expectedStackNumber: z.number().int().positive(),
});

/**
 * Body of POST pr-stack endpoints. The server reads the pull requests that
 * line up with `url` again and refuses when they are no longer
 * `expectedPullRequestNumbers` merging into `expectedBaseBranch`, so a
 * stale view never stacks pull requests the viewer did not confirm.
 */
export const PullRequestCreateStackRequestSchema = z.object({
  url: z.string().url(),
  /** The would-be stack's pull requests, bottom first, `url`'s included. */
  expectedPullRequestNumbers: z
    .array(z.number().int().positive())
    .min(2)
    .max(100),
  /** The branch the would-be stack merges into. */
  expectedBaseBranch: z.string().min(1).max(255),
});

/** Query of `GET /api/v1/pull-requests/stack-candidates`. */
export const PullRequestStackCandidatesQuerySchema = z.object({
  url: z.string().url().max(2048),
});

/**
 * Body of POST pr-review endpoints. GitHub requires a body for
 * `request_changes` and `comment` verdicts unless they submit the user's
 * pending review, whose comments carry the feedback; the action refuses a
 * missing body otherwise so the provider error never surfaces as a generic
 * failure.
 */
export const PullRequestReviewRequestSchema = z.object({
  url: z.string().url(),
  event: z.nativeEnum(PullRequestReviewEvent),
  body: z.string().max(65_536).optional(),
  expectedHeadSha: PullRequestRevisionSchema.shape.headSha,
});

/**
 * Body of POST pr-comment endpoints: one inline comment anchored to a diff
 * line, posted on the provider as the requesting user. `line` counts lines
 * in the file version `side` addresses (head for `new`, base for `old`),
 * matching how provider review comments are anchored.
 */
export const PullRequestCommentRequestSchema = z.object({
  url: z.string().url(),
  body: z.string().min(1).max(65_536),
  path: z.string().min(1).max(1024),
  side: z.nativeEnum(PullRequestDiffSide),
  line: z.number().int().min(1),
  mode: z.nativeEnum(PullRequestCommentMode),
  expectedHeadSha: PullRequestRevisionSchema.shape.headSha,
});

/** A previous page's `nextCursor`, opaque to clients. */
const PageCursorSchema = z.string().min(1).max(512);

/**
 * Query contract of `GET /api/v1/pull-requests/participant-options`: the
 * accounts (reviewers, assignees) or repository labels, narrowed by `query`
 * when given. `cursor` is a previous page's `nextCursor`, continuing the
 * same search.
 */
export const PullRequestParticipantOptionsQuerySchema = z.object({
  url: z.string().url().max(2048),
  kind: z.nativeEnum(PullRequestParticipantKind),
  query: z.string().max(100).optional(),
  cursor: PageCursorSchema.optional(),
});

/**
 * The code host a pull request search or inbox reads, by hostname or
 * bracketed IPv6 address and any port, as listed by
 * `GET /api/v1/pull-requests/hosts`.
 */
const PullRequestCodeHostNameSchema = z
  .string()
  .max(259)
  .regex(/^(?:[a-z0-9-]+(?:\.[a-z0-9-]+)*|\[[0-9a-f:]+\])(?::\d{1,5})?$/);

/**
 * One repository's path on its code host: `owner/name`, or a GitLab
 * project's full path through its subgroups. Narrows a pull request search
 * or inbox to that repository.
 */
export const PullRequestRepositoryScopeSchema = z
  .string()
  .max(PULL_REQUEST_REPOSITORY_PATH_MAX_LENGTH)
  .regex(/^[A-Za-z0-9._-]+(?:\/[A-Za-z0-9._-]+)+$/);

/**
 * A provider login to filter a search by, or
 * `PULL_REQUEST_SEARCH_VIEWER_LOGIN` for the requesting user, which servers
 * that predate `PullRequestSearchQualifier.ViewerLogin` refuse. Whitespace,
 * quotes, and parentheses are refused so a value can never add terms to the
 * provider's query.
 */
export const PullRequestSearchLoginSchema = z
  .string()
  .trim()
  .max(100)
  .regex(
    new RegExp(
      `^(?:${PULL_REQUEST_SEARCH_VIEWER_LOGIN}|[A-Za-z0-9][\\w.[\\]/-]*)$`
    )
  );

/**
 * A label or milestone name to filter a search by; providers receive it
 * quoted.
 */
export const PullRequestSearchLabelSchema = z
  .string()
  .trim()
  .min(1)
  .max(100)
  .regex(/^[^"]+$/);

/**
 * A branch name to filter a search by. Whitespace, quotes, colons, and
 * parentheses are refused, as Git refuses most of them in a ref, so a value
 * can never add terms to the provider's query.
 */
export const PullRequestSearchBranchSchema = z
  .string()
  .trim()
  .min(1)
  .max(PULL_REQUEST_SEARCH_BRANCH_MAX_LENGTH)
  .regex(/^(?!-)[^\s"():\\~^?*[]+$/);

/**
 * A team to filter a search by, as `org/team-slug`. Whitespace, quotes, and
 * parentheses are refused so a value can never add terms to the provider's
 * query.
 */
export const PullRequestSearchTeamSchema = z
  .string()
  .trim()
  .max(200)
  .regex(/^[A-Za-z0-9][\w.-]*\/[A-Za-z0-9][\w.-]*$/);

const SEARCH_DAY = String.raw`\d{4}-\d{2}-\d{2}`;

const SEARCH_DATE_PATTERN = new RegExp(SEARCH_DAY, 'g');

/** `YYYY-MM-DD` naming a day on the calendar, not one like `2026-02-30`. */
const CalendarDateSchema = z.string().date();

/** A day, optionally with a time of day and an offset, as GitHub reads one. */
const SEARCH_MOMENT = String.raw`${SEARCH_DAY}(?:T(?:[01]\d|2[0-3]):[0-5]\d(?::[0-5]\d)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)?)?`;

/**
 * A date or range to filter a search by: `YYYY-MM-DD`, alone or after one
 * of `>`, `>=`, `<`, and `<=`, or `YYYY-MM-DD..YYYY-MM-DD`, every day of
 * which is on the calendar. A date may also carry a time of day, as in
 * `>=2026-10-01T09:30:00Z`, and `*` may stand for one open end of a range,
 * as in `2026-10-01..*`; a server reads those two only once the host lists
 * `PullRequestSearchQualifier.ExtendedDates`.
 */
export const PullRequestSearchDateSchema = z
  .string()
  .trim()
  .max(64)
  .regex(
    new RegExp(
      `^(?:(?:[<>]=?)?${SEARCH_MOMENT}|${SEARCH_MOMENT}\\.\\.(?:${SEARCH_MOMENT}|\\*)|\\*\\.\\.${SEARCH_MOMENT})$`
    )
  )
  .refine((value) =>
    [...value.matchAll(SEARCH_DATE_PATTERN)].every(
      ([date]) => CalendarDateSchema.safeParse(date).success
    )
  );

/**
 * Query contract of `GET /api/v1/pull-requests/search`: free text plus a
 * fixed set of filters, which each host translates into its own query.
 * `text` is words and quoted phrases (`getPullRequestSearchTerms` in
 * `@factory/utils/pull-requests`) and is never read as a filter.
 * `cursor` is a previous page's `nextCursor`, continuing the same search.
 */
export const PullRequestSearchQuerySchema = z.object({
  host: PullRequestCodeHostNameSchema,
  text: z.string().trim().max(PULL_REQUEST_SEARCH_TEXT_MAX_LENGTH).optional(),
  status: z.nativeEnum(PullRequestSearchStatus),
  author: PullRequestSearchLoginSchema.optional(),
  /** A user whose review is requested. */
  reviewer: PullRequestSearchLoginSchema.optional(),
  assignee: PullRequestSearchLoginSchema.optional(),
  label: PullRequestSearchLabelSchema.optional(),
  cursor: PageCursorSchema.optional(),
  repository: PullRequestRepositoryScopeSchema.optional(),
});

/**
 * Query contract of `GET /api/v1/pull-requests/repository-options`: one
 * page of a repository's accounts (`reviewer` and `assignee` read the same
 * ones), labels, branches, teams, or milestones, offered as Code Review
 * search filters, narrowed by `query` when given. `cursor` is a previous
 * page's `nextCursor`, continuing the same search.
 */
export const PullRequestRepositoryOptionsQuerySchema = z.object({
  host: PullRequestCodeHostNameSchema,
  repository: PullRequestRepositoryScopeSchema,
  kind: z.union([
    z.nativeEnum(PullRequestParticipantKind),
    z.nativeEnum(PullRequestRepositoryOptionKind),
  ]),
  /** Long enough for a whole branch name, the longest value it looks up. */
  query: z.string().max(PULL_REQUEST_SEARCH_BRANCH_MAX_LENGTH).optional(),
  cursor: PageCursorSchema.optional(),
});

/**
 * Query contract of `GET /api/v1/pull-requests/repositories`: one page of
 * the paths of the repositories the requesting user can access on `host`,
 * narrowed to the ones containing `query`, compared without letter case,
 * when given. `cursor` is a previous page's `nextCursor`, continuing the
 * same search.
 */
export const PullRequestRepositoriesQuerySchema = z.object({
  host: PullRequestCodeHostNameSchema,
  query: z
    .string()
    .trim()
    .max(PULL_REQUEST_REPOSITORY_PATH_MAX_LENGTH)
    .optional(),
  cursor: PageCursorSchema.optional(),
});

/** Query contract of `GET /api/v1/pull-requests/inbox`. */
export const PullRequestInboxQuerySchema = z.object({
  host: PullRequestCodeHostNameSchema,
  section: z.nativeEnum(PullRequestInboxSection),
  repository: PullRequestRepositoryScopeSchema.optional(),
});

/** A search filter given once per value, as in `label=bug&label=ui`. */
function searchFilterValues<Value extends z.ZodTypeAny>(schema: Value) {
  return RepeatedQueryValueSchema.pipe(
    z.array(schema).max(PULL_REQUEST_SEARCH_MAX_VALUES)
  );
}

/**
 * Query of `GET /api/v1/pull-requests`: one page of the requesting user's
 * pull requests on one code host. `view` names a preset, such as the pull
 * requests waiting on their review, and the filters narrow it as far as the
 * host's search can combine them with it, or search on their own. Every
 * filter but `status` and `text` is given once per value. A host reads a
 * second value of the original filters, and the filters newer than them,
 * only when it lists them in `searchQualifiers`.
 * Values combine as the host's own search combines them: on GitHub, a pull
 * request must carry every label and none of the excluded values, and any
 * one value of most other filters may match.
 */
export const PullRequestListQuerySchema = z.object({
  host: PullRequestCodeHostNameSchema,
  view: z.nativeEnum(PullRequestInboxSection).optional(),
  /** Open pull requests when absent; not read when `state` is given. */
  status: z.nativeEnum(PullRequestSearchStatus).optional(),
  /**
   * The states a search names, in its order, since the last state of a kind
   * wins. Read in place of `status`.
   */
  state: searchFilterValues(z.nativeEnum(PullRequestSearchState)).optional(),
  /** Split into terms by `getPullRequestSearchTerms`; never read as a filter. */
  text: z.string().trim().max(PULL_REQUEST_SEARCH_TEXT_MAX_LENGTH).optional(),
  author: searchFilterValues(PullRequestSearchLoginSchema).optional(),
  /** Users whose review is requested, directly or through a team. */
  reviewer: searchFilterValues(PullRequestSearchLoginSchema).optional(),
  /** Users whose review is requested directly, not only through a team. */
  directReviewer: searchFilterValues(PullRequestSearchLoginSchema).optional(),
  /** Users whose review a pull request must not request directly. */
  excludedDirectReviewers: searchFilterValues(
    PullRequestSearchLoginSchema
  ).optional(),
  /** Teams whose review is requested. */
  teamReviewer: searchFilterValues(PullRequestSearchTeamSchema).optional(),
  /** Teams whose review a pull request must not request. */
  excludedTeamReviewers: searchFilterValues(
    PullRequestSearchTeamSchema
  ).optional(),
  /** Users who reviewed the pull request. */
  reviewedBy: searchFilterValues(PullRequestSearchLoginSchema).optional(),
  /** Users who must not have reviewed the pull request. */
  excludedReviewedBy: searchFilterValues(
    PullRequestSearchLoginSchema
  ).optional(),
  assignee: searchFilterValues(PullRequestSearchLoginSchema).optional(),
  /** Users a pull request must not be assigned to. */
  excludedAssignees: searchFilterValues(
    PullRequestSearchLoginSchema
  ).optional(),
  /**
   * Users the pull request involves: its author, an assignee, or someone it
   * mentions or who commented on it.
   */
  involves: searchFilterValues(PullRequestSearchLoginSchema).optional(),
  /** Users the pull request must not involve. */
  excludedInvolves: searchFilterValues(PullRequestSearchLoginSchema).optional(),
  /** Users the pull request mentions. */
  mentions: searchFilterValues(PullRequestSearchLoginSchema).optional(),
  /** Users the pull request must not mention. */
  excludedMentions: searchFilterValues(PullRequestSearchLoginSchema).optional(),
  /** Users who commented on the pull request. */
  commenter: searchFilterValues(PullRequestSearchLoginSchema).optional(),
  /** Users who must not have commented on the pull request. */
  excludedCommenters: searchFilterValues(
    PullRequestSearchLoginSchema
  ).optional(),
  label: searchFilterValues(PullRequestSearchLabelSchema).optional(),
  /** Labels a pull request must carry none of. */
  excludedLabels: searchFilterValues(PullRequestSearchLabelSchema).optional(),
  /** Authors whose pull requests are left out. */
  excludedAuthors: searchFilterValues(PullRequestSearchLoginSchema).optional(),
  /** Milestones by name. */
  milestone: searchFilterValues(PullRequestSearchLabelSchema).optional(),
  /** Milestones a pull request must not be in. */
  excludedMilestones: searchFilterValues(
    PullRequestSearchLabelSchema
  ).optional(),
  /** What a pull request must have none of. */
  missing: searchFilterValues(
    z.nativeEnum(PullRequestSearchMissingField)
  ).optional(),
  review: searchFilterValues(
    z.nativeEnum(PullRequestSearchReviewState)
  ).optional(),
  checks: searchFilterValues(
    z.nativeEnum(PullRequestSearchChecksState)
  ).optional(),
  /** Branches the pull request merges into. */
  base: searchFilterValues(PullRequestSearchBranchSchema).optional(),
  /** Branches the pull request merges from. */
  head: searchFilterValues(PullRequestSearchBranchSchema).optional(),
  updated: searchFilterValues(PullRequestSearchDateSchema).optional(),
  created: searchFilterValues(PullRequestSearchDateSchema).optional(),
  closed: searchFilterValues(PullRequestSearchDateSchema).optional(),
  merged: searchFilterValues(PullRequestSearchDateSchema).optional(),
  repository: searchFilterValues(PullRequestRepositoryScopeSchema).optional(),
  /** Repositories whose pull requests are left out. */
  excludedRepositories: searchFilterValues(
    PullRequestRepositoryScopeSchema
  ).optional(),
  /** Most recently updated first with a `view`, best match first without. */
  sort: z.nativeEnum(PullRequestListSort).optional(),
  /** A previous page's `nextCursor`, continuing the same list. */
  cursor: PageCursorSchema.optional(),
  /** `PULL_REQUEST_LIST_DEFAULT_LIMIT` when absent. */
  limit: z
    .string()
    .regex(/^\d{1,3}$/)
    .transform(Number)
    .pipe(z.number().int().min(1).max(PULL_REQUEST_LIST_MAX_LIMIT))
    .optional(),
  /**
   * Comma-separated groups to read besides `core`, which every read
   * returns. Lists never read `description`; batch-get does.
   */
  fields: PullRequestFieldGroupsQueryValueSchema.optional(),
});

/**
 * One page of `GET /api/v1/pull-requests`, limited to repositories the user
 * can open in Factory, so a page can hold fewer entries than its limit while
 * `nextCursor` still continues the list.
 */
export const PullRequestListAvailableSchema = z.object({
  status: z.literal('ok'),
  pullRequests: readableListSchema(PullRequestEntrySchema),
  /** Present when the provider has more; pass back as `cursor`. */
  nextCursor: z.string().optional(),
  /** How many pull requests the provider matched, where it says. */
  totalCount: z.number().optional(),
  /**
   * Matches on this page GitHub refused to the user's credential because
   * their organization enforces SAML single sign-on the credential is not
   * authorized for. They are not in `pullRequests`. Absent when none were
   * refused for that.
   */
  refusedCount: z.number().int().nonnegative().optional(),
});

/**
 * A login or label name. Zod counts UTF-16 code units, and GitLab label
 * titles run to 255 characters, each of which can take two units (an emoji,
 * for one), so the bound leaves room for every name a provider accepts.
 */
const PullRequestParticipantValueSchema = z.string().trim().min(1).max(510);

/**
 * Body of `POST /api/v1/pull-requests/participants`: request one reviewer,
 * add one assignee, or apply one label as the requesting user. `value` is a
 * provider login for reviewers and assignees and a label name for labels.
 */
export const PullRequestAddParticipantRequestSchema = z.object({
  url: z.string().url(),
  kind: z.nativeEnum(PullRequestParticipantKind),
  value: PullRequestParticipantValueSchema,
});

/**
 * Body of `DELETE /api/v1/pull-requests/participants`: take one label off
 * the pull request as the requesting user. `value` is the label's name. The
 * label itself stays in the repository.
 */
export const PullRequestRemoveParticipantRequestSchema = z.object({
  url: z.string().url(),
  kind: z.literal(PullRequestParticipantKind.Label),
  value: PullRequestParticipantValueSchema,
});

/**
 * Body of `POST /api/v1/pull-requests/state`: mark a draft ready for review,
 * convert an open pull request to a draft, close it, or reopen a closed one,
 * as the requesting user. The lifecycle is not tied to a revision, so there
 * is no head SHA.
 */
export const PullRequestStateActionRequestSchema = z.object({
  url: z.string().url(),
  action: z.nativeEnum(PullRequestStateAction),
});

/**
 * Body of `POST /api/v1/pull-requests/auto-merge`: turn on auto-merge, which
 * merges the pull request with `mergeMethod` once its requirements pass, or
 * turn it off, as the requesting user. Turning it on refuses a head other
 * than `expectedHeadSha`, so it never merges commits the viewer has not seen.
 */
export const PullRequestAutoMergeRequestSchema = z.discriminatedUnion(
  'enabled',
  [
    z.object({
      url: z.string().url(),
      enabled: z.literal(true),
      mergeMethod: z.nativeEnum(PullRequestMergeMethod),
      expectedHeadSha: PullRequestRevisionSchema.shape.headSha,
    }),
    z.object({ url: z.string().url(), enabled: z.literal(false) }),
  ]
);

/**
 * Body of `POST /api/v1/pull-requests/reactions`: add (`reacted: true`) or
 * remove the requesting user's reaction on one inline review comment.
 * `commentId` is the comment's `id` from the threads feed. Reactions are not
 * tied to a revision, so there is no head SHA.
 */
export const PullRequestCommentReactionRequestSchema = z.object({
  url: z.string().url(),
  commentId: z.string().trim().min(1).max(64),
  content: z.nativeEnum(PullRequestReactionContent),
  reacted: z.boolean(),
});

/**
 * Body of `POST /api/v1/pull-requests/pending-review`: edit or delete one
 * comment on the requesting user's pending review, or discard that review.
 * `commentId` is the comment's `id` from the threads feed. A pending review
 * is not tied to a revision, so there is no head SHA.
 */
export const PullRequestPendingReviewRequestSchema = z.discriminatedUnion(
  'action',
  [
    z.object({
      url: z.string().url(),
      action: z.literal(PullRequestPendingReviewAction.EditComment),
      commentId: z.string().trim().min(1).max(64),
      // Untrimmed: leading indentation can make Markdown a code block.
      body: z
        .string()
        .max(65_536)
        .refine((body) => body.trim() !== '', 'Enter a comment.'),
    }),
    z.object({
      url: z.string().url(),
      action: z.literal(PullRequestPendingReviewAction.DeleteComment),
      commentId: z.string().trim().min(1).max(64),
    }),
    z.object({
      url: z.string().url(),
      action: z.literal(PullRequestPendingReviewAction.Discard),
    }),
  ]
);

/**
 * Body of `POST /api/v1/pull-requests/comment-change`: edit or delete one
 * comment the requesting user wrote. `kind` is the comment's `kind` from the
 * comments or threads feed. `commentId` is its feed `id`, except for review
 * summaries, which use `providerReviewId`. A submitted review cannot be
 * deleted, so its summary can only be edited. Comments are not tied to a
 * revision, so there is no head SHA.
 */
export const PullRequestCommentChangeRequestSchema = z.discriminatedUnion(
  'action',
  [
    z.object({
      url: z.string().url(),
      action: z.literal(PullRequestCommentChangeAction.Edit),
      kind: z.nativeEnum(PullRequestValidationCommentKind),
      commentId: z.string().trim().min(1).max(64),
      body: z.string().trim().min(1).max(65_536),
    }),
    z.object({
      url: z.string().url(),
      action: z.literal(PullRequestCommentChangeAction.Delete),
      kind: z.enum([
        PullRequestValidationCommentKind.IssueComment,
        PullRequestValidationCommentKind.InlineReviewComment,
      ]),
      commentId: z.string().trim().min(1).max(64),
    }),
  ]
);

/** Resolve or reopen one provider review thread as the connected viewer. */
export const PullRequestReviewThreadResolutionRequestSchema = z.object({
  url: z.string().url(),
  threadId: z.string().trim().min(1).max(256),
  resolved: z.boolean(),
});

/**
 * Body of `POST /api/v1/pull-requests/thread-reply`: one reply in a provider
 * review thread as the connected viewer. `threadId` is the thread's `id` from
 * the threads feed. Replies are not tied to a revision, so there is no head
 * SHA.
 */
export const PullRequestReviewThreadReplyRequestSchema = z.object({
  url: z.string().url(),
  threadId: z.string().trim().min(1).max(256),
  // Untrimmed: leading indentation can make Markdown a code block.
  body: z
    .string()
    .max(65_536)
    .refine((body) => body.trim() !== '', 'Enter a reply.'),
});

/** GitHub replies quote a new comment; GitLab replies within the discussion. */
export const PullRequestIssueCommentActionRequestSchema = z.discriminatedUnion(
  'action',
  [
    z.object({
      action: z.literal(PullRequestIssueCommentAction.Reply),
      url: z.string().url(),
      commentId: z.string().trim().min(1).max(64),
      // Untrimmed: leading indentation can make Markdown a code block.
      body: z
        .string()
        .max(65_536)
        .refine((body) => body.trim() !== '', 'Enter a reply.'),
    }),
    z.object({
      action: z.literal(PullRequestIssueCommentAction.React),
      url: z.string().url(),
      commentId: z.string().trim().min(1).max(64),
      content: z.nativeEnum(PullRequestReactionContent),
      reacted: z.boolean(),
    }),
    z.object({
      action: z.literal(PullRequestIssueCommentAction.Create),
      url: z.string().url(),
      body: z
        .string()
        .max(65_536)
        .refine((body) => body.trim() !== '', 'Enter a comment.'),
    }),
  ]
);

/**
 * Body of POST /api/v1/pull-requests/layer-manifest-lease, which begins
 * generation for the live revision. No lease is taken; the path and field
 * names stay for released CLIs.
 */
export const PullRequestLayerManifestLeaseRequestSchema =
  PullRequestRevisionSchema.partial()
    .merge(PullRequestLayerManifestLeaseIdentitySchema)
    .extend({
      url: z.string().url(),
    })
    .refine(
      ({ baseSha, headSha }) =>
        (baseSha === undefined) === (headSha === undefined),
      {
        message: PULL_REQUEST_LEASE_REVISION_PAIR_MESSAGE,
      }
    );

/**
 * @deprecated There is no lease to release. Released CLIs still call DELETE
 * after a failed run, and the server acknowledges it.
 */
export const PullRequestLayerManifestLeaseReleaseResponseSchema = z.object({
  released: z.literal(true),
});

/**
 * Released CLIs require `acquired` and `expiresAt`. Current servers always
 * answer `acquired: true` and enforce no expiry; `acquired: false` comes only
 * from servers that still took a lease.
 */
export const PullRequestLayerManifestLeaseResponseSchema = z.discriminatedUnion(
  'acquired',
  [
    PullRequestRevisionSchema.extend({
      acquired: z.literal(true),
      expiresAt: z.number().finite(),
      previousManifest: PullRequestLayerManifestSchema.optional(),
    }),
    z.object({
      acquired: z.literal(false),
      expiresAt: z.number().finite(),
      /** Present on current servers; optional for older-server compatibility. */
      sessionId:
        PullRequestLayerManifestLeaseIdentitySchema.shape.sessionId.optional(),
    }),
  ]
);
