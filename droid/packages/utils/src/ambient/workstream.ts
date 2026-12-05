import { AmbientReason, AmbientVerdict } from './enums';

import type {
  AmbientRuleOutcome,
  WorkstreamSurfaceConfig,
  WorkstreamWakeState,
} from './types';

/**
 * How long before the orchestrator's prompt cache expires a deferral
 * deadline wakes it, so the turn still reads the cached prefix: rewriting it
 * costs several times what one deferral saves.
 */
const CACHE_EXPIRY_MARGIN_MS = 60_000;

/**
 * When deferred messages must wake the orchestrator: `maxDeferralMs` after
 * the oldest, or just before the prompt cache expires if that is sooner, at
 * once when the cache was that close to expiring already. A cache that
 * expired before the first deferral is lost already, so it sets no deadline.
 */
export function getWorkstreamDeferralDeadline({
  oldestDeferredAt,
  cacheExpiresAt,
  maxDeferralMs,
}: {
  oldestDeferredAt: number;
  cacheExpiresAt: number | undefined;
  maxDeferralMs: number;
}): number {
  const latest = oldestDeferredAt + maxDeferralMs;
  if (cacheExpiresAt === undefined) return latest;
  if (cacheExpiresAt <= oldestDeferredAt) return latest;
  return Math.min(
    latest,
    Math.max(oldestDeferredAt, cacheExpiresAt - CACHE_EXPIRY_MARGIN_MS)
  );
}

/**
 * The workstream surface's deterministic rules, in priority order. Each one
 * that wakes keeps a workstream from stalling on messages nobody reads.
 * Undefined means no rule applies and the model decides.
 */
export function applyWorkstreamWakeRules(
  state: WorkstreamWakeState,
  config: WorkstreamSurfaceConfig,
  now: number
): AmbientRuleOutcome | undefined {
  const wake = (reason: AmbientReason): AmbientRuleOutcome => ({
    verdict: AmbientVerdict.Respond,
    reason,
  });
  if (state.agentTurnFailed) return wake(AmbientReason.AgentTurnFailed);
  if (state.otherAgentsWorking === undefined) {
    return wake(AmbientReason.RosterUnavailable);
  }
  if (state.otherAgentsWorking === 0) {
    return wake(AmbientReason.NoAgentsWorking);
  }
  const [oldest] = state.deferred;
  if (
    oldest &&
    now >=
      getWorkstreamDeferralDeadline({
        oldestDeferredAt: oldest.deferredAt,
        cacheExpiresAt: state.cacheExpiresAt,
        maxDeferralMs: config.maxDeferralMs,
      })
  ) {
    return wake(AmbientReason.DeferralDeadline);
  }
  if (state.deferred.length >= config.maxDeferred) {
    return wake(AmbientReason.DeferralCap);
  }
  const { senderSessionId, text } = state.message;
  if (
    state.deferred.some(
      (deferred) =>
        deferred.senderSessionId === senderSessionId && deferred.text === text
    )
  ) {
    return { verdict: AmbientVerdict.Silent, reason: AmbientReason.Duplicate };
  }
  return undefined;
}
