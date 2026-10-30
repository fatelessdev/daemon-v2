import z from 'zod';

import { DaemonSoftwareFactoryMethod } from './enums';
import { JsonRpcBaseRequestSchema } from '../../shared';
import {
  validateSandboxEnvironmentTargetAliases,
  filterInvalidArrayEntries,
} from '../../shared/schemas';

const SoftwareFactoryWorkstreamStateSchema = z.enum([
  'draft',
  'active',
  'paused',
  // Retained for wire compatibility with older clients. New writes archive.
  'canceled',
  'archived',
]);
const SoftwareFactorySignalStatusSchema = z.enum([
  'new',
  'triaged',
  'duplicate',
  'ignored',
]);
const SoftwareFactoryChangeStatusSchema = z.enum([
  'pending',
  'in_progress',
  'in_review',
  'implemented',
  'completed',
  'failed',
  'skipped',
  'canceled',
  'declined',
]);
const SoftwareFactoryReviewDecisionSchema = z.enum([
  'approved',
  'declined',
  'commented',
]);
const SoftwareFactoryWorkstreamSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  goal: z.string(),
  /** Display icon: a core-ui icon registry name (e.g. `bar-chart`). */
  icon: z.string().optional(),
  state: SoftwareFactoryWorkstreamStateSchema,
  /**
   * Set only while the platform, not a user, has the workstream paused (e.g.
   * `computer_disk_full`); a plain string so new reasons stay readable.
   */
  pausedReason: z.string().optional(),
  userId: z.string().optional(),
  /**
   * Human who created the workstream; may equal `userId`. When `userId` is a
   * service account, this is the only link to that human. Absent when a
   * service account created the workstream on its own.
   */
  createdByOperatorUserId: z.string().optional(),
  /**
   * Team the workstream is attributed to. A label, not a visibility control:
   * every workstream is readable by its whole org.
   */
  owningTeamId: z.string().optional(),
  /** Orchestrator session id of the mission the workstream was created for. */
  missionId: z.string().optional(),
  /**
   * Retired: workstreams are org-visible, so the backend no longer reports an
   * access mode. Present only on rows written before the mode was retired, and
   * kept in the schema because the protocol forbids removing a field.
   */
  accessMode: z.enum(['team', 'private']).optional().catch(undefined),
  creationSessionId: z.string().optional(),
  /**
   * Daemon machine that hosts this workstream's execution (worker pool,
   * automations): a computer id, or `local` for a desktop
   * daemon. Absent on rows created before host binding existed.
   */
  machineId: z.string().optional(),
  /** Immutable execution-template target for this workstream. */
  executionTemplateId: z.string().optional(),
  connectors: z.array(z.unknown()),
  repos: z.array(z.string()),
  workerConcurrency: z.number().int(),
  stewardConcurrency: z.number().int().optional(),
  dashboardPort: z.number().int().optional(),
  /** Open-work caps; absent means no cap. */
  taskLimit: z.number().int().optional(),
  specLimit: z.number().int().optional(),
  prLimit: z.number().int().optional(),
  /** Public URL of the workstream's published Conjure dashboard site. */
  dashboardUrl: z.string().optional(),
  /**
   * Self-contained dashboard HTML, present when the workstream has no
   * published site. `dashboardUrl` takes precedence when both exist.
   */
  dashboardHtml: z.string().optional(),
  /** Pause proposed changes for human approval before investigation. */
  requireChangeApproval: z.boolean().optional(),
  /** Pause completed investigation specifications for human approval. */
  requireApproval: z.boolean(),
  /** Merge eligible implementation pull requests without human intervention. */
  autoMerge: z.boolean().optional(),
  reviewers: z.array(z.string()),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Soft-delete timestamp; only present on `list` with `includeDeleted`. */
  deletedAt: z.string().optional(),
});
const SoftwareFactorySignalSchema = z.object({
  id: z.string(),
  workstreamId: z.string(),
  source: z.string(),
  externalId: z.string().optional(),
  fingerprint: z.string(),
  title: z.string(),
  summary: z.string(),
  payload: z.unknown().optional(),
  status: SoftwareFactorySignalStatusSchema,
  changeId: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const SoftwareFactoryChangeSchema = z.object({
  id: z.string(),
  workstreamId: z.string(),
  title: z.string(),
  description: z.string(),
  status: SoftwareFactoryChangeStatusSchema,
  result: z.string().optional(),
  error: z.string().optional(),
  sessionId: z.string().optional(),
  workerId: z.string().optional(),
  retryCount: z.number().int(),
  claimedAt: z.string().optional(),
  completedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const SoftwareFactoryActivitySchema = z.object({
  id: z.string(),
  changeId: z.string(),
  workstreamId: z.string(),
  kind: z.enum(['change_review', 'investigation', 'implementation', 'steward']),
  status: z.enum(['pending', 'in_progress', 'completed', 'failed', 'canceled']),
  reviewStatus: z
    .enum(['awaiting', 'approved', 'declined', 'commented'])
    .optional()
    .catch(undefined),
  reviewComment: z.string().optional(),
  reviewedAt: z.string().optional(),
  reviewerId: z.string().optional(),
  result: z.string().optional(),
  error: z.string().optional(),
  sessionId: z.string().optional(),
  workerId: z.string().optional(),
  retryCount: z.number().int(),
  parentActivityId: z.string().optional(),
  claimedAt: z.string().optional(),
  completedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const SoftwareFactoryEventSchema = z.object({
  id: z.string(),
  workstreamId: z.string(),
  /**
   * Set when the event is the record of a decision about one change, which is
   * what makes a change's history readable back. Absent on workstream-wide
   * events, on lifecycle transitions that already have an activity row, and on
   * every event written before the column existed.
   */
  changeId: z.string().optional(),
  severity: z.enum(['info', 'warning', 'error']),
  stage: z.enum(['intake', 'triage', 'worker', 'health', 'system']),
  title: z.string(),
  detail: z.string().optional(),
  read: z.boolean(),
  /** Reports folded into this unread row; absent means reported once. */
  occurrenceCount: z.number().int().optional(),
  /** First folded report; `createdAt` is then the latest one. */
  firstSeenAt: z.string().optional(),
  createdAt: z.string(),
});

// The row shapes above mirror the canonical store data-model schemas in
// `@factory/common/api/software-factory` field for field, by hand: this package
// carries the wire protocol and must not depend on `@factory/common`, so the two
// are kept in sync rather than shared. A field added there and not here is
// silently stripped from every daemon response. What the entries below omit on
// purpose is only server-side or worker-claim internals.

export const SfWorkstreamEntrySchema = SoftwareFactoryWorkstreamSchema.describe(
  'Workstream row as served by the org-scoped backend store.'
);

/**
 * Raw intake item (issue, alert, feedback) awaiting or resolved by triage.
 * The raw `payload` JSON stays server-side to keep list responses small.
 */
export const SfSignalEntrySchema = SoftwareFactorySignalSchema.omit({
  payload: true,
});

/** Change row minus worker-claim bookkeeping (worker id, retries, claims). */
export const SfChangeEntrySchema = SoftwareFactoryChangeSchema.omit({
  sessionId: true,
  workerId: true,
  retryCount: true,
  claimedAt: true,
});

/**
 * One review or droid work run on a change, joined with the parent change
 * title/description for display; worker-claim bookkeeping (worker id,
 * retries, claims) is omitted.
 */
export const SfActivityEntrySchema = SoftwareFactoryActivitySchema.omit({
  workerId: true,
  retryCount: true,
  claimedAt: true,
}).extend({
  changeTitle: z.string(),
  changeDescription: z.string(),
});

export const SfEventEntrySchema = SoftwareFactoryEventSchema.describe(
  'Notification feed event row as served by the org-scoped backend store.'
);

// LIST_WORKSTREAMS
const DaemonSfListWorkstreamsRequestParamsSchema = z.object({
  state: SoftwareFactoryWorkstreamStateSchema.optional(),
});

export const DaemonSfListWorkstreamsRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSoftwareFactoryMethod.LIST_WORKSTREAMS),
    params: DaemonSfListWorkstreamsRequestParamsSchema,
  });

export const DaemonSfListWorkstreamsResultSchema = z.object({
  workstreams: filterInvalidArrayEntries(SfWorkstreamEntrySchema),
});

// GET_WORKSTREAM
const DaemonSfGetWorkstreamRequestParamsSchema = z.object({
  idOrSlug: z.string(),
});

export const DaemonSfGetWorkstreamRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSoftwareFactoryMethod.GET_WORKSTREAM),
    params: DaemonSfGetWorkstreamRequestParamsSchema,
  });

export const DaemonSfGetWorkstreamResultSchema = z.object({
  /** Absent when no workstream matches. */
  workstream: SfWorkstreamEntrySchema.optional().catch(undefined),
});

// CREATE_WORKSTREAM - creates a draft workstream row
const DaemonSfCreateWorkstreamRequestParamsSchema = z
  .object({
    title: z.string(),
    goal: z.string(),
    slug: z.string().optional(),
    /**
     * Deprecated: ownership is derived daemon-side from the authenticated
     * connection principal. Accepted but ignored (protocol fields cannot be
     * removed).
     */
    userId: z.string().optional(),
    /**
     * Team to attribute the workstream to. When set, the backend validates the
     * acting principal is linked to this team, stamps it, and issues the owner
     * grant. It does not restrict who can read the workstream.
     */
    owningTeamId: z.string().optional(),
    /** Orchestrator session id of the mission the workstream is created for. */
    missionId: z.string().optional(),
    /**
     * Accepted and ignored: workstreams are visible to the whole org, so the
     * daemon drops this rather than forwarding it. Kept in the schema because the
     * protocol forbids removing a field, and so an older client still validates.
     */
    accessMode: z.enum(['team', 'private']).optional(),
    /** Creation session that owns the bootstrap interview. */
    creationSessionId: z.string().optional(),
    /** Immutable template target for automations and fresh worker Computers. */
    executionTemplateId: z.string().optional(),
    /** Canonical input alias; clients encode executionTemplateId for older daemons. */
    environmentId: z.string().trim().min(1).optional(),
    connectors: z.array(z.unknown()).optional(),
    repos: z.array(z.string()).optional(),
    workerConcurrency: z.number().optional(),
    stewardConcurrency: z.number().optional(),
    /** Open-work caps; absent means no cap. */
    taskLimit: z.number().int().min(1).optional(),
    specLimit: z.number().int().min(1).optional(),
    prLimit: z.number().int().min(1).optional(),
    requireChangeApproval: z.boolean().optional(),
    requireApproval: z.boolean().optional(),
    autoMerge: z.boolean().optional(),
    reviewers: z.array(z.string()).optional(),
  })
  .superRefine(validateSandboxEnvironmentTargetAliases);

export const DaemonSfCreateWorkstreamRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSoftwareFactoryMethod.CREATE_WORKSTREAM),
    params: DaemonSfCreateWorkstreamRequestParamsSchema,
  });

export const DaemonSfCreateWorkstreamResultSchema = z.object({
  workstream: SfWorkstreamEntrySchema,
});

// UPDATE_WORKSTREAM - state transitions are validated daemon-side
const DaemonSfUpdateWorkstreamRequestParamsSchema = z.object({
  idOrSlug: z.string(),
  /** New state; transitions validated by the store client. */
  state: SoftwareFactoryWorkstreamStateSchema.optional(),
  title: z.string().optional(),
  /** Team attribution only; `null` removes the owning team. */
  owningTeamId: z.string().trim().min(1).max(128).nullable().optional(),
  /** Mission (orchestrator session) link; `null` detaches the workstream. */
  missionId: z.string().trim().min(1).max(128).nullable().optional(),
  goal: z.string().optional(),
  /** Core-ui icon registry name (e.g. `bar-chart`); `null` clears the icon. */
  icon: z.string().nullable().optional(),
  /**
   * Deprecated and ignored: ownership is immutable after creation (worker
   * dispatch is gated on it). Kept only because protocol fields cannot be
   * removed.
   */
  userId: z.string().optional(),
  /** Creation session that owns the bootstrap interview. */
  creationSessionId: z.string().optional(),
  connectors: z.array(z.unknown()).optional(),
  repos: z.array(z.string()).optional(),
  workerConcurrency: z.number().optional(),
  stewardConcurrency: z.number().optional(),
  dashboardPort: z.number().optional(),
  /** Open-work caps; `null` removes the cap. */
  taskLimit: z.number().int().min(1).nullable().optional(),
  specLimit: z.number().int().min(1).nullable().optional(),
  prLimit: z.number().int().min(1).nullable().optional(),
  dashboardUrl: z.string().optional(),
  dashboardHtml: z.string().optional(),
  requireChangeApproval: z.boolean().optional(),
  requireApproval: z.boolean().optional(),
  autoMerge: z.boolean().optional(),
  reviewers: z.array(z.string()).optional(),
});

export const DaemonSfUpdateWorkstreamRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSoftwareFactoryMethod.UPDATE_WORKSTREAM),
    params: DaemonSfUpdateWorkstreamRequestParamsSchema,
  });

export const DaemonSfUpdateWorkstreamResultSchema = z.object({
  workstream: SfWorkstreamEntrySchema,
});

// DELETE_WORKSTREAM - full deletion: backend store rows (cascade), linked
// local automations, and the workstream directory. Only archived workstreams.
const DaemonSfDeleteWorkstreamRequestParamsSchema = z.object({
  idOrSlug: z.string(),
});

export const DaemonSfDeleteWorkstreamRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSoftwareFactoryMethod.DELETE_WORKSTREAM),
    params: DaemonSfDeleteWorkstreamRequestParamsSchema,
  });

export const DaemonSfDeleteWorkstreamResultSchema = z.object({
  /** The workstream row as it was before deletion. */
  workstream: SfWorkstreamEntrySchema,
  /** Number of local automation scaffolds removed alongside the workstream. */
  automationsDeleted: z.number(),
  /** Whether the workstream directory existed and was removed. */
  workstreamDirDeleted: z.boolean(),
  /** Number of linked remote (backend-scheduled) automations that were soft-deleted. */
  remoteAutomationsDeleted: z.number().optional(),
});

// LIST_EVENTS - the Software Factory inbox feed
const DaemonSfListEventsRequestParamsSchema = z.object({
  /** When omitted, events across all workstreams are returned. */
  workstreamIdOrSlug: z.string().optional(),
  unreadOnly: z.boolean().optional(),
  limit: z.number().optional(),
});

export const DaemonSfListEventsRequestSchema = JsonRpcBaseRequestSchema.extend({
  method: z.literal(DaemonSoftwareFactoryMethod.LIST_EVENTS),
  params: DaemonSfListEventsRequestParamsSchema,
});

export const DaemonSfListEventsResultSchema = z.object({
  events: filterInvalidArrayEntries(SfEventEntrySchema),
});

// MARK_EVENTS_READ
const DaemonSfMarkEventsReadRequestParamsSchema = z.object({
  workstreamIdOrSlug: z.string(),
  /** When omitted, all unread events for the workstream are marked read. */
  eventIds: z.array(z.string()).optional(),
});

export const DaemonSfMarkEventsReadRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSoftwareFactoryMethod.MARK_EVENTS_READ),
    params: DaemonSfMarkEventsReadRequestParamsSchema,
  });

export const DaemonSfMarkEventsReadResultSchema = z.object({
  marked: z.number(),
});

// MARK_EVENTS_UNREAD
const DaemonSfMarkEventsUnreadRequestParamsSchema = z.object({
  workstreamIdOrSlug: z.string(),
  eventIds: z.array(z.string()),
});

export const DaemonSfMarkEventsUnreadRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSoftwareFactoryMethod.MARK_EVENTS_UNREAD),
    params: DaemonSfMarkEventsUnreadRequestParamsSchema,
  });

export const DaemonSfMarkEventsUnreadResultSchema = z.object({
  marked: z.number(),
});

// LIST_SIGNALS - raw intake items feeding triage
const DaemonSfListSignalsRequestParamsSchema = z.object({
  /** When omitted, signals across all workstreams are returned. */
  workstreamIdOrSlug: z.string().optional(),
  status: SoftwareFactorySignalStatusSchema.optional(),
  limit: z.number().optional(),
});

export const DaemonSfListSignalsRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonSoftwareFactoryMethod.LIST_SIGNALS),
    params: DaemonSfListSignalsRequestParamsSchema,
  }
);

export const DaemonSfListSignalsResultSchema = z.object({
  signals: filterInvalidArrayEntries(SfSignalEntrySchema),
});

// LIST_CHANGES
const DaemonSfListChangesRequestParamsSchema = z.object({
  /** When omitted, changes across all workstreams are returned. */
  workstreamIdOrSlug: z.string().optional(),
  status: SoftwareFactoryChangeStatusSchema.optional(),
  limit: z.number().optional(),
});

export const DaemonSfListChangesRequestSchema = JsonRpcBaseRequestSchema.extend(
  {
    method: z.literal(DaemonSoftwareFactoryMethod.LIST_CHANGES),
    params: DaemonSfListChangesRequestParamsSchema,
  }
);

export const DaemonSfListChangesResultSchema = z.object({
  changes: filterInvalidArrayEntries(SfChangeEntrySchema),
});

// LIST_ACTIVITIES - review queue and per-change work history
const DaemonSfListActivitiesRequestParamsSchema = z.object({
  /** When omitted, activities across all workstreams are returned. */
  workstreamIdOrSlug: z.string().optional(),
  changeId: z.string().optional(),
  /** Only activities awaiting human review (the inbox review queue). */
  awaitingReviewOnly: z.boolean().optional(),
  limit: z.number().optional(),
});

export const DaemonSfListActivitiesRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSoftwareFactoryMethod.LIST_ACTIVITIES),
    params: DaemonSfListActivitiesRequestParamsSchema,
  });

export const DaemonSfListActivitiesResultSchema = z.object({
  activities: filterInvalidArrayEntries(SfActivityEntrySchema),
});

// RESOLVE_ACTIVITY_REVIEW - approve / decline / comment on an awaiting activity
const DaemonSfResolveActivityReviewRequestParamsSchema = z.object({
  activityId: z.string(),
  decision: SoftwareFactoryReviewDecisionSchema,
  comment: z.string().optional(),
});

export const DaemonSfResolveActivityReviewRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSoftwareFactoryMethod.RESOLVE_ACTIVITY_REVIEW),
    params: DaemonSfResolveActivityReviewRequestParamsSchema,
  });

export const DaemonSfResolveActivityReviewResultSchema = z.object({
  activity: SfActivityEntrySchema,
  /** Follow-up activity queued by an approved or commented decision. */
  followUpActivity: SfActivityEntrySchema.optional().catch(undefined),
});

const DaemonSfPublishWorkstreamContentRequestParamsSchema = z.object({
  workstreamId: z.string(),
  expectedGeneration: z.number().int().nonnegative(),
});

export const DaemonSfPublishWorkstreamContentRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSoftwareFactoryMethod.PUBLISH_WORKSTREAM_CONTENT),
    params: DaemonSfPublishWorkstreamContentRequestParamsSchema,
  });

export const DaemonSfPublishWorkstreamContentResultSchema = z.object({
  generation: z.number().int().positive(),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  workstreamDir: z.string(),
});

const DaemonSfHydrateWorkstreamContentRequestParamsSchema = z.object({
  workstreamId: z.string(),
});

export const DaemonSfHydrateWorkstreamContentRequestSchema =
  JsonRpcBaseRequestSchema.extend({
    method: z.literal(DaemonSoftwareFactoryMethod.HYDRATE_WORKSTREAM_CONTENT),
    params: DaemonSfHydrateWorkstreamContentRequestParamsSchema,
  });

export const DaemonSfHydrateWorkstreamContentResultSchema = z.object({
  generation: z.number().int().nonnegative(),
  fileCount: z.number().int().nonnegative(),
  totalBytes: z.number().int().nonnegative(),
  workstreamDir: z.string(),
  /**
   * Version of the builtin creation template compiled into the responding
   * daemon, which is the version a regeneration session on this runtime can
   * stamp. Not the version stamped on the workstream row. Absent from daemons
   * that predate the field.
   */
  builtinSkillsTemplateVersion: z.number().int().positive().optional(),
});
