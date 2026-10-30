import { z } from 'zod';

import {
  MISSION_V2_SESSION_TAG,
  MissionV2SessionKind,
  MissionV2SessionTagPointerSchema,
  isMissionPointerConsistentWithSession,
} from '@factory/droid-sdk-core/protocol/session';

import { SessionFilterStatus, SessionTypeFilter } from './enums';
import { SessionPrivacyLevel } from '../../session/enums';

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
            metadata: MissionV2SessionTagPointerSchema.strict(),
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
  )
  .refine(
    ({ tags }) =>
      tags[0]?.metadata.listenerId === undefined ||
      tags[0].metadata.kind === MissionV2SessionKind.Agent,
    {
      message: 'Only a mission agent can belong to a listener',
      path: ['tags', 0, 'metadata', 'listenerId'],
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

/**
 * Response of GET /api/sessions/:sessionId/shared/join: what a non-member
 * sees before joining a shared session from its link. Unknown values read as
 * absent so an older client keeps parsing a newer backend's response.
 */
export const SharedSessionJoinPreviewSchema = z.object({
  title: z.string().optional().catch(undefined),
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
