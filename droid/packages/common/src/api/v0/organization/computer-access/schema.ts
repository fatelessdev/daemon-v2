import { z } from 'zod';

// Response objects stay open so a newer server can add fields without
// breaking clients generated from the published spec.
const ComputerAccessPolicySchema = z
  .object({
    enabled: z
      .boolean()
      .describe(
        'Org-wide toggle. When true, every member is admitted and `allowedEmails` is ignored.'
      ),
    allowedEmails: z
      .array(z.string())
      .describe(
        'Members admitted while `enabled` is false, matched case-insensitively against their sign-in email. With `enabled` false and an empty list, nobody is admitted.'
      ),
  })
  .passthrough();

/**
 * The organization's stored OpenCompute and managed-computer access policies,
 * with defaults applied for unset values. This is the stored policy, not a
 * member's effective authorization: rollout gates, region, and compliance
 * restrictions can still deny access.
 */
export const ComputerAccessResponseSchema = z
  .object({
    openCompute: ComputerAccessPolicySchema.describe(
      'OpenCompute access (computers on customer-managed infrastructure). Unset defaults to disabled with an empty allowlist. The OpenCompute rollout is also required.'
    ),
    managedComputers: ComputerAccessPolicySchema.describe(
      'Factory-hosted managed computer access. Unset defaults to enabled. A compliance restriction that disables managed computers overrides these values.'
    ),
  })
  .passthrough();

const MAX_ALLOWLIST_CHANGE_EMAILS = 1000;

const AllowlistAddSchema = z
  .array(z.string().trim().email().max(320))
  .max(MAX_ALLOWLIST_CHANGE_EMAILS);

// Removals only match stored entries, which the web form and stored schema
// do not hold to `.email()`; any stored entry must stay removable.
const AllowlistRemoveSchema = z
  .array(z.string().trim().min(1).max(320))
  .max(MAX_ALLOWLIST_CHANGE_EMAILS);

const ComputerAccessPolicyPatchSchema = z.object({
  enabled: z
    .boolean()
    .optional()
    .describe(
      'Sets the org-wide toggle. Omit to leave it unchanged. Turning it off keeps the allowlist.'
    ),
  addAllowedEmails: AllowlistAddSchema.optional().describe(
    'Emails to add to the allowlist. Matching is case-insensitive; emails already present are ignored.'
  ),
  removeAllowedEmails: AllowlistRemoveSchema.optional().describe(
    'Emails to remove from the allowlist. Matching is case-insensitive; emails not present are ignored.'
  ),
});

/**
 * A delta update to the computer-access policies. Use it instead of a full
 * managed-settings save to change only these toggles and allowlists; omitted
 * sections and fields keep their stored values.
 */
export const UpdateComputerAccessRequestSchema = z.object({
  openCompute: ComputerAccessPolicyPatchSchema.optional().describe(
    'Changes to OpenCompute access. Requires the OpenCompute rollout for the organization.'
  ),
  managedComputers: ComputerAccessPolicyPatchSchema.optional().describe(
    'Changes to Factory-hosted managed computer access.'
  ),
});
