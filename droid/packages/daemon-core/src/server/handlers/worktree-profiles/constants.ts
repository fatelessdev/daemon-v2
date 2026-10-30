/** Directory name under the factory home for worktree setup profiles. */
export const WORKTREE_SETUPS_DIR_NAME = 'worktree-setups';

/** Index file name within a project's profile directory. */
export const PROFILE_INDEX_FILE_NAME = 'index.yaml';

/** Hidden directory retaining cleanup-only recipes for deleted profiles. */
export const RETIRED_PROFILE_DIR_NAME = '.retired';

/** Extension used when the daemon writes a profile file. */
export const PROFILE_FILE_EXTENSION = '.yaml';

/** Extensions recognized when reading profile files. */
export const PROFILE_FILE_EXTENSIONS = ['.yaml', '.yml'];

/**
 * Directory, relative to the repo root, holding shareable setup profiles that
 * teams commit alongside their code.
 */
export const REPOSITORY_PROFILE_DIR = '.factory/worktree-setups';

/** Maximum number of profiles read per project, per location. */
export const MAX_PROFILES_PER_PROJECT = 50;

/** Maximum size of a profile file, in bytes. */
export const MAX_PROFILE_FILE_BYTES = 262144;

/** Maximum script length allowed in a single profile, in characters. */
export const MAX_SCRIPT_LENGTH = 100000;

/**
 * Upper bound on the retired file names remembered in a project's index.
 * Oldest entries fall off first, so only a name deleted hundreds of deletes
 * ago can ever be reallocated (and with it a recycled profile ID).
 */
export const MAX_RETIRED_FILE_NAMES = 200;

/** Maximum output bytes captured from a failed script. */
export const MAX_COMMAND_OUTPUT_BYTES = 4096;

/** Total profile execution timeout in milliseconds (20 minutes). */
export const TOTAL_PROFILE_TIMEOUT_MS = 1200000;

/** Total cleanup-script execution timeout in milliseconds (5 minutes). */
export const CLEANUP_SCRIPT_TIMEOUT_MS = 300000;

/** Directory permissions: owner-only read/write/execute. */
export const PROFILE_DIR_MODE = 0o700;

/** File permissions: owner-only read/write. */
export const PROFILE_FILE_MODE = 0o600;

/**
 * Environment variable exposing the main repo root to profile scripts, which
 * run with the worktree as their working directory and otherwise have no way
 * to name the checkout the worktree was cut from. Deliberately unprefixed:
 * `ENV_STRIP_PATTERNS` drops every `FACTORY_`/`DROID_` variable.
 */
export const REPO_ROOT_ENV_VAR = 'REPO_ROOT_PATH';

/** Environment variables to strip from the command execution environment. */
export const ENV_STRIP_PATTERNS = [
  /^FACTORY_/i,
  /^DROID_/i,
  /(^|_)(TOKEN|SECRET|PASSWORD|CREDENTIALS?|PRIVATE_KEY|API_KEY|ACCESS_KEY)(_|$)/i,
  /^(DATABASE|POSTGRES|MYSQL|MONGODB|REDIS)_URL$/i,
  /^GITHUB_TOKEN$/i,
  /^GH_TOKEN$/i,
  /^GITLAB_TOKEN$/i,
  /^GL_TOKEN$/i,
  /^BITBUCKET_TOKEN$/i,
  /^BB_TOKEN$/i,
  /^AZURE_DEVOPS_TOKEN$/i,
  /^AWS_ACCESS_KEY_ID$/i,
  /^AWS_SECRET_ACCESS_KEY$/i,
  /^AWS_SESSION_TOKEN$/i,
  /^GOOGLE_APPLICATION_CREDENTIALS$/i,
  /^GCLOUD_KEY_FILE$/i,
  /^OPENAI_API_KEY$/i,
  /^ANTHROPIC_API_KEY$/i,
  /^HUGGINGFACE_TOKEN$/i,
  /^HF_TOKEN$/i,
  /^NPM_TOKEN$/i,
  /^NODE_AUTH_TOKEN$/i,
  /^SSH_AUTH_SOCK$/,
  /^SSH_AGENT_PID$/,
];
