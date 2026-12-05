import { resolveModelId } from '../llm/model-registry';

import type {
  ModelPolicy,
  PolicyModelId,
  ResolvedModelPolicy,
} from '@factory/common/policy';
import type {
  ModelID,
  ReasoningEffort,
} from '@factory/droid-sdk-core/protocol/llm';

// Accepts both the strict @factory/common/policy ModelPolicy and the lenient
// @factory/common/settings ModelPolicy (where allowCustomModels is optional).
// Everything else lines up, and raw.allowCustomModels is defaulted below.
type ParseModelPolicyInput = Omit<ModelPolicy, 'allowCustomModels'> & {
  allowCustomModels?: boolean;
};

/**
 * Map every stored model id to its canonical registry id, deduplicated in
 * first-seen order. Admin policies persist whatever id the picker offered at
 * the time, so a list may hold a retired alias (`gemini-3-pro-preview`) while
 * the request carries its successor, or vice versa. Ids the registry does not
 * know keep their raw spelling so legacy policies stay readable.
 */
export function canonicalizeModelIds<TModelId extends PolicyModelId>(
  modelIds: readonly TModelId[] | null | undefined
): (TModelId | ModelID)[] | undefined {
  // Stale persisted JSON can carry null where the type says undefined.
  if (modelIds == null) return undefined;
  return [
    ...new Set(modelIds.map((modelId) => resolveModelId(modelId) ?? modelId)),
  ];
}

/**
 * Key every per-model reasoning rule by its canonical registry id, merging
 * the rules of ids that name the same model and dropping empty ones. Returns
 * undefined when no model has a disabled level.
 */
export function canonicalizeDisabledReasoningEfforts(
  rules: Readonly<Record<string, readonly ReasoningEffort[]>> | null | undefined
): Record<string, ReasoningEffort[]> | undefined {
  if (rules == null) return undefined;
  const byModelId = new Map<string, Set<ReasoningEffort>>();
  for (const [modelId, efforts] of Object.entries(rules)) {
    if (!Array.isArray(efforts) || efforts.length === 0) continue;
    const canonicalId = resolveModelId(modelId) ?? modelId;
    const merged = byModelId.get(canonicalId) ?? new Set<ReasoningEffort>();
    for (const effort of efforts) merged.add(effort);
    byModelId.set(canonicalId, merged);
  }
  if (byModelId.size === 0) return undefined;
  return Object.fromEntries(
    [...byModelId].map(([modelId, efforts]) => [modelId, [...efforts]])
  );
}

// Interpret a raw ModelPolicy as a normalized ResolvedModelPolicy (allow-all /
// allowlist / denylist) whose model lists are canonical; see tests for the
// priority rules.
export function parseModelPolicy(
  raw: ParseModelPolicyInput | undefined
): ResolvedModelPolicy {
  const base = {
    allowCustomModels: raw?.allowCustomModels ?? true,
    allowedBaseUrls: raw?.allowedBaseUrls,
    isFastModelsAllowed: raw?.isFastModelsAllowed,
    requireExplicitOptInModelIds: canonicalizeModelIds(
      raw?.requireExplicitOptInModelIds
    ),
    allowFactoryRouterByok: raw?.allowFactoryRouterByok,
    factoryRouterByokOnly: raw?.factoryRouterByokOnly,
    disabledReasoningEfforts: canonicalizeDisabledReasoningEfforts(
      raw?.disabledReasoningEfforts
    ),
  };

  if (!raw) {
    return { kind: 'allow-all', ...base };
  }

  const allowed = canonicalizeModelIds(raw.allowedModelIds) ?? [];
  const blocked = canonicalizeModelIds(raw.blockedModelIds) ?? [];
  const requireExplicitOptInSet = new Set<string>(
    base.requireExplicitOptInModelIds ?? []
  );
  const explicitlyBlockedSet = new Set(
    blocked.filter((id) => !requireExplicitOptInSet.has(id))
  );

  if (raw.allowAllFactoryModels === false) {
    return {
      kind: 'allowlist',
      allowedModelIds: allowed.filter((id) => !explicitlyBlockedSet.has(id)),
      ...(blocked.length > 0 ? { blockedModelIds: blocked } : {}),
      ...base,
    };
  }

  if (allowed.length > 0) {
    return {
      kind: 'allowlist',
      allowedModelIds: allowed.filter((id) => !explicitlyBlockedSet.has(id)),
      ...(blocked.length > 0 ? { blockedModelIds: blocked } : {}),
      ...base,
    };
  }

  if (blocked.length > 0) {
    return { ...base, kind: 'denylist', blockedModelIds: blocked };
  }

  return { kind: 'allow-all', ...base };
}

// Serialize a ResolvedModelPolicy to an enforcer-compatible ModelPolicy;
// denylist must emit allowAllFactoryModels=true (false reads as "block all").
export function serializeModelPolicy(
  resolved: ResolvedModelPolicy
): ModelPolicy {
  const base = {
    allowCustomModels: resolved.allowCustomModels,
    ...(resolved.allowedBaseUrls !== undefined
      ? { allowedBaseUrls: resolved.allowedBaseUrls }
      : {}),
    ...(resolved.isFastModelsAllowed !== undefined
      ? { isFastModelsAllowed: resolved.isFastModelsAllowed }
      : {}),
    ...(resolved.requireExplicitOptInModelIds !== undefined
      ? { requireExplicitOptInModelIds: resolved.requireExplicitOptInModelIds }
      : {}),
    ...(resolved.allowFactoryRouterByok !== undefined
      ? { allowFactoryRouterByok: resolved.allowFactoryRouterByok }
      : {}),
    ...(resolved.factoryRouterByokOnly !== undefined
      ? { factoryRouterByokOnly: resolved.factoryRouterByokOnly }
      : {}),
    ...(resolved.disabledReasoningEfforts !== undefined
      ? { disabledReasoningEfforts: resolved.disabledReasoningEfforts }
      : {}),
    ...(resolved.blockedModelIds !== undefined &&
    resolved.blockedModelIds.length > 0
      ? { blockedModelIds: resolved.blockedModelIds }
      : {}),
  };

  if (resolved.kind === 'allow-all') {
    return {
      allowAllFactoryModels: true,
      ...base,
    };
  }

  if (resolved.kind === 'allowlist') {
    return {
      allowedModelIds: resolved.allowedModelIds,
      allowAllFactoryModels: false,
      ...base,
    };
  }

  return {
    blockedModelIds: resolved.blockedModelIds,
    allowAllFactoryModels: true,
    ...base,
  };
}
