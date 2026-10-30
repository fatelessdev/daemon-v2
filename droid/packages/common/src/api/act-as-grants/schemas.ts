import { z } from 'zod';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

import { ACT_AS_GRANT_PREFIX } from './constants';
import { ActAsGrantScopeKind, SharedSessionGrantMode } from './enums';
import { DelegationSurface } from '../../integrations/delegations/enums';
import { ComputerProviderType } from '../v0/computers/enums';
import { ComputerIdentitySchema } from '../v0/computers/schemas';

/**
 * Mint request body. No fields today: the target service account is taken
 * from the path and the operator from the authenticated principal. Kept as a
 * strict empty object so future scoping fields (Phase-2 ACLs) slot in here.
 */
export const CreateActAsGrantRequestSchema = z.object({}).strict();

export const CreatedActAsGrantSchema = z
  .object({
    id: z.string().min(1),
    /** One-time presentation value `fdg-<id>-<secret>`, returned only on mint. */
    value: z.string().startsWith(ACT_AS_GRANT_PREFIX),
    fingerprint: z.string().min(1),
    /** Expiry as epoch milliseconds. */
    expiresAt: z.number().int().positive(),
  })
  .strict();

export const CreatedActAsGrantResponseSchema = z
  .object({
    grant: CreatedActAsGrantSchema,
  })
  .strict();

/**
 * Model settings the agent profile resolved for a new shared
 * session. Unknown values read as absent.
 */
const SharedSessionModelSettingsSchema = z.object({
  model: z.string().optional().catch(undefined),
  reasoningEffort: z.nativeEnum(ReasoningEffort).optional().catch(undefined),
});

/**
 * Limits an act-as grant to one shared session. A grant without a scope is a
 * full act-as grant (Manager+ only).
 */
export const ActAsGrantScopeSchema = z.object({
  kind: z.literal(ActAsGrantScopeKind.SharedSession),
  sessionId: z.string().min(1),
  mode: z.nativeEnum(SharedSessionGrantMode),
  /**
   * `create` grants only: the settings the daemon applies when the member
   * initializes the session, so the config, not the client, picks them.
   */
  sessionSettings: SharedSessionModelSettingsSchema.optional().catch(undefined),
  /**
   * `create` grants only: the delegation the daemon enrolls the session in,
   * so its status events settle the pool slot the session holds.
   */
  delegation: z
    .object({
      surface: z.nativeEnum(DelegationSurface),
      delegationId: z.string().min(1),
    })
    .optional()
    .catch(undefined),
});

/** Daemon-facing verify request; the daemon presents the grant it received. */
export const VerifyActAsGrantRequestSchema = z.object({
  grant: z.string().startsWith(ACT_AS_GRANT_PREFIX),
  /**
   * Set by the daemon's periodic re-verification of an already-connected
   * act-as session (vs. the initial connect). When true, the short connect
   * TTL is not treated as fatal: the grant's `expiresAt` is ignored while
   * revocation, SA-active, and operator-role checks still apply. This keeps
   * long-running sessions alive while preserving the revocation lever.
   */
  reverify: z.boolean().optional(),
  /**
   * Set only by a daemon that enforces shared-session scopes, and only for a
   * grant the client presented as `sharedSessionGrant`. The backend accepts a
   * scoped grant only with this flag and a full grant only without it, so
   * neither kind can stand in for the other on any daemon version.
   */
  sharedSessionScope: z.boolean().optional(),
});

export const VerifyActAsGrantResponseSchema = z.object({
  operatorUserId: z.string().min(1),
  serviceAccountId: z.string().min(1),
  /** Present only when the request set `sharedSessionScope`. */
  scope: ActAsGrantScopeSchema.optional(),
  /** Operator display name for message attribution. */
  operatorName: z.string().optional(),
});

/**
 * Body of POST /api/sessions/shared/grants: either attach to a session the
 * caller is already a member of, or reserve a new shared session. `join`
 * first adds a non-member to a session open to link joins. `skipWake` is
 * the client's report that it woke the session's computer within its warmup
 * window, so the attach reads the computer without resuming it again.
 */
export const CreateSharedSessionGrantRequestSchema = z.union([
  z.object({
    sessionId: z.string().uuid(),
    join: z.literal(true).optional(),
    skipWake: z.literal(true).optional(),
  }),
  z.object({ create: z.literal(true) }),
]);

/**
 * Read shape of a minted grant inside the shared-session response: unknown
 * keys are stripped and write-side refinements are left to the producer, so
 * an older client keeps parsing a newer backend's response.
 */
const SharedSessionGrantSchema = z.object({
  id: z.string(),
  value: z.string(),
  fingerprint: z.string(),
  expiresAt: z.number(),
});

/**
 * Session settings the agent profile resolved for a new shared
 * session; the client passes them when it initializes the session.
 */
export const SharedSessionSettingsSchema =
  SharedSessionModelSettingsSchema.extend({
    /** Org instructions to append to the first prompt, as delegations do. */
    customInstructions: z.string().optional().catch(undefined),
  });

export const CreatedSharedSessionGrantResponseSchema = z.object({
  grant: SharedSessionGrantSchema,
  /** The session the grant is scoped to (reserved, for `create`). */
  sessionId: z.string().min(1),
  /** The service-account computer that runs the session. */
  computerId: z.string().min(1),
  /**
   * Relay client URL for dialing the computer, carried so a member need not
   * read the service-account computer separately.
   */
  relayClientUrl: z.string().min(1).optional().catch(undefined),
  /** Provider of the computer; unknown values read as absent. */
  providerType: z.nativeEnum(ComputerProviderType).optional().catch(undefined),
  /**
   * The computer's published secure-channel identity, so the member can pin
   * the relay handshake without a separate computer read. Absent until the
   * daemon publishes one; unreadable values read as absent.
   */
  computerIdentity: ComputerIdentitySchema.optional().catch(undefined),
  /** Present only for `create`. */
  sessionSettings: SharedSessionSettingsSchema.optional().catch(undefined),
});
