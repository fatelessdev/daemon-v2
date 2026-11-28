import { z } from 'zod';

import {
  ROUTER_MODEL_IDS,
  ApiProvider,
  CUSTOM_MODEL_ID_PREFIX,
  isCustomModelID,
  ModelID,
  ModelProvider,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  type BuiltInModelID,
  type ConcreteModelID,
} from '@factory/droid-sdk-core/protocol/llm';
import {
  SessionArtifactsSchema,
  SessionTagSchema,
  SessionWorktreeMetadataSchema,
  SystemPromptConfigSchema,
  TokenUsageSchema as ProtocolTokenUsageSchema,
} from '@factory/droid-sdk-core/protocol/session';
import {
  AutonomyLevel,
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
  }),
});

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
  stuckNudgeSeedMessageId: true,
  cloudSyncBackfillPending: true,
  transcriptSyncPaused: true,
  refusalPin: true,
  standardModelsToRestoreWhenUsageIsAvailable: true,
} as const;

/**
 * Settings excluded from the backend settings projection. System prompts are
 * accepted at creation but remain local because they may contain sensitive
 * user instructions. Artifacts sync through their own lane onto the session
 * record's top-level `artifacts` field, so they never ride along inside the
 * remote `sessionSettings` blob.
 */
export const CLOUD_SYNC_OMITTED_SESSION_SETTINGS_KEYS = {
  ...LOCAL_ONLY_SESSION_SETTINGS_KEYS,
  providerRoutingClaim: true,
  systemPrompt: true,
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
   * Explicit mode, requested at creation or by a settings update. It becomes
   * `toolExecutionMode` for any active model; without it the model's
   * `script_tool_models` membership decides.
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

  /** Custom system prompt configuration for this session. */
  systemPrompt: SystemPromptConfigSchema.optional(),

  compactionModel: z.string().optional().catch(undefined),
  /** Whether threshold-based automatic compaction is enabled for this session */
  compactionThresholdCheckEnabled: z.boolean().optional(),

  // catch keeps a stale cache entry (model left the registry) from failing the
  // whole settings parse and resetting the session to defaults.
  effectiveFactoryRouterModel:
    EffectiveFactoryRouterModelSchema.optional().catch(undefined),

  /**
   * Id of the newest user message (turn anchor) for which the stuck-phrase
   * router upgrade nudge already fired. Suppresses re-nudging within the
   * same turn while letting a later user message re-arm it.
   */
  stuckNudgeSeedMessageId: z.string().optional(),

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
});
