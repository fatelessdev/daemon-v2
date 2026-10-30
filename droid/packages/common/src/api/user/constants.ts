import { SessionSidebarHeaderItem } from './enums';

import type {
  SessionSidebarCustomizationLimits,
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
 * Navigation buttons a layout the user never saved hides, so they start in
 * the sidebar's More menu.
 */
export const DEFAULT_SESSION_SIDEBAR_HIDDEN_HEADER_ITEMS: readonly SessionSidebarHeaderItem[] =
  [
    SessionSidebarHeaderItem.Home,
    SessionSidebarHeaderItem.AllSessions,
    SessionSidebarHeaderItem.AllWorkstreams,
    SessionSidebarHeaderItem.MissionControl,
  ];

/**
 * What a user who never saved Missions v2 defaults gets: delegation on, no
 * default template, no additional machines, the default compaction budget.
 */
export const DEFAULT_USER_MISSION_DEFAULT_SETTINGS: UserMissionDefaultSettings =
  {
    remoteDelegationEnabled: true,
    machines: [],
  };

/**
 * Orchestrator compaction budget, in context tokens, until the user sets
 * one. Read through `resolveMissionOrchestratorCompactionTokenLimit` in
 * `@factory/utils/mission`.
 */
export const DEFAULT_MISSION_ORCHESTRATOR_COMPACTION_TOKEN_LIMIT = 500_000;

/** Largest compaction budget, in context tokens, a cloud setting may hold. */
export const MAX_COMPACTION_TOKEN_LIMIT = 2_000_000;
