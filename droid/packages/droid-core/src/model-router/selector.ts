import { RoutingReason } from '@factory/common/api/analytics';

import { QUALITY_THRESHOLD, ROUTINE_MIN_VIABLE_SHARE } from './constants';

import type {
  CandidateModel,
  CandidateScore,
  ClassifierResult,
  ClassifierSignals,
  ModelOption,
  ModelSelector,
  ScoredCandidate,
  Selection,
} from './types';

/** Drops scores that reference a modelId not in the catalog. */
function joinScores(
  candidates: readonly CandidateModel[],
  scores: readonly CandidateScore[]
): ScoredCandidate[] {
  const byId = new Map(scores.map((s) => [s.modelId, s.score] as const));
  return candidates.map((candidate) => ({
    candidate,
    score: byId.get(candidate.modelId) ?? 0,
  }));
}

function toOption(
  scored: ScoredCandidate,
  rank: number,
  rationale: string
): ModelOption {
  return {
    modelId: scored.candidate.modelId,
    reasoningEffort: scored.candidate.reasoningEffort,
    rank,
    rationale,
    score: scored.score,
  };
}

/**
 * Caller must hand over a policy-allowed candidate so the agent
 * never lands on an out-of-policy model on a fallback path.
 */
export function buildFallbackOptions(
  reason: string,
  fallback: CandidateModel
): ModelOption[] {
  return [
    {
      modelId: fallback.modelId,
      reasoningEffort: fallback.reasoningEffort,
      rank: 0,
      rationale: reason,
    },
  ];
}

/**
 *  1. Viable (score ≥ QUALITY_THRESHOLD) → pick lowest relative cost;
 *     cost ties broken by score (higher wins), then by list order.
 *  2. Otherwise → pick highest score, list order for ties.
 *  3. Remaining candidates become fallbacks (best-score first).
 */
function selectPrimary(
  scored: readonly ScoredCandidate[]
): { primary: ScoredCandidate; fallbacks: ScoredCandidate[] } | undefined {
  if (scored.length === 0) return undefined;

  const viable = scored.filter((s) => s.score >= QUALITY_THRESHOLD);
  if (viable.length > 0) {
    const sortedByCost = [...viable].sort((a, b) => {
      const costDiff =
        a.candidate.relativeInputCost - b.candidate.relativeInputCost;
      if (costDiff !== 0) return costDiff;
      return b.score - a.score;
    });
    const [primary, ...rest] = sortedByCost;
    if (primary === undefined) return undefined;
    const nonViable = scored
      .filter((s) => s.score < QUALITY_THRESHOLD && s.score > 0)
      .sort((a, b) => b.score - a.score);
    return {
      primary,
      fallbacks: [...rest, ...nonViable],
    };
  }

  const sortedByScore = [...scored]
    .filter((s) => s.score > 0)
    .sort((a, b) => b.score - a.score);
  const [primary, ...rest] = sortedByScore;
  if (primary === undefined) return undefined;
  return { primary, fallbacks: rest };
}

/**
 * Admin-facing reason for a pick made without a classifier verdict (no
 * classifier allowed, classifier failed, or classification skipped). A pool
 * of one is a forced outcome whatever the branch, and org policy outranks
 * the fallback label; anything wider fell back to the first candidate.
 */
export function resolveFallbackRoutingReason(
  candidates: readonly CandidateModel[]
): RoutingReason {
  return candidates.length === 1
    ? RoutingReason.OrgPolicy
    : RoutingReason.Default;
}

/**
 * Admin-facing reason for the primary `selectPrimary` chose, read off the
 * same scored list so it cannot disagree with the pick:
 *
 *   pool of one                                 → OrgPolicy
 *   images zeroed a cheaper image-blind option  → VisionRequired
 *   nothing cleared the threshold               → Hard
 *   at least ROUTINE_MIN_VIABLE_SHARE of the
 *   candidates in the running cleared it        → Routine
 *   fewer did                                   → TaskFit
 *
 * The three classifier outcomes describe the shape of the scores, not the
 * pick's price, so a mid-tier pick reads the same way as a cheap one.
 * Image-blind candidates zeroed for an image turn were never in the running
 * and are left out of the shape; an unscored candidate also says nothing
 * about the task. Vision is the reason only when it changed the pick: an
 * image-blind candidate that costs at least as much as the primary would
 * have lost on cost anyway.
 */
function resolveSelectionReason(
  primary: ScoredCandidate,
  scored: readonly ScoredCandidate[],
  result: ClassifierResult,
  signals: Pick<ClassifierSignals, 'hasImages'>
): RoutingReason {
  if (scored.length <= 1) return RoutingReason.OrgPolicy;
  const blindOnImageTurn = (s: ScoredCandidate): boolean =>
    signals.hasImages && !s.candidate.supportsImages;
  if (
    scored.some(
      (s) =>
        blindOnImageTurn(s) &&
        s.candidate.relativeInputCost < primary.candidate.relativeInputCost
    )
  ) {
    return RoutingReason.VisionRequired;
  }
  if (primary.score < QUALITY_THRESHOLD) return RoutingReason.Hard;
  const judged = new Set(result.scores.map((s) => s.modelId));
  const inTheRunning = scored.filter(
    (s) => judged.has(s.candidate.modelId) && !blindOnImageTurn(s)
  );
  const viable = inTheRunning.filter((s) => s.score >= QUALITY_THRESHOLD);
  return viable.length >= inTheRunning.length * ROUTINE_MIN_VIABLE_SHARE
    ? RoutingReason.Routine
    : RoutingReason.TaskFit;
}

function buildRationale(
  primary: ScoredCandidate,
  viableCount: number,
  totalCount: number
): string {
  if (viableCount > 0) {
    return `Cheapest candidate with score ≥ ${QUALITY_THRESHOLD}: ${primary.candidate.modelId} (score ${primary.score.toFixed(2)}, relative cost ${primary.candidate.relativeInputCost}, ${viableCount}/${totalCount} viable)`;
  }
  return `No candidate cleared ${QUALITY_THRESHOLD}; picked highest-scoring: ${primary.candidate.modelId} (score ${primary.score.toFixed(2)})`;
}

class DefaultModelSelector implements ModelSelector {
  select(
    result: ClassifierResult,
    signals: ClassifierSignals,
    candidates: readonly CandidateModel[]
  ): Selection {
    const scored = joinScores(candidates, result.scores);
    const picked = selectPrimary(scored);

    if (!picked) {
      const [first] = candidates;
      const reason = resolveFallbackRoutingReason(candidates);
      if (!first) return { options: [], reason };
      return {
        options: buildFallbackOptions(
          'No candidate met any score — falling back to first candidate',
          first
        ),
        reason,
      };
    }

    const { primary, fallbacks } = picked;
    const viableCount = scored.filter(
      (s) => s.score >= QUALITY_THRESHOLD
    ).length;
    const rationale = buildRationale(primary, viableCount, scored.length);

    const options: ModelOption[] = [toOption(primary, 0, rationale)];
    fallbacks.forEach((fallback, index) => {
      options.push(
        toOption(
          fallback,
          index + 1,
          `Fallback (score ${fallback.score.toFixed(2)}) for retry on upstream errors`
        )
      );
    });

    return {
      options,
      reason: resolveSelectionReason(primary, scored, result, signals),
    };
  }
}

export const defaultModelSelector = new DefaultModelSelector();
