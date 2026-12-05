import { z } from 'zod';

/** Upper bound on one lookup, above any owner or access list a save can name. */
const PREM_ACTIVE_MEMBERS_MAX = 500;

/** Which of these ids name active human members of the caller's organization. */
export const PremActiveMembersRequestSchema = z.object({
  userIds: z
    .array(z.string().trim().min(1).max(256))
    .min(1)
    .max(PREM_ACTIVE_MEMBERS_MAX),
});

/** The requested ids that name active members, in no particular order. */
export const PremActiveMembersResponseSchema = z.object({
  activeUserIds: z.array(z.string()),
});
