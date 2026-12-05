import { z } from 'zod';

import {
  MissionState,
  TokenCountsScope,
} from '@factory/droid-sdk-core/protocol/droid';
import { SessionPlatform } from '@factory/droid-sdk-core/protocol/session';

import {
  BTW_FORK_PRIOR_EXCHANGE_ANSWER_MAX_CHARS,
  BTW_FORK_PRIOR_EXCHANGE_QUESTION_MAX_CHARS,
  BTW_FORK_PRIOR_EXCHANGES_MAX_COUNT,
  DAEMON_SESSION_IN_USE_REASON,
  DAEMON_SESSION_LIMIT_REASON,
} from './constants';
import { MissionAgentAttentionKind, SessionHostKind } from './enums';

/**
 * Persisted transcript message identifier. User and assistant ids are UUIDs,
 * but the CLI also derives sideband ids from them (`context-<uuid>`,
 * `context-<uuid>-spec-mode`, `synthetic-tool-result:<uuid>`,
 * `injected-summary-<epoch>`), and hosted persists those verbatim. Requiring
 * a UUID here silently drops real transcript turns — the context message and
 * the user message chained to it. Historical ids can exceed the generic
 * 128-character Prem id limit, so a write path bounds them with
 * `MESSAGE_ID_MAX_LENGTH` (256) rather than the generic id limit.
 */
export const TranscriptMessageIdSchema = z.string().min(1);

// Preprocess fallbacks preserve OpenAPI projections, unlike ZodCatch.
const storedSyncSchema = z.preprocess(
  (value) => (value === 'on' ? 'on' : 'off'),
  z.enum(['on', 'off'])
);

const storedSurfaceSchema = z.preprocess(
  (value) =>
    typeof value === 'string' &&
    Object.values<string>(SessionPlatform).includes(value)
      ? value
      : undefined,
  z.nativeEnum(SessionPlatform).optional()
);

/**
 * Where a session is linked outside the app and whether the two mirror each
 * other. Any session can carry it, shared or not (a Slack DM delegation is
 * not shared). One destination at a time: each write replaces the last.
 * Unknown values fail closed: an unknown `sync` reads as 'off'.
 */
export const SessionSurfaceSyncSchema = z.object({
  sync: storedSyncSchema,
  surface: storedSurfaceSchema,
  /** Surface-specific id of the linked conversation, such as a Slack thread. */
  destination: z.preprocess(
    (value) => (typeof value === 'string' && value ? value : undefined),
    z.string().optional()
  ),
});

export type SessionSurfaceSync = z.infer<typeof SessionSurfaceSyncSchema>;

/**
 * What a shared session's link gives a person who joins through it: the role
 * they join in, or `off` when nobody joins through it and people are only
 * invited.
 */
export const StrictSessionLinkRoleSchema = z.enum([
  'off',
  'viewer',
  'collaborator',
]);

/** Optional stored sharing metadata; unknown rollout values fail closed. */
export const SharedSessionDataSchema = z.object({
  enabled: z.literal(true),
  creatorUserId: z.string(),
  /**
   * `sync` and `surface` are a copy of the session's `surfaceSync`, which
   * Prem keeps in step on every write for readers that predate it. Records
   * written before `surfaceSync` existed carry only these.
   */
  sync: storedSyncSchema,
  surface: storedSurfaceSchema,
  // Unset means the surface's visibility is unknown. Readers must treat it
  // as private: only an explicit 'public' may allow joining via a link.
  surfaceVisibility: z.preprocess(
    (value) => (value === 'public' || value === 'private' ? value : undefined),
    z.enum(['public', 'private']).optional()
  ),
  /** The agent profile whose settings the session runs with. */
  agentProfileId: z.preprocess(
    (value) => (typeof value === 'string' && value ? value : undefined),
    z.string().optional()
  ),
  /**
   * What the session's link gives a person who joins through it. Unset means
   * a collaborator's role, as every link join was before a link carried one.
   * A value this reader does not know reads as the least privileged role.
   */
  linkRole: z.preprocess((value) => {
    if (value === undefined || value === null) return undefined;
    return StrictSessionLinkRoleSchema.safeParse(value).success
      ? value
      : 'viewer';
  }, StrictSessionLinkRoleSchema.optional()),
});

export type SharedSessionData = z.infer<typeof SharedSessionDataSchema>;

/**
 * Prem membership contract, with UTC epoch-ms timestamps. Backend authors
 * every membership except a `move` one, which Prem records for the creator
 * of a personal session it moved to a service account, and an `invite` one,
 * which Prem records together with the invitee's workstream folder grant.
 */
/** Every member role, for writers and derived request schemas. */
export const StrictSessionMemberRoleSchema = z.enum([
  'creator',
  'collaborator',
  'viewer',
]);

/**
 * A member's role as a peer that may run another version reports it. One
 * that predates the field reports none, which stays absent so a reader can
 * tell it from a role; a role this reader does not know reads as the least
 * privileged one.
 */
export const ReportedSessionMemberRoleSchema =
  StrictSessionMemberRoleSchema.optional().catch('viewer');

export const SessionMemberSchema = z.object({
  sessionId: z.string(),
  userId: z.string(),
  // `viewer` is the least privileged, so a role this reader does not know
  // reads as it.
  role: StrictSessionMemberRoleSchema.catch('viewer'),
  addedBy: z.enum(['start', 'thread', 'link', 'move', 'invite']),
  addedAt: z.number(),
  // Active memberships use a null archive marker.
  archivedAt: z.number().nullable().optional(),
});

export type SessionMember = z.infer<typeof SessionMemberSchema>;

/** Frontend/API-safe mission artifact metadata. */
export const FactoryMissionArtifactMetadataSchema = z.object({
  state: z.nativeEnum(MissionState),
  title: z.string().optional(),
  workingDirectory: z.string().optional(),
  createdAt: z.string().datetime().optional(),
  updatedAt: z.string().datetime().optional(),
  elapsedMs: z.number().optional(),
  completedFeatures: z.number().optional(),
  totalFeatures: z.number().optional(),
});

export type FactoryMissionArtifactMetadata = z.infer<
  typeof FactoryMissionArtifactMetadataSchema
>;

/**
 * A mission agent's pending approval or question, reported by its daemon
 * next to `droidStatus` and cleared whenever the status returns to Idle.
 * `since` is when the wait began (Unix ms).
 */
export const MissionAgentAttentionSchema = z
  .object({
    kind: z.nativeEnum(MissionAgentAttentionKind),
    since: z.number().int(),
  })
  .strict();

export type MissionAgentAttention = z.infer<typeof MissionAgentAttentionSchema>;

/**
 * A session's token usage rolled up with the Task subagents it delegated to,
 * as its daemon last synced it. Field names match the session settings'
 * `TokenUsage` so a summary is a valid `Partial<TokenUsage>`. Thinking tokens
 * are not priced and stay out. `factoryCredits` is omitted when the
 * organization hides billable usage. For enterprise organizations the token
 * counts cover only BYOK calls and `tokenCountsScope` is `byok_only`.
 *
 * Clients read this in responses, so it carries no limits and strips keys it
 * does not know; the producer, `getSessionUsageSummary`, clamps the figures.
 */
export const SessionUsageSummarySchema = z.object({
  inputTokens: z.number(),
  outputTokens: z.number(),
  cacheCreationTokens: z.number(),
  cacheReadTokens: z.number(),
  factoryCredits: z.number().optional(),
  // Preprocess, not catch, so the public OpenAPI projection keeps the enum. An
  // unknown scope from a newer writer reads as absent.
  tokenCountsScope: z.preprocess(
    (value) =>
      Object.values<unknown>(TokenCountsScope).includes(value)
        ? value
        : undefined,
    z.nativeEnum(TokenCountsScope).optional()
  ),
});

export type SessionUsageSummary = z.infer<typeof SessionUsageSummarySchema>;

/** Earlier side-chat exchanges a client passes to a new `btw-fork` session. */
export const BtwForkPriorExchangesSchema = z
  .array(
    z.object({
      question: z.string().max(BTW_FORK_PRIOR_EXCHANGE_QUESTION_MAX_CHARS),
      answer: z.string().max(BTW_FORK_PRIOR_EXCHANGE_ANSWER_MAX_CHARS),
    })
  )
  .max(BTW_FORK_PRIOR_EXCHANGES_MAX_COUNT);

export type BtwForkPriorExchange = z.infer<
  typeof BtwForkPriorExchangesSchema
>[number];

/**
 * `data` of the JSON-RPC error a daemon answers a session start with when it
 * is at its session limit. The daemon builds the error through this schema;
 * the servers that turn the refusal into backpressure and the Task tool that
 * reports it recognize it through the same one.
 */
export const DaemonSessionLimitRefusalSchema = z.object({
  reason: z.literal(DAEMON_SESSION_LIMIT_REASON),
  limit: z.number(),
});

/**
 * The process that hosts a session. A kind this version does not know is a
 * host of a later version and reads as `Unknown`, as its hold's label does.
 * `pid` is null when the holder's record cannot be read.
 */
const SessionHolderSchema = z.object({
  kind: z.nativeEnum(SessionHostKind).catch(SessionHostKind.Unknown),
  pid: z.number().int().positive().nullable(),
});

export type SessionHolder = z.infer<typeof SessionHolderSchema>;

/**
 * `data` of the JSON-RPC `CONFLICT` error that refuses a session another
 * process on this machine hosts. Every host builds the error through this
 * schema, and every client that explains the refusal recognizes it through
 * the same one.
 */
export const DaemonSessionInUseRefusalSchema = z.object({
  reason: z.literal(DAEMON_SESSION_IN_USE_REASON),
  sessionId: z.string(),
  holder: SessionHolderSchema,
});

export type DaemonSessionInUseRefusal = z.infer<
  typeof DaemonSessionInUseRefusalSchema
>;
