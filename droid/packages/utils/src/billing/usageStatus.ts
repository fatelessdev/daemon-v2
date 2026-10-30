import { UsageMode } from '@factory/common/billing';
import { OveragePreferenceValue } from '@factory/common/organization';
import { BucketTier } from '@factory/common/organization-subscription';

import type {
  BucketData,
  BucketTiersData,
  LimitPreference,
  StandardModelAvailability,
  StandardModelAvailabilityParams,
  UsageLimitInfo,
  UsageStatusParams,
  UsageStatusResult,
} from '@factory/common/billing';

export function isBucketActive(windowEnd: string | null): boolean {
  if (!windowEnd) return false;
  return new Date(windowEnd).getTime() >= Date.now();
}

function isBucketExhausted(bucket: BucketData | undefined): boolean {
  if (!bucket) return false;
  if (!isBucketActive(bucket.windowEnd)) return false;
  return bucket.usedPercent >= 100;
}

export function computeIsStandardExhausted(
  standardLimits: BucketTiersData | undefined
): boolean {
  if (!standardLimits) return false;
  return (
    isBucketExhausted(standardLimits.fiveHour) ||
    isBucketExhausted(standardLimits.weekly) ||
    isBucketExhausted(standardLimits.monthly)
  );
}

export function computeUsageMode(
  isExhausted: boolean,
  limitPreference: LimitPreference
): UsageMode {
  if (isExhausted) {
    if (limitPreference === 'extraUsage') return UsageMode.ExtraUsage;
    if (limitPreference === 'droidCore') return UsageMode.DroidCore;
    return UsageMode.Blocked;
  }
  return UsageMode.Standard;
}

/** A pool's buckets whose window is still open, fullest first. */
export function getActiveUsageBuckets(
  limits: BucketTiersData
): { tier: BucketTier; usedPercent: number; windowEnd: string }[] {
  return Object.values(BucketTier)
    .flatMap((tier) => {
      const { usedPercent, windowEnd } = limits[tier];
      return windowEnd !== null && isBucketActive(windowEnd)
        ? [{ tier, usedPercent, windowEnd }]
        : [];
    })
    .sort((a, b) => b.usedPercent - a.usedPercent);
}

const USAGE_LIMIT_LABELS: Record<BucketTier, string> = {
  [BucketTier.FiveHour]: '5-hour usage',
  [BucketTier.Weekly]: 'weekly usage',
  [BucketTier.Monthly]: 'monthly usage',
};

export function getHighestUsageLimitForPool(
  limits: BucketTiersData | undefined
): UsageLimitInfo | undefined {
  const fullest = limits && getActiveUsageBuckets(limits)[0];
  return fullest && fullest.usedPercent > 0
    ? {
        label: USAGE_LIMIT_LABELS[fullest.tier],
        percentage: fullest.usedPercent,
      }
    : undefined;
}

function formatResetTime(diffMs: number): string {
  const hours = Math.floor(diffMs / (1000 * 60 * 60));
  const minutes = Math.floor((diffMs % (1000 * 60 * 60)) / (1000 * 60));
  if (hours > 0) return `in ${hours}h ${minutes}m`;
  return `in ${minutes}m`;
}

function formatResetDate(date: Date): string {
  const months = [
    'Jan',
    'Feb',
    'Mar',
    'Apr',
    'May',
    'Jun',
    'Jul',
    'Aug',
    'Sep',
    'Oct',
    'Nov',
    'Dec',
  ];
  return `${months[date.getMonth()]} ${date.getDate()}`;
}

/** ISO end of the soonest open window among exhausted Standard buckets. */
export function getStandardResetAt(
  standardLimits: BucketTiersData | undefined
): string | undefined {
  if (!standardLimits) return undefined;

  const now = Date.now();
  let soonest: { windowEnd: string; time: number } | undefined;
  for (const bucket of [
    standardLimits.fiveHour,
    standardLimits.weekly,
    standardLimits.monthly,
  ]) {
    // Positive checks so a NaN usedPercent or unparseable windowEnd is skipped.
    if (!(bucket.usedPercent >= 100) || !bucket.windowEnd) continue;
    const time = new Date(bucket.windowEnd).getTime();
    if (!(time > now)) continue;
    if (!soonest || time < soonest.time) {
      soonest = { windowEnd: bucket.windowEnd, time };
    }
  }
  return soonest?.windowEnd;
}

/**
 * Whether Standard models can be used right now. Standard is unusable when
 * its usage is exhausted and either the org routes overage to Droid Core or
 * the caller is a manager who can see Extra Usage is not enabled. When a
 * member cannot see the preference, or Extra Usage is enabled, Standard stays
 * usable with a warning. A zero Extra Usage balance still counts as enabled:
 * the out-of-credits notice surfaces on the next turn instead.
 */
export function getStandardModelAvailability(
  tokenLimits: StandardModelAvailabilityParams | null | undefined
): StandardModelAvailability {
  const standardLimits = tokenLimits?.limits?.standard;
  if (!tokenLimits || !computeIsStandardExhausted(standardLimits)) {
    return { status: 'available' };
  }
  const resetAt = getStandardResetAt(standardLimits);
  if (tokenLimits.overagePreference === OveragePreferenceValue.DroidCore) {
    return { status: 'unavailable', resetAt };
  }
  const hasExtraUsage =
    tokenLimits.overagePreference === OveragePreferenceValue.ExtraUsage &&
    tokenLimits.extraUsageAllowed === true;
  if (tokenLimits.canManageOverage === true && !hasExtraUsage) {
    return { status: 'unavailable', resetAt };
  }
  return { status: 'extra-usage', resetAt };
}

export function getStandardResetDate(
  standardLimits: BucketTiersData | undefined
): string | undefined {
  const resetAt = getStandardResetAt(standardLimits);
  if (!resetAt) return undefined;

  const resetTime = new Date(resetAt).getTime();
  const diffMs = resetTime - Date.now();
  const diffHours = diffMs / (1000 * 60 * 60);

  if (diffHours < 24) {
    return formatResetTime(diffMs);
  }

  return formatResetDate(new Date(resetTime));
}

export function getUsageStatus({
  tokenLimits,
  limitPreference,
  extraUsageBalanceDollars,
}: UsageStatusParams): UsageStatusResult {
  const standardLimits = tokenLimits?.limits?.standard;
  const coreLimits = tokenLimits?.limits?.core;
  const isStandardExhausted = computeIsStandardExhausted(standardLimits);
  const usageMode = computeUsageMode(isStandardExhausted, limitPreference);

  const getActivePoolUsageLimit = (): UsageLimitInfo | undefined => {
    if (usageMode === UsageMode.DroidCore) {
      return getHighestUsageLimitForPool(coreLimits);
    }
    if (usageMode === UsageMode.ExtraUsage) {
      return undefined;
    }
    return getHighestUsageLimitForPool(standardLimits);
  };

  return {
    isStandardExhausted,
    highestUsageLimit: getActivePoolUsageLimit(),
    usageMode,
    standardResetDate: getStandardResetDate(standardLimits),
    extraUsageBalance: extraUsageBalanceDollars,
  };
}

export function getUsageStatusText({
  mode,
  highestUsageLimit,
  standardResetDate,
  extraUsageBalance,
}: {
  mode: UsageMode;
  highestUsageLimit?: UsageLimitInfo;
  standardResetDate?: string;
  extraUsageBalance?: number;
}): string {
  if (mode === UsageMode.Blocked) {
    const resetText = standardResetDate
      ? ` Standard resets ${standardResetDate}.`
      : '';
    return `Standard Usage limit reached. Select an option below to continue using Droid.${resetText}`;
  }

  if (mode === UsageMode.Standard) {
    if (highestUsageLimit && highestUsageLimit.percentage >= 70) {
      return `You are using Standard Usage, but ${highestUsageLimit.label} is at ${highestUsageLimit.percentage}%.`;
    }
    return 'You are using Standard Usage.';
  }

  if (mode === UsageMode.DroidCore) {
    const resetText = standardResetDate
      ? ` Standard resets ${standardResetDate}.`
      : '';
    if (highestUsageLimit && highestUsageLimit.percentage >= 70) {
      return `You are using Droid Core, ${highestUsageLimit.label} is at ${highestUsageLimit.percentage}%.${resetText}`;
    }
    return `You are using Droid Core.${resetText}`;
  }

  if (mode === UsageMode.ExtraUsage) {
    const balance = extraUsageBalance ?? 0;
    const balanceText = `$${balance.toFixed(2)} remaining`;
    if (balance < 10) {
      return `You are using Extra Usage. ${balanceText} — buy more to continue using all models.`;
    }
    return `You are using Extra Usage. ${balanceText}.`;
  }

  return 'You are using Standard Usage.';
}
