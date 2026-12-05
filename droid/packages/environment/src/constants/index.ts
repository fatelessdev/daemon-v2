import { DeploymentEnv, FactoryEnv } from '@factory/common/environment';

/**
 * Directory name for Factory config/data based on environment.
 */
export const FACTORY_ENV_DIRS = {
  [FactoryEnv.Development]: '.factory-dev',
  [FactoryEnv.Production]: '.factory',
} as const satisfies Record<FactoryEnv, string>;

/**
 * Runtime environment variable names.
 */
export const EnvironmentVariable = {
  // Core Factory environment
  FACTORY_ENV: 'FACTORY_ENV',
  FACTORY_DEPLOYMENT_ENV: 'FACTORY_DEPLOYMENT_ENV',
  FACTORY_API_BASE_URL: 'FACTORY_API_BASE_URL',
  FACTORY_API_BASE_URL_EU: 'FACTORY_API_BASE_URL_EU',
  FACTORY_PREM_DEPLOYMENT_MODE: 'FACTORY_PREM_DEPLOYMENT_MODE',
  PREM_SESSION_SEARCH_V2_ENABLED: 'PREM_SESSION_SEARCH_V2_ENABLED',
  PREM_CONTEXT_SESSION_RECORDS_ENABLED: 'PREM_CONTEXT_SESSION_RECORDS_ENABLED',
  // Customer-hosted Prem kill switch for API-key `lastAuthenticatedAt`
  // output: the key-list routes omit the timestamp while it is `true`, so a
  // deployment can hide the field without a Statsig gate or a source edit.
  PREM_HIDE_API_KEY_LAST_USED: 'PREM_HIDE_API_KEY_LAST_USED',
  FACTORY_APP_BASE_URL: 'FACTORY_APP_BASE_URL',
  FACTORY_DOWNLOADS_BUCKET: 'FACTORY_DOWNLOADS_BUCKET',
  FACTORY_DOWNLOADS_PREFIX: 'FACTORY_DOWNLOADS_PREFIX',
  FACTORY_PUBLIC_DOWNLOADS_BASE_URL: 'FACTORY_PUBLIC_DOWNLOADS_BASE_URL',
  FACTORY_DROID_AUTO_UPDATE_ENABLED: 'FACTORY_DROID_AUTO_UPDATE_ENABLED',
  // Force-disable Ink incremental rendering in the CLI regardless of
  // deployment environment or feature flag state. Used by e2e tests and as a
  // runtime escape hatch. Consumed via apps/cli getEnv().extras.
  FACTORY_DISABLE_INCREMENTAL_RENDERING:
    'FACTORY_DISABLE_INCREMENTAL_RENDERING',
  // Force-disable inline images in the CLI transcript regardless of feature
  // flag or user setting. Consumed via apps/cli getEnv().extras.
  FACTORY_DISABLE_INLINE_IMAGES: 'FACTORY_DISABLE_INLINE_IMAGES',
  // Keeps Workstream Control from turning on mouse reporting, so the terminal
  // keeps native selection and scrollback there. Consumed via apps/cli
  // getEnv().extras.
  FACTORY_DISABLE_MOUSE: 'FACTORY_DISABLE_MOUSE',
  // Runtime escape hatch for the raw startup composer the CLI paints before
  // the React app mounts. Consumed by the TUI startup chain.
  FACTORY_DISABLE_EARLY_INPUT_SHELL: 'FACTORY_DISABLE_EARLY_INPUT_SHELL',
  // Enables TUI debug affordances in the CLI: renders explicit static/dynamic
  // boundary markers around the message list so e2e tests can assert on
  // rendering plumbing invariants (e.g. which items landed in Static vs
  // Dynamic on resume). Consumed via apps/cli getEnv().extras.tuiDebug.
  FACTORY_TUI_DEBUG: 'FACTORY_TUI_DEBUG',
  // Opaque, path-safe token for the startup diagnostic's plugin completion marker.
  FACTORY_STARTUP_PERF_RUN_ID: 'FACTORY_STARTUP_PERF_RUN_ID',
  FACTORY_RUNTIME_SETTINGS_PATH: 'FACTORY_RUNTIME_SETTINGS_PATH',
  /**
   * `1` when a settings document handed to a launch above this process turns
   * telemetry off. The process that started this one read the documents it
   * may not be able to, and answers for them here. Removed from prepared
   * command environments and from the exit courier's.
   */
  FACTORY_LAUNCH_TELEMETRY_OFF: 'FACTORY_LAUNCH_TELEMETRY_OFF',
  FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH:
    'FACTORY_ORG_MANAGED_SETTINGS_LOCAL_PATH',
  /**
   * Daemon-owned classification for a Runtime overlay projected from an
   * authenticated parent session. Generic child spawns strip this marker.
   */
  FACTORY_RUNTIME_SETTINGS_SOURCE: 'FACTORY_RUNTIME_SETTINGS_SOURCE',
  /**
   * SHA-256 of the exact Runtime overlay bytes approved by the daemon.
   * Generic child spawns strip this marker.
   */
  FACTORY_RUNTIME_SETTINGS_SHA256: 'FACTORY_RUNTIME_SETTINGS_SHA256',
  FACTORY_APPEND_SYSTEM_PROMPT: 'FACTORY_APPEND_SYSTEM_PROMPT',
  // Directory the in-process CLI profiler writes its run artifacts
  // (metadata.json + snapshot.json) to when profiling is enabled via
  // DROID_PROFILE. Used by the evals harness to collect a deterministic
  // profile path from headless `droid exec` runs.
  FACTORY_PROFILE_DIR: 'FACTORY_PROFILE_DIR',
  // Extra CA certificates the CLI trusts beyond the bundled and system
  // roots: inline PEM content, or a `path.delimiter` list of PEM files.
  // Read by `loadSystemCertificates` in `apps/cli/src/utils/systemCertificates.ts`,
  // which reads NODE_EXTRA_CA_CERTS in the same two forms.
  FACTORY_EXTRA_CA_CERTS: 'FACTORY_EXTRA_CA_CERTS',
  // File that `droid pull-request` appends each layer manifest outcome to
  // (`PullRequestLayerManifestRunOutcome`, one per line), so the CI step that
  // ran a walkthrough session can tell whether that session submitted one.
  FACTORY_PULL_REQUEST_MANIFEST_RESULT_FILE:
    'FACTORY_PULL_REQUEST_MANIFEST_RESULT_FILE',
  // Set to '1' by the parent on a sandboxed child process. Treated as an
  // enforcement-tightening signal only (e.g. fail closed on a required runtime
  // settings overlay); never trusted to relax or skip sandbox enforcement.
  DROID_SANDBOXED: 'DROID_SANDBOXED',
  // Postgres connection string for the local Software Factory database.
  // Overrides ~/.factory/software-factory/db.json and the localhost default.
  SOFTWARE_FACTORY_DATABASE_URL: 'SOFTWARE_FACTORY_DATABASE_URL',
  // Override path to an external rg/rg.exe binary. Used in locked-down
  // environments (e.g. corporate machines) where the bundled binary under
  // ~/.factory/bin is blocked by AV/EDR; point this at an allowlisted rg
  // (typically @vscode/ripgrep's rgPath under node_modules).
  FACTORY_RIPGREP_PATH: 'FACTORY_RIPGREP_PATH',
  // Override path to an external agent-browser binary/package root.
  // Accepts an absolute path to either the binary itself or the package root
  // directory (e.g. <node_modules>/agent-browser).
  FACTORY_AGENT_BROWSER_PATH: 'FACTORY_AGENT_BROWSER_PATH',
  // Override path to an external keytar.node native module.
  // Accepts an absolute path to either the .node file itself or the package
  // root directory (e.g. <node_modules>/keytar).
  FACTORY_KEYTAR_PATH: 'FACTORY_KEYTAR_PATH',
  // Directory containing a Windows sandbox runtime (wxc-exec.exe) to use
  // instead of the one bundled into Windows builds.
  FACTORY_MXC_BIN_DIR: 'FACTORY_MXC_BIN_DIR',
  // Path to a node_modules directory containing pre-installed versions of
  // Factory's packaged dependencies (@vscode/ripgrep, agent-browser, keytar).
  // When set, each dependency is resolved at its canonical sub-path under
  // this directory. Per-dep overrides (FACTORY_RIPGREP_PATH, etc.) take
  // precedence when set.
  FACTORY_NPM_MODULES_DIR: 'FACTORY_NPM_MODULES_DIR',

  // Auth
  FACTORY_API_KEY: 'FACTORY_API_KEY', // API key authentication
  FACTORY_WORKOS_BASE_URL: 'FACTORY_WORKOS_BASE_URL', // Override WorkOS API base URL (testing)

  // Keyring
  FACTORY_DISABLE_KEYRING: 'FACTORY_DISABLE_KEYRING',

  // Airgap
  // Marks an airgapped build/deployment: outbound network surfaces
  // (changelog fetch, update checks) stay off and the Header version string
  // gains an "Airgap" suffix. Also injected at build time through the
  // __FACTORY_AIRGAP_ENABLED__ define; the define wins when set.
  FACTORY_AIRGAP_ENABLED: 'FACTORY_AIRGAP_ENABLED',

  // Attention
  // Disables the daemon's attention publishing (events and snapshots) to the
  // backend. Test harnesses set this so daemons without credentials never
  // post; production users have no reason to.
  FACTORY_DISABLE_ATTENTION_PUBLISHING: 'FACTORY_DISABLE_ATTENTION_PUBLISHING',
  // A daemon under E2E_MOCK_LLM keeps every session's attention on the
  // machine (nobody answers a test harness's prompts, and the daemon is torn
  // down before they could be). A suite that deliberately exercises attention
  // publishing sets this to opt back in.
  FACTORY_E2E_ALLOW_ATTENTION_PUBLISHING:
    'FACTORY_E2E_ALLOW_ATTENTION_PUBLISHING',

  // Logging / Telemetry
  // Override the on-disk destination for the CLI telemetry log
  // (`droid-log-single.log`). When set, rotation still applies to the
  // resolved path: the engine archives sibling `<path>.YYYY-MM-DD[.N]`
  // files alongside the target. Point this at a dedicated log file,
  // not at a shared/important file.
  FACTORY_LOG_FILE: 'FACTORY_LOG_FILE',
  // Per-fragment size cap (bytes). When the active log file crosses
  // this threshold within a single day it is rotated to a new
  // within-day fragment. Falsy / non-numeric / negative input falls
  // back to the per-file default (25 MB for `console.log`, 100 MB for
  // `droid-log-single.log`).
  FACTORY_LOG_MAX_BYTES: 'FACTORY_LOG_MAX_BYTES',
  // Maximum number of distinct days of logs to retain. Cleanup prunes
  // the oldest day's fragments in full. Default: 30.
  FACTORY_LOG_MAX_DAYS: 'FACTORY_LOG_MAX_DAYS',
  // Maximum total bytes of logs (active + archives) to retain on disk.
  // Cleanup prunes oldest-day-first, never partial days, so the
  // retained window has no gaps inside a day. Default: 1 GB.
  FACTORY_LOG_MAX_TOTAL_BYTES: 'FACTORY_LOG_MAX_TOTAL_BYTES',
  FACTORY_TELEMETRY_INGEST_BASE_URL: 'FACTORY_TELEMETRY_INGEST_BASE_URL',
  // Operator opt-in to message content on agent-trace spans (OTel
  // convention variable). Org-managed telemetry settings stay authoritative
  // in both directions; this only widens the default when they are unset.
  OTEL_LOG_MESSAGE_CONTENT: 'OTEL_LOG_MESSAGE_CONTENT',
  // When set (truthy or a file path), @factory/droid-sdk appends all
  // JSON-RPC traffic flowing to/from spawned `droid exec` processes to a
  // `droid-transport.log` file under the active logs directory.
  FACTORY_DROID_SDK_TRANSPORT_LOG: 'FACTORY_DROID_SDK_TRANSPORT_LOG',

  // Upstream client type: when the daemon spawns a worker process, it
  // forwards the caller's ClientType (e.g. 'web-desktop', 'web-app') so the
  // worker sets the correct X-Factory-Client header on backend API calls.
  FACTORY_UPSTREAM_CLIENT_TYPE: 'FACTORY_UPSTREAM_CLIENT_TYPE',
  FACTORY_UPSTREAM_SDK: 'FACTORY_UPSTREAM_SDK',
  // Private analytics launch provenance: '1' for an SDK-owned original
  // process launch, '0' for a daemon worker (including embedded workers).
  // Launchers set this after user/inherited env; not a billing wire field
  // or an authentication/authorization signal.
  FACTORY_EXEC_ORIGINAL_INVOCATION: 'FACTORY_EXEC_ORIGINAL_INVOCATION',
  // Set on every daemon spawn of a worker: '1' when the open behind it
  // requires the organization's policy, so the worker starts none of its
  // session's work until its own settings confirm and apply it, and '0'
  // otherwise. The worker takes it as its process starts and removes it, so
  // no child inherits it; a worker that seals itself in the whole-process
  // sandbox states it again for the sealed process.
  FACTORY_REQUIRE_ORG_POLICY: 'FACTORY_REQUIRE_ORG_POLICY',
  // Dev backend API key for connector traffic. Only honored while the
  // connector_dev_backend_override gate is on for the signed-in user.
  FACTORY_CONNECTORS_DEV_API_KEY: 'FACTORY_CONNECTORS_DEV_API_KEY',
  // Automation callers (code review, PR risk, ...) label the `droid exec`
  // sessions they spawn so every CLI metric from the session carries
  // `droidExecRunType`; backend token usage joins to it by sessionId.
  DROID_EXEC_RUN_TYPE: 'DROID_EXEC_RUN_TYPE',
  // Context-compression eval arms, read per agent: `model` or `guidance`
  // selects how the model may ask to compress, and `1` turns on the context
  // meter. Unset keeps threshold-only compaction.
  DROID_COMPRESS_TRIGGER: 'DROID_COMPRESS_TRIGGER',
  DROID_CONTEXT_METER: 'DROID_CONTEXT_METER',

  // Desktop CDP (Chrome DevTools Protocol) port and agent-browser endpoint for embedded browser pane
  FACTORY_DESKTOP_CDP_PORT: 'FACTORY_DESKTOP_CDP_PORT',
  AGENT_BROWSER_CDP: 'AGENT_BROWSER_CDP',
  AGENT_BROWSER_SESSION: 'AGENT_BROWSER_SESSION',
  // Set by desktops whose CDP proxy accepts per-session identity parameters.
  FACTORY_DESKTOP_CDP_IDENTITY: 'FACTORY_DESKTOP_CDP_IDENTITY',

  // Daemon-specific
  FACTORYD_VERSION: 'FACTORYD_VERSION',
  FACTORYD_DISABLE_AUTO_UPDATE: 'FACTORYD_DISABLE_AUTO_UPDATE',
  // Set in every terminal pane the daemon spawns, to the pane's
  // `daemonTerminalMarker`, so a droid running in one is told apart in
  // telemetry from one in a terminal the user owns: the daemon closing a pane
  // hangs it up like a user closing a terminal.
  FACTORY_DAEMON_TERMINAL: 'FACTORY_DAEMON_TERMINAL',
  // Pins the CLI/daemon auto-update blocking decision: 'true' forces a
  // blocking install (legacy managed workspaces; whether the process then
  // restarts is the entrypoint's call), 'false' skips the boot-path check
  // entirely (Droid Computers, where the idle updater owns updates). Unset
  // leaves the decision to the update classifier.
  DROID_FORCE_BLOCKING_UPDATE: 'DROID_FORCE_BLOCKING_UPDATE',
  FACTORY_OTEL_ENABLED: 'FACTORY_OTEL_ENABLED',
  ROLLBACK_ENABLED: 'ROLLBACK_ENABLED',
  REMOTE_MACHINE_ID: 'REMOTE_MACHINE_ID',
  FACTORY_MACHINE_TYPE: 'FACTORY_MACHINE_TYPE',
  // Set by a Remote Control daemon (`droid daemon --remote-access`) to the
  // Factory computer it serves, for itself and the sessions it starts. A BYOM
  // computer declares no FACTORY_MACHINE_TYPE, so this is what marks it.
  FACTORY_COMPUTER_ID: 'FACTORY_COMPUTER_ID',
  // Set on managed computers to `daemon-managed` when the daemon, not the
  // backend, installs SCM credentials.
  FACTORY_SCM_CREDENTIAL_MODE: 'FACTORY_SCM_CREDENTIAL_MODE',
  // Origin of the organization's Prem (Factory-managed or customer-hosted)
  // that serves a daemon-managed computer's SCM credentials.
  FACTORY_SCM_CREDENTIAL_PREM_ORIGIN: 'FACTORY_SCM_CREDENTIAL_PREM_ORIGIN',
  // Customer Prem origin a provisioned computer must be selected for. When
  // set, startup fails unless the saved deployment is that exact origin.
  FACTORY_EXPECTED_PREM_ORIGIN: 'FACTORY_EXPECTED_PREM_ORIGIN',
  // Overrides the resolved home directory. Set by the desktop app when
  // spawning the daemon (with the Unicode-clean Electron-resolved home) and
  // by E2E tests for per-test isolation.
  FACTORY_HOME_OVERRIDE: 'FACTORY_HOME_OVERRIDE',

  // Relay-specific
  FACTORY_RELAY_PORT: 'FACTORY_RELAY_PORT',
  FACTORY_RELAY_HOST: 'FACTORY_RELAY_HOST',
  FACTORY_RELAY_DEBUG: 'FACTORY_RELAY_DEBUG',
  FACTORY_RELAY_BASE_URL: 'FACTORY_RELAY_BASE_URL',
  FACTORY_RELAY_INTERNAL_SECRET: 'FACTORY_RELAY_INTERNAL_SECRET',
  FACTORY_RELAY_AUTH_TIMEOUT_MS: 'FACTORY_RELAY_AUTH_TIMEOUT_MS',

  // Set by systemd when launching a unit with `Type=notify`. Its
  // presence indicates the process should emit `sd_notify` state
  // (READY=1, STOPPING=1, ...) directly to the socket. See
  // `apps/cli/src/services/daemon/notifyReady.ts`.
  NOTIFY_SOCKET: 'NOTIFY_SOCKET',
  // Remaining systemd-injected variables. These are meaningful only to the
  // supervised main process and MUST NOT be inherited by spawned children,
  // otherwise a child can corrupt or kill the daemon via sd_notify /
  // sd_watchdog / socket-activation protocols. See `captureAndStripSystemdEnv`.
  WATCHDOG_USEC: 'WATCHDOG_USEC',
  WATCHDOG_PID: 'WATCHDOG_PID',
  LISTEN_FDS: 'LISTEN_FDS',
  LISTEN_PID: 'LISTEN_PID',
  LISTEN_FDNAMES: 'LISTEN_FDNAMES',
  INVOCATION_ID: 'INVOCATION_ID',

  // System environment variables (for centralized access)
  HOME: 'HOME',
  USERPROFILE: 'USERPROFILE',
  SHELL: 'SHELL',
  COMSPEC: 'COMSPEC',
  TERMINAL_SHELL: 'TERMINAL_SHELL',
  NODE_ENV: 'NODE_ENV',
  NODE_EXTRA_CA_CERTS: 'NODE_EXTRA_CA_CERTS',
  TMUX: 'TMUX',
  STY: 'STY',
  // Generic debug convention flag ('1' enables verbose failure output,
  // e.g. stack traces on fatal CLI startup errors).
  DEBUG: 'DEBUG',
  // Set by sudo to the invoking account's uid and primary group. A CLI that
  // runs as root on that account's behalf gives it back the files the run
  // creates in its Factory directory. See `chownToSudoUserOnExit` in
  // `apps/cli/src/utils/filePermissions.ts`.
  SUDO_UID: 'SUDO_UID',
  SUDO_GID: 'SUDO_GID',

  // Mission worker
  MISSION_WORKER_INACTIVITY_TIMEOUT_MS: 'MISSION_WORKER_INACTIVITY_TIMEOUT_MS',

  // Host-app override for Local/Computer daemon session timeout.
  OVERRIDE_DROID_SESSION_TIMEOUT_MS: 'OVERRIDE_DROID_SESSION_TIMEOUT_MS',

  // Test override for the MCP OAuth authorization-callback timeout.
  OVERRIDE_MCP_OAUTH_AUTHORIZATION_TIMEOUT_MS:
    'OVERRIDE_MCP_OAUTH_AUTHORIZATION_TIMEOUT_MS',

  // Override for the MCP tools/list request deadline (milliseconds). Bounds
  // how long a connected-but-unresponsive server can stall tool listing;
  // also used by tests to exercise the bound deterministically.
  FACTORY_MCP_LIST_TOOLS_TIMEOUT_MS: 'FACTORY_MCP_LIST_TOOLS_TIMEOUT_MS',

  // Override for how long a session waits on a background Execute whose
  // completion it was promised before the model gets a reminder about it
  // (milliseconds).
  // Used by tests to exercise the reminder without waiting minutes.
  FACTORY_BACKGROUND_EXECUTE_REMINDER_MS:
    'FACTORY_BACKGROUND_EXECUTE_REMINDER_MS',

  // Override for how long one background Execute may keep its session awake
  // (milliseconds). Used by tests to exercise the budget without waiting
  // hours.
  FACTORY_BACKGROUND_EXECUTE_KEEP_ALIVE_MAX_MS:
    'FACTORY_BACKGROUND_EXECUTE_KEEP_ALIVE_MAX_MS',

  // Override for how long a one-shot exec waits on one background completion
  // turn's durable outcome before exiting (milliseconds). Used by tests to
  // exercise the bound without waiting half an hour.
  FACTORY_ONE_SHOT_COMPLETION_OUTCOME_TIMEOUT_MS:
    'FACTORY_ONE_SHOT_COMPLETION_OUTCOME_TIMEOUT_MS',

  // Override for the plugin marketplace git idle timeout (milliseconds); the
  // hard per-operation ceiling is twice it. Used by tests to exercise both
  // bounds without waiting minutes.
  FACTORY_GIT_TIMEOUT_MS: 'FACTORY_GIT_TIMEOUT_MS',

  // Override for the daemon heartbeat interval (milliseconds); values above
  // the default are ignored. Used by tests to observe heartbeat ticks without
  // waiting a full minute per tick.
  FACTORY_DAEMON_HEARTBEAT_INTERVAL_MS: 'FACTORY_DAEMON_HEARTBEAT_INTERVAL_MS',

  // Override for how long a workstream orchestrator waits after its end-turn
  // before its check-in (milliseconds). Used by tests to exercise the
  // check-in without waiting a day.
  FACTORY_WORKSTREAM_CHECK_IN_DELAY_MS: 'FACTORY_WORKSTREAM_CHECK_IN_DELAY_MS',

  // Override for how long session start waits on SessionStart hooks before
  // continuing without them (milliseconds). Used by tests to exercise an
  // over-budget hook without waiting a minute.
  FACTORY_SESSION_START_HOOKS_WAIT_BUDGET_MS:
    'FACTORY_SESSION_START_HOOKS_WAIT_BUDGET_MS',

  // Vercel / Next.js
  VERCEL_ENV: 'VERCEL_ENV',
  VERCEL_URL: 'VERCEL_URL',
  VERCEL_GIT_COMMIT_SHA: 'VERCEL_GIT_COMMIT_SHA',
  VERCEL_GIT_COMMIT_REF: 'VERCEL_GIT_COMMIT_REF',
  NEXT_RUNTIME: 'NEXT_RUNTIME',
  NEXT_PUBLIC_ENV: 'NEXT_PUBLIC_ENV',

  // Vite
  VITE_VERCEL_ENV: 'VITE_VERCEL_ENV',
  VITE_BACKEND_API_HOST: 'VITE_BACKEND_API_HOST',
  VITE_DAEMON_PORT: 'VITE_DAEMON_PORT',
  VITE_WORKOS_CLIENT_ID: 'VITE_WORKOS_CLIENT_ID',
  VITE_GA_MEASUREMENT_ID: 'VITE_GA_MEASUREMENT_ID',

  // AWS
  AWS_ACCESS_KEY_ID: 'AWS_ACCESS_KEY_ID',
  AWS_SECRET_ACCESS_KEY: 'AWS_SECRET_ACCESS_KEY',
  AWS_DROID_EXECUTE_QUEUE_URL: 'AWS_DROID_EXECUTE_QUEUE_URL',
  AWS_ORG_EVENTS_QUEUE_URL: 'AWS_ORG_EVENTS_QUEUE_URL',

  // GCP / Firebase
  GCLOUD_PROJECT: 'GCLOUD_PROJECT',
  GCP_PROJECT: 'GCP_PROJECT',
  GCP_PROJECT_ID: 'GCP_PROJECT_ID',
  GOOGLE_APPLICATION_CREDENTIALS: 'GOOGLE_APPLICATION_CREDENTIALS',
  FIRESTORE_EMULATOR_HOST: 'FIRESTORE_EMULATOR_HOST',
  FACTORY_FIRESTORE_ORG_ID: 'FACTORY_FIRESTORE_ORG_ID',
  NEXT_PUBLIC_FIREBASE_API_KEY: 'NEXT_PUBLIC_FIREBASE_API_KEY',
  NEXT_PUBLIC_FIREBASE_APP_ID: 'NEXT_PUBLIC_FIREBASE_APP_ID',
  NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN: 'NEXT_PUBLIC_FIREBASE_AUTH_DOMAIN',
  NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID: 'NEXT_PUBLIC_FIREBASE_MEASUREMENT_ID',
  NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID:
    'NEXT_PUBLIC_FIREBASE_MESSAGING_SENDER_ID',
  NEXT_PUBLIC_FIREBASE_PROJECT_ID: 'NEXT_PUBLIC_FIREBASE_PROJECT_ID',
  NEXT_PUBLIC_USE_FIREBASE_EMULATOR: 'NEXT_PUBLIC_USE_FIREBASE_EMULATOR',

  // Integrations
  GITHUB_APP_ID: 'GITHUB_APP_ID',
  GITHUB_APP_ID_INTERNAL: 'GITHUB_APP_ID_INTERNAL',
  GITHUB_APP_WEBHOOK_SECRET: 'GITHUB_APP_WEBHOOK_SECRET',
  NEXT_PUBLIC_GITHUB_ENTERPRISE_WEBHOOK:
    'NEXT_PUBLIC_GITHUB_ENTERPRISE_WEBHOOK',
  NEXT_PUBLIC_GITLAB_CLIENT_ID: 'NEXT_PUBLIC_GITLAB_CLIENT_ID',
  GITLAB_WEBHOOK_URL: 'GITLAB_WEBHOOK_URL',
  BITBUCKET_WEBHOOK_URL: 'BITBUCKET_WEBHOOK_URL',
  AZURE_DEVOPS_WEBHOOK_URL: 'AZURE_DEVOPS_WEBHOOK_URL',
  NEXT_PUBLIC_SLACK_CLIENT_ID: 'NEXT_PUBLIC_SLACK_CLIENT_ID',
  SLACK_CLIENT_SECRET: 'SLACK_CLIENT_SECRET',
  SLACK_SIGNING_SECRET: 'SLACK_SIGNING_SECRET',
  SLACK_WEBHOOK_URL: 'SLACK_WEBHOOK_URL',
  NEXT_PUBLIC_LINEAR_CLIENT_ID: 'NEXT_PUBLIC_LINEAR_CLIENT_ID',
  LINEAR_CLIENT_SECRET: 'LINEAR_CLIENT_SECRET',
  LINEAR_WEBHOOK_SECRET: 'LINEAR_WEBHOOK_SECRET',
  LINEAR_API_URL: 'LINEAR_API_URL',
  NEXT_PUBLIC_JIRA_CLIENT_ID: 'NEXT_PUBLIC_JIRA_CLIENT_ID',
  JIRA_WEBHOOK_URL: 'JIRA_WEBHOOK_URL',
  NEXT_PUBLIC_CONFLUENCE_CLIENT_ID: 'NEXT_PUBLIC_CONFLUENCE_CLIENT_ID',
  NEXT_PUBLIC_NOTION_CLIENT_ID: 'NEXT_PUBLIC_NOTION_CLIENT_ID',
  NEXT_PUBLIC_PAGERDUTY_CLIENT_ID: 'NEXT_PUBLIC_PAGERDUTY_CLIENT_ID',

  // Sentry
  NEXT_PUBLIC_ENABLE_SENTRY: 'NEXT_PUBLIC_ENABLE_SENTRY',
  NEXT_PUBLIC_SENTRY_ENV: 'NEXT_PUBLIC_SENTRY_ENV',
  NEXT_PUBLIC_SENTRY_CLIENT_ID: 'NEXT_PUBLIC_SENTRY_CLIENT_ID',

  // Third-party services
  LOOPS_API_KEY: 'LOOPS_API_KEY',
  TICKET_TO_PR_WORKFLOW_ID: 'TICKET_TO_PR_WORKFLOW_ID',
  OPENAI_API_KEY: 'OPENAI_API_KEY',
  SENTRY_DSN: 'SENTRY_DSN',
  ALGOLIA_APP_ID: 'ALGOLIA_APP_ID',
  ALGOLIA_API_KEY: 'ALGOLIA_API_KEY',
  NEXT_PUBLIC_GIT_PROXY_ADDRESS: 'NEXT_PUBLIC_GIT_PROXY_ADDRESS',
  NEXT_PUBLIC_STATSIG_SDK_KEY: 'NEXT_PUBLIC_STATSIG_SDK_KEY',

  // Weaviate
  WEAVIATE_URL: 'WEAVIATE_URL',
  WEAVIATE_API_KEY: 'WEAVIATE_API_KEY',
  WEAVIATE_COLLECTION_NAME: 'WEAVIATE_COLLECTION_NAME',

  // SendGrid
  SENDGRID_INVITE_USER_TEMPLATE_ID: 'SENDGRID_INVITE_USER_TEMPLATE_ID',
  SENDGRID_CREATE_ORG_ADMIN_TEMPLATE_ID:
    'SENDGRID_CREATE_ORG_ADMIN_TEMPLATE_ID',
  SENDGRID_INVITE_ORG_TEMPLATE_ID: 'SENDGRID_INVITE_ORG_TEMPLATE_ID',
  SENDGRID_VERIFY_EMAIL_TEMPLATE_ID: 'SENDGRID_VERIFY_EMAIL_TEMPLATE_ID',
  SENDGRID_PASSWORD_RESET_TEMPLATE_ID: 'SENDGRID_PASSWORD_RESET_TEMPLATE_ID',

  // Twilio
  TWILIO_ACCOUNT_SID: 'TWILIO_ACCOUNT_SID',
  TWILIO_VERIFY_SERVICE_SID: 'TWILIO_VERIFY_SERVICE_SID',

  // Admin-specific
  ADMIN_VERIFY_TIMEOUT_MS: 'ADMIN_VERIFY_TIMEOUT_MS',
  EXPORT_API_SECRET: 'EXPORT_API_SECRET',
  CRON_SECRET: 'CRON_SECRET',
  FREE_COMPUTE_IP_HASH_SECRET: 'FREE_COMPUTE_IP_HASH_SECRET',
  FRAUD_DETECTION_PRODUCTION_PROJECT_ID:
    'FRAUD_DETECTION_PRODUCTION_PROJECT_ID',
  FRAUD_DETECTION_PRODUCTION_CLIENT_EMAIL:
    'FRAUD_DETECTION_PRODUCTION_CLIENT_EMAIL',
  FRAUD_DETECTION_PRODUCTION_PRIVATE_KEY:
    'FRAUD_DETECTION_PRODUCTION_PRIVATE_KEY',

  // Signal-specific
  BQ_DATASET_ID: 'BQ_DATASET_ID',

  // Axiom
  AXIOM_API_TOKEN: 'AXIOM_API_TOKEN',
  AXIOM_DATASET_LOGS: 'AXIOM_DATASET_LOGS',
  AXIOM_DATASET_LOGS_V2: 'AXIOM_DATASET_LOGS_V2',
  AXIOM_DATASET_METRICS: 'AXIOM_DATASET_METRICS',
  AXIOM_DATASET_METRICS_V2: 'AXIOM_DATASET_METRICS_V2',
  AXIOM_DATASET_TRACES: 'AXIOM_DATASET_TRACES',

  // WorkOS (server-side)
  WORKOS_CLIENT_ID: 'WORKOS_CLIENT_ID',

  // E2E / Test
  E2E_MOCK_LLM: 'E2E_MOCK_LLM',
  VITEST_WORKER_ID: 'VITEST_WORKER_ID',
  TESTING_BYPASS_TOKEN_PASSWORD: 'TESTING_BYPASS_TOKEN_PASSWORD',
  FACTORY_DISABLE_DYNAMIC_CONFIG: 'FACTORY_DISABLE_DYNAMIC_CONFIG',
  FACTORY_FEATURE_FLAGS_SNAPSHOT_PATH: 'FACTORY_FEATURE_FLAGS_SNAPSHOT_PATH',
  FACTORY_FEATURE_FLAGS_OVERRIDES: 'FACTORY_FEATURE_FLAGS_OVERRIDES',
  // When 'true', agent-spawned background/daemon processes are NOT
  // force-killed on session/CLI shutdown (ProcessTracker and
  // BackgroundProcessTracker killAllProcesses() no-op). Used by the
  // terminal-bench eval harness so server/daemon tasks (pypi-server,
  // kv-store-grpc, hf-model-inference, qemu-*) keep running after `droid exec`
  // exits so the verifier can reach them. Unset keeps default behavior.
  // Consumed via apps/cli getEnv().extras.preserveBackgroundProcesses.
  FACTORY_PRESERVE_BACKGROUND_PROCESSES:
    'FACTORY_PRESERVE_BACKGROUND_PROCESSES',
  // A cgroup v2 directory whose `cgroup.procs` this user can write. Every
  // Unix shell droid spawns for a tool joins it as its first statement, so a
  // harness can account and bound the task's workload apart from droid
  // itself. Read by the shells directly (WORKLOAD_CGROUP_JOIN in
  // apps/cli/src/utils/constants.ts); unset is a no-op.
  FACTORY_WORKLOAD_CGROUP: 'FACTORY_WORKLOAD_CGROUP',
  // The user's BASH_ENV, held aside while a tool shell starts so its startup
  // file runs only after the workload cgroup join (toolShellEnv in
  // apps/cli/src/sandbox/env.ts). Internal; never set it yourself.
  FACTORY_DEFERRED_BASH_ENV: 'FACTORY_DEFERRED_BASH_ENV',
  // The `<pid>-<identity>` of the process the host knows a sealed Droid
  // process by, which its checkout claims and lock records name instead of
  // its own. Set by the process that seals it where the host cannot see its
  // pid (a PID namespace on Linux: the whole-process sandbox, and the
  // sandbox each tool command runs in) to its own, and inherited by
  // everything the sealed process starts. Read by readSealHolder in
  // packages/runtime/host/src/hostProcess.ts. The name predates lock records
  // and stays: a supervisor of an earlier release hands it to binaries
  // upgraded under it. Internal; never set it yourself.
  FACTORY_CHECKOUT_CLAIM_HOLDER: 'FACTORY_CHECKOUT_CLAIM_HOLDER',
  // Set by the evals harness on the `droid exec` process that attempts a
  // task, so telemetry can tag eval traffic the way it tags CI.
  // Consumed via apps/cli getEnv().extras.isEvaluationTrial.
  FACTORY_EVALUATION_TRIAL: 'FACTORY_EVALUATION_TRIAL',

  // Agent readiness
  // Set by apps/scripts/src/readiness-benchmarks (consistency tests) and
  // apps/backend sandbox creation when the readiness flow is requested. The
  // CLI no longer reads it: its readiness command is offered in every session.
  ENABLE_READINESS_REPORT: 'ENABLE_READINESS_REPORT',
} as const;

/**
 * Authority markers stripped before spawning a Droid child, then reissued
 * only for an approved Runtime overlay. Tool children also strip its path.
 */
export const RUNTIME_SETTINGS_AUTHORITY_ENV_KEYS = [
  EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_SHA256,
  EnvironmentVariable.FACTORY_RUNTIME_SETTINGS_SOURCE,
] as const;

/**
 * Default values for test environments.
 * Used when NODE_ENV=test and no explicit values are provided.
 * @public
 */
export const TEST_DEFAULTS = {
  env: FactoryEnv.Development,
  deploymentEnv: DeploymentEnv.Development,
  apiBaseUrl: 'https://test.api.factory.ai',
  apiBaseUrlEu: 'https://test.api.eu.factory.ai',
  appBaseUrl: 'https://test.factory.ai',
  downloadsBucket: 'test-downloads.factory.ai',
  downloadsPathPrefix: '',
} as const;

/**
 * Environment variables systemd injects into a supervised unit that are
 * meaningful only to that unit's main process. They implement the sd_notify
 * (`NOTIFY_SOCKET`), sd_watchdog (`WATCHDOG_USEC` / `WATCHDOG_PID`), and
 * socket-activation (`LISTEN_*`) protocols, plus the unit invocation identity
 * (`INVOCATION_ID`).
 *
 * On a `Type=notify`, `NotifyAccess=all` unit (the Droid Computer `factoryd`
 * service) every descendant lives in the unit cgroup and inherits these
 * variables, so any child that speaks sd_notify can send `STOPPING=1`,
 * `MAINPID=`, `READY=1`, or `WATCHDOG=1` and corrupt or kill the production
 * daemon. Scrub them from every child's environment.
 */
export const SYSTEMD_INHERITED_ENV_VARS = [
  EnvironmentVariable.NOTIFY_SOCKET,
  EnvironmentVariable.WATCHDOG_USEC,
  EnvironmentVariable.WATCHDOG_PID,
  EnvironmentVariable.LISTEN_FDS,
  EnvironmentVariable.LISTEN_PID,
  EnvironmentVariable.LISTEN_FDNAMES,
  EnvironmentVariable.INVOCATION_ID,
] as const;
