/**
 * Daemon-only settings schemas.
 * These are for settings that are stored/retrieved directly by the daemon
 * without forwarding to the CLI process.
 */
import z from 'zod';

import {
  DaemonCustomModelsConflictReason,
  DaemonSettingsMethod,
  DaemonUserPreferencesApplyStatus,
  DaemonUserPreferencesResolution,
  DaemonUserPreferencesStateStatus,
  DaemonUserPreferencesSyncStatus,
} from './enums';
import { ReasoningEffort } from '../../llm';
import { ModelInfoSchema } from '../../models';
import {
  CustomModelSecretPathSchema,
  MissionModelSettingsSchema,
  SettingsLevel,
} from '../../settings';
import {
  AutonomyLevel,
  AutonomyMode,
  DroidInteractionMode,
  DroidInteractionModeSchema,
  JsonRpcBaseRequestSchema,
  JsonRpcBaseResponseFailureSchema,
  JsonRpcBaseResponseSuccessSchema,
} from '../../shared';
import { filterInvalidArrayEntries } from '../../shared/schemas';

const SessionDefaultSettingsSchema = z.object({
  model: z.string().optional(),
  reasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
  interactionMode: z.nativeEnum(DroidInteractionMode).optional(),
  autonomyLevel: z.nativeEnum(AutonomyLevel).optional(),
  specModeModel: z.string().optional(),
  specModeReasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
});
const SubagentModelSettingsSchema = z.object({
  lightModel: z.string().optional(),
  lightReasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
  mediumModel: z.string().optional(),
  mediumReasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
  heavyModel: z.string().optional(),
  heavyReasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
});
const SubagentModelSettingsResponseSchema = SubagentModelSettingsSchema.extend({
  lightReasoningEffort:
    SubagentModelSettingsSchema.shape.lightReasoningEffort.catch(undefined),
  mediumReasoningEffort:
    SubagentModelSettingsSchema.shape.mediumReasoningEffort.catch(undefined),
  heavyReasoningEffort:
    SubagentModelSettingsSchema.shape.heavyReasoningEffort.catch(undefined),
});
const GeneralSettingsSchema = z.object({
  compactionTokenLimit: z.number().optional(),
  compactionTokenLimitPerModel: z.record(z.number()).optional(),
  // Keep model IDs open on the wire. The daemon validates selections against
  // its runtime catalog, while an enum here would publish private model IDs
  // and permanently retain them in the protocol manifest.
  compactionModel: z.string().optional(),
  compactionThresholdCheckEnabled: z.boolean().optional(),
  enableOneHourAnthropicCaching: z.boolean().optional(),
  cloudSessionSync: z.boolean().optional(),
  cloudConfigSync: z.boolean().optional(),
  cloudItemPull: z.boolean().optional(),
  routedModelVisibilityEnabled: z.boolean().optional(),
  subagentAutonomyLevel: z
    .enum(['off', 'low', 'medium', 'high', 'inherit'])
    .optional(),
  specSaveDir: z.string().optional(),
  missionOrchestratorModel: z.string().optional(),
  missionOrchestratorReasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
  imageGenerationModel: z.string().optional(),
  worktreeDirectory: z.string().optional(),
  worktreeAutoDeleteLimit: z.number().int().min(1).optional(),
  orchestratorCompactionTokenLimit: z
    .number()
    .int()
    .positive()
    .max(2_000_000)
    .optional(),
});
const GeneralSettingsResponseSchema = GeneralSettingsSchema.extend({
  subagentAutonomyLevel:
    GeneralSettingsSchema.shape.subagentAutonomyLevel.catch(undefined),
  missionOrchestratorReasoningEffort:
    GeneralSettingsSchema.shape.missionOrchestratorReasoningEffort.catch(
      undefined
    ),
});

/**
 * One image-generation model the user may pick for `generate_image`: the
 * registry image models that survive the org allowlist, already filtered
 * daemon-side so clients need neither the registry nor the org settings.
 */
export const DaemonImageGenerationModelOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
});
/**
 * A custom output style from the machine's user, organization, or plugin
 * settings. Project and folder styles are left out: they apply only once the
 * session's folder is trusted, which the daemon does not decide.
 */
const DaemonOutputStyleOptionSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().optional(),
  source: z.nativeEnum(SettingsLevel).optional().catch(undefined),
  plugin: z.boolean().optional(),
});
/**
 * The model `generate_image` uses when the user has no override of their
 * own: the highest-precedence non-user level that names an available model
 * (`source` is that level, usually the org), else the first available model
 * in Factory preference order (`source: null`). Clients label the
 * "clear my override" choice with it.
 */
export const DaemonImageGenerationModelFallbackSchema =
  DaemonImageGenerationModelOptionSchema.extend({
    source: z.nativeEnum(SettingsLevel).nullable(),
  });
const SettingsResolutionEventSchema = z.object({
  timestamp: z.string(),
  keys: z.array(z.string()),
  action: z.enum(['set', 'override', 'skip', 'fallback']),
  source: z.object({
    type: z.enum([
      'builtin-default',
      'dynamic-config',
      'org',
      'user',
      'project',
      'folder',
      'feature-flag',
      'localstorage',
      'nav-state',
      'orchestrator-override',
      'auto-select',
      'session-state',
    ]),
    filePath: z.string().optional(),
    flagName: z.string().optional(),
    key: z.string().optional(),
    orgId: z.string().optional(),
  }),
  value: z.record(z.unknown()).optional(),
  reason: z.string().optional(),
  location: z
    .object({
      package: z.string(),
      file: z.string(),
      function: z.string().optional(),
    })
    .optional(),
});

// Request params schemas
export const DaemonGetDefaultSettingsRequestParamsSchema = z.object({
  cwd: z.string().optional(),
});

export const DaemonGetUserPreferencesStateRequestParamsSchema = z
  .object({
    includeSyncStatus: z.boolean().optional(),
    refresh: z.boolean().optional(),
    cwd: z.string().optional(),
  })
  .strict();

/** Safe display values only; the renderer never supplies replacement settings. */
const DaemonLocalPreferencesConflictSchema = z
  .object({
    token: z.string().regex(/^[a-f0-9]{64}$/),
    updatedAt: z.string().datetime({ precision: 3 }).nullable(),
    differences: z.array(
      z
        .object({
          path: z.string().min(1),
          localValue: z.string().optional(),
          cloudValue: z.string().optional(),
        })
        .strict()
    ),
  })
  .strict();

export const DaemonResolveUserPreferencesRequestParamsSchema = z
  .object({
    token: DaemonLocalPreferencesConflictSchema.shape.token,
    resolution: z.nativeEnum(DaemonUserPreferencesResolution),
    cwd: z.string().optional(),
  })
  .strict();
/**
 * Echoed only after the user acknowledges a conflict. The opaque scope binds
 * the observed timestamp to the authenticated user, organization, and Prem host.
 */
const DaemonUserPreferencesConflictSchema = z
  .object({
    scope: z.string().regex(/^[a-f0-9]{64}$/),
    updatedAt: z.string().datetime({ precision: 3 }).nullable(),
  })
  .strict();

/** The daemon reads local settings; callers never submit a settings payload. */
export const DaemonApplyUserPreferencesRequestParamsSchema = z
  .object({
    conflict: DaemonUserPreferencesConflictSchema.optional(),
  })
  .strict();
const DaemonSettingsManagementInfoSchema = z.object({
  disabled: z.boolean(),
  source: z.nativeEnum(SettingsLevel).nullable(),
  folderPath: z.string().optional(),
});
const DaemonSettingsManagementInfoFieldSchema =
  DaemonSettingsManagementInfoSchema.optional().catch(undefined);
const LegacyCompactionModelModeWireSchema = z.enum([
  'current-model',
  'factory-default',
]);
/** @deprecated Retained only to parse requests from existing daemon clients. */
const LegacyRunInWorktreeWireSchema = z.boolean().optional();
const DaemonSubagentDefaultsManagementMapSchema = z
  .object({
    lightModel: DaemonSettingsManagementInfoFieldSchema,
    lightReasoningEffort: DaemonSettingsManagementInfoFieldSchema,
    mediumModel: DaemonSettingsManagementInfoFieldSchema,
    mediumReasoningEffort: DaemonSettingsManagementInfoFieldSchema,
    heavyModel: DaemonSettingsManagementInfoFieldSchema,
    heavyReasoningEffort: DaemonSettingsManagementInfoFieldSchema,
  })
  .catch({});
const DaemonMissionDefaultsManagementMapSchema = z
  .object({
    orchestratorModel: DaemonSettingsManagementInfoFieldSchema,
    orchestratorReasoningEffort: DaemonSettingsManagementInfoFieldSchema,
    workerModel: DaemonSettingsManagementInfoFieldSchema,
    workerReasoningEffort: DaemonSettingsManagementInfoFieldSchema,
    validationWorkerModel: DaemonSettingsManagementInfoFieldSchema,
    validationWorkerReasoningEffort: DaemonSettingsManagementInfoFieldSchema,
    skipScrutiny: DaemonSettingsManagementInfoFieldSchema,
    skipUserTesting: DaemonSettingsManagementInfoFieldSchema,
  })
  .catch({});
export const DaemonSessionDefaultsManagementMapSchema = z
  .object({
    modelId: DaemonSettingsManagementInfoFieldSchema,
    reasoningEffort: DaemonSettingsManagementInfoFieldSchema,
    interactionMode: DaemonSettingsManagementInfoFieldSchema,
    autonomyLevel: DaemonSettingsManagementInfoFieldSchema,
    autonomyMode: DaemonSettingsManagementInfoFieldSchema,
    specModeModelId: DaemonSettingsManagementInfoFieldSchema,
    specModeReasoningEffort: DaemonSettingsManagementInfoFieldSchema,
    specSaveDir: DaemonSettingsManagementInfoFieldSchema,
    compactionTokenLimit: DaemonSettingsManagementInfoFieldSchema,
    compactionTokenLimitPerModel: DaemonSettingsManagementInfoFieldSchema,
    compactionModel: DaemonSettingsManagementInfoFieldSchema,
    compactionThresholdCheckEnabled: DaemonSettingsManagementInfoFieldSchema,
    enableOneHourAnthropicCaching: DaemonSettingsManagementInfoFieldSchema,
    compactionModelMode: DaemonSettingsManagementInfoFieldSchema,
    cloudSessionSync: DaemonSettingsManagementInfoFieldSchema,
    cloudConfigSync: DaemonSettingsManagementInfoFieldSchema,
    cloudItemPull: DaemonSettingsManagementInfoFieldSchema,
    routedModelVisibilityEnabled: DaemonSettingsManagementInfoFieldSchema,
    imageGenerationModel: DaemonSettingsManagementInfoFieldSchema,
    runInWorktree: DaemonSettingsManagementInfoFieldSchema.describe(
      'Deprecated: retained for wire compatibility and always omitted.'
    ),
    worktreeDirectory: DaemonSettingsManagementInfoFieldSchema,
    worktreeAutoDeleteLimit: DaemonSettingsManagementInfoFieldSchema,
    subagentAutonomyLevel: DaemonSettingsManagementInfoFieldSchema,
    includeCoAuthoredByDroid: DaemonSettingsManagementInfoFieldSchema,
    enableDroidShield: DaemonSettingsManagementInfoFieldSchema,
    hooksDisabled: DaemonSettingsManagementInfoFieldSchema,
    outputStyle: DaemonSettingsManagementInfoFieldSchema,
    subagent:
      DaemonSubagentDefaultsManagementMapSchema.optional().catch(undefined),
    mission:
      DaemonMissionDefaultsManagementMapSchema.optional().catch(undefined),
  })
  .catch({});

// Subagent complexity tiers that can be reset back to inheriting the spawning
// session's model.
const DaemonSubagentTierSchema = z.enum(['light', 'medium', 'heavy']);
export const DaemonUpdateSessionDefaultsRequestParamsSchema = z.object({
  /** Explicit user choice to keep a legacy model after seeing the warning. */
  acknowledgeLegacyModelId: z.string().min(1).optional(),
  modelId: SessionDefaultSettingsSchema.shape.model,
  reasoningEffort: SessionDefaultSettingsSchema.shape.reasoningEffort,
  interactionMode: SessionDefaultSettingsSchema.shape.interactionMode,
  autonomyLevel: SessionDefaultSettingsSchema.shape.autonomyLevel,
  specModeModelId: SessionDefaultSettingsSchema.shape.specModeModel.nullable(),
  specModeReasoningEffort:
    SessionDefaultSettingsSchema.shape.specModeReasoningEffort.nullable(),
  compactionTokenLimit: GeneralSettingsSchema.shape.compactionTokenLimit,
  compactionTokenLimitPerModel:
    GeneralSettingsSchema.shape.compactionTokenLimitPerModel,
  compactionModel: GeneralSettingsSchema.shape.compactionModel,
  compactionThresholdCheckEnabled:
    GeneralSettingsSchema.shape.compactionThresholdCheckEnabled,
  enableOneHourAnthropicCaching:
    GeneralSettingsSchema.shape.enableOneHourAnthropicCaching,
  compactionModelMode: LegacyCompactionModelModeWireSchema.optional().describe(
    'Deprecated wire input retained for existing daemon clients; use compactionModel instead.'
  ),
  cloudSessionSync: GeneralSettingsSchema.shape.cloudSessionSync,
  cloudConfigSync: GeneralSettingsSchema.shape.cloudConfigSync,
  cloudItemPull: GeneralSettingsSchema.shape.cloudItemPull,
  routedModelVisibilityEnabled:
    GeneralSettingsSchema.shape.routedModelVisibilityEnabled,
  subagentModelSettings: SubagentModelSettingsSchema.partial().optional(),
  subagentInheritTiers: z
    .array(DaemonSubagentTierSchema)
    .optional()
    .describe(
      'Complexity tiers to reset so they inherit the spawning session model.'
    ),
  subagentAutonomyLevel: GeneralSettingsSchema.shape.subagentAutonomyLevel
    .nullable()
    .optional(),
  specSaveDir: GeneralSettingsSchema.shape.specSaveDir.nullable().optional(),
  missionOrchestratorModel: GeneralSettingsSchema.shape.missionOrchestratorModel
    .nullable()
    .optional(),
  missionOrchestratorReasoningEffort:
    GeneralSettingsSchema.shape.missionOrchestratorReasoningEffort
      .nullable()
      .optional(),
  missionModelSettings: MissionModelSettingsSchema.partial().optional(),
  droidCoreModel: z
    .string()
    .nullable()
    .optional()
    .describe(
      'Preferred Droid Core model; null clears it back to the Factory default.'
    ),
  imageGenerationModel: GeneralSettingsSchema.shape.imageGenerationModel
    .nullable()
    .optional()
    .describe(
      'generate_image model override; null clears it back to the org or Factory default.'
    ),
  runInWorktree: LegacyRunInWorktreeWireSchema.nullable()
    .optional()
    .describe('Deprecated: retained for wire compatibility and ignored.'),
  worktreeDirectory: GeneralSettingsSchema.shape.worktreeDirectory
    .nullable()
    .optional(),
  orchestratorCompactionTokenLimit:
    GeneralSettingsSchema.shape.orchestratorCompactionTokenLimit
      .nullable()
      .optional(),
  worktreeAutoDeleteLimit: GeneralSettingsSchema.shape.worktreeAutoDeleteLimit
    .nullable()
    .optional(),
  includeCoAuthoredByDroid: z.boolean().optional(),
  enableDroidShield: z.boolean().optional(),
  hooksDisabled: z.boolean().optional(),
  outputStyle: z
    .string()
    .min(1)
    .optional()
    .describe(
      'A built-in output style id or one of availableOutputStyles; anything else is rejected.'
    ),
});

const DaemonSpecSavePresetsSchema = z
  .object({
    projectFactoryDir: z.string().optional(),
    userFactoryDir: z.string(),
  })
  .optional();

/**
 * Redacted view of one `customModels` entry from the user-level
 * `settings.json`. API keys never cross the wire: only `hasApiKey` plus a
 * display-safe `apiKeyMask` (`${VAR}` references verbatim, literal keys
 * masked to their last characters) are returned.
 *
 * `rawIndex` identifies an entry in the raw array; `expectedModel` is the
 * legacy identity guard. Complete replacements require the list's opaque
 * expectedRevision, including additions, to detect edits, reorders, and
 * credential rotation. Revisions are daemon-process-local: refetch after a
 * restart or rejected stale write, then open a new editing snapshot.
 */
export const DaemonCustomModelSummarySchema = z.object({
  rawIndex: z.number(),
  model: z.string(),
  displayName: z.string().optional(),
  provider: z.string(),
  baseUrl: z.string().optional(),
  hasApiKey: z.boolean(),
  apiKeyMask: z.string().optional(),
  maxOutputTokens: z.number().optional(),
  noImageSupport: z.boolean().optional(),
  hasBedrockConfig: z.boolean(),
  isValid: z.boolean(),
  editableConfig: z.record(z.unknown()).optional(),
  redactedSecrets: z.array(CustomModelSecretPathSchema).optional(),
});

export const DaemonListCustomModelsRequestParamsSchema = z.object({});

export const DaemonSyncConnectedModelProvidersRequestParamsSchema = z.object(
  {}
);

const DaemonCustomModelsRevisionSchema = z
  .string()
  .optional()
  .describe(
    'Opaque keyed revision of the whole raw custom-model list, local to this daemon process. Refetch after daemon restart or a stale-write rejection; do not reuse it for a different editing snapshot.'
  );

export const DaemonCustomModelsConflictDataSchema = z.object({
  reason: z.literal(DaemonCustomModelsConflictReason.StaleRevision),
});

export const DaemonUpsertCustomModelRequestParamsSchema = z.object({
  rawIndex: z.number().optional().describe('Present when editing an entry.'),
  expectedModel: z
    .string()
    .optional()
    .describe(
      'Legacy identity guard: must match the current model at rawIndex. Does not replace expectedRevision for complete configuration writes.'
    ),
  model: z.string().min(1),
  displayName: z.string().optional(),
  provider: z.string().min(1),
  baseUrl: z.string().optional(),
  apiKey: z
    .string()
    .optional()
    .describe(
      'Legacy patch only: omitted on edit keeps the existing key. Complete replacements use configuration and preservedSecrets.'
    ),
  maxOutputTokens: z.number().nullable().optional(),
  noImageSupport: z.boolean().nullable().optional(),
  configuration: z
    .record(z.unknown())
    .optional()
    .describe(
      'Complete replacement configuration, including omission-based removal. Requires expectedRevision for both additions and edits; top-level model/provider remain required for wire compatibility.'
    ),
  preservedSecrets: z
    .array(CustomModelSecretPathSchema)
    .optional()
    .describe('Redacted fields to retain from the existing entry.'),
  expectedRevision: DaemonCustomModelsRevisionSchema,
});

export const DaemonDeleteCustomModelRequestParamsSchema = z.object({
  rawIndex: z.number(),
  expectedModel: z.string(),
  expectedRevision: DaemonCustomModelsRevisionSchema.describe(
    'Editors must pass the revision returned by listWithRevision to reject any intervening model change. Omission is supported only for legacy identity-only deletes and cannot detect same-model edits.'
  ),
});

// Request schemas
export const DaemonGetDefaultSettingsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSettingsMethod.GET_DEFAULT_SETTINGS),
    params: DaemonGetDefaultSettingsRequestParamsSchema,
  });

export const DaemonUpdateSessionDefaultsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSettingsMethod.UPDATE_SESSION_DEFAULTS),
    params: DaemonUpdateSessionDefaultsRequestParamsSchema,
  });

export const DaemonApplyUserPreferencesRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSettingsMethod.APPLY_USER_PREFERENCES),
    params: DaemonApplyUserPreferencesRequestParamsSchema,
  });

export const DaemonListCustomModelsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSettingsMethod.LIST_CUSTOM_MODELS),
    params: DaemonListCustomModelsRequestParamsSchema,
  });

export const DaemonSyncConnectedModelProvidersRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSettingsMethod.SYNC_CONNECTED_MODEL_PROVIDERS),
    params: DaemonSyncConnectedModelProvidersRequestParamsSchema,
  });

export const DaemonUpsertCustomModelRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSettingsMethod.UPSERT_CUSTOM_MODEL),
    params: DaemonUpsertCustomModelRequestParamsSchema,
  });

export const DaemonDeleteCustomModelRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSettingsMethod.DELETE_CUSTOM_MODEL),
    params: DaemonDeleteCustomModelRequestParamsSchema,
  });

// Result schemas
export const DaemonGetDefaultSettingsResultSchema = z.object({
  /** User-level acknowledgements only; project settings cannot suppress the warning. */
  legacyModelOverrides: z.array(z.string()).optional(),
  autonomyMode: z
    .nativeEnum(AutonomyMode)
    .describe('Deprecated: use interactionMode + autonomyLevel instead.')
    .optional()
    .catch(undefined),
  interactionMode: DroidInteractionModeSchema.optional().catch(undefined),
  autonomyLevel: z.nativeEnum(AutonomyLevel).optional().catch(undefined),
  maxAutonomyLevel: z.nativeEnum(AutonomyLevel).optional().catch(undefined),
  availableAutonomyLevels: filterInvalidArrayEntries(
    z.nativeEnum(AutonomyLevel)
  )
    .optional()
    .catch(undefined)
    .describe(
      'Autonomy levels the user may select under the organization managed maxAutonomyLevel policy. Clients must build autonomy pickers from this list instead of the full AutonomyLevel enum.'
    ),
  modelId: z.string().optional(),
  reasoningEffort: z.nativeEnum(ReasoningEffort).optional().catch(undefined),
  specSaveDir: z.string().optional(),
  specModeModelId: z.string().optional(),
  specModeReasoningEffort: z
    .nativeEnum(ReasoningEffort)
    .optional()
    .catch(undefined),
  compactionTokenLimit: z.number().optional(),
  compactionTokenLimitPerModel: z.record(z.number()).optional(),
  compactionModel: GeneralSettingsResponseSchema.shape.compactionModel,
  compactionThresholdCheckEnabled:
    GeneralSettingsResponseSchema.shape.compactionThresholdCheckEnabled,
  enableOneHourAnthropicCaching:
    GeneralSettingsResponseSchema.shape.enableOneHourAnthropicCaching,
  compactionModelMode: LegacyCompactionModelModeWireSchema.optional()
    .catch(undefined)
    .describe(
      'Deprecated wire view retained for existing daemon clients; use compactionModel instead.'
    ),
  cloudSessionSync: z.boolean().optional(),
  cloudConfigSync: z
    .boolean()
    .optional()
    .describe(
      "Omitted when the device's user settings file cannot be read; clients must not treat absence as opted out."
    ),
  cloudItemPull: z
    .boolean()
    .optional()
    .describe(
      "Omitted when the device's user settings file cannot be read; clients must not treat absence as opted out."
    ),
  configSyncCwd: z.string().optional(),
  userPreferencesSyncAvailable: z.boolean().optional(),
  userPreferencesAutoSyncAvailable: z.boolean().optional(),
  userPreferencesResolutionAvailable: z.boolean().optional(),
  routedModelVisibilityEnabled: z.boolean().optional(),
  sessionVisibleOrganizationIds: z
    .array(z.string())
    .optional()
    .describe(
      'User-level organizations whose local sessions stay visible alongside the active one; clients gate it on the ShowCrossOrgSessions flag.'
    ),
  runInWorktree: z
    .boolean()
    .optional()
    .describe(
      'Deprecated: retained for wire compatibility and always omitted.'
    ),
  worktreeDirectory: z.string().optional(),
  worktreeAutoDeleteLimit:
    GeneralSettingsResponseSchema.shape.worktreeAutoDeleteLimit,
  orchestratorCompactionTokenLimit:
    GeneralSettingsResponseSchema.shape.orchestratorCompactionTokenLimit,
  management:
    DaemonSessionDefaultsManagementMapSchema.optional().catch(undefined),
  subagentAutonomyLevel:
    GeneralSettingsResponseSchema.shape.subagentAutonomyLevel,
  missionOrchestratorModel: z.string().optional(),
  missionOrchestratorReasoningEffort: z
    .nativeEnum(ReasoningEffort)
    .optional()
    .catch(undefined),
  missionSettings: MissionModelSettingsSchema.optional(),
  droidCoreModel: z
    .string()
    .optional()
    .describe(
      "The user's preferred Droid Core model; absent when unset or no longer selectable."
    ),
  droidCoreModelFallback: z
    .string()
    .optional()
    .describe(
      'Droid Core model used without a preference; absent when no Droid Core model is available or the daemon predates the setting.'
    ),
  subagentModelSettings:
    SubagentModelSettingsResponseSchema.optional().catch(undefined),
  availableModels: filterInvalidArrayEntries(ModelInfoSchema).optional(),
  imageGenerationModel: z
    .string()
    .optional()
    .catch(undefined)
    .describe(
      'Resolved generate_image model (user override, else org default); absent when Factory registry order applies.'
    ),
  availableImageGenerationModels: z
    .array(DaemonImageGenerationModelOptionSchema)
    .optional()
    .catch(undefined),
  imageGenerationModelFallback:
    DaemonImageGenerationModelFallbackSchema.optional()
      .catch(undefined)
      .describe(
        'What generate_image uses without a user override; absent when no image model is available.'
      ),
  includeCoAuthoredByDroid: z.boolean().optional(),
  enableDroidShield: z.boolean().optional(),
  hooksDisabled: z.boolean().optional(),
  outputStyle: z.string().optional(),
  availableOutputStyles: z
    .array(DaemonOutputStyleOptionSchema)
    .optional()
    .catch(undefined)
    .describe('Custom output styles only; clients list the built-in ones.'),
  specSavePresets: DaemonSpecSavePresetsSchema,
  resolutionChain: z
    .array(SettingsResolutionEventSchema)
    .optional()
    .catch(undefined),
});

export const DaemonUpdateSessionDefaultsResultSchema = z.object({
  success: z.boolean(),
  defaults: DaemonGetDefaultSettingsResultSchema,
});

export const DaemonApplyUserPreferencesResultSchema = z.discriminatedUnion(
  'status',
  [
    z
      .object({
        status: z.literal(DaemonUserPreferencesApplyStatus.Applied),
        localSettingsChanged: z.boolean(),
      })
      .strict(),
    z
      .object({
        status: z.literal(DaemonUserPreferencesApplyStatus.Conflict),
        conflict: DaemonUserPreferencesConflictSchema,
      })
      .strict(),
    z
      .object({
        status: z.enum([
          DaemonUserPreferencesApplyStatus.Disabled,
          DaemonUserPreferencesApplyStatus.Unauthenticated,
          DaemonUserPreferencesApplyStatus.InvalidSettings,
          DaemonUserPreferencesApplyStatus.TooLarge,
          DaemonUserPreferencesApplyStatus.Failed,
        ]),
      })
      .strict(),
  ]
);

const UserPreferencesSyncStatusSchema = z.nativeEnum(
  DaemonUserPreferencesSyncStatus
);

const DaemonUserPreferencesStateFailureSchema = z
  .object({
    syncStatus: UserPreferencesSyncStatusSchema.optional().catch(undefined),
    syncRevision: z.number().int().nonnegative().optional(),
    status: z.enum([
      DaemonUserPreferencesStateStatus.Disabled,
      DaemonUserPreferencesStateStatus.Unauthenticated,
      DaemonUserPreferencesStateStatus.InvalidSettings,
      DaemonUserPreferencesStateStatus.Failed,
    ]),
  })
  .strict();

export const DaemonGetUserPreferencesStateResultSchema = z.discriminatedUnion(
  'status',
  [
    z
      .object({
        status: z.literal(DaemonUserPreferencesStateStatus.Ready),
        localChanges: z.boolean(),
        syncStatus: UserPreferencesSyncStatusSchema.optional().catch(undefined),
        syncRevision: z.number().int().nonnegative().optional(),
      })
      .strict(),
    z
      .object({
        status: z.literal(DaemonUserPreferencesStateStatus.Conflict),
        conflict: DaemonLocalPreferencesConflictSchema,
        syncStatus: UserPreferencesSyncStatusSchema.optional().catch(undefined),
        syncRevision: z.number().int().nonnegative().optional(),
      })
      .strict(),
    DaemonUserPreferencesStateFailureSchema,
  ]
);

export const DaemonResolveUserPreferencesResultSchema = z.discriminatedUnion(
  'status',
  [
    z
      .object({
        status: z.literal(DaemonUserPreferencesStateStatus.Resolved),
        localSettingsChanged: z.boolean(),
      })
      .strict(),
    z
      .object({ status: z.literal(DaemonUserPreferencesStateStatus.Stale) })
      .strict(),
    DaemonUserPreferencesStateFailureSchema,
  ]
);

export const DaemonGetUserPreferencesStateRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSettingsMethod.GET_USER_PREFERENCES_STATE),
    params: DaemonGetUserPreferencesStateRequestParamsSchema,
  });

export const DaemonResolveUserPreferencesRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSettingsMethod.RESOLVE_USER_PREFERENCES),
    params: DaemonResolveUserPreferencesRequestParamsSchema,
  });

export const DaemonListCustomModelsResultSchema = z.object({
  models: z.array(DaemonCustomModelSummarySchema),
  revision: DaemonCustomModelsRevisionSchema,
});

export const DaemonSyncConnectedModelProvidersResultSchema = z.object({});

export const DaemonUpsertCustomModelResultSchema = z.object({
  success: z.boolean(),
  models: z.array(DaemonCustomModelSummarySchema),
  revision: DaemonCustomModelsRevisionSchema,
});

export const DaemonDeleteCustomModelResultSchema = z.object({
  success: z.boolean(),
  models: z.array(DaemonCustomModelSummarySchema),
  revision: DaemonCustomModelsRevisionSchema,
});

// Response schemas
export const DaemonGetDefaultSettingsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonGetDefaultSettingsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonUpdateSessionDefaultsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonUpdateSessionDefaultsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonApplyUserPreferencesResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonApplyUserPreferencesResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonListCustomModelsResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonListCustomModelsResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonSyncConnectedModelProvidersResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonSyncConnectedModelProvidersResultSchema,
    error: z.never().optional(),
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonUpsertCustomModelResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonUpsertCustomModelResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);

export const DaemonDeleteCustomModelResponseSchema = z.union([
  JsonRpcBaseResponseSuccessSchema.extend({
    result: DaemonDeleteCustomModelResultSchema,
  }),
  JsonRpcBaseResponseFailureSchema,
]);
