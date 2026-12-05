import { DAEMON_CHECKOUT_METADATA_DIRECTORIES_MAX } from '@factory/droid-sdk-core/protocol/daemon';

import { SessionSidebarHeaderItem } from './enums';

import type {
  SessionSidebarCustomizationLimits,
  UserAmbientDefaultSettings,
  UserMissionDefaultSettings,
} from './types';

/**
 * Payload bound on a user's additional mission machines. Not a product cap
 * on how many computers a mission may use; it keeps one profile field from
 * growing without limit.
 */
export const USER_MISSION_MACHINES_MAX = 50;

/** Saved session sidebar views a user may keep in one org. */
export const USER_SESSION_SIDEBAR_VIEWS_MAX = 50;

/** Longest saved session sidebar view name, in characters. */
export const SESSION_SIDEBAR_VIEW_NAME_MAX_LENGTH = 40;

/**
 * UTF-8 bound on one saved sidebar view request body. Filter keys can be long
 * paths, so the per-field bounds alone would admit a view far larger than
 * any the sidebar builds.
 */
export const SESSION_SIDEBAR_VIEW_REQUEST_MAX_BYTES = 65_536;

/** Saved Code Review views a user may keep in one org. */
export const USER_CODE_REVIEW_VIEWS_MAX = 20;

/** Longest saved Code Review view name, in characters. */
export const CODE_REVIEW_VIEW_NAME_MAX_LENGTH = 40;

/** Longest search query a saved Code Review view may hold, in characters. */
export const CODE_REVIEW_VIEW_QUERY_MAX_LENGTH = 512;

/**
 * UTF-8 bound on one saved Code Review view request body, well above the
 * largest name and query the per-field bounds admit.
 */
export const CODE_REVIEW_VIEW_REQUEST_MAX_BYTES = 8_192;

/** Custom session sidebar sections a user may keep in one org. */
export const USER_SESSION_SIDEBAR_SECTIONS_MAX = 20;

/** Longest custom session sidebar section name, in characters. */
export const SESSION_SIDEBAR_SECTION_NAME_MAX_LENGTH = 40;

export const SESSION_SIDEBAR_CUSTOMIZATION_LIMITS: SessionSidebarCustomizationLimits =
  {
    maxSections: USER_SESSION_SIDEBAR_SECTIONS_MAX,
    maxSectionNameLength: SESSION_SIDEBAR_SECTION_NAME_MAX_LENGTH,
  };

/**
 * Ids one sidebar layout list may hold. Built-in ids, custom section UUIDs,
 * and ids only newer clients know all count, so the bound sits well above
 * the sections and header items any client shows.
 */
export const SESSION_SIDEBAR_LAYOUT_IDS_MAX = 100;

/**
 * UTF-8 bound on one sidebar customization request body. It sits below what
 * the per-list id bounds alone would admit and far above any layout a client
 * builds.
 */
export const SESSION_SIDEBAR_CUSTOMIZATION_REQUEST_MAX_BYTES = 16_384;

/**
 * Checkout heads Prem serves for one user in one org: the most recently
 * saved. The sidebar saves an older one again when it reads it.
 */
export const SESSION_SIDEBAR_CHECKOUT_HEADS_MAX = 200;

/** Directories one save may cover: as many as one checkout read does. */
export const SESSION_SIDEBAR_CHECKOUT_HEADS_SAVE_MAX =
  DAEMON_CHECKOUT_METADATA_DIRECTORIES_MAX;

/**
 * UTF-8 bound on one checkout heads save body. A full save whose ASCII paths
 * and branch names reach their length limits fits within it.
 */
export const SESSION_SIDEBAR_CHECKOUT_HEADS_REQUEST_MAX_BYTES = 1_048_576;

/**
 * Navigation buttons a layout the user never saved hides, so they start in
 * the sidebar's More menu.
 */
export const DEFAULT_SESSION_SIDEBAR_HIDDEN_HEADER_ITEMS: readonly SessionSidebarHeaderItem[] =
  [
    SessionSidebarHeaderItem.Home,
    SessionSidebarHeaderItem.AllSessions,
    SessionSidebarHeaderItem.AllWorkstreams,
    SessionSidebarHeaderItem.MissionControl,
    SessionSidebarHeaderItem.CodeReview,
  ];

/**
 * Query parameter, set to `true`, with which a client of
 * `/api/user/settings/mission-defaults` reads any default machine, a
 * computer included. Without it the response carries only a template
 * default, which released clients can parse, and a save that names no
 * default keeps a computer default the client never saw. A client sending
 * it reads a default of a kind added later as none and would clear it on
 * save, so a new kind needs its own parameter.
 */
export const MISSION_DEFAULTS_INCLUDE_DEFAULT_MACHINE_PARAM =
  'includeDefaultMachine';

/**
 * What a user who never saved Missions v2 defaults gets: delegation on, no
 * default machine, no additional machines, the default compaction budget.
 */
export const DEFAULT_USER_MISSION_DEFAULT_SETTINGS: UserMissionDefaultSettings =
  {
    remoteDelegationEnabled: true,
    machines: [],
  };

/** What a user who never saved ambient defaults gets: ambient mode on for both. */
export const DEFAULT_USER_AMBIENT_DEFAULT_SETTINGS: UserAmbientDefaultSettings =
  {
    sessions: true,
    workstreams: true,
  };

/**
 * Orchestrator compaction budget, in context tokens, until the user sets
 * one. Read through `resolveMissionOrchestratorCompactionTokenLimit` in
 * `@factory/utils/mission`.
 */
export const DEFAULT_MISSION_ORCHESTRATOR_COMPACTION_TOKEN_LIMIT = 300_000;

/** Largest compaction budget, in context tokens, a cloud setting may hold. */
export const MAX_COMPACTION_TOKEN_LIMIT = 2_000_000;
