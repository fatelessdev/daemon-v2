import { z } from 'zod';

import { WorkosMembershipRole } from '@factory/common/organization';

/**
 * Response shape of `GET /api/organization/members` as team staffing consumes
 * it. Models only the `PaginatedOrgMembers` fields needed to resolve a person
 * to an org user id (see `OrgUserRow`); unmodeled member fields are stripped
 * and `pagination` is ignored because the request asks for the full
 * `MAX_MEMBERS_PAGE_SIZE` page in one call.
 */
export const ListOrgMembersResponseSchema = z.object({
  members: z.array(
    z.object({
      id: z.string(),
      firstName: z.string().nullable(),
      lastName: z.string().nullable(),
      email: z.string(),
      role: z.nativeEnum(WorkosMembershipRole),
      kind: z.enum(['human', 'service']).optional(),
    })
  ),
});
