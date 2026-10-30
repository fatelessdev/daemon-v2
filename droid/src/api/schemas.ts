import { z } from 'zod';

import { ExperimentCreatorInputsSchema } from '@factory/common/api/v0/experiments';

// Only the fields creator lookup reads; the members endpoint returns more.
export const CreatorLookupMemberSchema = z.object({
  id: z.string(),
  email: z.string(),
  firstName: z.string().nullable(),
  lastName: z.string().nullable(),
});

// Members are validated one by one, so one malformed entry cannot fail the page.
export const CreatorLookupResponseSchema = z.object({
  members: z.array(z.unknown()),
  pagination: z.object({
    hasMore: z.boolean(),
    nextCursor: z.string().nullable().optional(),
  }),
});

// Parsed as an object so each validation error path starts with `creators`.
export const ExperimentSearchCreatorsSchema = z.object({
  creators: ExperimentCreatorInputsSchema,
});
