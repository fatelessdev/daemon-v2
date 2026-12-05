import z from 'zod';

import {
  LLMModelTier,
  ModelKind,
  ModelProvider,
  ReasoningEffort,
} from '../llm';
import { CustomModelCredentialSourceSchema } from '../settings/schema';
import { filterInvalidArrayEntries } from '../shared/schemas';

/**
 * Metadata shared by model catalogs and the legacy session init/load fields.
 */
export const ModelMetadataSchema = z.object({
  id: z.string(),
  displayName: z.string(),
  shortDisplayName: z.string(),
  modelProvider: z.nativeEnum(ModelProvider),
  supportedReasoningEfforts: filterInvalidArrayEntries(
    z.nativeEnum(ReasoningEffort)
  ),
  defaultReasoningEffort: z.nativeEnum(ReasoningEffort),
  isCustom: z.boolean().default(false),
  /**
   * For a custom model, the built-in model whose behavior it inherits: its
   * `baseModelId`, else the closest built-in to its upstream model ID.
   * Absent when nothing matches, and from older hosts.
   */
  behavesLikeModelId: z.string().optional(),
  /** The connected account a custom model leases its credential from. */
  credentialSource:
    CustomModelCredentialSourceSchema.optional().catch(undefined),
  /**
   * For a custom model, the model ID it sends upstream. Older hosts report it
   * only for connected-account models.
   */
  upstreamModelId: z.string().optional(),
  noImageSupport: z.boolean().optional(),
  supportsImageGeneration: z.boolean().optional(),
  tier: z.nativeEnum(LLMModelTier).optional().catch(undefined),
  tokenMultiplier: z.number().optional(),
  promoLabel: z.string().optional(),
  kind: z.nativeEnum(ModelKind).optional().catch(undefined),
  variantBadge: z.string().optional(),
  /** Recently launched; computed from the registry's `newUntil`, so it expires on its own. */
  isNew: z.boolean().optional(),
  /**
   * Levels in `supportedReasoningEfforts` that an organization admin turned
   * off for this model: shown, but not selectable. Absent when there is no
   * restriction. `defaultReasoningEffort` stays the model's own default and
   * can be one of them; a client shows and sends the allowed level instead.
   */
  disabledReasoningEfforts: filterInvalidArrayEntries(
    z.nativeEnum(ReasoningEffort)
  ).optional(),
});

/**
 * Public model-catalog entry. Disabled models always include an explanation.
 */
export const ModelInfoSchema = z.union([
  ModelMetadataSchema.extend({
    disabled: z.literal(true),
    disabledReason: z.string(),
  }),
  ModelMetadataSchema.extend({
    disabled: z.literal(false).optional(),
    disabledReason: z.never().optional(),
  }),
]);

/** Options shared by the spawned and daemon model-discovery methods. */
export const ListModelsOptionsSchema = z.object({
  /**
   * Include models disabled by organization policy. Defaults to false.
   */
  includeDisabled: z.boolean().optional(),
});

/** Result shared by the spawned and daemon model-discovery methods. */
export const ListModelsResultSchema = z.object({
  models: filterInvalidArrayEntries(ModelInfoSchema),
});

/**
 * Why a requested model was not used, and its run substituted the default.
 *
 * The reasons are decided at different layers and cannot both apply: org
 * entitlement is the backend's call and runs first; existence of a BYOK
 * `custom:*` id is the running machine's call alone, because its definition
 * lives in that machine's settings, which no other process reads.
 */
export const ModelFallbackReasonSchema = z.enum([
  /** A BYOK `custom:*` id with no matching entry in the machine's settings. */
  'custom_model_not_configured',
  /** The model is no longer available to the org that requested it. */
  'model_not_available_for_org',
]);

export const ModelFallbackSchema = z.object({
  /** The unusable id, as requested. */
  requestedModel: z.string(),
  reason: ModelFallbackReasonSchema,
});
