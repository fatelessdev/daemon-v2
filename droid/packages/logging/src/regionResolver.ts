import { ENTERPRISE_PLAN_TIERS } from '@factory/common/organization-subscription';
import { FactoryRegion } from '@factory/common/shared';

import { getRequestStore } from './requestLocal';

// Process-global region pin for callers without per-request AsyncLocalStorage
// (CLI/daemon). `RequestLocalContext.orgRegion` wins when set.
let regionResolver: (() => FactoryRegion | undefined) | undefined;

export function setRegionResolver(
  resolver: (() => FactoryRegion | undefined) | undefined
): void {
  regionResolver = resolver;
}

export function getCurrentOrgRegion(): FactoryRegion | undefined {
  return getRequestStore()?.orgRegion ?? regionResolver?.();
}

export function isEuResidencyRequest(): boolean {
  return getCurrentOrgRegion() === FactoryRegion.Eu;
}

// Process-global enterprise pin for callers without per-request
// AsyncLocalStorage (CLI/daemon). `RequestLocalContext.factoryTier` wins
// when set.
let enterpriseResolver: (() => boolean | undefined) | undefined;

export function setEnterpriseResolver(
  resolver: (() => boolean | undefined) | undefined
): void {
  enterpriseResolver = resolver;
}

/**
 * Returns true when the current request belongs to an enterprise org.
 *
 * On the backend, `RequestLocalContext.factoryTier` is set to the org's
 * tier label (one of `ENTERPRISE_PLAN_TIERS` for enterprise orgs, including
 * sub-orgs which surface as `FactoryTier.ENTERPRISE`). On the CLI/daemon,
 * a process-global `enterpriseResolver` is pinned once at startup from the
 * whoami response.
 */
export function isEnterpriseOrgRequest(): boolean {
  const tier = getRequestStore()?.factoryTier;
  if (tier) {
    return ENTERPRISE_PLAN_TIERS.some((t) => t === tier);
  }
  return enterpriseResolver?.() ?? false;
}
