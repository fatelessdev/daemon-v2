/**
 * Value spaces for the CLI agent trace (droid.turn / droid.llm_call /
 * droid.tool_execution spans).
 */

/** Discriminator carried by every agent-trace span on `span.type`. */
export enum AgentSpanType {
  Turn = 'turn',
  TurnInitialization = 'turn_initialization',
  TurnInitializationStep = 'turn_initialization_step',
  Iteration = 'iteration',
  MessagePreparation = 'message_preparation',
  LlmCall = 'llm_call',
  InferenceRequest = 'inference_request',
  ToolSequence = 'tool_sequence',
  ToolExecution = 'tool_execution',
  HumanWait = 'human_wait',
  TurnWrapUp = 'turn_wrap_up',
  TurnWrapUpStep = 'turn_wrap_up_step',
}

/** Bounded steps on the serial path from accepting a turn to its first iteration. */
export enum AgentInitializationStep {
  Summary = 'summary',
  ToolCatalog = 'tool_catalog',
  McpAuth = 'mcp_auth',
  Skills = 'skills',
  SubagentCatalog = 'subagent_catalog',
  SystemInfo = 'system_info',
  FileChanges = 'file_changes',
  TaggedPaths = 'tagged_paths',
  BillingLimits = 'billing_limits',
  RouterPriming = 'router_priming',
  SystemPrompt = 'system_prompt',
}

/** Bounded work performed after the last iteration of a turn. */
export enum AgentWrapUpStep {
  InterruptNotice = 'interrupt_notice',
  StopHooks = 'stop_hooks',
  NotificationStart = 'notification_start',
  QueueDrain = 'queue_drain',
  Continuation = 'continuation',
  Idle = 'idle',
  MissionCompletion = 'mission_completion',
}

export enum AgentTurnKind {
  User = 'user',
  Resume = 'resume',
}

/**
 * Bounded waits a turn owner runs between accepting a turn and starting it,
 * each the exact existing await it names. A value is both the `phase` label
 * on its `pre_turn_step_duration_ms` sample and the
 * `factory.cli.pre_turn.step` attribute on its `cli.pre_turn_wait` span.
 */
export enum PreTurnStep {
  /** Org-policy hydration join, including the cloud session-defaults wait. */
  OrgPolicyJoin = 'org_policy_join',
  /** That join's bounded wait on the cloud session defaults pull. */
  CloudDefaults = 'cloud_defaults',
  /** That join's bounded wait on the first user servers (cloud) list. */
  UserCloudMcpServers = 'user_cloud_mcp_servers',
  /** The exec runner's complete MCP readiness gate before the agent loop. */
  McpReadiness = 'mcp_readiness',
  /** First automation turn joining the hosting daemon's configuration Pull. */
  ConfigPull = 'config_pull',
  /** Refreshing worker settings and instructions within the config wait's budget. */
  ConfigRefresh = 'config_refresh',
  PromptSubmitHooks = 'prompt_submit_hooks',
  /** Image compression and file-attachment processing. */
  Attachments = 'attachments',
  /** A mission agent reading and taking up its mission's agent model settings. */
  MissionAgentSettings = 'mission_agent_settings',
  FeatureFlags = 'feature_flags',
}

/**
 * How a pre-turn step that may proceed on last-known data settled, the one
 * outcome vocabulary of its sample and its span. A step without a degraded
 * path carries no outcome.
 */
export enum PreTurnStepOutcome {
  /** The step settled on authoritative data: a fresh remote answer, or none owed. */
  Released = 'released',
  /**
   * The step settled on a cached snapshot while its refresh is still in
   * flight; the turn proceeded, and a later failure of that refresh is
   * attributed to the next turn.
   */
  Cached = 'cached',
  /** A bounded wait inside the step hit its cap; the turn proceeded. */
  TimedOut = 'timed_out',
  /** The step settled without authoritative data; the turn proceeded. */
  Degraded = 'degraded',
  /**
   * An interrupt, shutdown, or session switch ended the step before it
   * settled, so the turn proceeded on nothing it produced. The sample records
   * its duration without an outcome; the span records `cancelled`.
   */
  Cancelled = 'cancelled',
}

export enum AgentWaitKind {
  Permission = 'permission',
  AskUser = 'ask_user',
}

export enum AgentPhaseOutcome {
  Success = 'success',
  Cancelled = 'cancelled',
  Error = 'error',
}

/**
 * The agent-loop exit that ended a turn, as `turnEnding` on the turn's
 * record. Several of these report `completed`; the value tells them apart
 * and judges none of them.
 */
export enum AgentTurnEnding {
  /** The model answered with visible text and called no tools. */
  Finished = 'finished',
  /** The provider closed the turn with an empty assistant message. */
  ProviderClosedEmpty = 'provider_closed_empty',
  /** An empty response after the todo-completion reminder. */
  EmptyAfterTodoReminder = 'empty_after_todo_reminder',
  /** No reply to the follow-up a settled tool catalog earned. */
  CatalogFollowUpSilent = 'catalog_follow_up_silent',
  /** No reply to a watch-note wake when the update needed no report. */
  WatchNoteSilent = 'watch_note_silent',
  NoOutputCap = 'no_output_cap',
  /** The no-output cap, reached by truncated responses. */
  IncompleteNoOutputCap = 'incomplete_no_output_cap',
  RepeatedIdenticalToolCalls = 'repeated_identical_tool_calls',
  /** A tool ended the turn after it ran, such as an approved spec handoff. */
  StopAfterTools = 'stop_after_tools',
  /**
   * A stop during tool execution, and also a non-interactive run ending early
   * on a cancelled tool call, which it reports as insufficient permission.
   */
  ToolCancelled = 'tool_cancelled',
  Cancelled = 'cancelled',
  /** A loop nudge was not sent because the turn had been stopped. */
  NudgeRefusedByStop = 'nudge_refused_by_stop',
  /** A loop nudge could not be saved to the transcript. */
  NudgeNotSaved = 'nudge_not_saved',
  /** The transcript refused the turn's submitted or queued message. */
  MessageNotSaved = 'message_not_saved',
  /** The transcript refused a record the turn needs, such as its reply or its tool results. */
  RecordNotSaved = 'record_not_saved',
  /** A PreToolUse or PostToolUse hook stopped the agent. */
  HookStop = 'hook_stop',
  InitFailed = 'init_failed',
  AirgapModelRefused = 'airgap_model_refused',
  PromptTooLarge = 'prompt_too_large',
  MissionAccessDenied = 'mission_access_denied',
  /** A tool-catalog wake turn whose arm had already been withdrawn. */
  CatalogWakeDropped = 'catalog_wake_dropped',
  /**
   * No exit above was recorded: no agent loop ran the turn, or its run failed
   * with an error before reaching one. A run that reached an exit and then
   * failed while wrapping up keeps that exit; the outcome names the error.
   */
  Unknown = 'unknown',
}

/** What the Stop hooks decided as the turn ended, as `stopHookDecision`. */
export enum StopHookDecision {
  /** No Stop hook stopped or continued the turn, or none ran. */
  None = 'none',
  /** A hook returned `continue: false`. */
  Stop = 'stop',
  /**
   * A hook asked to continue the turn (`decision: block` with a reason, or
   * exit code 2) and a stop dropped that continuation. A turn that did
   * continue reports the continuation run's own decision.
   */
  Block = 'block',
  /** No agent loop recorded the decision. */
  Unknown = 'unknown',
}

export enum AgentWaitLifecycleOutcome {
  Answered = 'answered',
  CancelledOrFailed = 'cancelled_or_failed',
}

/** Bounded lifecycle failures that are not provider or tool error classes. */
export enum AgentLifecycleErrorType {
  ProcessExit = 'process_exit',
  Superseded = 'superseded',
  TurnClosed = 'turn_closed',
}

/**
 * Attribute keys written by the agent trace. Keys under the `CONTENT`
 * grouping carry message/tool payloads and are deliberately absent from
 * `AGENT_SPAN_ATTRIBUTE_ALLOWLIST`, so an unmapped fallback span cannot
 * carry them; they reach the organization's own collector only through the
 * GenAI projection.
 */
export enum AgentSpanAttribute {
  SpanType = 'span.type',
  SessionId = 'session.id',
  ModelId = 'model.id',
  ErrorType = 'error.type',

  TurnSequence = 'turn.sequence',
  TurnLlmCalls = 'turn.llm_calls',
  TurnToolCalls = 'turn.tool_calls',
  TurnKind = 'turn.kind',
  TurnWallMs = 'turn.wall_ms',
  TurnActiveMs = 'turn.active_ms',
  TurnHumanWaitMs = 'turn.human_wait_ms',
  TurnPermissionWaitMs = 'turn.permission_wait_ms',
  TurnAskUserWaitMs = 'turn.ask_user_wait_ms',
  /**
   * Same key the metric pipeline stamps, so cross-signal joins carry one
   * name. On the turn span the value comes from the calling-session resolver
   * (or DROID_PARENT_SESSION_ID); the metric leg reads the env var alone.
   */
  TurnParentSessionId = 'parent_session.id',

  TokenInput = 'token.input',
  TokenOutput = 'token.output',
  TokenCacheRead = 'token.cache_read',
  TokenCacheWrite = 'token.cache_write',

  LlmStopReason = 'llm.stop_reason',
  LlmTtftMs = 'llm.ttft_ms',
  LlmAttempt = 'llm.attempt',
  InferenceAttempt = 'inference.attempt',

  IterationIndex = 'iteration.index',
  InitializationStep = 'initialization.step',
  WrapUpStep = 'wrap_up.step',
  ToolSequenceCount = 'tool_sequence.count',
  PhaseOutcome = 'phase.outcome',
  WaitKind = 'wait.kind',
  WaitOutcome = 'wait.outcome',
  WaitToolCount = 'wait.tool_count',

  ToolName = 'tool.name',
  ToolUseId = 'tool.use_id',
  ToolDecision = 'tool.decision',
  ToolDecisionSource = 'tool.decision_source',
  ToolBlockedMs = 'tool.blocked_ms',
  ToolScriptOnlyDirectCall = 'tool.script_only_direct_call',
  ToolInputBytes = 'tool.input_bytes',
  ToolResultBytes = 'tool.result_bytes',
  ScriptFailureCategory = 'script.failure.category',
  ScriptNestedToolErrorType = 'script.nested_tool.error_type',
  ScriptInputBlocksInterleaved = 'script.input_blocks.interleaved',

  // CONTENT: never allowlisted, so an unmapped fallback span cannot carry them.
  UserMessage = 'user.message',
  AssistantMessage = 'assistant.message',
  ToolInput = 'tool.input',
  ToolResult = 'tool.result',
}

/** Whether a tool call was allowed to run. A rejection is not an error. */
export enum ToolDecision {
  Approve = 'approve',
  Reject = 'reject',
}

/**
 * CLI-authored values for a tool span's `error.type`. The attribute is not
 * closed over this enum: a thrown `Error`'s own `name` flows through it
 * verbatim, and these cover the failures the CLI classifies itself.
 */
export enum ToolSpanErrorType {
  /** Fallback for a tool failure with no error class to name. */
  ToolError = 'tool_error',
  /** The sandbox refused a tool input a hook had modified. */
  SandboxDenied = 'sandbox_denied',
}

/** What produced the approve/reject decision for a tool call. */
export enum ToolDecisionSource {
  /** No confirmation was solicited (auto-approval mode, or auto-denial). */
  Auto = 'auto',
  /**
   * Settings already permitted the tool, so it was dropped from the
   * confirmation batch and no approver was asked. Stamped only where that
   * batch is built; nothing defaults to it.
   */
  Allowlist = 'allowlist',
  /** A PreToolUse hook returned allow-bypass, or denied the call. */
  Hook = 'hook',
  /**
   * The command blocklist or the execution-surface policy refused the input,
   * including when a hook is the one that wrote the refused input.
   */
  Policy = 'policy',
  /** A human answered an in-process prompt. */
  User = 'user',
  /** A remote approver (JSON-RPC/ACP client) answered. */
  Delegated = 'delegated',
}
