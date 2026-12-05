import z from 'zod';

import { ReasoningEffort } from '../../llm';
import { ModelMetadataSchema } from '../../models';
import { SessionArtifactsSchema } from '../../session/artifacts/schema';
import { TokenUsageSchema } from '../../session/settings/schema';
import { SessionTagSchema } from '../../session/tags/schema';
import {
  FactoryDroidMessageSchema,
  MessageAuthorSchema,
  MessageReactionSchema,
  PersistedHookResultSchema,
  ToolResultSchema,
  ToolUseSchema,
  ScriptOracleStateSchema,
} from '../../sessionV2/messages/schemas';
import {
  MissionModelSettingsSchema,
  SandboxModeSchema,
} from '../../settings/schema';
import {
  AutonomyLevel,
  AutonomyMode,
  DroidInteractionModeSchema,
  JsonRpcBaseResponseFailureSchema,
  JsonRpcBaseNotificationSchema,
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseSuccessSchema,
  readableListSchema,
  wireRole,
} from '../../shared';
import { filterInvalidArrayEntries } from '../../shared/schemas';
import { TERMINAL_TASK_INVOCATION_STATUSES } from '../constants';
import {
  AgentTurnCompletionReason,
  AgentTurnStopReason,
  AgentTurnUsageLimit,
  DroidClientMethod,
  DroidErrorType,
  DroidIdleActivity,
  DroidWorkingState,
  LlmRetryReason,
  McpAuthOutcome,
  MissionState,
  QueuePlacement,
  SessionNotificationType,
  SessionTitleUpdateType,
  SandboxOperationType,
  SandboxViolationReason,
  SandboxViolationType,
  TaskInvocationStatus,
  ToolConfirmationOutcome,
  ToolConfirmationType,
  ToolExecutionLifecyclePhase,
} from '../enums';
import { LoopStateSchema } from './loop';
import { McpServerStatusInfoSchema, McpStatusSummarySchema } from './mcp';
import {
  ProgressLogEntrySchema,
  MissionFeatureSchema,
} from './mission-decomposition';
import { ToolConfirmationListItemSchema } from './selectable-list-item';

const ToolResultNotificationSchema = ToolResultSchema.extend({
  type: z.literal(SessionNotificationType.TOOL_RESULT),
  messageId: z.string(),
});

// Schema for streaming updates from subagent tool calls
export const ToolProgressUpdateSchema = z.object({
  type: z.enum(['tool_call', 'tool_result', 'error', 'status', 'message']),
  toolName: z.string().optional(),
  status: z.string().optional(),
  details: z.string().optional(),
  text: z.string().optional(),
  error: z.string().optional(),
  timestamp: z.number().optional(),
  parameters: z.record(z.unknown()).optional(),
  valueSnippet: z.string().optional(),
  terminalId: z.string().optional(),
  fullOutput: z.string().optional(),
  /** Present when an Execute terminal finishes; null means no exit code. */
  exitCode: z.number().int().nullable().optional(),
  signal: z.string().nullable().optional(),
  /** The session ID of the spawned subagent, parsed from a system/init debug event */
  subagentSessionId: z.string().optional(),
});

const ToolProgressUpdateNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.TOOL_PROGRESS_UPDATE),
  toolUseId: z.string(),
  toolName: z.string(),
  update: ToolProgressUpdateSchema,
});

const CreateMessageNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.CREATE_MESSAGE),
  message: FactoryDroidMessageSchema,
  parentId: z.string().optional(),
  requestId: z.string().optional(),
});

const ErrorNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.ERROR),
  message: z.string(),
  errorType: z.nativeEnum(DroidErrorType),
  timestamp: z.string(),
  exitCode: z.number().int().optional(),
  /** Submission message id when this error belongs to a specific submission rather than the session's active turn. */
  turnId: z.string().optional(),
  /** True when the diagnostic describes a submission that never opened a foreground turn. */
  unstarted: z.boolean().optional().catch(undefined),
  error: z
    .object({
      name: z.string(),
      message: z.string(),
    })
    .optional(),
});

/**
 * Refines a reported working state. Old readers require a known state; this
 * detail restores the precise one: Authenticating beside Thinking, or
 * AwaitingBackgroundWork beside Idle. A reader that predates a value drops it
 * and keeps the state it came with.
 */
export const WorkingStateActivitySchema = z
  .union([
    z.literal(DroidWorkingState.Authenticating),
    z.nativeEnum(DroidIdleActivity),
  ])
  .optional()
  .catch(undefined);

const DroidWorkingStateChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.DROID_WORKING_STATE_CHANGED),
  newState: z.nativeEnum(DroidWorkingState),
  activity: WorkingStateActivitySchema,
  // Sent when the session goes idle: the background work it still waits on,
  // background commands and Script runs still running and subagent results
  // still owed, any of which wakes it later. Older workers omit it.
  backgroundWork: z.number().int().nonnegative().optional().catch(undefined),
  // True when a non-idle state is a synthetic rest pulse for a prompt that
  // never started a turn (rejected admission, discarded prompt, ambient hold),
  // emitted only so optimistic clients reset back to Idle.
  synthetic: z.boolean().optional().catch(undefined),
});

export const SessionCompactedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.SESSION_COMPACTED),
  summaryId: z.string(),
  removedCount: z.number().nonnegative(),
  /**
   * @deprecated Always null; read `hiddenThroughMessageId`. It named the first
   * row after the anchor, which a store without that row could not resolve.
   */
  visibleBoundaryMessageId: z.string().nullable(),
  /**
   * The previous LLM compaction's anchor: the screen hides it and every
   * message before it. Null when that anchor does not resolve; older workers
   * omit it.
   */
  hiddenThroughMessageId: z.string().nullable().optional(),
});

/** @deprecated Loop state notifications are superseded by daemon cron events. */
export const LoopStateChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.LOOP_STATE_CHANGED),
  loopState: LoopStateSchema,
});

const PermissionResolvedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.PERMISSION_RESOLVED),
  requestId: z.string(),
  toolUseIds: z.array(z.string()), // Array to match batched permission requests
  selectedOption: z.nativeEnum(ToolConfirmationOutcome),
  /** Who answered, when not the session's account; stamped by the daemon. */
  respondedBy: MessageAuthorSchema.optional().catch(undefined),
});

/**
 * Queued AskUser requests the session resolved once the user's answers or
 * dismissal are durable (the set's receipt or its record is written), so
 * every attached client can drop them.
 * Also sent for a still-pending request asked again under a new id, so
 * clients drop the old id, and for every PickOptions request the worker
 * stops waiting on, whatever ended it. A worker names only its own
 * session's requests, so clients drop a named request only from the
 * sending session.
 */
const AskUserResolvedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.ASK_USER_RESOLVED),
  requestIds: z.array(z.string()),
});

const SettingsUpdatedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.SETTINGS_UPDATED),
  requestId: z.string().optional(),
  settings: z.object({
    autonomyMode: z
      .nativeEnum(AutonomyMode)
      .optional()
      .catch(undefined)
      .describe('Deprecated: use interactionMode + autonomyLevel instead.'),
    interactionMode: DroidInteractionModeSchema.optional().catch(undefined),
    autonomyLevel: z.nativeEnum(AutonomyLevel).optional().catch(undefined),
    availableAutonomyLevels: z
      .array(z.nativeEnum(AutonomyLevel))
      .optional()
      .catch(undefined)
      .describe(
        'Autonomy levels the user may select under the organization managed maxAutonomyLevel policy.'
      ),
    modelId: z.string().optional(),
    reasoningEffort: z.nativeEnum(ReasoningEffort).optional().catch(undefined),
    /**
     * Concrete pick a send would dispatch to; present iff the active slot is
     * a router pseudo-model (e.g. "auto").
     */
    routedModelId: z.string().optional(),
    routedReasoningEffort: z
      .nativeEnum(ReasoningEffort)
      .optional()
      .catch(undefined),
    specModeModelId: z.string().optional(),
    specModeReasoningEffort: z
      .nativeEnum(ReasoningEffort)
      .optional()
      .catch(undefined),
    additionalToolIds: z.array(z.string()).optional(),
    enabledToolIds: z.array(z.string()).optional(),
    disabledToolIds: z.array(z.string()).optional(),
    restrictToolIds: z.array(z.string()).optional(),
    missionSettings: MissionModelSettingsSchema.optional(),
    tags: z.array(SessionTagSchema).optional(),
    compactionThresholdCheckEnabled: z.boolean().optional(),
    /** Read-only workflow state; absent on older daemons. */
    migrationActive: z.boolean().optional(),
    /**
     * The active migration's records directory on the session's machine;
     * absent while inactive and on older daemons.
     */
    migrationDirectory: z.string().optional(),
    /**
     * The orchestrator's local shared folder, as in the load response's
     * settings; sent in the update the folder's creation sends, so a client
     * that loaded the session earlier learns it. Absent otherwise.
     */
    sharedFolderPath: z.string().optional(),
    /** True while a Droid Core overage switch waits to restore Standard models; absent on older daemons. */
    hasPendingStandardRestore: z.boolean().optional().catch(undefined),
    /** Full list of artifacts the session has created so far, sent whenever it grows. */
    artifacts: SessionArtifactsSchema.optional(),
    /**
     * Full model list in the session load response's shape, sent when the
     * session's custom models change after load; absent otherwise and on
     * older CLIs.
     */
    availableModels: filterInvalidArrayEntries(ModelMetadataSchema)
      .optional()
      .catch(undefined),
    /**
     * Sent with every update while the session may use Fusion: true while
     * active, false while available but off. Absent means clients hide it.
     */
    fusion: z.boolean().optional(),
  }),
});

const SessionTitleUpdatedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.SESSION_TITLE_UPDATED),
  requestId: z.string().optional(),
  title: z.string(),
  /**
   * Absent from a CLI that predates the field, so a consumer that acts on one
   * kind of title update only must skip the update rather than assume a kind.
   */
  updateType: z.nativeEnum(SessionTitleUpdateType).optional().catch(undefined),
});

const SessionWorkingDirectoryChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.SESSION_WORKING_DIRECTORY_CHANGED),
  cwd: z.string(),
});

export const ChildSessionAvailableNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.CHILD_SESSION_AVAILABLE),
  childSessionId: z.string(),
  toolUseId: z.string().optional(),
  subagentType: z.string().optional(),
  description: z.string().optional(),
  timestamp: z.number(),
});

const terminalStatusList = [...TERMINAL_TASK_INVOCATION_STATUSES]
  .map((status) => `\`${status}\``)
  .join(', ');

export const ChildSessionSettledNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.CHILD_SESSION_SETTLED),
  childSessionId: z.string(),
  toolUseId: z.string().optional(),
  /**
   * Always terminal. A status this reader does not know still settles the
   * child, and reads as a failure rather than claiming a success it cannot
   * confirm.
   */
  status: z
    .nativeEnum(TaskInvocationStatus)
    .catch(TaskInvocationStatus.Failed)
    .transform((status) =>
      TERMINAL_TASK_INVOCATION_STATUSES.has(status)
        ? status
        : TaskInvocationStatus.Failed
    )
    .describe(`Droid sends one of ${terminalStatusList}.`),
  timestamp: z.number(),
});

const SpecHandoffSessionCreatedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.SPEC_HANDOFF_SESSION_CREATED),
  newSessionId: z.string(),
  /** The first user message that starts the implementation in the new session. */
  initialPrompt: z.string(),
  specHandoffId: z
    .string()
    .describe('The `specHandoffId` of the accepted permission result.')
    .optional(),
  timestamp: z.number(),
});

export const McpStatusChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.MCP_STATUS_CHANGED),
  servers: z.array(McpServerStatusInfoSchema),
  summary: McpStatusSummarySchema,
});

const AssistantTextDeltaNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.ASSISTANT_TEXT_DELTA),
  messageId: z.string(),
  blockIndex: z.number(),
  textDelta: z.string(),
});

const AssistantTextCompleteNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.ASSISTANT_TEXT_COMPLETE),
  messageId: z.string(),
  blockIndex: z.number(),
});

export const AssistantMessageRetractedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.ASSISTANT_MESSAGE_RETRACTED),
  messageId: z.string(),
});

const StructuredOutputNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.STRUCTURED_OUTPUT),
  messageId: z.string(),
  structuredOutput: z.record(z.unknown()).nullable(),
});

const ThinkingTextDeltaNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.THINKING_TEXT_DELTA),
  messageId: z.string(),
  blockIndex: z.number(),
  textDelta: z.string(),
});

const ThinkingTextCompleteNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.THINKING_TEXT_COMPLETE),
  messageId: z.string(),
  blockIndex: z.number(),
  durationMs: z.number().nonnegative().optional(),
});

export const SessionTokenUsageChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.SESSION_TOKEN_USAGE_CHANGED),
  sessionId: z.string(),
  tokenUsage: TokenUsageSchema,
  inclusiveTokenUsage: TokenUsageSchema.optional(),
  // Latest provider-reported usage used by the compaction meter.
  lastCallTokenUsage: TokenUsageSchema.pick({
    inputTokens: true,
    cacheReadTokens: true,
  })
    .extend({
      outputTokens: TokenUsageSchema.shape.outputTokens.optional(),
    })
    .optional(),
  // Share of the context window the latest call filled (0-1). Present
  // whenever lastCallTokenUsage is known; meters fall back to it when the
  // viewer may not see that call's token counts and they arrive as zeros.
  contextUsageRatio: z.number().min(0).optional().catch(undefined),
});

/** Notification emitted after an agent turn reaches a terminal reason. */
export const AgentTurnCompletedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.AGENT_TURN_COMPLETED),
  reason: z.nativeEnum(AgentTurnCompletionReason),
  /** Set only beside a ProcessExit reason the turn's own process recorded. */
  stopReason: z.nativeEnum(AgentTurnStopReason).optional().catch(undefined),
  /** Set only beside ModelUsageExhausted when the limit was identified. */
  usageLimit: z.nativeEnum(AgentTurnUsageLimit).optional().catch(undefined),
  /**
   * Tool-use ids of the outer Script calls the turn's close left cancelled.
   * A Task's ledger row keeps the list and is read through this field.
   * Read entry by entry: an entry this reader cannot use is skipped. Never
   * empty: where no call is named, or none can be read, the list is left
   * out. Carried only by a session whose host reads its one turn (a Task
   * child, a delegated worker), for the caller that takes the turn's result.
   * Any other session leaves it out whatever its close cancelled.
   */
  stoppedScriptCalls: readableListSchema(z.string().min(1))
    .transform((ids) => (ids.length > 0 ? ids : undefined))
    .catch(undefined),
  /**
   * Set only beside a Completed reason: the provider reported the model's
   * last response as a normal stop, that response called no tool, every Stop
   * hook let the turn end, and no stop was requested. An ending that also
   * reports Completed (a no-output cutoff, a tool that ends the turn, a
   * truncated or filtered response) leaves it out.
   */
  naturalStop: z.literal(true).optional().catch(undefined),
  turnId: z.string().optional(),
  /**
   * True when this completion settles a submission that never opened a
   * foreground turn (for example, a queued prompt failed during shutdown or
   * rejected before the agent loop started). Clients settle only that
   * submission without closing an unrelated active foreground turn.
   */
  unstarted: z.boolean().optional().catch(undefined),
  /**
   * The session this turn's approved spec was implemented in, sent with the
   * reason `spec_handoff` once the agent has run it there. Left out when a
   * client starts that session, which `spec_handoff_session_created` names.
   */
  newSessionId: z.string().optional(),
  /**
   * Inclusive of any subagent sessions this turn delegated to. The
   * `child*` fields carry that contribution on its own, so a consumer can
   * recover the session's own spend by subtracting them.
   */
  tokenUsage: TokenUsageSchema,
  cumulativeTokenUsage: TokenUsageSchema.optional(),
  childTokenUsage: TokenUsageSchema.optional(),
  cumulativeChildTokenUsage: TokenUsageSchema.optional(),
  /**
   * Wall-clock time this turn was open, including any stretch spent blocked on
   * a client answering a permission prompt or an AskUser question. Unlike the
   * token fields this is not cumulative across the session, and it covers only
   * this session: a delegated subagent's clock runs concurrently with its
   * parent's, so the two cannot be summed.
   */
  durationMs: z.number().nonnegative().optional(),
  /**
   * Assistant messages this turn's loop saved to the transcript, exec's
   * insufficient-permission notice included. A saved `StructuredOutput`
   * tool-call message counts even if the tool rejects its arguments; rejected
   * final-message structured-output attempts are not saved and do not count.
   * Also not counted: messages dropped, retracted, or never saved, tool
   * results, a Script's nested calls, rows a client submitted, compaction
   * summaries, and subagent messages. Zero when the turn ended without saving
   * an assistant message (for example a refused prompt, an error before the
   * loop, or only rejected final-message structured-output attempts). Scoped
   * to this turn, unlike exec's `num_turns`, which totals the session. A run
   * resumed after a crash counts only what the resumed run saved. Absent when
   * the CLI that ran the turn predates this field, and on a completion its
   * host forces as the process exits, before the turn published its own: that
   * turn was cut short, so it claims no count, even if its loop had finished.
   */
  turnAssistantMessageCount: z.number().int().nonnegative().optional(),
});

// Mission notification schemas
export const MissionStateChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.MISSION_STATE_CHANGED),
  state: z.nativeEnum(MissionState),
  updatedAt: z.string().optional(),
});

export const MissionFeaturesChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.MISSION_FEATURES_CHANGED),
  features: z.array(MissionFeatureSchema),
});

export const MissionProgressEntryNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.MISSION_PROGRESS_ENTRY),
  progressLog: z.array(ProgressLogEntrySchema),
});

export const MissionHeartbeatNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.MISSION_HEARTBEAT),
  timestamp: z.string(),
});

export const MissionWorkerStartedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.MISSION_WORKER_STARTED),
  workerSessionId: z.string(),
});

export const MissionWorkerCompletedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.MISSION_WORKER_COMPLETED),
  workerSessionId: z.string(),
  exitCode: z.number(),
});

const McpAuthRequiredNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.MCP_AUTH_REQUIRED),
  serverName: z.string(),
  authUrl: z.string(),
  message: z.string(),
  state: z.string(),
});

const McpAuthCompletedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.MCP_AUTH_COMPLETED),
  serverName: z.string(),
  outcome: z.nativeEnum(McpAuthOutcome),
  message: z.string(),
});

export const HookCommandSchema = z.object({
  command: z.string(),
  timeout: z.number().optional(),
});

export const HookResultSchema = PersistedHookResultSchema.extend({
  command: z.string().optional(),
  timeout: z.number().optional(),
});

export const DroidHookEventSchema = z.enum([
  'PreToolUse',
  'PostToolUse',
  'Notification',
  'UserPromptSubmit',
  'Stop',
  'SubagentStop',
  'PreCompact',
  'SessionStart',
  'SessionEnd',
]);

/**
 * The event-specific part of a hook's stdout JSON, nested under
 * `hookSpecificOutput`: a PreToolUse permission decision and input rewrite,
 * or context for the model. Validate a whole hook stdout with
 * {@link DroidHookOutputSchema}, which embeds this; use this schema alone only
 * to describe or build that nested object.
 */
export const DroidHookSpecificOutputSchema = z
  .object({
    hookEventName: DroidHookEventSchema.optional(),
    permissionDecision: z.enum(['allow', 'deny', 'ask']).optional(),
    permissionDecisionReason: z.string().optional(),
    additionalContext: z.string().optional(),
    updatedInput: z.record(z.unknown()).optional(),
  })
  .passthrough();

/**
 * The JSON a hook command prints on stdout to steer the session. Validated
 * like a request, so its enums stay closed: output that fails the schema is
 * never applied as a decision.
 */
export const DroidHookOutputSchema = wireRole(
  z
    .object({
      continue: z.boolean().optional(),
      stopReason: z.string().optional(),
      suppressOutput: z.boolean().optional(),
      systemMessage: z.string().optional(),
      decision: z.enum(['block', 'approve']).optional(),
      reason: z.string().optional(),
      hookSpecificOutput: DroidHookSpecificOutputSchema.optional(),
    })
    .passthrough(),
  'write'
);

const ToolCallNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.TOOL_CALL),
  toolUse: ToolUseSchema,
});

const QueuedMessagesDiscardedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.QUEUED_MESSAGES_DISCARDED),
  // Stop's drain. `messages` are the steering prompts it hands back, in queue
  // order with their own text; `drainedRequestIds` are every request it took
  // out of the daemon queue, those included, so a client pauses exactly the
  // end-of-loop prompts the daemon no longer holds. Older daemons send
  // neither: `text` is the handed-back texts joined with '\n' and `requestId`
  // names a lone prompt. `text` stays for older clients. A malformed list
  // reads as missing so the notice still applies as an older daemon's would.
  // An empty `drainedRequestIds` marks the copy of a single hand-back sent
  // for clients that predate queued_message_handed_back; newer clients skip
  // it.
  messages: z
    .array(z.object({ requestId: z.string().optional(), text: z.string() }))
    .optional()
    .catch(undefined),
  drainedRequestIds: z.array(z.string()).optional().catch(undefined),
  text: z.string(),
  requestId: z.string().optional(),
});

/**
 * The daemon handed one queued prompt back unsent on its own (attachments it
 * could not prepare, a hook veto, a failed completed-turn replay). The turn
 * and the rest of the queue keep running. Older clients drop the unknown
 * type and restore the prompt from the queued_messages_discarded copy sent
 * with it.
 */
const QueuedMessageHandedBackNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.QUEUED_MESSAGE_HANDED_BACK),
  requestId: z.string(),
  text: z.string(),
  /**
   * Why the daemon will not run the prompt, for the client to show beside the
   * text it restores. Absent when the daemon has no reason to give.
   */
  message: z.string().optional(),
});
/**
 * Nothing more is owed to one `add_user_message` request: every frame
 * addressed to it came before this one. A worker sends it for a request that
 * ends with no `agent_turn_completed` naming its turn: a resend that the
 * stored prompt of a finished turn confirmed, which no turn follows; a
 * queued prompt deleted before it ran, whose copy every client drops; and a
 * prompt a running turn took in, right after that turn's completion, whose
 * reason is the one stored for the prompt.
 */
const UserMessageSettledNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.USER_MESSAGE_SETTLED),
  requestId: z.string(),
  /** The message id the request named, as `agent_turn_completed` names it. */
  turnId: z.string(),
});
/**
 * Keep-alive notification that Execute, Task and TaskOutput emit while their
 * call runs, whether or not it streams output, and that a background Execute
 * keeps emitting after its call returns (see `detached`). The daemon refreshes
 * the session inactivity timeout on it and forwards it to that session's
 * listeners only (so a parent watching a subagent sees it is still alive),
 * never to daemon-wide listeners.
 */
const ToolExecutionHeartbeatNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.TOOL_EXECUTION_HEARTBEAT),
  toolUseId: z.string(),
  toolName: z.string(),
  /**
   * Set when the heartbeat comes from a background command whose tool call
   * already returned and whose session turn is not waiting on it: it proves
   * the command is alive, not that the session's turn is progressing. Older
   * CLIs never send it.
   */
  detached: z.boolean().optional(),
});

const ToolExecutionPhaseChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.TOOL_EXECUTION_PHASE_CHANGED),
  toolUseId: z.string(),
  toolName: z.string(),
  phase: z.nativeEnum(ToolExecutionLifecyclePhase),
});

const ScriptOracleChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.SCRIPT_ORACLE_CHANGED),
  scriptToolUseId: z.string(),
  oracle: ScriptOracleStateSchema,
});

/**
 * Emitted when an LLM request fails with a retryable error and a backoff retry
 * is scheduled. Surfaces otherwise-silent retries so a session in backoff does
 * not look like a hang. Carries only the attempt count and a coarse failure
 * classification (no request/response content) to remain CMEK-safe.
 */
const LlmRetryNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.LLM_RETRY),
  attempt: z.number(),
  // A reason this reader does not know still delivers the retry, as unknown.
  reason: z.nativeEnum(LlmRetryReason).catch(LlmRetryReason.Unknown),
});

export const HookExecutionStartedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.HOOK_EXECUTION_STARTED),
  hookId: z.string(),
  hookEventName: z.string(),
  hookMatcher: z.string().optional(),
  hookCommands: z.array(HookCommandSchema),
  hookToolCallId: z.string().optional(),
  hookParentId: z.string().optional(),
  hookOrder: z.number().optional(),
  hiddenFromUserViews: z.boolean().optional(),
  isParallelExecution: z.boolean().optional(),
  parallelGroupId: z.string().optional(),
});

const HookExecutionCompletedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.HOOK_EXECUTION_COMPLETED),
  hookId: z.string(),
  hookEventName: DroidHookEventSchema.optional().catch(undefined),
  hookMatcher: z.string().optional(),
  hookToolCallId: z.string().optional(),
  hookParentId: z.string().optional(),
  hookOrder: z.number().optional(),
  hookPreventedAction: z.boolean().optional(),
  hiddenFromUserViews: z.boolean().optional(),
  hookStatus: z.enum(['completed', 'error']),
  hookResults: z.array(HookResultSchema).optional(),
});

/**
 * A background process a session started (a fire-and-forget Execute, or a
 * Script run that outlived its call, under its worker's `pid`) that is
 * still running on the machine hosting the session. `pid` and `outputFile`
 * refer to that machine, which may not be the client's.
 */
const SessionBackgroundProcessSchema = z.object({
  /** Stable identifier: the starting tool call ID when known. */
  id: z.string(),
  pid: z.number(),
  command: z.string(),
  startedAtMs: z.number(),
  toolUseId: z.string().optional(),
  outputFile: z.string().optional(),
});

/**
 * Every background process the session is tracking, as of `capturedAtMs` on
 * the session host's clock.
 */
export const SessionBackgroundProcessesSnapshotSchema = z.object({
  capturedAtMs: z.number(),
  processes: z.array(SessionBackgroundProcessSchema),
});

const BackgroundProcessesChangedNotificationSchema =
  SessionBackgroundProcessesSnapshotSchema.extend({
    type: z.literal(SessionNotificationType.BACKGROUND_PROCESSES_CHANGED),
  });

/**
 * One user prompt waiting in a session's queue. `author` is the person who
 * sent it, set by the daemon from the sender's verified identity; it is absent
 * for prompts sent by the session's own account. Attachments are counted, not
 * sent.
 */
const QueuedMessageSnapshotItemSchema = z.object({
  requestId: z.string(),
  queuePlacement: z.nativeEnum(QueuePlacement),
  author: MessageAuthorSchema.optional().catch(undefined),
  text: z.string(),
  imageCount: z.number(),
  fileCount: z.number(),
});

/**
 * Every user prompt waiting in the session's queue, in the order the session
 * takes them, so every member of a shared session sees the same queue.
 * Prompts from peer mission sessions and messages that start no turn are left
 * out.
 */
export const QueuedMessagesSnapshotSchema = filterInvalidArrayEntries(
  QueuedMessageSnapshotItemSchema
);

/** Sent after every change to the session's queue. Older daemons never send it. */
const QueuedMessagesChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.QUEUED_MESSAGES_CHANGED),
  messages: QueuedMessagesSnapshotSchema,
});

/** A doc the agent asked the human to look at, until it is opened or dismissed. */
export const AttentionRequestSchema = z.object({
  requestId: z.string().min(1),
  path: z.string().min(1),
  heading: z.object({ slug: z.string(), text: z.string() }).nullable(),
  note: z.string(),
  /** Unix epoch milliseconds. */
  requestedAt: z.number().int().nonnegative(),
});

/** The session's doc requests. An entry a reader cannot read is skipped. */
export const AttentionRequestsSnapshotSchema = readableListSchema(
  AttentionRequestSchema
);

/** Sent after every change to the session's doc requests. Older runners never send it. */
const AttentionRequestsChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.ATTENTION_REQUESTS_CHANGED),
  requests: AttentionRequestsSnapshotSchema,
});

/**
 * Every reaction a session's messages carry, in the order they were added.
 * An entry a reader cannot read is skipped.
 */
export const MessageReactionsSnapshotSchema = readableListSchema(
  MessageReactionSchema
);

/**
 * Sent after every reaction change: `reactions` replaces everything
 * `messageId` carried. Older runners never send it.
 */
const MessageReactionsChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.MESSAGE_REACTIONS_CHANGED),
  messageId: z.string(),
  reactions: MessageReactionsSnapshotSchema,
});

export const SandboxStatusSchema = z.object({
  enabled: z.boolean(),
  mode: SandboxModeSchema.optional(),
});

// eslint-disable-next-line factory/constants-file-organization
export const SessionNotificationSchemaList = [
  ToolResultNotificationSchema,
  ToolProgressUpdateNotificationSchema,
  CreateMessageNotificationSchema,
  ErrorNotificationSchema,
  DroidWorkingStateChangedNotificationSchema,
  SessionCompactedNotificationSchema,
  LoopStateChangedNotificationSchema,
  PermissionResolvedNotificationSchema,
  SettingsUpdatedNotificationSchema,
  SessionTitleUpdatedNotificationSchema,
  ChildSessionAvailableNotificationSchema,
  McpStatusChangedNotificationSchema,
  AssistantTextDeltaNotificationSchema,
  AssistantTextCompleteNotificationSchema,
  StructuredOutputNotificationSchema,
  ThinkingTextDeltaNotificationSchema,
  ThinkingTextCompleteNotificationSchema,
  SessionTokenUsageChangedNotificationSchema,
  AgentTurnCompletedNotificationSchema,
  // Mission notifications
  MissionStateChangedNotificationSchema,
  MissionFeaturesChangedNotificationSchema,
  MissionProgressEntryNotificationSchema,
  MissionHeartbeatNotificationSchema,
  MissionWorkerStartedNotificationSchema,
  MissionWorkerCompletedNotificationSchema,
  McpAuthRequiredNotificationSchema,
  McpAuthCompletedNotificationSchema,
  HookExecutionStartedNotificationSchema,
  HookExecutionCompletedNotificationSchema,
  ToolCallNotificationSchema,
  QueuedMessagesDiscardedNotificationSchema,
  ToolExecutionHeartbeatNotificationSchema,
  // Appended (not grouped with its title/settings siblings) so the positional
  // N[] aliases in droid-sdk-ext's schemas/sdk-local/schema.ts keep their
  // canonical indices.
  SessionWorkingDirectoryChangedNotificationSchema,
  LlmRetryNotificationSchema,
  ToolExecutionPhaseChangedNotificationSchema,
  AssistantMessageRetractedNotificationSchema,
  SpecHandoffSessionCreatedNotificationSchema,
  QueuedMessageHandedBackNotificationSchema,
  AskUserResolvedNotificationSchema,
  BackgroundProcessesChangedNotificationSchema,
  ChildSessionSettledNotificationSchema,
  ScriptOracleChangedNotificationSchema,
  QueuedMessagesChangedNotificationSchema,
  UserMessageSettledNotificationSchema,
  MessageReactionsChangedNotificationSchema,
  AttentionRequestsChangedNotificationSchema,
] as const;

const SessionNotificationParamsSchema = z.object({
  sessionId: z.string().optional(),
  notification: z.discriminatedUnion('type', SessionNotificationSchemaList),
});

export const SessionNotificationSchema = JsonRpcBaseNotificationSchema.extend({
  method: z.literal(DroidClientMethod.SESSION_NOTIFICATION),
  params: SessionNotificationParamsSchema,
});

// Tool Confirmation Details schemas (matching TypeScript types in types.ts)
const EditToolConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.Edit),
  filePath: z.string(),
  fileName: z.string(),
  oldContent: z.string().optional(),
  newContent: z.string().optional(),
});

const ExecuteToolConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.Execute),
  fullCommand: z.string(),
  command: z.string(),
  extractedCommands: z.array(z.string()).optional(),
  impactLevel: z.string().optional(),
  riskLevelReason: z.string().optional(),
});

const CreateToolConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.Create),
  filePath: z.string(),
  fileName: z.string(),
  content: z.string(),
});

const AskUserConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.AskUser),
  questionnaire: z.string(),
  parsed: z
    .object({
      questions: z.array(
        z.object({
          index: z.number(),
          topic: z.string(),
          question: z.string(),
          options: z.array(z.string()),
          multiSelect: z.boolean().optional(),
        })
      ),
    })
    .optional(),
  parseError: z
    .object({
      message: z.string(),
      line: z.number().optional(),
    })
    .optional(),
});

const ExitSpecModeConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.ExitSpecMode),
  plan: z.string(),
  title: z.string().optional(),
  /**
   * Share of the compaction budget that approving into a new session frees,
   * as a whole percent. Older daemons omit it.
   */
  contextSavingsPercent: z.number().optional(),
  /**
   * The agent can create the new-session handoff without switching to it, for
   * a client that starts the new session itself. Older daemons omit it.
   */
  supportsClientStartedHandoff: z.boolean().optional(),
});

const RecommendMissionConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.RecommendMission),
  reason: z.string(),
});

const ProposeMissionConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.ProposeMission),
  proposal: z.string(),
  title: z.string().optional(),
});

const StartMissionRunConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.StartMissionRun),
  runningMissionCount: z.number(),
  runningMissionSessionIds: z.array(z.string()),
});

const ApplyPatchFileConfirmationSchema = z.object({
  filePath: z.string(),
  fileName: z.string(),
  operation: z.enum(['create', 'update', 'delete']),
  moveTo: z.string().optional(),
  oldContent: z.string().optional(),
  newContent: z.string().optional(),
});

const ApplyPatchToolConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.ApplyPatch),
  filePath: z.string(),
  fileName: z.string(),
  patchContent: z.string(),
  oldContent: z.string().optional(),
  newContent: z.string().optional(),
  /** Per-file breakdown for multi-file patches; top-level fields carry the first file */
  files: z.array(ApplyPatchFileConfirmationSchema).optional(),
});

const McpToolConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.McpTool),
  toolName: z.string(),
  impactLevel: z.string(),
  serverName: z.string().optional(),
  actualToolName: z.string().optional(),
});

const SandboxViolationConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.SandboxViolation),
  violatingToolName: z.string(),
  target: z.string(),
  operationType: z.nativeEnum(SandboxOperationType),
  violationType: z.nativeEnum(SandboxViolationType),
  reason: z.string(),
  violationReason: z.nativeEnum(SandboxViolationReason).optional(),
  isOrgDeny: z.boolean(),
});
const DroidShieldViolationConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.DroidShieldViolation),
  command: z.string(),
  reason: z.string(),
});

const DirectToolConfirmationDetailsSchema = z.discriminatedUnion('type', [
  EditToolConfirmationDetailsSchema,
  ExecuteToolConfirmationDetailsSchema,
  CreateToolConfirmationDetailsSchema,
  AskUserConfirmationDetailsSchema,
  ExitSpecModeConfirmationDetailsSchema,
  ProposeMissionConfirmationDetailsSchema,
  StartMissionRunConfirmationDetailsSchema,
  ApplyPatchToolConfirmationDetailsSchema,
  McpToolConfirmationDetailsSchema,
  SandboxViolationConfirmationDetailsSchema,
  DroidShieldViolationConfirmationDetailsSchema,
  RecommendMissionConfirmationDetailsSchema,
]);

const ScriptToolConfirmationCallSchema = z.object({
  toolName: z.string(),
  line: z.number(),
  column: z.number(),
  toolInput: z.record(z.unknown()),
  confirmation: DirectToolConfirmationDetailsSchema,
  /** @deprecated No CLI sends it; kept so older clients still parse. */
  alwaysAsk: z.boolean().optional(),
});

const ScriptToolConfirmationDetailsSchema = z.object({
  type: z.literal(ToolConfirmationType.Script),
  impactLevel: z.string(),
  calls: z.array(ScriptToolConfirmationCallSchema),
});

export const ToolConfirmationDetailsSchema = z.discriminatedUnion('type', [
  ...DirectToolConfirmationDetailsSchema.options,
  ScriptToolConfirmationDetailsSchema,
]);

export const ToolConfirmationInfoSchema = z.object({
  toolUse: ToolUseSchema,
  confirmationType: z.nativeEnum(ToolConfirmationType),
  details: ToolConfirmationDetailsSchema,
});

export const RequestPermissionRequestParamsSchema = z.object({
  toolUses: z.array(ToolConfirmationInfoSchema),
  options: z.array(ToolConfirmationListItemSchema),
  associatedSessionIds: z.array(z.string()).optional(),
  /**
   * The session whose agent asked for these tool uses, on a parent's relay
   * of that session's prompt. A session's own request carries none.
   */
  workerSessionId: z.string().optional(),
});

export const RequestPermissionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidClientMethod.REQUEST_PERMISSION),
  params: RequestPermissionRequestParamsSchema,
});

// ============================================================
// Ask User (multi-question user input)
// ============================================================

export const AskUserQuestionSchema = z.object({
  index: z.number(), // 1-based
  topic: z.string(),
  question: z.string(),
  options: z.array(z.string()),
  /**
   * What choosing each option means, index-aligned with `options`. Clients
   * without description rendering show the labels alone.
   */
  optionDescriptions: z.array(z.string()).optional(),
  /** If true, the user can select multiple options for this question */
  multiSelect: z.boolean().optional(),
  /**
   * Why this question is asked and what the choice affects, shown under the
   * question. Clients without context rendering show the question alone.
   */
  context: z.string().optional().catch(undefined),
});

export const AskUserRequestParamsSchema = z.object({
  /** The tool call id that initiated this AskUser request */
  toolCallId: z.string(),
  questions: z.array(AskUserQuestionSchema),
  /**
   * False for a queued question set: the agent keeps working and the answers
   * are submitted later. Absent means blocking. Clients that do not know the
   * field render it as a blocking question, whose answer still delivers.
   */
  blocking: z.boolean().optional().catch(undefined),
});

export const AskUserRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidClientMethod.ASK_USER),
  params: AskUserRequestParamsSchema,
});

export const AskUserCollectedAnswerSchema = z.object({
  index: z.number(),
  question: z.string(),
  answer: z.string(),
});

export const AskUserResultSchema = z.object({
  /** If true, the user cancelled the questionnaire */
  cancelled: z.boolean().optional(),
  answers: z.array(AskUserCollectedAnswerSchema),
  /** Who answered, when not the session's account; stamped by the daemon. */
  respondedBy: MessageAuthorSchema.optional().catch(undefined),
});

export const AskUserResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: AskUserResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

/**
 * One row of a picker: a server-supplied option the user chooses from. The
 * agent never sees the row list, only the ids the user picked.
 */
export const PickOptionsRowSchema = z.object({
  id: z.string(),
  label: z.string(),
  /** Secondary text shown after the label (ids, visibility, status). */
  detail: z.string().optional(),
});

export const PickOptionsRequestParamsSchema = z.object({
  /** The tool call id that initiated this picker request */
  toolCallId: z.string(),
  /** Panel header, e.g. "Channels @Droid-Dev has joined". */
  title: z.string(),
  /** Recovery hint shown under the title, e.g. how to invite the bot. */
  hint: z.string().optional(),
  /** Shown instead of the list when `rows` is empty. */
  emptyText: z.string().optional(),
  rows: z.array(PickOptionsRowSchema),
  multi: z.boolean(),
  preselectedIds: z.array(z.string()),
  /** Substring filter the picker should start with. */
  initialSearch: z.string().optional(),
});

export const PickOptionsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidClientMethod.PICK_OPTIONS),
  params: PickOptionsRequestParamsSchema,
});

export const PickOptionsResultSchema = z.object({
  /** If true, the user cancelled the picker */
  cancelled: z.boolean().optional(),
  selectedIds: z.array(z.string()),
  /**
   * If true, the user asked for fresh rows; the caller re-fetches and issues
   * a new request for the same tool call instead of treating this as a pick.
   */
  refresh: z.boolean().optional(),
});

export const PickOptionsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: PickOptionsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const RequestPermissionResultSchema = z
  .object({
    selectedOption: z.nativeEnum(ToolConfirmationOutcome),
    comment: z.string().optional(),
    editedSpecContent: z
      .string()
      .describe(
        `Required when \`selectedOption\` is \`${ToolConfirmationOutcome.ProceedEdit}\`.`
      )
      .optional(),
    clientStartsHandoffSession: z
      .boolean()
      .describe(
        'Set it with a `proceed_new_session*` option to start the new session yourself: Droid creates the session without switching to it and sends `spec_handoff_session_created` with its ID and first prompt, instead of starting the implementation in place. A Droid that predates the field ignores it and starts in place.'
      )
      .optional(),
    specHandoffId: z
      .string()
      .describe(
        'Droid echoes it on `spec_handoff_session_created`, so that when several clients answer the same permission request, only the one whose answer was accepted starts the new session.'
      )
      .optional(),
    /** Who answered, when not the session's account; stamped by the daemon. */
    respondedBy: MessageAuthorSchema.optional().catch(undefined),
  })
  .superRefine((value, ctx) => {
    if (
      value.selectedOption === ToolConfirmationOutcome.ProceedEdit &&
      typeof value.editedSpecContent !== 'string'
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'editedSpecContent is required when selectedOption is proceed_edit',
        path: ['editedSpecContent'],
      });
    }
  });

export const RequestPermissionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: RequestPermissionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

/**
 * Sent by a droid that stops reading requests before its transport closes,
 * such as a delegated session's droid exiting after its final turn, so its
 * client routes the next request to a new droid instead of to this one.
 */
export const DisconnectNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DroidClientMethod.DISCONNECT),
    params: z.object({}),
  });

export const CliRequestOrNotificationSchema = z.discriminatedUnion('method', [
  SessionNotificationSchema,
  RequestPermissionRequestSchema,
  AskUserRequestSchema,
  PickOptionsRequestSchema,
  DisconnectNotificationSchema,
]);
