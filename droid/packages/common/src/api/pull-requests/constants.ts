import { PullRequestMergeMethod } from './enums';

import type { PullRequestListQuery } from './types';

/** The code host GitHub's cloud API serves, as Code Review lists it. */
export const GITHUB_PULL_REQUEST_CODE_HOST = 'github.com';

/** The code host GitLab's cloud API serves, as Code Review lists it. */
export const GITLAB_PULL_REQUEST_CODE_HOST = 'gitlab.com';

/** Every merge method GitHub offers. */
export const GITHUB_PULL_REQUEST_MERGE_METHODS: readonly PullRequestMergeMethod[] =
  [
    PullRequestMergeMethod.Squash,
    PullRequestMergeMethod.Merge,
    PullRequestMergeMethod.Rebase,
  ];

/** GitLab has no atomic rebase-and-merge, so it offers only these methods. */
export const GITLAB_PULL_REQUEST_MERGE_METHODS: readonly PullRequestMergeMethod[] =
  [PullRequestMergeMethod.Squash, PullRequestMergeMethod.Merge];

export const PULL_REQUEST_METADATA_BATCH_SIZE = 50;
export const PULL_REQUEST_METADATA_CONCURRENCY = 5;
export const PULL_REQUEST_METADATA_MAX_URLS = 500;

/**
 * Reads one `POST /api/v1/pull-requests/reads` request may carry; a review
 * page opens a pull request with about half as many.
 */
export const PULL_REQUEST_READS_MAX_READS = 16;

/** `POST /api/v1/pull-requests/reads` answers with Server-Sent Events. */
export const PULL_REQUEST_READS_MEDIA_TYPE = 'text/event-stream';

/** Pull requests one list page holds unless the request asks for fewer. */
export const PULL_REQUEST_LIST_DEFAULT_LIMIT = 50;

/** Most pull requests one list page may ask for. */
export const PULL_REQUEST_LIST_MAX_LIMIT = 100;

/** Longest search text a list or search query may carry, after trimming. */
export const PULL_REQUEST_SEARCH_TEXT_MAX_LENGTH = 256;

/** Longest repository path a search may name or look for. */
export const PULL_REQUEST_REPOSITORY_PATH_MAX_LENGTH = 255;

/** Longest branch name a search filter or branch lookup may carry. */
export const PULL_REQUEST_SEARCH_BRANCH_MAX_LENGTH = 255;

/** Most values one repeated list filter, such as `label`, may carry. */
export const PULL_REQUEST_SEARCH_MAX_VALUES = 10;

/** The login a Code Review search names the requesting user with. */
export const PULL_REQUEST_SEARCH_VIEWER_LOGIN = '@me';

/**
 * Whether each field of a Code Review list query holds user content: the
 * typed text, the repositories it is scoped to, and the logins, teams,
 * labels, milestones, and branches it filters on. Every field is listed, so
 * a new one must say.
 */
const PULL_REQUEST_LIST_QUERY_USER_CONTENT = {
  host: false,
  view: false,
  status: false,
  state: false,
  text: true,
  author: true,
  reviewer: true,
  directReviewer: true,
  excludedDirectReviewers: true,
  teamReviewer: true,
  excludedTeamReviewers: true,
  reviewedBy: true,
  excludedReviewedBy: true,
  assignee: true,
  excludedAssignees: true,
  involves: true,
  excludedInvolves: true,
  mentions: true,
  excludedMentions: true,
  commenter: true,
  excludedCommenters: true,
  label: true,
  excludedLabels: true,
  excludedAuthors: true,
  milestone: true,
  excludedMilestones: true,
  missing: false,
  review: false,
  checks: false,
  base: true,
  head: true,
  updated: false,
  created: false,
  closed: false,
  merged: false,
  repository: true,
  excludedRepositories: true,
  sort: false,
  cursor: true,
  limit: false,
  fields: false,
} satisfies Record<keyof PullRequestListQuery, boolean>;

/** The Code Review list query fields that telemetry must not record. */
export const PULL_REQUEST_LIST_QUERY_USER_CONTENT_FIELDS: readonly string[] =
  Object.entries(PULL_REQUEST_LIST_QUERY_USER_CONTENT).flatMap(
    ([field, userContent]) => (userContent ? [field] : [])
  );

/**
 * Raster formats accepted by PR file-image previews. Extensions select files
 * in the UI; the backend must still verify the corresponding image signature.
 * SVG is intentionally excluded because it requires an active-content policy.
 */
export const PULL_REQUEST_FILE_IMAGE_FORMATS = {
  png: { contentType: 'image/png', extensions: ['png'] },
  jpeg: { contentType: 'image/jpeg', extensions: ['jpg', 'jpeg'] },
  gif: { contentType: 'image/gif', extensions: ['gif'] },
  webp: { contentType: 'image/webp', extensions: ['webp'] },
  avif: { contentType: 'image/avif', extensions: ['avif'] },
} as const;

/**
 * Files per `GET /api/v1/pull-requests/hunks` request. Matches the provider
 * blob batch size so one request maps onto one GraphQL query per side.
 */
export const PULL_REQUEST_HUNKS_BATCH_SIZE = 15;

/**
 * Pseudo comment id addressing media extracted from a PR description (rather
 * than from a provider comment) in the pull-request image-proxy endpoints.
 */
export const PULL_REQUEST_BODY_COMMENT_ID = 'pr-body';

/**
 * Query parameter (set to `true`) on `POST /api/v1/pull-requests/image` by
 * clients that can render a `PullRequestImageUrlResponse`, whose URL is a
 * provider's signed URL or a backend media stream on the API origin. A server
 * that predates it ignores the parameter and answers oversized media with 413.
 */
export const PULL_REQUEST_IMAGE_DIRECT_URL_PARAM = 'directUrl';

/**
 * Refinement message for a manifest-begin request that pins only one
 * revision. It is fixed text, so the CLI may show it without echoing caller
 * input.
 */
export const PULL_REQUEST_LEASE_REVISION_PAIR_MESSAGE =
  'baseSha and headSha must be provided together';

/**
 * Sent with a manifest-begin request by clients that read walkthrough
 * insights. Released CLIs parse `previousManifest` strictly and reject its
 * insight fields, so the server includes them only when this is `true`.
 */
export const PULL_REQUEST_LAYER_MANIFEST_INSIGHTS_HEADER =
  'X-Factory-Layer-Manifest-Insights';

/**
 * Sent with a manifest-begin request: the architecture node kinds the client
 * reads, comma-separated. A client parses a kind it does not know as
 * `module` and stores that when it keeps the diagram, so the server sends
 * such kinds as ones the client reads. CLIs released before this header
 * send none.
 */
export const PULL_REQUEST_LAYER_MANIFEST_NODE_KINDS_HEADER =
  'X-Factory-Layer-Manifest-Node-Kinds';

/**
 * Layer manifest and walkthrough insight submission limits. The counts keep
 * insights readable without zooming.
 */
export const PULL_REQUEST_WALKTHROUGH_LIMITS = {
  primaryLayers: 50,
  sectionId: 128,
  sectionName: 120,
  layerSummary: 2000,
  overview: 4000,
  productChanges: 25,
  /**
   * A payload ceiling, not a target: the walkthrough skill keeps only internal
   * changes that pass its importance filter, however many that is.
   */
  internalChanges: 25,
  architectureNodes: 20,
  architectureEdges: 30,
  architectureGroups: 4,
  architectureNodesPerGroup: 8,
  architectureNodeLabel: 40,
  architectureEdgeLabel: 24,
  architectureNodeId: 64,
  architectureNodeGroup: 40,
  architectureNodeDescription: 400,
  architectureNodeMembers: 8,
  architectureNodeMember: 80,
  changeId: 128,
  changeTitle: 120,
  changeSurface: 80,
  /** `before`, `after`, `summary`, and `whyItMatters` of a change. */
  changeText: 600,
  refsPerItem: 8,
  refSymbol: 120,
} as const;
