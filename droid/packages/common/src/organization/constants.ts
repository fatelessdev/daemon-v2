import {
  OveragePreferenceValue,
  SharedFolderRefusalMessageKey,
  WorkosMembershipRole,
} from './enums';
import { OnboardingWorkRole } from './onboarding/enums';

import type { ToolSettings } from './types';

/**
 * Email domains excluded from organization-level deduplication checks.
 * These are either public email providers (gmail.com) or internal domains (factory.ai).
 */
export const EXCLUDED_EMAIL_DOMAINS = ['gmail.com', 'factory.ai'];

/**
 * Cookie on .factory.ai that carries first-touch attribution to app.factory.ai.
 * Set by the marketing site and by the desktop download route; read by the web app.
 */
export const ATTRIBUTION_COOKIE_NAME = 'factory_attribution';

/** UTM query params kept for attribution. */
export const ATTRIBUTION_UTM_PARAMS = [
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
] as const;

/** Ad click ID and pixel query params kept for attribution. */
export const ATTRIBUTION_CLICK_ID_PARAMS = [
  'gclid',
  'fbclid',
  'msclkid',
  'ttclid',
  'gbraid',
  'wbraid',
  'fbc',
  'fbp',
  'ttp',
  'rdt_cid',
  'li_fat_id',
  'twclid',
] as const;

/** Domain families a forwarded marketing landing URL must belong to. */
export const FACTORY_MARKETING_DOMAINS = ['factory.ai', 'factory.com'];

/** Minimum search length before organization members filtering is applied. */
export const MIN_MEMBERS_SEARCH_LENGTH = 3;

export const DEFAULT_OVERAGE_PREFERENCE = OveragePreferenceValue.DroidCore;

/** The error code servers give when the organization's own settings turn shared folders off. */
export const SHARED_FOLDERS_DISABLED_CODE = 'shared_folders_disabled';

/** The error code servers give when Factory's `cloudSyncDisabled` ban refuses shared folders. */
export const SHARED_FOLDERS_COMPLIANCE_DISABLED_CODE =
  'shared_folders_compliance_disabled';

/**
 * English source texts; web and desktop render them through `t()` keyed by
 * {@link SharedFolderRefusalMessageKey}.
 * @public
 */
export const SHARED_FOLDER_REFUSAL_MESSAGES: Record<
  SharedFolderRefusalMessageKey,
  string
> = {
  [SharedFolderRefusalMessageKey.OneMachine]:
    "Your organization keeps shared folders off Factory's servers, so every agent in this workstream runs on one machine.",
  [SharedFolderRefusalMessageKey.NoSharedWorkstreams]:
    "Your organization keeps shared folders off Factory's servers, so workstreams can't be shared.",
  [SharedFolderRefusalMessageKey.OneMachineTarget]:
    'This workstream runs on one machine. Start the agent without a target.',
};

/** Factory-controlled bans; cloudSyncDisabled covers both session and wiki content. */
export const COMPLIANCE_CAPABILITIES = [
  'cloudSyncDisabled',
  'managedInferenceDisabled',
  'managedComputersDisabled',
  'byomComputersDisabled',
  'otherUserUsageDisabled',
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

/** Human roles eligible for Factory Brain and Organization Home. */
export const ORGANIZATION_BRAIN_HOME_ROLES: ReadonlySet<WorkosMembershipRole> =
  new Set([WorkosMembershipRole.Owner]);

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
 * `require_factory_organization` in the verifiers runner.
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
 * Longest organization name the rename endpoints accept. Kept above the
 * creation cap so names set before that cap existed stay saveable.
 */
export const ORGANIZATION_NAME_MAX_LENGTH = 100;

/** Longest name `POST /api/organization/create` accepts for a self-serve org. */
export const ORGANIZATION_CREATE_NAME_MAX_LENGTH = 64;

/**
 * Firestore id prefix for ephemeral E2E test organizations (`e2e-org-<runId>`).
 * These org docs are throwaway, so connector tool-pack provisioning is skipped
 * for them to avoid leaking orphaned Merge packs that are never cleaned up.
 */
export const E2E_ORG_ID_PREFIX = 'e2e-org-';

export const DEFAULT_ORGANIZATION_TOOL_SETTINGS: ToolSettings = {
  browserToolsEnabled: false,
};
