import { sumTokenUsage as sumTokenUsageImpl } from '@factory/daemon-sdk';
import { TokenCountsScope } from '@factory/droid-sdk-core/protocol/droid';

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
 * Whether usage may hold managed-inference token counts: it has counts and its
 * writer did not mark them BYOK-only (untagged counts may predate the proxy
 * withholding them).
 */
export function mayHoldManagedTokenCounts(usage: Partial<TokenUsage>): boolean {
  if (usage.tokenCountsScope === TokenCountsScope.ByokOnly) return false;
  const counts = normalizeSessionTokenUsage(usage);
  // Checked one by one: some BYOK gateways report negative counts, which a
  // sum would let cancel out positive managed ones.
  return [
    counts.inputTokens,
    counts.outputTokens,
    counts.cacheCreationTokens,
    counts.cacheReadTokens,
    counts.thinkingTokens,
  ].some((count) => count > 0);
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
    ...((left.tokenCountsScope === TokenCountsScope.ByokOnly ||
      right.tokenCountsScope === TokenCountsScope.ByokOnly) &&
      !mayHoldManagedTokenCounts(left) &&
      !mayHoldManagedTokenCounts(right) && {
        tokenCountsScope: TokenCountsScope.ByokOnly,
      }),
  };
}

/**
 * A session's own usage plus every child's rolled-up contribution. The sum is
 * BYOK-only when the session's own counts are and no child may hold managed
 * counts, since a subagent can run a different model than its parent.
 */
export function computeSessionInclusiveTokenUsage(
  settings: Pick<
    SessionSettings,
    'tokenUsage' | 'childInclusiveTokenUsageBySessionId'
  >
): TokenUsage {
  const children = Object.values(
    settings.childInclusiveTokenUsageBySessionId ?? {}
  );
  const byokOnly =
    settings.tokenUsage?.tokenCountsScope === TokenCountsScope.ByokOnly &&
    !children.some(mayHoldManagedTokenCounts);
  return {
    ...sumTokenUsage([settings.tokenUsage ?? {}, ...children]),
    ...(byokOnly && { tokenCountsScope: TokenCountsScope.ByokOnly }),
  };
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
    ...(usage.tokenCountsScope && { tokenCountsScope: usage.tokenCountsScope }),
  };
}

/**
 * The usage a viewer may see. A viewer that cannot see managed-inference token
 * counts (see `canViewManagedTokenCounts`) keeps a usage's counts only when
 * its writer marked them BYOK-only; older CLIs and historical sessions upload
 * every call's counts untagged, so those read as zero. Credits are untouched,
 * and the result is marked BYOK-only so a second projection is a no-op.
 */
export function toViewerTokenUsage<T extends Partial<TokenUsage>>(
  usage: T,
  { canViewManagedTokenCounts }: { canViewManagedTokenCounts: boolean }
): T {
  if (canViewManagedTokenCounts) return usage;
  if (usage.tokenCountsScope === TokenCountsScope.ByokOnly) return usage;
  return {
    ...usage,
    ...(usage.inputTokens !== undefined && { inputTokens: 0 }),
    ...(usage.outputTokens !== undefined && { outputTokens: 0 }),
    ...(usage.cacheCreationTokens !== undefined && { cacheCreationTokens: 0 }),
    ...(usage.cacheReadTokens !== undefined && { cacheReadTokens: 0 }),
    ...(usage.thinkingTokens !== undefined && { thinkingTokens: 0 }),
    tokenCountsScope: TokenCountsScope.ByokOnly,
  };
}

/**
 * A loaded session's own figure is current. Once observation drops, the store
 * keeps the last figure it heard while the backend listing catches up on a
 * poll; both count up, so the field-wise max is the freshest reading.
 */
export function pickMissionSessionUsage({
  canViewManagedTokenCounts,
  isLoaded,
  live: reportedLive,
  listed: reportedListed,
}: {
  canViewManagedTokenCounts: boolean;
  isLoaded: boolean;
  live: Partial<TokenUsage> | undefined;
  listed: Partial<TokenUsage> | null | undefined;
}): Partial<TokenUsage> | undefined {
  // Project both figures before the max, so an untagged figure holding
  // managed-inference counts never outweighs a BYOK-only one.
  const viewer = { canViewManagedTokenCounts };
  const live = reportedLive && toViewerTokenUsage(reportedLive, viewer);
  const listed = reportedListed && toViewerTokenUsage(reportedListed, viewer);
  if (!listed || (live && isLoaded)) return live;
  if (!live) return listed;
  const merged = mergeSessionTokenUsage(live, listed);
  return canViewManagedTokenCounts
    ? merged
    : { ...merged, tokenCountsScope: TokenCountsScope.ByokOnly };
}
