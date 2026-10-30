// Canonical pull-request domain enums, shared by the generic pull-request
// API (`/api/v1/pull-requests/*`), the Software Factory change PR endpoints,
// and every surface that renders provider pull requests. Values are provider
// agnostic; provider-specific vocabulary is normalized before it reaches
// these enums.

/** Provider-normalized lifecycle state of a pull request. */
export enum PullRequestState {
  Open = 'open',
  Closed = 'closed',
  Merged = 'merged',
}

/**
 * Git provider hosting a pull request. Values match the provider strings
 * `@factory/utils/git` derives from PR URLs.
 */
export enum PullRequestProvider {
  GitHub = 'github',
  GitLab = 'gitlab',
}

/** Factory automation whose state is evaluated for a pull request. */
export enum PullRequestAutomationKind {
  Qa = 'qa',
  CodeReview = 'code_review',
  /**
   * The Code Walkthrough workflow, whose output is the stored layer manifest
   * rather than a comment, so its output is never judged here.
   */
  CodeWalkthrough = 'code_walkthrough',
}

/** Provider-neutral terminal conclusion for one automation execution. */
export enum PullRequestAutomationConclusion {
  ActionRequired = 'action_required',
  Cancelled = 'cancelled',
  Failure = 'failure',
  Neutral = 'neutral',
  Skipped = 'skipped',
  Stale = 'stale',
  StartupFailure = 'startup_failure',
  Success = 'success',
  TimedOut = 'timed_out',
  Unknown = 'unknown',
}

/**
 * Why an inline PR diff cannot be served. `unavailable` is an expected state,
 * not an error: the client falls back to plain provider links.
 */
export enum PullRequestDiffUnavailableReason {
  NoPullRequest = 'no_pull_request',
  /** The requesting user has no active personal provider connection. */
  NotConnected = 'not_connected',
  ProviderNotConfigured = 'provider_not_configured',
  UnsupportedProvider = 'unsupported_provider',
  ProviderError = 'provider_error',
}

/**
 * Why pull-request validation data cannot be served. The client treats these
 * as expected states and falls back to the provider page.
 */
export enum PullRequestValidationUnavailableReason {
  NoPullRequest = 'no_pull_request',
  ProviderNotConfigured = 'provider_not_configured',
  UnsupportedProvider = 'unsupported_provider',
  ProviderError = 'provider_error',
}

/** Automation that originated a pull-request validation comment. */
export enum PullRequestValidationCommentSource {
  Qa = 'qa',
  PrReview = 'pr_review',
  Other = 'other',
}

/**
 * The Droid run that posted an inline PR review comment, as recorded by the
 * hidden `<!-- factory-pr-inline-comment: run-type=… -->` marker Droid appends
 * to its comments.
 */
export enum PullRequestDroidRunType {
  /** A bare `@droid` mention, which runs the default code review. */
  Default = 'droid-default',
  Review = 'droid-review',
  SecurityReview = 'droid-security-review',
  SecurityScan = 'droid-security-scan',
}

/** Provider surface from which a pull-request validation comment was read. */
export enum PullRequestValidationCommentKind {
  IssueComment = 'issue_comment',
  ReviewBody = 'review_body',
  InlineReviewComment = 'inline_review_comment',
}

/** Provider-neutral state for one CI check at a pull request's head. */
export enum PullRequestCheckStatus {
  Success = 'success',
  Failure = 'failure',
  Pending = 'pending',
  Neutral = 'neutral',
  Skipped = 'skipped',
  Canceled = 'canceled',
}

/**
 * The provider's overall review verdict under the base branch's rules.
 * Absent when the rules require no review.
 */
export enum PullRequestReviewDecision {
  Approved = 'approved',
  ChangesRequested = 'changes_requested',
  ReviewRequired = 'review_required',
}

/** One section of the requesting user's pull request inbox. */
export enum PullRequestInboxSection {
  /** Open pull requests requesting the user's review directly. */
  ReviewRequested = 'review_requested',
  /** Open pull requests requesting review from a team the user is on. */
  TeamReviewRequested = 'team_review_requested',
  /** The user's own open pull requests. */
  Authored = 'authored',
}

/** The pull request states a Code Review search lists. */
export enum PullRequestSearchStatus {
  Open = 'open',
  /** Open drafts only. */
  Draft = 'draft',
  /** Closed without being merged. */
  Closed = 'closed',
  Merged = 'merged',
  /** Any state. */
  All = 'all',
}

/**
 * Named sets of pull request fields that a read returns together. Each set
 * costs the provider about the same to read, so a caller asks only for the
 * sets it shows and treats a set that is absent as not read.
 */
export enum PullRequestFieldGroup {
  /** Title, state, draft flag, author, and when it opened and last changed. */
  Core = 'core',
  /** The head and base commits that key diff, hunk, and layer reads. */
  Revision = 'revision',
  /** Changed lines and comment counts, which the provider computes. */
  Stats = 'stats',
  /** The head commit's check rollup and the review decision. */
  Status = 'status',
  /** The description and the images it embeds. */
  Description = 'description',
  /**
   * Whether the provider would merge it now, and why not. The provider may
   * compute this only when asked, which is slow across many pull requests,
   * so a surface reads it for the one it shows.
   */
  Merge = 'merge',
  /**
   * How many of the head commit's checks are still running or failed. The
   * `status` rollup stays pending until the last check finishes; these
   * counts move as each one does.
   */
  Checks = 'checks',
  /**
   * The provider stack the pull request belongs to, if any, and where it
   * sits in it.
   */
  Stack = 'stack',
  /**
   * Every pull request in its stack, with what each one's merge waits on.
   * The provider computes each one's mergeability when asked, so a surface
   * reads it for the one it shows.
   */
  StackEntries = 'stackEntries',
}

/**
 * One read `POST /api/v1/pull-requests/reads` serves, named by the path of
 * the route that serves it alone.
 */
export enum PullRequestReadKind {
  BatchGet = 'batch-get',
  Diff = 'diff',
  Layers = 'layers',
  Comments = 'comments',
  Threads = 'threads',
  Checks = 'checks',
  Participants = 'participants',
  ViewerActions = 'viewer-actions',
}

/** The order of a pull request list. */
export enum PullRequestListSort {
  /** Most recently updated first. */
  Updated = 'updated',
  /** The provider's best match first. */
  Relevance = 'relevance',
}

/** Detailed CI lifecycle/result. Unlike the legacy status, running is not pending. */
export enum PullRequestCheckState {
  Requested = 'requested',
  Queued = 'queued',
  Expected = 'expected',
  Pending = 'pending',
  Waiting = 'waiting',
  Created = 'created',
  WaitingForResource = 'waiting_for_resource',
  WaitingForCallback = 'waiting_for_callback',
  Scheduled = 'scheduled',
  Manual = 'manual',
  Preparing = 'preparing',
  Running = 'running',
  Canceling = 'canceling',
  Success = 'success',
  Failure = 'failure',
  Error = 'error',
  TimedOut = 'timed_out',
  StartupFailure = 'startup_failure',
  Stale = 'stale',
  ActionRequired = 'action_required',
  Neutral = 'neutral',
  Skipped = 'skipped',
  Canceled = 'canceled',
  Warning = 'warning',
  Unknown = 'unknown',
}

/**
 * Diff side a layer segment's line numbers address: `new` counts lines at the
 * PR head commit (added lines), `old` counts lines at the base / merge-base
 * commit (deleted lines).
 */
export enum PullRequestDiffSide {
  Old = 'old',
  New = 'new',
}

/**
 * How much a walkthrough change matters: for a product change, how strongly
 * it alters what users see or can do; for an internal change, whether it can
 * break code, data, or a deploy outside the diff.
 */
export enum PullRequestWalkthroughChangeImpact {
  Major = 'major',
  Minor = 'minor',
}

/** The kind of consequence an internal (not user-facing) walkthrough change carries. */
export enum PullRequestInternalChangeCategory {
  /** Stored data, migrations, and mixed client or server versions. */
  Compatibility = 'compatibility',
  /** Interfaces other code relies on: exports, shared types, internal APIs. */
  Contract = 'contract',
  /** Feature flags, defaults, and kill switches. */
  Rollout = 'rollout',
  /** Infra, deploys, CI, dependencies, and build or test tooling. */
  Operations = 'operations',
  /** Safeguards added or removed: validation, auth checks, limits, retries. */
  Safety = 'safety',
  /** Work the code does at runtime. */
  Performance = 'performance',
}

/** Role of one node in a walkthrough architecture diagram. */
export enum PullRequestArchitectureNodeKind {
  Route = 'route',
  Page = 'page',
  Component = 'component',
  Hook = 'hook',
  Store = 'store',
  Service = 'service',
  Module = 'module',
  Schema = 'schema',
  Job = 'job',
  Cli = 'cli',
  External = 'external',
}

/**
 * What the pull request does to an architecture node. `context` nodes are
 * unchanged code shown only so changed nodes have something to connect to.
 */
export enum PullRequestArchitectureNodeChange {
  Added = 'added',
  Modified = 'modified',
  Removed = 'removed',
  Context = 'context',
}

/**
 * Coverage verdict: the CLI uses Git for submission checks, while reads
 * diagnose provider-rendered gaps. Read diagnostics do not reject manifests,
 * including stale walkthroughs retained for incremental updates.
 */
export enum PullRequestLayerValidationStatus {
  Valid = 'valid',
  Invalid = 'invalid',
}

/**
 * Outcome `droid pull-request` records in `FACTORY_PULL_REQUEST_MANIFEST_RESULT_FILE`
 * for a CI step to check: the session submitted a manifest, or found the lease
 * held by another generation.
 */
export enum PullRequestLayerManifestRunOutcome {
  Submitted = 'submitted',
  LeaseUnavailable = 'lease-unavailable',
}

/**
 * Daemon lifecycle, independent of whether the backend accepted a manifest.
 *
 * @deprecated See `PullRequestLayerManifestGenerationMetadataSchema`.
 */
export enum PullRequestLayerManifestGenerationStatus {
  Running = 'running',
  Finished = 'finished',
  TimedOut = 'timed_out',
  Failed = 'failed',
  Cancelled = 'cancelled',
}

/**
 * Why a merge/review action cannot act as the requesting user. Like the diff
 * reasons these are expected states, not errors: `not_connected` means the
 * user has no personal provider connection to attribute the action to, and
 * `provider_rejected` carries the provider's own refusal (e.g. a branch
 * protection rule or reviewing one's own PR).
 */
export enum PullRequestActionUnavailableReason {
  NotConnected = 'not_connected',
  UnsupportedProvider = 'unsupported_provider',
  StaleRevision = 'stale_revision',
  ProviderRejected = 'provider_rejected',
}

/**
 * How the pr-comment endpoints deliver an inline diff comment: publish it
 * immediately as a standalone review comment, or attach it to the requesting
 * user's pending review (starting one when none exists) so it publishes with
 * the review verdict.
 */
export enum PullRequestCommentMode {
  Comment = 'comment',
  StartReview = 'start_review',
}

/**
 * Changes the pr-pending-review endpoint makes to the requesting user's
 * unsubmitted provider review: rewrite or delete one of its comments, or
 * discard the whole review with every comment on it.
 */
export enum PullRequestPendingReviewAction {
  EditComment = 'edit_comment',
  DeleteComment = 'delete_comment',
  Discard = 'discard',
}

/**
 * Changes the pr-comment-change endpoint makes to one comment the requesting
 * user wrote: rewrite its body or delete it.
 */
export enum PullRequestCommentChangeAction {
  Edit = 'edit',
  Delete = 'delete',
}

/**
 * Changes the issue-comment-actions endpoint makes to the top-level pull
 * request conversation: reply to one comment, toggle one of the viewer's
 * reactions on it, or post a new comment.
 */
export enum PullRequestIssueCommentAction {
  Reply = 'reply',
  React = 'react',
  Create = 'create',
}

/** Merge strategies accepted by the shared endpoint; providers may refuse one. */
export enum PullRequestMergeMethod {
  Merge = 'merge',
  Squash = 'squash',
  Rebase = 'rebase',
}

/**
 * Why a merge the provider accepted has not merged yet. The pull request's
 * state shows the outcome once it lands.
 */
export enum PullRequestMergePending {
  /** The provider queued it, such as in a merge queue. */
  Queued = 'queued',
  /** The provider was still merging when the request ended. */
  InProgress = 'inProgress',
}

/** Review verdicts the pr-review endpoints submit on the provider. */
export enum PullRequestReviewEvent {
  Approve = 'approve',
  RequestChanges = 'request_changes',
  Comment = 'comment',
}

/**
 * How a request-changes review lands on the provider: as its native review
 * state, or as a discussion when the provider's API cannot submit that state.
 */
export enum PullRequestRequestChangesMode {
  Native = 'native',
  Discussion = 'discussion',
}

/**
 * Where one reviewer stands: an outstanding review request, or the verdict of
 * their latest submitted review. A re-requested reviewer is `requested` again.
 */
export enum PullRequestReviewerState {
  Requested = 'requested',
  Approved = 'approved',
  ChangesRequested = 'changes_requested',
  Commented = 'commented',
  Dismissed = 'dismissed',
}

/**
 * Whether the head merges into the base without textual conflicts. The
 * provider computes this in the background, so a fresh head reads `unknown`
 * until it finishes.
 */
export enum PullRequestMergeConflictState {
  None = 'none',
  Conflicting = 'conflicting',
  Unknown = 'unknown',
}

/**
 * Provider merge-box verdict after branch rules, required checks, and draft
 * state apply. `Clean`, `Unstable`, and `HasHooks` allow a merge.
 */
export enum PullRequestMergeState {
  Clean = 'clean',
  /** Only checks that are not required are failing. */
  Unstable = 'unstable',
  /** Mergeable; the provider runs pre-receive hooks on merge. */
  HasHooks = 'has_hooks',
  /** Required reviews, required checks, or other branch rules are unmet. */
  Blocked = 'blocked',
  /** The base requires the head to be up to date before merging. */
  Behind = 'behind',
  /** The merge commit cannot be created cleanly. */
  Dirty = 'dirty',
  Draft = 'draft',
  Unknown = 'unknown',
}

/**
 * A base-branch rule a pull request does not meet yet, where the provider
 * says more than its review decision and merge state do.
 */
export enum PullRequestMergeBlockerKind {
  /** Fewer approving reviews than the base branch requires. */
  Approvals = 'approvals',
  /** A code owner of the changed files has yet to approve. */
  CodeOwnerReview = 'code_owner_review',
  /** Nobody but the last pusher has approved the latest push. */
  LatestPushApproval = 'latest_push_approval',
  /** The base branch requires every conversation resolved, and some are not. */
  UnresolvedConversations = 'unresolved_conversations',
  /**
   * Required checks have not all passed; the provider says neither which
   * nor whether any are still running.
   */
  RequiredChecksFailed = 'required_checks_failed',
  /** A required check has not finished; the provider does not say which. */
  RequiredChecksPending = 'required_checks_pending',
}

/** Pull-request participant the review page can add on the provider. */
export enum PullRequestParticipantKind {
  Reviewer = 'reviewer',
  Assignee = 'assignee',
  Label = 'label',
}

/**
 * Lifecycle change the pr-state endpoint applies to a pull request: every
 * action but `Reopen` acts on an open one, and `Reopen` on a closed one.
 */
export enum PullRequestStateAction {
  ReadyForReview = 'ready_for_review',
  ConvertToDraft = 'convert_to_draft',
  Close = 'close',
  Reopen = 'reopen',
}

/**
 * Shared comment reactions, declared in GitHub's display order. Providers
 * map these names to their own emoji identifiers.
 */
export enum PullRequestReactionContent {
  ThumbsUp = 'thumbs_up',
  ThumbsDown = 'thumbs_down',
  Laugh = 'laugh',
  Hooray = 'hooray',
  Confused = 'confused',
  Heart = 'heart',
  Rocket = 'rocket',
  Eyes = 'eyes',
}
