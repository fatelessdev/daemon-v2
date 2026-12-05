import { WorkosMembershipRole } from '../../../organization/enums';

/**
 * Id of the org's built-in default agent profile. Serves every delegation
 * surface (Slack, Linear, Jira, Teams).
 */
export const DEFAULT_AGENT_PROFILE_ID = 'default';

/**
 * Id of the built-in profile that powers the Software Factory side chat.
 * Bootstrapped alongside `default` with the same identity and template so an
 * admin only ever tunes model, reasoning, instructions, and template.
 */
export const SOFTWARE_FACTORY_AGENT_PROFILE_ID = 'software-factory';

/**
 * Id of the built-in profile GitHub automations run on: its service account
 * is their identity, and its environment provisions their computers. Nothing
 * offers it where profiles are picked, and only Managers may run or act as
 * its account. It names repository automations rather than GitHub, so
 * automations from other code hosts can run on it too.
 */
export const GITHUB_AGENT_PROFILE_ID = 'factory-repo-automations';

/**
 * Every built-in profile id. Built-in profiles always exist, serve the whole
 * organization, and cannot be deleted or restricted to groups. Every other id
 * names a custom profile an admin created.
 */
export const AGENT_PROFILE_IDS = [
  DEFAULT_AGENT_PROFILE_ID,
  SOFTWARE_FACTORY_AGENT_PROFILE_ID,
  GITHUB_AGENT_PROFILE_ID,
] as const;

/** Custom profile ids are generated, but stored ids are bounded either way. */
export const AGENT_PROFILE_ID_MAX_LENGTH = 64;

/** Custom profiles an organization can hold, besides the built-in ones. */
export const AGENT_PROFILE_CUSTOM_MAX_COUNT = 500;

/** Longest target id an agent profile assignment can name. */
export const AGENT_PROFILE_TARGET_ID_MAX_LENGTH = 256;

/** Custom profiles one target can be assigned, besides the implicit default. */
export const AGENT_PROFILE_ASSIGNMENTS_PER_TARGET_MAX = 50;

/**
 * Settings URL that opens one agent profile's editor:
 * `?agentProfile=<id>&agentProfileSection=<section>#agent-profile`. The
 * hash is the Agent Profiles section's anchor; the section names a tab of
 * the editor and falls back to the first one.
 */
export const AGENT_PROFILE_SETTINGS_HASH = 'agent-profile';
export const AGENT_PROFILE_SEARCH_PARAM = 'agentProfile';
export const AGENT_PROFILE_SECTION_SEARCH_PARAM = 'agentProfileSection';
export const AGENT_PROFILE_CONNECTORS_SECTION = 'connectors';
export const AGENT_PROFILE_DELEGATIONS_SECTION = 'delegations';
export const AGENT_PROFILE_PLUGINS_SECTION = 'plugins';
/** Opens one delegation app's setup inside the editor's Delegations tab. */
export const AGENT_PROFILE_DELEGATION_APP_SEARCH_PARAM = 'delegationApp';

/** Groups one profile's access can list. */
export const AGENT_PROFILE_ACCESS_GROUPS_MAX = 50;

/** Organization roles an access list can name, with labels for server refusals. */
export const AGENT_PROFILE_ACCESS_ROLES = [
  { id: WorkosMembershipRole.Owner, name: 'Owners' },
] as const;

/** Individual users one profile's access can list. */
export const AGENT_PROFILE_ACCESS_USERS_MAX = 200;

/** Longest user id an access list can name. */
export const AGENT_PROFILE_ACCESS_USER_ID_MAX_LENGTH = 128;

/**
 * Query param that, set to `false`, makes the config list read-only: a
 * Manager read skips bootstrapping missing defaults (service account,
 * execution template, built-in configs). For surfaces that only need to know
 * which configs exist.
 */
export const AGENT_PROFILES_BOOTSTRAP_PARAM = 'bootstrap';

/** Display name of the built-in default agent profile. */
export const AGENT_PROFILE_DEFAULT_NAME = 'Org Default';

/** Name reserved for the service account created with the default config. */
export const AGENT_PROFILE_DEFAULT_SERVICE_ACCOUNT_NAME = 'factory-delegations';

/** Display name of the built-in profile GitHub automations run on. */
export const GITHUB_AGENT_PROFILE_NAME = 'Repo Automations';

/** Name reserved for the service account created with the Repo Automations profile. */
export const GITHUB_AGENT_PROFILE_SERVICE_ACCOUNT_NAME =
  'factory-repo-automations';

/**
 * Default per-computer concurrent worker session cap when the config
 * omits one. Matches the settings page's initial "Per machine parallel worker limit".
 */
export const AGENT_PROFILE_DEFAULT_PARALLEL_LIMIT = 10;

/** Bounds enforced on admin-submitted config values. */
export const AGENT_PROFILE_PARALLEL_LIMIT_MAX = 50;
export const AGENT_PROFILE_PLUGINS_MAX = 20;
export const AGENT_PROFILE_CUSTOM_INSTRUCTIONS_MAX_LENGTH = 10_000;
export const AGENT_PROFILE_NAME_MAX_LENGTH = 100;
export const AGENT_PROFILE_DESCRIPTION_MAX_LENGTH = 100;
