import z from 'zod';

import {
  AskUserRequestParamsSchema,
  PickOptionsRequestParamsSchema,
  RequestPermissionRequestParamsSchema,
  SandboxStatusSchema,
  SessionBackgroundProcessesSnapshotSchema,
} from './cli';
import { LoopStateSchema } from './loop';
import {
  McpServerNameSchema,
  McpServerTypeSchema,
  McpHttpServerConfigFieldsSchema,
  McpStdioServerConfigFieldsSchema,
  McpServerStatusInfoSchema,
  McpStatusSummarySchema,
  McpRegistryServerSchema,
  McpToolInfoSchema,
} from './mcp';
import {
  ProgressLogEntrySchema,
  MissionFeatureSchema,
} from './mission-decomposition';
import { HostIdSchema } from '../../host';
import { ReasoningEffort } from '../../llm';
import {
  ModelMetadataSchema,
  ListModelsOptionsSchema,
  ListModelsResultSchema,
} from '../../models';
import { SessionArtifactsSchema } from '../../session/artifacts/schema';
import {
  SystemPromptConfigSchema,
  TokenUsageSchema,
} from '../../session/settings/schema';
import { SessionLocation, SessionOrigin } from '../../session/sources/enums';
import { SessionSourceSchema } from '../../session/sources/schema';
import { SessionTagSchema } from '../../session/tags/schema';
import { MessageRole, MessageVisibility } from '../../sessionV2/messages/enums';
import {
  Base64ImageSourceSchema,
  DocumentSourceSchema,
  FactoryDroidMessageSchema,
  ImageBlockSchema,
  MessageAuthorSchema,
  MessageSenderSchema,
  TextBlockSchema,
} from '../../sessionV2/messages/schemas';
import {
  DroidLocation,
  SettingsLevel,
  SkillLocation,
} from '../../settings/enums';
import {
  McpOAuthConfigSchema,
  MissionModelSettingsSchema,
} from '../../settings/schema';
import {
  AutonomyLevel,
  AutonomyMode,
  BugReportSourceSchema,
  DroidInteractionModeSchema,
  JsonRpcBaseResponseFailureSchema,
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseSuccessSchema,
  ToolExecutionModeSchema,
} from '../../shared';
import { ChatSettingsCatalogSchema } from '../../tools/schemas';
import {
  AgentTurnCompletionReason,
  ContextCategoryColorKey,
  ContextStatsAccuracy,
  DecompSessionType,
  DroidServerMethod,
  DroidWorkingState,
  MissionState,
  QueuePlacement,
  ResolveQueuedUserMessageAction,
  TaskInvocationStatus,
  WorktreeBranchMode,
  WorktreeLifecycle,
} from '../enums';
import { filterInvalidArrayEntries } from '../../shared/schemas';

const AgentTurnCompletionReasons = new Set<string>(
  Object.values(AgentTurnCompletionReason)
);

const AgentTurnCompletionReasonSchema = z.preprocess(
  (value) =>
    value === undefined ||
    (typeof value === 'string' && AgentTurnCompletionReasons.has(value))
      ? value
      : AgentTurnCompletionReason.Error,
  z.nativeEnum(AgentTurnCompletionReason)
);

const AgentTurnOutcomeBaseSchema = z.object({
  type: z.literal('agent_turn_outcome'),
  turnId: z.string().min(1),
  // Preserve a durable terminal outcome even when a newer daemon adds a
  // completion reason. Treat an unfamiliar reason as a terminal error rather
  // than dropping the whole outcome and making the turn look cancelled.
  reason: AgentTurnCompletionReasonSchema,
});

/**
 * One prompt turn's durable `agent_turn_outcome` receipt, persisted in the
 * session transcript and returned by session load and the turn-outcome read.
 * Unlike the live agent-turn-completed notification, it can be read back after
 * the turn ends and carries any structured result inline.
 */
export const AgentTurnOutcomeSchema = z.discriminatedUnion('resultKind', [
  AgentTurnOutcomeBaseSchema.extend({
    resultKind: z.literal('structured'),
    result: z.record(z.unknown()),
    schemaFingerprint: z.string().min(1),
  }),
  AgentTurnOutcomeBaseSchema.extend({
    resultKind: z.literal('text'),
  }),
  AgentTurnOutcomeBaseSchema.extend({
    resultKind: z.literal('null'),
  }),
]);

/**
 * Schema for available model configuration returned in session init/load responses.
 * This represents both built-in models (feature-flag filtered) and custom BYOK models.
 *
 * @deprecated Use `ModelMetadataSchema` from `protocol/models`.
 */
export const AvailableModelConfigSchema = ModelMetadataSchema;

export const ContextStatsSchema = z.object({
  used: z.number(),
  remaining: z.number(),
  limit: z.number(),
  accuracy: z.nativeEnum(ContextStatsAccuracy),
  updatedAt: z.string(),
});

export const StdioMcpSchema = z.object({
  name: z.string(),
  command: z.string(),
  args: z.array(z.string()).default([]),
  env: z.record(z.string()).optional().default({}),
});

export const HttpHeaderSchema = z.object({
  name: z.string(),
  value: z.string(),
});

export const HttpMcpSchema = z.object({
  type: z.literal('http'),
  name: z.string(),
  url: z.string().url(),
  headers: HttpHeaderSchema.array().default([]),
  oauth: McpOAuthConfigSchema.optional(),
});

export const SseMcpSchema = z.object({
  type: z.literal('sse'),
  name: z.string(),
  url: z.string().url(),
  headers: HttpHeaderSchema.array().default([]),
  oauth: McpOAuthConfigSchema.optional(),
});

export const McpServerConfigSchema = z.union([
  StdioMcpSchema,
  HttpMcpSchema,
  SseMcpSchema,
]);

const McpServersSchema = McpServerConfigSchema.array();

const SessionSchema = z.object({
  messages: filterInvalidArrayEntries(FactoryDroidMessageSchema),
  title: z.string().optional(),
});

// Session type for mission decomposition (orchestrator manages workers)
const DecompSessionTypeSchema = z.nativeEnum(DecompSessionType);

const ToolOverrideParamsSchema = z.object({
  additionalToolIds: z.array(z.string()).optional(),
  enabledToolIds: z.array(z.string()).optional(),
  disabledToolIds: z.array(z.string()).optional(),
  /**
   * Restrictive allowlist: when set, the agent may only use these tools
   * (pure intersection with the otherwise-available set; no permission
   * elevation). Distinct from the additive `enabledToolIds` and the
   * subtractive `disabledToolIds`.
   */
  restrictToolIds: z.array(z.string()).optional(),
});

export const OutputFormatSchema = z.object({
  type: z.literal('json_schema'),
  schema: z.record(z.unknown()),
});

/**
 * Git ref name a worktree session may target. Bounded, and rejects only
 * obviously malformed or injection-shaped values: whitespace, control
 * characters, the characters git itself forbids in a ref (`~ ^ : ? * [ \`),
 * a leading `-` (argument-shaped), and `..`. Anything else a repository can
 * legitimately name a branch (`feature/#123`, `fix%20it`) passes here; the
 * daemon runs `git check-ref-format` for full validation.
 */
const WorktreeGitRefSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^(?!-)(?!.*\.\.)[^\s~^:?*[\\\p{Cc}]+$/u);
export const InitializeSessionRequestParamsSchema = z
  .object({
    machineId: z.string(),
    cwd: z.string(),
    // Optional if we want to attach a session to a specific workspace
    workspaceId: z.string().optional(),
    // Optional if we want to create a session with a specific ID
    sessionId: z.string().optional(),
    mcpServers: McpServersSchema.optional(),
    // Session settings (optional - uses defaults from settings.json if not provided)
    autonomyMode: z
      .nativeEnum(AutonomyMode)
      .optional()
      .describe('Deprecated: use interactionMode + autonomyLevel instead.'),
    interactionMode: DroidInteractionModeSchema.optional().catch(undefined),
    autonomyLevel: z.nativeEnum(AutonomyLevel).optional().catch(undefined),
    modelId: z.string().optional(),
    reasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
    /**
     * @deprecated Use systemPrompt. Kept as a string for wire compatibility
     * with clients from before structured prompt configuration was supported.
     */
    systemPromptOverride: z.string().optional(),
    systemPrompt: SystemPromptConfigSchema.optional(),
    specModeModelId: z.string().optional(),
    specModeReasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
    missionSettings: MissionModelSettingsSchema.optional(),
    compactionThresholdCheckEnabled: z.boolean().optional(),
    /**
     * @deprecated use session tags instead: mission decomposition session
     * type (orchestrator or worker). undefined = standard session (not part of decomposition)
     */
    decompSessionType: DecompSessionTypeSchema.optional(),
    /**
     * @deprecated use session tags instead: mission id for worker sessions
     * (links worker back to its orchestrator's mission)
     */
    decompMissionId: z.string().optional(),
    // Skip permission checks (used by worker sessions running autonomously)
    skipPermissionsUnsafe: z.boolean().optional(),
    // Session metadata for delegations (Linear, Slack, etc.). This field
    // predates the structured SessionLocation enum and ships on the wire as a
    // free string; narrowing it to z.nativeEnum would be a non-additive
    // protocol change, so it stays a string here while callers treat it as a
    // SessionLocation in TypeScript.
    sessionLocation: z.string().optional(),
    sessionSource: SessionSourceSchema.optional(),
    sessionOriginHint: z.nativeEnum(SessionOrigin).optional(),
    tags: z.array(SessionTagSchema).optional(),
    privacyLevel: z.enum(['private', 'organization']).optional(),
    // Active organization that owns the local session. The daemon validates
    // this against the authenticated connection before persisting it.
    organizationId: z.string().optional(),
    title: z.string().optional(),
    /**
     * When true, permission requests in this session are auto-rejected instead
     * of being forwarded to a user/approver (headless: workers, automations,
     * `droid exec`, and subagents under such a parent). Defaults to
     * false (forwarded); headless entry points opt in. Inherited by spawned
     * children so a subagent under an auto-rejecting parent also auto-rejects.
     */
    autoRejectPermissionRequests: z.boolean().optional(),
    // When true, Factory-provided builtin skills are unavailable in this session.
    disableBuiltinSkills: z.boolean().optional(),
    /**
     * Daemon (Hackbot ADR-0003): skill names this session may use, persisted
     * in its settings. Omitted, every skill is available; an empty list
     * allows none.
     */
    allowedSkills: z.array(z.string()).optional(),
    /**
     * Daemon (Hackbot ADR-0003): Droid Shield for this session, persisted in
     * its settings. Omitted, `general.enableDroidShield` decides.
     */
    droidShieldEnabled: z.boolean().optional(),
    /**
     * Daemon (Hackbot ADR-0003): this session's sandbox profile, persisted in
     * its settings and inherited by its Task subagents and workstream agents.
     * `hackbot-airgap` confines only this session; other sessions keep the
     * process-wide `general.sandbox`.
     */
    sandboxProfile: z.literal('hackbot-airgap').optional(),
    /**
     * Daemon (Hackbot ADR-0003): the run's capability token, exported as
     * `HB_CAP_TOKEN` inside `hackbot-airgap` commands only.
     */
    hbCapToken: z.string().min(1).optional(),
    /**
     * Daemon (Hackbot ADR-0011): the run's sandbox (network for source
     * hunters, program cache, tools folder, hosts file).
     */
    hbSandbox: z.object({ allowNetwork: z.boolean().optional(), cacheDir: z.string().min(1).optional(), toolsDir: z.string().min(1).optional(), hostsFile: z.string().min(1).optional(), readOnlyRoots: z.array(z.string().regex(/^\//)).optional(), writableRoots: z.array(z.string().regex(/^\//)).optional(), cgroupSlice: z.string().regex(/^[A-Za-z0-9_.-]+\.slice$/).optional(), cargoTargetDir: z.string().regex(/^\//).optional(), surface: z.enum(['code', 'web3', 'web', 'mobile']).optional(), proxyUrl: z.string().min(1).optional(), proxyCaFile: z.string().regex(/^\//).optional(), proxyNoProxy: z.string().optional(), socketPath: z.string().regex(/^\//).optional() }).strict().optional(),
    /**
     * Daemon (Hackbot v7): a Stop hook of this session alone, run on the
     * host even with hooks off or the folder untrusted (`hackbot-airgap`
     * sessions only).
     */
    hbStopHook: z.object({ command: z.string().min(1), timeout: z.number().int().positive().optional() }).strict().optional(),
    /**
     * Daemon (Hackbot v8): a PreCompact hook of this session alone (e.g.
     * `hb compact-brief`), inherited by spawned workstream agents and run on
     * the host even when hooks are disabled (`hackbot-airgap` sessions only).
     */
    hbPreCompactHook: z.object({ command: z.string().min(1), timeout: z.number().int().positive().optional() }).strict().optional(),
    /**
     * Daemon (Hackbot v8): optional per-session orchestrator compaction token
     * limit so Workstream leads compact early without touching global settings.
     */
    orchestratorCompactionTokenLimit: z.number().int().positive().optional(),
    /**
     * Daemon (Hackbot HQ): this session's workstream profile, persisted in
     * its settings and inherited by its workstream agents and Task subagents.
     */
    workstreamProfile: z.literal('hackbot-hq').optional(),
    // OAuth callback URI for MCP auth relay (set by frontend based on web vs desktop client)
    mcpOAuthCallbackUri: z.string().optional(),
    /**
     * Per-session opt-in for gating agent turns on MCP readiness: each turn
     * waits (bounded) for MCP servers to reach a settled status before the
     * LLM request starts. Callers whose first turn auto-submits (automation
     * runs, delegation autorun) set this. When omitted, the runner falls back
     * to the user's settings.json `general.blockOnMcpLoad`.
     */
    blockOnMcpLoad: z.boolean().optional(),
    /**
     * When true, the daemon should create or reuse a git worktree rooted
     * at `cwd` and run the session there. The original `cwd` is used to
     * locate the git repo; the actual session cwd becomes the worktree
     * path. No-op when `cwd` is not inside a git repository.
     */
    worktree: z.boolean().optional(),
    /**
     * @deprecated Ignored once Desktop worktrees are on: the checkout is
     * created under the single root the user's `worktreeDirectory` setting
     * names, so that only one root's worktrees have their lifecycle managed.
     * Kept for wire compatibility with clients that still send it.
     */
    worktreeDir: z.string().optional(),
    /**
     * Validated StructuredOutput contract for this session. Null explicitly
     * clears a capability preserved by a daemon respawn.
     */
    structuredOutputFormat: OutputFormatSchema.nullable().optional(),
    /** Initial tool surface, captured for the lifetime of the new session. */
    toolExecutionMode: ToolExecutionModeSchema.optional(),
    /** Initial Task-in-Script policy, captured for the new session. */
    allowSubagentsInScripts: z.boolean().optional(),
    /**
     * Lifecycle mode for the worktree session. When omitted, a checkout the
     * daemon creates defaults to `ephemeral`, which enrols it in the
     * `worktreeAutoDeleteLimit` budget and lets the auto-delete sweep reclaim
     * it. `persistent` exempts it from both. Neither is acted on when the
     * session closes.
     */
    worktreeLifecycle: z.nativeEnum(WorktreeLifecycle).optional(),
    /**
     * Whether the selected worktree branch is copied onto a new branch or
     * checked out as-is. Omitted by older clients and treated as `copy`.
     */
    worktreeBranchMode: z.nativeEnum(WorktreeBranchMode).optional(),
    /**
     * Selected branch for the worktree. In `copy` mode, the worktree gets its
     * own branch cut from this base (`worktreeNewBranch` when set, otherwise a
     * generated `droid/`-prefixed name derived from `worktreePromptSlug`). In
     * `existing` mode, this branch itself is checked out after worktree-safety
     * validation. When omitted, the legacy behaviour
     * (`<current-branch>-wt`) is preserved.
     */
    worktreeBaseBranch: WorktreeGitRefSchema.optional(),
    /**
     * Whether `worktreeBaseBranch` was selected from origin before it existed
     * locally. The daemon fetches it and creates or copies it only when the
     * session starts.
     */
    worktreeBaseBranchFromOrigin: z.boolean().optional(),
    /**
     * Explicit branch name to create for the worktree, chosen by the user
     * through the branch selector's "Create branch" action. When provided,
     * the daemon creates this branch from `worktreeBaseBranch` (or the
     * current branch) and attaches the new worktree to it, leaving the main
     * working copy untouched. Takes precedence over `worktreePromptSlug`.
     */
    worktreeNewBranch: WorktreeGitRefSchema.optional(),
    /**
     * Slug derived from the first user prompt, used in the generated
     * worktree branch name when the selected base branch is occupied.
     */
    worktreePromptSlug: z.string().optional(),
    /**
     * ID of the setup profile to execute in the worktree after creation.
     * Must match a profile stored on the target daemon for the project.
     */
    worktreeSetupProfileId: z.string().uuid().optional(),
    /** Cross-machine parent lineage supplied by a trusted daemon. */
    callingMetadata: z
      .object({
        callingSessionId: z.string().min(1),
        callingToolUseId: z.string().min(1),
      })
      .optional(),
  })
  .merge(ToolOverrideParamsSchema);

export const LoadSessionRequestParamsSchema = z
  .object({
    sessionId: z.string(),
    /** Return the durable terminal outcome for this exact prompt turn. */
    agentTurnOutcomeTurnId: z.string().min(1).optional(),
    mcpServers: McpServersSchema.optional(),
    loadAllMessages: z.boolean().optional(),
    // Max number of most-recent messages to include in the returned session
    // snapshot. Client surfaces set this to their render budget so heavy sessions
    // stay within a deliverable payload size. Omitted falls back to the worker
    // default (MAX_CLIENT_SESSION_MESSAGES).
    messageLimit: z.number().int().positive().optional(),
    // OAuth callback URI for MCP auth relay (set by frontend based on web vs desktop client)
    mcpOAuthCallbackUri: z.string().optional(),
    // Client surface this load originates from (TUI, desktop, web, ...). Lets the
    // worker tailor surface-specific guidance (e.g. how to enter a mission).
    sessionOriginHint: z.nativeEnum(SessionOrigin).optional(),
    // When true, permission requests in this session are auto-rejected instead of
    // being forwarded to a user/approver. Defaults to false (forwarded).
    autoRejectPermissionRequests: z.boolean().optional(),
    // When true, Factory-provided builtin skills are unavailable in this session.
    disableBuiltinSkills: z.boolean().optional(),
    // Session metadata for delegations (Linear, Slack, etc.). Re-indicated by the
    // resuming client so the loaded session retains its origin attribution
    // (held in memory only) for subagent spawns.
    sessionLocation: z.nativeEnum(SessionLocation).optional(),
    sessionSource: SessionSourceSchema.optional(),
    /**
     * Replaces or clears the StructuredOutput capability for the loaded
     * session. Omission preserves the daemon's current value.
     */
    structuredOutputFormat: OutputFormatSchema.nullable().optional(),
  })
  .merge(ToolOverrideParamsSchema.omit({ restrictToolIds: true }));

export const AddUserMessageRequestParamsSchema = z.object({
  messageId: z.string().optional(),
  text: z.string(),
  content: z
    .array(z.union([TextBlockSchema, ImageBlockSchema]))
    .min(1)
    .optional(),
  images: Base64ImageSourceSchema.array().optional(),
  imagePaths: z.string().array().optional(),
  files: DocumentSourceSchema.array().optional(),
  outputFormat: OutputFormatSchema.optional(),
  skipAgentLoop: z.boolean().optional(),
  queuePlacement: z.nativeEnum(QueuePlacement).optional(),
  role: z.nativeEnum(MessageRole).optional(),
  visibility: z.nativeEnum(MessageVisibility).optional(),
  userMessageSource: z.nativeEnum(SessionOrigin).optional(),
  /** The peer mission session sending this message; absent for the human. */
  sender: MessageSenderSchema.optional(),
  /**
   * The shared-session member who wrote this message. Only the daemon sets
   * it, from the member connection's verified operator; the daemon drops any
   * value a client sends.
   */
  author: MessageAuthorSchema.optional(),
  /**
   * Display-safe desktop settings operations available for this exact turn.
   * Secret values and current private values must never be included.
   */
  chatSettingsCatalog: ChatSettingsCatalogSchema.optional(),
});

const UserOnlyDroidMessageSchema = FactoryDroidMessageSchema.extend({
  visibility: z.literal(MessageVisibility.UserOnly),
});

/**
 * Messages persisted without entering the agent loop. This is for
 * daemon-owned UI history such as commands completed while a session starts.
 */
export const AppendMessagesRequestParamsSchema = z.object({
  messages: z.array(UserOnlyDroidMessageSchema).min(1),
});

const QueuePlacementSchema = z.nativeEnum(QueuePlacement);

export const ResolveQueuedUserMessageRequestParamsSchema = z.discriminatedUnion(
  'action',
  [
    z.object({
      requestId: z.string(),
      action: z.literal(ResolveQueuedUserMessageAction.UpdateQueue),
      queuePlacement: QueuePlacementSchema,
    }),
    z.object({
      requestId: z.string(),
      action: z.literal(ResolveQueuedUserMessageAction.Delete),
    }),
  ]
);

export const InterruptSessionRequestParamsSchema = z.object({});

const CloseSessionRequestParamsSchema = z.object({
  reason: z.enum(['clear', 'logout', 'prompt_input_exit', 'other']).optional(),
});

export const CloseSessionResultSchema = z.object({});

export const KillWorkerSessionRequestParamsSchema = z.object({
  workerSessionId: z.string(),
});

export const KillWorkerSessionResultSchema = z.object({});

export const UpdateSessionSettingsRequestParamsSchema = z
  .object({
    modelId: z.string().optional(),
    reasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
    autonomyMode: z
      .nativeEnum(AutonomyMode)
      .optional()
      .describe('Deprecated: use interactionMode + autonomyLevel instead.'),
    interactionMode: DroidInteractionModeSchema.optional().catch(undefined),
    autonomyLevel: z.nativeEnum(AutonomyLevel).optional().catch(undefined),
    specModeModelId: z.string().nullable().optional(),
    specModeReasoningEffort: z
      .nativeEnum(ReasoningEffort)
      .nullable()
      .optional(),
    missionSettings: MissionModelSettingsSchema.optional(),
    tags: z.array(SessionTagSchema).optional(),
    compactionTokenLimit: z.number().optional(),
    compactionThresholdCheckEnabled: z.boolean().optional(),
    /**
     * Explicit tool surface for any model; null returns to the model's
     * default. Applies from the next turn.
     */
    toolExecutionMode: ToolExecutionModeSchema.nullable().optional(),
  })
  .merge(ToolOverrideParamsSchema);

export const SessionSettingsSchema = z
  .object({
    modelId: z.string(),
    reasoningEffort: z.nativeEnum(ReasoningEffort),
    /**
     * Concrete pick a send would dispatch to; present iff the active slot is
     * a router pseudo-model (e.g. "auto").
     */
    routedModelId: z.string().optional(),
    routedReasoningEffort: z
      .nativeEnum(ReasoningEffort)
      .optional()
      .catch(undefined),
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
        'Autonomy levels the user may select under the organization managed maxAutonomyLevel policy. Clients must build autonomy pickers from this list instead of the full AutonomyLevel enum.'
      ),
    specModeModelId: z.string().optional(),
    specModeReasoningEffort: z
      .nativeEnum(ReasoningEffort)
      .optional()
      .catch(undefined),
    missionSettings: MissionModelSettingsSchema.optional(),
    tags: z.array(SessionTagSchema).optional(),
    sandbox: SandboxStatusSchema.optional(),
    compactionThresholdCheckEnabled: z.boolean().optional(),
    toolExecutionMode: ToolExecutionModeSchema.optional(),
    allowSubagentsInScripts: z.boolean().optional(),
    systemPrompt: SystemPromptConfigSchema.optional(),
    /** Read-only workflow state derived from the session's migration activation record. */
    migrationActive: z.boolean().optional(),
    /**
     * The active migration's records directory on the session's machine;
     * absent while inactive and on older CLIs.
     */
    migrationDirectory: z.string().optional(),
    /** True while a Droid Core overage switch waits to restore Standard models; absent on older CLIs. */
    hasPendingStandardRestore: z.boolean().optional().catch(undefined),
    /** Artifacts the session created through integrations (PRs, issues, pages). */
    artifacts: SessionArtifactsSchema.optional(),
  })
  .merge(ToolOverrideParamsSchema);

export const GitRepoInfoSchema = z.object({
  owner: z.string().optional(),
  repoName: z.string(),
});

/**
 * Worktree metadata returned to the client when a session is created in
 * an isolated git worktree. Surfaces the branch + path so the UI can
 * display badges and the user can locate the worktree on disk.
 */
const SessionWorktreeInfoSchema = z.object({
  branch: z.string(),
  lifecycle: z.nativeEnum(WorktreeLifecycle).optional().catch(undefined),
  path: z.string(),
  parentWorktreePath: z.string().optional(),
  repoRoot: z.string().optional(),
  isNewlyCreated: z.boolean(),
});

export const InitializeSessionResultSchema = z.object({
  sessionId: z.string(),
  hostId: HostIdSchema.optional(),
  session: SessionSchema,
  mcpServers: McpServersSchema.optional(),
  settings: SessionSettingsSchema,
  gitRepo: GitRepoInfoSchema.optional(),
  availableModels: filterInvalidArrayEntries(
    AvailableModelConfigSchema
  ).optional(),
  worktree: SessionWorktreeInfoSchema.optional().catch(undefined),
});

export const WorkerStateInfoSchema = z.object({
  startedAt: z.string(),
  completedAt: z.string().optional(),
  exitCode: z.number().optional(),
});

// Mission snapshot schema (optional, only for orchestrator sessions)
export const MissionStateSchema = z.object({
  state: z.nativeEnum(MissionState),
  updatedAt: z.string().optional(),
  title: z.string().optional(),
  workingDirectory: z.string().optional(),
  features: z.array(MissionFeatureSchema),
  progressLog: z.array(ProgressLogEntrySchema),
  workerSessionIds: z.array(z.string()),
  workerStates: z.record(WorkerStateInfoSchema).optional(),
  tokenUsage: TokenUsageSchema.optional(),
  tokenUsageBySessionId: z.record(TokenUsageSchema).optional(),
});

// Persisted summary of a Task-spawned subagent, ferried to the client so the
// Task renderer can show the real tool-use count/duration once the child
// session is no longer live in the SSM (parent reload, or child closed).
export const SubagentInvocationSummarySchema = z.object({
  childSessionId: z.string(),
  toolUseCount: z.number().optional(),
  durationMs: z.number().optional(),
  status: z.nativeEnum(TaskInvocationStatus),
  subagentType: z.string(),
  description: z.string(),
});

export const LoadSessionResultSchema = z.object({
  session: SessionSchema,
  /** Exact durable outcome requested by agentTurnOutcomeTurnId, if requested. */
  agentTurnOutcome: AgentTurnOutcomeSchema.nullable()
    .optional()
    .catch(undefined),
  hasOlderMessages: z.boolean().optional(),
  /** @deprecated Loop state is superseded by daemon cron records/events. */
  loopState: LoopStateSchema.nullable().optional(),
  hostId: HostIdSchema.optional(),
  mcpServers: McpServersSchema.optional(),
  pendingPermissions: z
    .array(
      RequestPermissionRequestParamsSchema.extend({
        requestId: z.string(),
      })
    )
    .optional(),
  pendingAskUserRequests: z
    .array(
      AskUserRequestParamsSchema.extend({
        requestId: z.string(),
      })
    )
    .optional(),
  pendingPickOptionsRequests: z
    .array(
      PickOptionsRequestParamsSchema.extend({
        requestId: z.string(),
      })
    )
    .optional(),
  settings: SessionSettingsSchema,
  isAgentLoopInProgress: z.boolean().optional(),
  // Requests admitted by this runner, including those drained into an active
  // turn. Empty after a runner restart; omitted by older runners.
  pendingMessageRequestIds: z.array(z.string()).optional(),
  // Precise working state of the session at load time. Supersedes the coarse
  // isAgentLoopInProgress flag so a client subscribing to an in-flight run
  // (e.g. a live subagent) reflects the actual state instead of nothing.
  workingState: z.nativeEnum(DroidWorkingState).optional().catch(undefined),
  // Background work the session waits on at load time, as the working-state
  // notification's `backgroundWork` reports it. Omitted by older runners.
  backgroundWork: z.number().int().nonnegative().optional().catch(undefined),
  // Background processes the session is tracking at load time. Omitted by
  // older runners, which also do not handle kill_background_process.
  backgroundProcesses:
    SessionBackgroundProcessesSnapshotSchema.optional().catch(undefined),
  activity: z
    .literal(DroidWorkingState.Authenticating)
    .optional()
    .catch(undefined),
  queuedMessages: z
    .array(
      AddUserMessageRequestParamsSchema.extend({
        requestId: z.string(),
      })
    )
    .optional()
    .catch(undefined),
  gitRepo: GitRepoInfoSchema.optional(),
  cwd: z.string().optional(),
  updatedAt: z
    .number()
    .int()
    .nonnegative()
    .max(9_999_999_999)
    .describe('Unix epoch seconds')
    .optional(),
  callingSessionId: z.string().optional(),
  callingToolUseId: z.string().optional(),
  availableModels: filterInvalidArrayEntries(
    AvailableModelConfigSchema
  ).optional(),
  // Token usage for the session (input, output, cache tokens)
  tokenUsage: TokenUsageSchema.optional(),
  // `tokenUsage` rolled up with every subagent session this session spawned.
  // Subagent spend is billed to the parent, so a client cost readout must
  // prefer this over `tokenUsage`. Carried on the load response because the
  // daemon seeds its token-usage emitter on load, so no token-usage
  // notification follows a resume until the next turn.
  inclusiveTokenUsage: TokenUsageSchema.optional(),
  // Latest provider-reported usage that drives the context/compaction meter.
  // Carried on the load response so a resumed session shows context usage
  // before its first turn, without relying on a token-usage notification.
  lastCallTokenUsage: TokenUsageSchema.pick({
    inputTokens: true,
    cacheReadTokens: true,
  })
    .extend({
      outputTokens: TokenUsageSchema.shape.outputTokens.optional(),
    })
    .optional(),
  // Mission state (only for orchestrator sessions with active missions)
  mission: MissionStateSchema.optional().catch(undefined),
  // Session type for mission decomposition (orchestrator or worker)
  decompSessionType: DecompSessionTypeSchema.optional().catch(undefined),
  // Persisted summaries for subagents this session spawned (Task tool).
  subagentInvocations: z
    .array(SubagentInvocationSummarySchema)
    .optional()
    .catch(undefined),
});

export const AddUserMessageResultSchema = z.object({});

export const AppendMessagesResultSchema = z.object({});

export const ResolveQueuedUserMessageResultSchema = z.object({});

export const InterruptSessionResultSchema = z.object({});

export const UpdateSessionSettingsResultSchema = z.object({});

export const GetUserInfoResultSchema = z.object({
  userId: z.string(),
  orgId: z.string(),
});

export const ValidateWorkingDirectoryResultSchema = z.object({
  isValid: z.boolean(),
  error: z.string().optional(),
  /**
   * The fully-resolved absolute path (tilde expanded, `..`/`.` normalized,
   * symlinks canonicalized). Set by daemons that support it when
   * `isValid === true`. Optional for backwards compatibility with daemons
   * that predate the field — callers should fall back to the original
   * user input when absent.
   */
  resolvedPath: z.string().optional(),
  /**
   * Whether Git recognizes the directory as a repository, asked with
   * `git rev-parse --git-dir` as the branch listing does: a bare repository
   * counts, and one Git refuses (dubious ownership, an unreadable `.git`) does
   * not. Set by daemons that support it when `isValid === true`, so a client
   * can lay out its Git controls when the directory is checked instead of once
   * its branches are listed. Optional for compatibility with daemons that
   * predate it; the branch listing's later answer takes precedence.
   */
  isGitRepository: z.boolean().optional(),
});

export const InitializeSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.INITIALIZE_SESSION),
  params: InitializeSessionRequestParamsSchema,
});

export const LoadSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.LOAD_SESSION),
  params: LoadSessionRequestParamsSchema,
});

export const AddUserMessageRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.ADD_USER_MESSAGE),
  params: AddUserMessageRequestParamsSchema,
});

export const AppendMessagesRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.APPEND_MESSAGES),
  params: AppendMessagesRequestParamsSchema,
});

export const ResolveQueuedUserMessageRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DroidServerMethod.RESOLVE_QUEUED_USER_MESSAGE),
    params: ResolveQueuedUserMessageRequestParamsSchema,
  });

export const InterruptSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.INTERRUPT_SESSION),
  params: InterruptSessionRequestParamsSchema,
});

export const CloseSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.CLOSE_SESSION),
  params: CloseSessionRequestParamsSchema,
});

export const KillWorkerSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.KILL_WORKER_SESSION),
  params: KillWorkerSessionRequestParamsSchema,
});

export const UpdateSessionSettingsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DroidServerMethod.UPDATE_SESSION_SETTINGS),
    params: UpdateSessionSettingsRequestParamsSchema,
  });

export const ChangeWorkingDirectoryRequestParamsSchema = z.object({
  workingDirectory: z.string(),
});

export const ChangeWorkingDirectoryResultSchema = z.object({
  resolvedPath: z.string(),
});

export const ChangeWorkingDirectoryRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DroidServerMethod.CHANGE_WORKING_DIRECTORY),
    params: ChangeWorkingDirectoryRequestParamsSchema,
  });

// MCP server management requests
const McpServerNameParamsSchema = z.object({
  serverName: McpServerNameSchema,
});

// MCP config mutations are applied via user-level overrides only.
const McpSettingsLevelSchema = z.literal(SettingsLevel.User);

const McpHttpServerAddFieldsSchema = McpHttpServerConfigFieldsSchema.extend({
  headers: z.record(z.string()).optional(),
  oauth: McpOAuthConfigSchema.optional(),
});

const McpStdioServerAddFieldsSchema = McpStdioServerConfigFieldsSchema.extend({
  env: z.record(z.string()).optional(),
});

export const ToggleMcpServerRequestParamsSchema =
  McpServerNameParamsSchema.extend({
    enabled: z.boolean(),
    settingsLevel: McpSettingsLevelSchema,
  });

const ToggleMcpServerResultSchema = z.object({
  success: z.boolean(),
});

export const ToggleMcpServerRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.TOGGLE_MCP_SERVER),
  params: ToggleMcpServerRequestParamsSchema,
});

export const AuthenticateMcpServerRequestParamsSchema =
  McpServerNameParamsSchema.extend({});

const AuthenticateMcpServerResultSchema = z.object({
  success: z.boolean(),
});

export const AuthenticateMcpServerRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DroidServerMethod.AUTHENTICATE_MCP_SERVER),
    params: AuthenticateMcpServerRequestParamsSchema,
  });

export const CancelMcpAuthRequestParamsSchema =
  McpServerNameParamsSchema.extend({});

const CancelMcpAuthResultSchema = z.object({
  success: z.boolean(),
});

export const CancelMcpAuthRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.CANCEL_MCP_AUTH),
  params: CancelMcpAuthRequestParamsSchema,
});

export const ClearMcpAuthRequestParamsSchema = McpServerNameParamsSchema.extend(
  {}
);

const ClearMcpAuthResultSchema = z.object({
  success: z.boolean(),
});

export const ClearMcpAuthRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.CLEAR_MCP_AUTH),
  params: ClearMcpAuthRequestParamsSchema,
});

// Submit MCP auth code (for remote sessions)
export const SubmitMcpAuthCodeRequestParamsSchema = z.object({
  serverName: McpServerNameSchema,
  code: z.string(),
  state: z.string(),
});

const SubmitMcpAuthCodeResultSchema = z.object({
  success: z.boolean(),
});

export const SubmitMcpAuthCodeRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.SUBMIT_MCP_AUTH_CODE),
  params: SubmitMcpAuthCodeRequestParamsSchema,
});

export const SubmitMcpAuthCodeResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: SubmitMcpAuthCodeResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const SubmitMcpAuthErrorRequestParamsSchema = z.object({
  serverName: McpServerNameSchema,
  error: z.string(),
  errorDescription: z.string().optional(),
  state: z.string(),
});

export const SubmitMcpAuthErrorRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.SUBMIT_MCP_AUTH_ERROR),
  params: SubmitMcpAuthErrorRequestParamsSchema,
});

export const SubmitMcpAuthErrorResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: SubmitMcpAuthCodeResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Add MCP server request
export const AddMcpServerRequestParamsSchema = z
  .object({
    name: McpServerNameSchema,
    type: McpServerTypeSchema,
  })
  .merge(McpHttpServerAddFieldsSchema)
  .merge(McpStdioServerAddFieldsSchema);

const AddMcpServerResultSchema = z.object({
  success: z.boolean(),
});

export const AddMcpServerRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.ADD_MCP_SERVER),
  params: AddMcpServerRequestParamsSchema,
});

// Remove MCP server request
export const RemoveMcpServerRequestParamsSchema =
  McpServerNameParamsSchema.extend({
    settingsLevel: McpSettingsLevelSchema,
  });

const RemoveMcpServerResultSchema = z.object({
  success: z.boolean(),
});

export const RemoveMcpServerRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.REMOVE_MCP_SERVER),
  params: RemoveMcpServerRequestParamsSchema,
});

// List MCP registry request (returns available servers from hardcoded registry)
export const ListMcpRegistryRequestParamsSchema = z.object({});

export const ListMcpRegistryResultSchema = z.object({
  servers: filterInvalidArrayEntries(McpRegistryServerSchema),
});

export const ListMcpRegistryRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.LIST_MCP_REGISTRY),
  params: ListMcpRegistryRequestParamsSchema,
});

// List MCP tools request (returns all tools with enabled/disabled state)
export const ListMcpToolsRequestParamsSchema = z.object({});

export const ListMcpToolsResultSchema = z.object({
  tools: z.array(McpToolInfoSchema),
});

export const ListMcpToolsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.LIST_MCP_TOOLS),
  params: ListMcpToolsRequestParamsSchema,
});

const ToolCatalogCategorySchema = z.enum(['read', 'edit', 'execute', 'other']);

export const ToolJsonSchemaSchema = z.record(z.unknown());

export const ToolSourceSchema = z.enum(['native', 'mcp', 'connector']);

/**
 * Schemas for a successful streamed tool result.
 *
 * `content` describes `tool_result.content` as sent to the client.
 * `parsedContent` is present only when content is JSON text and describes the
 * value returned by `JSON.parse(content)`.
 */
export const ToolResultSchemaDescriptorSchema = z.object({
  content: ToolJsonSchemaSchema,
  parsedContent: ToolJsonSchemaSchema.optional(),
});

/**
 * Tool schemas exposed to SDK consumers.
 *
 * `result` and `progress` are absent when a tool does not declare a
 * tool-specific schema for that streamed value.
 */
export const ToolSchemasSchema = z.object({
  input: ToolJsonSchemaSchema,
  result: ToolResultSchemaDescriptorSchema.optional(),
  progress: ToolJsonSchemaSchema.optional(),
});

export const ExecToolInfoSchema = z.object({
  id: z.string(),
  llmId: z.string(),
  displayName: z.string(),
  description: z.string(),
  category: ToolCatalogCategorySchema,
  defaultAllowed: z.boolean(),
  currentlyAllowed: z.boolean(),
  source: ToolSourceSchema.optional().catch(undefined),
  schemas: ToolSchemasSchema.optional(),
});

export const ListToolsRequestParamsSchema =
  UpdateSessionSettingsRequestParamsSchema.pick({
    modelId: true,
    autonomyMode: true,
    interactionMode: true,
    autonomyLevel: true,
    specModeModelId: true,
    additionalToolIds: true,
    enabledToolIds: true,
    disabledToolIds: true,
    restrictToolIds: true,
  }).extend({
    skipPermissionsUnsafe: z.boolean().optional(),
    depth: z.number().int().min(0).optional(),
    includeSchemas: z.boolean().optional(),
    toolIds: z.array(z.string()).optional(),
  });

export const ListToolsResultSchema = z.object({
  tools: filterInvalidArrayEntries(ExecToolInfoSchema),
});

export const ListToolsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.LIST_TOOLS),
  params: ListToolsRequestParamsSchema,
});

export const RefreshConnectorToolCatalogRequestParamsSchema = z.object({});
export const RefreshConnectorToolCatalogResultSchema = z.object({});
export const RefreshConnectorToolCatalogRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DroidServerMethod.REFRESH_CONNECTOR_TOOL_CATALOG),
    params: RefreshConnectorToolCatalogRequestParamsSchema,
  });

export const ListModelsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.LIST_MODELS),
  params: ListModelsOptionsSchema,
});

// List MCP servers request (returns current server status, same shape as MCP_STATUS_CHANGED notification)
export const ListMcpServersRequestParamsSchema = z.object({});

export const ListMcpServersResultSchema = z.object({
  servers: filterInvalidArrayEntries(McpServerStatusInfoSchema),
  summary: McpStatusSummarySchema,
});

export const ListMcpServersRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.LIST_MCP_SERVERS),
  params: ListMcpServersRequestParamsSchema,
});

// Toggle MCP tool request (enable/disable a specific tool)
export const ToggleMcpToolRequestParamsSchema =
  McpServerNameParamsSchema.extend({
    toolName: z.string(),
    enabled: z.boolean(),
  });

const ToggleMcpToolResultSchema = z.object({
  success: z.boolean(),
});

export const ToggleMcpToolRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.TOGGLE_MCP_TOOL),
  params: ToggleMcpToolRequestParamsSchema,
});

// List skills request (returns all available skills)
const ListSkillsRequestParamsSchema = z.object({
  /**
   * `false` leaves out each skill's SKILL.md `content` and `resources`, for
   * callers that only list names and descriptions. Omitted means included.
   */
  includeContent: z.boolean().optional(),
});

// Resource file in a skill folder (anything except SKILL.md)
export const SkillResourceSchema = z.object({
  name: z.string(),
  path: z.string(),
  type: z.enum(['reference', 'asset']), // reference = .md files, asset = other files
});

const SkillDisabledBySchema = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('ledger'),
    sources: filterInvalidArrayEntries(
      z.object({
        level: z.nativeEnum(SettingsLevel),
        folderPath: z.string().optional(),
      })
    ),
  }),
  z.object({
    kind: z.literal('frontmatter'),
  }),
]);

export const SkillInfoSchema = z.object({
  name: z.string(),
  description: z.string().optional(),
  location: z.nativeEnum(SkillLocation),
  filePath: z.string(),
  enabled: z.boolean().optional(),
  userInvocable: z.boolean().optional(),
  version: z.string().optional(),
  // Full SKILL.md content (markdown)
  content: z.string().optional(),
  // Other files in the skill folder
  resources: filterInvalidArrayEntries(SkillResourceSchema)
    .optional()
    .catch(undefined),
  disabledBy: SkillDisabledBySchema.optional().catch(undefined),
  /** `name@marketplace` of the plugin that shipped this skill, if any. */
  pluginId: z.string().optional(),
  /** Settings level whose plugin enablement loaded this skill. */
  pluginScope: z.nativeEnum(SettingsLevel).optional().catch(undefined),
});

const ListSkillsResultSchema = z.object({
  skills: filterInvalidArrayEntries(SkillInfoSchema),
  projectAvailable: z.boolean().optional(),
});

export const ListSkillsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.LIST_SKILLS),
  params: ListSkillsRequestParamsSchema,
});

export const EditableSkillSettingsLevelSchema = z.union([
  z.literal(SettingsLevel.User),
  z.literal(SettingsLevel.Project),
]);

export const SetSkillDisabledRequestParamsSchema = z.object({
  skillName: z.string(),
  disabled: z.boolean(),
  settingsLevel: EditableSkillSettingsLevelSchema.optional(),
});

const SetSkillDisabledResultSchema = z.object({
  success: z.boolean(),
});

export const SetSkillDisabledRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.SET_SKILL_DISABLED),
  params: SetSkillDisabledRequestParamsSchema,
});

// List commands request (returns all custom slash commands)
const ListCommandsRequestParamsSchema = z.object({});

export const CustomCommandInfoSchema = z.object({
  name: z.string(),
  description: z.string(),
  argumentHint: z.string().optional(),
  // Whether the command is backed by an executable script (resolution runs it)
  isExecutable: z.boolean().optional(),
});

const ListCommandsResultSchema = z.object({
  commands: z.array(CustomCommandInfoSchema),
});

export const ListCommandsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.LIST_COMMANDS),
  params: ListCommandsRequestParamsSchema,
});

const GetContextStatsRequestParamsSchema = z.object({});

export { ContextStatsSchema as GetContextStatsResultSchema };

export const GetContextStatsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.GET_CONTEXT_STATS),
  params: GetContextStatsRequestParamsSchema,
});

export const ContextBreakdownCategorySchema = z.object({
  name: z.string(),
  tokens: z.number(),
  colorKey: z.nativeEnum(ContextCategoryColorKey),
});

const ContextBreakdownSkillEntrySchema = z.object({
  name: z.string(),
  location: z.nativeEnum(SkillLocation),
  tokens: z.number(),
});

const ContextBreakdownMcpServerEntrySchema = z.object({
  name: z.string(),
  toolCount: z.number(),
  tokens: z.number(),
});

const ContextBreakdownDroidEntrySchema = z.object({
  name: z.string(),
  location: z.nativeEnum(DroidLocation),
  tokens: z.number(),
});

const GetContextBreakdownRequestParamsSchema = z.object({});

export const GetContextBreakdownResultSchema = z.object({
  modelId: z.string(),
  modelDisplayName: z.string(),
  contextBudget: z.number(),
  lastCallCompactionTokens: z.number().optional(),
  usedTokens: z.number(),
  freeTokens: z.number(),
  categories: filterInvalidArrayEntries(ContextBreakdownCategorySchema),
  skills: filterInvalidArrayEntries(ContextBreakdownSkillEntrySchema),
  mcpServers: filterInvalidArrayEntries(ContextBreakdownMcpServerEntrySchema),
  droids: filterInvalidArrayEntries(ContextBreakdownDroidEntrySchema),
});

export const GetContextBreakdownRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DroidServerMethod.GET_CONTEXT_BREAKDOWN),
    params: GetContextBreakdownRequestParamsSchema,
  }
);

const KillBackgroundProcessRequestParamsSchema = z.object({
  processId: z.string(),
});

export const KillBackgroundProcessResultSchema = z.object({
  /**
   * False when the session tracks no running process with that ID, or the
   * process could not be signalled.
   */
  killed: z.boolean(),
});

export const KillBackgroundProcessRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DroidServerMethod.KILL_BACKGROUND_PROCESS),
    params: KillBackgroundProcessRequestParamsSchema,
  });

// Submit bug report request (creates and uploads bug report with session data)
const SubmitBugReportRequestParamsSchema = z.object({
  userComment: z.string(),
  clientLogs: z.string().optional(),
  source: BugReportSourceSchema.optional(),
  // Logs from the TUI that filed the report, when the session runs on another
  // machine. Kept apart from clientLogs, which carries web/desktop console logs.
  tuiLogs: z.string().optional(),
});

export const SubmitBugReportResultSchema = z.object({
  bugReportId: z.string(),
});

export const SubmitBugReportRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.SUBMIT_BUG_REPORT),
  params: SubmitBugReportRequestParamsSchema,
});

// Rewind schemas

const GetRewindInfoRequestParamsSchema = z.object({
  sessionId: z.string(),
  messageId: z.string(),
});

export const RewindFileSnapshotSchema = z.object({
  filePath: z.string(),
  contentHash: z.string(),
  size: z.number(),
});

export const RewindFileCreationSchema = z.object({
  filePath: z.string(),
});

export const RewindEvictedFileSchema = z.object({
  filePath: z.string(),
  reason: z.string(),
});

export const GetRewindInfoResultSchema = z.object({
  availableFiles: z.array(RewindFileSnapshotSchema),
  createdFiles: z.array(RewindFileCreationSchema),
  evictedFiles: z.array(RewindEvictedFileSchema),
});

export const GetRewindInfoRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.GET_REWIND_INFO),
  params: GetRewindInfoRequestParamsSchema,
});

const ExecuteRewindRequestParamsSchema = z.object({
  sessionId: z.string(),
  messageId: z.string(),
  filesToRestore: z.array(RewindFileSnapshotSchema),
  filesToDelete: z.array(RewindFileCreationSchema),
  forkTitle: z.string(),
});

export const ExecuteRewindResultSchema = z.object({
  newSessionId: z.string(),
  restoredCount: z.number(),
  deletedCount: z.number(),
  failedRestoreCount: z.number(),
  failedDeleteCount: z.number(),
});

export const ExecuteRewindRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.EXECUTE_REWIND),
  params: ExecuteRewindRequestParamsSchema,
});

// Compact session schemas

const CompactSessionRequestParamsSchema = z.object({
  customInstructions: z.string().optional(),
  mode: z.literal('handoff').optional(),
});

export const CompactSessionResultSchema = z.object({
  newSessionId: z.string(),
  removedCount: z.number(),
});

export const CompactSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.COMPACT_SESSION),
  params: CompactSessionRequestParamsSchema,
});

export const CompactSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: CompactSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ForkSessionResultSchema = z.object({
  newSessionId: z.string(),
});

export const ForkSessionRequestParamsSchema = z.object({
  title: z.string().optional(),
  tags: z
    .array(
      z.object({ name: z.string(), metadata: z.record(z.string()).optional() })
    )
    .optional(),
});

export const ForkSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.FORK_SESSION),
  params: ForkSessionRequestParamsSchema,
});

export const ForkSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ForkSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Rename Session
export const RenameSessionRequestParamsSchema = z.object({
  title: z.string(),
});

export const RenameSessionResultSchema = z.object({
  success: z.boolean(),
});

export const RenameSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.RENAME_SESSION),
  params: RenameSessionRequestParamsSchema,
});

export const RenameSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: RenameSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Cache warmup
export const WarmupCacheRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.WARMUP_CACHE),
  params: z.object({}),
});

export const WarmupCacheResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: z.object({}),
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ClientRequestSchema = z.discriminatedUnion('method', [
  InitializeSessionRequestSchema,
  LoadSessionRequestSchema,
  InterruptSessionRequestSchema,
  CloseSessionRequestSchema,
  KillWorkerSessionRequestSchema,
  AddUserMessageRequestSchema,
  AppendMessagesRequestSchema,
  ResolveQueuedUserMessageRequestSchema,
  UpdateSessionSettingsRequestSchema,
  ChangeWorkingDirectoryRequestSchema,
  ToggleMcpServerRequestSchema,
  AuthenticateMcpServerRequestSchema,
  CancelMcpAuthRequestSchema,
  ClearMcpAuthRequestSchema,
  AddMcpServerRequestSchema,
  RemoveMcpServerRequestSchema,
  ListMcpRegistryRequestSchema,
  ListMcpToolsRequestSchema,
  ListToolsRequestSchema,
  RefreshConnectorToolCatalogRequestSchema,
  ListModelsRequestSchema,
  ListMcpServersRequestSchema,
  ToggleMcpToolRequestSchema,
  SubmitMcpAuthCodeRequestSchema,
  SubmitMcpAuthErrorRequestSchema,
  ListSkillsRequestSchema,
  SetSkillDisabledRequestSchema,
  ListCommandsRequestSchema,
  GetContextStatsRequestSchema,
  GetContextBreakdownRequestSchema,
  SubmitBugReportRequestSchema,
  GetRewindInfoRequestSchema,
  ExecuteRewindRequestSchema,
  CompactSessionRequestSchema,
  ForkSessionRequestSchema,
  RenameSessionRequestSchema,
  WarmupCacheRequestSchema,
  KillBackgroundProcessRequestSchema,
]);

export const InitializeSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: InitializeSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const LoadSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: LoadSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const AddUserMessageResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: AddUserMessageResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const AppendMessagesResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: AppendMessagesResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ResolveQueuedUserMessageResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ResolveQueuedUserMessageResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const InterruptSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: InterruptSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const CloseSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: CloseSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const KillWorkerSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: KillWorkerSessionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const UpdateSessionSettingsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: UpdateSessionSettingsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ChangeWorkingDirectoryResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ChangeWorkingDirectoryResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ToggleMcpServerResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ToggleMcpServerResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const AuthenticateMcpServerResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: AuthenticateMcpServerResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const CancelMcpAuthResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: CancelMcpAuthResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ClearMcpAuthResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ClearMcpAuthResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const AddMcpServerResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: AddMcpServerResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const RemoveMcpServerResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: RemoveMcpServerResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ListMcpRegistryResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ListMcpRegistryResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ListMcpToolsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ListMcpToolsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ListToolsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ListToolsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const RefreshConnectorToolCatalogResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: RefreshConnectorToolCatalogResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ListModelsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ListModelsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ListMcpServersResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ListMcpServersResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ToggleMcpToolResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ToggleMcpToolResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ListSkillsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ListSkillsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const SetSkillDisabledResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: SetSkillDisabledResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ListCommandsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ListCommandsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const GetContextStatsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ContextStatsSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const GetContextBreakdownResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: GetContextBreakdownResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const KillBackgroundProcessResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: KillBackgroundProcessResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const SubmitBugReportResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: SubmitBugReportResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const GetRewindInfoResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: GetRewindInfoResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const ExecuteRewindResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ExecuteRewindResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

// Surface result/params building-blocks that the droid SDK re-exports as part
// of its public schema surface. These names do not match the protocol-manifest
// concrete-schema pattern, so exporting them does not affect the manifest.
export {
  ToggleMcpServerResultSchema,
  AuthenticateMcpServerResultSchema,
  CancelMcpAuthResultSchema,
  ClearMcpAuthResultSchema,
  SubmitMcpAuthCodeResultSchema,
  AddMcpServerResultSchema,
  RemoveMcpServerResultSchema,
  ToggleMcpToolResultSchema,
  ListSkillsResultSchema,
  SetSkillDisabledResultSchema,
  CloseSessionRequestParamsSchema,
  GetContextStatsRequestParamsSchema,
  ListSkillsRequestParamsSchema,
  SubmitBugReportRequestParamsSchema,
  GetRewindInfoRequestParamsSchema,
  ExecuteRewindRequestParamsSchema,
  CompactSessionRequestParamsSchema,
};
