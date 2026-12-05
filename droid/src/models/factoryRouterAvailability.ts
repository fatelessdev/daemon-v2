import {
  FACTORY_ROUTER_CANDIDATES,
  FactoryFeatureFlags,
} from '@factory/common/feature-flags';
import {
  applyRouterCandidateOverrides,
  resolveRouterCandidateSlots,
  resolveRouterCandidates,
  toFastRouterCandidates,
} from '@factory/droid-core/model-router';
import { FACTORY_ROUTER_MODEL_ID } from '@factory/droid-sdk-core/protocol/llm';
import { logWarn } from '@factory/logging';
import { getFlag, readDynamicConfig } from '@factory/runtime/feature-flags';
import {
  getLLMConfig,
  isFastModel,
  isRouterModel,
  loggableModelRef,
  parseBuiltInModelID,
  resolveModelCapabilities,
  resolveRouterModelFallback,
  withEndpointMediaLimits,
} from '@factory/utils/llm';
import {
  createOrganizationCustomModelLookup,
  findCustomModel,
} from '@factory/utils/models';
import { resolveAutoModelCandidates } from '@factory/utils/settings';

import {
  getAvailableModelIds,
  getDefaultModelId,
  isModelAllowed,
} from '@/models/availability';
import {
  getAdditionalFactoryRouterCandidates,
  getFactoryRouterServing,
  isFactoryRouterCandidateAllowed,
  resolveFactoryRouterGenerationModel,
} from '@/models/factoryRouterByok';
import { getSettingsService } from '@/services/SettingsService';

import type { CustomModel } from '@factory/common/settings';
import type { CandidateModel } from '@factory/droid-core/model-router';
import type {
  ReasoningEffort,
  RouterID,
} from '@factory/droid-sdk-core/protocol/llm';

/**
 * Ordered router candidate ids from the deprecated `factory_router_candidates`
 * dynamic config. Returns `undefined` before the first successful feature-flag
 * fetch or when the payload fails schema validation, so callers fall back to
 * the compiled-in default pool via {@link resolveRouterCandidates}.
 */
function getConfiguredRouterModelIds(): string[] | undefined {
  return readDynamicConfig(FACTORY_ROUTER_CANDIDATES)?.modelIds;
}

/**
 * A candidate's cost weight while task-cost weights are off: the registry's
 * input token multiplier for a built-in, a neutral 1 for a custom model.
 */
function withInputTokenCost(candidate: CandidateModel): CandidateModel {
  const modelId = parseBuiltInModelID(candidate.modelId);
  return {
    ...candidate,
    relativeInputCost:
      modelId === undefined
        ? 1
        : getLLMConfig({ modelId }).cost.tokenMultiplier,
  };
}

/**
 * A pool slot as the custom model it dispatches to (`servedModel`; absent
 * for an unmapped slot) can serve it. The request path keeps a custom
 * model's images only when its `noImageSupport` is `false`, whatever its
 * built-in reads, so the slot's image support and its card's image claims
 * follow that endpoint: otherwise an image turn routes to an endpoint that
 * strips the image, or never to one that reads it. The card's PDF claims
 * are left as written.
 */
function withServedMediaSupport<T extends CandidateModel>(
  candidate: T,
  servedModel: CustomModel | undefined
): T {
  if (servedModel === undefined) return candidate;
  const { supportsImages } = resolveModelCapabilities({
    config: undefined,
    customModel: servedModel,
  });
  const shortDescription = withEndpointMediaLimits(candidate.shortDescription, {
    supportsImages,
    supportsPDFs: true,
  });
  if (
    supportsImages === candidate.supportsImages &&
    shortDescription === candidate.shortDescription
  ) {
    return candidate;
  }
  return { ...candidate, supportsImages, shortDescription };
}

/**
 * Resolved candidate pool for the configured router id: Factory's pool with
 * the organization's candidate overrides applied (on/off, plus card context
 * for the classifier). `auto-fast` maps the customized base pool through
 * registry fast variants, so both tiers honor the same
 * `factory_router_candidates` rollout and the same overrides. Each slot then
 * collapses to the one model it serves for this user (a blocked candidate
 * degrades to its older generation). Slots with no usable member stay in the
 * pool, so callers still filter through
 * {@link isFactoryRouterCandidateAllowed}. The organization's own custom
 * models follow the pool, in the organization's order, except one an
 * admitted slot already dispatches to as its Served by: listing that
 * endpoint twice would give the classifier two cards for it and let a
 * fallback retry the endpoint that just failed. The admitted slots price a
 * custom model that resolves to no built-in (see
 * {@link getAdditionalFactoryRouterCandidates}). A slot mapped to a custom
 * model reads images as that endpoint does (see
 * {@link withServedMediaSupport}). With the task-cost weights flag off,
 * every candidate is weighed by {@link withInputTokenCost} instead.
 */
export function getFactoryRouterCandidates(
  routerModelId: RouterID
): readonly CandidateModel[] {
  const pool = resolveRouterCandidates(getConfiguredRouterModelIds());
  const settings = getSettingsService();
  const customModels = settings.getCustomModels();
  const findOrganizationModel = createOrganizationCustomModelLookup(
    customModels,
    () => settings.getOrganizationOnlyCustomModelIds()
  );
  const serving = getFactoryRouterServing(customModels);
  const resolved = resolveAutoModelCandidates({
    poolModelIds: pool.map((candidate) => candidate.modelId),
    organizationCandidates: settings.getAutoModelCandidateOverrides(),
    // Built-in policy is applied per slot member below, so a blocked
    // candidate can degrade to an older generation; a custom model has no
    // slot and is judged by its own id here.
    isModelAllowed: serving.isPoolEntryAllowed,
    findCustomModel: findOrganizationModel,
  });
  const candidates = applyRouterCandidateOverrides(pool, resolved);
  const fast = isFastModel(routerModelId);
  const availableModelIds = getAvailableModelIds();
  const servedSlots = resolveRouterCandidateSlots(
    fast ? toFastRouterCandidates(candidates) : candidates,
    {
      fast,
      hasByokMapping: (modelId) =>
        serving.getMappedModelId(modelId) !== undefined,
      isAllowed: isFactoryRouterCandidateAllowed,
      isAvailable: (modelId) => availableModelIds.has(modelId),
    }
  ).map((slot) => {
    const endpointId = serving.getMappedModelId(slot.modelId);
    return {
      candidate: withServedMediaSupport(
        slot,
        endpointId === undefined
          ? undefined
          : (findCustomModel(endpointId, customModels) ?? undefined)
      ),
      endpointId,
    };
  });
  const slots = servedSlots.map(({ candidate }) => candidate);
  const admittedSlots = servedSlots.filter(({ candidate }) =>
    isFactoryRouterCandidateAllowed(candidate.modelId)
  );
  const routerCandidates = [
    ...slots,
    ...getAdditionalFactoryRouterCandidates(
      resolved,
      admittedSlots.map(({ candidate }) => candidate),
      admittedSlots.map(({ endpointId }) => endpointId),
      findOrganizationModel
    ),
  ];
  return getFlag(FactoryFeatureFlags.FactoryRouterTaskCostWeights)
    ? routerCandidates
    : routerCandidates.map(withInputTokenCost);
}

export function getAllowedFactoryRouterCandidates(
  routerModelId: RouterID = FACTORY_ROUTER_MODEL_ID
): CandidateModel[] {
  return getFactoryRouterCandidates(routerModelId).filter((candidate) =>
    isFactoryRouterCandidateAllowed(candidate.modelId)
  );
}

/**
 * Hard input windows of the models an Auto Model turn may dispatch to
 * (BYOK-swapped), so a caller can bound a message before the router picks.
 */
export function getFactoryRouterCandidateInputWindows(
  routerModelId: RouterID
): number[] {
  const settingsService = getSettingsService();
  return getAllowedFactoryRouterCandidates(routerModelId).map(
    (candidate) =>
      settingsService.getModelInputWindow({
        modelId: resolveFactoryRouterGenerationModel(candidate.modelId),
        reasoningEffort: candidate.reasoningEffort,
      }).maxInputTokens
  );
}

export function hasAnyAllowedFactoryRouterCandidate(
  routerModelId: RouterID = FACTORY_ROUTER_MODEL_ID
): boolean {
  return getFactoryRouterCandidates(routerModelId).some((candidate) =>
    isFactoryRouterCandidateAllowed(candidate.modelId)
  );
}

/**
 * The `auto` policy row + at least one candidate allowed. Use for
 * every Router entry point; the policy-row check keeps setters consistent
 * with the model picker. The fast router (`auto-fast`) runs the same checks
 * against its own candidate set, and additionally requires its own feature
 * flag and the org's fast-model policy, both enforced by the standard
 * model-availability predicate.
 */
export function isFactoryRouterSelectable(
  routerModelId: RouterID = FACTORY_ROUTER_MODEL_ID
): boolean {
  if (
    !getSettingsService().validateModelAccess(FACTORY_ROUTER_MODEL_ID).allowed
  ) {
    return false;
  }
  if (!hasAnyAllowedFactoryRouterCandidate(routerModelId)) return false;
  if (routerModelId === FACTORY_ROUTER_MODEL_ID) return true;
  return isModelAllowed(routerModelId);
}

interface ResolvedUnprimedFactoryRouterModel {
  modelId: string;
  /** Candidate's routed effort; absent on the policy-blind default fallback. */
  reasoningEffort?: ReasoningEffort;
}

/**
 * Unprimed Auto Model reads must report a plausible member of the eligible
 * candidate pool (BYOK-swapped), not a policy-blind registry default: for a
 * BYOK-only pool the fallback is a mapping, keeping dependent reads (e.g.
 * title generation's plane decision) consistent with where router traffic
 * actually dispatches. Pool order is most-capable-first. Registry default
 * when the pool is empty.
 */
export function resolveUnprimedFactoryRouterModel(): ResolvedUnprimedFactoryRouterModel {
  const candidate = getAllowedFactoryRouterCandidates()[0];
  if (candidate) {
    return {
      modelId: resolveFactoryRouterGenerationModel(candidate.modelId),
      reasoningEffort: candidate.reasoningEffort,
    };
  }
  return { modelId: getDefaultModelId() };
}

/**
 * Concrete model to land on when a router id cannot be used. The router is
 * most often unselectable because the org blocks every candidate, and such
 * an org usually blocks the built-in default too, so the fallback must be
 * policy-aware or the setter it feeds throws. Router pseudo-ids are excluded
 * even when the policy row allows them: they sit first in the CLI model
 * order, and falling back from `auto` to `auto` would leave the slot on an
 * unusable router.
 */
function getFactoryRouterFallbackModel(): string {
  return (
    getSettingsService().getFirstAllowedModel(
      (modelId) => !isRouterModel(modelId)
    ) ?? getDefaultModelId()
  );
}

/**
 * Pass-through for non-Router ids; for router ids, returns them unchanged
 * if still selectable, otherwise falls back. Defensive net for any setter
 * that may receive a router id from a programmatic caller (resume, daemon
 * protocol, mission file write) after the user lost Router access.
 * `auto-fast` degrades to `auto` when only the fast tier is unavailable.
 */
export function resolveIfFactoryRouterOrFallback(
  model: string,
  options: { slotLabel: string; sessionId?: string }
): string {
  const fallback = resolveRouterModelFallback(model, {
    isRouterSelectable: isFactoryRouterSelectable,
    resolveConcreteFallback: getFactoryRouterFallbackModel,
  });
  if (fallback === model) return model;
  logWarn(
    '[Model-Router] Router is not selectable; coercing setter to fallback',
    {
      sessionId: options.sessionId,
      slot: options.slotLabel,
      modelId: model,
      fallbackModelId: loggableModelRef(fallback),
    }
  );
  return fallback;
}
