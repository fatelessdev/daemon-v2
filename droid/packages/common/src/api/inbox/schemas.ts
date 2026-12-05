import { z } from 'zod';

import { ReportedSessionMemberRoleSchema } from '../../session/schema';
import { PullRequestState } from '../pull-requests/enums';
import {
  ATTENTION_DISPLAY_DETAIL_MAX_LENGTH,
  ATTENTION_EVENT_BATCH_MAX,
  ATTENTION_EVENT_SCHEMA_VERSION,
  ATTENTION_SNAPSHOT_MAX_PENDING,
  INBOX_ACTOR_NAME_MAX_LENGTH,
  INBOX_ID_MAX_LENGTH,
  INBOX_LIST_DEFAULT_LIMIT,
  INBOX_LIST_MAX_LIMIT,
  INBOX_MESSAGE_BODY_MAX_LENGTH,
  INBOX_MESSAGE_RECIPIENT_MAX_LENGTH,
  INBOX_MESSAGE_RECIPIENTS_MAX,
  INBOX_ORIGIN_LABEL_MAX_LENGTH,
  INBOX_SCOPE_SUMMARIES_MAX_SCOPES,
  INBOX_SUMMARY_MAX_LENGTH,
  INBOX_TITLE_MAX_LENGTH,
} from './constants';
import {
  AttentionEventKind,
  AttentionRequestKind,
  AttentionResolutionOutcome,
  InboxActorKind,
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

const IsoTimestampSchema = z.string().datetime({ offset: true });
/** Every inbox id and key. */
const IdSchema = z.string().min(1).max(INBOX_ID_MAX_LENGTH);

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
 * A label read back from a stored item. The limit is the writer's policy: a
 * later build may have raised it, and readers clamp labels for display.
 */
const StoredOriginLabelSchema = z.string().min(1);

/**
 * Where the source ran, for queue subtitles when no workstream names the
 * item: the daemon's host name and the working directory's last segment.
 */
const InboxOriginLocationSchema = z.object({
  machineName: OriginLabelSchema.optional(),
  folderName: OriginLabelSchema.optional(),
});

/**
 * Exact request or transition that created a child item. `targetSessionId`
 * is the execution session that owns the request; items whose source is not
 * a session (a workstream review or failure) omit it. Read from stored
 * items, which a later build may have written.
 */
export const InboxOriginRefSchema = z.object({
  machineName: StoredOriginLabelSchema.optional(),
  folderName: StoredOriginLabelSchema.optional(),
  /** Absent when a later build created the item from a kind this one lacks. */
  originType: z.nativeEnum(InboxItemType).optional().catch(undefined),
  originId: IdSchema,
  targetSessionId: IdSchema.optional(),
  toolCallId: IdSchema.optional(),
  hostId: IdSchema.optional(),
  /** Workstream title, the origin label for Software Factory items. */
  workstreamName: StoredOriginLabelSchema.optional(),
});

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

/**
 * Pending session or workstream invitation metadata carried on a
 * `workstream_invite` inbox item. Non-strict so an older client drops fields
 * a newer server adds; legacy items written before pending invites omit this
 * field and keep their Open/Ignore controls.
 */
export const InboxInviteMetadataSchema = z.object({
  sessionId: z.string().min(1),
  role: ReportedSessionMemberRoleSchema,
  isWorkstream: z.boolean(),
  showRole: z.boolean().optional(),
  generation: z.number().int().positive().optional(),
});

/**
 * Pending session or workstream access-request metadata carried on a
 * `workstream_invite` inbox item delivered to session owners. Non-strict so
 * older clients drop fields a newer server adds.
 */
const InboxAccessRequestMetadataSchema = z.object({
  sessionId: z.string().min(1),
  requesterUserId: z.string().min(1),
  isWorkstream: z.boolean(),
  showRole: z.boolean().optional(),
  generation: z.number().int().positive().optional(),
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
 * Who acted on an item, when the source named them: the member or operator
 * whose connection delivered an answer, the account a session runs as, or
 * the sender of a message. `kind`, `name`, and `email` are whatever the
 * writer could verify: a message sender always carries `kind`, a member's
 * verified address, and a service account's name for itself, while a
 * resolver arrives from the daemon by id and display name alone. A read
 * shape, like the item it sits on: the event that writes a resolver bounds
 * it, and a kind this build does not know reads as none.
 */
export const InboxActorSchema = z.object({
  userId: z.string().min(1),
  kind: z.nativeEnum(InboxActorKind).optional().catch(undefined),
  name: z.string().min(1).optional(),
  email: z.string().min(1).optional(),
});

/**
 * One flat-queue row. `scopeId`, `scopeType`, and `scopeRefs` are typed
 * parent metadata for routing and mutations, not a grouping the UI renders.
 * `title` follows `<InboxTitleLabel>: <subject>` for every projected item;
 * a message item's title is the one its sender composed.
 *
 * The queue row is built from `leadName` (the entity the row is about),
 * `summary` (one line of context beneath it), and `pullRequest` (the pill
 * for a request-bearing item). Items written before these fields existed
 * omit them until their source re-emits; the row degrades to the title.
 * Read by clients, so a field a newer server adds is dropped, not rejected,
 * and the text fields carry no bound: producers truncate on the write path
 * (`INBOX_TITLE_MAX_LENGTH`, `INBOX_SUMMARY_LINE_MAX_LENGTH`,
 * `ATTENTION_DISPLAY_DETAIL_MAX_LENGTH`), and a bound here would make a stored item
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
  /** The reader's body; see `ATTENTION_DISPLAY_DETAIL_MAX_LENGTH`. */
  detail: z.string().optional(),
  pullRequest: InboxPullRequestSchema.optional(),
  freshness: z.nativeEnum(InboxSourceFreshness),
  occurredAt: IsoTimestampSchema,
  createdAt: IsoTimestampSchema,
  updatedAt: IsoTimestampSchema,
  readAt: IsoTimestampSchema.optional(),
  resolvedAt: IsoTimestampSchema.optional(),
  /** A reason this build has not learned yet reads as none; the item stays resolved. */
  resolutionReason: z
    .nativeEnum(InboxResolutionReason)
    .optional()
    .catch(undefined),
  /** Who answered, when the resolving event named them; see `InboxActorSchema`. */
  resolvedBy: InboxActorSchema.optional(),
  /** Who composed a message item, as their identity named them; set on `message` items only. */
  sender: InboxActorSchema.optional(),
  /** Pending invitation metadata on actionable `workstream_invite` items; absent on legacy items. */
  invite: InboxInviteMetadataSchema.optional(),
  /** Pending access-request metadata on owner-facing `workstream_invite` items. */
  accessRequest: InboxAccessRequestMetadataSchema.optional(),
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

const InboxPaginationSchema = z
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

/**
 * Scopes named as one comma-separated `scopeIds` value. Scope ids are
 * derived from session and Mission ids, which never hold a comma.
 */
export const InboxScopeSummariesQuerySchema = z.object({
  scopeIds: z
    .string()
    .transform((value) =>
      value
        .split(',')
        .map((scopeId) => scopeId.trim())
        .filter((scopeId) => scopeId.length > 0)
    )
    .pipe(z.array(IdSchema).min(1).max(INBOX_SCOPE_SUMMARIES_MAX_SCOPES)),
});

/**
 * One scope's live inbox state for the caller. Read by the backend, so a
 * field a newer Prem adds is dropped, not rejected.
 */
export const InboxScopeSummarySchema = z.object({
  scopeId: z.string(),
  /** Unresolved actionable items (`queue === needs_action`), as the badge counts them. */
  needsActionItemCount: z.number().int().min(0),
  /**
   * The newest item the inbox lists (`needs_action` or `updates`): its
   * one-line summary, or its title when it has none, as the producer wrote it.
   */
  latest: z
    .object({
      text: z.string(),
      sortAt: IsoTimestampSchema,
    })
    .nullable(),
});

/** Only the named scopes holding a listed item appear, in no particular order. */
export const InboxScopeSummariesResponseSchema = z.object({
  scopes: z.array(InboxScopeSummarySchema),
});

/** Expected-revision guard so a delayed client cannot overwrite a newer mutation. */
export const InboxMutationGuardSchema = z
  .object({
    expectedMutationRevision: z.number().int().min(0).optional(),
  })
  .strict();

/**
 * Full mark-read body: the revision watermark plus the mutation guard. Not
 * strict, so a server from before `settle` strips it and records the read.
 */
export const InboxMarkReadRequestSchema = z.object({
  ...InboxMutationGuardSchema.shape,
  /** Activity revision the client saw; read state is recorded at this watermark. */
  activityRevision: z.number().int().min(0).optional(),
  /**
   * The recipient has looked at the item: an informational one (a finished
   * session, a message) is resolved by that look, since it asked nothing
   * more of them. Ignored for an item that asks for a decision.
   */
  settle: z.boolean().optional(),
});

export const InboxSnoozeRequestSchema = InboxMutationGuardSchema.extend({
  snoozedUntil: IsoTimestampSchema,
}).strict();

export const InboxItemMutationResponseSchema = z
  .object({
    item: InboxItemSchema,
  })
  .strict();

/** Not strict, so a client from before a dropped field still archives. */
export const InboxArchiveRequestSchema = InboxMutationGuardSchema.strip();

/** Body of the `resolve` action: how the recipient settled the item, by going there or setting it aside. */
export const InboxResolveRequestSchema = InboxMutationGuardSchema.extend({
  reason: z.enum([InboxResolutionReason.Opened, InboxResolutionReason.Ignored]),
}).strip();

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
// Agent-composed messages
// ---------------------------------------------------------------------------

/**
 * One recipient as the sender named them: `INBOX_MESSAGE_SELF_RECIPIENT`
 * for the sender's own inbox, otherwise the email address of a member of
 * the sender's organization.
 */
const InboxMessageRecipientSchema = z
  .string()
  .trim()
  .min(1)
  .max(INBOX_MESSAGE_RECIPIENT_MAX_LENGTH);

/**
 * A message an agent composed on a member's request, posted to the
 * session the tool call ran in (`buildInboxMessagesPath`). `toolCallId`
 * names the tool call that sends it; with the session it keys the item, so
 * a retried call writes no second copy. The body is Markdown. `senderName`
 * is read for a service-account caller only, whose identity names no
 * person; a member's name comes from their own identity.
 */
export const InboxSendMessageRequestSchema = z.object({
  recipients: z
    .array(InboxMessageRecipientSchema)
    .min(1)
    .max(INBOX_MESSAGE_RECIPIENTS_MAX),
  title: z.string().trim().min(1).max(INBOX_TITLE_MAX_LENGTH),
  body: z.string().trim().min(1).max(INBOX_MESSAGE_BODY_MAX_LENGTH),
  toolCallId: IdSchema,
  senderName: z
    .string()
    .trim()
    .min(1)
    .max(INBOX_ACTOR_NAME_MAX_LENGTH)
    .optional(),
});

/**
 * How one recipient fared, keyed by the recipient as the request named
 * them. `status` is kept a plain string, not
 * `z.nativeEnum(InboxMessageDeliveryStatus)`, so an older client still
 * parses a status a newer server adds; clients compare against the enum and
 * read an unknown value as not delivered.
 */
export const InboxMessageDeliverySchema = z.object({
  recipient: z.string(),
  status: z.string(),
});

/** The item id every created copy shares; each recipient opens it in their own inbox. */
export const InboxSendMessageResponseSchema = z.object({
  itemId: z.string(),
  deliveries: z.array(InboxMessageDeliverySchema),
});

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

export const AttentionEventSchema = z.object({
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
  /**
   * Who resolved the request; set only on `AttentionResolved`. The daemon
   * names a resolver by id and display name; a verified `kind` or `email`
   * is the server's to write, so an event carries neither. A strict key
   * an older server rejects: the publisher sends it until a server
   * refuses a batch for it, then resends that batch without it and stops
   * sending it to that server.
   */
  actor: z
    .object({
      userId: IdSchema,
      name: z.string().min(1).max(INBOX_ACTOR_NAME_MAX_LENGTH).optional(),
    })
    .optional(),
});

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
 * content-free; they are not retried. `retryAfterMs` accompanies a batch
 * rejected for a disabled recipient: how long the daemon should hold off
 * before publishing for that organization again. A daemon from before the
 * field keeps its own, shorter pause.
 */
export const AttentionEventBatchResponseSchema = z
  .object({
    accepted: z.array(z.string()),
    duplicates: z.array(z.string()),
    rejected: z.array(AttentionEventRejectionSchema),
    retryAfterMs: z.number().int().min(0).optional(),
  })
  .strict();

export const AttentionPendingRequestSchema = z.object({
  requestKind: z.nativeEnum(AttentionRequestKind),
  requestId: IdSchema,
  sourceRevision: z.number().int().min(0),
  occurredAt: IsoTimestampSchema,
  toolCallId: IdSchema.optional(),
  parentSessionId: IdSchema.optional(),
  mission: AttentionMissionRefSchema.optional(),
  missionState: AttentionMissionStateSchema.optional(),
  display: AttentionDisplaySchema.optional(),
});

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

/** `retryAfterMs` accompanies `skipped: true`, as on the batch response. */
export const AttentionSnapshotResponseSchema = z
  .object({
    upserted: z.number().int().min(0),
    resolved: z.number().int().min(0),
    skipped: z.boolean(),
    retryAfterMs: z.number().int().min(0).optional(),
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
