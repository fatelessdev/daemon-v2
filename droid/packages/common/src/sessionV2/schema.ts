import { z } from 'zod';

import {
  SessionArtifactsSchema,
  SessionTagSchema,
  SessionWorktreeMetadataSchema,
} from '@factory/droid-sdk-core/protocol/session';
import {
  FactoryDroidMessageSchema,
  MessageReactionSchema,
} from '@factory/droid-sdk-core/protocol/sessionV2';
import {
  readableListSchema,
  tolerantPinnedOptional,
} from '@factory/droid-sdk-core/protocol/shared';

import { PrincipalKindSchema } from '../api/service-accounts/schemas';
import { BulkSessionFilterSchema } from '../api/sessions/schemas';
import {
  DroidExecutionStatus,
  MachineConnectionType,
  SessionCreatedLocation,
  SessionPrivacyLevel,
} from '../session/enums';
import {
  FactoryMissionArtifactMetadataSchema,
  SharedSessionDataSchema,
} from '../session/schema';

const SessionResponseWorktreeMetadataSchema =
  SessionWorktreeMetadataSchema.extend({
    repoRoot: z.string().optional(),
  });

const sessionListItemShape = {
  id: z.string(),
  isLegacy: z.boolean(),
  messagesCount: z.number().optional(),
  machineConnectionType: z.nativeEnum(MachineConnectionType).optional(),
  workspaceSandboxId: z.string().nullable().optional(),
  selectedWorkspaceId: z.string().nullable().optional(),
  hostId: z.string().optional(),
  computerId: z.string().optional(),
  title: z.string().optional(),
  titleManuallySet: z.boolean().optional(),
  createdAt: z.number(),
  updatedAt: z.number(),
  owner: z.string().optional(),
  ownerPrincipalKind: PrincipalKindSchema.optional(),
  privacyLevel: z.nativeEnum(SessionPrivacyLevel).optional(),
  shared: z.preprocess(
    (value) =>
      SharedSessionDataSchema.safeParse(value).success ? value : undefined,
    SharedSessionDataSchema.optional()
  ),
  droidStatus: z.nativeEnum(DroidExecutionStatus).nullable().optional(),
  sessionLocation: z.nativeEnum(SessionCreatedLocation).optional(),
  tags: z.array(SessionTagSchema).optional(),
  archivedAt: z.string().optional(),
  parent: z.string().nullable().optional(),
  callingSessionId: z.string().nullable().optional(),
  callingToolUseId: z.string().nullable().optional(),
  originalWorkingDirectory: z.string().optional(),
  worktree: SessionResponseWorktreeMetadataSchema.optional(),
  mission: FactoryMissionArtifactMetadataSchema.optional(),
  /** Integration artifacts (PRs, issues, pages) the session created. */
  artifacts: SessionArtifactsSchema.optional(),
  /**
   * Total Factory credits consumed by the session and all its subagent
   * sessions (inclusive usage). Derived from the persisted session settings'
   * `inclusiveTokenUsage.factoryCredits` (falling back to `tokenUsage`).
   */
  factoryCredits: z.number().optional(),
};

/** Lightweight session metadata returned by hosted session lists. */
export const FactoryDroidSessionListItemSchema = z
  .object(sessionListItemShape)
  .strict();

/** Full hosted session response, including V2 messages. */
export const FactoryDroidSessionSchema =
  FactoryDroidSessionListItemSchema.extend({
    messages: z.array(FactoryDroidMessageSchema),
    droidRequestId: z.string().nullable().optional(),
    /**
     * The cloud copy of every reaction on the session's messages, absent
     * until its computer first syncs one. Unreadable entries are skipped.
     */
    messageReactions: tolerantPinnedOptional(
      readableListSchema(MessageReactionSchema).optional()
    ),
  });

export const SessionPaginationSchema = z
  .object({
    nextBefore: z.string().nullable(),
    hasMore: z.boolean(),
  })
  .strict();

export const PaginatedSessionsResponseSchema = z
  .object({
    sessions: z.array(FactoryDroidSessionSchema),
    pagination: SessionPaginationSchema,
  })
  .strict();

export const PaginatedSessionListResponseSchema = z
  .object({
    sessions: z.array(FactoryDroidSessionListItemSchema),
    pagination: SessionPaginationSchema,
  })
  .strict();

export const BulkArchiveRequestSchema = z.object({
  sessionIds: z.array(z.string()).optional(),
  filter: BulkSessionFilterSchema.optional(),
  excludeSessionIds: z.array(z.string()).optional(),
});

export const BulkArchiveResponseSchema = z
  .object({
    affectedCount: z.number(),
    failedSessionIds: z.array(z.string()),
  })
  .strict();

export const BulkPreviewResponseSchema = z
  .object({
    matchCount: z.number(),
    capped: z.boolean(),
    sampleSessions: z.array(
      z
        .object({
          id: z.string(),
          title: z.string(),
          updatedAt: z.number(),
        })
        .strict()
    ),
  })
  .strict();

export type FactoryDroidSession = z.infer<typeof FactoryDroidSessionSchema>;
export type FactoryDroidSessionListItem = z.infer<
  typeof FactoryDroidSessionListItemSchema
>;
export type PaginatedSessionListResponse = z.infer<
  typeof PaginatedSessionListResponseSchema
>;
export type BulkArchiveRequest = z.infer<typeof BulkArchiveRequestSchema>;
export type BulkArchiveResponse = z.infer<typeof BulkArchiveResponseSchema>;
export type BulkUnarchiveRequest = BulkArchiveRequest;
export type BulkUnarchiveResponse = BulkArchiveResponse;
export type BulkPreviewResponse = z.infer<typeof BulkPreviewResponseSchema>;
