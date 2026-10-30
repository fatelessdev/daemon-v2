import { z } from 'zod';

/**
 * Organization teams: a Factory-wide team model (org chart, membership, and
 * team ↔ service-account links). Currently surfaced/managed under the Software
 * Factory UI, but the model itself is agnostic to Software Factory. Persisted
 * in Firestore behind the `/api/v1/organization/*` REST routes.
 */

const TeamIdSchema = z.string().trim().min(1).max(128);
const UserIdSchema = z.string().trim().min(1).max(128);
const ServiceAccountIdSchema = z.string().trim().min(1).max(128);
const RoleSchema = z.string().trim().min(1).max(64);

const nonEmptyUpdate = (data: object) => Object.keys(data).length > 0;
const UPDATE_REFINE = { message: 'At least one field must be provided' };

// ── Team read/write shapes ──────────────────────────────────────────────────

export const OrganizationTeamSchema = z.object({
  id: z.string(),
  name: z.string(),
  parentTeamId: z.string().nullable(),
  leadId: z.string().nullable(),
  emoji: z.string().nullable(),
  color: z.string().nullable(),
  // The two fields below are optional on the wire (not required-nullable like
  // the fields above) so a client that ships ahead of the backend can still
  // parse team rows that predate them.
  /** Display icon: a core-ui icon registry name (e.g. `users`). */
  icon: z.string().nullable().optional(),
  /**
   * Public URL of the team's published Conjure dashboard site
   * (`https://sf-team-<team-id>.conjure.factory.ai`). Unset until the first
   * `droid sf team-dashboard-publish` succeeds.
   */
  dashboardUrl: z.string().nullable().optional(),
});

export const OrganizationTeamCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    parentTeamId: TeamIdSchema.optional(),
    leadId: UserIdSchema.optional(),
    emoji: z.string().trim().min(1).max(16).optional(),
    color: z.string().trim().min(1).max(32).optional(),
    icon: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export const OrganizationTeamUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    parentTeamId: TeamIdSchema.nullable().optional(),
    leadId: UserIdSchema.nullable().optional(),
    emoji: z.string().trim().min(1).max(16).nullable().optional(),
    color: z.string().trim().min(1).max(32).nullable().optional(),
    icon: z.string().trim().min(1).max(64).nullable().optional(),
    dashboardUrl: z.string().trim().url().max(500).nullable().optional(),
  })
  .strict()
  .refine(nonEmptyUpdate, UPDATE_REFINE);

/**
 * A team-membership edge. Membership lives in Firestore; this shape is the
 * read model returned by the teams REST API and consumed by the org chart.
 */
export const OrganizationTeamMemberSchema = z.object({
  teamId: z.string(),
  userId: z.string(),
  role: z.string(),
});

// The create/update request bodies are the team schemas above; `index.ts`
// re-exports them under REST-contract names (`CreateTeamRequestSchema` /
// `UpdateTeamRequestSchema`) for the routes and the store client.

// ── Teams ──────────────────────────────────────────────────────────────────

/** List query: optionally narrow to direct sub-teams of `parentTeamId`. */
export const ListTeamsQuerySchema = z
  .object({ parentTeamId: TeamIdSchema.optional() })
  .strict();

export const ListTeamsResponseSchema = z
  .object({ teams: z.array(OrganizationTeamSchema) })
  .strict();

export const GetTeamResponseSchema = z
  .object({ team: OrganizationTeamSchema })
  .strict();

export const CreateTeamResponseSchema = z
  .object({ team: OrganizationTeamSchema })
  .strict();

export const UpdateTeamResponseSchema = z
  .object({ team: OrganizationTeamSchema })
  .strict();

export const DeleteTeamResponseSchema = z
  .object({ team: OrganizationTeamSchema })
  .strict();

// ── Team members ─────────────────────────────────────────────────────────

/** List query: optionally narrow to a single team's memberships. */
export const ListTeamMembersQuerySchema = z
  .object({ teamId: TeamIdSchema.optional() })
  .strict();

export const ListTeamMembersResponseSchema = z
  .object({ teamMembers: z.array(OrganizationTeamMemberSchema) })
  .strict();

/** One member to add to a team. `userId` references an org user directly. */
export const TeamMemberAddSchema = z
  .object({ userId: UserIdSchema, role: RoleSchema.optional() })
  .strict();

/**
 * Apply an add/remove diff to a team's membership. Adds upsert the member
 * (idempotent role update); removes drop by user id.
 */
export const UpdateTeamMembersRequestSchema = z
  .object({
    teamId: TeamIdSchema,
    add: z.array(TeamMemberAddSchema).max(500),
    remove: z.array(UserIdSchema).max(500),
  })
  .strict();

export const UpdateTeamMembersResponseSchema = z
  .object({ teamMembers: z.array(OrganizationTeamMemberSchema) })
  .strict();

// ── Team ↔ service-account links ─────────────────────────────────────────

/** A single team ↔ service-account link edge as returned by the API. */
export const TeamServiceAccountLinkSchema = z
  .object({
    teamId: z.string(),
    serviceAccountId: z.string(),
    role: z.string(),
  })
  .strict();

/**
 * Read query: narrow by team (links for that team) or by service account
 * (links for that SA). Exactly one is required so the query is always bounded.
 */
export const ListTeamServiceAccountsQuerySchema = z
  .object({
    teamId: TeamIdSchema.optional(),
    serviceAccountId: ServiceAccountIdSchema.optional(),
  })
  .strict()
  .refine((q) => Boolean(q.teamId) !== Boolean(q.serviceAccountId), {
    message: 'Provide exactly one of teamId or serviceAccountId',
  });

export const ListTeamServiceAccountsResponseSchema = z
  .object({
    links: z.array(TeamServiceAccountLinkSchema),
  })
  .strict();

export const AddTeamServiceAccountRequestSchema = z
  .object({
    teamId: TeamIdSchema,
    serviceAccountId: ServiceAccountIdSchema,
    role: RoleSchema.optional(),
  })
  .strict();

export const AddTeamServiceAccountResponseSchema = z
  .object({
    link: TeamServiceAccountLinkSchema,
  })
  .strict();

export const RemoveTeamServiceAccountRequestSchema = z
  .object({
    teamId: TeamIdSchema,
    serviceAccountId: ServiceAccountIdSchema,
  })
  .strict();

export const RemoveTeamServiceAccountResponseSchema = z
  .object({
    /** False when no link matched (already removed or wrong org). */
    removed: z.boolean(),
  })
  .strict();
