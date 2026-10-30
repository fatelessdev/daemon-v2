export const SOFTWARE_FACTORY_WORKSTREAMS_DIRECTORY =
  'software-factory/workstreams';

/** Shared prefix for Software Factory activity branches. */
export const SOFTWARE_FACTORY_ACTIVITY_BRANCH_PREFIX = 'sf/';

/** Base clones live under `<workstream>/repos/<repoDir>` (created by the creation agent). */
export const SOFTWARE_FACTORY_REPOS_SUBDIR = 'repos';

/** Per-slot worktrees live under `<workstream>/worktrees/slot-<n>/<repoDir>` (created by workers). */
export const SOFTWARE_FACTORY_WORKTREES_SUBDIR = 'worktrees';

/** Directory name prefix for a worker slot, e.g. `slot-0`. */
export const SOFTWARE_FACTORY_SLOT_DIR_PREFIX = 'slot-';

/** Interactive review workspaces live under `<workstream>/review-sessions/<activityId>`. */
export const SOFTWARE_FACTORY_REVIEW_SESSIONS_SUBDIR = 'review-sessions';

export const SOFTWARE_FACTORY_WORKSTREAM_HTML_FILES = [
  'index.html',
  'dashboard.html',
] as const;

export const SOFTWARE_FACTORY_WORKSTREAM_SCRIPT_FILES = [
  'index.js',
  'dashboard.js',
] as const;

export const SOFTWARE_FACTORY_WORKSTREAM_DATA_FILE = 'dashboard-data.json';

/**
 * Identity marker stamped into a workstream directory. Directories are named
 * by slug, but slugs are reusable after soft delete; the marker binds the
 * directory to one workstream id so pools, cleanup, and CLI verbs never
 * operate on a directory inherited from an unrelated workstream.
 */
export const SOFTWARE_FACTORY_WORKSTREAM_MARKER_FILE = 'workstream.json';

/**
 * Version of the builtin creation template's generated-skill contracts.
 *
 * A workstream's generated `skills/` are authored once, at creation, from the
 * template current at that moment; nothing reaches a running workstream
 * afterwards. Stamping the authoring version on the row lets the worker pool
 * notice that a workstream is behind and regenerate it.
 *
 * Bump this in the same commit as any change to what the creation template
 * tells the generating agent to write into a generated skill. A change that
 * only rewords the creation interview does not need a bump; a change to a
 * generated skill's procedure or contracts does, or the fleet never picks it
 * up.
 */
export const SOFTWARE_FACTORY_SKILLS_TEMPLATE_VERSION = 13;

/**
 * Size of both the change-worker and the steward pool a template-backed
 * workstream (one with an `executionTemplateId`) starts with when its creator
 * does not choose one. Each run gets a fresh computer from the template, so
 * parallel workers do not compete for one host the way they do on a
 * persistent computer, which keeps the smaller `worker_concurrency` and
 * `steward_concurrency` column defaults.
 */
export const SOFTWARE_FACTORY_TEMPLATE_WORKSTREAM_POOL_CONCURRENCY = 5;
