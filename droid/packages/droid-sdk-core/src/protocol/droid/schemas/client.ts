import z from 'zod';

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
import {
  MissionMachinesEditRequestSchema,
  SessionTagPatchSchema,
  SessionTagSchema,
} from '../../session/tags/schema';
import { MessageRole, MessageVisibility } from '../../sessionV2/messages/enums';
import {
  Base64ImageSourceSchema,
  DocCommentThreadRefSchema,
  DocumentSourceSchema,
  FactoryDroidMessageSchema,
  ImageBlockSchema,
  MessageAuthorSchema,
  MessageMentionListSchema,
  MessageReplyToListSchema,
  MessageReactionEmojiSchema,
  MessageSenderSchema,
  ReadDocCommentThreadRefSchema,
  RuntimeContentBlockSchema,
  TextBlockSchema,
  ScriptOracleStateSchema,
  SessionRenameSchema,
} from '../../sessionV2/messages/schemas';
import {
  DroidLocation,
  SettingsLevel,
  SkillFrontmatterIssueCode,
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
  CommandAckSchema,
  DroidInteractionModeSchema,
  JsonRpcBaseNotificationSchema,
  JsonRpcBaseResponseFailureSchema,
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseSuccessSchema,
  ToolExecutionModeSchema,
  wireRole,
} from '../../shared';
import {
  filterInvalidArrayEntries,
  normalizeStartupLoadOptions,
  readableListSchema,
  tolerantPinnedOptional,
} from '../../shared/schemas';
import { ChatSettingsCatalogSchema } from '../../tools/schemas';
import {
  AgentTurnCompletionReason,
  AgentTurnUsageLimit,
  ContextCategoryColorKey,
  ContextMapBlockKind,
  ContextMapItemCompaction,
  ContextStatsAccuracy,
  DecompSessionType,
  DroidClientMethod,
  DroidServerMethod,
  DroidWorkingState,
  InterruptReason,
  MissionState,
  QueuePlacement,
  ResolveQueuedUserMessageAction,
  TaskInvocationStatus,
  WorktreeBranchMode,
  WorktreeLifecycle,
} from '../enums';
import {
  AskUserRequestParamsSchema,
  HookExecutionStartedNotificationSchema,
  McpStatusChangedNotificationSchema,
  MessageReactionsSnapshotSchema,
  PickOptionsRequestParamsSchema,
  QueuedMessagesSnapshotSchema,
  AttentionRequestsSnapshotSchema,
  RequestPermissionRequestParamsSchema,
  SandboxStatusSchema,
  WorkingStateActivitySchema,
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
  /** Set only beside ModelUsageExhausted when the limit was identified. */
  usageLimit: z.nativeEnum(AgentTurnUsageLimit).optional().catch(undefined),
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

export const ContextStatsSchema = z.object({
  used: z.number(),
  remaining: z.number(),
  limit: z.number(),
  // An accuracy a newer droid adds reads as `estimated`: the counts are
  // still usable, and no reader may present them as exact.
  accuracy: z
    .nativeEnum(ContextStatsAccuracy)
    .catch(ContextStatsAccuracy.Estimated),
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

/** The tool-list fields a session request may carry. */
export const ToolOverrideParamsSchema = z.object({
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

/**
 * Why a session's creation starts it, as the first run of its SessionStart
 * hooks reports it: `clear` names the session the new one replaced.
 */
export const SessionStartCauseSchema = z.discriminatedUnion('source', [
  z.object({ source: z.literal('startup') }),
  z.object({ source: z.literal('clear'), previousSessionId: z.string() }),
]);

/**
 * Says that the sender hosts the session on this machine and started the
 * receiver as its worker: the sender holds the session, with the process it
 * started named in that hold, so the receiver takes no hold of its own. The
 * receiver believes it only where the session's hold names the process that
 * started the receiver; from any other sender it changes nothing. The
 * daemon's own initialize and load requests do not accept it.
 */
const HeldBySenderSchema = z.literal(true).optional();

/**
 * What the client that sends an initialize or load request can do. Absence
 * of a member says nothing; there is no `false`.
 */
export const ClientCapabilitiesSchema = z.object({
  /**
   * The client keeps a non-blocking (async) AskUser set open after its turn
   * ends and can answer it later. A session offers non-blocking AskUser only
   * while every client that created or loaded it in its worker declared this.
   */
  nonBlockingAskUser: z.literal(true).optional(),
});

/**
 * Daemon (Hackbot ADR-0011): what Hackbot tells Daemon about a run's sandbox.
 * Source hunters (`code`, `web3`) get the network and their program cache
 * writable; every other airgapped session is offline with it read-only. Host
 * tools are read-only at /opt/hb-tools; nothing of the Operator's home is
 * mounted.
 */
export const HbSandboxSchema = z
  .object({
    allowNetwork: z.boolean().optional(),
    cacheDir: z.string().min(1).optional(),
    toolsDir: z.string().min(1).optional(),
    hostsFile: z.string().min(1).optional(),
    /**
     * Hackbot v7: folders bound at their own host path, so the file tools and
     * commands see the same paths. Set either and the session's folder is no
     * longer bound or allowed on its own.
     */
    readOnlyRoots: z.array(z.string().regex(/^\//)).optional(),
    writableRoots: z.array(z.string().regex(/^\//)).optional(),
    /** Hackbot v7: each command runs in its own transient scope under this user slice. */
    cgroupSlice: z.string().regex(/^[A-Za-z0-9_.-]+\.slice$/).optional(),
    /** Hackbot v7: a warm Cargo build folder kept across a role's candidates. */
    cargoTargetDir: z.string().regex(/^\//).optional(),
    /** Hackbot v8: active surface (`code` | `web3` | `web` | `mobile`) exported as HB_SURFACE for CLI help filtering and inherited by workstream children. */
    surface: z.enum(['code', 'web3', 'web', 'mobile']).optional(),
    /** Hackbot v8 transparent web proxy URL (`http://127.0.0.1:<port>`) exported as HTTP_PROXY/HTTPS_PROXY when `allowNetwork` is true. */
    proxyUrl: z.string().min(1).optional(),
    /** Hackbot v8 combined CA bundle path mounted read-only and exported as SSL_CERT_FILE/REQUESTS_CA_BUNDLE/CURL_CA_BUNDLE/NODE_EXTRA_CA_CERTS/AGENT_BROWSER_CA_CERT. */
    proxyCaFile: z.string().regex(/^\//).optional(),
    /** Optional NO_PROXY override (empty string for local fixture labs so loopback goes through the proxy). */
    proxyNoProxy: z.string().optional(),
    /** Optional isolated HB_SOCKET path (defaults to `/run/hackbot/hb.sock`). */
    socketPath: z.string().regex(/^\//).optional(),
  })
  .strict();

/**
 * Daemon (Hackbot v7/v8): per-session host hook command (`hbStopHook` /
 * `hbPreCompactHook`) run on the host for `hackbot-airgap` sessions only.
 */
export const HbHookSchema = z
  .object({
    command: z.string().min(1),
    timeout: z.number().int().positive().optional(),
  })
  .strict();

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
    /**
     * When true, a replacement `systemPrompt` string also reaches Task
     * subagents (appended after each subagent's role prompt and contract,
     * matching preset `append`). Defaults to false, keeping replacement
     * strings parent-only. Preset `append` always reaches subagents.
     */
    subagentsInheritSystemPrompt: z.boolean().optional(),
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
    hbSandbox: HbSandboxSchema.optional(),
    /**
     * Daemon (Hackbot v7): a Stop hook of this session alone, run on the
     * host even with hooks off or the folder untrusted (`hackbot-airgap`
     * sessions only).
     */
    hbStopHook: HbHookSchema.optional(),
    /**
     * Daemon (Hackbot v8): a PreCompact hook of this session alone (e.g.
     * `hb compact-brief`), inherited by spawned workstream agents and run on
     * the host even when hooks are disabled (`hackbot-airgap` sessions only).
     */
    hbPreCompactHook: HbHookSchema.optional(),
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
     * to the user's settings.json `general.blockOnStartupLoad`.
     */
    blockOnStartupLoad: z.boolean().optional(),
    /** @deprecated Use blockOnStartupLoad; older clients still send this wire key. */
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
     * MCP tools, as `mcp:<server>/<tool>` selectors, that the new session
     * starts with loaded: their schemas are offered from its first request,
     * without a ToolSearch call. The response waits for the named servers to
     * list their tools, for half of `SESSION_INIT_TIMEOUT` at most, and the
     * request is refused with INVALID_PARAMS when an entry is not such a
     * selector, its server has not listed its tools by then (still
     * connecting, failed, or not configured), its server lists no such tool,
     * or the session does not offer the tool to its model (its
     * `restrictToolIds` or `disabledToolIds` removes it, or a connected
     * connector covers it). The refusal's `data` is `{ refused }`, the
     * entries keyed by `malformed`, `unlisted`, `unknown` or `removed`.
     * The server name matches as in `restrictToolIds`. The session records
     * the tools as loaded, so resuming keeps them.
     */
    preloadToolIds: z.array(z.string()).optional(),
    /**
     * When true, start the session in Fusion with the preset lead model, at
     * the requested effort or the preset's. The daemon rejects the request
     * with INVALID_PARAMS when the session is not eligible or an explicit
     * model differs from the lead. Older daemons ignore the field; clients
     * confirm activation from `settings.fusion` in the result.
     */
    fusion: z.boolean().optional(),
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
    /**
     * Transcript events the new session starts with, as the JSONL lines that
     * follow its own session_start. Only the daemon sets this, from a history
     * another daemon sent with `daemon.import_session`; the daemon's own
     * initialize request does not accept it.
     */
    importedHistory: z
      .object({ sourceSessionId: z.string().min(1), events: z.string() })
      .optional(),
    heldBySender: HeldBySenderSchema,
    /**
     * Why the session is created; absent means `startup`. An initialization
     * that loads an existing transcript instead ignores it.
     */
    startCause: SessionStartCauseSchema.optional(),
    clientCapabilities: ClientCapabilitiesSchema.optional(),
  })
  .merge(ToolOverrideParamsSchema)
  .transform(normalizeStartupLoadOptions);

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
    /** Return display-projected messages with large payloads elided. */
    display: z.boolean().optional(),
    /** Serialized message-window byte budget; always includes at least one message. */
    maxBytes: z.number().int().positive().optional(),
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
    heldBySender: HeldBySenderSchema,
    clientCapabilities: ClientCapabilitiesSchema.optional(),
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
   * The person this message is attributed to. The daemon sets it from the
   * delivering connection's verified identity, and drops any value a client
   * sends, except from an agent launching a Task child, which relays the
   * author of the parent turn over its session's own connection or the
   * same-process connection of the process hosting the daemon.
   */
  author: MessageAuthorSchema.optional(),
  /** The messages this message replies to; absent for a top-level message. */
  replyTo: MessageReplyToListSchema,
  /**
   * People the text mentions as `@name`, as the client picked them. The
   * worker stores them with the message after `sanitizeMessageMentions`,
   * which checks names against the text; see {@link MessageMentionSchema}
   * for what the ids are not checked against.
   */
  mentions: MessageMentionListSchema,
  /**
   * The doc comment thread this message sends; the daemon keeps it on the
   * stored message so clients can link the message to the thread.
   */
  docCommentThread: DocCommentThreadRefSchema.optional(),
  /**
   * Display-safe settings operations the user's desktop or web client offers.
   * Omitted keeps the last catalog, `[]` withdraws it, a message with
   * `sender` never sets it, and loading or initializing a session starts
   * with none. Never include secret or current private values.
   */
  chatSettingsCatalog: ChatSettingsCatalogSchema.optional(),
  /**
   * File the user has visible in the client when sending. The agent is told
   * about it on the user turn, once per change.
   */
  activeFile: z.object({ path: z.string() }).optional(),
});

const UserOnlyDroidMessageSchema = FactoryDroidMessageSchema.extend({
  visibility: z.literal(MessageVisibility.UserOnly),
  // Stored messages drop a malformed rename; a sender writing one is rejected.
  sessionRename: SessionRenameSchema.optional(),
});

/**
 * Messages persisted without entering the agent loop. This is for
 * daemon-owned UI history such as commands completed while a session starts.
 */
export const AppendMessagesRequestParamsSchema = z.object({
  messages: z.array(UserOnlyDroidMessageSchema).min(1),
});

const QueuePlacementSchema = z.nativeEnum(QueuePlacement);

const UpdateQueuedUserMessageParamsSchema = z.object({
  requestId: z.string(),
  action: z.literal(ResolveQueuedUserMessageAction.UpdateQueue),
  queuePlacement: QueuePlacementSchema,
});

const DeleteQueuedUserMessageParamsSchema = z.object({
  requestId: z.string(),
  action: z.literal(ResolveQueuedUserMessageAction.Delete),
});

/** What a client sends the daemon to change one of its queued prompts. */
export const ClientResolveQueuedUserMessageParamsSchema = z.discriminatedUnion(
  'action',
  [UpdateQueuedUserMessageParamsSchema, DeleteQueuedUserMessageParamsSchema]
);

/**
 * The person asking to change a queued prompt. The daemon sets it from the
 * connection's verified identity; the session refuses the change when the
 * prompt has a different author. Absent for the session's own account, which
 * may change any prompt.
 */
const QueueResolverSchema = { author: MessageAuthorSchema.optional() };

export const ResolveQueuedUserMessageRequestParamsSchema = z.discriminatedUnion(
  'action',
  [
    UpdateQueuedUserMessageParamsSchema.extend(QueueResolverSchema),
    DeleteQueuedUserMessageParamsSchema.extend(QueueResolverSchema),
  ]
);

export const InterruptSessionRequestParamsSchema = z.object({
  /** Absent means a user stop, the only interrupt older peers send. */
  reason: z.nativeEnum(InterruptReason).optional(),
});

const CloseSessionRequestParamsSchema = z.object({
  reason: z.enum(['clear', 'logout', 'prompt_input_exit', 'other']).optional(),
});

export const CloseSessionResultSchema = z.object({});

export const KillWorkerSessionRequestParamsSchema = z.object({
  workerSessionId: z.string(),
});

export const KillWorkerSessionResultSchema = z.object({});

/** The settings an update can change together, everything but a workstream machine edit. */
export const UpdateSessionSettingsFieldsSchema = z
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
    tags: z
      .array(SessionTagSchema)
      .optional()
      .describe(
        'Replaces the whole tag list. To change only the tags it names, send tagPatch instead; a request carrying both is rejected.'
      ),
    tagPatch: SessionTagPatchSchema.optional(),
    /** Sent only on its own; see {@link UpdateMissionMachinesSettingsSchema}. */
    missionMachines: z.never().optional(),
    compactionTokenLimit: z
      .number()
      .optional()
      .describe(
        'Greater than 0: for zero or a negative number the CLI answers `INVALID_PARAMS`.'
      ),
    compactionThresholdCheckEnabled: z.boolean().optional(),
    /**
     * Explicit tool surface for any model; null returns to the model's
     * default. Applies from the next turn.
     */
    toolExecutionMode: ToolExecutionModeSchema.nullable().optional(),
    /**
     * The person making the change, for the transcript notice a model change
     * leaves. The daemon sets it from the connection's verified identity and
     * drops any value a client sends.
     */
    author: MessageAuthorSchema.optional().catch(undefined),
    /**
     * `true` enters Fusion and applies the preset lead model and effort
     * (INVALID_PARAMS when not eligible); `false` leaves Fusion and keeps the
     * current model. While Fusion is active, a `modelId` that differs from
     * the current model also leaves it; a `reasoningEffort` change applies to
     * the lead and keeps Fusion.
     */
    fusion: z.boolean().optional(),
  })
  .merge(ToolOverrideParamsSchema);

/** Every other setting, declared absent so a machine edit goes alone. */
const otherSettingsAbsent = {
  modelId: z.never().optional(),
  reasoningEffort: z.never().optional(),
  autonomyMode: z.never().optional(),
  interactionMode: z.never().optional(),
  autonomyLevel: z.never().optional(),
  specModeModelId: z.never().optional(),
  specModeReasoningEffort: z.never().optional(),
  missionSettings: z.never().optional(),
  tags: z.never().optional(),
  tagPatch: z.never().optional(),
  compactionTokenLimit: z.never().optional(),
  compactionThresholdCheckEnabled: z.never().optional(),
  toolExecutionMode: z.never().optional(),
  additionalToolIds: z.never().optional(),
  enabledToolIds: z.never().optional(),
  disabledToolIds: z.never().optional(),
  restrictToolIds: z.never().optional(),
  fusion: z.never().optional(),
} satisfies Record<
  Exclude<
    keyof typeof UpdateSessionSettingsFieldsSchema.shape,
    'missionMachines' | 'author'
  >,
  z.ZodOptional<z.ZodNever>
>;

/**
 * A workstream machine edit, applied to the orchestrator's current tags. It
 * goes alone, so no other setting can be half-applied beside a refused edit.
 */
export const UpdateMissionMachinesSettingsSchema = z.object({
  missionMachines: MissionMachinesEditRequestSchema,
  // Not a setting: the daemon attaches it to every update it forwards.
  author: UpdateSessionSettingsFieldsSchema.shape.author,
  ...otherSettingsAbsent,
});

export const UpdateSessionSettingsRequestParamsSchema = z.union([
  UpdateSessionSettingsFieldsSchema,
  UpdateMissionMachinesSettingsSchema,
]);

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
    subagentsInheritSystemPrompt: z.boolean().optional(),
    /**
     * Present only when the session may use Fusion: `true` while active,
     * `false` while available but off. Absent (ineligible session or older
     * daemon) means clients hide Fusion.
     */
    fusion: z.boolean().optional(),
    /** Read-only workflow state derived from the session's migration activation record. */
    migrationActive: z.boolean().optional(),
    /**
     * The active migration's records directory on the session's machine;
     * absent while inactive and on older CLIs.
     */
    migrationDirectory: z.string().optional(),
    /**
     * The workstream's shared folder on the session's machine. The daemon sets
     * it on an orchestrator's load result when the folder is a local
     * directory; absent otherwise and from older daemons.
     */
    sharedFolderPath: z.string().optional(),
    /**
     * Whether the daemon's session cloud sync carries the session's contents
     * off its machine, as the daemon resolves it from the session's tags and
     * the user, organization, project and session settings. The daemon sets
     * it on initialize and load results; absent from older daemons, which
     * clients treat as not synced.
     */
    contentsCloudSync: z.boolean().optional().catch(undefined),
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
  /** Whether `session.messages` is a trailing window of a longer history. */
  hasOlderMessages: z.boolean().optional(),
  mcpServers: McpServersSchema.optional(),
  settings: SessionSettingsSchema,
  gitRepo: GitRepoInfoSchema.optional(),
  availableModels: filterInvalidArrayEntries(ModelMetadataSchema).optional(),
  worktree: SessionWorktreeInfoSchema.optional().catch(undefined),
  /**
   * The runner refuses a resolve_queued_user_message whose author did not
   * queue the message. Omitted by older runners, which ignore the author.
   */
  enforcesQueueOwnership: z.boolean().optional(),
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
  // A live session serves its messages from memory, with the in-flight reply's
  // open blocks still flagged as streaming.
  session: SessionSchema.extend({
    messages: filterInvalidArrayEntries(
      FactoryDroidMessageSchema.extend({
        content: z.array(RuntimeContentBlockSchema),
      })
    ),
  }),
  /** The oracle's rows for every Script of the session still streaming or running, by Script tool use id. */
  scriptOracles: z.record(ScriptOracleStateSchema).optional(),
  /** Exact durable outcome requested by agentTurnOutcomeTurnId, if requested. */
  agentTurnOutcome: AgentTurnOutcomeSchema.nullable()
    .optional()
    .catch(undefined),
  /** The last appended turn receipt for an idle session, or null if none. */
  latestAgentTurnOutcome: AgentTurnOutcomeSchema.nullable()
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
  activity: WorkingStateActivitySchema,
  // The session's queue at load time, as queued_messages_changed reports it.
  // Omitted by older runners, which never send that notification.
  queuedMessagesSnapshot:
    QueuedMessagesSnapshotSchema.optional().catch(undefined),
  // As on the initialize_session result.
  enforcesQueueOwnership: z.boolean().optional(),
  // Every reaction on the session's messages at load time; message_reactions_changed
  // reports later changes. Omitted by older runners and when there are none.
  messageReactions: MessageReactionsSnapshotSchema.optional().catch(undefined),
  // The session's doc requests at load time, as attention_requests_changed
  // reports them. Omitted by older runners.
  pendingAttentionRequests:
    AttentionRequestsSnapshotSchema.optional().catch(undefined),
  queuedMessages: z
    .array(
      AddUserMessageRequestParamsSchema.extend({
        requestId: z.string(),
        docCommentThread: tolerantPinnedOptional(
          ReadDocCommentThreadRefSchema.optional()
        ),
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
  availableModels: filterInvalidArrayEntries(ModelMetadataSchema).optional(),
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
  // Share of the context window the latest call filled (0-1). Present
  // whenever lastCallTokenUsage is known; meters fall back to it when the
  // viewer may not see that call's token counts and they arrive as zeros.
  contextUsageRatio: z.number().min(0).optional().catch(undefined),
  // Mission state (only for orchestrator sessions with active missions)
  mission: MissionStateSchema.optional().catch(undefined),
  // Session type for mission decomposition (orchestrator or worker)
  decompSessionType: DecompSessionTypeSchema.optional().catch(undefined),
  // Persisted summaries for subagents this session spawned (Task tool).
  subagentInvocations: z
    .array(SubagentInvocationSummarySchema)
    .optional()
    .catch(undefined),
  // The newest Task invocation running this session, when it is itself a Task
  // child, so a client that attaches after the child's turn ended still
  // settles its status. A status added later reads as absent rather than as
  // some known status, and the reader then leaves the child's summary alone.
  taskInvocation: SubagentInvocationSummarySchema.extend({
    status: z.nativeEnum(TaskInvocationStatus).optional().catch(undefined),
  })
    .optional()
    .catch(undefined),
});

/**
 * A load's result as the agent publishes it in the session's notification
 * stream. `streaming` is present while an assistant message is in progress:
 * `blockIndices[i]` is the block index the deltas of that message's
 * `content[i]` carry. Null marks a block no delta continues, such as a tool
 * call. Whether a block is still open is its own `isStreaming`.
 *
 * A page also holds what the stream told its listeners before it and no
 * other field restates, each as its own notification carries it:
 * `mcpStatus` is the `mcp_status_changed` the agent published last, absent
 * when it has published none, and `hiddenThroughMessageId` is the display
 * boundary of the last `session_compacted`, null when the session has none.
 * `runningHooks` is each `hook_execution_started` published during the load
 * with no `hook_execution_completed` after it, in the order published. A
 * reader treats an omitted boundary as null and omitted hooks as none.
 */
export const SessionPageSchema = LoadSessionResultSchema.extend({
  // The reply's schema bounds this from above; a reader must not.
  updatedAt: z
    .number()
    .int()
    .nonnegative()
    .describe('Unix epoch seconds')
    .optional(),
  streaming: z
    .object({
      messageId: z.string(),
      blockIndices: z.array(z.number().nullable()),
    })
    .optional(),
  mcpStatus: McpStatusChangedNotificationSchema.optional().catch(undefined),
  hiddenThroughMessageId: z.string().nullable().default(null),
  runningHooks: readableListSchema(
    HookExecutionStartedNotificationSchema
  ).default([]),
});

export const SessionPageNotificationSchema =
  JsonRpcBaseNotificationSchema.extend({
    method: z.literal(DroidClientMethod.SESSION_PAGE),
    params: z.object({
      /** The `droid.load_session_page` request this page answers. */
      requestId: z.string(),
      page: SessionPageSchema,
    }),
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

export const LoadSessionPageRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.LOAD_SESSION_PAGE),
  params: LoadSessionRequestParamsSchema,
});

/**
 * Asks a worker to close its session so its host can unload it. A worker
 * with nothing in flight closes the session as close_session does, refusing
 * every other request it reads until it has answered.
 *
 * - The empty result: the worker agreed and is stopping. Its session is
 *   closed, or its close failed and the worker stops without it; to its
 *   caller it is gone either way.
 * - CONFLICT: nothing changed, and the worker can be asked again. A worker
 *   that a failed close_session left closing declines every unload; it is
 *   sent close_session again, or closed.
 * - METHOD_NOT_FOUND: the worker predates this request; nothing changed.
 *
 * Two things the worker holds are not work in flight, and are dropped with
 * it: context a finished SessionStart hook left for the session's next
 * prompt (the session's next load runs its SessionStart hooks again, with
 * source `resume`), and an organization-settings refresh.
 */
export const UnloadSessionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.UNLOAD_SESSION),
  params: z.object({}),
});

export const AddUserMessageRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.ADD_USER_MESSAGE),
  params: AddUserMessageRequestParamsSchema,
});

/**
 * Hands the worker one event an automation's sender composed, under the id
 * its sender keeps across every resend. Only the daemon that hosts the
 * worker sends it. The worker takes the text as an Automation prompt nobody
 * typed into the session: it waits on the worker's queue apart from the
 * person's queued messages, joins a running turn at its next steering point
 * or opens its own, and no command, skill or `@path` in it is read.
 *
 * The empty result is the worker's acknowledgement that it holds the event,
 * or already held or finished a turn under the id. It is not a receipt: the
 * event's row in the transcript is. An error says the worker took nothing:
 * the session is another or closing, the id is reserved, or the session
 * already holds as many waiting events as it takes.
 */
export const AdmitSessionEventRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.ADMIT_SESSION_EVENT),
  params: z.object({
    sessionId: z.string().min(1),
    messageId: z.string().min(1),
    text: z.string().min(1),
  }),
});

/**
 * Takes back an event an `admit_session_event` handed over, while it still
 * waits on the worker's queue. Only the daemon that hosts the worker sends
 * it. `withdrawn` is true when this request removed the event, with nothing
 * recorded under its id, and false when no event under the id waits: a turn
 * already took it, or none was handed over.
 */
export const WithdrawSessionEventRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DroidServerMethod.WITHDRAW_SESSION_EVENT),
    params: z.object({ messageId: z.string().min(1) }),
  });

export const WithdrawSessionEventResultSchema = z.object({
  withdrawn: z.boolean(),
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
  workingDirectory: z
    .string()
    .describe(
      'Not blank: for an empty or whitespace-only string the CLI answers `INVALID_PARAMS`.'
    ),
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
  url: McpHttpServerConfigFieldsSchema.shape.url.describe(
    'A nonempty string is required when `type` is `"http"` or `"sse"`: without it the CLI answers `INVALID_PARAMS`.'
  ),
  headers: z.record(z.string()).optional(),
  oauth: McpOAuthConfigSchema.optional(),
});

const McpStdioServerAddFieldsSchema = McpStdioServerConfigFieldsSchema.extend({
  command: McpStdioServerConfigFieldsSchema.shape.command.describe(
    'A nonempty string is required when `type` is `"stdio"`: without it the CLI answers `INVALID_PARAMS`.'
  ),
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

/** The RFC 9207 `iss` parameter as read from an authorization redirect. */
export const AuthorizationResponseIssuerParameterSchema = z.object({
  iss: z.string().optional(),
});

// Submit MCP auth code (for remote sessions)
export const SubmitMcpAuthCodeRequestParamsSchema = z.object({
  serverName: McpServerNameSchema,
  code: z.string(),
  state: z.string(),
  /**
   * The RFC 9207 `iss` parameter of the authorization redirect. Present with
   * no `iss` when the redirect had none; omitted when the sender did not read
   * the redirect's parameters, so the receiver cannot tell whether `iss` was
   * sent.
   */
  issuerParameter: AuthorizationResponseIssuerParameterSchema.optional(),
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
  /**
   * The RFC 9207 `iss` parameter of the error redirect, with the same
   * meaning as on {@link SubmitMcpAuthCodeRequestParamsSchema}, so a
   * mixed-up provider's error is never reported as this sign-in's result.
   */
  issuerParameter: AuthorizationResponseIssuerParameterSchema.optional(),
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
  UpdateSessionSettingsFieldsSchema.pick({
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

export const ExecToolInfoWithSchemasSchema = ExecToolInfoSchema.extend({
  schemas: ToolSchemasSchema,
});

export const ListToolsResultWithSchemasSchema = wireRole(
  ListToolsResultSchema.extend({
    tools: filterInvalidArrayEntries(ExecToolInfoWithSchemasSchema),
  }),
  'read'
);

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
  /**
   * Lists only the effective skill with this name, so a caller can load one
   * skill's `content` and `resources` without the whole catalog. Older
   * droids ignore it and list every skill.
   */
  skillName: z.string().optional(),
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

const SkillFrontmatterIssueSchema = z.object({
  /**
   * The rejected field and any list index, or `<root>` for the frontmatter
   * as a whole.
   */
  path: z.string(),
  // A code a newer droid adds still reads as a generic rejection.
  code: z
    .nativeEnum(SkillFrontmatterIssueCode)
    .catch(SkillFrontmatterIssueCode.Invalid),
  expected: z.string().optional(),
});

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
  /**
   * Why the SKILL.md frontmatter was rejected, which keeps the skill from
   * loading: field paths and codes only, never values. Older droids omit it.
   */
  frontmatterIssues: readableListSchema(SkillFrontmatterIssueSchema)
    .optional()
    .catch(undefined),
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

const ContextMapItemSchema = z.object({
  label: z.string(),
  tokens: z.number(),
  /** 1-based user turn the item arrived in; absent for session-wide parts. */
  turn: z.number().optional(),
  compaction: z
    .nativeEnum(ContextMapItemCompaction)
    .optional()
    .catch(undefined),
});

/** One tile of the `/context` map; its tokens are the sum of its items. */
export const ContextMapBlockSchema = z.object({
  id: z.string(),
  label: z.string(),
  kind: z.nativeEnum(ContextMapBlockKind),
  items: z.array(ContextMapItemSchema),
});

/**
 * Every part of the context window as blocks of items, stable parts first:
 * the window the next request sends. What arrived with or after the latest
 * compaction is tagged `Added`.
 */
const ContextMapSchema = z.object({
  blocks: filterInvalidArrayEntries(ContextMapBlockSchema),
  /** The latest compaction; absent when the session has not compacted. */
  compaction: z
    .object({
      /** When the latest compaction ran, in epoch milliseconds. */
      createdAt: z.number(),
      /** History messages it folded away, not tokens or map items. */
      removedCount: z.number(),
      /**
       * The window as the compaction found it, read from the transcript:
       * the conversation the replaced request carried, with what the
       * compaction folded tagged `Summarized`. The transcript records no
       * system prompt or tool schema, so it holds none.
       */
      before: filterInvalidArrayEntries(ContextMapBlockSchema),
      /**
       * The conversation the request the compaction produced carried, in
       * tokens: the before blocks' untagged items plus what the compaction
       * put in. With the before blocks it bounds what the compaction did,
       * whatever arrived since.
       */
      producedTokens: z.number(),
    })
    .optional(),
});

const GetContextBreakdownRequestParamsSchema = z.object({});

export const GetContextBreakdownResultSchema = z.object({
  modelId: z.string(),
  modelDisplayName: z.string(),
  contextBudget: z.number(),
  lastCallCompactionTokens: z.number().optional(),
  // Share of contextBudget the latest call filled (0-1); stands in for
  // lastCallCompactionTokens when the viewer may not see that call's counts.
  contextUsageRatio: z.number().min(0).optional().catch(undefined),
  usedTokens: z.number(),
  freeTokens: z.number(),
  categories: filterInvalidArrayEntries(ContextBreakdownCategorySchema),
  skills: filterInvalidArrayEntries(ContextBreakdownSkillEntrySchema),
  mcpServers: filterInvalidArrayEntries(ContextBreakdownMcpServerEntrySchema),
  droids: filterInvalidArrayEntries(ContextBreakdownDroidEntrySchema),
  map: ContextMapSchema.optional(),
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

const ClearAttentionRequestRequestParamsSchema = z.object({
  requestId: z.string().min(1),
});

/** Empty: a request the session no longer holds is already cleared. */
export const ClearAttentionRequestResultSchema = z.object({});

export const ClearAttentionRequestRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DroidServerMethod.CLEAR_ATTENTION_REQUEST),
    params: ClearAttentionRequestRequestParamsSchema,
  });

/** What a client sends the daemon to add or take back one of its reactions. */
export const ClientMessageReactionParamsSchema = z.object({
  messageId: z.string().min(1),
  emoji: MessageReactionEmojiSchema,
});

/**
 * The daemon sets `author` from the connection's verified identity; the
 * session records the reaction as that person's.
 */
const MessageReactionRequestParamsSchema =
  ClientMessageReactionParamsSchema.extend({ author: MessageAuthorSchema });

/**
 * Adding a reaction the person already has, or taking back one they do not,
 * succeeds and changes nothing.
 */
export const MessageReactionResultSchema = z.object({});

export const AddMessageReactionRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.ADD_MESSAGE_REACTION),
  params: MessageReactionRequestParamsSchema,
});

export const RemoveMessageReactionRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DroidServerMethod.REMOVE_MESSAGE_REACTION),
    params: MessageReactionRequestParamsSchema,
  });

const GetBackgroundWorkRequestParamsSchema = z.object({
  sessionId: z.string(),
});

const GetBackgroundWorkResultSchema = z.object({
  // What a load result's `backgroundWork` reports, counted when asked.
  // Absent when the runner could not count.
  backgroundWork: z.number().int().nonnegative().optional(),
});

export const GetBackgroundWorkRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.GET_BACKGROUND_WORK),
  params: GetBackgroundWorkRequestParamsSchema,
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

// Shared-copy summary schemas

/**
 * Summarizes the session the way `/handoff` does, without writing anything.
 * Refused with `CONFLICT` while a turn is running.
 */
const GetHandoffSummaryRequestParamsSchema = z.object({});

export const GetHandoffSummaryResultSchema = z.object({
  /**
   * The `compaction_state` event `/handoff` would have written, without the
   * fields that describe this machine.
   */
  compactionState: z
    .object({ type: z.literal('compaction_state'), summaryText: z.string() })
    .passthrough(),
});

export const GetHandoffSummaryRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DroidServerMethod.GET_HANDOFF_SUMMARY),
  params: GetHandoffSummaryRequestParamsSchema,
});

export const GetHandoffSummaryResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: GetHandoffSummaryResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

/** Writes the short summary people joining a shared copy read first. */
const SummarizeForMembersRequestParamsSchema = z.object({
  /** The handoff summary, the only thing the people summary is written from. */
  handoffSummary: z.string().min(1),
});

export const SummarizeForMembersResultSchema = z.object({
  text: z.string().min(1),
});

export const SummarizeForMembersRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DroidServerMethod.SUMMARIZE_FOR_MEMBERS),
    params: SummarizeForMembersRequestParamsSchema,
  }
);

export const SummarizeForMembersResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: SummarizeForMembersResultSchema,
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
  title: z
    .string()
    .describe(
      'Not blank: for an empty or whitespace-only title the CLI answers `INVALID_PARAMS`.'
    ),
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
  LoadSessionPageRequestSchema,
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
  GetHandoffSummaryRequestSchema,
  SummarizeForMembersRequestSchema,
  ForkSessionRequestSchema,
  RenameSessionRequestSchema,
  WarmupCacheRequestSchema,
  KillBackgroundProcessRequestSchema,
  GetBackgroundWorkRequestSchema,
  UnloadSessionRequestSchema,
  AdmitSessionEventRequestSchema,
  WithdrawSessionEventRequestSchema,
  AddMessageReactionRequestSchema,
  RemoveMessageReactionRequestSchema,
  ClearAttentionRequestRequestSchema,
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

/** The page itself precedes this reply as a `droid.session_page`. */
export const LoadSessionPageResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: CommandAckSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const UnloadSessionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: z.object({}),
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const AdmitSessionEventResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: z.object({}),
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const WithdrawSessionEventResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: WithdrawSessionEventResultSchema,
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

export const ClearAttentionRequestResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: ClearAttentionRequestResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const MessageReactionResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: MessageReactionResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const GetBackgroundWorkResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: GetBackgroundWorkResultSchema,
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
  GetHandoffSummaryRequestParamsSchema,
  SummarizeForMembersRequestParamsSchema,
};
