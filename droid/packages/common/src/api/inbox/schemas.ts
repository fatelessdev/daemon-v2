import { z } from 'zod';

import {
  ATTENTION_DISPLAY_DETAIL_MAX_LENGTH,
  ATTENTION_EVENT_BATCH_MAX,
  ATTENTION_EVENT_SCHEMA_VERSION,
  ATTENTION_SNAPSHOT_MAX_PENDING,
  INBOX_LIST_DEFAULT_LIMIT,
  INBOX_LIST_MAX_LIMIT,
  INBOX_ORIGIN_LABEL_MAX_LENGTH,
  INBOX_SUMMARY_MAX_LENGTH,
  INBOX_TITLE_MAX_LENGTH,
} from './constants';
import {
  AttentionEventKind,
  AttentionRequestKind,
  AttentionResolutionOutcome,
  InboxAttentionClass,
  InboxBucket,
  InboxItemQueue,
  InboxItemState,
  InboxItemType,
  InboxPreferredSurface,
  InboxPriority,
  InboxQueryMode,
  InboxResolutionReason,
  InboxScopeState,
  InboxScopeType,
  InboxSourceDomain,
  InboxSourceFreshness,
  MissionAttentionState,
  MissionGeneration,
  MissionPauseReason,
} from './enums';
import { PullRequestState } from '../pull-requests/enums';

const IsoTimestampSchema = z.string().datetime({ offset: true });
const IdSchema = z.string().min(1).max(256);

// ---------------------------------------------------------------------------
// Shared typed references
// ---------------------------------------------------------------------------

/**
 * Typed source chain. Optional members are populated per scope type; the
 * projector never collapses these into one ambiguous source id.
 */
export const InboxScopeRefsSchema = z
  .object({
    sessionId: IdSchema.optional(),
    missionId: IdSchema.optional(),
    missionGeneration: z.nativeEnum(MissionGeneration).optional(),
    orchestratorSessionId: IdSchema.optional(),
    workerSessionId: IdSchema.optional(),
    workstreamId: IdSchema.optional(),
    delegationId: IdSchema.optional(),
  })
  .strict();

const OriginLabelSchema = z.string().min(1).max(INBOX_ORIGIN_LABEL_MAX_LENGTH);

/**
 * Where the source ran, for queue subtitles when no workstream names the
 * item: the daemon's host name and the working directory's last segment.
 */
const InboxOriginLocationSchema = z
  .object({
    machineName: OriginLabelSchema.optional(),
    folderName: OriginLabelSchema.optional(),
  })
  .strict();

/**
 * Exact request or transition that created a child item. `targetSessionId`
 * is the execution session that owns the request; items whose source is not
 * a session (a workstream review or failure) omit it.
 */
export const InboxOriginRefSchema = InboxOriginLocationSchema.extend({
  originType: z.nativeEnum(InboxItemType),
  originId: IdSchema,
  targetSessionId: IdSchema.optional(),
  toolCallId: IdSchema.optional(),
  hostId: IdSchema.optional(),
  /** Workstream title, the origin label for Software Factory items. */
  workstreamName: OriginLabelSchema.optional(),
}).strict();

/**
 * Versioned route intent. Clients resolve it into a web route, desktop
 * protocol URL, or CLI command; it carries identifiers only. Session and
 * Mission items always carry `targetSessionId`; workstream items carry the
 * change (and, for reviews, the activity) they open instead.
 */
export const InboxRouteDescriptorSchema = z
  .object({
    version: z.literal(1),
    scopeType: z.nativeEnum(InboxScopeType),
    scopeEntityId: IdSchema,
    targetSessionId: IdSchema.optional(),
    originType: z.nativeEnum(InboxItemType).optional(),
    originId: IdSchema.optional(),
    preferredSurface: z.nativeEnum(InboxPreferredSurface),
    hostId: IdSchema.optional(),
    missionGeneration: z.nativeEnum(MissionGeneration).optional(),
    workerSessionId: IdSchema.optional(),
    checkId: IdSchema.optional(),
    changeId: IdSchema.optional(),
    activityId: IdSchema.optional(),
  })
  .strict();

/**
 * The pull request a workstream item is about. Written when the item opens
 * and updated in place when the request merges or closes, so a settled item
 * still shows how it settled. A read shape: not strict, so a reader on an
 * older version keeps reading items that carry a newer field, and a state
 * it does not know reads as open, the one state that still asks for a look.
 * The producer validates the URL (`parseSupportedPullRequest`) before it
 * writes one.
 */
export const InboxPullRequestSchema = z.object({
  number: z.number().int(),
  state: z.nativeEnum(PullRequestState).catch(PullRequestState.Open),
  // Optional because the number is the pill; a producer that knows a request
  // only by number still names it, and the row labels it `#N`.
  url: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Records
// ---------------------------------------------------------------------------

/**
 * Internal parent rollup shared by the hosted and Prem stores. It is never
 * returned by an API: the queue, counts, and badge are all item-level.
 */
export const InboxScopeSchema = z
  .object({
    scopeId: IdSchema,
    groupKey: IdSchema,
    organizationId: IdSchema,
    recipientUserId: IdSchema,
    scopeType: z.nativeEnum(InboxScopeType),
    scopeRefs: InboxScopeRefsSchema,
    sourceDomain: z.nativeEnum(InboxSourceDomain),
    state: z.nativeEnum(InboxScopeState),
    bucket: z.nativeEnum(InboxBucket),
    highestPriority: z.nativeEnum(InboxPriority),
    actionableChildCount: z.number().int().min(0),
    unreadChildCount: z.number().int().min(0),
    activeChildCount: z.number().int().min(0),
    latestActivityAt: IsoTimestampSchema,
    sortAt: IsoTimestampSchema,
    title: z.string().max(INBOX_TITLE_MAX_LENGTH),
    summary: z.string().max(INBOX_SUMMARY_MAX_LENGTH).optional(),
    route: InboxRouteDescriptorSchema,
    freshness: z.nativeEnum(InboxSourceFreshness),
    createdAt: IsoTimestampSchema,
    updatedAt: IsoTimestampSchema,
    archivedAt: IsoTimestampSchema.optional(),
    schemaVersion: z.number().int().positive(),
  })
  .strict();

/**
 * One flat-queue row. `scopeId`, `scopeType`, and `scopeRefs` are typed
 * parent metadata for routing and mutations, not a grouping the UI renders.
 * `title` always follows `<InboxTitleLabel>: <subject>`.
 *
 * The queue row is built from `leadName` (the entity the row is about),
 * `summary` (one line of context beneath it), and `pullRequest` (the pill
 * for a request-bearing item). Items written before these fields existed
 * omit them until their source re-emits; the row degrades to the title.
 * Read by clients, so a field a newer server adds is dropped, not rejected,
 * and the text fields carry no bound: producers truncate on the write path
 * (`INBOX_TITLE_MAX_LENGTH`, `INBOX_SUMMARY_LINE_MAX_LENGTH`,
 * `INBOX_DETAIL_MAX_LENGTH`), and a bound here would make a stored item
 * unreadable to any reader deployed with a tighter one.
 */
export const InboxItemSchema = z.object({
  itemId: IdSchema,
  dedupeKey: IdSchema,
  scopeId: IdSchema,
  scopeType: z.nativeEnum(InboxScopeType),
  scopeRefs: InboxScopeRefsSchema,
  organizationId: IdSchema,
  recipientUserId: IdSchema,
  schemaVersion: z.number().int().positive(),
  type: z.nativeEnum(InboxItemType),
  sourceDomain: z.nativeEnum(InboxSourceDomain),
  sourceEntityType: z.string().min(1).max(64),
  sourceEntityId: IdSchema,
  originRef: InboxOriginRefSchema,
  sourceRevision: z.number().int().min(0),
  route: InboxRouteDescriptorSchema,
  attentionClass: z.nativeEnum(InboxAttentionClass),
  priority: z.nativeEnum(InboxPriority),
  state: z.nativeEnum(InboxItemState),
  /** Derived from `state` + `attentionClass`; see `inboxItemQueueFor`. */
  queue: z.nativeEnum(InboxItemQueue),
  isUnread: z.boolean(),
  sortAt: IsoTimestampSchema,
  activityRevision: z.number().int().min(0),
  readRevision: z.number().int().min(0),
  mutationRevision: z.number().int().min(0),
  title: z.string(),
  /**
   * The entity named first in the queue row: a session title (or its
   * folder), a Mission's orchestrator title, or the change title of a pull
   * request item. An item the workstream fronts leaves it unset and the
   * row reads `originRef.workstreamName`, which follows renames. Producers
   * fit it to `INBOX_ORIGIN_LABEL_MAX_LENGTH`; a reader keeps a stored
   * item whatever its producer wrote.
   */
  leadName: z.string().optional(),
  /** One line of list context; see `INBOX_SUMMARY_LINE_MAX_LENGTH`. */
  summary: z.string().optional(),
  /** The reader's body; see `INBOX_DETAIL_MAX_LENGTH`. */
  detail: z.string().optional(),
  pullRequest: InboxPullRequestSchema.optional(),
  freshness: z.nativeEnum(InboxSourceFreshness),
  occurredAt: IsoTimestampSchema,
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  readAt: IsoTimestampSchema.optional(),
  resolvedAt: IsoTimestampSchema.optional(),
  resolutionReason: z.nativeEnum(InboxResolutionReason).optional(),
  archivedAt: IsoTimestampSchema.optional(),
  snoozedUntil: IsoTimestampSchema.optional(),
  expiresAt: IsoTimestampSchema.optional(),
});

// ---------------------------------------------------------------------------
// Inbox API requests / responses
// ---------------------------------------------------------------------------

const LimitQuerySchema = (max: number, fallback: number) =>
  z
    .string()
    .optional()
    .transform((value) => (value === undefined ? fallback : Number(value)))
    .refine(
      (value) => Number.isInteger(value) && value >= 1 && value <= max,
      `limit must be an integer between 1 and ${max}`
    );

/**
 * Flat-queue list query. `needs_action` selects that queue, `all` selects
 * both listed queues, and `unread` selects the unread items from both;
 * hidden items are never listed.
 */
export const InboxListQuerySchema = z
  .object({
    mode: z.nativeEnum(InboxQueryMode).default(InboxQueryMode.All),
    source: z.nativeEnum(InboxSourceDomain).optional(),
    cursor: z.string().optional(),
    limit: LimitQuerySchema(INBOX_LIST_MAX_LIMIT, INBOX_LIST_DEFAULT_LIMIT),
  })
  .strict();

export const InboxPaginationSchema = z
  .object({
    hasMore: z.boolean(),
    nextCursor: z.string().optional(),
  })
  .strict();

/** Items across every parent, ordered `sortAt desc, itemId desc`. */
export const InboxListResponseSchema = z
  .object({
    items: z.array(InboxItemSchema),
    pagination: InboxPaginationSchema,
  })
  .strict();

export const InboxCountsResponseSchema = z
  .object({
    /** Unresolved actionable items (`queue === needs_action`). Drives the badge. */
    needsActionItemCount: z.number().int().min(0),
    /** Unread items in the `needs_action` or `updates` queue. */
    unreadItemCount: z.number().int().min(0),
    computedAt: IsoTimestampSchema,
  })
  .strict();

/** Expected-revision guard so a delayed client cannot overwrite a newer mutation. */
export const InboxMutationGuardSchema = z
  .object({
    expectedMutationRevision: z.number().int().min(0).optional(),
  })
  .strict();

/** Full mark-read body: the revision watermark plus the mutation guard. */
export const InboxMarkReadRequestSchema = InboxMutationGuardSchema.extend({
  /** Activity revision the client saw; read state is recorded at this watermark. */
  activityRevision: z.number().int().min(0).optional(),
}).strict();

export const InboxSnoozeRequestSchema = InboxMutationGuardSchema.extend({
  snoozedUntil: IsoTimestampSchema,
}).strict();

export const InboxItemMutationResponseSchema = z
  .object({
    item: InboxItemSchema,
  })
  .strict();

export const InboxReadAllRequestSchema = z
  .object({
    mode: z.nativeEnum(InboxQueryMode).default(InboxQueryMode.All),
    /** Items with activity at or before this watermark are marked read. Defaults to now. */
    watermark: IsoTimestampSchema.optional(),
  })
  .strict();

export const InboxBulkMutationResponseSchema = z
  .object({
    affectedItemCount: z.number().int().min(0),
    watermark: IsoTimestampSchema,
  })
  .strict();

export const InboxArchiveResolvedRequestSchema = z
  .object({
    /** Only items resolved at or before this watermark are archived. Defaults to now. */
    watermark: IsoTimestampSchema.optional(),
  })
  .strict();

// ---------------------------------------------------------------------------
// Daemon -> backend attention event contract
// ---------------------------------------------------------------------------

export const AttentionMissionRefSchema = z
  .object({
    generation: z.nativeEnum(MissionGeneration),
    missionId: IdSchema,
    orchestratorSessionId: IdSchema.optional(),
    role: z.enum(['orchestrator', 'worker']).optional(),
  })
  .strict();

/**
 * Short safe display metadata. Never a prompt body, answer, tool argument, or
 * file content. `summary` is the one line the queue shows: the question
 * asked, the tool awaiting approval, or the first line of the assistant's
 * closing message for a finished turn (the only model output the inbox
 * carries). `detail` is built from the question text and tool
 * classification the producer deems safe to preview, and is bounded by
 * `ATTENTION_DISPLAY_DETAIL_MAX_LENGTH`, not the wider stored bound: this
 * is a request schema every deployed server enforces, so the daemon's
 * limit must not move ahead of it.
 */
export const AttentionDisplaySchema = InboxOriginLocationSchema.extend({
  title: z.string().max(INBOX_TITLE_MAX_LENGTH).optional(),
  summary: z.string().max(INBOX_SUMMARY_MAX_LENGTH).optional(),
  detail: z.string().max(ATTENTION_DISPLAY_DETAIL_MAX_LENGTH).optional(),
}).strict();

export const AttentionMissionStateSchema = z
  .object({
    state: z.nativeEnum(MissionAttentionState),
    pauseReason: z.nativeEnum(MissionPauseReason).optional(),
    /** V2 check that triggered the attention, when applicable. */
    checkId: IdSchema.optional(),
  })
  .strict();

export const AttentionEventSchema = z
  .object({
    schemaVersion: z.literal(ATTENTION_EVENT_SCHEMA_VERSION),
    eventId: z.string().uuid(),
    /** Execution session that owns the request. */
    sessionId: IdSchema,
    hostId: IdSchema.optional(),
    requestKind: z.nativeEnum(AttentionRequestKind),
    requestId: IdSchema,
    kind: z.nativeEnum(AttentionEventKind),
    /** Monotonic per `(sessionId, requestKind, requestId)`. Older revisions are rejected. */
    sourceRevision: z.number().int().min(0),
    occurredAt: IsoTimestampSchema,
    parentSessionId: IdSchema.optional(),
    toolCallId: IdSchema.optional(),
    mission: AttentionMissionRefSchema.optional(),
    missionState: AttentionMissionStateSchema.optional(),
    outcome: z.nativeEnum(AttentionResolutionOutcome).optional(),
    display: AttentionDisplaySchema.optional(),
  })
  .strict();

export const AttentionEventBatchRequestSchema = z
  .object({
    events: z.array(AttentionEventSchema).min(1).max(ATTENTION_EVENT_BATCH_MAX),
  })
  .strict();

export const AttentionEventRejectionSchema = z
  .object({
    eventId: z.string(),
    // Kept as a plain string, not `z.nativeEnum(AttentionEventRejectionReason)`,
    // so an older daemon still parses a reason the backend added later.
    // Consumers compare against the enum and treat unknown values as opaque.
    reason: z.string(),
  })
  .strict();

/**
 * The daemon treats every event in `accepted` and `duplicates` as ACKed and
 * removes it from the outbox. `rejected` events are dropped after being logged
 * content-free; they are not retried.
 */
export const AttentionEventBatchResponseSchema = z
  .object({
    accepted: z.array(z.string()),
    duplicates: z.array(z.string()),
    rejected: z.array(AttentionEventRejectionSchema),
  })
  .strict();

export const AttentionPendingRequestSchema = z
  .object({
    requestKind: z.nativeEnum(AttentionRequestKind),
    requestId: IdSchema,
    sourceRevision: z.number().int().min(0),
    occurredAt: IsoTimestampSchema,
    toolCallId: IdSchema.optional(),
    parentSessionId: IdSchema.optional(),
    mission: AttentionMissionRefSchema.optional(),
    missionState: AttentionMissionStateSchema.optional(),
    display: AttentionDisplaySchema.optional(),
  })
  .strict();

/**
 * Authoritative snapshot of currently pending requests for one session. When
 * `complete` is true the backend resolves projected children absent from it.
 */
export const AttentionSnapshotRequestSchema = z
  .object({
    schemaVersion: z.literal(ATTENTION_EVENT_SCHEMA_VERSION),
    snapshotId: z.string().uuid(),
    hostId: IdSchema.optional(),
    snapshotRevision: z.number().int().min(0),
    capturedAt: IsoTimestampSchema,
    complete: z.boolean(),
    pending: z
      .array(AttentionPendingRequestSchema)
      .max(ATTENTION_SNAPSHOT_MAX_PENDING),
  })
  .strict();

export const AttentionSnapshotResponseSchema = z
  .object({
    upserted: z.number().int().min(0),
    resolved: z.number().int().min(0),
    skipped: z.boolean(),
  })
  .strict();

/** Outcome of one snooze wake-up sweep; shared by the hosted and Prem crons. */
export const InboxSnoozeWakeupResultSchema = z
  .object({
    liveRun: z.boolean(),
    scanned: z.number().int().min(0),
    woken: z.number().int().min(0),
    wouldWake: z.number().int().min(0),
    skipped: z.number().int().min(0),
    failed: z.number().int().min(0),
  })
  .strict();

export const InboxSnoozeWakeupResponseSchema =
  InboxSnoozeWakeupResultSchema.extend({
    status: z.literal('success'),
  }).strict();
