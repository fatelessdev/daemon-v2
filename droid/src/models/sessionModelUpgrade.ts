import {
  getBaseVariant,
  getFactoryRouterCandidateSlot,
  getFactoryRouterCandidateSlotHead,
  getFastVariant,
  getSessionModelUpgradeTarget,
  isFastModel,
  isRouterModel,
  parseBuiltInModelID,
} from '@factory/utils/llm';

import { getRuntimeAuthConfig } from '@/environment';
import {
  getAvailableModelIds,
  getDeployableModels,
} from '@/models/availability';
import { UpgradeFailureReason } from '@/models/enums';
import { getFactoryRouterCandidates } from '@/models/factoryRouterAvailability';
import { isFactoryRouterCandidateAllowed } from '@/models/factoryRouterByok';
import type { UpgradeResolutionResult } from '@/models/types';
import { getSettingsService } from '@/services/SettingsService';

import type { EffectiveFactoryRouterModel } from '@factory/common/session/settings';
import type {
  BuiltInModelID,
  RouterID,
} from '@factory/droid-sdk-core/protocol/llm';

/** Returns undefined for unprimed Router sessions (no router decision yet). */
export function resolveConcreteTurnModelId(
  sessionModelId: string,
  effectiveFactoryRouterModel: EffectiveFactoryRouterModel | undefined
): string | undefined {
  if (!isRouterModel(sessionModelId)) return sessionModelId;
  return effectiveFactoryRouterModel?.modelId;
}

/**
 * Router-only: users who explicitly picked a model must not have that
 * choice overridden. `effectiveFactoryRouterModel` is session-scoped: it
 * is retained while either model slot (main or spec) is still Auto Model,
 * so its presence only means a router pick was primed at some point, NOT
 * that the current turn is router-driven. Callers gating per-turn
 * surfaces (tool availability, nudge injection, the upgrade executor)
 * must also check `isRouterModel(getDisplayActiveModel())`.
 * Checks only whether an upgrade path exists, not whether it is usable.
 */
export function isSessionModelUpgradeAvailable(
  effectiveFactoryRouterModel: EffectiveFactoryRouterModel | undefined
): boolean {
  if (effectiveFactoryRouterModel === undefined) return false;
  return (
    getSessionModelUpgradeTarget(effectiveFactoryRouterModel.modelId) !==
    undefined
  );
}

/**
 * `target`, then the older generations of its Auto Model slot that still
 * outrank the running model, so a blocked newest target (Opus 5.5) degrades
 * within its line (Opus 5) before the walk moves to the next tier.
 */
function getUpgradeTargetGenerations(
  target: BuiltInModelID,
  concreteBaseId: string
): readonly BuiltInModelID[] {
  const slot = getFactoryRouterCandidateSlot(
    getFactoryRouterCandidateSlotHead(target)
  );
  const generations = slot.slice(Math.max(slot.indexOf(target), 0));
  const runningIndex = generations.findIndex((id) => id === concreteBaseId);
  return runningIndex < 0 ? generations : generations.slice(0, runningIndex);
}

// Airgap upgrades must stay in Auto's BYOK candidate pool; the direct
// catalog has no managed models to upgrade to.
function getRouterCandidateIds(routerModelId: RouterID): ReadonlySet<string> {
  return new Set(
    getFactoryRouterCandidates(routerModelId).map((model) => model.modelId)
  );
}

function resolveUpgradeTargetWithModels({
  sessionModelId,
  concrete,
  availableModelIds,
}: {
  sessionModelId: string;
  concrete: string | undefined;
  availableModelIds: ReadonlySet<string>;
}): UpgradeResolutionResult {
  if (concrete === undefined) {
    return { sessionModelId, reason: UpgradeFailureReason.NoEffectiveModel };
  }

  const baseTarget = getSessionModelUpgradeTarget(concrete);
  if (!baseTarget) {
    return {
      sessionModelId,
      concreteModelId: concrete,
      reason: UpgradeFailureReason.UpgradeNotDefined,
    };
  }

  const targetFailure = (
    target: BuiltInModelID
  ): UpgradeFailureReason | undefined => {
    if (!availableModelIds.has(target)) {
      return UpgradeFailureReason.TargetNotAvailable;
    }
    if (
      getRuntimeAuthConfig().airgapEnabled
        ? !isFactoryRouterCandidateAllowed(target)
        : !getSettingsService().validateModelAccess(target).allowed
    ) {
      return UpgradeFailureReason.TargetNotAllowed;
    }
    return undefined;
  };

  let firstFailure:
    | { reason: UpgradeFailureReason; targetModelId: BuiltInModelID }
    | undefined;
  const concreteBaseId = getBaseVariant(concrete) ?? concrete;
  const visitedTiers = new Set<string>([concrete, concreteBaseId]);
  const triedTargets = new Set<string>([concrete, concreteBaseId]);
  let candidate: BuiltInModelID | undefined = baseTarget;
  while (candidate !== undefined && !visitedTiers.has(candidate)) {
    visitedTiers.add(candidate);
    for (const target of getUpgradeTargetGenerations(
      candidate,
      concreteBaseId
    )) {
      if (triedTargets.has(target)) continue;
      triedTargets.add(target);
      const failure = targetFailure(target);
      if (failure !== undefined) {
        firstFailure ??= { reason: failure, targetModelId: target };
        continue;
      }
      // A fast running pick upgrades within fast mode when the accepted
      // target's fast variant clears the same checks.
      const fastTarget = isFastModel(concrete)
        ? parseBuiltInModelID(getFastVariant(target))
        : undefined;
      return {
        sessionModelId,
        concreteModelId: concrete,
        targetModelId:
          fastTarget !== undefined && targetFailure(fastTarget) === undefined
            ? fastTarget
            : target,
      };
    }
    candidate = getSessionModelUpgradeTarget(candidate);
  }

  return {
    sessionModelId,
    concreteModelId: concrete,
    ...(firstFailure ?? { reason: UpgradeFailureReason.UpgradeNotDefined }),
  };
}

/**
 * Synchronous catalog gate using cached availability and current policy.
 * Execution still resolves availability asynchronously and revalidates policy.
 */
export function isSessionModelUpgradeUsable(
  effectiveFactoryRouterModel: EffectiveFactoryRouterModel | undefined,
  routerModelId: RouterID
): boolean {
  return (
    resolveUpgradeTargetWithModels({
      sessionModelId: routerModelId,
      concrete: resolveConcreteTurnModelId(
        routerModelId,
        effectiveFactoryRouterModel
      ),
      availableModelIds: getRuntimeAuthConfig().airgapEnabled
        ? getRouterCandidateIds(routerModelId)
        : getAvailableModelIds(),
    }).reason === undefined
  );
}

/**
 * Resolve the concrete upgrade target for a routed session, walking the
 * upgrade chain past targets this session cannot use (feature flag off,
 * org policy). Each tier tries its newest model first, then its older
 * slot generations, so an unusable mid-tier degrades instead of
 * dead-ending the rescue path. When the whole chain is unusable, the
 * first skipped target's failure is reported to match the single-hop
 * behavior. Shared by the UpgradeSessionModel executor and the upgrade
 * nudge injection gate so the nudge never advertises an upgrade the tool
 * would refuse. A fast running pick prefers the accepted target's fast
 * variant when it clears the same checks, so fast sessions upgrade
 * within fast mode and degrade to the base target when the variant is
 * blocked.
 */
export async function resolveUpgradeTarget(
  sessionModelId: string,
  effectiveFactoryRouterModel: EffectiveFactoryRouterModel | undefined
): Promise<UpgradeResolutionResult> {
  const concrete = resolveConcreteTurnModelId(
    sessionModelId,
    effectiveFactoryRouterModel
  );

  // Terminal failures (no pick, no upgrade path) must not wait on the catalog.
  // A target the organization blocks is still deployable, so it is reported
  // as not allowed rather than unavailable.
  const availableModelIds =
    concrete !== undefined && getSessionModelUpgradeTarget(concrete)
      ? getRuntimeAuthConfig().airgapEnabled && isRouterModel(sessionModelId)
        ? getRouterCandidateIds(sessionModelId)
        : new Set((await getDeployableModels()).map((m) => m.id))
      : new Set<string>();
  return resolveUpgradeTargetWithModels({
    sessionModelId,
    concrete,
    availableModelIds,
  });
}
