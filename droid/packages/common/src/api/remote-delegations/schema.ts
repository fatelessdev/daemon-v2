import { z } from 'zod';

import { CODE_CHANNEL_DIFF_MAX_BYTES } from './constants';
import { RemoteDelegationEventKind } from './enums';

/** Locally discovered display context, never a raw remote or checkout path. */
export const CodeChannelRepositorySchema = z.object({
  name: z.string().min(1).max(128),
  url: z.string().url().max(2048).optional(),
  branch: z.string().min(1).max(128).optional(),
});

/** Machine-local selection. The generation fences snapshots from old selections. */
export const CodeChannelDiffConfigSchema = z.object({
  configurationId: z.string().uuid(),
  channelId: z.string().min(1).max(128),
  repositoryPath: z.string().min(1).max(4096).optional(),
  baseBranch: z.string().min(1).max(255).optional(),
  repository: CodeChannelRepositorySchema.optional(),
});

export type CodeChannelDiffConfig = z.infer<typeof CodeChannelDiffConfigSchema>;

/** Complete patches only. Other statuses never carry file content. */
export const RemoteDelegationDiffEventSchema = z.object({
  kind: z.literal(RemoteDelegationEventKind.CodeChannelDiff),
  configurationId: z.string().uuid(),
  channelId: z.string().min(1).max(128),
  repository: CodeChannelRepositorySchema.optional(),
  snapshot: z.discriminatedUnion('status', [
    z.object({
      status: z.literal('ready'),
      content: z
        .string()
        .min(1)
        .max(CODE_CHANNEL_DIFF_MAX_BYTES)
        .refine(
          (value) =>
            new TextEncoder().encode(value).byteLength <=
            CODE_CHANNEL_DIFF_MAX_BYTES
        ),
      baseBranch: z.string().max(255),
      headBranch: z.string().max(255).optional(),
    }),
    z.object({
      status: z.enum([
        'empty',
        'unavailable',
        'incomplete',
        'stale',
        'blocked',
      ]),
    }),
  ]),
});

export type RemoteDelegationDiffEvent = z.infer<
  typeof RemoteDelegationDiffEventSchema
>;

export const RemoteDelegationDiffDeliverySchema = z.object({
  delivered: z.boolean(),
  retryAfterMs: z.number().finite().min(0).max(86_400_000).optional(),
});
