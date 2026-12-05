import { z } from 'zod';

import {
  ROUTER_MODEL_IDS,
  ApiProvider,
  CUSTOM_MODEL_ID_PREFIX,
  isCustomModelID,
  ModelID,
  ModelProvider,
  ReasoningEffort,
  ThinkingDisplay,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  type BuiltInModelID,
  type ConcreteModelID,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  MissionMachineComputerSizeSchema,
  SessionArtifactsSchema,
  SessionTagSchema,
  SessionWorktreeMetadataSchema,
  SystemPromptConfigSchema,
  TokenUsageSchema as ProtocolTokenUsageSchema,
} from '@factory/droid-sdk-core/protocol/session';
import {
  AutonomyLevel,
  readableListSchema,
  ToolExecutionModeSchema,
} from '@factory/droid-sdk-core/protocol/shared';

import { RoutingReason } from '../../api/analytics/enums';
import { CodeChannelDiffConfigSchema } from '../../api/remote-delegations/schema';
import { SessionDefaultSettingsSchema } from '../../settings/schema';

// common cannot export functions (no-restricted-syntax) or import @factory/utils,
// so this concrete-id check is local to the schema layer.
function isBuiltInModelIDValue(raw: string): raw is BuiltInModelID {
  for (const id of Object.values(ModelID)) {
    if (id === raw) return !ROUTER_MODEL_IDS.some((r) => r === id);
  }
  return false;
}

const FactoryRouterConcreteModelInputSchema = z
  .object({
    modelId: z.string().transform((s, ctx): ConcreteModelID => {
      // The bare prefix names no model, so it cannot be a pick.
      if (
        isBuiltInModelIDValue(s) ||
        (isCustomModelID(s) && s !== CUSTOM_MODEL_ID_PREFIX)
      ) {
        return s;
      }
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `Expected a built-in (non-router) or custom model id, got: ${s}`,
      });
      return z.NEVER;
    }),
    // Older CLIs persisted this registry-derived field in each router option.
    // Accept it during migration, but strip it so send-time provider routing is
    // the only authority after settings are loaded or saved again.
    apiProvider: z.nativeEnum(ApiProvider).optional(),
    reasoningEffort: z.nativeEnum(ReasoningEffort),
  })
  .strict();

const FactoryRouterConcreteModelSchema =
  FactoryRouterConcreteModelInputSchema.transform(
    ({ modelId, reasoningEffort }) => ({ modelId, reasoningEffort })
  );

/**
 * Cached router pick. modelId narrows to a built-in id, or a custom id for
 * an organization's custom Auto Model candidate, at parse time. CLIs that
 * predate custom candidates reject a custom pick and re-route through the
 * `.catch` on the session-settings field.
 *
 * `reason` is required: every write of a pick also decides why it was made,
 * so a pick without one cannot exist. A cache entry written before the field
 * existed fails this parse and is re-routed once (see the `.catch` on the
 * session-settings field), which is the intended migration.
 */
export const EffectiveFactoryRouterModelSchema =
  FactoryRouterConcreteModelInputSchema.extend({
    fallbacks: z.array(FactoryRouterConcreteModelSchema).optional(),
    reason: z.nativeEnum(RoutingReason),
  })
    .strict()
    .transform(({ modelId, reasoningEffort, fallbacks, reason }) => ({
      modelId,
      reasoningEffort,
      reason,
      ...(fallbacks !== undefined ? { fallbacks } : {}),
    }));

/**
 * Model slots a refusal retry moved from `fromModel` to `toModel`, with the
 * configured model each moved slot held (`restore`), which may be Auto Model.
 */
export const RefusalPinSchema = z.object({
  fromModel: z.string(),
  toModel: z.string(),
  restore: z.object({
    model: z.string().optional(),
    specModeModel: z.string().optional(),
  }),
});

/** A reasoning effort that reads as unset when missing or unrecognized. */
export const OptionalReasoningEffortSchema = z
  .nativeEnum(ReasoningEffort)
  .optional()
  .catch(undefined);

/**
 * Model slots the Droid Core overage swap moved to Droid Core, with the
 * configured value each slot held before (`restore`), which may be Auto Model.
 */
export const StandardModelsToRestoreSchema = z.object({
  restore: z.object({
    model: z.string().optional(),
    reasoningEffort: OptionalReasoningEffortSchema,
    specModeModel: z.string().optional(),
    specModeReasoningEffort: OptionalReasoningEffortSchema,
    // A Workstreams orchestrator's agent model and effort, from its tag;
    // null when agents inherited the orchestrator's model.
    agentModel: z.string().nullable().optional(),
    agentReasoningEffort: OptionalReasoningEffortSchema,
  }),
});

// New target kinds and removal modes must stay readable without changing a
// resumed session's prompt. Every level keeps unknown fields, which only a
// newer writer adds, so an older reader saving settings never drops them.
const MissionPromptMachineTargetSchema = z
  .object({
    kind: z.string(),
    computerId: z.string().optional(),
    templateId: z.string().optional(),
    size: MissionMachineComputerSizeSchema.optional().catch(undefined),
  })
  .passthrough();

/**
 * The machines an orchestrator's Machines prompt section was rendered from,
 * persisted when captured so a resumed session renders the same section. It
 * is captured again only at a new compaction summary, which drops the
 * machines notices sent before it. Prompt data only, never an execution
 * target: spawning and edits read the live mission tag. A capture copies only
 * the fields the prompt reads.
 */
export const MissionMachinesPromptBaselineSchema = z
  .object({
    machines: readableListSchema(
      z
        .object({
          label: z.string(),
          target: MissionPromptMachineTargetSchema,
          description: z.string().optional(),
        })
        .passthrough()
    ),
    defaultMachineLabel: z.string().optional(),
    removedMachines: readableListSchema(
      z
        .object({
          label: z.string(),
          mode: z.string(),
          deadline: z.number().optional(),
          // Opaque like the tag's, so a kind or field this version doesn't
          // know stays. Readers parse it again, including an environment's
          // size, which tells which of its sizes was removed.
          target: z.object({ kind: z.string() }).passthrough().optional(),
        })
        .passthrough()
    ),
    /** The compaction summary this was captured at; absent before the first. */
    compactionSummaryId: z.string().optional(),
    /** When this was captured, in epoch milliseconds. */
    capturedAt: z.number().optional(),
  })
  .passthrough();

/**
 * Settings that stay on the machine that wrote them: session-local routing state
 * whose value is meaningless, or actively misleading, anywhere else. The public
 * v0 session shape omits these. The router's resolved pick
 * (`effectiveFactoryRouterModel`) is deliberately not here: it is the
 * session's served model and must reach the cloud record. The v0 schemas
 * omit it separately because it is daemon-owned, not caller-settable.
 */
export const LOCAL_ONLY_SESSION_SETTINGS_KEYS = {
  codeChannelDiff: true,
  promptCacheKey: true,
  byokUnmappedNoticeModelIds: true,
  cloudSyncBackfillPending: true,
  transcriptSyncPaused: true,
  refusalPin: true,
  standardModelsToRestoreWhenUsageIsAvailable: true,
  btwSource: true,
  notifiedUntrustedFolders: true,
  fusion: true,
} as const;

/**
 * Settings excluded from the backend settings projection. System prompts (and
 * the subagent inheritance toggle paired with them) remain local because
 * prompts may contain sensitive user instructions. Artifacts sync through their
 * own lane onto the session record's top-level `artifacts` field, so they never
 * ride along inside the remote `sessionSettings` blob.
 */
export const CLOUD_SYNC_OMITTED_SESSION_SETTINGS_KEYS = {
  ...LOCAL_ONLY_SESSION_SETTINGS_KEYS,
  providerRoutingClaim: true,
  systemPrompt: true,
  subagentsInheritSystemPrompt: true,
  artifacts: true,
} as const;

/**
 * Session settings schema.
 * Settings persisted to .settings.json for each session.
 */
export const SessionSettingsSchema = SessionDefaultSettingsSchema.extend({
  // catch keeps a stale/legacy value (e.g. a persisted combined AutonomyMode
  // string like "normal", predating the interactionMode/autonomyLevel split)
  // from failing the whole settings parse; matches the same tolerance this
  // field already gets in the droid-sdk-core protocol schemas. Scoped to this
  // persisted-session schema only: the base SessionDefaultSettingsSchema keeps
  // strict validation for API writes (managed settings, user session defaults).
  autonomyLevel: z.nativeEnum(AutonomyLevel).optional().catch(undefined),
  /** Internal Slack delegation state, not a user preference or CLI/desktop setting. */
  codeChannelDiff: CodeChannelDiffConfigSchema.optional().catch(undefined),
  providerLock: z.nativeEnum(ModelProvider).optional(),
  providerLockTimestamp: z.string().optional(),
  apiProviderLock: z.nativeEnum(ApiProvider).optional(),
  /**
   * `prompt_cache_key` this session sends instead of its own id, kept for the
   * session's life. `fork`: a fork that continues its source's conversation
   * shares the source's key, so its first request reads the history the
   * source cached, and never hands it on. `handoff`: a fresh session took
   * over the key of the user's finished session on this machine, and hands
   * it on again when it ends.
   */
  promptCacheKey: z
    .object({ key: z.string(), source: z.enum(['fork', 'handoff']) })
    .optional()
    .catch(undefined),
  /**
   * Thinking display pinned at session creation, or at the first user turn of
   * an older session once the progress updates flag is on. It sets the
   * requested display and the AskUser description, so once set it stays fixed:
   * changing tools mid-way can invalidate the session's earlier signed
   * thinking. Task subagents and remotely viewed sessions never gain one later.
   * Absent sessions keep the registry display and the unpinned AskUser
   * description.
   */
  thinkingDisplay: z.nativeEnum(ThinkingDisplay).optional().catch(undefined),
  /**
   * Saved by older CLIs, which offered Anthropic sessions that have it AskUser's
   * `questions` shape and the others the `questionnaire` string. Nothing
   * reads it now: every model is offered `questions`. Declared so this CLI's
   * load and save keep an older CLI's value, which that CLI still reads, and
   * so the v0 API shapes can omit it by name; forks inherit it.
   */
  claudeAskUserQuestions: z.boolean().optional().catch(undefined),
  /**
   * Set when the session is created; forks inherit it. Anthropic sessions with
   * it get the progress-update cadence prompt and the quiet-turn reminder.
   * Fixed for the session's life so its system prompt, and the prompt cache,
   * never change mid-session.
   */
  claudeProgressUpdateCadence: z.boolean().optional().catch(undefined),
  /**
   * Saved by older CLIs, which fixed workstream tasks per session. Nothing
   * reads it now: task tools follow the live flag, and forks clear it.
   * Declared so this CLI's load and save keep an older CLI's value instead of
   * stripping it, and so the v0 API shapes can omit it by name.
   */
  workstreamTasks: z.boolean().optional().catch(undefined),
  assistantActiveTimeMs: z.number().optional(),
  tokenUsage: ProtocolTokenUsageSchema.optional(),
  inclusiveTokenUsage: ProtocolTokenUsageSchema.optional(),
  lastCallTokenUsage: ProtocolTokenUsageSchema.pick({
    inputTokens: true,
    outputTokens: true,
    cacheReadTokens: true,
  }).optional(),
  childInclusiveTokenUsageBySessionId: z
    .record(ProtocolTokenUsageSchema)
    .optional(),

  /**
   * ISO timestamp when the session was archived.
   * Presence indicates archived status (omit to unarchive).
   */
  archivedAt: z.string().optional(),

  /** Session tags for categorization */
  tags: z.array(SessionTagSchema).optional(),

  /** Machines prompt data, kept until the next compaction; unreadable snapshots are captured again. */
  missionMachinesPromptBaseline:
    MissionMachinesPromptBaselineSchema.optional().catch(undefined),

  /**
   * Integration artifacts this session created (pull requests, issues,
   * pages), recorded from creating tool calls. Session metadata rather than a
   * preference; it lives here because this file is the session's local
   * metadata sidecar. An invalid block drops only this field.
   */
  artifacts: SessionArtifactsSchema.optional().catch(undefined),

  /**
   * Git worktree metadata used to restore sidebar project hierarchy. An
   * invalid block (stale shape, hand-edited file) drops only this field:
   * failing the whole settings parse would also lose tags/archivedAt.
   */
  worktree: SessionWorktreeMetadataSchema.optional().catch(undefined),

  /** Additional tool IDs enabled for this session */
  enabledToolIds: z.array(z.string()).optional(),

  /** Tool IDs explicitly disabled for this session */
  disabledToolIds: z.array(z.string()).optional(),

  /**
   * Restrictive allowlist: when set, the agent may only use these tools
   * (pure intersection, no permission elevation).
   */
  restrictToolIds: z.array(z.string()).optional(),

  /**
   * Daemon (Hackbot ADR-0003): per-session skill allowlist. When set, only
   * skills with these names resolve in this session (an empty list allows
   * none); absent, every skill resolves as before.
   */
  allowedSkills: z.array(z.string()).optional(),

  /**
   * Daemon (Hackbot ADR-0003): per-session Droid Shield override. Absent,
   * the session follows `general.enableDroidShield`.
   */
  droidShieldEnabled: z.boolean().optional(),

  /**
   * Daemon (Hackbot ADR-0003): the session's own sandbox profile, set once at
   * creation. `hackbot-airgap` confines this session's tools
   * (`src/sandbox/hackbotAirgap.ts`) without touching the process-wide
   * `general.sandbox` other sessions run under.
   */
  sandboxProfile: z.literal('hackbot-airgap').optional(),

  /**
   * Daemon (Hackbot ADR-0003): the run's Hackbot capability token, handed to
   * `hackbot-airgap` commands as `HB_CAP_TOKEN` and to nothing else.
   */
  hbCapToken: z.string().optional(),

  /**
   * Daemon (Hackbot ADR-0011): the run's sandbox: network for source hunters,
   * its program cache, the read-only tools folder, a hosts file.
   */
  hbSandbox: z.object({ allowNetwork: z.boolean().optional(), cacheDir: z.string().min(1).optional(), toolsDir: z.string().min(1).optional(), hostsFile: z.string().min(1).optional(), readOnlyRoots: z.array(z.string().regex(/^\//)).optional(), writableRoots: z.array(z.string().regex(/^\//)).optional(), cgroupSlice: z.string().regex(/^[A-Za-z0-9_.-]+\.slice$/).optional(), cargoTargetDir: z.string().regex(/^\//).optional(), surface: z.enum(['code', 'web3', 'web', 'mobile']).optional(), proxyUrl: z.string().min(1).optional(), proxyCaFile: z.string().regex(/^\//).optional(), proxyNoProxy: z.string().optional(), socketPath: z.string().regex(/^\//).optional() }).strict().optional(),

  /**
   * Daemon (Hackbot v7): a Stop hook of this session alone (Hackbot's
   * coverage check), run on the host even when hooks are off or the folder
   * is untrusted, for a `hackbot-airgap` session only.
   */
  hbStopHook: z.object({ command: z.string().min(1), timeout: z.number().int().positive().optional() }).strict().optional(),

  /**
   * Daemon (Hackbot v8): a PreCompact hook of this session alone (e.g.
   * `hb compact-brief`), inherited by spawned workstream agents and run on
   * the host even when hooks are disabled (`hackbot-airgap` sessions only).
   */
  hbPreCompactHook: z.object({ command: z.string().min(1), timeout: z.number().int().positive().optional() }).strict().optional(),

  /**
   * Daemon (Hackbot v8): per-session orchestrator compaction token limit.
   */
  orchestratorCompactionTokenLimit: z.number().int().positive().optional(),

  /**
   * Daemon (Hackbot HQ): the session's workstream profile, set once at
   * creation and inherited by its workstream agents and Task subagents.
   * `hackbot-hq` adapts the workstream's prompts, skills and notices
   * (`src/services/mission-v2/profile.ts`); absent, everything is Factory's.
   */
  workstreamProfile: z.literal('hackbot-hq').optional(),

  /**
   * Current direct-tool and Script exposure. Resolved from the active model
   * at creation and at each turn boundary after a model switch, so it may
   * change between turns. Resume keeps the saved value.
   */
  toolExecutionMode: ToolExecutionModeSchema.optional(),

  /**
   * Explicit mode requested at creation. It becomes `toolExecutionMode` for
   * any model, taking precedence over the `script_tool_models` default.
   */
  toolExecutionModeOverride: ToolExecutionModeSchema.optional(),

  /** Model `toolExecutionMode` was last resolved for. */
  toolExecutionModeModelId: z.string().optional(),

  /**
   * `toolExecutionModeOverride` changed since the last resolution: the next
   * turn boundary resolves again even though the model did not change.
   */
  toolExecutionModeRefreshPending: z.boolean().optional(),

  /**
   * Marks `toolExecutionModeOverride` as the compatibility pin for a session
   * saved before `toolExecutionModeModelId` existed, not an explicit choice.
   * The session and its compaction successors keep the pinned mode; new
   * subagents resolve their own.
   */
  toolExecutionModeLegacyPin: z.boolean().optional(),

  /** Immutable Task-in-Script policy captured at session creation. */
  allowSubagentsInScripts: z.boolean().optional(),

  /**
   * Whether the user selected Fusion for this session. Absent means off. It
   * takes effect only while the session is eligible; otherwise it stays
   * dormant.
   */
  fusion: z.boolean().optional(),

  /** Custom system prompt configuration for this session. */
  systemPrompt: SystemPromptConfigSchema.optional(),
  /** Opt-in toggle for replacement systemPrompt inheritance by Task subagents. */
  subagentsInheritSystemPrompt: z.boolean().optional(),

  compactionModel: z.string().optional().catch(undefined),
  /** Whether threshold-based automatic compaction is enabled for this session */
  compactionThresholdCheckEnabled: z.boolean().optional(),

  // catch keeps a stale cache entry (model left the registry) from failing the
  // whole settings parse and resetting the session to defaults.
  effectiveFactoryRouterModel:
    EffectiveFactoryRouterModelSchema.optional().catch(undefined),

  /**
   * Custom model ids this session already told the user have no built-in
   * mapping. Kept here rather than read back from the transcript because
   * compaction can leave the notice outside the history a resume hydrates.
   */
  byokUnmappedNoticeModelIds: z.array(z.string()).optional().catch(undefined),

  /**
   * A mission session wrote messages while its contents did not sync, so the
   * whole transcript is uploaded again once they do.
   */
  cloudSyncBackfillPending: z.boolean().optional(),

  /**
   * Whether a mission session's Cloud Sync was off when its transcript was
   * last marked, so the next change appends one paused or resumed line.
   * Unset until the session is first seen.
   */
  transcriptSyncPaused: z.boolean().optional(),

  /**
   * Lives with the session because hosts that build a new agent loop per user
   * message would otherwise drop it before the compaction that releases it.
   * Any later model selection supersedes it.
   */
  refusalPin: RefusalPinSchema.optional().catch(undefined),

  /**
   * Written when Standard usage runs out and the session moves to Droid
   * Core; applied and cleared once Standard usage is available again. Lives
   * with the session so a resumed session or restarted daemon still returns.
   */
  standardModelsToRestoreWhenUsageIsAvailable:
    StandardModelsToRestoreSchema.optional().catch(undefined),

  /**
   * Set on a /btw side chat fork by the main session's process when it forks.
   * `prefix` is the main session's last request prefix (system message,
   * resolved tools and the reminders its assembly re-attached) for `modelId`
   * in `toolExecutionMode`; the side chat sends it unchanged, on that model
   * and in that mode only, so it reads the main session's prompt cache.
   * `disableBuiltinSkills` carries the main session's load option to
   * whichever client loads the fork. Removed when the side chat is promoted
   * to a regular session.
   */
  btwSource: z
    .object({
      sessionId: z.string(),
      disableBuiltinSkills: z.boolean().optional(),
      prefix: z
        .object({
          modelId: z.string(),
          // A pin with no mode, or one this reader does not know, is never
          // used: no request runs in that mode.
          toolExecutionMode:
            ToolExecutionModeSchema.optional().catch(undefined),
          systemMessage: z.array(
            z
              .object({ type: z.literal('text'), text: z.string() })
              .passthrough()
          ),
          // Checked where the pin is used (getRequestPrefixPin), never here:
          // a shape an older reader rejects must cost only the pin.
          tools: z.unknown(),
          reattachedReminders: z.array(z.string()).optional().catch(undefined),
          capturedAt: z.number(),
        })
        .optional()
        .catch(undefined),
      /** Bounded text of main's turn past the fork point, for the model only. */
      inFlightTail: z.string().optional(),
    })
    .optional()
    .catch(undefined),

  /**
   * Untrusted folders named in a skip notice in this session's transcript.
   * Stored here because a resumed load hydrates only the transcript after the
   * last compaction, which may not hold the notice.
   */
  notifiedUntrustedFolders: z.array(z.string()).optional().catch(undefined),
});
