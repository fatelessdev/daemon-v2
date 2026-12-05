import {
  PullRequestListSort,
  PullRequestSearchChecksState,
  PullRequestSearchQualifier,
  PullRequestSearchState,
  PullRequestSearchStatus,
  PullRequestState,
} from '@factory/common/api/pull-requests';

import { PullRequestSearchKey } from './enums';

/**
 * The states `is:` names that a server reading only `status` reads alike,
 * each as that status. A code host that does not list
 * `PullRequestSearchQualifier.States` reads one of these at most.
 */
export const PULL_REQUEST_SEARCH_LEGACY_STATUSES: Partial<
  Record<PullRequestSearchState, PullRequestSearchStatus>
> = {
  [PullRequestSearchState.Open]: PullRequestSearchStatus.Open,
  [PullRequestSearchState.Merged]: PullRequestSearchStatus.Merged,
};

/**
 * The states `is:` names that each `status` lists. `is:closed` also
 * matches merged pull requests, and `is:draft` closed drafts.
 */
export const PULL_REQUEST_SEARCH_STATUS_STATES: Record<
  PullRequestSearchStatus,
  readonly PullRequestSearchState[]
> = {
  [PullRequestSearchStatus.Open]: [PullRequestSearchState.Open],
  [PullRequestSearchStatus.Draft]: [
    PullRequestSearchState.Open,
    PullRequestSearchState.Draft,
  ],
  [PullRequestSearchStatus.Closed]: [
    PullRequestSearchState.Closed,
    PullRequestSearchState.Unmerged,
  ],
  [PullRequestSearchStatus.Merged]: [PullRequestSearchState.Merged],
  [PullRequestSearchStatus.All]: [],
};

/**
 * The pull request states each `is:` state lists, as GitHub's search lists
 * them: `is:draft` lists drafts in any state, and `-is:draft` the rest.
 */
export const PULL_REQUEST_SEARCH_STATE_STATES: Record<
  PullRequestSearchState,
  readonly PullRequestState[]
> = {
  [PullRequestSearchState.Open]: [PullRequestState.Open],
  [PullRequestSearchState.Closed]: [
    PullRequestState.Closed,
    PullRequestState.Merged,
  ],
  [PullRequestSearchState.Merged]: [PullRequestState.Merged],
  [PullRequestSearchState.Unmerged]: [
    PullRequestState.Open,
    PullRequestState.Closed,
  ],
  [PullRequestSearchState.Draft]: Object.values(PullRequestState),
  [PullRequestSearchState.Ready]: Object.values(PullRequestState),
};

/**
 * The other state of each state's kind, which one named later replaces,
 * and what `-is:` naming the state lists.
 */
export const PULL_REQUEST_SEARCH_OPPOSITE_STATES: Record<
  PullRequestSearchState,
  PullRequestSearchState
> = {
  [PullRequestSearchState.Open]: PullRequestSearchState.Closed,
  [PullRequestSearchState.Closed]: PullRequestSearchState.Open,
  [PullRequestSearchState.Merged]: PullRequestSearchState.Unmerged,
  [PullRequestSearchState.Unmerged]: PullRequestSearchState.Merged,
  [PullRequestSearchState.Draft]: PullRequestSearchState.Ready,
  [PullRequestSearchState.Ready]: PullRequestSearchState.Draft,
};

/**
 * The states `is:` names, as GitHub's does. A query names
 * `PullRequestSearchState.Ready` only as `-is:draft` or `draft:false`.
 */
export const PULL_REQUEST_SEARCH_IS_STATES: readonly PullRequestSearchState[] =
  Object.values(PullRequestSearchState).filter(
    (state) => state !== PullRequestSearchState.Ready
  );

/**
 * The qualifiers a leading `-` can exclude the matches of, each with what a
 * code host must list in `searchQualifiers` before a query may exclude them.
 * `-is:` names the state opposite the one it names.
 */
export const PULL_REQUEST_SEARCH_NEGATED_KEY_QUALIFIERS: Partial<
  Record<PullRequestSearchKey, PullRequestSearchQualifier>
> = {
  [PullRequestSearchKey.Is]: PullRequestSearchQualifier.States,
  [PullRequestSearchKey.Author]: PullRequestSearchQualifier.ExcludedAuthors,
  [PullRequestSearchKey.DirectReviewer]:
    PullRequestSearchQualifier.ExcludedDirectReviewers,
  [PullRequestSearchKey.TeamReviewer]:
    PullRequestSearchQualifier.ExcludedTeamReviewers,
  [PullRequestSearchKey.ReviewedBy]:
    PullRequestSearchQualifier.ExcludedReviewedBy,
  [PullRequestSearchKey.Assignee]: PullRequestSearchQualifier.ExcludedAssignees,
  [PullRequestSearchKey.Involves]: PullRequestSearchQualifier.ExcludedInvolves,
  [PullRequestSearchKey.Mentions]: PullRequestSearchQualifier.ExcludedMentions,
  [PullRequestSearchKey.Commenter]:
    PullRequestSearchQualifier.ExcludedCommenters,
  [PullRequestSearchKey.Label]: PullRequestSearchQualifier.ExcludedLabels,
  [PullRequestSearchKey.Milestone]:
    PullRequestSearchQualifier.ExcludedMilestones,
  [PullRequestSearchKey.Repo]: PullRequestSearchQualifier.ExcludedRepositories,
};

/** Qualifiers whose value is a login, or `@me` for the requesting user. */
export const PULL_REQUEST_SEARCH_LOGIN_KEYS: ReadonlySet<PullRequestSearchKey> =
  new Set([
    PullRequestSearchKey.Author,
    PullRequestSearchKey.Reviewer,
    PullRequestSearchKey.DirectReviewer,
    PullRequestSearchKey.ReviewedBy,
    PullRequestSearchKey.Assignee,
    PullRequestSearchKey.Involves,
    PullRequestSearchKey.Mentions,
    PullRequestSearchKey.Commenter,
  ]);

/**
 * What a code host must list in `searchQualifiers` before a query may use
 * each qualifier newer than the original filters, as often as it likes.
 */
export const PULL_REQUEST_SEARCH_KEY_QUALIFIERS: Partial<
  Record<PullRequestSearchKey, PullRequestSearchQualifier>
> = {
  [PullRequestSearchKey.DirectReviewer]:
    PullRequestSearchQualifier.DirectReviewers,
  [PullRequestSearchKey.TeamReviewer]: PullRequestSearchQualifier.TeamReviewers,
  [PullRequestSearchKey.ReviewedBy]: PullRequestSearchQualifier.ReviewedBy,
  [PullRequestSearchKey.Involves]: PullRequestSearchQualifier.Involves,
  [PullRequestSearchKey.Mentions]: PullRequestSearchQualifier.Mentions,
  [PullRequestSearchKey.Commenter]: PullRequestSearchQualifier.Commenters,
  [PullRequestSearchKey.Milestone]: PullRequestSearchQualifier.Milestones,
  [PullRequestSearchKey.No]: PullRequestSearchQualifier.Missing,
  [PullRequestSearchKey.Review]: PullRequestSearchQualifier.Review,
  [PullRequestSearchKey.Checks]: PullRequestSearchQualifier.Checks,
  [PullRequestSearchKey.Base]: PullRequestSearchQualifier.Base,
  [PullRequestSearchKey.Head]: PullRequestSearchQualifier.Head,
  [PullRequestSearchKey.Updated]: PullRequestSearchQualifier.Updated,
  [PullRequestSearchKey.Created]: PullRequestSearchQualifier.Created,
  [PullRequestSearchKey.Closed]: PullRequestSearchQualifier.Closed,
  [PullRequestSearchKey.Merged]: PullRequestSearchQualifier.Merged,
  [PullRequestSearchKey.Sort]: PullRequestSearchQualifier.Sort,
};

/**
 * What a code host must list in `searchQualifiers` before a query may give
 * a second value of a qualifier the original filters read once.
 */
export const PULL_REQUEST_SEARCH_REPEATED_KEY_QUALIFIERS: Partial<
  Record<PullRequestSearchKey, PullRequestSearchQualifier>
> = {
  [PullRequestSearchKey.Is]: PullRequestSearchQualifier.States,
  [PullRequestSearchKey.Author]: PullRequestSearchQualifier.Authors,
  [PullRequestSearchKey.Reviewer]: PullRequestSearchQualifier.Reviewers,
  [PullRequestSearchKey.Assignee]: PullRequestSearchQualifier.Assignees,
  [PullRequestSearchKey.Label]: PullRequestSearchQualifier.Labels,
  [PullRequestSearchKey.Repo]: PullRequestSearchQualifier.Repositories,
};

/**
 * GitHub's `sort:` name for each order but best match, which is the order
 * GitHub lists in without one, in the order suggestions list them. GitHub
 * also reads a field alone, such as `sort:created`, as its `-desc` order.
 */
export const PULL_REQUEST_SEARCH_SORT_NAMES: Record<
  Exclude<PullRequestListSort, PullRequestListSort.Relevance>,
  string
> = {
  [PullRequestListSort.Updated]: 'updated-desc',
  [PullRequestListSort.UpdatedAsc]: 'updated-asc',
  [PullRequestListSort.Created]: 'created-desc',
  [PullRequestListSort.CreatedAsc]: 'created-asc',
  [PullRequestListSort.Comments]: 'comments-desc',
  [PullRequestListSort.CommentsAsc]: 'comments-asc',
  [PullRequestListSort.Reactions]: 'reactions-desc',
  [PullRequestListSort.ReactionsAsc]: 'reactions-asc',
  [PullRequestListSort.Interactions]: 'interactions-desc',
  [PullRequestListSort.InteractionsAsc]: 'interactions-asc',
};

/** GitHub's `status:` name for each check rollup. */
export const PULL_REQUEST_SEARCH_CHECKS_STATUSES: Record<
  PullRequestSearchChecksState,
  string
> = {
  [PullRequestSearchChecksState.Passing]: 'success',
  [PullRequestSearchChecksState.Failing]: 'failure',
  [PullRequestSearchChecksState.Pending]: 'pending',
};
