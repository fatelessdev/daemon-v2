import { z } from 'zod';

import { SessionTagSchema } from '@factory/droid-sdk-core/protocol/session';

import { DroidExecutionStatus } from '../../session/enums';
import { PrincipalKindSchema } from '../service-accounts/schemas';

/** Service-only existence facts, not a caller's readable session list. */
export const PremSessionExistenceReadRequestSchema = z.object({
  organizationId: z.string().min(1).max(256),
  sessionIds: z
    .array(z.string().uuid())
    .max(1000)
    .transform((ids) => [...new Set(ids.map((id) => id.toLowerCase()))]),
});
export const PremSessionExistenceReadResponseSchema = z.object({
  sessionIds: z.array(
    z
      .string()
      .uuid()
      .transform((id) => id.toLowerCase())
  ),
});

/** Global attests a current execution binding; this scope never grants org-wide access. */
const backgroundSessionScope = z.object({
  organizationId: z.string().min(1).max(256),
  principalId: z.string().min(1).max(256),
  principalKind: PrincipalKindSchema,
});

export const PremSessionBackgroundReadRequestSchema = z.object({
  scope: backgroundSessionScope,
});
export const PremSessionMessagePresenceRequestSchema =
  PremSessionBackgroundReadRequestSchema.extend({
    messageId: z.string().min(1).max(1024),
  });
export const PremSessionCompletionRequestSchema =
  PremSessionBackgroundReadRequestSchema.extend({
    since: z.number().finite().nonnegative(),
  });

/** Unknown statuses are unavailable to an older orchestration reader, never stopped. */
const PremSessionBackgroundMetadataSchema = z.object({
  id: z.string(),
  owner: z.string(),
  ownerPrincipalKind: z.string(),
  computerId: z.string().nullable().optional(),
  callingSessionId: z.string().nullable().optional(),
  droidStatus: z
    .nativeEnum(DroidExecutionStatus)
    .nullable()
    .optional()
    .catch(undefined),
  archivedAt: z.string().nullable().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  // Preserve canonical metadata without the tag writer's name-length policy.
  tags: z
    .array(SessionTagSchema.extend({ name: z.string() }).passthrough())
    .optional(),
});
export const PremSessionBackgroundMetadataResponseSchema = z.object({
  result: PremSessionBackgroundMetadataSchema.nullable(),
});
export const PremSessionMessagePresenceResponseSchema = z.object({
  result: z.object({ exists: z.boolean() }).nullable(),
});
export const PremSessionCompletionResponseSchema = z.object({
  result: z.object({ completed: z.boolean() }).nullable(),
});
/** Preserve future message/block fields without requiring an old reader to know new enum variants. */
const PremSessionTranscriptMessageSchema = z
  .object({
    id: z.string(),
    role: z.string(),
    content: z.array(z.object({ type: z.string() }).passthrough()),
    createdAt: z.number(),
    updatedAt: z.number(),
    seq: z.number().optional(),
  })
  .passthrough();
export const PremSessionTranscriptResponseSchema = z.object({
  result: z
    .object({ messages: z.array(PremSessionTranscriptMessageSchema) })
    .nullable(),
});
