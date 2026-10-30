import { sumTokenUsage as sumTokenUsageImpl } from '@factory/daemon-sdk';

import type { SessionUsageSummary } from '@factory/common/session';
import type {
  SessionSettings,
  TokenUsage,
} from '@factory/common/session/settings';

/** Field-wise sum of token usages, normalizing missing fields to zero. */
export function sumTokenUsage(
  values: Iterable<Partial<TokenUsage>>
): TokenUsage {
  return sumTokenUsageImpl(values);
}

const EMPTY_TOKEN_USAGE: Readonly<TokenUsage> = {
  inputTokens: 0,
  outputTokens: 0,
  cacheCreationTokens: 0,
  cacheReadTokens: 0,
  thinkingTokens: 0,
  factoryCredits: 0,
};

export function createEmptyTokenUsage(): TokenUsage {
  return { ...EMPTY_TOKEN_USAGE };
}

/** Fill in any missing token-usage fields with zeros. */
export function normalizeSessionTokenUsage(
  usage?: Partial<TokenUsage> | null
): TokenUsage {
  return {
    ...EMPTY_TOKEN_USAGE,
    ...(usage ?? {}),
    factoryCredits: usage?.factoryCredits ?? 0,
  };
}

/**
 * Field-wise max of two token usages. Because a session's cumulative usage is
 * monotonically increasing, taking the max reconciles two snapshots of the
 * same counter (e.g. in-memory vs on-disk) without double counting.
 */
export function mergeSessionTokenUsage(
  first: Partial<TokenUsage>,
  second: Partial<TokenUsage>
): TokenUsage {
  const left = normalizeSessionTokenUsage(first);
  const right = normalizeSessionTokenUsage(second);
  return {
    inputTokens: Math.max(left.inputTokens, right.inputTokens),
    outputTokens: Math.max(left.outputTokens, right.outputTokens),
    cacheCreationTokens: Math.max(
      left.cacheCreationTokens,
      right.cacheCreationTokens
    ),
    cacheReadTokens: Math.max(left.cacheReadTokens, right.cacheReadTokens),
    thinkingTokens: Math.max(left.thinkingTokens, right.thinkingTokens),
    factoryCredits: Math.max(
      left.factoryCredits ?? 0,
      right.factoryCredits ?? 0
    ),
  };
}

/** A session's own usage plus every child's rolled-up contribution. */
export function computeSessionInclusiveTokenUsage(
  settings: Pick<
    SessionSettings,
    'tokenUsage' | 'childInclusiveTokenUsageBySessionId'
  >
): TokenUsage {
  return sumTokenUsage([
    settings.tokenUsage ?? {},
    ...Object.values(settings.childInclusiveTokenUsageBySessionId ?? {}),
  ]);
}

/**
 * Only the children's rolled-up contribution, excluding the session's own
 * usage. Reported alongside the inclusive totals so consumers can separate
 * what a turn spent itself from what it delegated to subagents.
 */
export function computeSessionChildTokenUsage(
  settings: Pick<SessionSettings, 'childInclusiveTokenUsageBySessionId'>
): TokenUsage {
  return sumTokenUsage(
    Object.values(settings.childInclusiveTokenUsageBySessionId ?? {})
  );
}

function toTokenCount(value: number | undefined): number {
  return value !== undefined && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

/**
 * The usage a session's daemon last synced, rolled up with its Task subagents
 * when that rollup exists. Synced values are only as trustworthy as the client
 * that wrote them, so counts are clamped like provider reports are in
 * `sanitizeTokenUsage`. Null until the session has reported any usage.
 */
export function getSessionUsageSummary(
  settings:
    | Pick<SessionSettings, 'tokenUsage' | 'inclusiveTokenUsage'>
    | undefined
): SessionUsageSummary | null {
  const usage = settings?.inclusiveTokenUsage ?? settings?.tokenUsage;
  if (!usage) return null;
  // Same per-field fallback as the session list's `factoryCredits`, so both
  // surfaces report one figure for a session.
  const factoryCredits =
    usage.factoryCredits ?? settings?.tokenUsage?.factoryCredits;
  return {
    inputTokens: toTokenCount(usage.inputTokens),
    outputTokens: toTokenCount(usage.outputTokens),
    cacheCreationTokens: toTokenCount(usage.cacheCreationTokens),
    cacheReadTokens: toTokenCount(usage.cacheReadTokens),
    ...(factoryCredits !== undefined &&
    Number.isFinite(factoryCredits) &&
    factoryCredits >= 0
      ? { factoryCredits }
      : {}),
  };
}
