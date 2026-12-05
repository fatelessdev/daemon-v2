import { z } from 'zod';

import { SharedFolderRefusal } from '@factory/common/organization';
import { FactoryRegion, InferenceRegion } from '@factory/common/shared';
import { MetaError } from '@factory/logging/errors';

import { assertNever } from '../../errors';

import type {
  ComplianceCapability,
  FirestoreOrganization,
  SharedFolderPolicyOrg,
} from '@factory/common/organization';
import type { ManagedSettings } from '@factory/common/settings';

/**
 * Minimal org shape needed to resolve a compliance-gated capability: the
 * Factory-internal `complianceRestrictions` bans plus the legacy
 * `managedSettings` toggles they can override.
 */
type OrgComplianceView = Pick<
  FirestoreOrganization,
  'complianceRestrictions' | 'managedSettings'
>;

/**
 * Whether the organization is bound to customer-hosted hybrid storage.
 * Only an explicit `true` counts as bound.
 */
export function isHybridStorageBound(
  org: Pick<FirestoreOrganization, 'hybridStorageBound'>
): boolean {
  return org.hybridStorageBound === true;
}

/**
 * Single source of truth for "is this capability Factory-banned". Only an
 * explicit `true` counts as a ban; any other value (`false`/undefined/null)
 * means "no Factory opinion". Read this rather than the raw field so the ban
 * semantic (and any future Firestore-null handling) lives in one place. The
 * `complianceRestrictions` bans are intentionally NOT kept in sync with the
 * legacy `managedSettings` toggles.
 */
export function isComplianceCapabilityBanned(
  org: Pick<FirestoreOrganization, 'complianceRestrictions'>,
  capability: ComplianceCapability
): boolean {
  return org.complianceRestrictions?.[capability] === true;
}

/** Resolve only against the authoritative root, never a customer's toggle. */
export function isOtherUserUsageDisabled(
  rootOrganization: Pick<FirestoreOrganization, 'complianceRestrictions'>
): boolean {
  return isComplianceCapabilityBanned(
    rootOrganization,
    'otherUserUsageDisabled'
  );
}

/**
 * Whether cloud session-content sync is allowed for the org. The single
 * `cloudSyncDisabled` compliance ban gates both session and wiki sync; each
 * capability still defers to its own `managedSettings` toggle when unbanned.
 */
export function isCloudSessionSyncEnabled(org: OrgComplianceView): boolean {
  return (
    !isComplianceCapabilityBanned(org, 'cloudSyncDisabled') &&
    org.managedSettings?.cloudSessionSync !== false
  );
}

/**
 * Whether the org admits pull request links on session records whose contents
 * are not synced: provider, URL, repository and number, with what the session
 * did to the request and when. Links are session metadata, so contents sync
 * being off doesn't refuse them; Factory's `cloudSyncDisabled` ban does.
 */
export function isPullRequestLinkMetadataAllowed(
  org: Pick<FirestoreOrganization, 'complianceRestrictions'>
): boolean {
  return !isComplianceCapabilityBanned(org, 'cloudSyncDisabled');
}

/**
 * Whether the org admits shared sessions. A service account's Computer runs
 * one and its members reach the transcript through that Computer; the cloud
 * holds only who the members are and a share stamp with no session contents.
 * So contents sync being off doesn't refuse them; Factory's
 * `cloudSyncDisabled` ban does.
 */
export function isSharedSessionAllowed(
  org: Pick<FirestoreOrganization, 'complianceRestrictions'>
): boolean {
  return !isComplianceCapabilityBanned(org, 'cloudSyncDisabled');
}

/**
 * Whether the org lets members create new shared sessions and Multiplayer
 * workstreams in the app. An admin's explicit choice wins; unset, enterprise
 * orgs keep creation off so it is opt-in there, and every other plan keeps it
 * on. Joining an existing shared session and chat delegations don't consult
 * this; Factory's `cloudSyncDisabled` ban refuses all of them separately
 * ({@link isSharedSessionAllowed}).
 */
export function isSharedSessionCreationAllowed({
  managedSettings,
  isEnterprise,
}: {
  managedSettings:
    | Pick<ManagedSettings, 'allowSharedSessionCreation'>
    | null
    | undefined;
  isEnterprise: boolean;
}): boolean {
  return managedSettings?.allowSharedSessionCreation ?? !isEnterprise;
}

/**
 * Whether the org admits session titles on cloud-sync-off metadata records.
 * The org must opt in explicitly while it has turned session contents sync
 * off itself; the opt-in means nothing while contents sync is on or unset,
 * and the `cloudSyncDisabled` ban overrides it.
 */
export function isSessionTitleInMetadataAllowed(
  org: OrgComplianceView
): boolean {
  return (
    !isComplianceCapabilityBanned(org, 'cloudSyncDisabled') &&
    org.managedSettings?.cloudSessionSync === false &&
    org.managedSettings.allowSessionTitleInMetadata === true
  );
}

/**
 * Why the org refuses Missions 2.0 shared folders, or undefined when it
 * admits them. They stay available while the org leaves session contents
 * sync on or unset; once the org turns contents sync off, only an explicit
 * opt-in admits them. The `cloudSyncDisabled` ban and CMEK override both.
 */
export function getSharedFolderRefusal(
  org: SharedFolderPolicyOrg
): SharedFolderRefusal | undefined {
  if (isComplianceCapabilityBanned(org, 'cloudSyncDisabled')) {
    return SharedFolderRefusal.ComplianceBan;
  }
  if (org.cmek?.enabled === true) {
    return SharedFolderRefusal.Cmek;
  }
  if (
    org.managedSettings?.cloudSessionSync === false &&
    org.managedSettings.allowSharedFoldersWhenSyncOff !== true
  ) {
    return SharedFolderRefusal.OrganizationSetting;
  }
  return undefined;
}

/** Whether the org admits Missions 2.0 shared folders (see {@link getSharedFolderRefusal}). */
export function isSharedFolderAllowed(org: SharedFolderPolicyOrg): boolean {
  return getSharedFolderRefusal(org) === undefined;
}

/**
 * The shared folder policy input from a member managed-settings read. That
 * read folds Factory's ban into `cloudSessionSync`, so the ban only shows as
 * its own reason when the server reports `cloudSyncDisabledByCompliance`.
 * Pass the organization's settings, never the user's own Cloud Sync choice.
 */
export function sharedFolderPolicyFromMemberSettings({
  settings,
  cmekEnabled,
  cloudSyncDisabledByCompliance,
}: {
  settings: SharedFolderPolicyOrg['managedSettings'] | null;
  cmekEnabled: boolean | undefined;
  cloudSyncDisabledByCompliance: boolean | undefined;
}): SharedFolderPolicyOrg {
  return {
    managedSettings: settings ?? undefined,
    complianceRestrictions: {
      cloudSyncDisabled: cloudSyncDisabledByCompliance === true,
    },
    cmek: { enabled: cmekEnabled === true },
  };
}

/** Whether wiki cloud sync is allowed for the org (see `cloudSyncDisabled`). */
export function isWikiCloudSyncEnabled(org: OrgComplianceView): boolean {
  return (
    !isComplianceCapabilityBanned(org, 'cloudSyncDisabled') &&
    org.managedSettings?.wikiCloudSync !== false
  );
}

/**
 * Whether Factory-managed LLM inference is allowed for the org. Unlike the sync
 * capabilities, managedInference has no legacy `managedSettings` toggle, so it
 * is governed solely by the compliance ban.
 */
export function isManagedInferenceEnabled(
  org: Pick<FirestoreOrganization, 'complianceRestrictions'>
): boolean {
  return !isComplianceCapabilityBanned(org, 'managedInferenceDisabled');
}

const InferenceRegionsSchema = z
  .array(z.nativeEnum(InferenceRegion))
  .nonempty();

function resolveConfiguredInferenceRegion(regions: unknown): InferenceRegion {
  const parsed = InferenceRegionsSchema.safeParse(regions);
  if (!parsed.success) {
    throw new MetaError('Invalid organization inference regions', {
      value: JSON.stringify(regions),
    });
  }
  return parsed.data.includes(InferenceRegion.Global)
    ? InferenceRegion.Global
    : parsed.data[0];
}
/**
 * The inference region a request must be served from.
 *
 * The EU deployment always infers in the EU, regardless of any organization
 * setting. In the Global deployment an organization with
 * `inferenceConfig.regions` infers in its first configured region (or
 * globally when the list includes `global`), a legacy US-only organization infers in
 * the US, and every other organization infers globally. An invalid or
 * unsupported stored list throws instead of falling back to Global, since
 * the pin is a residency commitment. The organization argument is
 * required so a request-scoped caller cannot omit it by accident and fail
 * open to Global; callers that genuinely have none (Prem, client fallbacks)
 * pass `undefined` and get the deployment's own inference region.
 */
export function resolveInferenceRegion(
  deploymentRegion: FactoryRegion,
  organization: Pick<FirestoreOrganization, 'inferenceConfig'> | undefined
): InferenceRegion {
  switch (deploymentRegion) {
    case FactoryRegion.Eu:
      return InferenceRegion.Eu;
    case FactoryRegion.Global: {
      const regions: unknown = organization?.inferenceConfig?.regions;
      if (regions !== undefined) {
        return resolveConfiguredInferenceRegion(regions);
      }
      return organization?.inferenceConfig?.usOnlyInference === true
        ? InferenceRegion.Us
        : InferenceRegion.Global;
    }
    default:
      return assertNever(deploymentRegion);
  }
}

/**
 * Inference region for a backend-resolved identity (whoami, persisted
 * credentials). The backend's `inferenceRegion` is authoritative because it
 * knows the organization's configured inference boundary; an identity from a
 * backend that predates the field, or no identity at all, falls back to the
 * residency region, and an unknown residency to Global.
 */
export function resolveIdentityInferenceRegion(
  identity:
    | { region?: FactoryRegion; inferenceRegion?: InferenceRegion }
    | null
    | undefined
): InferenceRegion {
  return (
    identity?.inferenceRegion ??
    resolveInferenceRegion(identity?.region ?? FactoryRegion.Global, undefined)
  );
}
