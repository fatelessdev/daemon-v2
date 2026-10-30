import { z } from 'zod';

/**
 * Persisted last-known org update policy (~/.factory/update-policy.json):
 * the org's most recent authoritative `disableAutoUpdate` decision, kept so
 * the policy survives auth-state changes. Written by
 * `persistLastKnownUpdatePolicy`, read by `readLastKnownUpdatePolicy`.
 */
export const UpdatePolicySnapshotSchema = z.object({
  disableAutoUpdate: z.boolean().optional(),
});
