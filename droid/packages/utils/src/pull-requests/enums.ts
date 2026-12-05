/** What a pull request's generated file is, by its name. */
export enum PullRequestGeneratedFileKind {
  Lockfile = 'lockfile',
  Snapshot = 'snapshot',
  /** Other generator output, such as a minified bundle or protobuf code. */
  Output = 'output',
}

/** A Code Review search qualifier, by the key a query names it with. */
export enum PullRequestSearchKey {
  Is = 'is',
  Author = 'author',
  /** A user whose review is requested, directly or through a team. */
  Reviewer = 'review-requested',
  /** A user whose review is requested directly, not only through a team. */
  DirectReviewer = 'user-review-requested',
  /** A team whose review is requested, as `org/team-slug`. */
  TeamReviewer = 'team-review-requested',
  /** A user who reviewed the pull request. */
  ReviewedBy = 'reviewed-by',
  Assignee = 'assignee',
  /** A user the pull request involves in any way. */
  Involves = 'involves',
  Mentions = 'mentions',
  Commenter = 'commenter',
  Label = 'label',
  Milestone = 'milestone',
  /** Something the pull request has none of, such as a label. */
  No = 'no',
  Repo = 'repo',
  Review = 'review',
  Checks = 'checks',
  Base = 'base',
  Head = 'head',
  Updated = 'updated',
  Created = 'created',
  Closed = 'closed',
  Merged = 'merged',
  /** The order results list in, which narrows nothing. */
  Sort = 'sort',
}

/** What one stretch of a Code Review search query is, for highlighting it. */
export enum PullRequestSearchQuerySegmentKind {
  Text = 'text',
  /** The `-` that excludes a qualifier's matches. */
  Negation = 'negation',
  /** A qualifier's key and its colon, as in `label:`. */
  Key = 'key',
  Value = 'value',
}

/** Why one token of a Code Review search query cannot be searched. */
export enum PullRequestSearchQueryIssueCode {
  UnknownQualifier = 'unknown_qualifier',
  MissingValue = 'missing_value',
  InvalidValue = 'invalid_value',
  /** A qualifier the code host reads one value of was given another. */
  Repeated = 'repeated',
  NotNegatable = 'not_negatable',
  /** The code host does not read the qualifier yet. */
  Unsupported = 'unsupported',
  TooManyValues = 'too_many_values',
  TextTooLong = 'text_too_long',
}

/**
 * Why one state token of a Code Review search query changes nothing the
 * query searches, though the query still searches.
 */
export enum PullRequestSearchQueryNoteCode {
  /**
   * Another token names the other state of its kind and outweighs it,
   * whichever was typed first.
   */
  IgnoredState = 'ignored_state',
  /**
   * It and an earlier `state:` or `draft:` name both states of a kind,
   * so the search reads neither.
   */
  CanceledState = 'canceled_state',
}

/**
 * How ready an open pull request is to merge: the most pressing reason it
 * cannot, as `getPullRequestReadiness` ranks them, or that it can.
 */
export enum PullRequestReadiness {
  Draft = 'draft',
  MergeConflicts = 'merge_conflicts',
  ChangesRequested = 'changes_requested',
  /** A check the base branch requires failed. */
  RequiredChecksFailing = 'required_checks_failing',
  ReviewRequired = 'review_required',
  /** The base branch requires every conversation resolved, and some are not. */
  UnresolvedConversations = 'unresolved_conversations',
  /** A check the base branch requires has not finished. */
  ChecksRunning = 'checks_running',
  /** The base branch requires the head to be up to date before merging. */
  BranchOutOfDate = 'branch_out_of_date',
  /** The provider blocks the merge and does not say why. */
  MergeBlocked = 'merge_blocked',
  Ready = 'ready',
}
