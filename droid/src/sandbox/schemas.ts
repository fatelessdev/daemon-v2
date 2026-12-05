import { z } from 'zod';

import { PremAuthSnapshotSchema } from '@factory/runtime/auth';

export const WholeProcessCredentialResponseSchema = z.object({
  ok: z.boolean(),
  accessToken: z.string().nullable(),
  activeOrganizationId: z.string().nullable(),
  prem: PremAuthSnapshotSchema.optional(),
  /** The supervisor failed to resolve a token; the child is not signed out. */
  transientFailure: z.boolean().optional().catch(undefined),
});

/** The `wxc-exec --probe` fields Droid reads; unknown fields are ignored. */
export const MxcProbeOutputSchema = z.object({
  tier: z.string().optional(),
  needsDaclAugmentation: z.boolean().optional(),
  warnings: z.array(z.string()).optional(),
  error: z.string().optional(),
  probes: z
    .object({
      baseContainerSupportsDenyPaths: z.boolean().optional(),
      baseContainerSupportsIngressHostLoopbackAllow: z.boolean().optional(),
      baseContainerSupportsIdentitylessLoopbackProxy: z.boolean().optional(),
      uiCapabilities: z
        .object({
          canBlockClipboardRead: z.boolean().optional(),
          canBlockClipboardWrite: z.boolean().optional(),
          canBlockInputInjection: z.boolean().optional(),
        })
        .optional(),
    })
    .optional(),
});
