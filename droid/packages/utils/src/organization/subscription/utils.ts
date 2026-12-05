/**
 * Business logic utilities for organization subscriptions.
 * Try to keep this file as a single source of truth for subscription-related
 * checks including subscription status and which features are available to the
 * organization based on its subscription tier or status.
 */
import dayjs, { Dayjs } from 'dayjs';
import timezone from 'dayjs/plugin/timezone';
import utc from 'dayjs/plugin/utc';

import { AGENT_PROFILE_DEFAULT_SERVICE_ACCOUNT_NAME } from '@factory/common/api/organization/agent-profiles';
import { ServiceAccountAccessScope } from '@factory/common/api/service-accounts';
import {
  DEFAULT_OVERAGE_PREFERENCE,
  ExhaustiveSubscriptionStatus,
  LocalizedTimestamp,
  UsagePeriod,
  FactoryTier,
  FirestoreOrganization,
  OrganizationSubscription,
} from '@factory/common/organization';
import {
  BUSINESS_PLAN_SEAT_LIMIT,
  DEFAULT_OVERAGE,
  ENTERPRISE_ONLY_INFINITE_TOKENS,
  ENTERPRISE_PLAN_TIERS,
  FREE_TRIAL_ALLOCATION,
  INDIVIDUAL_PLANS_GRANDFATHERING_CUTOFF_MS,
  MAX_PREMIUM_OVERAGE,
  MULTI_SEAT_PLAN_TIERS,
  NON_ENTERPRISE_PLAN_TIERS,
  OVERDUE_GRACE_PERIOD_DAYS_BUSINESS,
  OVERDUE_GRACE_PERIOD_DAYS_ENTERPRISE,
  PER_PRINCIPAL_USAGE_LIMIT_TIERS,
  SUBSCRIPTION_PLAN_CONFIG,
  BillingCadence,
  BillingEnvironment,
  OrganizationOverdueStatus,
  PaidPlanTier,
  SubscriptionPlanConfig,
} from '@factory/common/organization-subscription';
import { LLMModelTier } from '@factory/droid-sdk-core/protocol/llm';
import { DeploymentEnv } from '@factory/environment';
import { logException, logInfo, logWarn, MetaError } from '@factory/logging';

import { assertNever } from '../../errors';

interface OrganizationWithSubscription {
  subscription: OrganizationSubscription;
  id?: string;
  parentOrgId?: string | null;
  rootOrgId?: string | null;
}
const DEFAULT_ORB_CUSTOMER_TIMEZONE = 'UTC';

// Grace window applied after the current billing period ends before an active
// Orb subscription is treated as inactive. Used by both the active-status check
// and the "inactive since" boundary so enforcement and timestamp comparisons
// stay in lockstep.
const ACTIVE_SUBSCRIPTION_GRACE_HOURS = 24;

dayjs.extend(utc);
dayjs.extend(timezone);

export function getOrganizationSubscriptionTimezone(organization: {
  id?: string;
  subscription?: {
    orbSubscription?: {
      customer?: { timezone?: string | null } | null;
    } | null;
  } | null;
}): string {
  const timezoneId =
    organization.subscription?.orbSubscription?.customer?.timezone;

  if (!timezoneId) {
    logWarn('Organization subscription missing Orb customer timezone', {
      orgId: organization.id,
    });
    return DEFAULT_ORB_CUSTOMER_TIMEZONE;
  }

  try {
    Intl.DateTimeFormat(undefined, { timeZone: timezoneId });
  } catch (error) {
    logException(
      error,
      'Organization subscription has invalid Orb customer timezone',
      {
        orgId: organization.id,
        timezone: timezoneId,
      }
    );
    return DEFAULT_ORB_CUSTOMER_TIMEZONE;
  }

  return timezoneId;
}

export function getTimezoneCalendarMonthPeriod(
  timestamp: Date | number,
  timezoneId: string
): { start: Dayjs; end: Dayjs } {
  const localTimestamp = dayjs(timestamp).tz(timezoneId);
  return {
    start: localTimestamp.startOf('month'),
    end: localTimestamp.add(1, 'month').startOf('month'),
  };
}

export function getTimezoneCalendarMonthDocId(
  timestamp: Date | number,
  timezoneId: string
): string {
  return getTimezoneCalendarMonthPeriod(timestamp, timezoneId)
    .end.subtract(1, 'millisecond')
    .format('YYYY-MM-DD');
}

function getSubscriptionCreatedAtMs(
  subscription: OrganizationSubscription
): number | null {
  const createdAt = subscription.orbSubscription?.created_at;
  if (!createdAt) return null;

  const createdAtMs = Date.parse(createdAt);
  return Number.isFinite(createdAtMs) ? createdAtMs : null;
}

function isGrandfatheredMultiMemberSubscription(
  organization: OrganizationWithSubscription
): boolean {
  const createdAtMillis = getSubscriptionCreatedAtMs(organization.subscription);
  return (
    createdAtMillis !== null &&
    createdAtMillis < INDIVIDUAL_PLANS_GRANDFATHERING_CUTOFF_MS
  );
}

export function getSubscriptionPlanConfig(
  tier: FactoryTier | null | undefined
): SubscriptionPlanConfig | null {
  if (!tier) return null;
  return SUBSCRIPTION_PLAN_CONFIG[tier as PaidPlanTier] ?? null;
}

export function isPaidPlanTier(
  tier: FactoryTier | null | undefined
): tier is PaidPlanTier {
  return !!(tier && SUBSCRIPTION_PLAN_CONFIG[tier as PaidPlanTier]);
}

export function getMaxStandardOverageForTier(
  tier: FactoryTier | null | undefined
): number {
  const config = getSubscriptionPlanConfig(tier);
  return config?.maxStandardOverage ?? 0;
}

/**
 * Computes a plan's first-invoice fixed fee in dollars for the given billable
 * seat count. Plans that set `perSeatPriceDollars` bill `basePriceDollars` as a
 * platform fee and charge every seat on top of it. Otherwise a single seat
 * costs `basePriceDollars`, and grandfathered multi-member orgs add
 * `additionalSeatPriceDollars` for each seat beyond the first. Returns null
 * when the tier has no paid config.
 */
export function getFirstInvoiceTotalDollars(
  tier: FactoryTier | null | undefined,
  seatCount: number
): number | null {
  const config = getSubscriptionPlanConfig(tier);
  if (!config) return null;
  const billableSeats = Math.max(0, seatCount);
  if (config.perSeatPriceDollars !== undefined) {
    return config.basePriceDollars + config.perSeatPriceDollars * billableSeats;
  }
  const additionalSeats = Math.max(0, billableSeats - 1);
  return (
    config.basePriceDollars +
    config.additionalSeatPriceDollars * additionalSeats
  );
}

export function isAnnualPlanTier(
  tier: FactoryTier | null | undefined
): boolean {
  const config = getSubscriptionPlanConfig(tier);
  return config?.cadence === BillingCadence.ANNUAL;
}

/**
 * Annual plans are committed for the full billing term, so the subscription
 * tier cannot be changed in place. Returns true when an org on an annual plan
 * is attempting to move to a different tier (any upgrade or downgrade), which
 * must be handled manually by support.
 */
export function isBlockedAnnualPlanChange(
  currentTier: FactoryTier | null | undefined,
  targetTier: FactoryTier
): boolean {
  return isAnnualPlanTier(currentTier) && currentTier !== targetTier;
}

export function canChooseTeamsPlanChangeTiming(
  currentTier: FactoryTier | null | undefined,
  targetTier: FactoryTier
): boolean {
  return (
    targetTier === FactoryTier.TEAMS &&
    (currentTier === FactoryTier.PRO_PLUS || currentTier === FactoryTier.MAX)
  );
}

/**
 * Returns true when an organization is below a root org in an enterprise
 * hierarchy.
 */
function isSubOrg(
  organization:
    | Pick<OrganizationWithSubscription, 'id' | 'rootOrgId'>
    | null
    | undefined
): boolean {
  return Boolean(
    organization?.rootOrgId && organization.rootOrgId !== organization.id
  );
}

/**
 * Returns true when the tier confers the enterprise feature set.
 * Tier-level companion to `isEnterpriseOrg`, which additionally treats sub-orgs
 * (by `rootOrgId`) as enterprise regardless of tier. All enterprise-featured
 * tiers (ENTERPRISE, BUSINESS, and the legacy `payg` tier value) share the
 * same overdue policy: grace period + no auto-cancellation.
 */
export function isEnterpriseTier(
  tier: FactoryTier | null | undefined
): boolean {
  return !!tier && ENTERPRISE_PLAN_TIERS.includes(tier);
}

/**
 * Per-org cap on service accounts, varying by plan tier.
 * Business gets 10, enterprise tiers get 100, and every other paid tier gets 1
 * (the remote delegations account).
 */
export function getMaxServiceAccountsForTier(tier: FactoryTier): number {
  switch (tier) {
    case FactoryTier.TEAM:
    case FactoryTier.TEAM_ANNUAL:
    case FactoryTier.PRO_PLUS:
    case FactoryTier.MAX:
    case FactoryTier.ULTRA:
    case FactoryTier.TEAMS:
      return 1;
    case FactoryTier.BUSINESS:
      return 10;
    case FactoryTier.PAYG_ENTERPRISE:
      return 100;
    case FactoryTier.ENTERPRISE:
      return 100;
    default:
      assertNever(tier);
  }
}
/**
 * Returns true when the Orb plan name marks a pay-as-you-go (usage-based)
 * plan, i.e. it contains "PAYG" (covers both PAYG enterprise and PAYG
 * business plans). Returns false for contract enterprise, non-PAYG business,
 * and all self-serve plans, and when the plan name is unavailable. Read the
 * plan name from `organization.subscription?.orbSubscription?.plan?.name`.
 */
export function isPaygPlanName(planName: string | null | undefined): boolean {
  return !!planName && planName.includes('PAYG');
}

/**
 * Returns true when the org is exempt from overdue blocking via
 * `allowUsageOnOverdue`. Exempt orgs are never blocked from usage
 * even when past the grace period, but may still see overdue banners.
 */
export function isOverdueBlockingExempt(
  organization: OrganizationWithSubscription | null
): boolean {
  return Boolean(organization?.subscription?.allowUsageOnOverdue);
}

/**
 * Check if the organization has enterprise entitlements, either directly
 * through its tier or by belonging to an enterprise sub-org hierarchy.
 */
export function isEnterpriseOrg(
  organization:
    | (Pick<OrganizationWithSubscription, 'id' | 'rootOrgId'> & {
        subscription?: Partial<
          Pick<OrganizationSubscription, 'factoryTier'>
        > | null;
      })
    | null
) {
  return (
    isSubOrg(organization) ||
    isEnterpriseTier(organization?.subscription?.factoryTier)
  );
}

function isNonEnterprisePaidTier(
  tier: FactoryTier | null | undefined
): boolean {
  return NON_ENTERPRISE_PLAN_TIERS.some((paidTier) => paidTier === tier);
}

/**
 * Returns the service accounts an organization's plan admits, or undefined
 * when it admits none. Tier only: a lapsed paid organization keeps access to
 * its reserved account so it can still deactivate a leaked credential.
 */
export function resolveServiceAccountAccessScope(
  organization: Parameters<typeof isEnterpriseOrg>[0]
): ServiceAccountAccessScope | undefined {
  if (isEnterpriseOrg(organization)) return ServiceAccountAccessScope.All;
  return isNonEnterprisePaidTier(organization?.subscription?.factoryTier)
    ? ServiceAccountAccessScope.RemoteDelegation
    : undefined;
}

/** Remote delegation scope includes the default and server-owned profile identities. */
export function isServiceAccountInAccessScope(
  scope: ServiceAccountAccessScope,
  serviceAccount: { name: string; agentProfileId?: string }
): boolean {
  return (
    scope === ServiceAccountAccessScope.All ||
    serviceAccount.name === AGENT_PROFILE_DEFAULT_SERVICE_ACCOUNT_NAME ||
    !!serviceAccount.agentProfileId
  );
}

/**
 * Non-enterprise paid orgs get only delegation identities. Enterprise and
 * free orgs do not have this restriction.
 */
export function isScopedRemoteDelegationServiceAccount(
  organization: Parameters<typeof isEnterpriseOrg>[0],
  serviceAccount: { name: string; agentProfileId?: string }
): boolean {
  const scope = resolveServiceAccountAccessScope(organization);
  return (
    scope === ServiceAccountAccessScope.RemoteDelegation &&
    isServiceAccountInAccessScope(scope, serviceAccount)
  );
}

/**
 * Check whether the organization bills several seats against one shared credit
 * pool. A strict superset of `isEnterpriseOrg`, widening it by the multi-seat
 * Teams plan, so anything already reachable by enterprise orgs stays reachable.
 */
export function isMultiSeatOrg(
  organization: OrganizationWithSubscription | null
): boolean {
  const tier = organization?.subscription?.factoryTier;
  return (
    isSubOrg(organization) || (!!tier && MULTI_SEAT_PLAN_TIERS.includes(tier))
  );
}

/**
 * Returns true if the organization can have usage attributed to it — either
 * it's enterprise (invoiced out-of-band) or it has an Orb subscription we
 * can attach usage events to. Callers that require billable usage should
 * 402 before reading usage/enforcement config.
 */
export function hasActiveOrbSubscription(
  organization: OrganizationWithSubscription
): boolean {
  return (
    isEnterpriseOrg(organization) ||
    !!organization.subscription?.orbSubscription?.id
  );
}

/**
 * Returns true if the organization is a subject to a maximum number of seats
 * given its tier.
 */
export function hasSubscriptionSeatsLimit(
  organization: OrganizationWithSubscription
) {
  if (isEnterpriseOrg(organization)) {
    // Business is enterprise-featured but hard-capped at a fixed seat limit, so
    // unlike other enterprise tiers it still reports a seats limit.
    return organization.subscription?.factoryTier === FactoryTier.BUSINESS;
  }
  return true;
}

/**
 * Whether the org's plan tier entitles per-principal (per-member) token rate
 * limits. This is the single fork point that decides org vs principal usage
 * scope: the storage layer derives each caller's token-limits document from
 * it, and subscription sync migrates open usage when a tier change crosses
 * the boundary.
 */
export function usesPerPrincipalUsageLimits(
  tier: FactoryTier | null | undefined
): boolean {
  return !!tier && PER_PRINCIPAL_USAGE_LIMIT_TIERS.includes(tier);
}

/**
 * Returns the maximum number of seats the organization would be allowed on the
 * given plan tier, honoring the org's grandfathered multi-member status. Plan
 * changes pass their target tier here to decide whether the move would strand
 * existing members; `getSubscriptionSeatsLimit` passes the current tier.
 */
export function getSubscriptionSeatsLimitForTier(
  organization: OrganizationWithSubscription,
  tier: FactoryTier | null | undefined
): number {
  const config = getSubscriptionPlanConfig(tier);
  if (config && isGrandfatheredMultiMemberSubscription(organization)) {
    return config.grandfatheredMaxMembers;
  }

  return config?.maxMembers || 1;
}

/**
 * Returns the maximum number of seats the organization can have for its tier.
 */
export function getSubscriptionSeatsLimit(
  organization: OrganizationWithSubscription
) {
  if (isEnterpriseOrg(organization)) {
    // Business is enterprise-featured but hard-capped at a fixed seat limit.
    if (organization.subscription?.factoryTier === FactoryTier.BUSINESS) {
      return BUSINESS_PLAN_SEAT_LIMIT;
    }
    // Arbitrary limit for other enterprise orgs. Technically, there is no limit.
    return 50000;
  }

  return getSubscriptionSeatsLimitForTier(
    organization,
    organization.subscription?.factoryTier
  );
}

/**
 * Builds a user-facing error message for when an organization has hit its
 * seat limit and is trying to invite additional members. Includes the plan
 * display name, current seat counts, and guidance on how to resolve.
 */
export function buildSeatLimitReachedMessage(
  organization: OrganizationWithSubscription,
  context: { currentCount: number; requestedCount?: number; limit?: number }
): string {
  const limit = context.limit ?? getSubscriptionSeatsLimit(organization);
  const tier = organization.subscription?.factoryTier;
  const planConfig = getSubscriptionPlanConfig(tier);
  const planName = planConfig?.displayName ?? 'current';
  const { currentCount, requestedCount } = context;

  const requesting =
    typeof requestedCount === 'number' && requestedCount > 1
      ? ` Inviting ${requestedCount} additional members would exceed this limit.`
      : '';

  return (
    `Your ${planName} plan supports up to ${limit} member${limit === 1 ? '' : 's'} ` +
    `(${currentCount} of ${limit} used).${requesting} ` +
    `Upgrade your plan or remove a pending invitation/member to add more seats.`
  );
}

/**
 * Builds the seat-billing notice for an invite or removal on a per-seat plan,
 * or null for plans that do not price seats individually.
 *
 * The invite charge is driven by the membership, which only exists once the
 * invitation is accepted, so the copy promises the charge on acceptance rather
 * than on send. Removals deliberately land on the next invoice instead of
 * refunding.
 */
export function buildSeatChargeNotice(
  organization: OrganizationWithSubscription,
  change: 'invite' | 'remove'
): string | null {
  if (isEnterpriseOrg(organization)) return null;

  const tier = organization.subscription?.factoryTier;
  const perSeatPriceDollars =
    getSubscriptionPlanConfig(tier)?.perSeatPriceDollars;
  if (!perSeatPriceDollars) return null;

  if (change === 'invite') {
    return `Each accepted invitation adds a $${perSeatPriceDollars} seat, prorated for the rest of this billing period.`;
  }

  return `This frees a $${perSeatPriceDollars} seat on your next invoice. The current period is not refunded.`;
}

/**
 * Returns the maximum number of repositories the organization can activate.
 * Returns null if there is no limit.
 */
export function getRepoLimit(
  organization: OrganizationWithSubscription
): number | null {
  if (isEnterpriseOrg(organization)) return null;

  const tier = organization.subscription?.factoryTier;
  const config = getSubscriptionPlanConfig(tier);
  return config?.maxRepositories || 0;
}

/**
 * Returns the organization's subscription's end date.
 * If the org has an active subscription with no set end date, returns null.
 * If the org never had an active subscription, returns null.
 */
export function getSubscriptionEndDate(
  subscription: OrganizationSubscription
): Dayjs | null {
  const orgSubscriptionEndDate = subscription?.orbSubscription?.end_date;
  if (!orgSubscriptionEndDate) return null;
  return dayjs(orgSubscriptionEndDate);
}

/**
 * The instant (epoch ms) at which the org's Orb subscription stops conferring
 * entitlement, mirroring `isActiveOrbSubscription` so timestamp comparisons
 * stay in lockstep with enforcement.
 *
 * - Still-active subscription: the later of the current billing period plus the
 *   same grace window, or the free-trial end date.
 * - Cancelled/ended subscription (Orb nulls `current_billing_period_end_date`
 *   once inactive): the Orb `end_date`, which Orb sets to the cancellation
 *   instant for immediate cancellations or to the term/requested boundary
 *   otherwise.
 *
 * Returns null when no such instant can be determined (no Orb subscription, or
 * an active subscription with no billing period).
 */
export function getSubscriptionInactiveSinceMs(
  subscription: OrganizationSubscription
): number | null {
  const orgSubscription = subscription?.orbSubscription;
  if (!orgSubscription) return null;

  if (orgSubscription.status === 'active') {
    const inactiveBoundaries: number[] = [];

    const billingPeriodEndDate =
      orgSubscription.current_billing_period_end_date;
    if (billingPeriodEndDate) {
      const gracePeriodEnd = dayjs(billingPeriodEndDate).add(
        ACTIVE_SUBSCRIPTION_GRACE_HOURS,
        'hour'
      );
      if (gracePeriodEnd.isValid()) {
        inactiveBoundaries.push(gracePeriodEnd.valueOf());
      }
    }

    const trialEndDate = orgSubscription.trial_info?.end_date;
    if (trialEndDate) {
      const trialEnd = dayjs(trialEndDate);
      if (trialEnd.isValid()) {
        inactiveBoundaries.push(trialEnd.valueOf());
      }
    }

    if (inactiveBoundaries.length === 0) return null;
    return Math.max(...inactiveBoundaries);
  }

  const endDate = getSubscriptionEndDate(subscription);
  return endDate?.isValid() ? endDate.valueOf() : null;
}

/**
 * Returns true if the organization has an active subscription or a trial.
 */
export function isActiveOrbSubscription(
  subscription: OrganizationSubscription
): boolean {
  // Only an `active`-status subscription can be entitled; the period/grace
  // boundary itself is computed by `getSubscriptionInactiveSinceMs` so the two
  // stay in lockstep.
  if (subscription?.orbSubscription?.status !== 'active') return false;

  const inactiveSinceMs = getSubscriptionInactiveSinceMs(subscription);
  if (inactiveSinceMs === null) return false;

  return dayjs().isBefore(inactiveSinceMs);
}

/**
 * Whether the organization may use remote delegations (Slack, Microsoft Teams,
 * Google Chat, Linear, Jira). Enterprise orgs are invoiced out of band and
 * always qualify; every other paid plan qualifies only while its Orb
 * subscription is active.
 */
export function isRemoteDelegationEntitled(
  organization: OrganizationWithSubscription | null
): boolean {
  if (!organization) return false;
  if (isEnterpriseOrg(organization)) return true;
  return (
    isNonEnterprisePaidTier(organization.subscription?.factoryTier) &&
    isActiveOrbSubscription(organization.subscription)
  );
}

/**
 * Returns the end date of the free trial of the organization's subscription.
 * Returns null if the subscription is not in trial.
 */
export function getOrbSubscriptionFreeTrialEndDate(
  subscription: OrganizationSubscription
): Dayjs | null {
  const trialInfo = subscription?.orbSubscription?.trial_info;

  if (trialInfo?.end_date && dayjs().isBefore(trialInfo?.end_date)) {
    return dayjs(trialInfo?.end_date);
  }

  return null;
}

/**
 * Grace-period length (days) an enterprise-class org gets before overdue
 * blocking kicks in. Enterprise and PAYG enterprise get the longer window;
 * Business gets the shorter one. Any other tier defaults to 0 (no grace —
 * block immediately); this is only reached for enterprise-class tiers today
 * (`isEnterpriseTier`), so the default is a defensive fallback.
 */
function getOverdueGracePeriodDays(
  tier: FactoryTier | null | undefined
): number {
  switch (tier) {
    case FactoryTier.BUSINESS:
      return OVERDUE_GRACE_PERIOD_DAYS_BUSINESS;
    case FactoryTier.ENTERPRISE:
    case FactoryTier.PAYG_ENTERPRISE:
      return OVERDUE_GRACE_PERIOD_DAYS_ENTERPRISE;
    default:
      return 0;
  }
}

/**
 * Overdue state for an org. `shouldBlockAccess` is the single source of truth
 * for usage gating and bakes in the `allowUsageOnOverdue` kill switch;
 * `isOverdue` is the raw billing state used for display (banners/badges).
 * Memoized render code should pass `nowMs` from a ticking clock; otherwise the
 * grace period is checked against the time of the first computation.
 */
export function getOrganizationOverdueStatus(
  organization: OrganizationWithSubscription | null,
  nowMs: number = Date.now()
): OrganizationOverdueStatus {
  const notOverdue: OrganizationOverdueStatus = {
    isOverdue: false,
    overdueAt: null,
    gracePeriodEnd: null,
    isInGracePeriod: false,
    shouldBlockAccess: false,
  };

  if (!organization?.subscription) return notOverdue;

  const { overdueAt, factoryTier, allowUsageOnOverdue } =
    organization.subscription;
  if (!overdueAt) return notOverdue;

  // Sub-orgs have enterprise entitlements even before an Orb tier is synced.
  if (!isEnterpriseOrg(organization)) {
    return {
      isOverdue: true,
      overdueAt,
      gracePeriodEnd: null,
      isInGracePeriod: false,
      shouldBlockAccess: true,
    };
  }

  // Enterprise/business tiers get a grace period before blocking. Enterprise
  // (and PAYG enterprise) get 14 days; Business gets 7.
  const overdueMillis =
    typeof overdueAt === 'number' ? overdueAt : overdueAt.toMillis();
  const gracePeriodEnd = dayjs(overdueMillis).add(
    getOverdueGracePeriodDays(factoryTier ?? FactoryTier.ENTERPRISE),
    'day'
  );
  const isInGracePeriod = dayjs(nowMs).isBefore(gracePeriodEnd);

  // Flag === true: always allow. Otherwise honour the grace period.
  const shouldBlockAccess = allowUsageOnOverdue ? false : !isInGracePeriod;

  logInfo('[getOrganizationOverdueStatus] enterprise overdue', {
    tier: factoryTier,
    isOverdue: true,
    gracePeriodEnd: gracePeriodEnd.toISOString(),
  });

  return {
    isOverdue: true,
    overdueAt,
    gracePeriodEnd,
    isInGracePeriod,
    shouldBlockAccess,
  };
}

/** Thin wrapper over `shouldBlockAccess` for gating call sites. */
export function isOrgBlockedForOverdue(
  organization: OrganizationWithSubscription | null
): boolean {
  return getOrganizationOverdueStatus(organization).shouldBlockAccess;
}

/**
 * Returns a specifically outlined status for a given organization.
 * Orb subscriptions are generic and not very helpful.
 */
export function getExhaustiveSubscriptionStatus(
  organization: OrganizationWithSubscription | null
): ExhaustiveSubscriptionStatus {
  if (!organization) return ExhaustiveSubscriptionStatus.ENDED;

  // OVERDUE reflects the raw billing state (overdueAt is set) regardless of
  // the `allowUsageOnOverdue` kill switch — UI badges/settings pages should
  // always surface overdue. Usage gating (chat/sandbox/computers) uses
  // `isOrgBlockedForOverdue` directly, which respects the kill switch.
  if (getOrganizationOverdueStatus(organization).isOverdue) {
    return ExhaustiveSubscriptionStatus.OVERDUE;
  }

  const { subscription } = organization;

  if (isActiveOrbSubscription(subscription)) {
    if (getOrbSubscriptionFreeTrialEndDate(subscription))
      return ExhaustiveSubscriptionStatus.TRIAL;
    return ExhaustiveSubscriptionStatus.ACTIVE;
  }
  return ExhaustiveSubscriptionStatus.ENDED;
}

/**
 * Subscription tier label used for telemetry and Statsig feature-flag
 * targeting. Enterprise-featured orgs (including sub-orgs, which report
 * 'enterprise' when their own tier is null) always surface their tier: they
 * are invoiced out-of-band, so the Orb-based status checks below would
 * otherwise mislabel them as 'free'. Other orgs report 'free' once their
 * subscription has ended, 'trial' while trialing, and their raw
 * `subscription.factoryTier` otherwise.
 */
export function getFactoryTierLabel(
  organization: OrganizationWithSubscription | null | undefined
): string | undefined {
  if (!organization) return undefined;

  if (isEnterpriseOrg(organization)) {
    return organization.subscription?.factoryTier ?? FactoryTier.ENTERPRISE;
  }

  const status = getExhaustiveSubscriptionStatus(organization);
  if (status === ExhaustiveSubscriptionStatus.ENDED) return 'free';
  if (status === ExhaustiveSubscriptionStatus.TRIAL) return 'trial';
  return organization.subscription?.factoryTier ?? undefined;
}

/**
 * The Factory tier reported to clients in managed settings. Clients read a
 * missing tier as "no Factory model entitlement" and route model aliases to
 * the user's own provider connections instead. Firestore keeps the last paid
 * tier after a self-serve subscription ends, while chat admission rejects
 * that org, so an ended subscription reports no tier. The 'free' label of
 * `getFactoryTierLabel` owns that classification, including its exemption
 * for enterprise-featured orgs, which are invoiced out-of-band.
 */
export function getEntitledFactoryTier(
  organization: OrganizationWithSubscription,
  recordedTier: FactoryTier | undefined
): FactoryTier | undefined {
  return getFactoryTierLabel(organization) === 'free'
    ? undefined
    : recordedTier;
}

function getLatestUsagePeriodForEnterprise(
  localizedTimestamp: LocalizedTimestamp
): UsagePeriod {
  return getTimezoneCalendarMonthPeriod(
    localizedTimestamp.utcTimestampMs,
    localizedTimestamp.timezone
  );
}

/**
 * Returns the current billing period for the organization.
 * Use this instead of current_billing_period_start_date and
 * current_billing_period_end_date from the subscription object.
 */
export function getLatestUsagePeriod(
  organization: FirestoreOrganization,
  localizedTimestamp?: LocalizedTimestamp
): UsagePeriod | null {
  const { subscription } = organization;
  const { orbSubscription } = subscription;
  const orgId = organization.id;
  const isEnterprise = isEnterpriseOrg(organization);
  const isActive = isActiveOrbSubscription(subscription);

  logInfo('[getLatestUsagePeriod] Starting', {
    orgId,
    tier: subscription.factoryTier ?? undefined,
    state: isEnterprise ? 'enterprise' : isActive ? 'active' : 'inactive',
  });

  // Enterprise orgs always use calendar month usage periods, regardless of
  // Orb billing period alignment. This matches the monthly enforcement path
  // in fetchUsage / fetchFirestoreCachedUsage.
  if (isEnterprise) {
    const resolvedLocalizedTimestamp = localizedTimestamp ?? {
      utcTimestampMs: Date.now(),
      timezone: getOrganizationSubscriptionTimezone(organization),
    };
    const result = getLatestUsagePeriodForEnterprise(
      resolvedLocalizedTimestamp
    );
    logInfo(
      '[getLatestUsagePeriod] Using enterprise monthly period (current month)',
      {
        orgId,
        startDate: result.start.toISOString(),
        endDate: result?.end?.toISOString(),
        timezone: resolvedLocalizedTimestamp.timezone,
      }
    );
    return result;
  }

  if (!orbSubscription) {
    throw new MetaError('Subscription does not exist.', { orgId });
  }

  const createdAt = dayjs(orbSubscription.created_at);
  const start = dayjs(orbSubscription.current_billing_period_start_date);
  const end = orbSubscription.end_date ? dayjs(orbSubscription.end_date) : null;
  const currentPeriodStart = orbSubscription.current_billing_period_start_date;
  const currentPeriodEnd = orbSubscription.current_billing_period_end_date;

  // Trial subscription: from subscription start to trial end.
  const trialEndDate = getOrbSubscriptionFreeTrialEndDate(subscription);
  if (trialEndDate) {
    logInfo('[getLatestUsagePeriod] Using trial period', {
      orgId,
      startDate: createdAt.toISOString(),
      endDate: trialEndDate.toISOString(),
    });
    return {
      start: createdAt,
      end: trialEndDate,
    };
  }

  // Active subscription: from current billing period start to end.
  if (currentPeriodStart) {
    logInfo('[getLatestUsagePeriod] Using billing period', {
      orgId,
      startDate: currentPeriodStart,
      endDate: currentPeriodEnd ?? undefined,
    });
    return {
      start: dayjs(currentPeriodStart),
      end: currentPeriodEnd ? dayjs(currentPeriodEnd) : null,
    };
  }

  // Never active: no billing period. Not sure if this is possible.
  if (!end) {
    logWarn('[getLatestUsagePeriod] No billing period found', { orgId });
    return null;
  }

  // Cancelled subscription.
  const cancelledStart = start.isBefore(end) ? start : createdAt;
  logInfo('[getLatestUsagePeriod] Using cancelled subscription period', {
    orgId,
    startDate: cancelledStart.toISOString(),
    endDate: end.toISOString(),
  });
  return {
    start: cancelledStart,
    end,
  };
}

/**
 * Resolves the start of the org's current billing period as a UTC YYYY-MM-DD
 * date, used to clamp the analytics window. Always uses the Orb
 * `current_billing_period_start_date` from the org's subscription. Returns null
 * when no billing period can be determined.
 *
 * Analytics are UTC throughout. Used by the analytics overview toggle to drive
 * toggle visibility, the default-on behaviour, and the client-side clamp.
 */
export function getAnalyticsBillingPeriodStart(
  organization: OrganizationWithSubscription | null
): string | null {
  if (!organization) return null;

  const periodStart =
    organization.subscription?.orbSubscription
      ?.current_billing_period_start_date;
  if (!periodStart) return null;

  const start = dayjs.utc(periodStart);
  if (!start.isValid()) return null;

  return start.format('YYYY-MM-DD');
}

/**
 * Returns true if the organization can view token usage (Factory Standard
 * Credits). Only enterprise orgs (per `isEnterpriseOrg`, including sub-orgs)
 * have visibility into FSC; self-serve users do not.
 */
export function canViewTokenUsage(
  organization: OrganizationWithSubscription | null
) {
  return isEnterpriseOrg(organization);
}

/**
 * Returns true if the organization may see raw token counts for
 * Factory-managed inference. Enterprise orgs (per `isEnterpriseOrg`,
 * including sub-orgs) see token counts only for calls made with their own
 * provider keys (BYOK); credits stay visible. Pair with
 * `toViewerTokenUsage` in `@factory/utils/session` to project usage.
 */
export function canViewManagedTokenCounts(
  organization: Parameters<typeof isEnterpriseOrg>[0]
): boolean {
  return !isEnterpriseOrg(organization);
}

/**
 * Returns the maximum number of tokens a user can use for their free trial.
 */
function getTokenFreeTrialUsageLimit(
  organization: OrganizationWithSubscription,
  modelTier: LLMModelTier
): number {
  const subscription = organization.subscription;
  const fallbackPlanConfig =
    getSubscriptionPlanConfig(subscription?.factoryTier) ??
    SUBSCRIPTION_PLAN_CONFIG[FactoryTier.TEAM];
  const { defaultAllocation: freeTrialAllocation } = fallbackPlanConfig;
  if (modelTier === LLMModelTier.Standard) {
    return (
      subscription?.freeTrialAllocation?.standardTokens ||
      freeTrialAllocation.standardTokens
    );
  }
  return (
    subscription?.freeTrialAllocation?.premiumTokens ||
    freeTrialAllocation.premiumTokens
  );
}

/**
 * Returns the maximum number of tokens a user can use for the current
 * billing period before tapping into overage tokens (e.g. month or free trial).
 */
export function getTokenUsageLimit(
  organization: OrganizationWithSubscription,
  modelTier: LLMModelTier
): number {
  if (isEnterpriseOrg(organization)) return ENTERPRISE_ONLY_INFINITE_TOKENS;

  const subscription = organization.subscription;
  const isTrialingSubscription =
    getOrbSubscriptionFreeTrialEndDate(subscription);
  if (isTrialingSubscription) {
    return getTokenFreeTrialUsageLimit(organization, modelTier);
  }

  let planTier = subscription.factoryTier;
  if (!planTier) {
    planTier = FactoryTier.TEAM;
  }

  const planConfig = getSubscriptionPlanConfig(planTier);
  if (modelTier === LLMModelTier.Standard) {
    return planConfig?.defaultAllocation.standardTokens || 0;
  }
  return planConfig?.defaultAllocation.premiumTokens || 0;
}

interface GetLimitParams {
  value: number | null | undefined;
  defaultVal: number;
  maxVal: number;
}

function getOverageLimit({
  value,
  defaultVal,
  maxVal,
}: GetLimitParams): number {
  // for backwards compatibility - null used to mean infinity
  if (value === null) {
    return maxVal;
  }
  if (typeof value === 'undefined') {
    return defaultVal;
  }
  return value;
}

/**
 * Returns the maximum number of overage tokens an organization can collectively
 * use for the current billing period (e.g. month or free trial).
 */
export function getTokenOverageLimit(
  subscription: OrganizationSubscription,
  modelTier: LLMModelTier
): number {
  if (!subscription.overageLimits) return 0;

  // If on a trial, don't allow overage tokens.
  const isTrialingSubscription =
    getOrbSubscriptionFreeTrialEndDate(subscription);
  if (isTrialingSubscription) {
    return 0;
  }

  const { premiumTokens, standardTokens } = subscription.overageLimits;
  const maxStandardOverage = getMaxStandardOverageForTier(
    subscription.factoryTier
  );

  switch (modelTier) {
    case LLMModelTier.Premium:
      return getOverageLimit({
        value: premiumTokens,
        defaultVal: DEFAULT_OVERAGE,
        maxVal: MAX_PREMIUM_OVERAGE,
      });
    case LLMModelTier.Standard:
      return getOverageLimit({
        value: standardTokens,
        defaultVal: DEFAULT_OVERAGE,
        maxVal: maxStandardOverage,
      });
    default:
      return 0;
  }
}

function createDefaultSubscription({
  factoryTier,
  overageLimits,
  freeTrialAllocation,
  allowUsageOnOverdue,
}: {
  factoryTier: FactoryTier | null;
  overageLimits: OrganizationSubscription['overageLimits'];
  freeTrialAllocation: OrganizationSubscription['freeTrialAllocation'];
  allowUsageOnOverdue: boolean;
}): OrganizationSubscription {
  return {
    factoryTier,
    orbSubscription: null,
    overageLimits,
    freeTrialAllocation,
    overdueAt: null,
    scheduledCancellationReason: null,
    scheduledCancellationReasons: [],
    overagePreference: DEFAULT_OVERAGE_PREFERENCE,
    allowUsageOnOverdue,
  };
}

export function createDefaultSubscriptionForNewOrg(
  factoryTier: FactoryTier | null,
  options?: { allowUsageOnOverdue?: boolean }
): OrganizationSubscription {
  return createDefaultSubscription({
    factoryTier,
    overageLimits: {
      premiumTokens: DEFAULT_OVERAGE,
      standardTokens: DEFAULT_OVERAGE,
    },
    freeTrialAllocation: FREE_TRIAL_ALLOCATION,
    allowUsageOnOverdue: options?.allowUsageOnOverdue || false,
  });
}

/**
 * Check if the subscription is a privileged plan (TEAM/Pro, PRO_PLUS, MAX, or TEAMS) and not on free trial.
 * Excludes enterprise tiers and free trials. Useful for feature gating for self-serve paid customers.
 */
function isPrivilegedPlanTier(
  subscription: OrganizationSubscription | null | undefined
): boolean {
  if (!subscription || !isActiveOrbSubscription(subscription)) return false;
  const tier = subscription.factoryTier;
  if (!tier) return false;

  // Exclude users on free trial: the below function returns a Dayjs if on trial
  if (getOrbSubscriptionFreeTrialEndDate(subscription)) return false;
  return NON_ENTERPRISE_PLAN_TIERS.includes(tier as PaidPlanTier);
}

export function isEnterpriseOrPrivilegedPlanTier(
  organization: OrganizationWithSubscription | null
): boolean {
  if (!organization) return false;
  if (isEnterpriseOrg(organization)) return true;
  return isPrivilegedPlanTier(organization.subscription);
}

/**
 * Map a DeploymentEnv to the corresponding BillingEnvironment.
 * Staging, preprod, and production all use production billing. Preview
 * (a per-branch Vercel deployment) shares the development posture so it
 * does not charge against the production meter.
 */
export function getBillingEnvironment(
  deploymentEnv: DeploymentEnv
): BillingEnvironment {
  switch (deploymentEnv) {
    case DeploymentEnv.Production:
    case DeploymentEnv.Staging:
    case DeploymentEnv.Preprod:
      return BillingEnvironment.Production;
    case DeploymentEnv.Preview:
    case DeploymentEnv.Development:
      return BillingEnvironment.Development;
    case DeploymentEnv.Localhost:
      return BillingEnvironment.Localhost;
    default:
      assertNever(deploymentEnv);
  }
}

export function isOrganizationFlagged(org: FirestoreOrganization): boolean {
  return Boolean(org.flaggedAt);
}
