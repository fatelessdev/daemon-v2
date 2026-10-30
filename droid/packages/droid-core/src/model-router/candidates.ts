// Callers must pre-filter through availability + org-policy helpers.
import {
  FACTORY_ROUTER_CANDIDATE_MODEL_IDS,
  getBaseVariant,
  getFactoryRouterCandidateSlot,
  getFactoryRouterCandidateSlotHead,
  getFastVariant,
  parseBuiltInModelID,
  resolveFactoryRouterCandidateSlot,
} from '@factory/utils/llm';

import { sanitizeOrganizationText } from './classifiers/prompt';
import {
  defineCandidate,
  getFactoryModelCard,
  tryDefineCandidate,
} from './defineCandidate';

import type { BuiltInCandidateModel, CandidateModel } from './types';
import type { BuiltInModelID } from '@factory/droid-sdk-core/protocol/llm';
import type { ResolvedAutoModelCandidate } from '@factory/utils/settings';

/**
 * Default Auto Model router pool, derived from the canonical candidate id list
 * in `@factory/utils/llm` (kept in lockstep by a unit test). Used as the
 * fallback when the `factory_router_candidates` dynamic config is absent,
 * empty, or leaves no usable candidates. Per-candidate metadata (card, cost,
 * reasoning, image support) is derived from the model registry by
 * {@link defineCandidate}.
 */
export const DEFAULT_CANDIDATES: readonly BuiltInCandidateModel[] =
  Object.freeze(
    FACTORY_ROUTER_CANDIDATE_MODEL_IDS.map((modelId) =>
      defineCandidate(modelId)
    )
  );

/**
 * Build the router candidate pool from an ordered list of model ids (typically
 * the deprecated `factory_router_candidates` dynamic config). Unknown or inconsistent ids
 * are dropped, and duplicates (by resolved model id) are removed to preserve
 * the selector's unique-id tiebreak assumption. Falls back to
 * {@link DEFAULT_CANDIDATES} when the input is absent/empty or yields no usable
 * candidates. Callers still filter the result through org policy.
 */
export function resolveRouterCandidates(
  modelIds: readonly string[] | undefined
): readonly BuiltInCandidateModel[] {
  if (!modelIds || modelIds.length === 0) return DEFAULT_CANDIDATES;
  const seen = new Set<string>();
  const candidates: BuiltInCandidateModel[] = [];
  for (const modelId of modelIds) {
    const candidate = tryDefineCandidate(modelId);
    if (!candidate || seen.has(candidate.modelId)) continue;
    seen.add(candidate.modelId);
    candidates.push(candidate);
  }
  return candidates.length > 0 ? candidates : DEFAULT_CANDIDATES;
}

function withOrganizationContext<T extends CandidateModel>(
  candidate: T,
  organizationContext: string | undefined
): T {
  return organizationContext
    ? { ...candidate, organizationContext }
    : candidate;
}

/**
 * Apply the organization's Auto Model candidate overrides (see
 * `resolveAutoModelCandidates`) to a resolved pool. Models turned off drop
 * out. A model with a Factory card keeps it, and the organization's card
 * rides along as tagged context. A model Factory has no card for takes the
 * organization's card as its card, sanitized the way the prompt sanitizes
 * authored context because a base card is written into the prompt verbatim.
 * Order follows `resolved`: pool order first, then the models the
 * organization added. `resolved` names each slot by its newest model, so a
 * pool entry naming an older generation matches its slot's entry. Only
 * built-in entries are pool members; the host builds candidates for the
 * organization's own custom models separately (see `defineCustomCandidate`).
 */
export function applyRouterCandidateOverrides(
  pool: readonly BuiltInCandidateModel[],
  resolved: readonly ResolvedAutoModelCandidate[]
): readonly BuiltInCandidateModel[] {
  const poolBySlot = new Map<string, BuiltInCandidateModel>();
  for (const candidate of pool) {
    const slotModelId = getFactoryRouterCandidateSlotHead(candidate.modelId);
    if (!poolBySlot.has(slotModelId)) poolBySlot.set(slotModelId, candidate);
  }
  const candidates: BuiltInCandidateModel[] = [];
  for (const entry of resolved) {
    const modelId = parseBuiltInModelID(entry.modelId);
    if (modelId === undefined || !entry.enabled) continue;
    const card = entry.organizationOverride?.card;
    const inPool = poolBySlot.get(modelId);
    const candidate =
      inPool ??
      (getFactoryModelCard(modelId) !== undefined
        ? tryDefineCandidate(modelId)
        : undefined);
    if (candidate) {
      candidates.push(withOrganizationContext(candidate, card));
      continue;
    }
    if (card === undefined) continue;
    const authored = tryDefineCandidate(modelId, {
      shortDescription: sanitizeOrganizationText(card),
    });
    if (authored) candidates.push(authored);
  }
  return candidates;
}

/**
 * `auto-fast` view of a resolved candidate pool: each candidate is replaced
 * by its fast variant where the registry declares one (metadata derived from
 * the variant's own registry entry; the capability card and any organization
 * context carry over from the base candidate), and families without a fast
 * variant keep their base candidate. Duplicates (by resolved model id) are
 * dropped to preserve the selector's unique-id tiebreak assumption. Callers
 * still filter the result through org policy, which is where blocked fast
 * variants drop out. Safety-net callers pair each fast variant with its base
 * model via {@link withBaseModelFallbacks}.
 */
export function toFastRouterCandidates(
  candidates: readonly BuiltInCandidateModel[]
): readonly BuiltInCandidateModel[] {
  const seen = new Set<string>();
  const fastCandidates: BuiltInCandidateModel[] = [];
  for (const candidate of candidates) {
    const fastModelId = getFastVariant(candidate.modelId);
    const fast =
      fastModelId !== undefined
        ? tryDefineCandidate(fastModelId, {
            shortDescription: candidate.shortDescription,
          })
        : undefined;
    const next = fast
      ? withOrganizationContext(fast, candidate.organizationContext)
      : candidate;
    if (!seen.has(next.modelId)) {
      seen.add(next.modelId);
      fastCandidates.push(next);
    }
  }
  return fastCandidates;
}

/** Ordered tier choices; a customer-routed generation never moves to a fast key. */
function resolveFactoryRouterCandidateModelIds(
  modelId: BuiltInModelID,
  {
    fast,
    hasByokMapping,
    isAvailable,
  }: {
    fast: boolean;
    hasByokMapping: (id: BuiltInModelID) => boolean;
    isAvailable: (id: string) => boolean;
  }
): readonly string[] {
  const fastId =
    fast && !hasByokMapping(modelId) ? getFastVariant(modelId) : undefined;
  return fastId !== undefined && isAvailable(fastId)
    ? [fastId, modelId]
    : [modelId];
}

function toServedFallbackCandidate(
  modelId: BuiltInModelID,
  {
    fast,
    hasByokMapping,
    isAvailable,
    shortDescription,
  }: {
    fast: boolean;
    hasByokMapping: (id: BuiltInModelID) => boolean;
    isAvailable: (candidateModelId: string) => boolean;
    shortDescription: string | undefined;
  }
): BuiltInCandidateModel | undefined {
  const options = shortDescription === undefined ? {} : { shortDescription };
  for (const candidateId of resolveFactoryRouterCandidateModelIds(modelId, {
    fast,
    hasByokMapping,
    isAvailable,
  })) {
    const candidate = tryDefineCandidate(candidateId, options);
    if (candidate !== undefined) return candidate;
  }
  return undefined;
}

/**
 * Collapse each candidate slot to the one model it serves for this user:
 * a candidate this user cannot use is replaced by its first usable older
 * generation (see `resolveFactoryRouterCandidateSlot` for precedence). Each
 * entry denotes its owning slot (see
 * `getFactoryRouterCandidateSlotHead`), so a fallback id listed next to its
 * slot head collapses into that slot instead of competing independently, and
 * each slot appears at most once. A slot with no usable member keeps its
 * candidate, so callers' policy filters drop it exactly as before. `fast`
 * pools (already mapped through {@link toFastRouterCandidates}) serve each
 * member through its own fast variant where one exists. A fast variant the
 * runtime cannot serve (`isAvailable`: feature flag or region, independent
 * of org policy) counts as absent, so its generation serves at base instead
 * of yielding to an older generation's fast variant; an org-policy block on
 * the fast variant still falls through to the older generation. A member the
 * org maps to its own BYOK model is served at base even in a fast pool, so
 * Auto Fast never moves that member's traffic off the customer's key.
 */
export function resolveRouterCandidateSlots(
  candidates: readonly BuiltInCandidateModel[],
  {
    fast = false,
    hasByokMapping,
    isAllowed,
    isAvailable,
  }: {
    fast?: boolean;
    hasByokMapping: (modelId: BuiltInModelID) => boolean;
    isAllowed: (modelId: BuiltInModelID) => boolean;
    isAvailable: (modelId: string) => boolean;
  }
): readonly BuiltInCandidateModel[] {
  const seenSlots = new Set<BuiltInModelID>();
  const resolved: BuiltInCandidateModel[] = [];
  for (const candidate of candidates) {
    const baseModelId =
      parseBuiltInModelID(getBaseVariant(candidate.modelId)) ??
      candidate.modelId;
    const slotHeadModelId = getFactoryRouterCandidateSlotHead(baseModelId);
    if (seenSlots.has(slotHeadModelId)) continue;
    seenSlots.add(slotHeadModelId);
    // The organization's card context belongs to the slot, so it rides along
    // to whichever generation serves it. The candidate's own card (which an
    // org authors for models Factory has no card for) describes only its own
    // generation, at either tier; other generations keep their own cards.
    const members = getFactoryRouterCandidateSlot(slotHeadModelId).flatMap(
      (modelId) => {
        const member = toServedFallbackCandidate(modelId, {
          fast,
          hasByokMapping,
          isAvailable,
          shortDescription:
            modelId === baseModelId ? candidate.shortDescription : undefined,
        });
        if (member === undefined) return [];
        if (member.modelId === candidate.modelId) return [candidate];
        return [withOrganizationContext(member, candidate.organizationContext)];
      }
    );
    const served =
      resolveFactoryRouterCandidateSlot(members, {
        hasByokMapping: (member) => hasByokMapping(member.modelId),
        isAllowed: (member) => isAllowed(member.modelId),
      }) ?? candidate;
    resolved.push(served);
  }
  return resolved;
}

/**
 * Safety-net view of a fast-tier pool: each candidate is immediately
 * followed by its base variant, so recovery can degrade from a fast
 * variant to its base model when the fast tier is policy-blocked or fails
 * at runtime. Models already at base (no fast variant) keep a single entry,
 * and duplicates are dropped to preserve the selector's unique-id tiebreak
 * assumption.
 */
export function withBaseModelFallbacks(
  candidates: readonly CandidateModel[]
): readonly CandidateModel[] {
  const seen = new Set<string>();
  const withBase: CandidateModel[] = [];
  for (const candidate of candidates) {
    if (!seen.has(candidate.modelId)) {
      seen.add(candidate.modelId);
      withBase.push(candidate);
    }
    const baseModelId = getBaseVariant(candidate.modelId);
    const base =
      baseModelId !== undefined && baseModelId !== candidate.modelId
        ? tryDefineCandidate(baseModelId)
        : undefined;
    if (base !== undefined && !seen.has(base.modelId)) {
      seen.add(base.modelId);
      withBase.push(base);
    }
  }
  return withBase;
}
