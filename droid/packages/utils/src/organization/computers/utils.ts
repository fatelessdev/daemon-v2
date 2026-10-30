import {
  AvailableComputerProvider,
  ComputerProviderType,
} from '@factory/common/api/v0/computers';
import {
  ExhaustiveSubscriptionStatus,
  type FactoryTier,
} from '@factory/common/organization';
import { ManagedComputersDisabledReason } from '@factory/common/organization-computers';
import { FactoryRegion } from '@factory/common/shared';

import { isOpenComputeProviderType } from '../../opencompute';
import { isEmailInAllowlist } from '../../settings';
import { isComplianceCapabilityBanned } from '../compliance/utils';
import {
  getExhaustiveSubscriptionStatus,
  hasActiveOrbSubscription,
  isEnterpriseTier,
  isOrgBlockedForOverdue,
} from '../subscription/utils';

import type { Principal } from '@factory/common/api/service-accounts';
import type { OrganizationForComputers } from '@factory/common/organization-computers';

const FACTORY_BILLED_COMPUTER_PROVIDER_TYPES: ReadonlySet<ComputerProviderType> =
  new Set([ComputerProviderType.E2B]);

/**
 * Whether computers of this provider run on Factory-billed infrastructure.
 * Only these accrue compute usage and are subject to subscription, plan, and
 * compute-limit checks; OpenCompute and BYOM run on customer infrastructure.
 */
export function isFactoryBilledComputerProvider(
  providerType: ComputerProviderType
): boolean {
  return FACTORY_BILLED_COMPUTER_PROVIDER_TYPES.has(providerType);
}

/**
 * The concrete provider whose policy decision represents a discovery family.
 * Every OpenCompute generation shares one gate, recorded under the historical
 * `opencompute` provider key in per-provider policy records.
 */
const AVAILABLE_COMPUTER_PROVIDER_POLICY_TYPES = {
  [AvailableComputerProvider.E2B]: ComputerProviderType.E2B,
  [AvailableComputerProvider.OpenCompute]:
    ComputerProviderType.OpenComputeAlpha,
} satisfies Record<
  AvailableComputerProvider,
  ComputerProviderType.E2B | ComputerProviderType.OpenComputeAlpha
>;

export function getAvailableComputerProviderPolicyType(
  provider: AvailableComputerProvider
): ComputerProviderType.E2B | ComputerProviderType.OpenComputeAlpha {
  return AVAILABLE_COMPUTER_PROVIDER_POLICY_TYPES[provider];
}

/** All paid tiers support managed computers, subject to subscription and policy checks. */
export function isTierEligibleForManagedComputers(
  tier: FactoryTier | null | undefined
): boolean {
  return Boolean(tier);
}

interface ComputerPolicyContext {
  callerPrincipal: Principal;
  callerHumanEmail?: string | null;
  computerOwner?: Principal;
}

interface ComputerGateParams {
  organization: OrganizationForComputers;
  computerPolicyContext?: ComputerPolicyContext;
  /**
   * Provider of the computer being gated or created. Omit it only for
   * organization-wide checks about Factory-hosted computers.
   */
  providerType?: ComputerProviderType;
  /**
   * Whether the `free_compute_allowance` rollout gate is on for the org.
   * Unless it is, free compute hours are ignored: unpaid orgs are refused
   * Factory-hosted compute even if they were admitted earlier.
   */
  freeComputeAllowanceEnabled?: boolean;
  /**
   * Whether the org has been admitted to free compute, as reported by the
   * free-allowance endpoint. Overrides the organization's own grant field,
   * which a client may hold from before an admission made in another tab or
   * by a server-side launch. Omit it to use the organization's grant.
   */
  freeComputeAdmitted?: boolean;
}
/** Builds managed/BYOM policy context for an authenticated human caller. */
export function getHumanComputerPolicyContext(
  user:
    | {
        id: string;
        email?: string | null;
      }
    | null
    | undefined
) {
  if (!user) return undefined;
  return {
    callerPrincipal: { kind: 'human' as const, id: user.id },
    callerHumanEmail: user.email,
  };
}

function isHumanCallerInAllowlist(
  allowlist: readonly string[] | undefined,
  computerPolicyContext: ComputerPolicyContext | undefined
): boolean {
  return (
    computerPolicyContext?.callerPrincipal.kind === 'human' &&
    isEmailInAllowlist(allowlist, computerPolicyContext.callerHumanEmail)
  );
}

export function isOwningServicePrincipal(
  computerPolicyContext: ComputerPolicyContext | undefined
): boolean {
  return (
    computerPolicyContext?.callerPrincipal.kind === 'service' &&
    computerPolicyContext.computerOwner?.kind === 'service' &&
    computerPolicyContext.callerPrincipal.id ===
      computerPolicyContext.computerOwner.id
  );
}

/**
 * Organization OpenCompute opt-in: the org-wide toggle is an explicit `true`,
 * or at least one member is in `openComputeAllowedEmails`. Deployments,
 * templates, and enrollment stay available while only allowlisted members may
 * use OpenCompute; per-caller access is `isOpenComputeAllowedForCaller`. The
 * Statsig rollout gate and deployment-level `enabled` are separate checks.
 */
export function isOpenComputeEnabledForOrganization(
  organization: Pick<OrganizationForComputers, 'managedSettings'>
): boolean {
  const managedSettings = organization.managedSettings;
  return (
    managedSettings?.openComputeEnabled === true ||
    (managedSettings?.openComputeAllowedEmails ?? []).some(
      (email) => email.trim() !== ''
    )
  );
}

/**
 * Whether the caller may create or use OpenCompute computers. The org-wide
 * toggle admits every member; while it is off, only human callers in
 * `openComputeAllowedEmails` qualify, plus an owning service principal
 * operating its existing service-owned computer.
 */
function isOpenComputeAllowedForCaller({
  organization,
  computerPolicyContext,
}: {
  organization: Pick<OrganizationForComputers, 'managedSettings'>;
  computerPolicyContext?: ComputerPolicyContext;
}): boolean {
  if (organization.managedSettings?.openComputeEnabled === true) {
    return true;
  }
  return (
    isHumanCallerInAllowlist(
      organization.managedSettings?.openComputeAllowedEmails,
      computerPolicyContext
    ) || isOwningServicePrincipal(computerPolicyContext)
  );
}

/** Region, organization opt-in, and caller policy shared by both OpenCompute providers. */
export function getOpenComputeDisabledReason(
  organization: Pick<OrganizationForComputers, 'region' | 'managedSettings'>,
  computerPolicyContext: ComputerPolicyContext | undefined
): ManagedComputersDisabledReason | null {
  if (organization.region === FactoryRegion.Eu) {
    return ManagedComputersDisabledReason.RegionUnsupported;
  }
  return isOpenComputeEnabledForOrganization(organization) &&
    isOpenComputeAllowedForCaller({ organization, computerPolicyContext })
    ? null
    : ManagedComputersDisabledReason.OpenComputeDisabled;
}

function getManagedComputersAdminDisabledReason({
  organization,
  computerPolicyContext,
}: Omit<
  ComputerGateParams,
  'providerType'
>): ManagedComputersDisabledReason | null {
  if (isComplianceCapabilityBanned(organization, 'managedComputersDisabled')) {
    return ManagedComputersDisabledReason.AdminDisabled;
  }

  const adminDisabled =
    organization.managedSettings?.managedComputersEnabled === false;
  const userAllowlisted = isHumanCallerInAllowlist(
    organization.managedSettings?.managedComputersAllowedEmails,
    computerPolicyContext
  );
  if (
    adminDisabled &&
    !userAllowlisted &&
    !isOwningServicePrincipal(computerPolicyContext)
  ) {
    return ManagedComputersDisabledReason.AdminDisabled;
  }
  return null;
}

function getSubscriptionDisabledReason(
  organization: OrganizationForComputers
): ManagedComputersDisabledReason | null {
  const status = getExhaustiveSubscriptionStatus(organization);

  if (
    status === ExhaustiveSubscriptionStatus.TRIAL ||
    status === ExhaustiveSubscriptionStatus.ENDED ||
    isOrgBlockedForOverdue(organization)
  ) {
    return ManagedComputersDisabledReason.SubscriptionInactive;
  }

  if (!hasActiveOrbSubscription(organization)) {
    return ManagedComputersDisabledReason.NoActiveSubscription;
  }

  if (
    !isTierEligibleForManagedComputers(organization.subscription?.factoryTier)
  ) {
    return ManagedComputersDisabledReason.TierIneligible;
  }

  return null;
}

/**
 * Whether the org can only reach Factory-hosted compute through monthly free
 * hours: it lacks a paid plan (trial, ended, none, or no paid tier)
 * but is not blocked for billing reasons. Region and admin policy are checked
 * separately by `getManagedComputersDisabledReason`.
 *
 * A tier-ineligible org counts because orgs without a subscription carry no
 * paid tier; the tier check exists to reject unpaid orgs, which the allowance
 * deliberately admits.
 */
export function isFreeComputeAllowanceCandidate(
  organization: OrganizationForComputers
): boolean {
  if (isEnterpriseTier(organization.subscription?.factoryTier)) return false;
  if (isOrgBlockedForOverdue(organization)) return false;
  return getSubscriptionDisabledReason(organization) !== null;
}

/**
 * Whether the org runs Factory-hosted compute on its free allowance: the
 * rollout gate is on, the org is a candidate, and the allowance was granted.
 * Usage against the allowance is enforced by the backend, not here.
 */
export function isOnFreeComputeAllowance({
  organization,
  freeComputeAllowanceEnabled,
  freeComputeAdmitted,
}: Pick<
  ComputerGateParams,
  'organization' | 'freeComputeAllowanceEnabled' | 'freeComputeAdmitted'
>): boolean {
  return (
    freeComputeAllowanceEnabled === true &&
    (freeComputeAdmitted ??
      organization.computersConfig?.freeComputeAllowance?.grantedAt !==
        undefined) &&
    isFreeComputeAllowanceCandidate(organization)
  );
}

/**
 * Returns the specific reason why managed computers are disabled for the
 * organization, or `null` if they are enabled.
 *
 * OpenCompute computers run on customer infrastructure, so only the region,
 * the organization's managed-settings OpenCompute toggle, and the OpenCompute
 * member allowlist (`openComputeAllowedEmails`, applied while the toggle is
 * off) gate them.
 * The Managed Computers toggle, its allowlist, the managed-computers
 * compliance ban, and the subscription and plan checks apply only to
 * Factory-hosted providers.
 *
 * For Factory-hosted providers, if the caller is human and their email is in
 * the per-user allowlist (`managedComputersAllowedEmails`), the admin-disabled
 * reason is bypassed. An owning service principal may also bypass the
 * admin-disabled reason when operating an existing service-owned computer.
 *
 * Compliance ban: only `complianceRestrictions.managedComputersDisabled === true`
 * blocks outright (not allowlist-bypassable). Any other value (false/undefined)
 * means "no Factory opinion" and defers to the legacy `managedComputersEnabled`
 * toggle, which is NOT kept in sync, so never read the toggle on its own.
 */
export function getManagedComputersDisabledReason({
  organization,
  computerPolicyContext,
  providerType,
  freeComputeAllowanceEnabled,
  freeComputeAdmitted,
}: ComputerGateParams): ManagedComputersDisabledReason | null {
  if (isOpenComputeProviderType(providerType)) {
    return getOpenComputeDisabledReason(organization, computerPolicyContext);
  }

  if (organization.region === FactoryRegion.Eu) {
    return ManagedComputersDisabledReason.RegionUnsupported;
  }

  const adminDisabledReason = getManagedComputersAdminDisabledReason({
    organization,
    computerPolicyContext,
  });
  if (adminDisabledReason) {
    return adminDisabledReason;
  }

  const subscriptionReason = getSubscriptionDisabledReason(organization);
  if (
    subscriptionReason &&
    !(
      isOnFreeComputeAllowance({
        organization,
        freeComputeAllowanceEnabled,
        freeComputeAdmitted,
      }) &&
      (providerType === undefined ||
        isFactoryBilledComputerProvider(providerType))
    )
  ) {
    return subscriptionReason;
  }

  return null;
}

/**
 * Returns a user-facing error message for the given disabled reason.
 */
export function getManagedComputersDisabledMessage(
  reason: ManagedComputersDisabledReason
): string {
  switch (reason) {
    case ManagedComputersDisabledReason.AdminDisabled:
      return 'Managed computers have been disabled by your organization administrator';
    case ManagedComputersDisabledReason.TierIneligible:
      return 'Droid Computers are not available on your current plan. Upgrade to Pro or higher to access this feature.';
    case ManagedComputersDisabledReason.SubscriptionInactive:
      return 'Managed computers are not available due to your subscription status';
    case ManagedComputersDisabledReason.NoActiveSubscription:
      return 'Organization does not have an active Orb subscription';
    case ManagedComputersDisabledReason.RegionUnsupported:
      return 'Droid Computers are not available in this region.';
    case ManagedComputersDisabledReason.OpenComputeDisabled:
      return 'OpenCompute computers have been disabled by your organization administrator';
    default: {
      const _exhaustive: never = reason;
      return _exhaustive;
    }
  }
}

/**
 * Whether managed computers are enabled for the organization.
 * Combines the admin toggle with subscription/tier eligibility.
 */
export function isManagedComputersEnabled(params: ComputerGateParams): boolean {
  return getManagedComputersDisabledReason(params) === null;
}

/**
 * Whether to offer creating a Factory-hosted computer. Unlike
 * `isManagedComputersEnabled`, it also counts orgs that can still claim the
 * free compute while its rollout gate is on; admission happens only at
 * launch. Display-only: the free compute guardrails (fraud, hours left) run
 * at launch in the backend, so never use this to authorize.
 */
export function isManagedComputerCreationOffered(
  params: ComputerGateParams
): boolean {
  const reason = getManagedComputersDisabledReason(params);
  if (reason === null) return true;
  // Region and admin reasons are returned before subscription reasons, so
  // reaching here means only the subscription blocks the org.
  return (
    params.freeComputeAllowanceEnabled === true &&
    (reason === ManagedComputersDisabledReason.SubscriptionInactive ||
      reason === ManagedComputersDisabledReason.NoActiveSubscription ||
      reason === ManagedComputersDisabledReason.TierIneligible) &&
    (params.providerType === undefined ||
      isFactoryBilledComputerProvider(params.providerType)) &&
    isFreeComputeAllowanceCandidate(params.organization)
  );
}

/**
 * Whether BYOM (bring-your-own) computers are admin-enabled for the org.
 * Unlike managed computers, BYOM is not gated on subscription tier — only
 * the explicit admin toggle in managedSettings can disable it.
 *
 * If the caller is human and their email is present in the per-user allowlist
 * (`byomComputersAllowedEmails`), the admin disable is bypassed.
 *
 * Compliance ban: only `complianceRestrictions.byomComputersDisabled === true`
 * blocks outright (not allowlist-bypassable). Any other value (false/undefined)
 * means "no Factory opinion" and defers to the legacy `byomComputersEnabled`
 * toggle, which is NOT kept in sync, so never read the toggle on its own.
 */
export function isByomComputersEnabled({
  organization,
  computerPolicyContext,
}: Omit<ComputerGateParams, 'organization'> & {
  organization: Pick<
    OrganizationForComputers,
    'managedSettings' | 'complianceRestrictions'
  >;
}): boolean {
  if (isComplianceCapabilityBanned(organization, 'byomComputersDisabled')) {
    return false;
  }
  if (organization.managedSettings?.byomComputersEnabled !== false) return true;
  return isHumanCallerInAllowlist(
    organization.managedSettings?.byomComputersAllowedEmails,
    computerPolicyContext
  );
}

/**
 * The managed half of `isComputerProviderEnabled` with its reason: why
 * organization policy refuses a Factory-managed computer of `providerType`
 * for the caller, or null when it admits one. Takes the public API's string
 * provider; unknown managed providers get the Factory-hosted gate.
 */
export function getManagedComputerProviderDisabledReason({
  providerType,
  ...params
}: Omit<ComputerGateParams, 'providerType'> & {
  providerType: string;
}): ManagedComputersDisabledReason | null {
  return getManagedComputersDisabledReason({
    ...params,
    ...(isOpenComputeProviderType(providerType) ? { providerType } : {}),
  });
}

/**
 * Whether organization policy lets the caller use an existing computer of
 * `providerType`. Applies the same BYOM or managed gate as the backend access
 * gate, so clients offer only computers that the backend will wake.
 *
 * `providerType` is a string because the public computer API types it that
 * way; unknown managed providers get the Factory-hosted gate.
 */
export function isComputerProviderEnabled({
  providerType,
  ...params
}: Omit<ComputerGateParams, 'providerType'> & {
  providerType: string;
}): boolean {
  if (providerType === ComputerProviderType.Byom) {
    return isByomComputersEnabled(params);
  }
  return (
    getManagedComputerProviderDisabledReason({ providerType, ...params }) ===
    null
  );
}
