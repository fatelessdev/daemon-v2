import { logWarn } from '@factory/logging';
import { MetaError } from '@factory/logging/errors';

import { getCredentialsStorage } from '../credentials/CredentialsStorage';
import {
  getRuntimePremCredentials,
  getRuntimePremStore,
  setPremActiveOrganization,
} from './prem/client';
import { getCustomerPremOrigin } from './prem/config';

import type { ActiveOrgVisibility } from './common/types';
import type { PremRuntimeConfig } from './prem/types';
import type { WhoamiIdentity } from '../storage/common/types';

type ExternalActiveOrganizationIdProvider = () => Promise<string | null>;

let externalActiveOrganizationIdProvider: ExternalActiveOrganizationIdProvider | null =
  null;

export function setExternalActiveOrganizationIdProvider(
  provider: ExternalActiveOrganizationIdProvider | null
): void {
  externalActiveOrganizationIdProvider = provider;
}

type AdditionalOrganizationIdsProvider = () =>
  | readonly string[]
  | Promise<readonly string[]>;

let additionalOrganizationIdsProvider: AdditionalOrganizationIdsProvider | null =
  null;

/**
 * Register the process's source for organizations whose local sessions stay
 * visible alongside the active one. Settings and feature flags depend on this
 * package, so the value is injected rather than read here. Unregistered means
 * active-org-only scoping.
 */
export function setAdditionalOrganizationIdsProvider(
  provider: AdditionalOrganizationIdsProvider | null
): void {
  additionalOrganizationIdsProvider = provider;
}

export function normalizeActiveOrganizationId(
  activeOrganizationId: string | null | undefined
): string | null {
  const trimmed = activeOrganizationId?.trim();
  return trimmed || null;
}

export async function getActiveOrganizationId(
  config?: PremRuntimeConfig
): Promise<string | null> {
  if (config?.airgapEnabled) return null;
  if (config && getCustomerPremOrigin(config) && !config.apiKey?.trim()) {
    return (
      (await getRuntimePremCredentials(config))?.activeOrganizationId ?? null
    );
  }
  if (externalActiveOrganizationIdProvider) {
    return normalizeActiveOrganizationId(
      await externalActiveOrganizationIdProvider()
    );
  }
  const storage = getCredentialsStorage({
    disableKeyring: config?.disableKeyring,
  });
  const credentials = await storage.load();
  return normalizeActiveOrganizationId(credentials?.active_organization_id);
}

export async function setActiveOrganizationId(
  activeOrganizationId: string | null,
  config?: PremRuntimeConfig,
  options?: { userInitiated?: boolean }
): Promise<void> {
  if (config?.airgapEnabled) return;
  if (externalActiveOrganizationIdProvider) {
    // Brokered auth is read-only locally. Internal reconciliation (e.g. region
    // whoami) must silently no-op so a valid resolved region is retained; only
    // an explicit user-initiated switch fails loudly.
    if (options?.userInitiated) {
      throw new MetaError(
        'Cannot change the active organization from a sandboxed session; restart Droid outside the sandbox to switch organizations.'
      );
    }
    return;
  }
  if (config && getCustomerPremOrigin(config) && !config.apiKey?.trim()) {
    const prem = getRuntimePremStore(config);
    await setPremActiveOrganization(prem.store, {
      config: prem.config,
      organizationId: activeOrganizationId ?? undefined,
    });
    return;
  }
  const storage = getCredentialsStorage({
    disableKeyring: config?.disableKeyring,
  });
  const normalized = normalizeActiveOrganizationId(activeOrganizationId);
  await storage.updateCredentials((credentials) => {
    const previous = normalizeActiveOrganizationId(
      credentials.active_organization_id
    );
    return {
      ...credentials,
      active_organization_id: normalized,
      // The persisted whoami answer belongs to the org it was resolved for;
      // carrying it across an org switch would route new processes to the
      // wrong regional or Prem host until the next whoami reconcile.
      ...(normalized !== previous ? { whoami: null } : {}),
    };
  });
}

/** The whoami-resolved fields of an `AuthedUser`, without the principal. */
export function pickWhoamiIdentity(user: WhoamiIdentity): WhoamiIdentity {
  return {
    region: user.region,
    inferenceRegion: user.inferenceRegion,
    isOnPrem: user.isOnPrem,
    premBaseHost: user.premBaseHost,
    premBaseHostV2: user.premBaseHostV2,
    isEnterprise: user.isEnterprise,
    principalKind: user.principalKind,
  };
}

export function isSameWhoamiIdentity(
  a: WhoamiIdentity | null | undefined,
  b: WhoamiIdentity | null | undefined
): boolean {
  if (!a || !b) return !a === !b;
  return (
    a.region === b.region &&
    a.inferenceRegion === b.inferenceRegion &&
    a.isOnPrem === b.isOnPrem &&
    a.premBaseHost === b.premBaseHost &&
    a.premBaseHostV2 === b.premBaseHostV2 &&
    a.isEnterprise === b.isEnterprise &&
    a.principalKind === b.principalKind
  );
}

/**
 * Read the whoami answer persisted for the active organization.
 *
 * Fail-open: any storage error degrades to `null` (no pin) so callers fall
 * back to the whoami populate. Brokered-auth sessions read `null` because
 * local credentials storage is not the source of truth there.
 */
export async function getPersistedWhoami(
  config?: PremRuntimeConfig
): Promise<WhoamiIdentity | null> {
  if (config?.airgapEnabled) return null;
  if (config && getCustomerPremOrigin(config)) return null;
  if (externalActiveOrganizationIdProvider) return null;
  try {
    const storage = getCredentialsStorage({
      disableKeyring: config?.disableKeyring,
    });
    const credentials = await storage.load();
    return credentials?.whoami ?? null;
  } catch (error) {
    logWarn('[region] Failed to read persisted whoami identity', {
      cause: error,
    });
    return null;
  }
}

/**
 * Atomically commit a whoami answer while it still belongs to the current
 * cache generation and the same stored WorkOS credential and organization.
 *
 * Returns whether callers may apply the resolved identity in memory.
 */
export async function commitWhoamiIdentity(
  {
    accessToken,
    requestedOrganizationId,
    resolvedOrganizationId,
    identity,
  }: {
    accessToken: string;
    requestedOrganizationId: string | null;
    resolvedOrganizationId: string;
    identity: WhoamiIdentity;
  },
  isCurrent: () => boolean,
  config?: PremRuntimeConfig
): Promise<boolean> {
  if (!isCurrent()) return false;
  if (config?.airgapEnabled) return true;
  if (config && getCustomerPremOrigin(config)) return false;
  if (externalActiveOrganizationIdProvider) {
    const activeOrganizationId = normalizeActiveOrganizationId(
      await externalActiveOrganizationIdProvider()
    );
    return isCurrent() && activeOrganizationId === requestedOrganizationId;
  }

  try {
    const storage = getCredentialsStorage({
      disableKeyring: config?.disableKeyring,
    });
    const result = await storage.updateCredentials((credentials) => {
      if (
        !isCurrent() ||
        credentials.access_token !== accessToken ||
        normalizeActiveOrganizationId(credentials.active_organization_id) !==
          requestedOrganizationId
      ) {
        return undefined;
      }
      return {
        ...credentials,
        active_organization_id: resolvedOrganizationId,
        whoami: identity,
      };
    });
    return result === 'applied' || (result === 'unavailable' && isCurrent());
  } catch (error) {
    logWarn('[region] Failed to persist whoami identity', { cause: error });
    return isCurrent();
  }
}

/**
 * Resolve the organizations used to scope local session visibility: the
 * active one plus any the registered provider adds. Storage and provider
 * failures fail closed so a transient problem cannot expose another
 * organization's local transcripts.
 */
export async function resolveActiveOrgVisibility(
  config?: PremRuntimeConfig
): Promise<ActiveOrgVisibility> {
  if (config?.airgapEnabled) {
    return { activeOrganizationId: undefined, airgapEnabled: true };
  }
  try {
    if (config && getCustomerPremOrigin(config) && !config.apiKey?.trim()) {
      const credentials = await getRuntimePremCredentials(config);
      const additional = (await additionalOrganizationIdsProvider?.()) ?? [];
      return {
        activeOrganizationId: credentials?.activeOrganizationId,
        additionalOrganizationIds: additional.filter((id) =>
          credentials?.identity.organizationGrants.some(
            (grant) => grant.organizationId === id
          )
        ),
        airgapEnabled: false,
      };
    }
    const [activeOrganizationId, additionalOrganizationIds] = await Promise.all(
      [
        getActiveOrganizationId(config),
        additionalOrganizationIdsProvider?.() ?? [],
      ]
    );
    return {
      activeOrganizationId: activeOrganizationId ?? undefined,
      additionalOrganizationIds,
      airgapEnabled: false,
    };
  } catch (error) {
    logWarn('Failed to resolve active organization for session visibility', {
      cause: error,
    });
    return { activeOrganizationId: undefined, airgapEnabled: false };
  }
}
