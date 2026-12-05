// Kept in its own file so the export has a cross-file production
// consumer; otherwise knip flags it as test-only.
import { ModelID, ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { logWarnOnce } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';
import {
  getBaseVariant,
  getFactoryModelCard,
  getFactoryRouterCandidateSlotHead,
  getLLMConfig,
  parseBuiltInModelID,
  resolveModelCapabilities,
  withEndpointMediaLimits,
} from '@factory/utils/llm';
import { resolveCustomModelReasoningEffort } from '@factory/utils/llm/providers/reasoning';

import { sanitizeOrganizationText } from './classifiers/prompt';
import { ROUTER_RELATIVE_TASK_COST } from './router-task-cost';

import type { BuiltInCandidateModel, CandidateModel } from './types';
import type {
  BuiltInModelID,
  CustomModelID,
  ModelProvider,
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
 * its Fast variant, which Auto Fast serves with the same card, inherit it,
 * as does a custom model candidate that inherits one of these cards.
 *
 * Kimi K3.1 Pro defaults to max; serve it at high, the effort its Kimi K3
 * fallback is served at.
 */
const ROUTER_REASONING_EFFORT_OVERRIDES: Partial<
  Record<BuiltInModelID, ReasoningEffort>
> = {
  [ModelID.GPT_5_6_LUNA]: ReasoningEffort.ExtraHigh,
  [ModelID.GPT_6_LUNA]: ReasoningEffort.ExtraHigh,
  [ModelID.GPT_6_LUNA_FAST]: ReasoningEffort.ExtraHigh,
  [ModelID.KIMI_K3_1_PRO]: ReasoningEffort.High,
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
      'Router candidate has no prompt card: pass shortDescription or register the model in MODEL_CARDS (@factory/utils/llm)',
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
  /** The organization's guidance, required only when no Factory card exists. */
  guidance?: string;
  /** The custom model's own default effort. */
  reasoningEffort: ReasoningEffort;
  /** Efforts the custom model accepts. */
  supportedReasoningEfforts: readonly ReasoningEffort[];
  /** The custom model's provider, whose ceiling applies to the calibration. */
  provider?: ModelProvider;
  supportsImages: boolean;
  /**
   * The built-in the custom model behaves like (its base model, else a match
   * on its model name). Its router effort override and cost come from this
   * model.
   */
  capabilityModelId?: BuiltInModelID;
  /**
   * The Factory card it inherits, as `resolveAutoModelCandidates` decided
   * (`ResolvedAutoModelCandidate.factoryCard`); never re-derived here.
   */
  factoryCard?: string;
  /**
   * Used only without `capabilityModelId`: the candidates it joins whose
   * cost is known.
   */
  dearestOf?: readonly CandidateModel[];
}

/**
 * A custom model that resolves to a built-in costs what that built-in costs.
 * One that resolves to nothing has no cost Factory can determine, so it
 * weighs as much as the dearest candidate whose cost is known: it is never
 * ranked cheaper than one of them.
 */
function getCustomCandidateCost({
  capabilityModelId,
  dearestOf = [],
}: Pick<
  DefineCustomCandidateOptions,
  'capabilityModelId' | 'dearestOf'
>): number {
  if (capabilityModelId !== undefined) {
    return getRouterRelativeTaskCost(capabilityModelId);
  }
  // No candidate has a known cost, so only unpriced custom models compete,
  // and any one shared weight ranks them the same.
  if (dearestOf.length === 0) return 1;
  return Math.max(...dearestOf.map((c) => c.relativeInputCost));
}

/**
 * Attaches the organization's text to a carded candidate as tagged context,
 * at construction and when a fast variant or slot fallback stands in for it.
 * Blank text attaches nothing.
 */
export function withOrganizationContext<
  T extends Pick<CandidateModel, 'shortDescription' | 'organizationContext'>,
>(candidate: T, organizationContext: string | undefined): T {
  return organizationContext
    ? { ...candidate, organizationContext }
    : candidate;
}

/**
 * How a candidate is described to the classifier: Factory's card, when there
 * is one, with the organization's text as tagged `organizationContext`;
 * otherwise only `fallbackDescription`, which the caller builds from that
 * text. Built-in and custom candidates share this rule.
 */
export function describeCandidate({
  factoryCard,
  organizationText,
  fallbackDescription,
}: {
  factoryCard: string | undefined;
  organizationText: string | undefined;
  fallbackDescription: () => string;
}): Pick<CandidateModel, 'shortDescription' | 'organizationContext'> {
  if (factoryCard === undefined) {
    return { shortDescription: fallbackDescription() };
  }
  return withOrganizationContext(
    { shortDescription: factoryCard },
    organizationText
  );
}

/**
 * Candidate for an organization custom model added to Auto Model as its own
 * candidate (not a BYOK mapping of a built-in). Its behaves-like model's
 * Factory card is supplemented by the organization's guidance, and it is
 * served at that model's router effort override when the card brings one,
 * so the card's calibration holds. The endpoint's own media limits replace
 * the card's media claims (`withEndpointMediaLimits`). Without a Factory
 * card, its sanitized display name and guidance describe it at its own
 * default effort.
 */
export function defineCustomCandidate({
  modelId,
  displayName,
  guidance,
  reasoningEffort,
  supportedReasoningEfforts,
  provider,
  supportsImages,
  capabilityModelId,
  factoryCard,
  dearestOf,
}: DefineCustomCandidateOptions): CandidateModel {
  // Native PDF support is the endpoint capability resolver's call for a
  // custom endpoint, not the caller's.
  const { supportsPDFs } = resolveModelCapabilities({
    config: undefined,
    customModel: { noImageSupport: !supportsImages },
  });
  const calibratedEffort =
    capabilityModelId === undefined || factoryCard === undefined
      ? undefined
      : ROUTER_REASONING_EFFORT_OVERRIDES[capabilityModelId];
  const trimmedGuidance = guidance?.trim();
  if (factoryCard === undefined && !trimmedGuidance) {
    throw new MetaError('Custom router candidate has no prompt card', {
      modelId,
    });
  }
  // A generic Chat Completions endpoint runs the calibration at its ceiling.
  const servedEffort =
    calibratedEffort &&
    resolveCustomModelReasoningEffort({
      provider,
      reasoningEffort: calibratedEffort,
      supported: supportedReasoningEfforts,
    });
  return {
    modelId,
    reasoningEffort:
      servedEffort !== undefined &&
      supportedReasoningEfforts.includes(servedEffort)
        ? servedEffort
        : reasoningEffort,
    supportsImages,
    ...describeCandidate({
      factoryCard:
        factoryCard &&
        withEndpointMediaLimits(factoryCard, { supportsImages, supportsPDFs }),
      organizationText: trimmedGuidance,
      fallbackDescription: () =>
        [displayName, trimmedGuidance ?? '']
          .map((text) => sanitizeOrganizationText(text))
          .join('\n'),
    }),
    relativeInputCost: getCustomCandidateCost({ capabilityModelId, dearestOf }),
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
