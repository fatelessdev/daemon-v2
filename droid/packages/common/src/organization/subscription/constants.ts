import { FactoryTier } from '../enums';
import { BillingCadence } from './enums';
import {
  OnboardingSelfServePlanTier,
  PaidPlanTier,
  SelfServePlanContent,
  SubscriptionPlanConfig,
  TokenAllocation,
} from './types';

import type Orb from 'orb-billing';

export const NON_ENTERPRISE_PLAN_TIERS: readonly PaidPlanTier[] = [
  FactoryTier.TEAM,
  FactoryTier.TEAM_ANNUAL,
  FactoryTier.PRO_PLUS,
  FactoryTier.MAX,
  FactoryTier.ULTRA,
  FactoryTier.TEAMS,
];

export const ONBOARDING_SELF_SERVE_PLAN_TIERS: readonly OnboardingSelfServePlanTier[] =
  [FactoryTier.TEAM, FactoryTier.PRO_PLUS, FactoryTier.MAX, FactoryTier.TEAMS];

export const DEFAULT_ONBOARDING_SELF_SERVE_PLAN_TIER: OnboardingSelfServePlanTier =
  FactoryTier.TEAM;

export const SELF_SERVE_PLAN_CONTENT: Record<
  OnboardingSelfServePlanTier,
  SelfServePlanContent
> = {
  [FactoryTier.TEAM]: {
    description: 'For individuals getting started with Factory',
    details: 'Desktop, CLI, and SDK · Cloud and local agents',
  },
  [FactoryTier.PRO_PLUS]: {
    description: 'For individuals running higher-volume workloads',
    details: '~5x Pro usage · Droid Computers',
  },
  [FactoryTier.MAX]: {
    description: 'For power users with the largest individual workloads',
    details: '~10x Pro usage · Droid Computers · Early access to new features',
  },
  [FactoryTier.TEAMS]: {
    description: 'For teams that need shared access and centralized billing',
    details: 'Add up to 10 seats',
  },
};

/**
 * Tiers that confer the enterprise feature set. Single source of truth for the
 * `isEnterpriseOrg` tier check and for Firestore `factoryTier in [...]` scans
 * that scope work to enterprise orgs. Note that `isEnterpriseOrg` additionally
 * treats sub-orgs (by `rootOrgId`) as enterprise regardless of tier.
 */
export const ENTERPRISE_PLAN_TIERS: readonly FactoryTier[] = [
  FactoryTier.ENTERPRISE,
  FactoryTier.PAYG_ENTERPRISE,
  FactoryTier.BUSINESS,
];

/**
 * Tiers whose orgs get per-principal (per-member) token rate limits. Each
 * member's usage buckets live in a dedicated
 * `usage/limits/principalLimits/{principalId}` document rather than the
 * shared org-level `usage/limits` doc.
 *
 * To enable per-principal limits for another tier, add it here. The storage
 * layer (`tokenLimitsDocRef`, `getTokenLimitsForCheck`,
 * `incrementTokenRateUsage`) handles both scopes generically — no other code
 * needs to change.
 */
export const PER_PRINCIPAL_USAGE_LIMIT_TIERS: readonly FactoryTier[] = [
  FactoryTier.TEAMS,
];

/**
 * Tiers that bill several seats against one shared credit pool, which is what
 * makes an org-wide view of credit consumption meaningful. The remaining paid
 * tiers in `NON_ENTERPRISE_PLAN_TIERS` are single-seat, so such a view would
 * only ever describe the one member.
 */
export const MULTI_SEAT_PLAN_TIERS: readonly FactoryTier[] = [
  ...ENTERPRISE_PLAN_TIERS,
  FactoryTier.TEAMS,
];

export const INDIVIDUAL_PLANS_GRANDFATHERING_CUTOFF_MS = Date.parse(
  '2026-05-01T00:00:00.000Z'
);

// `additionalSeatPriceDollars` is retained for grandfathered multi-member
// growth orgs. New growth plans are individual and should not surface
// per-seat pricing in product UI.
export const SUBSCRIPTION_PLAN_CONFIG: Record<
  PaidPlanTier,
  SubscriptionPlanConfig
> = {
  [FactoryTier.TEAM]: {
    displayName: 'Pro',
    cadence: BillingCadence.MONTHLY,
    basePriceDollars: 20,
    invoiceThresholdDollarsStr: '20.00',
    additionalSeatPriceDollars: 5,
    maxMembers: 1,
    grandfatheredMaxMembers: 2,
    maxRepositories: 25,
    defaultAllocation: {
      standardTokens: 20_000_000,
      premiumTokens: 0,
    },
    maxStandardOverage: 20_000_000 * 10,
    extraUsageMonthlyPurchaseLimitDollars: 4_000,
    verificationAmountCents: 50, // $0.50
  },
  [FactoryTier.TEAM_ANNUAL]: {
    displayName: 'Pro Annual',
    cadence: BillingCadence.ANNUAL,
    basePriceDollars: 192, // $16/mo equivalent, ~20% discount from $240/yr
    invoiceThresholdDollarsStr: '20.00',
    additionalSeatPriceDollars: 48,
    maxMembers: 1,
    grandfatheredMaxMembers: 2,
    maxRepositories: 25,
    defaultAllocation: {
      standardTokens: 20_000_000,
      premiumTokens: 0,
    },
    maxStandardOverage: 20_000_000 * 10,
    extraUsageMonthlyPurchaseLimitDollars: 4_000,
    verificationAmountCents: 50, // $0.50
  },
  [FactoryTier.PRO_PLUS]: {
    displayName: 'Plus',
    cadence: BillingCadence.MONTHLY,
    basePriceDollars: 100,
    invoiceThresholdDollarsStr: '50.00',
    additionalSeatPriceDollars: 5,
    maxMembers: 1,
    grandfatheredMaxMembers: 3,
    maxRepositories: 25,
    defaultAllocation: {
      standardTokens: 100_000_000,
      premiumTokens: 0,
    },
    maxStandardOverage: 100_000_000 * 10,
    extraUsageMonthlyPurchaseLimitDollars: 4_000,
    verificationAmountCents: 100, // $1.00
  },
  [FactoryTier.MAX]: {
    displayName: 'Max',
    cadence: BillingCadence.MONTHLY,
    basePriceDollars: 200,
    invoiceThresholdDollarsStr: '100.00',
    additionalSeatPriceDollars: 5,
    maxMembers: 1,
    grandfatheredMaxMembers: 5,
    maxRepositories: 25,
    defaultAllocation: {
      standardTokens: 200_000_000,
      premiumTokens: 0,
    },
    maxStandardOverage: 200_000_000 * 10,
    extraUsageMonthlyPurchaseLimitDollars: 5_000,
    verificationAmountCents: 500, // $5.00
  },
  [FactoryTier.ULTRA]: {
    displayName: 'Ultra',
    cadence: BillingCadence.MONTHLY,
    basePriceDollars: 2000,
    invoiceThresholdDollarsStr: '100.00',
    additionalSeatPriceDollars: 5,
    maxMembers: 1,
    grandfatheredMaxMembers: 5,
    maxRepositories: 25,
    defaultAllocation: {
      standardTokens: 2_000_000_000,
      premiumTokens: 0,
    },
    maxStandardOverage: 2_000_000_000 * 10,
    extraUsageMonthlyPurchaseLimitDollars: 5_000,
    verificationAmountCents: 500, // $5.00
  },
  // Four Teams values deviate from the scale-with-base-price pattern above:
  // - `invoiceThresholdDollarsStr` matches Plus to limit credit exposure with
  //   many members accruing usage.
  // - `verificationAmountCents` matches Max/Ultra because the minimum first
  //   invoice is $100 (fee + one seat), not the $60 base.
  // - `defaultAllocation` mirrors Pro (per-member rate limits are Pro's); feeds
  //   display only, not enforcement.
  // - `maxStandardOverage` keeps the x10 convention tied to that allowance.
  [FactoryTier.TEAMS]: {
    displayName: 'Teams',
    cadence: BillingCadence.MONTHLY,
    basePriceDollars: 60,
    perSeatPriceDollars: 40,
    invoiceThresholdDollarsStr: '50.00',
    // Teams prices seats through `perSeatPriceDollars`; the deprecated
    // grandfathered-seat surcharge does not apply.
    additionalSeatPriceDollars: 0,
    maxMembers: 10,
    // Must equal `maxMembers` — end-of-term plan changes reuse the same Orb
    // subscription, so a stale `created_at` would grandfather a new Teams org.
    grandfatheredMaxMembers: 10,
    maxRepositories: 25,
    defaultAllocation: {
      standardTokens: 20_000_000,
      premiumTokens: 0,
    },
    maxStandardOverage: 20_000_000 * 10,
    extraUsageMonthlyPurchaseLimitDollars: 2_500,
    verificationAmountCents: 500, // $5.00
  },
};

/**
 * Default invoicing threshold applied to PAYG (pay-as-you-go) subscriptions
 * that have no threshold set. Enterprise thresholds are negotiated per-customer
 * and are never defaulted; PAYG orgs fall back to this value.
 */
export const PAYG_INVOICE_THRESHOLD_DOLLARS_STR = '25000.00';

export const ORB_BASE_SUBSCRIPTION_OPTIONS: Partial<Orb.SubscriptionCreateParams> =
  {
    auto_collection: true,
    // We set a default value here incase we forget to set it elsewhere.
    invoicing_threshold:
      SUBSCRIPTION_PLAN_CONFIG[FactoryTier.TEAM].invoiceThresholdDollarsStr,
  };

// Free trial
export const FREE_TRIAL_ALLOCATION: TokenAllocation = {
  standardTokens: 1_000_000,
  premiumTokens: 0,
};

// Overage
export const DEFAULT_OVERAGE = 0;
export const MAX_PREMIUM_OVERAGE = 1_000_000_000;

// Team Plan
export const ENTERPRISE_ONLY_INFINITE_TOKENS = Number.MAX_SAFE_INTEGER;

// Extra Usage (prepaid overage tokens)
export const EXTRA_USAGE_MIN_PURCHASE_DOLLARS = 10; // $10 minimum purchase
export const EXTRA_USAGE_MAX_PURCHASE_DOLLARS = 1_000; // $1,000 maximum purchase

/** Grace period before an ENTERPRISE (incl. PAYG enterprise) org is blocked for overdue invoices. */
export const OVERDUE_GRACE_PERIOD_DAYS_ENTERPRISE = 14;

/** Grace period before a BUSINESS org is blocked for overdue invoices. */
export const OVERDUE_GRACE_PERIOD_DAYS_BUSINESS = 7;

/** Hard cap on the number of seats a Business-tier organization can have. */
export const BUSINESS_PLAN_SEAT_LIMIT = 150;
