import { PullRequestMergeMethod } from './enums';

/** The code host GitHub's cloud API serves, as Code Review lists it. */
export const GITHUB_PULL_REQUEST_CODE_HOST = 'github.com';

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
 * clients that can render a `PullRequestImageUrlResponse`. A server that
 * predates it ignores the parameter and answers oversized media with 413.
 */
export const PULL_REQUEST_IMAGE_DIRECT_URL_PARAM = 'directUrl';

/**
 * Refinement message for a lease request that pins only one revision. It is
 * fixed text, so the CLI may show it without echoing caller input.
 */
export const PULL_REQUEST_LEASE_REVISION_PAIR_MESSAGE =
  'baseSha and headSha must be provided together';

/**
 * Sent with a layer manifest lease request by clients that read walkthrough
 * insights. Released CLIs parse `previousManifest` strictly and reject its
 * insight fields, so the server includes them only when this is `true`.
 */
export const PULL_REQUEST_LAYER_MANIFEST_INSIGHTS_HEADER =
  'X-Factory-Layer-Manifest-Insights';

/** Walkthrough insight submission limits that keep them readable without zooming. */
export const PULL_REQUEST_WALKTHROUGH_LIMITS = {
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
  refsPerItem: 8,
} as const;
