import { z } from 'zod';

const id = z
  .string()
  .min(1)
  .max(512)
  .regex(/^[^/]+$/);

/** Identity facts only. Never include cap configuration or usage counters. */
export const UsageLimitMetadataRequestSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('users'), userIds: z.array(id).max(200) }),
  z.object({ kind: z.literal('user-audit'), userId: id }),
  z.object({
    kind: z.literal('emails'),
    emails: z.array(z.string().min(1).max(512)).max(100),
  }),
  z.object({ kind: z.literal('groups'), groupIds: z.array(id).max(200) }),
  z.object({ kind: z.literal('group-write') }),
]);

export const UsageLimitMetadataResponseSchema = z.object({
  principals: z.array(
    z.object({
      requested: z.string(),
      userId: z.string(),
      email: z.string(),
      /** The agent profile's name, on the account an agent profile runs as. */
      name: z.string().optional(),
    })
  ),
  groups: z.array(
    z.object({ groupId: z.string(), name: z.string().nullable() })
  ),
});
