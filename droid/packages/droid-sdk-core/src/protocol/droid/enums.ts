// Tool confirmation outcome options (possible user responses to permission requests)
export enum ToolConfirmationOutcome {
  ProceedOnce = 'proceed_once',
  ProceedAlways = 'proceed_always',
  /** Like ProceedAlways, but persists the exact file path instead of its parent directory. */
  ProceedAlwaysForExactPath = 'proceed_always_file',
  ProceedAutoRun = 'proceed_auto_run',
  ProceedAutoRunLow = 'proceed_auto_run_low',
  ProceedAutoRunMedium = 'proceed_auto_run_medium',
  ProceedAutoRunHigh = 'proceed_auto_run_high',
  ProceedNewSession = 'proceed_new_session',
  ProceedNewSessionLow = 'proceed_new_session_low',
  ProceedNewSessionMedium = 'proceed_new_session_medium',
  ProceedNewSessionHigh = 'proceed_new_session_high',
  ProceedEdit = 'proceed_edit',
  /** MCP: Persist approval for specific tool(s) across sessions */
  ProceedAlwaysTools = 'proceed_always_tools',
  /** MCP: Persist approval for all tools from a server across sessions */
  ProceedAlwaysServer = 'proceed_always_server',
  /** Droid Shield: proceed once and file a bug report flagging the findings as a false positive */
  ProceedReportFalsePositive = 'proceed_report_false_positive',
  Cancel = 'cancel',
}

// Tool confirmation type (which tool is requesting permission)
export enum ToolConfirmationType {
  Edit = 'edit',
  Execute = 'exec',
  Create = 'create',
  AskUser = 'ask_user',
  ExitSpecMode = 'exit_spec_mode',
  RecommendMission = 'recommend_mission',
  ProposeMission = 'propose_mission',
  StartMissionRun = 'start_mission_run',
  ApplyPatch = 'apply_patch',
  McpTool = 'mcp_tool',
  SandboxViolation = 'sandbox_violation',
  DroidShieldViolation = 'droid_shield_violation',
  Script = 'script',
}

// Sandbox violation type (what kind of access was blocked)
export enum SandboxViolationType {
  FilesystemRead = 'filesystem-read',
  FilesystemWrite = 'filesystem-write',
  Network = 'network',
  /** Tool policy violations: unknown tool, missing/unhandled side-effect metadata */
  Tool = 'tool',
}

// Sandbox violation reason (why the access was denied)
export enum SandboxViolationReason {
  DenyList = 'deny-list',
  NotAllowed = 'not-allowed',
}

// Sandbox operation type (the type of operation that was blocked)
export enum SandboxOperationType {
  Read = 'read',
  Write = 'write',
  Network = 'network',
  /** Tool-level policy denial; see SandboxViolationType.Tool. */
  Tool = 'tool',
}

/**
 * The `permission_mode` a hook input reports: the session's autonomy mode,
 * with `AutonomyMode.Normal` reported as `off`.
 */
export enum PermissionMode {
  Off = 'off',
  Spec = 'spec',
  AutoLow = 'auto-low',
  AutoMedium = 'auto-medium',
  AutoHigh = 'auto-high',
}

// Droid server methods (client to server communication)
export enum DroidServerMethod {
  INITIALIZE_SESSION = 'droid.initialize_session',
  LOAD_SESSION = 'droid.load_session',
  /** Loads a session; the result arrives as a `droid.session_page`. */
  LOAD_SESSION_PAGE = 'droid.load_session_page',
  UNLOAD_SESSION = 'droid.unload_session',
  ADD_USER_MESSAGE = 'droid.add_user_message',
  ADMIT_SESSION_EVENT = 'droid.admit_session_event',
  WITHDRAW_SESSION_EVENT = 'droid.withdraw_session_event',
  APPEND_MESSAGES = 'droid.append_messages',
  RESOLVE_QUEUED_USER_MESSAGE = 'droid.resolve_queued_user_message',
  CLOSE_SESSION = 'droid.close_session',
  INTERRUPT_SESSION = 'droid.interrupt_session',
  KILL_WORKER_SESSION = 'droid.kill_worker_session',
  UPDATE_SESSION_SETTINGS = 'droid.update_session_settings',
  CHANGE_WORKING_DIRECTORY = 'droid.change_working_directory',
  // MCP server management
  TOGGLE_MCP_SERVER = 'droid.toggle_mcp_server',
  AUTHENTICATE_MCP_SERVER = 'droid.authenticate_mcp_server',
  CANCEL_MCP_AUTH = 'droid.cancel_mcp_auth',
  CLEAR_MCP_AUTH = 'droid.clear_mcp_auth',
  ADD_MCP_SERVER = 'droid.add_mcp_server',
  REMOVE_MCP_SERVER = 'droid.remove_mcp_server',
  LIST_MCP_REGISTRY = 'droid.list_mcp_registry',
  LIST_MCP_TOOLS = 'droid.list_mcp_tools',
  LIST_TOOLS = 'droid.list_tools',
  REFRESH_CONNECTOR_TOOL_CATALOG = 'droid.refresh_connector_tool_catalog',
  LIST_MODELS = 'droid.list_models',
  LIST_MCP_SERVERS = 'droid.list_mcp_servers',
  TOGGLE_MCP_TOOL = 'droid.toggle_mcp_tool',
  SUBMIT_MCP_AUTH_CODE = 'droid.submit_mcp_auth_code',
  SUBMIT_MCP_AUTH_ERROR = 'droid.submit_mcp_auth_error',
  // Skills
  LIST_SKILLS = 'droid.list_skills',
  SET_SKILL_DISABLED = 'droid.set_skill_disabled',
  // Custom slash commands
  LIST_COMMANDS = 'droid.list_commands',
  // Bug reports
  SUBMIT_BUG_REPORT = 'droid.submit_bug_report',
  // Rewind
  GET_REWIND_INFO = 'droid.get_rewind_info',
  EXECUTE_REWIND = 'droid.execute_rewind',
  // Compaction
  COMPACT_SESSION = 'droid.compact_session',
  // Shared-copy summaries
  GET_HANDOFF_SUMMARY = 'droid.get_handoff_summary',
  SUMMARIZE_FOR_MEMBERS = 'droid.summarize_for_members',
  // Fork
  FORK_SESSION = 'droid.fork_session',
  // Rename
  RENAME_SESSION = 'droid.rename_session',
  // Context stats
  GET_CONTEXT_STATS = 'droid.get_context_stats',
  // Detailed context breakdown for the /context modal
  GET_CONTEXT_BREAKDOWN = 'droid.get_context_breakdown',
  // Cache warmup
  WARMUP_CACHE = 'droid.warmup_cache',
  // Stop a background process the session started
  KILL_BACKGROUND_PROCESS = 'droid.kill_background_process',
  // A shared-session member's emoji on a message
  ADD_MESSAGE_REACTION = 'droid.add_message_reaction',
  REMOVE_MESSAGE_REACTION = 'droid.remove_message_reaction',
  // Count the background work a session still has
  GET_BACKGROUND_WORK = 'droid.get_background_work',
  // Drop a doc request once the human opened or dismissed it
  CLEAR_ATTENTION_REQUEST = 'droid.clear_attention_request',
}

export enum QueuePlacement {
  EndOfTurn = 'end_of_turn',
  EndOfLoop = 'end_of_loop',
}

export enum ResolveQueuedUserMessageAction {
  UpdateQueue = 'update_queue',
  Delete = 'delete',
}

/** Why a session's agent was interrupted, as the model is told afterwards. */
export enum InterruptReason {
  /** A user, or a client acting for one, stopped the agent. */
  User = 'user',
  /**
   * The process hosting the session is shutting down: the daemon is stopping
   * or restarting, or the exec process itself is exiting. A turn it stops
   * ends `ProcessExit` with `AgentTurnStopReason.Exit`.
   */
  Shutdown = 'shutdown',
}

// Droid client methods (server to client communication)
export enum DroidClientMethod {
  SESSION_NOTIFICATION = 'droid.session_notification',
  /**
   * A load's result, sent in the session's notification stream where the
   * session was read: every notification after it is a change to it.
   */
  SESSION_PAGE = 'droid.session_page',
  REQUEST_PERMISSION = 'droid.request_permission',
  ASK_USER = 'droid.ask_user',
  PICK_OPTIONS = 'droid.pick_options',
  /**
   * Droid reads no further requests. Its client counts it as disconnected
   * from then on, even while the transport stays open.
   */
  DISCONNECT = 'droid.disconnect',
}

/**
 * Where a session title update came from. Carried on the title notification so
 * a consumer can tell the instant fallback title, derived from the first user
 * message, apart from the model-written one that replaces it moments later.
 */
export enum SessionTitleUpdateType {
  LlmGenerated = 'llm_generated',
  FirstUserMessage = 'first_user_message',
  ManualRename = 'manual_rename',
}

// Session notification types
export enum SessionNotificationType {
  TOOL_RESULT = 'tool_result',
  TOOL_PROGRESS_UPDATE = 'tool_progress_update',
  CREATE_MESSAGE = 'create_message',
  ERROR = 'error',
  DROID_WORKING_STATE_CHANGED = 'droid_working_state_changed',
  SESSION_COMPACTED = 'session_compacted',
  /** @deprecated Loop state notifications are superseded by daemon cron events. */
  LOOP_STATE_CHANGED = 'loop_state_changed',
  PERMISSION_RESOLVED = 'permission_resolved',
  SETTINGS_UPDATED = 'settings_updated',
  SESSION_TITLE_UPDATED = 'session_title_updated',
  SESSION_WORKING_DIRECTORY_CHANGED = 'session_working_directory_changed',
  CHILD_SESSION_AVAILABLE = 'child_session_available',
  /**
   * Sent on a parent session when one of its Task children reaches a terminal
   * outcome, so a client that cannot reach the child's computer can settle it.
   */
  CHILD_SESSION_SETTLED = 'child_session_settled',
  /**
   * A spec was approved into a new session the client asked to start itself;
   * carries the new session ID and the prompt that starts its implementation.
   */
  SPEC_HANDOFF_SESSION_CREATED = 'spec_handoff_session_created',
  MCP_STATUS_CHANGED = 'mcp_status_changed',
  ASSISTANT_TEXT_DELTA = 'assistant_text_delta',
  ASSISTANT_TEXT_COMPLETE = 'assistant_text_complete',
  ASSISTANT_MESSAGE_RETRACTED = 'assistant_message_retracted',
  STRUCTURED_OUTPUT = 'structured_output',
  THINKING_TEXT_DELTA = 'thinking_text_delta',
  THINKING_TEXT_COMPLETE = 'thinking_text_complete',
  SESSION_TOKEN_USAGE_CHANGED = 'session_token_usage_changed',
  AGENT_TURN_COMPLETED = 'agent_turn_completed',
  MISSION_STATE_CHANGED = 'mission_state_changed',
  MISSION_FEATURES_CHANGED = 'mission_features_changed',
  MISSION_PROGRESS_ENTRY = 'mission_progress_entry',
  MISSION_HEARTBEAT = 'mission_heartbeat',
  MISSION_WORKER_STARTED = 'mission_worker_started',
  MISSION_WORKER_COMPLETED = 'mission_worker_completed',
  MCP_AUTH_REQUIRED = 'mcp_auth_required',
  MCP_AUTH_COMPLETED = 'mcp_auth_completed',
  HOOK_EXECUTION_STARTED = 'hook_execution_started',
  HOOK_EXECUTION_COMPLETED = 'hook_execution_completed',
  TOOL_CALL = 'tool_call',
  QUEUED_MESSAGES_DISCARDED = 'queued_messages_discarded',
  LLM_RETRY = 'llm_retry',
  /**
   * Keep-alive that Execute, Task and TaskOutput send about every 30 seconds
   * while their call runs, whether or not it streams output; a call waiting
   * on a person may send none. A background Execute keeps sending it after its
   * call returns, marked `detached` unless the session's turn is held waiting
   * on that command, and detached ones stop after a time limit. No other tool
   * sends it, and a client may ignore it.
   * The daemon refreshes the session's inactivity timeout on it and passes it
   * only to that session's listeners, never to daemon-wide ones.
   */
  TOOL_EXECUTION_HEARTBEAT = 'tool_execution_heartbeat',
  TOOL_EXECUTION_PHASE_CHANGED = 'tool_execution_phase_changed',
  QUEUED_MESSAGE_HANDED_BACK = 'queued_message_handed_back',
  ASK_USER_RESOLVED = 'ask_user_resolved',
  /**
   * Full snapshot of the background processes the session is tracking, sent
   * whenever that set changes.
   */
  BACKGROUND_PROCESSES_CHANGED = 'background_processes_changed',
  /**
   * The oracle's rows for a Script changed: its text grew while streaming, or
   * the run on the complete text finished. Clients render the rows as the
   * Script's preview and never parse the program themselves.
   */
  SCRIPT_ORACLE_CHANGED = 'script_oracle_changed',
  /**
   * Every user prompt waiting in the session's queue, in order, sent to all
   * of the session's clients whenever that queue changes.
   */
  QUEUED_MESSAGES_CHANGED = 'queued_messages_changed',
  /**
   * Every frame addressed to one `add_user_message` request has been sent.
   * The session's working state has its own frame and can follow.
   */
  USER_MESSAGE_SETTLED = 'user_message_settled',
  /**
   * One message's reactions after a person added or took one back, sent to
   * all of the session's clients.
   */
  MESSAGE_REACTIONS_CHANGED = 'message_reactions_changed',
  /**
   * Every doc the session's agent asked the human to look at that is still
   * waiting to be opened or dismissed, sent whenever that list changes.
   */
  ATTENTION_REQUESTS_CHANGED = 'attention_requests_changed',
}

/**
 * Lifecycle status of a Task-spawned subagent invocation. Mirrored by the CLI's
 * durable invocation ledger and ferried to the client in the subagent
 * invocation summary so the Task renderer can reflect terminal vs in-flight runs.
 */
export enum TaskInvocationStatus {
  Pending = 'pending',
  Running = 'running',
  Completed = 'completed',
  Failed = 'failed',
  Cancelled = 'cancelled',
}

/**
 * Coarse classification of why an LLM request is being retried, used to
 * surface a short human-readable retry notice in host UIs (e.g. the CLI
 * spinner banner). Intentionally lossy: hosts only need a one-word hint,
 * detailed diagnostics stay in error-handling telemetry.
 */
export enum LlmRetryReason {
  Overloaded = 'overloaded',
  RateLimited = 'rate_limited',
  Timeout = 'timeout',
  Network = 'network',
  EmptyResponse = 'empty_response',
  Unknown = 'unknown',
}

/**
 * What ended an agent turn. Orchestrators may use this fact to choose their
 * own retry policy. A `ProcessExit` carries an `AgentTurnStopReason` when
 * its process recorded why it stopped the turn.
 */
export enum AgentTurnCompletionReason {
  Completed = 'completed',
  Cancelled = 'cancelled',
  PermissionRejected = 'permission_rejected',
  Error = 'error',
  ProcessExit = 'process_exit',
  SpecHandoff = 'spec_handoff',
  StructuredOutputMissing = 'structured_output_missing',
  StructuredOutputInvalid = 'structured_output_invalid',
  StructuredOutputSchemaInvalid = 'structured_output_schema_invalid',
  ModelUsageExhausted = 'model_usage_exhausted',
  ModelAuthenticationFailed = 'model_authentication_failed',
  ModelRequestRejected = 'model_request_rejected',
  ModelProviderUnreachable = 'model_provider_unreachable',
  ModelProviderUnavailable = 'model_provider_unavailable',
  /**
   * The provider rate limited the request (HTTP 429). Split from
   * ModelProviderUnavailable so throttling is distinguishable from provider
   * outages in automation run records and downstream metrics.
   */
  ModelRateLimited = 'model_rate_limited',
  PromptRejected = 'prompt_rejected',
  CompletionPersistenceFailed = 'completion_persistence_failed',
  /**
   * The turn needed an answer from a client (a tool permission prompt or an
   * AskUser question) on a transport that has no client to answer it — today,
   * one-shot `droid exec --output-format stream-jsonrpc`, whose stdin carries
   * no JSON-RPC peer. Distinct from PermissionRejected, which records a real
   * approver saying no.
   */
  NoApproverAvailable = 'no_approver_available',
  /**
   * The host running the session ran out of a resource the turn needed (disk
   * space or quota, memory, a process limit). Retrying on the same host fails
   * again until the resource is freed.
   */
  HostResourcesExhausted = 'host_resources_exhausted',
}

/** Which usage limit stopped a `ModelUsageExhausted` turn. */
export enum AgentTurnUsageLimit {
  WorkstreamBudget = 'workstream_budget',
  /** Only set for a positively identified managed Factory usage limit. */
  Account = 'account',
}

/**
 * Why a `ProcessExit` turn's own process stopped it. Absent when the process
 * ended without recording how its turn ended.
 */
export enum AgentTurnStopReason {
  /**
   * The turn's own process shut down before the turn ended: its input closed,
   * it got a signal, or its exit began before the turn could finish.
   */
  Exit = 'exit',
}

export enum StructuredOutputErrorCode {
  MissingStructuredOutput = 'missing_structured_output',
  InvalidStructuredOutput = 'invalid_structured_output',
  InvalidSchema = 'invalid_schema',
  SchemaValidationFailed = 'schema_validation_failed',
}

export enum McpAuthOutcome {
  Success = 'success',
  Cancelled = 'cancelled',
  Failed = 'failed',
}

// MCP server connection status
export enum McpServerStatus {
  Connecting = 'connecting',
  Connected = 'connected',
  Disconnected = 'disconnected',
  Failed = 'failed',
  Disabled = 'disabled',
}

// MCP server transport type
export enum McpServerType {
  Stdio = 'stdio',
  Http = 'http',
  Sse = 'sse',
}

// Overall MCP initialization status
export enum McpStatus {
  NotInitialized = 'not-initialized',
  Initializing = 'initializing',
  Ready = 'ready',
  NoServers = 'no-servers',
  Failed = 'failed',
}

// Error types for error notifications
export enum DroidErrorType {
  CONNECTION_ERROR = 'ConnectionError',
  PROTOCOL_ERROR = 'ProtocolError',
  SESSION_ERROR = 'SessionError',
  TIMEOUT_ERROR = 'TimeoutError',
  DROID_CLIENT_ERROR = 'DroidClientError',
  PROCESS_EXIT_ERROR = 'ProcessExitError',
  ERROR = 'Error',
}

// Droid working state (represents what the agent is currently doing)
export enum DroidWorkingState {
  Idle = 'idle',
  Thinking = 'thinking',
  Authenticating = 'authenticating',
  StreamingAssistantMessage = 'streaming_assistant_message',
  WaitingForToolConfirmation = 'waiting_for_tool_confirmation',
  ExecutingTool = 'executing_tool',
  CompactingConversation = 'compacting_conversation',
}

/**
 * Why an Idle session still displays as working. Not a DroidWorkingState: no
 * turn runs, so sending, interrupting and queuing read the session as Idle.
 */
export enum DroidIdleActivity {
  /** A background Execute wake, a Task completion or a live Script is owed. */
  AwaitingBackgroundWork = 'awaiting_background_work',
}

/** @deprecated Loop scheduling now uses daemon cron records. */
export enum DroidLoopStatus {
  Waiting = 'waiting',
  Running = 'running',
  Due = 'due',
  Stopped = 'stopped',
  Error = 'error',
}

/** @deprecated Loop scheduling now uses daemon cron records. */
export enum DroidLoopStopReason {
  UserStopped = 'user_stopped',
  ManualMessage = 'manual_message',
  Interrupted = 'interrupted',
  SessionClosed = 'session_closed',
  ProcessExited = 'process_exited',
  Error = 'error',
}

export enum ContextStatsAccuracy {
  Exact = 'exact',
  Estimated = 'estimated',
}

export enum ToolExecutionRenderStatus {
  Streaming = 'streaming',
  Pending = 'pending',
  Executing = 'executing',
  Completed = 'completed',
  Error = 'error',
}

/**
 * Objective lifecycle phase for a tool call.
 *
 * Permission is tracked separately; a permission-gated tool remains Queued
 * until its underlying executor actually starts.
 */
export enum ToolExecutionLifecyclePhase {
  StreamingInput = 'streaming_input',
  Queued = 'queued',
  Executing = 'executing',
  SettledAfterExecution = 'settled_after_execution',
  SettledWithoutExecution = 'settled_without_execution',
  SettledUnknown = 'settled_unknown',
}

// =========================
// Mission decomposition
// =========================

// Session type for mission decomposition (orchestrator manages workers)
export enum DecompSessionType {
  Orchestrator = 'orchestrator',
  Worker = 'worker',
}

/** Mission state enum (used by orchestrator mission runner). */
export enum MissionState {
  /** Mission is in planning before the run has been initialized. */
  Planning = 'planning',
  /** Idle. Waiting for user to send a message. */
  AwaitingInput = 'awaiting_input',
  /** Orchestrator is creating mission artifacts after user accepted proposal. */
  Initializing = 'initializing',
  /** Runner is active, spawning/monitoring workers. User input disabled. */
  Running = 'running',
  /** User paused execution. Resumable. */
  Paused = 'paused',
  /** Worker returned control or failed. Orchestrator acts next. */
  OrchestratorTurn = 'orchestrator_turn',
  /** All features done. Terminal state. */
  Completed = 'completed',
}

/** Feature status enum (mirrors orchestrator feature lifecycle). */
export enum FeatureStatus {
  Pending = 'pending',
  InProgress = 'in_progress',
  Completed = 'completed',
  Cancelled = 'cancelled',
}

/** Success state for feature completion. */
export enum FeatureSuccessState {
  Success = 'success',
  Partial = 'partial',
  Failure = 'failure',
}

/** Issue severity for discovered issues. */
export enum IssueSeverity {
  Blocking = 'blocking',
  NonBlocking = 'non_blocking',
  Suggestion = 'suggestion',
}

/** Dismissal item type. */
export enum DismissalType {
  DiscoveredIssue = 'discovered_issue',
  CriticalContext = 'critical_context',
  IncompleteWork = 'incomplete_work',
}

/** Progress log entry type. */
export enum ProgressLogEntryType {
  MissionAccepted = 'mission_accepted',
  MissionPaused = 'mission_paused',
  MissionResumed = 'mission_resumed',
  MissionRunStarted = 'mission_run_started',
  WorkerStarted = 'worker_started',
  WorkerSelectedFeature = 'worker_selected_feature',
  WorkerCompleted = 'worker_completed',
  WorkerFailed = 'worker_failed',
  WorkerPaused = 'worker_paused',
  HandoffItemsDismissed = 'handoff_items_dismissed',
  MilestoneValidationTriggered = 'milestone_validation_triggered',
}

/**
 * Discriminator on `WorkerFailedEntry.failureReason` so the MissionRunner can
 * distinguish failure modes that should auto-pause the mission (e.g. an
 * unrecoverable 402) from generic worker exits that should be requeued and
 * retried by the orchestrator.
 */
export enum WorkerFailureReason {
  /**
   * Worker LLM call returned 402 (Payment Required) and the in-process
   * Droid Core fallback path was ineligible (overage preference != droidCore,
   * already on Core, or no swap-eligible slot). The mission must auto-pause.
   */
  UnrecoverableUsage402 = 'unrecoverable_usage_402',
  /**
   * The worker process ended its turn (and self-exited with code 0) without
   * ever calling end_feature_run, so no handoff exists. Written by the worker
   * itself just before exit so the MissionRunner can distinguish this
   * model-behavior failure from a real process crash and prefer resuming the
   * same worker session over respawning a fresh one.
   */
  ExitedWithoutHandoff = 'worker_exited_without_handoff',
}

/**
 * Discriminator on `MissionPausedEntry.pauseReason`. Default (`undefined`)
 * means a user- or runner-initiated pause; structured values mark
 * automatically-triggered pauses so the UI/orchestrator can react.
 */
export enum MissionPauseReason {
  /** Worker hit an unrecoverable 402 — usage limit reached. */
  UnrecoverableUsage402 = 'unrecoverable_usage_402',
  /**
   * A feature exhausted its worker-attempt budget (kept failing). The mission
   * is paused so the user can review the failure; resuming grants the feature
   * a fresh attempt budget so it can run again (unless it is cancelled).
   */
  FeatureRetryLimitExceeded = 'feature_retry_limit_exceeded',
  /**
   * The implementation scope grew by at least 25 features to more than four
   * times the feature count captured when execution first began. The runner
   * pauses between workers so the orchestrator can diagnose the growth and
   * recommend whether to reduce, split, continue, or end the mission.
   */
  ScopeGrowthLimitExceeded = 'scope_growth_limit_exceeded',
}

/**
 * Color-key discriminators for the `/context` window usage breakdown. Each key
 * maps to a CSS variable in the rendering surface (CLI chalk colors or web
 * design tokens), so adding a new category requires updating both ends.
 */
export enum ContextCategoryColorKey {
  SystemPrompt = 'systemPrompt',
  SystemTools = 'systemTools',
  McpTools = 'mcpTools',
  UserInfo = 'userInfo',
  AgentsMd = 'agentsMd',
  CustomAgents = 'customAgents',
  Skills = 'skills',
  Messages = 'messages',
}

/**
 * What a `/context` map block holds; the rendering surface tints the block by
 * it. Readers drop a block whose kind they do not know.
 */
export enum ContextMapBlockKind {
  System = 'system',
  Tools = 'tools',
  Mcp = 'mcp',
  Environment = 'environment',
  Instructions = 'instructions',
  Agents = 'agents',
  Skills = 'skills',
  Summary = 'summary',
  User = 'user',
  Assistant = 'assistant',
  Thinking = 'thinking',
  ToolUse = 'toolUse',
}

/**
 * Where a `/context` map item stands relative to the session's latest
 * compaction. An item without one is in context both before and after it.
 */
export enum ContextMapItemCompaction {
  /** Folded into the summary: on the window the compaction found only. */
  Summarized = 'summarized',
  /** Arrived with or after the compaction: on the window now only. */
  Added = 'added',
}

/**
 * Lifecycle mode for a worktree session.
 *
 * - `ephemeral`: the checkout is enrolled in the `worktreeAutoDeleteLimit`
 *   budget, so the auto-delete sweep may reclaim it.
 * - `persistent`: the checkout is exempt from that budget and from the sweep,
 *   so only an explicit deletion removes it.
 *
 * Neither is acted on when the session closes. An unset lifecycle is a third
 * state -- a checkout Factory adopted rather than created -- which nothing may
 * treat as `ephemeral`.
 */
export enum WorktreeLifecycle {
  Ephemeral = 'ephemeral',
  Persistent = 'persistent',
}

/**
 * How a Desktop worktree launch uses the branch selected in the composer.
 * Omitted initialize fields retain {@link WorktreeBranchMode.Copy}.
 */
export enum WorktreeBranchMode {
  Copy = 'copy',
  Existing = 'existing',
}

/**
 * Which calls a usage object's token counts cover. Credits always cover every
 * call. Absent means the counts cover all calls.
 */
export enum TokenCountsScope {
  /** Token fields count only calls made with the org's own provider keys. */
  ByokOnly = 'byok_only',
}
