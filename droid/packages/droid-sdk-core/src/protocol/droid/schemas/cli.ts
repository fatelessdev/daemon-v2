import z from 'zod';

import { LoopStateSchema } from './loop';
import { McpServerStatusInfoSchema, McpStatusSummarySchema } from './mcp';
import {
  ProgressLogEntrySchema,
  MissionFeatureSchema,
} from './mission-decomposition';
import { ToolConfirmationListItemSchema } from './selectable-list-item';
import { ReasoningEffort } from '../../llm';
import { SessionArtifactsSchema } from '../../session/artifacts/schema';
import { TokenUsageSchema } from '../../session/settings/schema';
import { SessionTagSchema } from '../../session/tags/schema';
import {
  FactoryDroidMessageSchema,
  MessageAuthorSchema,
  ToolResultSchema,
  ToolUseSchema,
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
} from '../../shared';
import { validateSandboxEnvironmentTargetAliases } from '../../shared/schemas';
import {
  AgentTurnCompletionReason,
  DroidClientMethod,
  DroidErrorType,
  DroidWorkingState,
  LlmRetryReason,
  McpAuthOutcome,
  MissionState,
  SessionNotificationType,
  SessionTitleUpdateType,
  SandboxOperationType,
  SandboxViolationReason,
  SandboxViolationType,
  ToolConfirmationOutcome,
  ToolConfirmationType,
  ToolExecutionLifecyclePhase,
} from '../enums';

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
  error: z
    .object({
      name: z.string(),
      message: z.string(),
    })
    .optional(),
});

const DroidWorkingStateChangedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.DROID_WORKING_STATE_CHANGED),
  newState: z.nativeEnum(DroidWorkingState),
  // Old readers require a known newState; this detail restores the precise state.
  activity: z
    .literal(DroidWorkingState.Authenticating)
    .optional()
    .catch(undefined),
  // Sent when the session goes idle: the background work it still waits on,
  // background commands and Script runs still running and subagent results
  // still owed, any of which wakes it later. Older workers omit it.
  backgroundWork: z.number().int().nonnegative().optional().catch(undefined),
});

export const SessionCompactedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.SESSION_COMPACTED),
  summaryId: z.string(),
  removedCount: z.number().nonnegative(),
  visibleBoundaryMessageId: z.string().nullable(),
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
    /** True while a Droid Core overage switch waits to restore Standard models; absent on older daemons. */
    hasPendingStandardRestore: z.boolean().optional().catch(undefined),
    /** Full list of artifacts the session has created so far, sent whenever it grows. */
    artifacts: SessionArtifactsSchema.optional(),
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

const SpecHandoffSessionCreatedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.SPEC_HANDOFF_SESSION_CREATED),
  newSessionId: z.string(),
  /** The first user message that starts the implementation in the new session. */
  initialPrompt: z.string(),
  /** Echoes the accepted permission response's specHandoffId. */
  specHandoffId: z.string().optional(),
  timestamp: z.number(),
});

const McpStatusChangedNotificationSchema = z.object({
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
});

/** Notification emitted after an agent turn reaches a terminal reason. */
export const AgentTurnCompletedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.AGENT_TURN_COMPLETED),
  reason: z.nativeEnum(AgentTurnCompletionReason),
  turnId: z.string().optional(),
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

/**
 * One of a mission worker's own session notifications, relayed to a client
 * that asked for them (`forwardMissionWorkerNotifications`).
 */
export const MissionWorkerNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.MISSION_WORKER_NOTIFICATION),
  workerSessionId: z.string(),
  notification: z.record(z.unknown()),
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

export const HookResultSchema = z.object({
  exitCode: z.number(),
  stdout: z.string(),
  stderr: z.string(),
  command: z.string().optional(),
  timeout: z.number().optional(),
  suppressOutput: z.boolean().optional(),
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

const ToolCallNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.TOOL_CALL),
  toolUse: ToolUseSchema,
});

const QueuedMessagesDiscardedNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.QUEUED_MESSAGES_DISCARDED),
  text: z.string(),
  requestId: z.string().optional(),
});

/**
 * Keep-alive notification emitted while a long-running tool (e.g.
 * Execute/pytest) is actively running without producing new streaming
 * output. The daemon refreshes the session inactivity timeout on it and
 * forwards it to that session's listeners only (so a parent watching a
 * subagent sees it is still alive), never to daemon-wide listeners.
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

/**
 * Emitted when an LLM request fails with a retryable error and a backoff retry
 * is scheduled. Surfaces otherwise-silent retries so a session in backoff does
 * not look like a hang. Carries only the attempt count and a coarse failure
 * classification (no request/response content) to remain CMEK-safe.
 */
const LlmRetryNotificationSchema = z.object({
  type: z.literal(SessionNotificationType.LLM_RETRY),
  attempt: z.number(),
  reason: z.nativeEnum(LlmRetryReason),
});

const HookExecutionStartedNotificationSchema = z.object({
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
 * A background process a session started (a fire-and-forget Execute) that is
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
  MissionWorkerNotificationSchema,
  McpAuthRequiredNotificationSchema,
  McpAuthCompletedNotificationSchema,
  HookExecutionStartedNotificationSchema,
  HookExecutionCompletedNotificationSchema,
  ToolCallNotificationSchema,
  QueuedMessagesDiscardedNotificationSchema,
  ToolExecutionHeartbeatNotificationSchema,
  // Appended (not grouped with its title/settings siblings) so the positional
  // N[] aliases in schemas/sdk-local.ts keep their canonical indices.
  SessionWorkingDirectoryChangedNotificationSchema,
  LlmRetryNotificationSchema,
  ToolExecutionPhaseChangedNotificationSchema,
  AssistantMessageRetractedNotificationSchema,
  SpecHandoffSessionCreatedNotificationSchema,
  BackgroundProcessesChangedNotificationSchema,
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
});

export const RequestPermissionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidClientMethod.REQUEST_PERMISSION),
  params: RequestPermissionRequestParamsSchema,
});

// ============================================================
// Ask User (multi-question user input)
// ============================================================

/**
 * Editable creation proposal carried by AskUser. Selected identities are
 * configuration requests, not delegation grants or permission to impersonate.
 */
export const SoftwareFactoryWorkstreamProposalSchema = z
  .object({
    requestId: z.string().uuid(),
    sessionId: z.string().trim().min(1).max(128),
    title: z.string().trim().min(1).max(500),
    goal: z.string().trim().min(1).max(5000),
    driUserId: z.string().trim().min(1).max(128),
    owningTeamId: z.string().trim().min(1).max(128).optional(),
    serviceAccountId: z.string().trim().min(1).max(128).optional(),
    machineId: z.string().trim().min(1).max(128).optional(),
    executionTemplateId: z.string().trim().min(1).max(128).optional(),
    environmentId: z.string().trim().min(1).max(128).optional(),
    repos: z.array(z.string().trim().min(1).max(300)).max(100),
    connectors: z.array(z.string().trim().min(1).max(128)).max(100),
  })
  .strip()
  .superRefine((proposal, ctx) => {
    const target = validateSandboxEnvironmentTargetAliases(proposal, ctx);
    if (target === undefined) return;
    if (Boolean(target.machineId) === Boolean(target.environmentId)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Select one computer or Factory Environment',
        path: ['machineId'],
      });
    }
  });

export const AskUserQuestionSchema = z.object({
  index: z.number(), // 1-based
  topic: z.string(),
  question: z.string(),
  options: z.array(z.string()),
  /** If true, the user can select multiple options for this question */
  multiSelect: z.boolean().optional(),
  /** Editable workstream proposal; clients without the card use the question. */
  workstreamProposal: SoftwareFactoryWorkstreamProposalSchema.optional(),
});

export const AskUserRequestParamsSchema = z.object({
  /** The tool call id that initiated this AskUser request */
  toolCallId: z.string(),
  questions: z.array(AskUserQuestionSchema),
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
    editedSpecContent: z.string().optional(),
    /**
     * With a proceed_new_session* outcome: the client starts the new session
     * itself after a spec_handoff_session_created notification, so the agent
     * must not run it in place. Older agents ignore it and run it in place.
     */
    clientStartsHandoffSession: z.boolean().optional(),
    /**
     * Echoed on spec_handoff_session_created, so that when several clients
     * answer the same permission only the one whose answer was accepted
     * starts the new session.
     */
    specHandoffId: z.string().optional(),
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

export const CliRequestOrNotificationSchema = z.discriminatedUnion('method', [
  SessionNotificationSchema,
  RequestPermissionRequestSchema,
  AskUserRequestSchema,
  PickOptionsRequestSchema,
]);
