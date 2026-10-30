// Connection-level methods (shared across all daemon connections)
export enum DaemonConnectionMethod {
  AUTHENTICATE = 'daemon.authenticate',
  LOGOUT = 'daemon.logout',
}

// Connection-level events (notifications from server to client)
export enum DaemonConnectionEvent {
  CONNECTION_STATUS = 'daemon.connection_status',
}

/**
 * Connection state for daemon WebSocket connections.
 *
 * This enum contains two categories of states:
 *
 * **WebSocket connection states** (actual transport-level states):
 * - `Disconnected` - No active WebSocket connection
 * - `Connecting` - WebSocket handshake in progress
 * - `Connected` - WebSocket is open and ready
 * - `Closing` - WebSocket is closing
 *
 * **UI/UX display states** (for user feedback, not actual WS state):
 * - `LookingUpMachine` - Checking if session exists locally or in backend
 * - `StartingMachine` - Waiting for remote sandbox/machine to start before connecting
 * - `LoadingSession` - WebSocket connected, but loading session state from daemon
 * - `AuthenticationFailed` - Connection succeeded but authentication was rejected
 */
export enum ConnectionState {
  // WebSocket transport states
  Disconnected = 'disconnected',
  Connecting = 'connecting',
  Connected = 'connected',
  Closing = 'closing',

  // UI/UX display states (WebSocket may be connected)
  LookingUpMachine = 'looking_up_machine',
  StartingMachine = 'starting_machine',
  LoadingSession = 'loading_session',
  /** @deprecated Use ConnectionStatus.lastFailure instead. Will be removed in a future version. */
  AuthenticationFailed = 'authentication_failed',
}

// Terminal-specific methods
export enum DaemonTerminalMethod {
  CREATE = 'daemon.create_terminal',
  WRITE_DATA = 'daemon.write_terminal_data',
  RESIZE = 'daemon.resize_terminal',
  CLOSE = 'daemon.close_terminal',
  LIST = 'daemon.list_terminals',
}

// Terminal-specific events (notifications from server to client)
export enum DaemonTerminalEvent {
  DATA = 'daemon.terminal_data',
  EXIT = 'daemon.terminal_exit',
  ERROR = 'daemon.terminal_error',
}

// Droid-specific methods (for daemon-managed droid sessions)
export enum DaemonDroidMethod {
  INITIALIZE_SESSION = 'daemon.initialize_session',
  LOAD_SESSION = 'daemon.load_session',
  ADD_USER_MESSAGE = 'daemon.add_user_message',
  RESOLVE_QUEUED_USER_MESSAGE = 'daemon.resolve_queued_user_message',
  INTERRUPT_SESSION = 'daemon.interrupt_session',
  CLOSE_SESSION = 'daemon.close_session',
  KILL_WORKER_SESSION = 'daemon.kill_worker_session',
  LIST_OPENED_SESSIONS = 'daemon.list_opened_sessions',
  LIST_AVAILABLE_SESSIONS = 'daemon.list_available_sessions',
  LIST_MODELS = 'daemon.list_models',
  GET_SESSION_MESSAGES = 'daemon.get_session_messages',
  GET_SESSION_TURN_OUTCOME = 'daemon.get_session_turn_outcome',
  UPDATE_SESSION_SETTINGS = 'daemon.update_session_settings',
  CHANGE_WORKING_DIRECTORY = 'daemon.change_working_directory',
  VALIDATE_WORKING_DIRECTORY = 'daemon.validate_working_directory',
  CHECK_FOLDER_TRUST = 'daemon.check_folder_trust',
  TRUST_FOLDER = 'daemon.trust_folder',
  GET_MCP_CONFIG = 'daemon.get_mcp_config',
  UPDATE_MCP_CONFIG = 'daemon.update_mcp_config',
  TOGGLE_MCP_SERVER = 'daemon.toggle_mcp_server',
  REFRESH_CONNECTOR_TOOL_CATALOG = 'daemon.refresh_connector_tool_catalog',
  AUTHENTICATE_MCP_SERVER = 'daemon.authenticate_mcp_server',
  CANCEL_MCP_AUTH = 'daemon.cancel_mcp_auth',
  CLEAR_MCP_AUTH = 'daemon.clear_mcp_auth',
  SUBMIT_MCP_AUTH_CODE = 'daemon.submit_mcp_auth_code',
  SUBMIT_MCP_AUTH_ERROR = 'daemon.submit_mcp_auth_error',
  LIST_FILES = 'daemon.list_files',
  SEARCH_FILES = 'daemon.search_files',
  ADD_MCP_SERVER = 'daemon.add_mcp_server',
  REMOVE_MCP_SERVER = 'daemon.remove_mcp_server',
  LIST_MCP_REGISTRY = 'daemon.list_mcp_registry',
  LIST_MCP_TOOLS = 'daemon.list_mcp_tools',
  LIST_MCP_SERVERS = 'daemon.list_mcp_servers',
  TOGGLE_MCP_TOOL = 'daemon.toggle_mcp_tool',
  SEARCH_SESSIONS = 'daemon.search_sessions',
  CANCEL_SEARCH_SESSIONS = 'daemon.cancel_search_sessions',
  ARCHIVE_SESSION = 'daemon.archive_session',
  UNARCHIVE_SESSION = 'daemon.unarchive_session',
  RENAME_SESSION = 'daemon.rename_session',
  LIST_SKILLS = 'daemon.list_skills',
  SET_SKILL_DISABLED = 'daemon.set_skill_disabled',
  LIST_COMMANDS = 'daemon.list_commands',
  LIST_AVAILABLE_PLUGINS = 'daemon.list_available_plugins',
  LIST_INSTALLED_PLUGINS = 'daemon.list_installed_plugins',
  INSTALL_PLUGIN = 'daemon.install_plugin',
  UNINSTALL_PLUGIN = 'daemon.uninstall_plugin',
  SET_PLUGIN_ENABLED = 'daemon.set_plugin_enabled',
  UPDATE_PLUGIN = 'daemon.update_plugin',
  LIST_MARKETPLACES = 'daemon.list_marketplaces',
  ADD_MARKETPLACE = 'daemon.add_marketplace',
  REMOVE_MARKETPLACE = 'daemon.remove_marketplace',
  UPDATE_MARKETPLACE = 'daemon.update_marketplace',
  LIST_AUTOMATIONS = 'daemon.list_automations',
  RUN_AUTOMATION = 'daemon.run_automation',
  DISPATCH_AUTOMATION_RUN = 'daemon.dispatch_automation_run',
  PAUSE_AUTOMATION = 'daemon.pause_automation',
  RESUME_AUTOMATION = 'daemon.resume_automation',
  GET_AUTOMATION_HISTORY = 'daemon.get_automation_history',
  GET_AUTOMATION_VISUAL = 'daemon.get_automation_visual',
  CREATE_AUTOMATION = 'daemon.create_automation',
  UPDATE_AUTOMATION_MODEL = 'daemon.update_automation_model',
  UPDATE_AUTOMATION_PRIVACY = 'daemon.update_automation_privacy',
  UPDATE_AUTOMATION_PROMPT = 'daemon.update_automation_prompt',
  UPDATE_AUTOMATION_SCHEDULE = 'daemon.update_automation_schedule',
  RENAME_AUTOMATION = 'daemon.rename_automation',
  DELETE_AUTOMATION = 'daemon.delete_automation',
  FORK_AUTOMATION = 'daemon.fork_automation',
  APPLY_AUTOMATION_CONFIG = 'daemon.apply_automation_config',
  UPDATE_AUTOMATION = 'daemon.update_automation',
  LIST_CRONS = 'daemon.list_crons',
  CREATE_CRON = 'daemon.create_cron',
  UPDATE_CRON = 'daemon.update_cron',
  DELETE_CRON = 'daemon.delete_cron',
  HOLD_SESSION_CRONS = 'daemon.hold_session_crons',
  RESUME_SESSION_CRONS = 'daemon.resume_session_crons',
  LIST_GIT_BRANCHES = 'daemon.list_git_branches',
  GET_CHECKOUT_METADATA = 'daemon.get_checkout_metadata',
  CHECKOUT_GIT_BRANCH = 'daemon.checkout_git_branch',
  RESOLVE_PULL_REQUEST_STATUSES = 'daemon.resolve_pull_request_statuses',
  GET_GIT_BRANCH_DIVERGENCE = 'daemon.get_git_branch_divergence',
  GET_FOLDER_STARTER_SIGNALS = 'daemon.get_folder_starter_signals',
  GET_GIT_DIFF = 'daemon.get_git_diff',
  INSPECT_MISSION_READINESS = 'daemon.inspect_mission_readiness',
  ACKNOWLEDGE_MISSION_READINESS_WARNING = 'daemon.acknowledge_mission_readiness_warning',
  GIT_PUSH = 'daemon.git_push',
  GIT_COMMIT = 'daemon.git_commit',
  CREATE_PR = 'daemon.create_pr',
  GET_SEMANTIC_DIFF_CACHE = 'daemon.get_semantic_diff_cache',
  SAVE_SEMANTIC_DIFF_CACHE = 'daemon.save_semantic_diff_cache',
  GENERATE_SEMANTIC_DIFF = 'daemon.generate_semantic_diff',
  /**
   * @deprecated The PR review page no longer starts walkthrough runs; CI
   * generates walkthroughs with the `pull-request-layer-manifest` skill. Kept
   * for older clients until telemetry shows no remaining callers.
   */
  START_PULL_REQUEST_LAYER_MANIFEST_GENERATION = 'daemon.start_pull_request_layer_manifest_generation',
  GET_PROXY_TOKEN = 'daemon.get_proxy_token',
  GET_WORKSPACE_FILE_CONTENT = 'daemon.get_workspace_file_content',
  WRITE_WORKSPACE_FILE_CONTENT = 'daemon.write_workspace_file_content',
  GET_GIT_DIFF_FILE_CONTENTS = 'daemon.get_git_diff_file_contents',
  PUSH_CWD_FILE_TO_URL = 'daemon.push_cwd_file_to_url',
  PULL_URL_TO_CWD_FILE = 'daemon.pull_url_to_cwd_file',
  SUBMIT_BUG_REPORT = 'daemon.submit_bug_report',
  GET_REWIND_INFO = 'daemon.get_rewind_info',
  EXECUTE_REWIND = 'daemon.execute_rewind',
  COMPACT_SESSION = 'daemon.compact_session',
  FORK_SESSION = 'daemon.fork_session',
  WARMUP_CACHE = 'daemon.warmup_cache',
  GET_CONTEXT_BREAKDOWN = 'daemon.get_context_breakdown',
  KILL_BACKGROUND_PROCESS = 'daemon.kill_background_process',
  // Worktree setup profiles
  LIST_WORKTREE_SETUP_PROFILES = 'daemon.list_worktree_setup_profiles',
  SAVE_WORKTREE_SETUP_PROFILE = 'daemon.save_worktree_setup_profile',
  DELETE_WORKTREE_SETUP_PROFILE = 'daemon.delete_worktree_setup_profile',
  // Worktree lifecycle
  LIST_MANAGED_WORKTREES = 'daemon.list_managed_worktrees',
  CLEANUP_WORKTREE = 'daemon.cleanup_worktree',
  INSPECT_WORKTREE_DELETION = 'daemon.inspect_worktree_deletion',
}

// Software Factory methods (org-scoped workstream store operations). These
// are daemon-level capabilities, not droid session control, so they live in
// their own namespace like the relay and settings methods.
export enum DaemonSoftwareFactoryMethod {
  LIST_WORKSTREAMS = 'daemon.sf.list_workstreams',
  GET_WORKSTREAM = 'daemon.sf.get_workstream',
  CREATE_WORKSTREAM = 'daemon.sf.create_workstream',
  UPDATE_WORKSTREAM = 'daemon.sf.update_workstream',
  DELETE_WORKSTREAM = 'daemon.sf.delete_workstream',
  LIST_EVENTS = 'daemon.sf.list_events',
  MARK_EVENTS_READ = 'daemon.sf.mark_events_read',
  MARK_EVENTS_UNREAD = 'daemon.sf.mark_events_unread',
  LIST_SIGNALS = 'daemon.sf.list_signals',
  LIST_CHANGES = 'daemon.sf.list_changes',
  LIST_ACTIVITIES = 'daemon.sf.list_activities',
  RESOLVE_ACTIVITY_REVIEW = 'daemon.sf.resolve_activity_review',
  PUBLISH_WORKSTREAM_CONTENT = 'daemon.sf.publish_workstream_content',
  HYDRATE_WORKSTREAM_CONTENT = 'daemon.sf.hydrate_workstream_content',
}

export enum DaemonGetGitDiffUnavailableReason {
  MissingSessionCwd = 'missing_session_cwd',
  NotGitRepository = 'not_git_repository',
  GitNotAvailable = 'git_not_available',
  Unknown = 'unknown',
}

/**
 * Which of a session's diffs a file-contents request belongs to. The daemon
 * resolves the ref pair to read from this, so a client never names a ref.
 * Mirrors `DiffSourceV2` in `@factory/component-library` (the protocol cannot
 * depend on component-library).
 */
export enum DaemonGitDiffSource {
  Branch = 'branch',
  Committed = 'committed',
  Local = 'local',
  Uncommitted = 'uncommitted',
}

/**
 * Why the daemon refused to serve a diff file's contents. Every reason is a
 * refusal rather than a partial answer: the renderer rebases each hunk onto an
 * absolute file offset, so contents that are truncated or drawn from a
 * different revision than the patch misrender the whole file silently.
 */
export enum DaemonGitDiffFileContentsUnavailableReason {
  /** The file is not UTF-8 text, so there is nothing to expand. */
  Binary = 'binary',
  /** The path is absent from the requested revision or the working tree. */
  Missing = 'missing',
  /** Either side exceeds the size the daemon will read for expansion. */
  TooLarge = 'too_large',
  /** The file or HEAD moved after the patch was captured. */
  Stale = 'stale',
}

/**
 * Why a durable turn outcome could not be returned. Every value means "no
 * evidence", never "the turn failed": a caller must not read a terminal
 * result, a death, or liveness out of any of them.
 */
export enum DaemonGetSessionTurnOutcomeUnavailableReason {
  /** No readable transcript exists for the requested session. */
  SessionNotFound = 'session_not_found',
  /**
   * The transcript exists but holds no single valid receipt for this exact
   * turn: missing, malformed, or two receipts that disagree.
   */
  TurnUnverified = 'turn_unverified',
  /** The remaining budget ran out before the scan could answer. */
  DeadlineExceeded = 'deadline_exceeded',
}

/** Why a pull request lookup could not complete. */
export enum DaemonPullRequestUnavailableReason {
  /** The provider CLI's quota for the host is spent until it resets. */
  RateLimited = 'rate_limited',
  /** The remote is not a host the pull request commands know how to drive. */
  UnsupportedRemote = 'unsupported_remote',
  /** `gh` / `glab` is missing, unauthenticated, or answered with an error. */
  LookupFailed = 'lookup_failed',
  Unknown = 'unknown',
}

/** Where a pull request stands, in the one vocabulary every surface shares. */
export enum DaemonPullRequestState {
  Open = 'open',
  Draft = 'draft',
  Merged = 'merged',
  Closed = 'closed',
  /** The branch has no pull request. */
  None = 'none',
  /** The lookup did not complete; the record's `reason` says why. */
  Unavailable = 'unavailable',
}

/**
 * A pull/merge request provider. Which provider serves a remote decides the
 * CLI, the request URL shape, and the lookup response schema; it is distinct
 * from the host serving it, because enterprise and self-hosted installs run
 * these providers on arbitrary hostnames.
 */
export enum GitProvider {
  GitHub = 'github',
  GitLab = 'gitlab',
}

/** What a pull request status is about. */
export enum DaemonPullRequestSubjectKind {
  /** The branch a session has checked out, resolved daemon-side. */
  Branch = 'branch',
  /** An explicit pull/merge request URL, independent of the checkout's branch. */
  Url = 'url',
}

/** Why a client asked for a fresh lookup. Recorded for telemetry only. */
export enum DaemonPullRequestLookupReason {
  BranchResolved = 'branch_resolved',
  GitActionCompleted = 'git_action_completed',
  ManualRefresh = 'manual_refresh',
  TranscriptLink = 'transcript_link',
}

// Daemon-only settings methods (handled by daemon, not forwarded to CLI)
export enum DaemonSettingsMethod {
  CONFIG_ITEMS = 'daemon.config_items',
  GET_DEFAULT_SETTINGS = 'daemon.get_default_settings',
  UPDATE_SESSION_DEFAULTS = 'daemon.update_session_defaults',
  APPLY_USER_PREFERENCES = 'daemon.apply_user_preferences',
  GET_USER_PREFERENCES_STATE = 'daemon.get_user_preferences_state',
  RESOLVE_USER_PREFERENCES = 'daemon.resolve_user_preferences',
  LIST_CUSTOM_MODELS = 'daemon.list_custom_models',
  UPSERT_CUSTOM_MODEL = 'daemon.upsert_custom_model',
  DELETE_CUSTOM_MODEL = 'daemon.delete_custom_model',
  LIST_MODEL_PROVIDERS = 'daemon.list_model_providers',
  PREVIEW_MODEL_PROVIDER = 'daemon.preview_model_provider',
  UPSERT_MODEL_PROVIDER = 'daemon.upsert_model_provider',
  DELETE_MODEL_PROVIDER = 'daemon.delete_model_provider',
  DELETE_MODEL_PROVIDER_ENTRY = 'daemon.delete_model_provider_entry',
  SYNC_CONNECTED_MODEL_PROVIDERS = 'daemon.sync_connected_model_providers',
}

/** Outcome of explicitly publishing this computer's safe user preferences. */
export enum DaemonUserPreferencesApplyStatus {
  Applied = 'applied',
  Conflict = 'conflict',
  Disabled = 'disabled',
  Unauthenticated = 'unauthenticated',
  InvalidSettings = 'invalid-settings',
  TooLarge = 'too-large',
  Failed = 'failed',
}

/** Local reconciliation state, separate from publishing preferences to Prem. */
export enum DaemonUserPreferencesStateStatus {
  Ready = 'ready',
  Conflict = 'conflict',
  Resolved = 'resolved',
  Stale = 'stale',
  Disabled = 'disabled',
  Unauthenticated = 'unauthenticated',
  InvalidSettings = 'invalid-settings',
  Failed = 'failed',
}

/** Progress of the daemon-owned automatic preference synchronizer. */
export enum DaemonUserPreferencesSyncStatus {
  Disabled = 'disabled',
  Pending = 'pending',
  Syncing = 'syncing',
  Synced = 'synced',
  Conflict = 'conflict',
  Unavailable = 'unavailable',
  Unauthenticated = 'unauthenticated',
  InvalidSettings = 'invalid-settings',
  TooLarge = 'too-large',
}

/** Which snapshot to keep locally. Neither choice uploads preferences. */
export enum DaemonUserPreferencesResolution {
  KeepLocal = 'keep-local',
  UseCloud = 'use-cloud',
}

export enum DaemonCustomModelsConflictReason {
  StaleRevision = 'stale_revision',
}

// Daemon management methods (lifecycle operations like updates, restarts)
export enum DaemonManagementMethod {
  TRIGGER_UPDATE = 'daemon.trigger_update',
  INSTALL_SSH_KEY = 'daemon.install_ssh_key',
}

// Remote desktop methods (the Computer-only VNC desktop served on loopback
// and reached by clients through the relay tunnel)
export enum DaemonDesktopMethod {
  ENSURE = 'daemon.desktop.ensure',
  STATUS = 'daemon.desktop.status',
  INPUT = 'daemon.desktop.input',
}

export enum DaemonDesktopState {
  Running = 'running',
  Unavailable = 'unavailable',
}

export enum DaemonDesktopUnavailableReason {
  /** Not a Computer, or the desktop unit or helper is not installed. */
  NotSupported = 'not_supported',
  /** Installed but nothing is accepting connections on the VNC port. */
  NotRunning = 'not_running',
  /** Starting the desktop service failed. */
  StartFailed = 'start_failed',
  /** The service was started but the VNC port never came up. */
  Timeout = 'timeout',
}

// Daemon relay methods (request/response RPCs for relay lifecycle)
export enum DaemonRelayMethod {
  START = 'daemon.relay.start',
  STOP = 'daemon.relay.stop',
  GET_STATUS = 'daemon.relay.get_status',
}

// Daemon relay events (notifications from server to client, e.g. external disconnects)
export enum DaemonRelayEvent {
  STATUS_CHANGED = 'daemon.relay.status_changed',
}

export enum DaemonCronEvent {
  STATE_CHANGED = 'daemon.cron.state_changed',
}

/** Daemon-wide session events, broadcast to every authenticated connection. */
export enum DaemonSessionEvent {
  ARCHIVE_STATE_CHANGED = 'daemon.session.archive_state_changed',
  SETUP_STEP_PROGRESS = 'daemon.session.setup_step_progress',
  OPTIMISTIC_MESSAGE = 'daemon.session.optimistic_message',
}

/**
 * Daemon-wide worktree events, broadcast to every authenticated connection.
 * Scoped to a checkout rather than a session: every session in a checkout
 * shares its branch, and a checkout outlives the sessions that ran in it.
 */
export enum DaemonWorktreeEvent {
  BRANCH_CHANGED = 'daemon.worktree.branch_changed',
  REMOVED = 'daemon.worktree.removed',
}

// Session notification types defined at the daemon level
export enum DaemonSpecificNotificationType {
  SESSION_INACTIVITY = 'session_inactivity',
  SESSION_PROCESS_EXITED = 'session_process_exited',
  SESSION_CLOSED = 'session_closed',
  SESSION_UNSUBSCRIBED = 'session_unsubscribed',
}

// Droid-specific events (notifications and requests from server to client)
export enum DaemonDroidEvent {
  SESSION_NOTIFICATION = 'daemon.session_notification',
  REQUEST_PERMISSION = 'daemon.request_permission',
  ASK_USER = 'daemon.ask_user',
  PICK_OPTIONS = 'daemon.pick_options',
}

// Terminal creation errors
export enum CreateTerminalError {
  TerminalIdExists = 'TerminalIdExists',
}

// MCP Config Source
export enum McpConfigSource {
  User = 'user',
  Project = 'project',
}

// Tunnel message methods (for WebSocket tunnel protocol)

/**
 * Tracks the loading state of a session in the daemon.
 *
 * State Transitions (Event-Driven, Non-Linear):
 * - New session: NotLoaded → Loading → Loaded
 * - Existing session (direct URL): NotLoaded → Loading → Loaded
 * - Reconnection: Loaded → NotLoaded → Loading → Loaded
 * - After inactivity: Loaded → NotLoaded → Loading → Loaded
 *
 * Entry Points:
 * - NotLoaded: Default state, or via disconnect/inactivity/unsubscribed
 * - Loading: Via markSessionLoading() for new sessions, existing sessions, reloads, or reconnections
 * - Loaded: Via initializeSession() (new) or loadSession() (existing/reload)
 */
export enum SessionLoadState {
  /**
   * Session doesn't exist in daemon state yet, or became inactive.
   *
   * Effect: Default state for sessions not yet created or loaded.
   * Next State:
   * - Call markSessionLoading() → Loading (for all sessions)
   */
  NotLoaded = 'NOT_LOADED',

  /**
   * Session is fully loaded and ready for use in daemon state.
   *
   * Effect: Normal operation, all features available, UI fully interactive.
   * Next State:
   * - Via WebSocket disconnect → NotLoaded (connection lost, then reconnect flow starts)
   * - Via daemon notification → NotLoaded (inactivity timeout or unsubscribed)
   * - Via markSessionLoading() → Loading (manual reload without disconnect)
   */
  Loaded = 'LOADED',

  /**
   * Session is being loaded, initialized, or reloaded.
   *
   * Effect: Shows loading UI. Session may be new or existing.
   * Next State: When initializeSession() or loadSession() completes → Loaded
   * Usage: New session creation, initial load of existing session, reconnection, manual reload, or reload after inactive.
   */
  Loading = 'LOADING',
}

export enum SessionSearchDocKind {
  MessageText = 'message_text',
  Document = 'document',
  ToolUse = 'tool_use',
  ToolResult = 'tool_result',
}

/** Mirrors ConfigItemCategory in @factory/common; the SDK cannot depend on common. */
export enum ConfigItemCategory {
  Skill = 'skill',
  Instructions = 'instructions',
  HookSet = 'hook-set',
  Plugin = 'plugin',
  Droid = 'droid',
  Command = 'command',
}

/**
 * Privacy of the sessions an automation's runs spawn (HEARTBEAT.md
 * `sessionPrivacy` frontmatter; absent = private). Mirrors
 * `SlackAutomationSessionPrivacy` in `@factory/common` (droid-sdk-core cannot
 * depend on @factory/common; the shared name keeps the enums assignable).
 */
export enum SlackAutomationSessionPrivacy {
  Private = 'private',
  Team = 'team',
}

/**
 * Surface an automation was created from. Stamped once at creation and never
 * updated. Mirrors `AutomationCreationSource` in `@factory/common/automations`
 * (droid-sdk-core cannot depend on @factory/common).
 */
export enum AutomationCreationSource {
  /** Web app create flow */
  Web = 'web',
  /** Desktop app create flow */
  Desktop = 'desktop',
  /** CLI agent tool (create_automation) */
  Cli = 'cli',
  /** CLI `/automations` TUI menu */
  CliMenu = 'cli-menu',
  /** Direct v0 API create without a declared source */
  Api = 'api',
  /** Daemon file sync created the doc and the on-disk files carried no source */
  Sync = 'sync',
  /** Forked from another automation */
  Fork = 'fork',
}
