/**
 * Who a process's org-scoped caches (feature flags and the managed-settings
 * snapshot) are keyed by, shared so every host that reads or writes the
 * snapshot keys it the same way.
 */

import { CredentialAvailability } from '@factory/utils/api';

import {
  identityWithoutCredential,
  resolveAuthedUser,
  resolveUnrefreshedCredential,
} from '../../auth/src';

import type {
  AuthedUser,
  IdentityResolution,
  RuntimeAuthConfig,
} from '../../auth/src';
import type { OrgSettingsIdentity } from './types';

/**
 * The signed-in user with `orgId` set to the organization the credential
 * selects: the selection its own read carries, or the user's own
 * organization when it carries none, as for an API key. This projects the
 * credential's selection only. Requests name their organization through
 * `getActiveOrganizationId`, a separate read that a selection provider
 * installed apart from the token provider can answer differently. The user
 * is read first because a cold whoami can correct the stored selection. The
 * credential read after it decides the rest: a credential gone by then is a
 * sign-out, and a read that fails gives no selection, so the identity is
 * unreadable, since the user's own organization would name another
 * principal for a user working in a sub-org.
 */
export async function getAuthedUserForActiveOrganization(
  config: Readonly<RuntimeAuthConfig>
): Promise<IdentityResolution<AuthedUser>> {
  const resolution = await resolveAuthedUser(config);
  if (resolution.availability !== CredentialAvailability.Present) {
    return resolution;
  }
  const credential = await resolveUnrefreshedCredential(config);
  if (credential.availability !== CredentialAvailability.Present) {
    return identityWithoutCredential(credential);
  }
  return credential.activeOrganizationId
    ? {
        ...resolution,
        user: { ...resolution.user, orgId: credential.activeOrganizationId },
      }
    : resolution;
}

/**
 * The managed-settings snapshot's key for the resolved user. The endpoint
 * resolves the payload per user inside an org, so the key needs both; a
 * user with no org has no key, as when signed out.
 */
export function toOrgSettingsIdentity(
  resolution: IdentityResolution<AuthedUser>
): IdentityResolution<OrgSettingsIdentity> {
  if (resolution.availability !== CredentialAvailability.Present) {
    return resolution;
  }
  const { user } = resolution;
  if (user.orgId === undefined) {
    return { availability: CredentialAvailability.Absent };
  }
  return {
    availability: CredentialAvailability.Present,
    user: {
      orgId: user.orgId,
      userId: user.userId,
      ...(user.authority === 'customer-prem' ? { origin: user.origin } : {}),
    },
  };
}
