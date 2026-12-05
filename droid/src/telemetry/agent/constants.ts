import { AgentSpanAttribute } from '@/telemetry/agent/enums';

/** Instrumentation scope name for every agent-trace span. */
export const AGENT_TRACER_NAME = 'cli-agent-trace';

/** Root span of one user turn. Carries no subject. */
export const TURN_SPAN_NAME = 'droid.turn';
export const TURN_INITIALIZATION_SPAN_NAME = 'droid.turn.initialize';
export const TURN_INITIALIZATION_STEP_SPAN_PREFIX = 'droid.turn.initialize';
export const ITERATION_SPAN_NAME = 'droid.iteration';
export const MESSAGE_PREPARATION_SPAN_NAME = 'droid.message_preparation';
export const INFERENCE_REQUEST_SPAN_NAME = 'droid.inference_request';
export const TOOL_SEQUENCE_SPAN_NAME = 'droid.tool_sequence';
export const PERMISSION_WAIT_SPAN_NAME = 'droid.permission_wait';
export const ASK_USER_WAIT_SPAN_NAME = 'droid.ask_user_wait';
export const TURN_WRAP_UP_SPAN_NAME = 'droid.turn.wrap_up';

/** Prefixes completed with a bounded subject (model id / tool name). */
export const LLM_CALL_SPAN_PREFIX = 'droid.llm_call';
export const TOOL_EXECUTION_SPAN_PREFIX = 'droid.tool_execution';

/**
 * Span names carry a bounded subject (`droid.llm_call <model>`), and unlike
 * attributes they bypass every attribute allowlist, so the subject is
 * shape-checked before it enters the name: a model-authored token that does
 * not look like an identifier (a hallucinated tool "name" can be arbitrary
 * prose) is dropped from the one field no exporter filter touches. The
 * identifier itself still ships on `tool.name`/`model.id`, where the
 * allowlist decision is explicit.
 *
 * Lives here rather than beside its first caller because the GenAI mapper
 * rebuilds span names from the raw attributes on the way to the customer's
 * collector, and the raw span and its mapped form must not gate the subject
 * differently.
 */
export const SPAN_NAME_SUBJECT_REGEX = /^[\w./:$-]{1,128}$/;

/**
 * Stamped on `tool.name` in place of a name that does not look like an
 * identifier. Tool names come from the model, and the attribute is on the
 * agent-span allowlist that survives mapping failures, so a hallucinated
 * call must not ship prose to a collector.
 */
export const INVALID_TOOL_NAME = 'invalid_tool_name';

/**
 * Stamped on `tool.use_id` in place of an id that does not look like an
 * identifier. Same reasoning as {@link INVALID_TOOL_NAME}: the id is
 * model-originated and the attribute is on the agent-span allowlist.
 */
export const INVALID_TOOL_USE_ID = 'invalid_tool_use_id';

/** Head-truncation budget for a single string attribute. */
export const MAX_ATTRIBUTE_LENGTH = 32_000;
export const ATTRIBUTE_TRUNCATION_SUFFIX = '...[truncated]';

/**
 * What a refused save's `errorType` on the turn metric may name: the error
 * classes and errno codes refused saves are seen with. Any other kind is
 * recorded as `uncategorized`, so an unfamiliar error code or class name never
 * becomes a metric label value. `SessionNotAvailableForOrganizationError` is
 * the name kept for refusing a session another organization owns.
 */
export const REFUSED_SAVE_ERROR_TYPES: ReadonlySet<string> = new Set([
  'SessionMessageConflictError',
  'SessionNotAvailableForOrganizationError',
  'DiskAdmissionRefusedError',
  'FileLockTimeoutError',
  'EACCES',
  'EBUSY',
  'EIO',
  'ENFILE',
  'ENOENT',
  'ENOSPC',
]);

/**
 * Grace period between the agent going idle and the turn span closing.
 *
 * Interactive TUI sessions never emit AgentTurnCompleted, so the idle
 * transition is the only turn boundary available there. On the transports that
 * do emit it, the event lands just after idle and carries the token counts and
 * terminal reason, so the close is deferred long enough for it to win.
 */
export const TURN_IDLE_CLOSE_DELAY_MS = 5_000;

/**
 * Shared cap on the bounded per-session maps: turn sequences, open turns,
 * customer prompt ids, and the skill-report dedup set.
 *
 * Those entries have to outlive the work they describe (a session's next turn
 * numbers itself from its predecessor, for one), which rules out dropping them
 * as each unit of work finishes; the cap is what keeps a daemon that runs for
 * weeks from retaining one entry per session it ever served.
 */
export const MAX_TRACKED_SESSION_ENTRIES = 4096;

/**
 * Span attributes an agent span may carry when it leaves the process
 * unmapped — the GenAI mapper's fallback shape for a span it cannot project.
 * Everything else is dropped at export time, so a new content attribute is
 * excluded by default and reaches the organization's collector only through
 * the mapped `gen_ai.*` surface, behind its own gates. Factory tracing uses
 * a separate mirrored span whose writers never receive content attributes.
 */
export const AGENT_SPAN_ATTRIBUTE_ALLOWLIST: ReadonlySet<string> = new Set([
  AgentSpanAttribute.SpanType,
  AgentSpanAttribute.SessionId,
  AgentSpanAttribute.ModelId,
  AgentSpanAttribute.ErrorType,
  AgentSpanAttribute.TurnSequence,
  AgentSpanAttribute.TurnLlmCalls,
  AgentSpanAttribute.TurnToolCalls,
  AgentSpanAttribute.TurnKind,
  AgentSpanAttribute.TurnWallMs,
  AgentSpanAttribute.TurnActiveMs,
  AgentSpanAttribute.TurnHumanWaitMs,
  AgentSpanAttribute.TurnPermissionWaitMs,
  AgentSpanAttribute.TurnAskUserWaitMs,
  AgentSpanAttribute.TurnParentSessionId,
  AgentSpanAttribute.TokenInput,
  AgentSpanAttribute.TokenOutput,
  AgentSpanAttribute.TokenCacheRead,
  AgentSpanAttribute.TokenCacheWrite,
  AgentSpanAttribute.LlmStopReason,
  AgentSpanAttribute.LlmTtftMs,
  AgentSpanAttribute.LlmAttempt,
  AgentSpanAttribute.InferenceAttempt,
  AgentSpanAttribute.IterationIndex,
  AgentSpanAttribute.InitializationStep,
  AgentSpanAttribute.WrapUpStep,
  AgentSpanAttribute.ToolSequenceCount,
  AgentSpanAttribute.PhaseOutcome,
  AgentSpanAttribute.WaitKind,
  AgentSpanAttribute.WaitOutcome,
  AgentSpanAttribute.WaitToolCount,
  AgentSpanAttribute.ToolName,
  AgentSpanAttribute.ToolUseId,
  AgentSpanAttribute.ToolDecision,
  AgentSpanAttribute.ToolDecisionSource,
  AgentSpanAttribute.ToolBlockedMs,
  AgentSpanAttribute.ToolScriptOnlyDirectCall,
  AgentSpanAttribute.ToolInputBytes,
  AgentSpanAttribute.ToolResultBytes,
  AgentSpanAttribute.ScriptFailureCategory,
  AgentSpanAttribute.ScriptNestedToolErrorType,
  AgentSpanAttribute.ScriptInputBlocksInterleaved,
]);
