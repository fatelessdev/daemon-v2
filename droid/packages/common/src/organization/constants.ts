import { OveragePreferenceValue, WorkosMembershipRole } from './enums';
import { OnboardingWorkRole } from './onboarding/enums';

import type { ToolSettings } from './types';

/**
 * Email domains excluded from organization-level deduplication checks.
 * These are either public email providers (gmail.com) or internal domains (factory.ai).
 */
export const EXCLUDED_EMAIL_DOMAINS = ['gmail.com', 'factory.ai'];

/** Minimum search length before organization members filtering is applied. */
export const MIN_MEMBERS_SEARCH_LENGTH = 3;

export const DEFAULT_OVERAGE_PREFERENCE = OveragePreferenceValue.DroidCore;

/** The error code servers give when the organization's own settings turn shared folders off. */
export const SHARED_FOLDERS_DISABLED_CODE = 'shared_folders_disabled';

/** The error code servers give when Factory's `cloudSyncDisabled` ban refuses shared folders. */
export const SHARED_FOLDERS_COMPLIANCE_DISABLED_CODE =
  'shared_folders_compliance_disabled';

/** Factory-controlled bans; cloudSyncDisabled covers both session and wiki content. */
export const COMPLIANCE_CAPABILITIES = [
  'cloudSyncDisabled',
  'managedInferenceDisabled',
  'managedComputersDisabled',
  'byomComputersDisabled',
] as const;

/**
 * Largest page the organization members endpoint will serve. Callers that need
 * the whole org in one response (member pickers, which would otherwise
 * silently truncate to the first page) request exactly this.
 */
export const MAX_MEMBERS_PAGE_SIZE = 10_000;

export const MEMBERSHIP_ROLES = [
  WorkosMembershipRole.User,
  WorkosMembershipRole.Manager,
  WorkosMembershipRole.Owner,
] as const;

export const MEMBERSHIP_ROLE_LABELS: Record<WorkosMembershipRole, string> = {
  [WorkosMembershipRole.User]: 'User',
  [WorkosMembershipRole.Manager]: 'Manager',
  [WorkosMembershipRole.Owner]: 'Owner',
};

export const MEMBERSHIP_ROLE_ORDER: Record<WorkosMembershipRole, number> = {
  [WorkosMembershipRole.User]: 0,
  [WorkosMembershipRole.Manager]: 1,
  [WorkosMembershipRole.Owner]: 2,
};

/**
 * Canonical list of Factory-internal organization ids, matching the
 * audience split the platform reliability KPIs use in the warehouse.
 * Telemetry classification only, never authorization. Consumers classify
 * through `getFactoryOrgAudience` in `@factory/utils/automations`; the CLI
 * bug-report classifier maintains a copy pending migration to this const.
 */
export const FACTORY_INTERNAL_ORG_IDS: ReadonlySet<string> = new Set([
  '8Gwsui069uJX17GEIpGM', // The San Francisco AI Factory (prod)
  'DV3RVnVCCkmDa8MfLgky', // Factory SE demo (prod)
  'Mh4w1YIyEvZ3FHQ5WeKn', // Factory (dev tier)
]);

/**
 * Factory's own organizations, without the SE demo org. Only these get the
 * Modal sandboxes that run GPU and large evaluation tasks, mirroring
 * `require_modal_organization` in the verifiers runner.
 */
export const FACTORY_ORG_IDS: ReadonlySet<string> = new Set([
  '8Gwsui069uJX17GEIpGM', // The San Francisco AI Factory (prod)
  'Mh4w1YIyEvZ3FHQ5WeKn', // Factory (dev tier)
]);

export const ONBOARDING_WORK_ROLES = [
  OnboardingWorkRole.Engineering,
  OnboardingWorkRole.Product,
  OnboardingWorkRole.Design,
  OnboardingWorkRole.Finance,
  OnboardingWorkRole.Marketing,
  OnboardingWorkRole.Sales,
  OnboardingWorkRole.Operations,
  OnboardingWorkRole.Founder,
  OnboardingWorkRole.SomethingElse,
] as const;

export const ONBOARDING_WORK_ROLE_LABELS: Record<OnboardingWorkRole, string> = {
  [OnboardingWorkRole.Engineering]: 'Engineering',
  [OnboardingWorkRole.Product]: 'Product',
  [OnboardingWorkRole.Design]: 'Design',
  [OnboardingWorkRole.Finance]: 'Finance',
  [OnboardingWorkRole.Marketing]: 'Marketing',
  [OnboardingWorkRole.Sales]: 'Sales',
  [OnboardingWorkRole.Operations]: 'Operations',
  [OnboardingWorkRole.Founder]: 'Founder',
  [OnboardingWorkRole.SomethingElse]: 'Something else',
};

export const NEW_ORG_NAME_PREFIX = 'NEW-ORGANIZATION';

/**
 * Firestore id prefix for ephemeral E2E test organizations (`e2e-org-<runId>`).
 * These org docs are throwaway, so connector tool-pack provisioning is skipped
 * for them to avoid leaking orphaned Merge packs that are never cleaned up.
 */
export const E2E_ORG_ID_PREFIX = 'e2e-org-';

export const DEFAULT_ORGANIZATION_TOOL_SETTINGS: ToolSettings = {
  browserToolsEnabled: false,
};
