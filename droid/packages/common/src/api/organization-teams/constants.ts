/** Base path for the organization teams API (org-scoped, Firestore-backed). */
const ORGANIZATION_TEAMS_API_BASE = '/api/v1/organization/teams';

/**
 * Team collection endpoint.
 * - `GET` lists teams for the active org (optional `parentTeamId` filter).
 * - `POST` creates a team.
 */
export const ORGANIZATION_TEAMS_ENDPOINT = ORGANIZATION_TEAMS_API_BASE;

/**
 * Team-membership endpoint.
 * - `GET` lists memberships for the active org (optional `teamId` filter).
 * - `PUT` applies an add/remove diff for a single team.
 *
 * Members reference org users directly (org membership lives in Firestore
 * `userProfiles`), so there is no separate member-mirror to seed first.
 */
export const ORGANIZATION_TEAM_MEMBERS_ENDPOINT =
  '/api/v1/organization/team-members';

/** Base path for the team ↔ service-account link admin API (Manager+). */
const ORGANIZATION_TEAM_SERVICE_ACCOUNTS_API_BASE =
  '/api/v1/organization/team-service-accounts';

/**
 * List / add / remove links between a team and a service account. Reads accept
 * either a `teamId` (links for that team) or a `serviceAccountId` (links for
 * that SA); writes carry both ids in the body.
 */
export const ORGANIZATION_TEAM_SERVICE_ACCOUNTS_ENDPOINT =
  ORGANIZATION_TEAM_SERVICE_ACCOUNTS_API_BASE;

/**
 * List the teams a given service account is linked to, annotated with whether
 * the calling user is a member of each. Backs the team-owned workstream
 * creation flow, where a user may only create for teams they belong to.
 */
