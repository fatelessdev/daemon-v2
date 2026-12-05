import { IntegrationType } from '../../integrations/enums';

export const SERVICE_ACCOUNT_NOT_FOUND_MESSAGE = 'Service account not found';

export const SERVICE_ACCOUNT_ID_PREFIX = 'sa_';

export const SERVICE_ACCOUNTS_REQUIRE_ENTERPRISE_MESSAGE =
  'Service accounts require an enterprise plan';

export const REMOTE_DELEGATIONS_REQUIRE_PAID_PLAN_MESSAGE =
  'Delegations requires a paid plan';

/**
 * Query param that, set to `true`, keeps the accounts custom agent profiles
 * run as in a service account list. Lists leave them out by default once
 * custom agent profiles roll out; reads by id always return them.
 */
export const SERVICE_ACCOUNTS_INCLUDE_AGENT_PROFILE_OWNED_PARAM =
  'includeAgentProfileOwned';

/**
 * Domain used for synthetic service-account emails
 * (`${name}@factory`). These are stable, human-readable per-principal
 * identifiers — never real mailboxes. Shared between backend synthesis
 * (`synthesizeUserFromServiceAccount`) and email-validation schemas that
 * must accept the dotless `@factory` domain alongside standard emails.
 */
export const SERVICE_ACCOUNT_EMAIL_DOMAIN = 'factory';

/**
 * Service-account names are used directly as the local-part of the
 * synthesized analytics email `${name}@factory` (see
 * `synthesizeUserFromServiceAccount`). Constrain to RFC 5321 dot-atom
 * shape: 1-64 chars total, alphanumeric + `_` + `-`, optional
 * single-dot-separated segments, no leading/trailing/consecutive dots.
 *
 * Enforced in two places that must stay in lock-step:
 * - `CreateServiceAccountRequestSchema.name` (route-layer Zod)
 * - `createServiceAccountConfig` (model-layer guard)
 */
export const SERVICE_ACCOUNT_NAME_PATTERN =
  /^(?=.{1,64}$)[a-zA-Z0-9_-]+(?:\.[a-zA-Z0-9_-]+)*$/;

export const SERVICE_ACCOUNT_NAME_RULE_MESSAGE =
  'Service account name must be 1-64 characters of letters, digits, underscores, or hyphens, optionally separated by single dots (no leading, trailing, or consecutive dots).';

/**
 * Per-SA cap on API keys. Keep the blast radius small while the feature
 * stabilizes. Enforced in the SA api-keys POST handler.
 */
export const MAX_API_KEYS_PER_SERVICE_ACCOUNT = 10;

/** Owners one service account or agent profile can list. */
export const OWNER_USER_IDS_MAX = 50;

/** Longest user id an owners list can name. */
export const OWNER_USER_ID_MAX_LENGTH = 128;

/**
 * Public `code` on the 403 for a write refused because the service account
 * or agent profile is locked and the caller is neither an owner nor an
 * Admin, so clients can say so instead of showing a generic error.
 */
export const RESOURCE_LOCKED_ERROR_CODE = 'resource_locked';

/**
 * SCM integrations that support a credential owned by a service account. A
 * GitHub.com credential replaces the organization's App installation token
 * for that account, limiting it to the repositories the token can reach.
 */
export const SERVICE_ACCOUNT_GIT_CREDENTIAL_INTEGRATIONS = [
  IntegrationType.GITHUB,
  IntegrationType.GITLAB,
  IntegrationType.GITLAB_SH,
  IntegrationType.BITBUCKET,
  IntegrationType.BITBUCKET_DC,
  IntegrationType.AZURE_DEVOPS,
  IntegrationType.AZURE_DEVOPS_SERVER,
] as const;
