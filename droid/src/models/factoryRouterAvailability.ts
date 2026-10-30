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
  isCustomModelID,
  isFastModel,
  isRouterModel,
  loggableModelRef,
  parseBuiltInModelID,
} from '@factory/utils/llm';
import { resolveAutoModelCandidates } from '@factory/utils/settings';

import {
  getAvailableModelIds,
  getDefaultModelId,
  isModelAllowed,
} from '@/models/availability';
import {
  getAllowedRouterByokModelId,
  getAdditionalFactoryRouterCandidates,
  getFactoryRouterServing,
  isFactoryRouterCandidateAllowed,
  resolveFactoryRouterGenerationModel,
} from '@/models/factoryRouterByok';
import { getSettingsService } from '@/services/SettingsService';

import type {
  CandidateModel,
  ClassifierTelemetrySource,
} from '@factory/droid-core/model-router';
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
 * {@link getAdditionalFactoryRouterCandidates}). With the task-cost weights
 * flag off, every candidate is weighed by {@link withInputTokenCost} instead.
 */
export function getFactoryRouterCandidates(
  routerModelId: RouterID
): readonly CandidateModel[] {
  const pool = resolveRouterCandidates(getConfiguredRouterModelIds());
  const serving = getFactoryRouterServing();
  const resolved = resolveAutoModelCandidates({
    poolModelIds: pool.map((candidate) => candidate.modelId),
    organizationCandidates:
      getSettingsService().getAutoModelCandidateOverrides(),
    // Built-in policy is applied per slot member below, so a blocked
    // candidate can degrade to an older generation; a custom model has no
    // slot and is judged by its own id here.
    isModelAllowed: serving.isPoolEntryAllowed,
  });
  const candidates = applyRouterCandidateOverrides(pool, resolved);
  const fast = isFastModel(routerModelId);
  const availableModelIds = getAvailableModelIds();
  const slots = resolveRouterCandidateSlots(
    fast ? toFastRouterCandidates(candidates) : candidates,
    {
      fast,
      hasByokMapping: (modelId) =>
        getAllowedRouterByokModelId(modelId) !== undefined,
      isAllowed: isFactoryRouterCandidateAllowed,
      isAvailable: (modelId) => availableModelIds.has(modelId),
    }
  );
  const admittedSlots = slots.filter((candidate) =>
    isFactoryRouterCandidateAllowed(candidate.modelId)
  );
  const servedBySlot = new Set<string | undefined>(
    admittedSlots.map((candidate) =>
      getAllowedRouterByokModelId(candidate.modelId)
    )
  );
  const routerCandidates = [
    ...slots,
    ...getAdditionalFactoryRouterCandidates(
      resolved,
      admittedSlots,
      (modelId) => servedBySlot.has(modelId)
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
  /** Built-in id (`:byok`-suffixed for custom dispatch, `custom` for a custom model candidate); safe for logs and metrics. */
  telemetrySource: ClassifierTelemetrySource;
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
    const modelId = resolveFactoryRouterGenerationModel(candidate.modelId);
    return {
      modelId,
      telemetrySource: isCustomModelID(candidate.modelId)
        ? 'custom'
        : modelId === candidate.modelId
          ? candidate.modelId
          : `${candidate.modelId}:byok`,
      reasoningEffort: candidate.reasoningEffort,
    };
  }
  const modelId = getDefaultModelId();
  return { modelId, telemetrySource: modelId };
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
  if (!isRouterModel(model)) return model;
  if (isFactoryRouterSelectable(model)) return model;
  const fallback =
    model !== FACTORY_ROUTER_MODEL_ID && isFactoryRouterSelectable()
      ? FACTORY_ROUTER_MODEL_ID
      : getFactoryRouterFallbackModel();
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
