import { RoutedModelVisibilityPolicy } from '@factory/common/settings';

import { assertNever } from '../errors';
import {
  FACTORY_ROUTER_CANDIDATE_MODEL_IDS,
  getFactoryModelCard,
  getFactoryModelCardOwner,
  getFactoryRouterCandidateSlot,
  getFactoryRouterCandidateSlotHead,
  isCustomModelID,
  parseBuiltInModelID,
  resolveCustomModelBuiltInId,
} from '../llm';

import type {
  ResolveAutoModelCandidatesInput,
  ResolvedAutoModelCandidate,
  ResolvedRoutedModelVisibility,
} from './types';
import type {
  FactoryRouterCandidateOverride,
  FactoryRouterRule,
  GroupOverrides,
} from '@factory/common/settings';
import type {
  BuiltInModelID,
  CustomModelID,
} from '@factory/droid-sdk-core/protocol/llm';

/**
 * Whether session surfaces name the concrete model behind an Auto Model
 * pick. The organization's `routedModelVisibilityPolicy` decides first; only
 * `users_choose` lets the member's own `showRoutedModel` apply.
 * `off_for_everyone` and the unset default (which also covers self-serve
 * users without organization controls) are off, so a stale member value
 * never leaks through.
 */
export function resolveRoutedModelVisibility({
  organization,
  userEnabled,
}: {
  organization: RoutedModelVisibilityPolicy | undefined;
  userEnabled: boolean | undefined;
}): ResolvedRoutedModelVisibility {
  switch (organization) {
    case RoutedModelVisibilityPolicy.OnForEveryone:
      return { enabled: true, usersChoose: false };
    case RoutedModelVisibilityPolicy.UsersChoose:
      return { enabled: userEnabled ?? false, usersChoose: true };
    case RoutedModelVisibilityPolicy.OffForEveryone:
    case undefined:
      return { enabled: false, usersChoose: false };
    default:
      return assertNever(organization);
  }
}

/** Narrows a stored or received value to a policy this release knows. */
export function isRoutedModelVisibilityPolicy(
  value: unknown
): value is RoutedModelVisibilityPolicy {
  return Object.values(RoutedModelVisibilityPolicy).some(
    (policy) => policy === value
  );
}

const ROUTED_MODEL_VISIBILITY_PERMISSIVENESS = {
  [RoutedModelVisibilityPolicy.OffForEveryone]: 0,
  [RoutedModelVisibilityPolicy.UsersChoose]: 1,
  [RoutedModelVisibilityPolicy.OnForEveryone]: 2,
} satisfies Record<RoutedModelVisibilityPolicy, number>;

/**
 * The Auto Model visibility policy the caller's directory groups set, which
 * replaces the organization's for the caller. Across several groups the most
 * permissive value wins, matching group model access, which grants what any
 * of the caller's groups grants. `undefined` when none of the caller's
 * groups sets one, so the organization's policy stands.
 */
export function resolveGroupRoutedModelVisibilityPolicy(
  groupOverrides: GroupOverrides | undefined,
  directoryGroups: readonly string[] | undefined
): RoutedModelVisibilityPolicy | undefined {
  if (!groupOverrides) return undefined;
  let resolved: RoutedModelVisibilityPolicy | undefined;
  for (const groupId of directoryGroups ?? []) {
    const policy = Object.hasOwn(groupOverrides, groupId)
      ? groupOverrides[groupId]?.routedModelVisibilityPolicy
      : undefined;
    if (
      isRoutedModelVisibilityPolicy(policy) &&
      (resolved === undefined ||
        ROUTED_MODEL_VISIBILITY_PERMISSIVENESS[policy] >
          ROUTED_MODEL_VISIBILITY_PERMISSIVENESS[resolved])
    ) {
      resolved = policy;
    }
  }
  return resolved;
}

export function normalizeFactoryRouterRules(
  rules: readonly FactoryRouterRule[] | undefined
): FactoryRouterRule[] | undefined {
  const normalized =
    rules
      ?.map((rule) => {
        const guidance = rule.guidance.trim();
        if (guidance.length === 0) return undefined;
        const when = rule.when?.trim();
        return {
          ...(when && { when }),
          guidance,
        };
      })
      .filter((rule): rule is FactoryRouterRule => rule !== undefined) ?? [];

  return normalized.length > 0 ? normalized : undefined;
}

/**
 * Factory's default Auto Model pool as built-in ids, from the
 * `factory_router_candidates` dynamic config in configured order. Ids this
 * client's registry does not know are dropped and duplicates collapse; an
 * absent or unusable list falls back to the compiled-in pool. Routing derives
 * the same pool through droid-core's `resolveRouterCandidates`, which also
 * checks each id's registry card; editors that cannot load droid-core use
 * this id-level view.
 */
export function resolveAutoModelPoolModelIds(
  configuredModelIds: readonly string[] | undefined
): readonly BuiltInModelID[] {
  const pool: BuiltInModelID[] = [];
  for (const rawModelId of configuredModelIds ?? []) {
    const modelId = parseBuiltInModelID(rawModelId);
    if (modelId !== undefined && !pool.includes(modelId)) pool.push(modelId);
  }
  return pool.length > 0 ? pool : FACTORY_ROUTER_CANDIDATE_MODEL_IDS;
}

/**
 * An override as routing applies it: the card trimmed and a blank one
 * dropped, so "has a card" means the same thing everywhere downstream.
 * `undefined` when nothing effective is left.
 */
function normalizeAutoModelCandidateOverride(
  override: FactoryRouterCandidateOverride
): FactoryRouterCandidateOverride | undefined {
  const card = override.card?.trim();
  if (override.enabled === undefined && !card) return undefined;
  return {
    ...(override.enabled !== undefined && { enabled: override.enabled }),
    ...(card && { card }),
  };
}

/**
 * Final Auto Model candidate set: Factory's pool in pool order, then every
 * other model the organization listed, in its order. A pool model is on
 * unless the organization turns it off; any other model is on only when the
 * organization turns it on with a card. Model policy blocks a model outright.
 * Models that end up off stay in the result so editors can show them with
 * the reason; routing keeps the enabled ones. Built-in keys the registry does
 * not know are dropped.
 *
 * Overrides apply per candidate slot: a key naming an older generation of a
 * slot (for example one saved before the slot was upgraded) applies to the
 * slot's newest model, and a key naming the newest model wins over it.
 * Pool ids resolve to their slot the same way. A slot is blocked by policy
 * only when every generation in it is.
 *
 * Organization custom models (`custom:...` keys) follow the built-in
 * candidates in the organization's order, each mapped once to the built-in
 * it behaves like. Like any model outside the pool, one is on only when
 * turned on with a card, its own or that built-in's Factory card;
 * `isModelAllowed` judges it by its own id, since a custom model has no slot.
 */
export function resolveAutoModelCandidates({
  poolModelIds,
  organizationCandidates,
  isModelAllowed = () => true,
  findCustomModel,
}: ResolveAutoModelCandidatesInput): ResolvedAutoModelCandidate[] {
  const overrides = new Map<BuiltInModelID, FactoryRouterCandidateOverride>();
  const customOverrides = new Map<
    CustomModelID,
    FactoryRouterCandidateOverride
  >();
  const keyedBySlotHead = new Set<BuiltInModelID>();
  for (const [rawModelId, override] of Object.entries(
    organizationCandidates ?? {}
  )) {
    if (isCustomModelID(rawModelId)) {
      const normalized = normalizeAutoModelCandidateOverride(override);
      if (normalized) customOverrides.set(rawModelId, normalized);
      continue;
    }
    const parsedModelId = parseBuiltInModelID(rawModelId);
    if (parsedModelId === undefined) continue;
    const modelId = getFactoryRouterCandidateSlotHead(parsedModelId);
    const isSlotHeadKey = modelId === parsedModelId;
    if (keyedBySlotHead.has(modelId)) continue;
    if (overrides.has(modelId) && !isSlotHeadKey) continue;
    const normalized = normalizeAutoModelCandidateOverride(override);
    if (!normalized) continue;
    overrides.set(modelId, normalized);
    if (isSlotHeadKey) keyedBySlotHead.add(modelId);
  }
  const pool = new Set(poolModelIds.map(getFactoryRouterCandidateSlotHead));

  const resolved: ResolvedAutoModelCandidate[] = [];
  for (const modelId of new Set([...pool, ...overrides.keys()])) {
    const organizationOverride = overrides.get(modelId);
    const inDefaultPool = pool.has(modelId);
    const blockedByPolicy =
      !getFactoryRouterCandidateSlot(modelId).some(isModelAllowed);
    const enabled =
      !blockedByPolicy &&
      (inDefaultPool
        ? organizationOverride?.enabled !== false
        : organizationOverride?.enabled === true &&
          organizationOverride.card !== undefined);
    resolved.push({
      modelId,
      inDefaultPool,
      enabled,
      ...(blockedByPolicy && { blockedByPolicy }),
      ...(organizationOverride && { organizationOverride }),
    });
  }
  for (const [modelId, organizationOverride] of customOverrides) {
    const blockedByPolicy = !isModelAllowed(modelId);
    const capabilityModelId = resolveCustomModelBuiltInId(
      findCustomModel(modelId)
    );
    const factoryCardModelId =
      capabilityModelId && getFactoryModelCardOwner(capabilityModelId);
    const factoryCard =
      factoryCardModelId && getFactoryModelCard(factoryCardModelId);
    resolved.push({
      modelId,
      inDefaultPool: false,
      enabled:
        !blockedByPolicy &&
        organizationOverride.enabled === true &&
        (organizationOverride.card !== undefined || factoryCard !== undefined),
      ...(blockedByPolicy && { blockedByPolicy }),
      organizationOverride,
      ...(capabilityModelId !== undefined && { capabilityModelId }),
      ...(factoryCard !== undefined && { factoryCard, factoryCardModelId }),
    });
  }
  return resolved;
}

/**
 * The enabled custom model candidates that run as candidates of their own.
 * One that `slotEndpointIds` names, because an admitted slot already
 * dispatches to it as its Served by, is that slot: listing it again would
 * give the classifier two cards for one endpoint and let a fallback retry the
 * endpoint that just failed.
 */
export function getIndependentCustomCandidates(
  resolved: readonly ResolvedAutoModelCandidate[],
  slotEndpointIds: Iterable<string | undefined>
): ResolvedAutoModelCandidate[] {
  const servedBySlot = new Set(slotEndpointIds);
  return resolved.filter(
    (candidate) =>
      candidate.enabled &&
      isCustomModelID(candidate.modelId) &&
      !servedBySlot.has(candidate.modelId)
  );
}
