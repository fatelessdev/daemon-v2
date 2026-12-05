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
  /** Loads a session; the result arrives as a `daemon.session_page`. */
  LOAD_SESSION_PAGE = 'daemon.load_session_page',
  ADD_USER_MESSAGE = 'daemon.add_user_message',
  ADMIT_SESSION_EVENT = 'daemon.admit_session_event',
  RESOLVE_QUEUED_USER_MESSAGE = 'daemon.resolve_queued_user_message',
  ANSWER_ELICITATION = 'daemon.answer_elicitation',
  INTERRUPT_SESSION = 'daemon.interrupt_session',
  CLOSE_SESSION = 'daemon.close_session',
  KILL_WORKER_SESSION = 'daemon.kill_worker_session',
  LIST_OPENED_SESSIONS = 'daemon.list_opened_sessions',
  LIST_AVAILABLE_SESSIONS = 'daemon.list_available_sessions',
  LIST_MODELS = 'daemon.list_models',
  GET_SESSION_MESSAGES = 'daemon.get_session_messages',
  GET_MESSAGE_BLOCKS = 'daemon.get_message_blocks',
  GET_SESSION_TURN_OUTCOME = 'daemon.get_session_turn_outcome',
  LIST_SUBAGENT_SESSION_IDS = 'daemon.list_subagent_session_ids',
  OBSERVE_SESSION = 'daemon.observe_session',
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
  RESOLVE_FILE_LINKS = 'daemon.resolve_file_links',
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
  AUTOMATION_MEMORY_LIST = 'daemon.automation_memory_list',
  AUTOMATION_MEMORY_READ = 'daemon.automation_memory_read',
  AUTOMATION_MEMORY_EDIT = 'daemon.automation_memory_edit',
  AUTOMATION_RUN_OUTCOME_SET = 'daemon.automation_run_outcome_set',
  AUTOMATION_SKILLS_LIST = 'daemon.automation_skills_list',
  AUTOMATION_FILE_READ = 'daemon.automation_file_read',
  AUTOMATION_FILE_EDIT = 'daemon.automation_file_edit',
  LIST_CRONS = 'daemon.list_crons',
  CREATE_CRON = 'daemon.create_cron',
  UPDATE_CRON = 'daemon.update_cron',
  DELETE_CRON = 'daemon.delete_cron',
  HOLD_SESSION_CRONS = 'daemon.hold_session_crons',
  RESUME_SESSION_CRONS = 'daemon.resume_session_crons',
  CREATE_SESSION_GOAL = 'daemon.create_session_goal',
  CANCEL_SESSION_GOAL = 'daemon.cancel_session_goal',
  LIST_GIT_BRANCHES = 'daemon.list_git_branches',
  GET_CHECKOUT_METADATA = 'daemon.get_checkout_metadata',
  CHECKOUT_GIT_BRANCH = 'daemon.checkout_git_branch',
  RESOLVE_PULL_REQUEST_STATUSES = 'daemon.resolve_pull_request_statuses',
  GET_GIT_BRANCH_DIVERGENCE = 'daemon.get_git_branch_divergence',
  GET_FOLDER_STARTER_SIGNALS = 'daemon.get_folder_starter_signals',
  GET_MISSION_AGENT_ROSTER = 'daemon.get_mission_agent_roster',
  RECORD_MISSION_AGENT_TITLE = 'daemon.record_mission_agent_title',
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
  GET_TRANSCRIPT_MEDIA = 'daemon.get_transcript_media',
  WRITE_WORKSPACE_FILE_CONTENT = 'daemon.write_workspace_file_content',
  LIST_SHARED_FOLDER = 'daemon.list_shared_folder',
  WRITE_SHARED_FOLDER_FILE = 'daemon.write_shared_folder_file',
  DELETE_SHARED_FOLDER_ENTRY = 'daemon.delete_shared_folder_entry',
  GET_GIT_DIFF_FILE_CONTENTS = 'daemon.get_git_diff_file_contents',
  PUSH_CWD_FILE_TO_URL = 'daemon.push_cwd_file_to_url',
  PULL_URL_TO_CWD_FILE = 'daemon.pull_url_to_cwd_file',
  SUBMIT_BUG_REPORT = 'daemon.submit_bug_report',
  GET_REWIND_INFO = 'daemon.get_rewind_info',
  EXECUTE_REWIND = 'daemon.execute_rewind',
  COMPACT_SESSION = 'daemon.compact_session',
  FORK_SESSION = 'daemon.fork_session',
  CHECK_SESSION_COPY = 'daemon.check_session_copy',
  SEND_SESSION = 'daemon.send_session',
  IMPORT_SESSION = 'daemon.import_session',
  WARMUP_CACHE = 'daemon.warmup_cache',
  GET_CONTEXT_BREAKDOWN = 'daemon.get_context_breakdown',
  GET_CONTEXT_STATS = 'daemon.get_context_stats',
  LIST_TOOLS = 'daemon.list_tools',
  KILL_BACKGROUND_PROCESS = 'daemon.kill_background_process',
  ADD_MESSAGE_REACTION = 'daemon.add_message_reaction',
  REMOVE_MESSAGE_REACTION = 'daemon.remove_message_reaction',
  CLEAR_ATTENTION_REQUEST = 'daemon.clear_attention_request',
  // Worktree setup profiles
  LIST_WORKTREE_SETUP_PROFILES = 'daemon.list_worktree_setup_profiles',
  SAVE_WORKTREE_SETUP_PROFILE = 'daemon.save_worktree_setup_profile',
  DELETE_WORKTREE_SETUP_PROFILE = 'daemon.delete_worktree_setup_profile',
  // Worktree lifecycle
  LIST_MANAGED_WORKTREES = 'daemon.list_managed_worktrees',
  CLEANUP_WORKTREE = 'daemon.cleanup_worktree',
  INSPECT_WORKTREE_DELETION = 'daemon.inspect_worktree_deletion',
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

/**
 * What one call read about an event handed to a hosted session under a
 * stable id, in the session's transcript on disk, before it sent anything,
 * and, when the transcript held nothing, what the worker answered. Only the
 * transcript decides: every member but `Taken` and `Unrecorded` was read
 * from the transcript file, and that file was flushed to disk through the
 * handle it was read from before the call answered. A concurrent retitle
 * replaces the transcript path atomically via a flushed copy rather than
 * truncating it in place, so the handle this call flushed can belong to the
 * superseded inode while the path already points to the newer flushed copy
 * carrying the same messages.
 */
export enum DaemonSessionEventAdmission {
  /**
   * The prompt row under this id, holding this text, was read from the
   * session's transcript.
   */
  Recorded = 'recorded',
  /**
   * The transcript holds a message under this id that is not this prompt:
   * its text is another, or it is not a row that opens a turn.
   */
  Conflict = 'conflict',
  /**
   * The transcript holds a turn receipt under this id and no message: the
   * session ended that turn without storing its prompt, as a prompt hook's
   * refusal does, and a resend starts nothing.
   */
  Closed = 'closed',
  /**
   * The transcript held nothing under this id when the call read it, the
   * call handed the event to the worker, and the worker acknowledged
   * holding it or gave no answer in time, so it may hold it. It waits in
   * the worker's memory, behind a running turn or the steps before its own,
   * where a Stop, a close or the worker's exit drops it without spending
   * its id. Only a read shows its row later.
   */
  Taken = 'taken',
  /**
   * The transcript held nothing under this id when the call read it, and no
   * worker acknowledged holding the event: the call handed nothing over, or
   * the worker refused it. Handing it over again under the same id is safe;
   * a worker that already holds it takes nothing twice.
   */
  Unrecorded = 'unrecorded',
}

/** What became of the answer an `answer_elicitation` request carried. */
export enum DaemonAnswerElicitationOutcome {
  /** The answer settled the request; the session continues with it. */
  Applied = 'applied',
  /**
   * Nothing with that id waits on the session: it was already answered,
   * dismissed with its turn, or never existed.
   */
  NotPending = 'not_pending',
  /** The request is pending but is not the kind the answer was shaped for. */
  TypeMismatch = 'type_mismatch',
  /** Read-side fallback for an outcome this client does not know. */
  Unknown = 'unknown',
}

/**
 * Why a daemon refused a piece of `import_session`, sent as `data.reason` on
 * the error response.
 */
export enum DaemonSessionTransferRefusalReason {
  /** The transferred content is larger than one transfer may be. */
  TooLarge = 'too_large',
  /** Sent only by daemons that served the removed export methods. */
  ExportNotFound = 'export_not_found',
  /** A chunk did not follow the one before it in the same transfer. */
  ChunkOutOfOrder = 'chunk_out_of_order',
  /** The assembled history is empty or holds a line that is not an event. */
  InvalidHistory = 'invalid_history',
  /**
   * The daemon already holds as many transfers as it keeps; one frees up
   * once its session starts or it expires.
   */
  Busy = 'busy',
  /** The last piece arrived before every piece before it was staged. */
  Incomplete = 'incomplete',
  /** The assembled code does not match the manifest it was sent with. */
  InvalidCode = 'invalid_code',
  /** This machine has no clone of the code's repository. */
  RepositoryNotFound = 'repository_not_found',
  /** The code's commits could not be fetched or its changes do not apply. */
  CodeNotApplicable = 'code_not_applicable',
}

/**
 * Why a daemon refused a request on a workstream's local shared folder
 * (`list_shared_folder`, `write_shared_folder_file`,
 * `delete_shared_folder_entry`, and a `get_workspace_file_content` read in it
 * of a missing file or one over 15 MB), sent as `data.reason` on the error
 * response.
 */
export enum DaemonSharedFolderRefusalReason {
  /** The session is not a workstream orchestrator with a local shared folder. */
  NoLocalFolder = 'no_local_folder',
  /** Only the workstream's owner may list or change its folder. */
  NotOwner = 'not_owner',
  /**
   * Empty, absolute, holding a `..` segment or a NUL, naming the folder
   * itself, or passing through something that is not a folder.
   */
  InvalidPath = 'invalid_path',
  /** `base64` content that is not valid base64. */
  InvalidContent = 'invalid_content',
  /** With symlinks followed, the target's folder is outside the shared folder. */
  OutsideFolder = 'outside_folder',
  /**
   * The target exists and is not a regular file: a symlink, a folder (except
   * an empty one a delete names), or a special file.
   */
  NotRegularFile = 'not_regular_file',
  /**
   * Nothing is at the path: a delete's target, or a file
   * `get_workspace_file_content` reads inside the shared folder.
   */
  NotFound = 'not_found',
  /** A create-only write found the file already there. */
  Exists = 'exists',
  /** The file no longer matches the fingerprint the change started from. */
  Changed = 'changed',
  NotEmpty = 'not_empty',
  /** Content over 15 MB, written or read. */
  TooLarge = 'too_large',
  /**
   * A change under `.comments/` that is not a new, valid comment event: the
   * path or content is not an event's, the write is not create-only, or it
   * deletes an entry there. Comment events never change, as on Prem.
   */
  CommentEvent = 'comment_event',
}

/**
 * Why a daemon refused a `get_transcript_media` read, sent as `data.reason`
 * on the error response.
 */
export enum DaemonTranscriptMediaRefusalReason {
  /** Nothing is at the path. */
  NotFound = 'not_found',
  /**
   * The read is not allowed: the path is not absolute or not an image or
   * video, no agent message in the session embeds it, it leads somewhere
   * private (such as `~/.ssh`), or the file is not a single-link regular file
   * whose bytes match its type.
   */
  NotAllowed = 'not_allowed',
  /** The file is larger than 15 MB. */
  TooLarge = 'too_large',
}

/**
 * Why a daemon refused an `archive_session` without `force`, sent as
 * `data.reason` on its `CONFLICT`. A refusal with no reason is for a session
 * that is not idle.
 */
export enum DaemonArchiveRefusalReason {
  /**
   * The session is idle, and its worker still counts background work for it:
   * a command, Script or subagent it started that is still running or whose
   * result it has not been given.
   */
  BackgroundWork = 'background_work',
}

/**
 * Why a daemon answered `ENTITY_NOT_FOUND` for a session it holds, sent as
 * `data.reason`. An omitted reason leaves the cause unknown, including on
 * older daemons.
 */
export enum DaemonSessionNotFoundReason {
  /**
   * The session is archived on this machine. It refuses loads and messages
   * until it is unarchived here.
   */
  Archived = 'archived',
}

/**
 * Why `send_session` would not copy a session, or `check_session_copy` says
 * it would not; nothing was reserved.
 */
export enum DaemonSendSessionBlockedReason {
  /** The session's code cannot be copied; the manifest says why. */
  Code = 'code',
  HistoryTooLarge = 'history_too_large',
  /** The session has no completed turn to copy. */
  NoHistory = 'no_history',
  /** The daemon is already copying as many sessions as it runs at once. */
  Busy = 'busy',
  Unknown = 'unknown',
}

/**
 * Where a copy `send_session` started is. A new status must never be final:
 * every copy ends as `done` or `failed`, and new outcomes become new
 * `failure.reason` values, because an older client reads an unknown status as
 * `sending` and keeps waiting.
 */
export enum DaemonSessionTransferStatus {
  /**
   * Summarizing the session on its own Computer, for a copy that carries a
   * summary instead of the transcript. Comes before `reserving`.
   */
  Summarizing = 'summarizing',
  /**
   * Checking the session, then reserving the new session on the agent
   * profile's Computer.
   */
  Reserving = 'reserving',
  /** Connecting to that Computer. */
  Connecting = 'connecting',
  /** Sending the code and transcript, piece by piece. */
  Sending = 'sending',
  /** The Computer is starting the new session. */
  Starting = 'starting',
  Done = 'done',
  Failed = 'failed',
}

/** Why a copy `send_session` started failed. */
export enum DaemonSessionTransferFailureReason {
  /** The backend refused the reservation; `message` is safe to show. */
  ReservationFailed = 'reservation_failed',
  ProfileComputerUnreachable = 'profile_computer_unreachable',
  /** The agent profile's Computer runs a Droid without `import_session`. */
  ProfileComputerOutdated = 'profile_computer_outdated',
  /** The Computer refused a piece; `refusalReason` says why. */
  Refused = 'refused',
  StartFailed = 'start_failed',
  /** The sending daemon stopped before the copy finished. */
  Interrupted = 'interrupted',
  /** Droid was in a turn, so the session could not be summarized. */
  TurnInProgress = 'turn_in_progress',
  /** The session could not be summarized; nothing was reserved. */
  SummaryFailed = 'summary_failed',
  Unknown = 'unknown',
}

/** What history a copy `send_session` started carries. */
export enum DaemonSessionTransferHistory {
  /** The transcript through its last completed turn. */
  Full = 'full',
  /**
   * A handoff summary for the new session's Droid and a short summary for
   * the people who join it; the transcript stays on this Computer.
   */
  Summary = 'summary',
}

/** Whether a session's code can be copied into another session. */
export enum DaemonSessionCodeStatus {
  /** The code can be copied. */
  Ready = 'ready',
  /** The session has no code to copy. */
  None = 'none',
  /** The session has code, but it cannot be copied. */
  Blocked = 'blocked',
}

/** Why a session's code cannot be copied. */
export enum DaemonSessionCodeBlockedReason {
  GitNotAvailable = 'git_not_available',
  /** The repository has no `origin` remote to fetch its commits from. */
  NoRemote = 'no_remote',
  TooLarge = 'too_large',
  /** A submodule or nested repository changed. */
  SubmoduleChanges = 'submodule_changes',
  /** A changed file is stored through a Git filter, such as Git LFS. */
  LfsChanges = 'lfs_changes',
  /**
   * A merge, rebase, cherry-pick, revert, or `am` is stopped partway, or
   * the index holds conflicts.
   */
  OperationInProgress = 'operation_in_progress',
  /** Droid is partway through a turn, so its files may be half-edited. */
  TurnInProgress = 'turn_in_progress',
  /** A newer daemon's status or reason this client does not know. */
  Unknown = 'unknown',
}

/** Which entry a chat file link opens, as the daemon decided it. */
export enum DaemonFileLinkKind {
  File = 'file',
  Folder = 'folder',
  /** Several entries match and nothing narrows them to one. */
  Ambiguous = 'ambiguous',
  /**
   * Nothing matches, the one file the session touched is gone, or the token
   * names the working directory itself.
   */
  Missing = 'missing',
  /**
   * The daemon could not see enough to decide, or the caller may not open
   * the entry, so it refuses to guess.
   */
  Unknown = 'unknown',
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
  WAIT_FOR_CONFIG_PULL = 'daemon.wait_for_config_pull',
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
  TEST_CUSTOM_MODEL = 'daemon.test_custom_model',
}

/** Why a `daemon.test_custom_model` request to the provider failed. */
export enum CustomModelTestFailureReason {
  /** The provider rejected the credential (401, or a 403 that is not a network block). */
  InvalidKey = 'invalid_key',
  /** The provider does not serve this model id, or the credential cannot access it. */
  ModelNotFound = 'model_not_found',
  /** The endpoint is unreachable or is not an LLM API (DNS, refused connection, invalid URL, HTML or 404 on the path). */
  BaseUrl = 'base_url',
  RateLimited = 'rate_limited',
  /** Timeouts and other transport failures that may succeed on retry. */
  Network = 'network',
  Unknown = 'unknown',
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
  DISK_PRESSURE = 'daemon.disk_pressure',
  RECLAIM_DISK = 'daemon.reclaim_disk',
  /**
   * Re-checks a shared session's member connections with the backend now,
   * instead of at their next periodic re-verification. Only the daemon's
   * owner may ask: a connection that acts through a grant is refused.
   */
  REVERIFY_SHARED_SESSION = 'daemon.reverify_shared_session',
  LIST_LISTENING_PORTS = 'daemon.list_listening_ports',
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

/**
 * Progress of the copies `send_session` started, broadcast to the sending
 * daemon's own connections. Its params name no `sessionId`, so shared-session
 * members never receive it.
 */
export enum DaemonSessionTransferEvent {
  PROGRESS = 'daemon.session_transfer.progress',
}

/** Sent as `error.data.reason` when a daemon refuses `createCron`. */
export enum DaemonCronAdmissionFailureReason {
  WorkspaceSandbox = 'workspace_sandbox_loops_unavailable',
}

/** Daemon-wide session events, broadcast to every authenticated connection. */
export enum DaemonSessionEvent {
  ARCHIVE_STATE_CHANGED = 'daemon.session.archive_state_changed',
  SETUP_STEP_PROGRESS = 'daemon.session.setup_step_progress',
  OPTIMISTIC_MESSAGE = 'daemon.session.optimistic_message',
}

/**
 * Notifications a client sends the daemon. They expect no response, and a
 * daemon that predates one drops it unanswered.
 */
export enum DaemonClientNotificationMethod {
  REPORT_SESSION_PRESENCE = 'daemon.session.report_presence',
}

/**
 * Presence of other people in a session, sent only to that session's
 * listeners and never back to the connection that reported it.
 */
export enum DaemonSessionPresenceEvent {
  PRESENCE = 'daemon.session.presence',
}

/** What a person reporting presence in a session is doing. */
export enum SessionPresenceActivity {
  Typing = 'typing',
  Viewing = 'viewing',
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
  /**
   * A load's result, sent to the connection that asked for it. What that
   * connection was sent about the session before it is superseded by it;
   * every session notification after it is a change to it.
   */
  SESSION_PAGE = 'daemon.session_page',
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

/**
 * Mirrors `AutomationTemplateId` in `@factory/common/automations`; the two
 * must carry identical members so values read from HEARTBEAT.md and
 * automation docs type-check across the daemon boundary.
 */
export enum AutomationTemplateId {
  CodeReview = 'code-review',
  Qa = 'qa',
  Wiki = 'wiki',
  SecurityAudit = 'security-audit',
  CodeWalkthrough = 'code-walkthrough',
  Triage = 'triage',
  IncidentResponse = 'incident-response',
  TicketToPr = 'ticket-to-pr',
  PrReviewer = 'pr-reviewer',
  DailyStatusDigest = 'daily-status-digest',
  CodeHealth = 'code-health',
  MeetingNotesSync = 'meeting-notes-sync',
  ErrorTriage = 'error-triage',
  SlackDigest = 'slack-digest',
  SlackBugFixer = 'slack-bug-fixer',
  ChannelQa = 'channel-qa',
  SlackTicketFiler = 'slack-ticket-filer',
  AlertResponder = 'alert-responder',
  CiFailureTriage = 'ci-failure-triage',
  NewIssueInvestigator = 'new-issue-investigator',
  ReviewCommentFixer = 'review-comment-fixer',
  TestCoverage = 'test-coverage',
  DocsRefresh = 'docs-refresh',
}

export enum AutomationPrivacyLevel {
  Private = 'private',
  Organization = 'organization',
}

export enum AutomationRunType {
  Create = 'create',
  Run = 'run',
}
