import { z } from 'zod';

import { isPostgresText } from '../../../shared';

const pageQuery = {
  cursor: z.string().min(1).max(8192).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(25),
};

/** Request/cursor identifiers must be representable as PostgreSQL text. */
export const ComplianceExportIdInputSchema = z
  .string()
  .min(1)
  .max(2048)
  .refine(isPostgresText, 'Invalid export identifier');

/** Shared owner-filter bound; requests separately require valid identifiers. */
export const ComplianceExportOwnerFilterSchema = z.string().max(256);

export const ComplianceExportTimestampInputSchema = z
  .string()
  .max(40)
  .datetime({ offset: true })
  .refine((value) => !value.startsWith('0000-'), 'Invalid timestamp year')
  .refine((value) => {
    const offset = value.match(/[+-](\d{2}):?(\d{2})$/);
    return !offset || (Number(offset[1]) < 16 && Number(offset[2]) < 60);
  }, 'Timestamp offset exceeds the PostgreSQL range')
  .refine(
    (value) => !/\.\d{6}\d*[1-9]/.test(value),
    'Timestamp exceeds PostgreSQL microsecond precision'
  );

export const ComplianceSessionsQuerySchema = z.object({
  ...pageQuery,
  userId: ComplianceExportIdInputSchema.refine(
    (value) => ComplianceExportOwnerFilterSchema.safeParse(value).success
  ).optional(),
  updatedSince: ComplianceExportTimestampInputSchema.optional(),
  updatedBefore: ComplianceExportTimestampInputSchema.optional(),
});

export const ComplianceMessagesQuerySchema = z.object(pageQuery);

const attachmentSource = z.object({
  type: z.string(),
  mediaType: z.string(),
  data: z.string(),
  name: z.string().optional(),
  path: z.string().optional(),
  mime: z.string().optional(),
  parsedData: z.string().optional(),
});

const inlineContent = z.object({
  type: z.string(),
  text: z.string().optional(),
  source: attachmentSource.optional(),
  generated: z.boolean().optional(),
  unavailable: z.string().optional(),
});

const messageAuthor = z.object({
  userId: z.string(),
  name: z.string().optional(),
  source: z.string().optional(),
});

export const ComplianceContentBlockSchema = inlineContent.extend({
  id: z.string().optional(),
  name: z.string().optional(),
  namespace: z.string().optional(),
  input: z.record(z.unknown()).optional(),
  toolUseId: z.string().optional(),
  content: z.union([z.string(), z.array(inlineContent)]).optional(),
  isError: z.boolean().optional(),
  respondedBy: messageAuthor.optional(),
});

export const ComplianceMessageSchema = z.object({
  id: z.string(),
  role: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
  seq: z.number().optional(),
  parentId: z.string().optional(),
  userMessageSource: z.string().optional(),
  author: messageAuthor.optional(),
  sender: z
    .object({
      kind: z.string(),
      sessionId: z.string(),
      title: z.string().optional(),
    })
    .optional(),
  content: z.array(ComplianceContentBlockSchema),
  unavailable: z.string().optional(),
});

export const ComplianceSessionSchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  owner: z.object({
    id: z.string(),
    kind: z.string(),
    email: z.string().optional(),
    name: z.string().optional(),
  }),
  createdAt: z.string(),
  updatedAt: z.string(),
  revision: z.string(),
  title: z.string().optional(),
  parentSessionId: z.string().optional(),
  source: z
    .object({
      platform: z.string().optional(),
      automationId: z.string().optional(),
    })
    .optional(),
  contentAvailability: z.string(),
  artifacts: z.array(
    z.object({
      id: z.string(),
      url: z.string(),
      title: z.string().optional(),
      externalId: z.string().optional(),
      provider: z.string(),
      kind: z.string(),
      connector: z.string().optional(),
      fileRole: z.string().optional(),
      action: z.string(),
      source: z.string(),
      createdAt: z.string(),
      toolCallId: z.string().optional(),
    })
  ),
});

export const ComplianceSessionsResponseSchema = z.object({
  sessions: z.array(ComplianceSessionSchema),
  updatedBefore: z.string(),
  nextCursor: z.string().nullable(),
});

export const ComplianceMessagesResponseSchema = z.object({
  sessionId: z.string(),
  revision: z.string(),
  contentAvailability: z.string(),
  messages: z.array(ComplianceMessageSchema),
  nextCursor: z.string().nullable(),
});
