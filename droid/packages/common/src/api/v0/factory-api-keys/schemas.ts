import { z } from 'zod';

import { wireRole } from '@factory/droid-sdk-core/protocol/shared';

/**
 * Metadata every v0 Factory API key item shares, across its list surfaces
 * (service-account keys, the organization human-key inventory). This is the
 * one canonical owner of those fields: a metadata field added here propagates
 * to every v0 key item instead of drifting between per-surface copies, and
 * each surface keeps only its own extra fields (creator, owner `userId`,
 * `purpose`) beside these.
 */
export const FactoryApiKeyMetadataV0Schema = wireRole(
  z.object({
    id: z.string().min(1).describe('API key ID'),
    name: z.string().min(1).describe('Human-readable name for the key'),
    fingerprint: z
      .string()
      .min(1)
      .describe('Non-reversible suffix for display'),
    createdAt: z
      .number()
      .describe('Unix epoch milliseconds when the key was created'),
    expiresAt: z
      .number()
      .optional()
      .describe('Unix epoch milliseconds when the key expires, if set'),
    isRevoked: z.boolean().describe('Whether the key has been revoked'),
    revokedAt: z
      .number()
      .optional()
      .describe('Unix epoch milliseconds when the key was revoked, if revoked'),
    lastAuthenticatedAt: z
      .number()
      .optional()
      .describe(
        "Unix epoch milliseconds of the most recent observed successful validation of this key's credential. Absent on keys never observed since tracking began: absent means unknown, not never used."
      ),
    createdWithAuthTracking: z
      .boolean()
      .optional()
      .describe(
        'Creation-context marker: true only when this key was minted by a tracking-enabled backend on a selected personal or service-account path. Absent on legacy rows and keys with unknown history - it is creation context, not tracking capability.'
      ),
  }),
  'read'
);
