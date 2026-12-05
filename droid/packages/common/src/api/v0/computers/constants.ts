// Computer IDs are UUID v4
import { FactoryManagedComputerSizePreset, ProvisioningStepId } from './enums';

import type { FactoryManagedComputerSizeOption } from './types';

/**
 * Size a Factory-managed computer gets when nothing chooses one. E2B builds
 * and the provider default read their CPU and memory from here.
 */
export const FACTORY_MANAGED_DEFAULT_COMPUTER_SIZE: FactoryManagedComputerSizeOption =
  {
    preset: FactoryManagedComputerSizePreset.Medium,
    cpuMillis: 4_000,
    memoryMiB: 8_192,
    available: true,
  };

/** Sizes on Factory-managed (E2B) compute, smallest first. */
export const FACTORY_MANAGED_COMPUTER_SIZE_OPTIONS: readonly FactoryManagedComputerSizeOption[] =
  [
    {
      preset: FactoryManagedComputerSizePreset.Small,
      cpuMillis: 2_000,
      memoryMiB: 4_096,
      available: true,
    },
    FACTORY_MANAGED_DEFAULT_COMPUTER_SIZE,
    {
      preset: FactoryManagedComputerSizePreset.Large,
      cpuMillis: 8_000,
      memoryMiB: 16_384,
      available: true,
    },
    // Relies on E2B's per-sandbox limits on Factory's teams (16 vCPU /
    // 32 GiB); if E2B refuses the sized copy, the launch gets
    // computer_size_unavailable.
    {
      preset: FactoryManagedComputerSizePreset.XLarge,
      cpuMillis: 16_000,
      memoryMiB: 32_768,
      available: true,
    },
  ];

/** Stop the current wake loop while allowing a later retry after a sandbox transition. */
export const COMPUTER_SANDBOX_UNAVAILABLE_ERROR_TYPE =
  'COMPUTER_SANDBOX_UNAVAILABLE';

/**
 * Public `code` of a 404 for a computer record the caller cannot find, as
 * opposed to a provider sandbox that is missing for now. Waking it again
 * cannot succeed.
 */
export const COMPUTER_NOT_FOUND_ERROR_CODE = 'computer_not_found';

export const COMPUTER_ID_REGEX =
  /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-4[0-9a-fA-F]{3}-[89abAB][0-9a-fA-F]{3}-[0-9a-fA-F]{12}$/;

/**
 * Default username for SSH connections to remote computers.
 * This user is created during computer provisioning and has SSH keys installed.
 */
export const DEFAULT_REMOTE_USER = 'factory-user';

/** Home directory of {@link DEFAULT_REMOTE_USER} on a remote computer. */
export const DEFAULT_REMOTE_USER_HOME = `/home/${DEFAULT_REMOTE_USER}`;

/** Home directory of root on a remote computer. */
export const REMOTE_ROOT_HOME = '/root';

/** Filename for the local computer registration config used by the daemon to connect to relay. */
export const COMPUTER_CONFIG_FILENAME = 'computer.json';

/**
 * Legacy marker that older CLIs wrote to a managed computer's Factory config
 * dir after trusting its provisioned repos. Current CLIs neither write nor
 * read it; scrub still deletes it so a reused computer starts clean.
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
 * Present once a computer has been locked for an automation run's per-run
 * scripts. Only root can create it, and while it exists a credential refresh
 * keeps `DROID_ENV_FILE` root's, whoever owns the file at the time.
 */
export const DROID_RUN_LOCK_FILE = '/etc/droid/run-locked';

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

/**
 * Locks the accounts E2B leaves without passwords. E2B's template finalization
 * clears `user`'s password after the image build, and sandboxes resume from
 * that finalized snapshot without booting, so this runs whenever a Computer
 * is set up from an E2B template.
 *
 * This is not ordered before sshd. sshd can already be running when it runs,
 * for example after a filesystem reboot, when systemd starts sshd at boot.
 * The image's sshd drop-in (key-only authentication, no empty passwords) and
 * the PAM `nullok` removal are what keep empty-password logins out; this lock
 * is a second layer.
 */
export const E2B_LOCK_DEFAULT_ACCOUNTS_SCRIPT = `for account in root user; do if getent passwd "$account" >/dev/null; then usermod -p '*' "$account" || exit 1; fi; done`;

/** User-facing message when an organization exceeds its monthly compute usage limit. */
export const COMPUTE_LIMIT_EXCEEDED_MESSAGE =
  'Your organization has reached its monthly compute usage limit. Please try again next month or contact support to increase your limit.';

/** `detail` on the 400 for metrics requested on a computer that is not Active. */
export const COMPUTER_METRICS_INACTIVE_MESSAGE =
  'Metrics are only available for active computers';

/** `detail` on the 400 for metrics requested on a Remote Control computer. */
export const COMPUTER_METRICS_REMOTE_CONTROL_MESSAGE =
  'Metrics are not supported for computers connected through Remote Control';

/** `detail` on the 503 for metrics requested before the provider external ID exists. */
export const COMPUTER_METRICS_INITIALIZING_MESSAGE =
  'Metrics are temporarily unavailable while the computer finishes initializing. Please try again shortly.';

/**
 * 402 when an org without a paid plan launches or keeps running a computer
 * whose owner's monthly free hours are used up. Not for a paid org, whose
 * plan hours continue after free hours run out. The ledger is per person, so
 * teammates may still have hours left.
 */
export const FREE_COMPUTE_ALLOWANCE_EXHAUSTED_MESSAGE =
  "You've used this month's free Droid Computer hours. They reset on the 1st of next month (UTC). Upgrade to a paid plan to keep using Droid Computers now.";

/**
 * 402 in place of {@link FREE_COMPUTE_ALLOWANCE_EXHAUSTED_MESSAGE} while free
 * compute is not offered (`monthlyFreeHours: 0`), so it mentions neither
 * free hours nor upgrading for more.
 */
export const FREE_COMPUTE_NOT_OFFERED_MESSAGE =
  'Droid Computers are not available for this organization right now.';

/**
 * 402 when a person without a paid plan already runs as many computers as
 * `maxRunningFreeComputers` allows: at launch or resume, or at a heartbeat
 * that pauses the newest of concurrent starts. Pausing another computer
 * frees a slot right away.
 */
export const FREE_COMPUTE_RUNNING_CAP_MESSAGE =
  'You are already running as many Droid Computers as free hours allow at once. Pause another computer, or upgrade to a paid plan to run more.';

/**
 * Public `metadata.errorType` on the 402 for {@link FREE_COMPUTE_RUNNING_CAP_MESSAGE},
 * so clients can tell "another free computer is running" from hours used up.
 */
export const FREE_COMPUTE_RUNNING_CAP_ERROR_TYPE = 'free_compute_running_cap';

/**
 * 402 from the heartbeat that pauses a computer after one long uninterrupted
 * run on free hours without a paid plan. Resuming starts a new run, so the
 * computer can be used again right away.
 */
export const FREE_COMPUTE_CONTINUOUS_CAP_MESSAGE =
  'This Droid Computer was paused after a long uninterrupted run on free hours. Resume it to keep working, or upgrade to a paid plan for longer runs.';

export const MANAGED_COMPUTERS_DOCS_URL =
  'https://docs.factory.ai/cli/features/droid-computers#managed-computers';

/** Per-request cap for `POST /api/v0/computers/bulk`. */
export const MAX_BULK_CREATE_COMPUTER_QUANTITY = 20;

/** Per-request cap for `POST /api/v0/computers/bulk/delete`. */
export const MAX_BULK_DELETE_COMPUTER_COUNT = 100;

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

/** Hosts one computer list request may name, enforced by `ListComputersQuerySchema`. */
export const MAX_COMPUTER_LIST_HOST_IDS = 40;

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
  'FACTORY_EXPECTED_PREM_ORIGIN',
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

/** User-facing step labels shared by every host that reports provisioning progress. */
export const PROVISIONING_STEP_NAMES: Record<
  Exclude<ProvisioningStepId, ProvisioningStepId.SetupDroid>,
  string
> = {
  [ProvisioningStepId.CreateComputer]: 'Creating computer',
  [ProvisioningStepId.SetupUser]: 'Setting up user',
  [ProvisioningStepId.InstallDroidBinary]: 'Installing Droid',
  [ProvisioningStepId.ConfigureEnvironment]: 'Configuring environment',
  [ProvisioningStepId.ConfigureCredentials]: 'Configuring credentials',
  [ProvisioningStepId.StartServices]: 'Starting services',
  [ProvisioningStepId.CloneRepos]: 'Cloning repositories',
  [ProvisioningStepId.InstallDeps]: 'Installing dependencies',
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
