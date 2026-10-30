// Kept in its own file so the export has a cross-file production
// consumer; otherwise knip flags it as test-only.
import { ModelID, ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getBaseVariant,
  getFactoryRouterCandidateSlotHead,
  getLLMConfig,
  parseBuiltInModelID,
} from '@factory/utils/llm';

import { sanitizeOrganizationText } from './classifiers/prompt';
import { MODEL_CARDS, ROUTER_RELATIVE_TASK_COST } from './model-cards';

import type { BuiltInCandidateModel, CandidateModel } from './types';
import type {
  BuiltInModelID,
  CustomModelID,
} from '@factory/droid-sdk-core/protocol/llm';

/**
 * Router-scoped reasoning-effort overrides. They apply through every pool
 * construction path (default pool, `factory_router_candidates` dynamic
 * config, fast variants) because all of them resolve candidates through
 * {@link defineCandidate}. Registry defaults are deliberately left alone:
 * they also govern manual model-picker selections outside the router.
 *
 * Luna: LUNA_CARD is calibrated at xhigh reasoning; serve router traffic
 * at the card's calibration config so its scores transfer. GPT-6 Luna and
 * its Fast variant, which Auto Fast serves with the same card, inherit it.
 */
const ROUTER_REASONING_EFFORT_OVERRIDES: Partial<
  Record<BuiltInModelID, ReasoningEffort>
> = {
  [ModelID.GPT_5_6_LUNA]: ReasoningEffort.ExtraHigh,
  [ModelID.GPT_6_LUNA]: ReasoningEffort.ExtraHigh,
  [ModelID.GPT_6_LUNA_FAST]: ReasoningEffort.ExtraHigh,
};

/** A model with no measured cost is never ranked cheaper than one with it. */
const DEAREST_ROUTER_RELATIVE_TASK_COST = Math.max(
  ...Object.values(ROUTER_RELATIVE_TASK_COST).filter(
    (cost) => cost !== undefined
  )
);

function tokenMultiplierRatio(
  modelId: BuiltInModelID,
  referenceModelId: BuiltInModelID
): number {
  return (
    getLLMConfig({ modelId }).cost.tokenMultiplier /
    getLLMConfig({ modelId: referenceModelId }).cost.tokenMultiplier
  );
}

/**
 * A model's router cost weight: its own {@link ROUTER_RELATIVE_TASK_COST}
 * entry, else the entry of the model it stands in for (its base variant,
 * then that model's slot head) scaled by the two models' token multipliers,
 * else the dearest entry in the table. The scaling keeps price differences
 * between generations and tiers, and assumes they spend about as many tokens
 * per task as the model they stand in for.
 */
function getRouterRelativeTaskCost(modelId: BuiltInModelID): number {
  const ownCost = ROUTER_RELATIVE_TASK_COST[modelId];
  if (ownCost !== undefined) return ownCost;
  const baseModelId = parseBuiltInModelID(getBaseVariant(modelId)) ?? modelId;
  for (const referenceModelId of [
    baseModelId,
    getFactoryRouterCandidateSlotHead(baseModelId),
  ]) {
    const referenceCost = ROUTER_RELATIVE_TASK_COST[referenceModelId];
    if (referenceCost !== undefined) {
      return referenceCost * tokenMultiplierRatio(modelId, referenceModelId);
    }
  }
  return DEAREST_ROUTER_RELATIVE_TASK_COST;
}

interface DefineCandidateOptions {
  reasoningEffort?: ReasoningEffort;
  shortDescription?: string;
}

/**
 * A model's own card, else its slot's main card: a slot fallback without a
 * card inherits the card of the model it stands in for.
 */
function getModelCard(modelId: ModelID): string | undefined {
  const builtInModelId = parseBuiltInModelID(modelId);
  return builtInModelId === undefined
    ? undefined
    : (MODEL_CARDS[builtInModelId] ??
        MODEL_CARDS[getFactoryRouterCandidateSlotHead(builtInModelId)]);
}

/**
 * Factory's capability card for a model. Fast variants share their base
 * model's card: capabilities are identical, only speed and cost differ.
 */
export function getFactoryModelCard(
  modelId: BuiltInModelID
): string | undefined {
  const { baseVariant } = getLLMConfig({ modelId });
  return (
    getModelCard(modelId) ??
    (baseVariant !== undefined ? getModelCard(baseVariant) : undefined)
  );
}

/**
 * Cross-checks reasoningEffort / shortDescription against the model registry
 * at module load — any drift throws on import and surfaces at CLI/backend boot,
 * not at routing time.
 * `supportsImages` is derived from the registry and `relativeInputCost`
 * from {@link getRouterRelativeTaskCost}; neither is overridable.
 */
export function defineCandidate<Id extends BuiltInModelID>(
  modelId: Id,
  opts: DefineCandidateOptions = {}
): BuiltInCandidateModel {
  const config = getLLMConfig({ modelId });

  const reasoningEffort =
    opts.reasoningEffort ??
    ROUTER_REASONING_EFFORT_OVERRIDES[modelId] ??
    config.reasoningEffort.default;
  if (!config.reasoningEffort.supported.includes(reasoningEffort)) {
    throw new MetaError(
      'Router candidate reasoningEffort is not in the registry supported set',
      {
        modelId,
        reasoningEffort,
        value: { registrySupportedEfforts: config.reasoningEffort.supported },
      }
    );
  }

  const shortDescription =
    opts.shortDescription ?? getFactoryModelCard(modelId);
  if (shortDescription === undefined || shortDescription.trim() === '') {
    throw new MetaError(
      'Router candidate has no prompt card: pass shortDescription or register the model in MODEL_CARDS',
      { modelId }
    );
  }

  return {
    modelId,
    reasoningEffort,
    supportsImages: config.images !== false,
    shortDescription,
    relativeInputCost: getRouterRelativeTaskCost(modelId),
  };
}

interface DefineCustomCandidateOptions {
  modelId: CustomModelID;
  /** The custom model's display name, org-authored. */
  displayName: string;
  /** The organization's card for the model, its only description. */
  card: string;
  reasoningEffort: ReasoningEffort;
  supportsImages: boolean;
  /**
   * `sameAs`: the built-in model the custom model resolves to (its base
   * model, else a match on its model name). `dearestOf`: when nothing
   * resolves, the candidates it joins whose cost is known.
   */
  cost: { sameAs: BuiltInModelID } | { dearestOf: readonly CandidateModel[] };
}

/**
 * A custom model that resolves to a built-in costs what that built-in costs.
 * One that resolves to nothing has no cost Factory can determine, so it
 * weighs as much as the dearest candidate whose cost is known: it is never
 * ranked cheaper than one of them.
 */
function getCustomCandidateCost(
  cost: DefineCustomCandidateOptions['cost']
): number {
  if ('sameAs' in cost) return getRouterRelativeTaskCost(cost.sameAs);
  // No candidate has a known cost, so only unpriced custom models compete,
  // and any one shared weight ranks them the same.
  if (cost.dearestOf.length === 0) return 1;
  return Math.max(...cost.dearestOf.map((c) => c.relativeInputCost));
}

/**
 * Candidate for an organization custom model added to Auto Model as its own
 * candidate (not a BYOK mapping of a built-in). The classifier scores it on
 * its display name and the organization's card, both sanitized like other
 * organization text. Its cost weight comes from {@link getCustomCandidateCost}.
 */
export function defineCustomCandidate({
  modelId,
  displayName,
  card,
  reasoningEffort,
  supportsImages,
  cost,
}: DefineCustomCandidateOptions): CandidateModel {
  return {
    modelId,
    reasoningEffort,
    supportsImages,
    shortDescription: [displayName, card]
      .map((text) => sanitizeOrganizationText(text))
      .join('\n'),
    relativeInputCost: getCustomCandidateCost(cost),
  };
}

/**
 * Non-throwing {@link defineCandidate} for runtime-sourced ids (e.g. the
 * `factory_router_candidates` dynamic config). Returns `undefined` and warns
 * when the id is unknown to this client's registry or fails a consistency
 * check, so a bad config entry drops out of the pool instead of crashing the
 * router. The pool is re-resolved on every read, including per-row rebuilds in
 * the model picker, so the warning is keyed per id to keep it off the render
 * cadence.
 */
export function tryDefineCandidate(
  modelId: string,
  opts: DefineCandidateOptions = {}
): BuiltInCandidateModel | undefined {
  const parsed = parseBuiltInModelID(modelId);
  if (!parsed) {
    logWarnOnce(
      `unknown-router-candidate:${modelId}`,
      '[Model-Router] Ignoring unknown router candidate id',
      { modelId }
    );
    return undefined;
  }
  try {
    return defineCandidate(parsed, opts);
  } catch (error) {
    logWarnOnce(
      `invalid-router-candidate:${modelId}`,
      '[Model-Router] Ignoring invalid router candidate',
      { modelId, cause: error }
    );
    return undefined;
  }
}
