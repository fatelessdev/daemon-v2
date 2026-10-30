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
 * Every built-in config id. Configs are hardcoded rather than user-created,
 * so the update endpoint accepts exactly these.
 */
export const AGENT_PROFILE_IDS = [
  DEFAULT_AGENT_PROFILE_ID,
  SOFTWARE_FACTORY_AGENT_PROFILE_ID,
] as const;

/**
 * Query param that, set to `false`, makes the config list read-only: a
 * Manager read skips bootstrapping missing defaults (service account,
 * execution template, built-in configs). For surfaces that only need to know
 * which configs exist.
 */
export const AGENT_PROFILES_BOOTSTRAP_PARAM = 'bootstrap';

/** Display name of the built-in default agent profile. */
export const AGENT_PROFILE_DEFAULT_NAME = 'Default Config';

/** Display name of the built-in Software Factory chat config. */
export const AGENT_PROFILE_SOFTWARE_FACTORY_NAME = 'Software Factory Chat';

/** Name reserved for the service account created with the default config. */
export const AGENT_PROFILE_DEFAULT_SERVICE_ACCOUNT_NAME = 'factory-delegations';

/**
 * Default per-computer concurrent worker session cap when the config
 * omits one. Matches the settings page's initial "Per machine parallel worker limit".
 */
export const AGENT_PROFILE_DEFAULT_PARALLEL_LIMIT = 3;

/** Bounds enforced on admin-submitted config values. */
export const AGENT_PROFILE_PARALLEL_LIMIT_MAX = 50;
export const AGENT_PROFILE_PLUGINS_MAX = 20;
export const AGENT_PROFILE_CUSTOM_INSTRUCTIONS_MAX_LENGTH = 10_000;
export const AGENT_PROFILE_NAME_MAX_LENGTH = 100;
