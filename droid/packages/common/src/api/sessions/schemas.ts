import { z } from 'zod';

import {
  MISSION_V2_SESSION_TAG,
  MissionV2SessionTagPointerSchema,
  isMissionPointerConsistentWithSession,
} from '@factory/droid-sdk-core/protocol/session';
import {
  MAX_AGENT_MESSAGE_MENTIONS,
  MAX_MENTION_USER_ID_LENGTH,
  MessageReactionAction,
  MessageReactionEmojiSchema,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import { readableListSchema } from '@factory/droid-sdk-core/protocol/shared';

import { MESSAGE_ID_MAX_LENGTH } from '../../session/constants';
import { SessionPrivacyLevel } from '../../session/enums';
import {
  ReportedSessionMemberRoleSchema,
  StrictSessionLinkRoleSchema,
  StrictSessionMemberRoleSchema,
  TranscriptMessageIdSchema,
} from '../../session/schema';
import {
  MAX_SESSION_MESSAGE_MENTIONS,
  MAX_SHARED_SESSION_MEMBERS,
  SESSION_MENTION_EXCERPT_MAX_LENGTH,
} from './constants';
import { SessionFilterStatus, SessionTypeFilter } from './enums';

// Both Firestore Timestamp and PostgreSQL timestamptz can represent this range.
export const sessionMetadataTimestampSchema = z
  .number()
  .finite()
  .int()
  .nonnegative()
  .max(253_402_300_799_999);

/**
 * Content-free registration carries identifiers, visibility, UTC epoch-ms
 * timestamps and one mission pointer. Ownership always comes from auth.
 */
export const RegisterSessionMetadataRequestSchema = z
  .object({
    id: z.string().uuid(),
    computerId: z.string().min(1).max(128).optional(),
    callingSessionId: z.string().uuid().optional(),
    privacyLevel: z.nativeEnum(SessionPrivacyLevel).optional(),
    createdAt: sessionMetadataTimestampSchema,
    updatedAt: sessionMetadataTimestampSchema,
    tags: z
      .array(
        z
          .object({
            name: z.literal(MISSION_V2_SESSION_TAG),
            // Clients from before listeners were removed still send
            // `listenerId`; it is accepted and dropped so they keep registering.
            metadata: MissionV2SessionTagPointerSchema.extend({
              listenerId: z.string().min(1).optional(),
            })
              .strict()
              .transform(({ listenerId: _legacy, ...pointer }) => pointer),
          })
          .strict()
      )
      .length(1),
  })
  .strict()
  .refine((value) => value.callingSessionId !== value.id, {
    message: 'A session cannot call itself',
    path: ['callingSessionId'],
  })
  .refine((value) => value.updatedAt >= value.createdAt, {
    message: 'updatedAt must not precede createdAt',
    path: ['updatedAt'],
  })
  .refine(
    ({ id, callingSessionId, tags }) =>
      isMissionPointerConsistentWithSession({
        id,
        callingSessionId,
        pointer: tags[0]?.metadata,
      }),
    {
      message: 'Mission pointer must match the session and its caller',
      path: ['tags', 0, 'metadata', 'missionId'],
    }
  );

/** Registration and idempotent replays return the same acknowledgement. */
export const RegisterSessionMetadataResponseSchema = z
  .object({ success: z.literal(true) })
  .strict();

/** Body of PATCH /api/sessions/:sessionId/members/me; changes only the caller's membership. */
export const UpdateSessionMembershipRequestSchema = z.object({
  archived: z.boolean(),
});

/** Body of PATCH /api/sessions/:sessionId/surface-sync. */
export const UpdateSurfaceSyncRequestSchema = z.object({
  enabled: z.boolean(),
});

/**
 * Response of GET /api/sessions/:sessionId/shared/join: what a non-member
 * sees before joining a shared session from its link, or accepting a pending
 * invitation. Unknown values read as absent so an older client keeps parsing
 * a newer backend's response.
 */
export const SharedSessionJoinPreviewSchema = z.object({
  mode: z
    .enum(['link', 'invite', 'request_access'])
    .optional()
    .catch(undefined),
  title: z.string().optional().catch(undefined),
  /** Display name of the member whose link or invite the viewer opened. */
  inviterName: z.string().optional().catch(undefined),
  /** Role granted on acceptance (present in `invite` mode). */
  role: ReportedSessionMemberRoleSchema,
  /** Whether the target is a workstream (present in `invite`, `link`, and `request_access` modes). */
  isWorkstream: z.boolean().optional().catch(undefined),
  /** Whether the UI should display the invited role (present in `invite` mode). */
  showRole: z.boolean().optional().catch(undefined),
  /** Pending invitation generation displayed in `invite` mode. */
  generation: z.number().int().positive().optional().catch(undefined),
  /** ISO-8601 expiration timestamp for the pending invitation in `invite` mode. */
  expiresAt: z.string().optional().catch(undefined),
  /** Active member count of the session (present in `invite` mode when available). */
  memberCount: z.number().int().nonnegative().optional().catch(undefined),
  /** Whether the caller already has a pending access request (present in `request_access` mode). */
  hasPendingRequest: z.boolean().optional().catch(undefined),
  /** Whether the caller may request access (present in `request_access` mode). */
  canRequestAccess: z.boolean().optional().catch(undefined),
});

/**
 * One member of a shared session as GET /api/sessions/:sessionId/members
 * returns them. Unknown values read as absent so an older client keeps
 * parsing a newer backend's response.
 */
export const SharedSessionMemberSchema = z.object({
  userId: z.string(),
  /** Org display name; absent when the member has none on record. */
  name: z.string().optional().catch(undefined),
  /** Absent without a photo, or when the org hides member photos from the viewer. */
  photoUrl: z.string().optional().catch(undefined),
  /** Absent when the org hides member details from the viewer. */
  email: z.string().optional().catch(undefined),
  /**
   * The member's stored role. An older backend sends none; a role this
   * reader does not know reads as the least privileged one.
   */
  role: ReportedSessionMemberRoleSchema,
});

/**
 * One pending invitation returned by GET /api/sessions/:sessionId/members?includePending=true.
 */
const SharedSessionPendingInviteSchema = z.object({
  userId: z.string(),
  /** Org display name; absent when the invitee has none on record. */
  name: z.string().optional().catch(undefined),
  /** Absent without a photo, or when the org hides member photos from the viewer. */
  photoUrl: z.string().optional().catch(undefined),
  /** Absent when the org hides member details from the viewer. */
  email: z.string().optional().catch(undefined),
  role: ReportedSessionMemberRoleSchema,
  /** Current pending invitation generation for optimistic concurrency on cancel/role/resend. */
  generation: z.number().int().positive().optional().catch(undefined),
  /** ISO-8601 expiration timestamp for the pending invitation. */
  expiresAt: z.string().optional().catch(undefined),
  /** Server-computed: whether the current viewer can cancel or resend this invite. */
  canManage: z.boolean(),
  /** Server-computed: whether the current viewer can change this pending invite's role. */
  canChangeRole: z.boolean(),
});

/** Query of GET /api/sessions/:sessionId/members. */
export const SharedSessionMembersQuerySchema = z.object({
  /** How many members to return, earliest first. */
  limit: z.coerce
    .number()
    .int()
    .min(1)
    .max(MAX_SHARED_SESSION_MEMBERS)
    .default(MAX_SHARED_SESSION_MEMBERS),
  /** When `'true'`, also include active pending invitations in `pendingInvites`. */
  includePending: z
    .enum(['true', 'false'])
    .optional()
    .transform((value) => value === 'true'),
});

/**
 * Response of GET /api/sessions/:sessionId/members: the earliest active
 * members, up to the requested limit, and how many active members the
 * session is shared with. Pending invitations are included only when
 * requested via `includePending=true` and never counted in `total`.
 */
export const SharedSessionMembersResponseSchema = z.object({
  members: z.array(SharedSessionMemberSchema),
  /** Active members the session is shared with, those past the limit included. */
  total: z.number(),
  /**
   * What the session's link gives a person who joins through it: a role, or
   * `off` when people are only invited. Absent for a workstream, which has
   * no link role, and from an older backend. A value this reader does not
   * know reads as the least privileged role.
   */
  linkRole: StrictSessionLinkRoleSchema.optional().catch('viewer'),
  pendingInvites: readableListSchema(
    SharedSessionPendingInviteSchema
  ).optional(),
  pendingInvitesTotal: z.number().optional(),
  /** Pending access requests (returned only to owners when `includePending=true`). */
  pendingAccessRequests: readableListSchema(
    z.object({
      userId: z.string(),
      name: z.string().optional().catch(undefined),
      photoUrl: z.string().optional().catch(undefined),
      email: z.string().optional().catch(undefined),
      requestedAt: z.string(),
      generation: z.number().int().positive().optional().catch(undefined),
      expiresAt: z.string().optional().catch(undefined),
    })
  ).optional(),
  pendingAccessRequestsTotal: z.number().optional(),
});

/** Response of POST /api/sessions/:sessionId/access-requests. */
export const CreateSessionAccessRequestResponseSchema = z.object({
  success: z.literal(true),
  status: z
    .enum(['pending', 'already_pending', 'already_member', 'already_invited'])
    .catch('pending'),
  generation: z.number().int().positive().optional().catch(undefined),
  expiresAt: z.string().optional().catch(undefined),
});

/** Body of POST /api/sessions/:sessionId/access-requests/:userId/approve. */
export const ApproveSessionAccessRequestRequestSchema = z.object({
  role: StrictSessionMemberRoleSchema.optional(),
  expectedGeneration: z.number().int().positive().optional(),
});

/** Response of POST /api/sessions/:sessionId/access-requests/:userId/approve. */
export const ApproveSessionAccessRequestResponseSchema = z.object({
  success: z.literal(true),
  status: z.enum(['approved', 'already_member', 'unknown']).catch('unknown'),
  role: ReportedSessionMemberRoleSchema,
  isWorkstream: z.boolean(),
});

/** Body of POST /api/sessions/:sessionId/access-requests/:userId/deny. */
export const DenySessionAccessRequestRequestSchema = z.object({
  expectedGeneration: z.number().int().positive().optional(),
});

/** Response of POST /api/sessions/:sessionId/access-requests/:userId/deny. */
export const DenySessionAccessRequestResponseSchema = z.object({
  success: z.literal(true),
  status: z.enum(['denied', 'already_closed']).catch('already_closed'),
});

/**
 * Body of POST /api/sessions/:sessionId/members: a member of a shared
 * workstream, or of a link-joinable shared session, adds another member of
 * their organization to it.
 */
export const InviteSessionMemberRequestSchema = z.object({
  userId: z.string().min(1).max(128),
  /**
   * The role the invitee gets in a shared session; a collaborator's when
   * omitted. Any other role needs the organization's `shared_session_roles`
   * flag, and an owner's needs an owner to invite.
   */
  role: StrictSessionMemberRoleSchema.optional(),
});

export const InviteSessionMemberResponseSchema = z.object({
  success: z.literal(true),
  status: z.enum(['pending', 'already_member']).optional().catch(undefined),
  role: ReportedSessionMemberRoleSchema,
});

/**
 * Optional revision guards sent on POST /api/sessions/:sessionId/invites/me/accept
 * and /decline so a stale card or preview never acts on a replaced or role-changed
 * invitation.
 */
export const SessionInviteDecisionRequestSchema = z.object({
  expectedGeneration: z.number().int().positive().optional(),
  expectedRole: StrictSessionMemberRoleSchema.optional(),
});

/** Response of POST /api/sessions/:sessionId/invites/me/accept. */
export const AcceptSessionInviteResponseSchema = z.object({
  success: z.literal(true),
  alreadyMember: z.boolean().optional(),
  role: ReportedSessionMemberRoleSchema,
  isWorkstream: z.boolean(),
});

/** Response of POST /api/sessions/:sessionId/invites/me/decline. */
export const DeclineSessionInviteResponseSchema = z.object({
  success: z.literal(true),
  status: z.enum(['declined', 'already_closed']).catch('already_closed'),
});

/**
 * Redacted sidebar summary of one pending session or workstream invitation
 * returned by GET /api/sessions/invites/pending. Contains no transcript,
 * worktree, or host metadata; full session access requires accepting.
 */
export const UserPendingSessionInviteSchema = z.object({
  sessionId: z.string(),
  /** Session or workstream title when available and cloud sync is enabled. */
  title: z.string().optional().catch(undefined),
  invitedAt: z.string(),
  invitedByUserId: z.string(),
  /** Display name of the member who sent the invitation, when resolvable. */
  inviterName: z.string().optional().catch(undefined),
  isWorkstream: z.boolean().catch(false),
  /** Linked external surface (e.g. 'slack') when present. */
  sharedSurface: z.string().optional().catch(undefined),
  /** Last updated timestamp of the session row, for sidebar recency ordering. */
  updatedAt: z.string().optional().catch(undefined),
});

/** Response of GET /api/sessions/invites/pending. */
export const UserPendingSessionInvitesResponseSchema = z.object({
  invites: readableListSchema(UserPendingSessionInviteSchema),
});

/** Query of DELETE /api/sessions/:sessionId/invites/:userId. */
export const CancelSessionInviteQuerySchema = z.object({
  expectedGeneration: z.coerce.number().int().positive().optional(),
});

/** Response of DELETE /api/sessions/:sessionId/invites/:userId. */
export const CancelSessionInviteResponseSchema = z.object({
  success: z.literal(true),
  status: z.enum(['canceled', 'already_closed']).catch('already_closed'),
});

/** Optional body of POST /api/sessions/:sessionId/invites/:userId/resend. */
export const SessionInviteManageRequestSchema = z.object({
  expectedGeneration: z.number().int().positive().optional(),
});

/** Response of POST /api/sessions/:sessionId/invites/:userId/resend. */
export const ResendSessionInviteResponseSchema = z.object({
  success: z.literal(true),
  generation: z.number().int().positive().optional().catch(undefined),
});

/**
 * Body of PATCH /api/sessions/:sessionId/members/:userId: an owner of a
 * shared session gives one of its members another role.
 */
export const UpdateSessionMemberRoleRequestSchema = z.object({
  role: StrictSessionMemberRoleSchema,
});

/**
 * Body of PATCH /api/sessions/:sessionId/invites/:userId: updates the role on
 * a pending invitation, guarded by `expectedGeneration` and `expectedRole`
 * when supplied.
 */
export const UpdateSessionInviteRoleRequestSchema =
  UpdateSessionMemberRoleRequestSchema.extend({
    expectedGeneration: z.number().int().positive().optional(),
    expectedRole: StrictSessionMemberRoleSchema.optional(),
  });

/**
 * Response of PATCH /api/sessions/:sessionId/members/:userId and of PATCH
 * /api/sessions/:sessionId/shared/link-role, and of the session storage
 * writes behind them. `changed` is false when the member already held the
 * role, or the link already gave what was asked for.
 */
export const SessionRoleChangeResponseSchema = z.object({
  success: z.literal(true),
  changed: z.boolean(),
});

/**
 * Body of PATCH /api/sessions/:sessionId/shared/link-role: an owner of a
 * shared session sets what its link gives a person who joins through it.
 */
export const UpdateSessionLinkRoleRequestSchema = z.object({
  linkRole: StrictSessionLinkRoleSchema,
});

/** A member a user message mentions, by user ID, with the name its text shows. */
export const SessionMessageMentionSchema = z.object({
  userId: z.string().min(1).max(MAX_MENTION_USER_ID_LENGTH),
  name: z.string().max(256),
});

/**
 * Body of POST /api/sessions/:sessionId/mentions: after the daemon accepted
 * a message in a shared session, its sender asks to notify the members it
 * mentions. Mentions of the sender or of anyone who is not a member are
 * ignored.
 */
export const NotifySessionMentionsRequestSchema = z.object({
  /** The message's id in the session; the notification opens at it. */
  messageId: z.string().min(1).max(200),
  mentions: z
    .array(SessionMessageMentionSchema)
    .min(1)
    .max(MAX_SESSION_MESSAGE_MENTIONS),
  /** The message text, or its start; the notification shows its first line. */
  excerpt: z.string().max(SESSION_MENTION_EXCERPT_MAX_LENGTH),
});

/**
 * Body of POST /api/sessions/:sessionId/agent-mentions: after the daemon
 * stored a reply in a shared session, the session's owner asks to notify the
 * members it mentions.
 */
export const NotifySessionAgentMentionsRequestSchema =
  NotifySessionMentionsRequestSchema.extend({
    mentions: NotifySessionMentionsRequestSchema.shape.mentions.max(
      MAX_AGENT_MESSAGE_MENTIONS
    ),
  });

export const NotifySessionMentionsResponseSchema = z.object({
  success: z.literal(true),
});

/**
 * Body of POST /api/sessions/:sessionId/reactions: after the daemon accepted
 * a member's reaction to a message in a shared session, the member asks to
 * tell the message's author. An author who is the reactor or not a member
 * is ignored.
 */
export const NotifySessionReactionRequestSchema = z.object({
  /**
   * The reacted message's id in the session, as long as a transcript keeps;
   * the notification opens at it.
   */
  messageId: TranscriptMessageIdSchema.max(MESSAGE_ID_MAX_LENGTH),
  /** The emoji as the reaction stores it, a Unicode character sequence. */
  emoji: MessageReactionEmojiSchema,
  action: z.nativeEnum(MessageReactionAction),
  /** The message's author. */
  recipientUserId: SessionMessageMentionSchema.shape.userId,
  /** The message text, or its start; the notification shows its first line. */
  excerpt: NotifySessionMentionsRequestSchema.shape.excerpt,
});

export const NotifySessionReactionResponseSchema = z.object({
  success: z.literal(true),
});

/**
 * Response of DELETE /api/sessions/:sessionId/members/:userId, where a member
 * of a shared workstream or session removed another member, and of DELETE
 * /api/sessions/:sessionId/members/me, where the caller left.
 */
export const RemoveSessionMemberResponseSchema = z.object({
  success: z.literal(true),
});

export const SessionFilterParamsSchema = z.object({
  status: z.nativeEnum(SessionFilterStatus).optional(),
  query: z.string().optional(),
  cwd: z.string().optional(),
  updatedBefore: z.number().optional(),
  updatedAfter: z.number().optional(),
  workspaceId: z.string().nullable().optional(),
  computerId: z.string().optional(),
  hostId: z.string().optional(),
  hasMessages: z.boolean().optional(),
  includeChildSessions: z.boolean().optional(),
  sessionType: z.nativeEnum(SessionTypeFilter).optional(),
});

/**
 * Stays strict, unlike list filters: a server that dropped a filter it did
 * not know would archive or delete more sessions than the caller selected.
 */
export const BulkSessionFilterSchema = SessionFilterParamsSchema.extend({
  status: z.nativeEnum(SessionFilterStatus),
}).strict();

/**
 * Body of POST /api/sessions/shared/workstream-launches: a workstream the
 * caller just started on an agent profile's computer from an Environment,
 * named by its orchestrator. The caller becomes its creator member.
 */
export const WorkstreamLaunchRequestSchema = z.object({
  orchestratorSessionId: z.string().uuid(),
  agentProfileId: z.string().trim().min(1),
});

/** The outcome of POST /api/sessions/shared/workstream-launches. */
export const WorkstreamLaunchResponseSchema = z.object({
  sessionId: z.string().min(1),
});

/**
 * Answer of GET /api/sessions/{sessionId}/workstream-instructions, which
 * only the principal that owns the orchestrator session it names may read:
 * the custom instructions of the agent profile the workstream runs as.
 * Absent when it runs as no profile or the profile sets none.
 */
export const WorkstreamInstructionsResponseSchema = z.object({
  customInstructions: z.string().optional().catch(undefined),
});

// POST /api/sessions/top-level: the caller's one top-level session, created
// when they have none.
export const TopLevelSessionResponseSchema = z.object({
  sessionId: z.string().min(1),
  created: z.boolean(),
});
