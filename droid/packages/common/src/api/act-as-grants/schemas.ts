import { z } from 'zod';

import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import { filterInvalidArrayEntries } from '@factory/droid-sdk-core/protocol/shared';

import { DelegationSurface } from '../../integrations/delegations/enums';
import { ReportedSessionMemberRoleSchema } from '../../session/schema';
import { ComputerProviderType } from '../v0/computers/enums';
import { ComputerIdentitySchema } from '../v0/computers/schemas';
import { ACT_AS_GRANT_PREFIX } from './constants';
import { ActAsGrantScopeKind, SharedSessionGrantMode } from './enums';

/**
 * Mint request body. No fields today: the target service account is taken
 * from the path and the operator from the authenticated principal. Kept as a
 * strict empty object so future scoping fields (Phase-2 ACLs) slot in here.
 */
export const CreateActAsGrantRequestSchema = z.object({}).strict();

const CreatedActAsGrantSchema = z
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
 * Model settings a new shared session runs with for its creator: the
 * creator's delegation default when org policy allows it, else the agent
 * profile's. Absent means the daemon default; unknown values read as absent.
 */
export const SharedSessionModelSettingsSchema = z.object({
  model: z.string().optional().catch(undefined),
  reasoningEffort: z.nativeEnum(ReasoningEffort).optional().catch(undefined),
});

/**
 * Response of GET /api/sessions/shared/session-settings: what a new shared
 * session the caller creates on an agent profile runs with and starts from.
 */
export const SharedSessionCreateSettingsResponseSchema =
  SharedSessionModelSettingsSchema.extend({
    /**
     * Repository identities (`getRepositoryIdentity` with clone suffix
     * aliases, the form a daemon reports a session's code repository in)
     * that every computer the profile runs on clones. Empty when none is
     * known; an older backend sends none, which reads as empty.
     */
    repositories: filterInvalidArrayEntries(z.string()).default([]),
    /**
     * Ids of the models the caller may pick for this session, the same set a
     * create admits. An older backend sends none, which leaves the picker
     * unfiltered.
     */
    availableModelIds: filterInvalidArrayEntries(z.string()).optional(),
    /**
     * The profile's custom instructions, which a workstream started as the
     * profile stores in its orchestrator before the caller can message it.
     * Absent when the profile sets none, and from older backends.
     */
    customInstructions: z.string().optional().catch(undefined),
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
  /**
   * `create` grants only: the Environment the session's computer was built
   * from, which the daemon tags the session with so clients can group it.
   */
  environmentId: z.string().min(1).optional().catch(undefined),
  /**
   * Whether the operator is an owner of the session (a person whose stored
   * member role is `creator`, not the service account it runs as), set at
   * every verify so a re-verify follows role changes. Only an owner may
   * change the model. Absent from older backends, which reads as allowed.
   */
  isOwner: z.boolean().optional().catch(false),
  /**
   * The operator's stored member role, set at every verify like `isOwner`
   * and never at mint. Absent from older backends, and when session storage
   * reported no role. A role this reader does not know reads as the least
   * privileged one.
   */
  role: ReportedSessionMemberRoleSchema.describe(
    "The operator's member role in the shared session, read at every verify. Absent when no role is reported. More values may be added; treat a value you do not know as `viewer`, the least privileged role."
  ),
});

/** Daemon-facing verify request; the daemon presents the grant it received. */
export const VerifyActAsGrantRequestSchema = z.object({
  grant: z
    .string()
    .startsWith(ACT_AS_GRANT_PREFIX)
    .describe('The act-as grant the client presented to the daemon.'),
  // Re-verification keeps long-running sessions alive past the short connect
  // TTL while revocation stays the live gate.
  reverify: z
    .boolean()
    .optional()
    .describe(
      'Defaults to false. Set to true only when re-verifying an already-connected act-as session: the short connect expiry of the grant is then not enforced, while revocation, service account, and operator checks still apply.'
    ),
  // Exact matching means neither grant kind can stand in for the other on any
  // daemon version.
  sharedSessionScope: z
    .boolean()
    .optional()
    .describe(
      'Defaults to false. Set to true only when the daemon enforces shared-session scopes and the client presented the grant as a shared-session grant. A shared-session grant is accepted only with true and a full grant only with false; a mismatch returns 403.'
    ),
  // Anything but true refuses a viewer, so a daemon that would let one drive
  // the session never gets a connection for one.
  enforcesMemberRoles: z
    .boolean()
    .optional()
    .describe(
      'Defaults to false. Set to true only when the daemon limits a shared-session connection by the member role in the returned scope, so that a `viewer` can only read. A shared-session grant whose operator is a viewer is verified only with true, and returns 403 with error code session_viewer_read_only otherwise.'
    ),
});

export const VerifyActAsGrantResponseSchema = z.object({
  operatorUserId: z.string().min(1),
  serviceAccountId: z.string().min(1),
  /** Present only when the request set `sharedSessionScope`. */
  scope: ActAsGrantScopeSchema.optional(),
  /** Operator display name for message attribution. */
  operatorName: z.string().optional(),
  /**
   * Attribution receipt for the operator acting for this service account.
   * Absent from older backends.
   */
  receipt: z.string().min(1).optional().catch(undefined),
});

/**
 * Query of GET /api/sessions/shared/session-settings beside
 * `agentProfileId`: the model pick a create would send, so the preview
 * resolves as that create does.
 */
export const SharedSessionSettingsQuerySchema = z.object({
  // Ids are opaque: a managed model's configured id may carry whitespace.
  model: z
    .string()
    .refine((id) => id.trim().length > 0)
    .optional(),
  reasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
});

/**
 * Body of POST /api/sessions/shared/grants: either attach to a session the
 * caller is already a member of, or reserve a new shared session. `join`
 * first adds a non-member to a session open to link joins. `skipWake` is
 * the client's report that it woke the session's computer within its warmup
 * window, so the attach reads the computer without resuming it again.
 * `agentProfileId` picks the org agent profile a new session runs on;
 * without it the org's default profile is used. An older backend ignores
 * the optional create fields.
 */
export const CreateSharedSessionGrantRequestSchema = z.union([
  z.object({
    sessionId: z.string().uuid(),
    join: z.literal(true).optional(),
    skipWake: z.literal(true).optional(),
  }),
  z.object({
    create: z.literal(true),
    agentProfileId: z.string().trim().min(1).optional(),
    /**
     * A reservation of the caller's whose session never started and that
     * this one replaces; its capacity is released first.
     */
    supersedesSessionId: z.string().uuid().optional(),
    /**
     * The id the client chose for the new session, so it can show the
     * session while the reservation runs. Refused when the id is already in
     * use; without it the backend picks one. An older backend ignores it and
     * returns its own id.
     */
    requestedSessionId: z.string().uuid().optional(),
    /**
     * The creator's own model pick, which outranks their defaults and the
     * agent profile's model. A model org policy does not admit is refused
     * with a 400; an effort the model does not support is dropped. An older
     * backend ignores both.
     */
    ...SharedSessionSettingsQuerySchema.shape,
  }),
]);

/**
 * Body of POST /api/sessions/shared/grants/release: a reservation of the
 * caller's whose session never started, to free its capacity now.
 */
export const ReleaseSharedSessionReservationRequestSchema = z.object({
  sessionId: z.string().uuid(),
});

/**
 * `released` is true when the backend attempted to free the slot; that cleanup
 * is best effort and can still fail. False when it did not try: not the
 * caller's, already started or released, its grants could not be revoked, or
 * its computer may be running it. The stale-allocation prune reclaims any slot
 * left held.
 */
export const ReleaseSharedSessionReservationResponseSchema = z.object({
  released: z.boolean(),
});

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
    /**
     * Instructions crediting the creator in the session's commits and pull
     * requests, appended with `customInstructions`. Absent when the creator
     * has no SCM identity, and from older backends.
     */
    attributionInstructions: z.string().optional().catch(undefined),
  });

/**
 * Body of POST /api/sessions/shared/moves, and the query parameters of GET
 * /api/sessions/shared/moves/plan: the caller's workstream, named by its
 * orchestrator, and the agent profile whose service account takes it over
 * in place.
 */
export const WorkstreamMoveRequestSchema = z.object({
  orchestratorSessionId: z.string().uuid(),
  agentProfileId: z.string().trim().min(1),
});

export const WorkstreamMoveSessionSchema = z.object({
  id: z.string().min(1),
  title: z.string().optional().catch(undefined),
  /** The machine the session runs on, which a client stops it through. */
  computerId: z.string().optional().catch(undefined),
  droidStatus: z.string().optional().catch(undefined),
  archived: z.boolean().optional().catch(undefined),
});

const WorkstreamMoveAutomationSchema = z.object({
  id: z.string().min(1),
  name: z.string().optional().catch(undefined),
});

/** What a move takes, from GET /api/sessions/shared/moves/plan. */
export const WorkstreamMovePlanSchema = z.object({
  /** The agent profile's service account, which will own what moves. */
  serviceAccountId: z.string().min(1),
  /** The machines that move with their sessions, the orchestrator's first. */
  computerIds: z.array(z.string().min(1)),
  /** The orchestrator, then its agents on the moving machines. */
  sessions: z.array(WorkstreamMoveSessionSchema),
  /** The caller's other sessions on the moving machines, which move too. */
  alsoMovingSessions: z.array(WorkstreamMoveSessionSchema),
  /** Agents on machines that cannot move: stopped, they stay the caller's. */
  leftBehindAgents: z.array(WorkstreamMoveSessionSchema),
  /** Automations that deliver into a moving session; they change owner too. */
  automations: z.array(WorkstreamMoveAutomationSchema),
});

/** The outcome of POST /api/sessions/shared/moves. */
export const WorkstreamMoveResultSchema = WorkstreamMovePlanSchema.extend({
  /**
   * Machines that kept the caller's identity because their swap failed.
   * Automations delivering into their sessions stay paused. Sending the
   * same request again retries what failed.
   */
  failedComputerIds: z.array(z.string().min(1)),
  /** Automations that could not change owner; they stay the caller's, paused. */
  failedAutomationIds: z.array(z.string().min(1)),
  /**
   * True when the agent profile's computers could not be added to the
   * orchestrator's machine list, so it cannot delegate to them yet. Sending
   * the same request again retries it. Absent otherwise, and from older
   * backends.
   */
  machineListFailed: z.boolean().optional().catch(undefined),
});

/**
 * From GET /api/sessions/shared/moves/pending: the caller's unfinished move
 * of the workstream, whose sessions already belong to the account. Sending
 * its request to POST /api/sessions/shared/moves finishes it.
 */
export const PendingWorkstreamMoveResponseSchema = z.object({
  pending: z
    .object({
      request: WorkstreamMoveRequestSchema,
      /** Without titles or names. */
      plan: WorkstreamMovePlanSchema,
    })
    .nullable(),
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
