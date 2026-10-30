import { z } from 'zod';

import { FactoryRegion, InferenceRegion } from '@factory/common/shared';
import { MetaError } from '@factory/logging/errors';

import { assertNever } from '../../errors';

import type {
  ComplianceCapability,
  FirestoreOrganization,
} from '@factory/common/organization';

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
 * Whether the org admits Missions 2.0 shared folders. They stay available
 * while the org leaves session contents sync on or unset; once the org turns
 * contents sync off, only an explicit opt-in admits them. The
 * `cloudSyncDisabled` ban overrides both.
 */
export function isSharedFolderAllowed(org: OrgComplianceView): boolean {
  return (
    !isComplianceCapabilityBanned(org, 'cloudSyncDisabled') &&
    (org.managedSettings?.cloudSessionSync !== false ||
      org.managedSettings.allowSharedFoldersWhenSyncOff === true)
  );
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
