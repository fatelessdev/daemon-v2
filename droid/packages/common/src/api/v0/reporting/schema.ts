import { z } from 'zod';

import {
  ComplianceExportTimestampInputSchema,
  ComplianceSessionsQuerySchema,
} from '../compliance/schemas';
import { SESSION_METADATA_MAX_PAGE_SIZE } from './constants';

function timestampMicroseconds(value: string): bigint | undefined {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds)) return undefined;
  const fraction = value.match(/\.(\d+)(?:Z|[+-]\d{2}:?\d{2})$/)?.[1] ?? '';
  return (
    BigInt(milliseconds) * BigInt(1000) +
    BigInt(fraction.padEnd(6, '0').slice(3, 6))
  );
}

export const SessionMetadataQuerySchema = z
  .object({
    limit: z.coerce
      .number()
      .int()
      .min(1)
      .max(SESSION_METADATA_MAX_PAGE_SIZE)
      .default(SESSION_METADATA_MAX_PAGE_SIZE),
    cursor: ComplianceSessionsQuerySchema.shape.cursor,
    userId: ComplianceSessionsQuerySchema.shape.userId,
    updatedSince: ComplianceExportTimestampInputSchema.optional(),
    updatedBefore: ComplianceExportTimestampInputSchema.optional(),
  })
  .superRefine((query, context) => {
    const lower = query.updatedSince
      ? timestampMicroseconds(query.updatedSince)
      : undefined;
    const upper = query.updatedBefore
      ? timestampMicroseconds(query.updatedBefore)
      : undefined;
    if (upper !== undefined && upper > BigInt(Date.now()) * BigInt(1000)) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['updatedBefore'],
        message: 'The reporting window cannot end in the future.',
      });
    }
    if (lower !== undefined && upper !== undefined && lower > upper) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['updatedSince'],
        message: 'The reporting lower bound exceeds the upper bound.',
      });
    }
  });

/** Exact security-relevant filters, derived from the request schema. */
export const { options: SESSION_METADATA_QUERY_KEYS } =
  SessionMetadataQuerySchema.innerType().keyof();

/** Validate raw singleton authority filters before any query-object conversion. */
export const SessionMetadataRawQuerySchema = z
  .instanceof(URLSearchParams)
  .superRefine((query, context) => {
    const allowed = new Set<string>(SESSION_METADATA_QUERY_KEYS);
    for (const key of query.keys()) {
      if (!allowed.has(key) || query.getAll(key).length !== 1) {
        context.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['query'],
          message: 'Unknown or repeated reporting query parameter.',
        });
      }
    }
  })
  .transform((query) => Object.fromEntries(query))
  .pipe(SessionMetadataQuerySchema);

/** Tolerant peer response; producers explicitly project the approved fields. */
export const SessionMetadataSchema = z.object({
  id: z.string(),
  organizationId: z.string(),
  owner: z.object({ id: z.string(), kind: z.string() }),
  createdAt: z.string(),
  updatedAt: z.string(),
  revision: z.string(),
  status: z.string().optional(),
  isSubagent: z.boolean().nullable(),
  factoryCredits: z.number().optional(),
});

export const SessionMetadataResponseSchema = z.object({
  sessions: z.array(SessionMetadataSchema),
  updatedBefore: z.string(),
  nextCursor: z.string().nullable(),
});
