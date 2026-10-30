// Computer IDs are UUID v4
import { ProvisioningStepId } from './enums';

/** Stop the current wake loop while allowing a later retry after a sandbox transition. */
export const COMPUTER_SANDBOX_UNAVAILABLE_ERROR_TYPE =
  'COMPUTER_SANDBOX_UNAVAILABLE';

export const COMPUTER_ID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;

/**
 * Default username for SSH connections to remote computers.
 * This user is created during computer provisioning and has SSH keys installed.
 */
export const DEFAULT_REMOTE_USER = 'factory-user';

/** Filename for the local computer registration config used by the daemon to connect to relay. */
export const COMPUTER_CONFIG_FILENAME = 'computer.json';

/**
 * Marker in a managed computer's Factory config dir recording that the
 * computer's provisioned repos were trusted once, by the clone step or the
 * daemon's catch-up.
 */
export const PROVISIONED_REPO_TRUST_MARKER_FILENAME =
  'provisioned-repo-trust.json';

/**
 * Hidden `droid computer` subcommand that trusts the given repo roots. Shared
 * so the backend clone step and the CLI registration cannot drift apart.
 */
export const TRUST_PROVISIONED_REPOS_SUBCOMMAND = 'trust-repos';

/**
 * Prem serves computer routes under the versioned computer API path.
 */
export const COMPUTER_PREM_API_PATH = '/api/v0/computers';

/**
 * How long a daemon waits for its SCM credential snapshot from Prem. Prem
 * fits authorization and credential resolution inside this budget.
 */
export const COMPUTER_SCM_CREDENTIALS_FETCH_TIMEOUT_MS = 30_000;

/** Backend-issued resume request, acknowledged by a subsequent daemon fetch. */
export const SCM_CREDENTIAL_SYNC_REQUEST_HOME_PATH =
  '.config/factory/scm/sync-request';

/**
 * Path to the droid environment file on managed computers. The Factory
 * daemon's systemd unit reads it via `EnvironmentFile=`, so provisioning
 * writes here and the template scrub flow clears it from the same path.
 */
export const DROID_ENV_FILE = '/etc/droid/environment';

/** Image-owned opt-in to provisioning-aware daemon startup. */
export const DROID_MANAGED_IMAGE_FILE =
  '/usr/local/share/factory/managed-image.json';

/** Last-published commit record for a complete provisioning attempt. */
export const DROID_PROVISIONING_FILE = '/etc/droid/provisioning.json';

/**
 * Where the daemon of a daemon-managed computer records the outcome of its
 * latest SCM credential sync, relative to the user's home directory.
 * Provisioning waits for it before cloning private repositories.
 */
export const SCM_CREDENTIAL_STATUS_HOME_PATH =
  '.config/factory/scm/status.json';

/** Shell environment written by daemon-managed SCM credential syncs. */
export const SCM_CREDENTIAL_ENV_HOME_PATH = '.config/factory/scm/environment';

/**
 * Shell snippet that loads DROID_ENV_FILE into the current shell. Guards on
 * readability so it no-ops after the scrub flow removes the env file, and uses
 * `set -a` so the sourced variables are exported.
 *
 * The E2B base image bakes an equivalent `/etc/profile.d/droid-env.sh` drop-in
 * (see services/computer/images/base); keep the two in sync. The daemon's login-shell
 * self-heal also uses this snippet.
 */
export const DROID_ENV_SHELL_SNIPPET = `for factory_env_file in ${DROID_ENV_FILE} "$HOME/${SCM_CREDENTIAL_ENV_HOME_PATH}"; do
  if [ "$factory_env_file" = "$HOME/${SCM_CREDENTIAL_ENV_HOME_PATH}" ]; then
    if [ -e "$factory_env_file" ] && [ ! -r "$factory_env_file" ]; then
      continue
    fi
    if [ -n "\${FACTORY_SCM_GH_HOST:-}" ] && [ "\${GH_HOST:-}" = "$FACTORY_SCM_GH_HOST" ]; then
      unset GH_HOST
    fi
    unset FACTORY_SCM_GH_HOST
    factory_inherited_gh_host="\${GH_HOST-}"
    factory_had_gh_host="\${GH_HOST+x}"
    unset GH_HOST
  fi
  if [ -r "$factory_env_file" ]; then
    set -a
    . "$factory_env_file"
    set +a
  fi
  if [ "$factory_env_file" = "$HOME/${SCM_CREDENTIAL_ENV_HOME_PATH}" ]; then
    if [ "\${GH_HOST+x}" = x ]; then
      export FACTORY_SCM_GH_HOST="$GH_HOST"
    elif [ "$factory_had_gh_host" = x ]; then
      export GH_HOST="$factory_inherited_gh_host"
    fi
  fi
done
unset factory_env_file factory_inherited_gh_host factory_had_gh_host`;

/** User-facing message when an organization exceeds its monthly compute usage limit. */
export const COMPUTE_LIMIT_EXCEEDED_MESSAGE =
  'Your organization has reached its monthly compute usage limit. Please try again next month or contact support to increase your limit.';

/**
 * 402 when an org without a paid plan launches or keeps running a computer
 * whose owner's monthly free hours are used up. Not for a paid org, whose
 * plan hours continue after free hours run out. The ledger is per person, so
 * teammates may still have hours left.
 */
export const FREE_COMPUTE_ALLOWANCE_EXHAUSTED_MESSAGE =
  "You've used this month's free Droid Computer hours. They reset on the 1st of next month (UTC). Upgrade to a paid plan to keep using Droid Computers now.";

export const MANAGED_COMPUTERS_DOCS_URL =
  'https://docs.factory.ai/cli/features/droid-computers#managed-computers';

/** Per-request cap for `POST /api/v0/computers/bulk`. */
export const MAX_BULK_CREATE_COMPUTER_QUANTITY = 20;

/**
 * Max clone URLs per create request. Provisioning clones them in parallel
 * within a fixed time budget under the create route's `maxDuration`; clones
 * that do not finish in time are reported as timeouts.
 */
export const MAX_COMPUTER_CLONE_REPOS = 200;

/**
 * Computer names are capped at 63 chars; the bulk endpoint appends `-<n>`
 * suffixes, so the prefix leaves room for a hyphen plus a 4-digit suffix.
 */
export const MAX_BULK_CREATE_COMPUTER_NAME_PREFIX_LENGTH = 58;

export const MAX_COMPUTER_SECRETS = 100;
export const MAX_COMPUTER_SECRET_KEY_LENGTH = 128;
export const MAX_COMPUTER_SECRET_VALUE_LENGTH = 10_000;
export const MAX_COMPUTER_SECRETS_TOTAL_LENGTH = 50_000;

export const RESERVED_COMPUTER_ENVIRONMENT_KEYS: ReadonlyArray<string> = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'PWD',
  'OLDPWD',
  'LANG',
  'LC_ALL',
  'TERM',
  'TMPDIR',
  'TEMP',
  'TMP',
  'NODE_ENV',
  'ENABLE_SENTRY',
  'DROID_FORCE_BLOCKING_UPDATE',
  'TESTING_BYPASS_TOKEN_PASSWORD',
  'PORT',
  'HOSTNAME',
  'HOSTTYPE',
  'MACHTYPE',
  'OSTYPE',
  'VENDOR',
  'GROUP',
  'EDITOR',
  'PAGER',
  'MANPATH',
  'INFOPATH',
  'LD_LIBRARY_PATH',
  'LD_PRELOAD',
  'CPATH',
  'LIBRARY_PATH',
  'PROMPT_COMMAND',
  'BASH_ENV',
  'ENV',
  'NODE_OPTIONS',
  'PYTHONPATH',
  'PYTHONSTARTUP',
  'RUBYOPT',
  'PERL5OPT',
  'GH_TOKEN',
  'GH_HOST',
  'GITLAB_TOKEN',
  'GITLAB_HOST',
  'GH_ENTERPRISE_TOKEN',
  'GITLAB_SH_TOKEN',
  'GITLAB_SH_HOST',
  'AZURE_DEVOPS_TOKEN',
  'AZURE_DEVOPS_SERVER_TOKEN',
  'FACTORY_API_KEY',
  'FACTORY_ENV',
  'FACTORY_DEPLOYMENT_ENV',
  'FACTORY_PROVISIONING_ID',
  'REMOTE_MACHINE_ID',
  'FACTORY_MACHINE_TYPE',
  'FACTORY_SCM_CREDENTIAL_MODE',
  'FACTORY_SCM_CREDENTIAL_PREM_ORIGIN',
  'REMOTE_UPDATE_SERVER_URL',
  'REMOTE_UPDATE_SERVER_TOKEN',
];

/**
 * Hand-tuned per-step "work weights" so the wizard progress bar
 * tracks real wall-clock duration rather than step count. Most setup
 * steps complete in seconds; repo cloning takes tens of seconds; the
 * autonomous install-deps Droid session can run for several minutes.
 * Without weighting, the bar would pin near 90% within seconds and
 * then sit there for minutes.
 *
 * Imported by the backend (when sequencing steps) and the frontend
 * (when interpolating the bar locally on a 1s ticker — the wire only
 * carries the current step, so the frontend needs the weights and
 * durations to fake smooth motion between snapshots).
 */
export const PROVISIONING_STEP_WEIGHTS: Record<ProvisioningStepId, number> = {
  [ProvisioningStepId.CreateComputer]: 1,
  [ProvisioningStepId.SetupUser]: 1,
  [ProvisioningStepId.InstallDroidBinary]: 1,
  [ProvisioningStepId.ConfigureEnvironment]: 1,
  [ProvisioningStepId.ConfigureCredentials]: 1,
  [ProvisioningStepId.SetupDroid]: 1,
  [ProvisioningStepId.StartServices]: 1,
  [ProvisioningStepId.CloneRepos]: 2,
  [ProvisioningStepId.InstallDeps]: 10,
};

/**
 * Per-step expected wall-clock duration (ms). Used to interpolate the
 * "running" credit on the bar so it visibly moves during long-running
 * steps rather than camping at one percent for minutes.
 *
 * The interpolation always caps at 90% of the step's weight so the
 * bar can't reach 100% before the step actually completes — the
 * remaining 10% only appears once the next snapshot transitions the
 * step out of Running.
 */
export const PROVISIONING_STEP_DURATION_MS: Record<ProvisioningStepId, number> =
  {
    [ProvisioningStepId.CreateComputer]: 30_000,
    [ProvisioningStepId.SetupUser]: 30_000,
    [ProvisioningStepId.InstallDroidBinary]: 30_000,
    [ProvisioningStepId.ConfigureEnvironment]: 30_000,
    [ProvisioningStepId.ConfigureCredentials]: 30_000,
    [ProvisioningStepId.SetupDroid]: 30_000,
    [ProvisioningStepId.StartServices]: 5 * 60_000,
    [ProvisioningStepId.CloneRepos]: 60_000,
    // Tuned long on purpose: install-deps duration varies wildly
    // across repos (a tiny Node app vs. a polyglot monorepo with
    // native deps). Erring high keeps the bar moving smoothly through
    // the typical case and prevents it from camping at the 90% cap.
    [ProvisioningStepId.InstallDeps]: 20 * 60_000,
  };
