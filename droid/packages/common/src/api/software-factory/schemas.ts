import { z } from 'zod';

import { SoftwareFactoryWorkstreamProposalSchema } from '@factory/droid-sdk-core/protocol/droid/schemas/cli';
import { wireRole } from '@factory/droid-sdk-core/protocol/shared/wire-role';

import {
  SOFTWARE_FACTORY_CREATION_MAX_REVISIONS,
  SOFTWARE_FACTORY_CREATION_REVIEW_MAX_ARTIFACTS,
  SOFTWARE_FACTORY_CREATION_SPECIFICATION_MAX_CHARS,
  SOFTWARE_FACTORY_ACTIVITY_FINGERPRINT_MAX_CHARS,
  SOFTWARE_FACTORY_ACTIVITY_RESULT_MAX_CHARS,
  SOFTWARE_FACTORY_MEMORY_STAGES,
  SOFTWARE_FACTORY_PORTABLE_MAX_FILE_BYTES,
  SOFTWARE_FACTORY_PORTABLE_MAX_FILE_COUNT,
  SOFTWARE_FACTORY_PORTABLE_MAX_SERIALIZED_SNAPSHOT_BYTES,
  SOFTWARE_FACTORY_PORTABLE_MAX_TOTAL_BYTES,
  SOFTWARE_FACTORY_PORTABLE_STATE_TOO_LARGE_CODE,
  SOFTWARE_FACTORY_PULL_REQUEST_METADATA_MAX_URLS,
  SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BASE64_BYTES,
  SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BYTES,
  SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_COUNT,
  SOFTWARE_FACTORY_STORE_MAX_ITEMS,
  SOFTWARE_FACTORY_WORKSTREAM_OPEN_WORK_LIMIT_MAX,
} from './constants';
import {
  SoftwareFactoryCreationOutcome,
  SoftwareFactoryCreationStatus,
  SoftwareFactoryCreationStep,
  SoftwareFactoryActivityKind,
  SoftwareFactoryActivityStatus,
  SoftwareFactoryChangeCloseReason,
  SoftwareFactoryChangeStatus,
  SoftwareFactoryEventSeverity,
  SoftwareFactoryMemoryReadKind,
  SoftwareFactoryGoalStatus,
  SoftwareFactoryPullRequestState,
  SoftwareFactoryReviewStatus,
  SoftwareFactoryScopeLevel,
  SoftwareFactorySignalEvidenceKind,
  SoftwareFactorySignalStatus,
  SoftwareFactoryStewardIntent,
  SoftwareFactoryStewardOutcome,
  SoftwareFactoryStoreOpErrorCode,
  SoftwareFactoryWorkstreamStage,
  SoftwareFactoryWorkstreamState,
} from './enums';
import {
  SandboxEnvironmentTargetSelectorConstraintSchema,
  SandboxEnvironmentSelectorAliasConstraintSchema,
} from '../v0/environments/schemas';

export const SoftwareFactoryRangeSchema = z.enum(['7d', '30d', '90d']);

export const SoftwareFactoryWorkstreamActivateRequestSchema = z
  .object({
    // The caller's own session. Only the workstream's creation session defers
    // detaching its creation Computer until its final response is saved.
    sessionId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const SoftwareFactoryMetricsQuerySchema = z
  .object({
    repoFullNames: z.array(z.string().trim().min(1).max(300)).optional(),
    range: SoftwareFactoryRangeSchema.optional().default('7d'),
  })
  .strict();

/**
 * Query for a workstream's aggregated run labels. Defaults to a 30-day window,
 * the standard Labels readout horizon.
 */
export const SoftwareFactoryWorkstreamLabelsQuerySchema = z
  .object({
    range: SoftwareFactoryRangeSchema.optional().default('30d'),
  })
  .strict();

export const SoftwareFactoryRepoGroupSchema = z
  .object({
    id: z.string().trim().min(1).max(128),
    name: z.string().trim().min(1).max(80),
    repoFullNames: z.array(z.string().trim().min(1).max(300)).min(1).max(500),
    createdAt: z.string().optional(),
    updatedAt: z.string().optional(),
  })
  .strict();

export const SoftwareFactoryRepoGroupsConfigSchema = z
  .object({
    groups: z.array(SoftwareFactoryRepoGroupSchema).max(50),
    defaultGroupId: z.string().trim().min(1).max(128).nullable(),
  })
  .strict();

export const SoftwareFactoryTriageInputReportSchema = z
  .object({
    automationId: z.string().min(1),
    runId: z.string().min(1),
    messagesConsumed: z.number().int().nonnegative(),
    occurredAt: z.number().int().positive(),
  })
  .strict();

export const SoftwareFactoryTriageInputReportResponseSchema = z.object({
  ok: z.literal(true),
});

/**
 * @deprecated Contract of the legacy pull-request-metadata compatibility
 * route, kept until the supported desktop minimum version calls
 * `POST /api/v1/pull-requests/metadata` instead.
 */
export const SoftwareFactoryPullRequestMetadataRequestSchema = z
  .object({
    urls: z
      .array(z.string().url())
      .max(SOFTWARE_FACTORY_PULL_REQUEST_METADATA_MAX_URLS),
  })
  .strict();

/**
 * @deprecated See `SoftwareFactoryPullRequestMetadataRequestSchema`.
 */
export const SoftwareFactoryPullRequestMetadataResponseSchema = z
  .object({
    pullRequests: z
      .array(
        z
          .object({
            body: z.string().nullable(),
            state: z.string().min(1),
            title: z.string().min(1).max(500),
            url: z.string().url().max(2048),
          })
          .strict()
      )
      .max(SOFTWARE_FACTORY_PULL_REQUEST_METADATA_MAX_URLS),
    unavailableUrls: z
      .array(z.string().url().max(2048))
      .max(SOFTWARE_FACTORY_PULL_REQUEST_METADATA_MAX_URLS),
  })
  .strict();

/**
 * @deprecated Contract of the legacy pull-request-titles compatibility
 * route, kept until the supported desktop minimum version calls
 * `POST /api/v1/pull-requests/metadata` instead.
 */
export const SoftwareFactoryPullRequestTitlesRequestSchema = z
  .object({
    urls: z.array(z.string().url().max(2048)).max(100),
  })
  .strict();

/** @deprecated See `SoftwareFactoryPullRequestTitlesRequestSchema`. */
export const SoftwareFactoryPullRequestTitlesResponseSchema = z
  .object({
    pullRequests: z
      .array(
        z
          .object({
            openedAt: z.string().datetime(),
            state: z.nativeEnum(SoftwareFactoryPullRequestState),
            url: z.string().url().max(2048),
            title: z.string().min(1).max(500),
          })
          .strict()
      )
      .max(100),
  })
  .strict();

// ── Store data model (workstreams, signals, changes, activities, events) ──
//
// Canonical Software Factory data model, served by the org-scoped batch
// store endpoint `POST /api/v1/software-factory/store`. Row shapes mirror
// the store rows used by the daemon/CLI flow; timestamps are ISO-8601
// strings. The endpoint is a thin generic executor: clients compose domain
// verbs (claims, CAS updates, review fan-out, dedup) out of the batch
// operations below, and all business logic lives client-side in
// `@factory/software-factory-db`.

const SoftwareFactoryWorkstreamStateSchema = z.nativeEnum(
  SoftwareFactoryWorkstreamState
);

const SoftwareFactorySignalStatusSchema = z.nativeEnum(
  SoftwareFactorySignalStatus
);

const SoftwareFactorySignalEvidenceKindSchema = z.nativeEnum(
  SoftwareFactorySignalEvidenceKind
);

const SoftwareFactoryChangeStatusSchema = z.nativeEnum(
  SoftwareFactoryChangeStatus
);

const SoftwareFactoryChangeCloseReasonSchema = z.nativeEnum(
  SoftwareFactoryChangeCloseReason
);

const SoftwareFactoryActivityKindSchema = z.nativeEnum(
  SoftwareFactoryActivityKind
);

const SoftwareFactoryActivityStatusSchema = z.nativeEnum(
  SoftwareFactoryActivityStatus
);

const SoftwareFactoryReviewStatusSchema = z.nativeEnum(
  SoftwareFactoryReviewStatus
);

const SoftwareFactoryStewardOutcomeSchema = z.nativeEnum(
  SoftwareFactoryStewardOutcome
);

const SoftwareFactoryStewardIntentSchema = z.nativeEnum(
  SoftwareFactoryStewardIntent
);

const SoftwareFactoryEventSeveritySchema = z.nativeEnum(
  SoftwareFactoryEventSeverity
);

const SoftwareFactoryWorkstreamStageSchema = z.nativeEnum(
  SoftwareFactoryWorkstreamStage
);

const SoftwareFactoryMemoryStageSchema = z.enum(SOFTWARE_FACTORY_MEMORY_STAGES);

export const SoftwareFactoryStoreOpErrorCodeSchema = z.nativeEnum(
  SoftwareFactoryStoreOpErrorCode
);

/**
 * Historical per-workstream access mode. Retired: every workstream is visible
 * to its whole organization, so the value is no longer read or written. The
 * literals survive only so a create request from an older daemon still
 * validates instead of being rejected as an unknown field. Module-local for the
 * same reason: nothing outside this file has a mode to name any more.
 */
const SoftwareFactoryWorkstreamAccessModeSchema = z.enum(['team', 'private']);

export const SoftwareFactoryWorkstreamSchema = z.object({
  id: z.string(),
  slug: z.string(),
  title: z.string(),
  goal: z.string(),
  /** Display icon: a core-ui icon registry name (e.g. `bar-chart`). */
  icon: z.string().optional(),
  state: SoftwareFactoryWorkstreamStateSchema,
  /**
   * Set only while the platform, not a user, has the workstream paused: a
   * `SoftwareFactoryWorkstreamPausedReason`. The store clears it on every
   * state change. Read as a plain string so a reason added later still parses
   * on older readers, which treat it as unknown.
   */
  pausedReason: z.string().optional(),
  userId: z.string().optional(),
  /**
   * Team the workstream is attributed to. A routing/ownership label, not a
   * visibility control: every workstream is readable by its whole org.
   */
  owningTeamId: z.string().optional(),
  /**
   * Orchestrator session id of the Missions 2.0 mission this workstream was
   * created for. Absent for workstreams created outside a mission.
   */
  missionId: z.string().optional(),
  /**
   * Human who created the workstream; may equal `userId`. When `userId` is a
   * service account, this is the only link to that human. Absent when a
   * service account created the workstream on its own.
   */
  createdByOperatorUserId: z.string().optional(),
  creationSessionId: z.string().optional(),
  /**
   * Daemon machine that hosts this workstream's execution (worker pool,
   * automations): a computer id, or `local` for a desktop
   * daemon. Absent on rows created before host binding existed.
   */
  machineId: z.string().optional(),
  /**
   * Immutable execution target for template-backed workstreams. When set,
   * automations and workers provision fresh Computers from this template.
   */
  executionTemplateId: z.string().optional(),
  connectors: z.array(z.unknown()),
  repos: z.array(z.string()),
  workerConcurrency: z.number().int(),
  // Optional on the wire for protocol back-compat (added after the initial
  // workstream schema); the backend column is NOT NULL so responses always
  // include it.
  stewardConcurrency: z.number().int().optional(),
  dashboardPort: z.number().int().optional(),
  /** Max changes accepted but not merged before triage waits. Absent = no cap. */
  taskLimit: z.number().int().optional(),
  /** Max specs awaiting approval before triage stops writing them. Absent = no cap. */
  specLimit: z.number().int().optional(),
  /** Max open PRs before workers wait for one to merge or close. Absent = no cap. */
  prLimit: z.number().int().optional(),
  /**
   * Public URL of the workstream's published Conjure dashboard site
   * (`https://sf-<workstream-id>.conjure.factory.ai`). Absent until the first
   * `droid sf dashboard-publish` succeeds.
   */
  dashboardUrl: z.string().optional(),
  dashboardHtml: z.string().optional(),
  // Optional on the wire for protocol back-compat. The backend column is NOT
  // NULL, so responses from upgraded backends always include it.
  requireChangeApproval: z.boolean().optional(),
  /** Pause completed investigation specifications for human approval. */
  requireApproval: z.boolean(),
  /** Merge eligible implementation pull requests without human intervention. */
  autoMerge: z.boolean().optional(),
  reviewers: z.array(z.string()),
  /**
   * Version of the builtin creation template that authored this workstream's
   * generated `skills/`. Absent both on the wire from an older backend and on
   * rows written before stamping existed; the pool must treat "absent" as
   * unknown rather than current.
   */
  skillsTemplateVersion: z.number().int().min(0).max(100_000).optional(),
  /**
   * Opts the workstream out of automatic skill regeneration. Optional on the
   * wire for protocol back-compat; the backend column is NOT NULL, so
   * responses from upgraded backends always include it.
   */
  skillsRegenerationPinned: z.boolean().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
  /** Soft-delete timestamp; only present on `list` with `includeDeleted`. */
  deletedAt: z.string().optional(),
});

/** Store row ids (Postgres `uuid` columns); accepts any UUID version. */
export const StoreUuidSchema = z.string().uuid();

export const SoftwareFactoryWorkstreamActivateResponseSchema = z.object({
  workstream: SoftwareFactoryWorkstreamSchema,
  // True when detaching the creation Computer from the workstream waits for
  // the creation session's saved final response. The Computer is retained
  // either way. Optional so a CLI can read responses from older backends.
  creationDetachmentPending: z.boolean().optional(),
});

const StoreIsoTimestampSchema = z.string().datetime({ offset: true });

/** Scope supplied by the creation entry point and retained on every checkpoint. */
export const SoftwareFactoryCreationScopeSchema = z
  .object({
    workstreamId: StoreUuidSchema,
    requestId: StoreUuidSchema,
    sessionId: z.string().trim().min(1).max(128),
  })
  .strict();

/** Structured answer to the single AskUser proposal question. */
export const SoftwareFactoryWorkstreamProposalAnswerSchema = z
  .object({
    decision: z.enum(['approve', 'request_changes', 'cancel']),
    proposal: SoftwareFactoryWorkstreamProposalSchema,
  })
  .strict();

const SoftwareFactoryCreationCheckpointFields = {
  /** Human DRI selected in the proposal; independent of the execution owner. */
  driUserId: z.string().trim().min(1).max(128).optional(),
  step: z.nativeEnum(SoftwareFactoryCreationStep),
  status: z.nativeEnum(SoftwareFactoryCreationStatus),
  /** Supporting explanation; never determines the UI state or headline. */
  message: z.string().trim().min(1).max(160),
  outcome: z.nativeEnum(SoftwareFactoryCreationOutcome).optional(),
  /** Parallel setup evidence, separate from ordered output-review milestones. */
  setup: z
    .object({
      intake: z.enum(['building', 'created', 'error']).optional(),
      triage: z.enum(['building', 'created', 'error']).optional(),
      worker: z.enum(['building', 'created', 'error']).optional(),
      steward: z.enum(['building', 'created', 'error']).optional(),
    })
    .strict()
    .optional(),
  /** Actual objects produced by this step, not inferred successes or counts. */
  artifacts: z
    .array(
      z.discriminatedUnion('kind', [
        z.object({ kind: z.literal('signal'), id: StoreUuidSchema }).strict(),
        z.object({ kind: z.literal('change'), id: StoreUuidSchema }).strict(),
        z.object({ kind: z.literal('activity'), id: StoreUuidSchema }).strict(),
        z
          .object({
            kind: z.literal('automation'),
            id: z.string().trim().min(1).max(128),
          })
          .strict(),
        z
          .object({
            kind: z.literal('session'),
            id: z.string().trim().min(1).max(128),
          })
          .strict(),
      ])
    )
    .max(20),
  /** Test-run specification markdown shown above the changes at the review gate. */
  specification: z
    .string()
    .trim()
    .min(1)
    .max(SOFTWARE_FACTORY_CREATION_SPECIFICATION_MAX_CHARS)
    .optional(),
};

/** Persisted presentation state. It cannot grant review or execution permission. */
export const SoftwareFactoryCreationProgressSchema =
  SoftwareFactoryCreationScopeSchema.extend({
    type: z.literal('workstream_creation'),
    version: z.literal(1),
    revision: z
      .number()
      .int()
      .min(1)
      .max(SOFTWARE_FACTORY_CREATION_MAX_REVISIONS),
    ...SoftwareFactoryCreationCheckpointFields,
  }).strict();

/** Compare-and-append command; zero starts a new creation journal. */
export const SoftwareFactoryCreationProgressInputSchema =
  SoftwareFactoryCreationScopeSchema.extend({
    expectedRevision: z
      .number()
      .int()
      .min(0)
      .max(SOFTWARE_FACTORY_CREATION_MAX_REVISIONS - 1),
    ...SoftwareFactoryCreationCheckpointFields,
  }).strict();

/**
 * Lowercase alphanumerics and inner dashes, matching what the store client
 * derives from titles. Uuid-shaped slugs are additionally rejected because
 * idOrSlug lookups route uuid-shaped strings to id lookups, which would make
 * such a slug unresolvable (or let it shadow another workstream's id).
 */
const WorkstreamSlugSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(
    /^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/,
    'Slug must be lowercase alphanumerics and dashes'
  )
  .refine((slug) => !StoreUuidSchema.safeParse(slug).success, {
    message: 'Slug must not be uuid-shaped',
  });

const nonEmptyUpdate = (data: object) => Object.keys(data).length > 0;
const UPDATE_REFINE = { message: 'At least one field must be provided' };

const WorkstreamOpenWorkLimitSchema = z
  .number()
  .int()
  .min(1)
  .max(SOFTWARE_FACTORY_WORKSTREAM_OPEN_WORK_LIMIT_MAX);

const WorkstreamPrincipalIdSchema = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);

/** Saving this configuration never authorizes provisioning or execution. */
const SoftwareFactoryDraftEnvironmentCommandSchema = z.discriminatedUnion(
  'kind',
  [
    z
      .object({ kind: z.literal('template'), templateId: StoreUuidSchema })
      .strict(),
    z
      .object({
        kind: z.literal('computer'),
        computerId: StoreUuidSchema,
      })
      .strict(),
  ]
);

const SoftwareFactoryDraftEnvironmentRequestFieldsSchema = z.discriminatedUnion(
  'kind',
  [
    SoftwareFactoryDraftEnvironmentCommandSchema.options[0].strip(),
    SoftwareFactoryDraftEnvironmentCommandSchema.options[1].strip(),
    z
      .object({
        kind: z.literal('environment'),
        environmentId: StoreUuidSchema,
      })
      .strip(),
  ]
);

const [firstDraftTargetFields, ...remainingDraftTargetFields] =
  SoftwareFactoryDraftEnvironmentRequestFieldsSchema.options;
export const SoftwareFactoryDraftCreateRequestSchema = z
  .object({
    requestId: StoreUuidSchema,
    title: z.string().trim().max(500).default(''),
    goal: z.string().trim().max(5000).default(''),
    runAsId: WorkstreamPrincipalIdSchema,
    environment: z
      .discriminatedUnion('kind', [
        firstDraftTargetFields.passthrough(),
        ...remainingDraftTargetFields.map((fields) => fields.passthrough()),
      ])
      .superRefine((target, context) => {
        const result =
          SandboxEnvironmentTargetSelectorConstraintSchema.safeParse(target);
        if (!result.success)
          for (const issue of result.error.issues) context.addIssue(issue);
      })
      .transform((target, context) => {
        const result =
          SoftwareFactoryDraftEnvironmentRequestFieldsSchema.safeParse(target);
        if (!result.success) {
          for (const issue of result.error.issues) context.addIssue(issue);
          return z.NEVER;
        }
        return result.data;
      })
      .transform((target) =>
        target.kind === 'template'
          ? { kind: 'environment' as const, environmentId: target.templateId }
          : target
      ),
    driUserId: WorkstreamPrincipalIdSchema.optional(),
    owningTeamId: WorkstreamPrincipalIdSchema.optional(),
    originSessionId: StoreUuidSchema.optional(),
  })
  .strip();

/** IDs and execution configuration only, not a copy of the user's goal. */
export const SoftwareFactoryDraftContextSchema = z
  .object({
    version: z.literal(1),
    workstreamId: StoreUuidSchema,
    creationSessionId: StoreUuidSchema,
    createdByUserId: WorkstreamPrincipalIdSchema,
    runAsId: WorkstreamPrincipalIdSchema,
    environment: SoftwareFactoryDraftEnvironmentCommandSchema,
    driUserId: WorkstreamPrincipalIdSchema.optional(),
    originSessionId: StoreUuidSchema.optional(),
    requestFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
    status: z.enum(['reserved', 'saved', 'deleting']),
    revision: z.number().int().nonnegative().default(0),
    launchRequestedAt: z.string().datetime().optional(),
    firstTurnId: StoreUuidSchema.optional(),
    firstMessageFingerprint: z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
    /** Non-expiring, identifier-only provisioning claim. Never steal a dispatch. */
    templateComputer: z
      .object({
        computerId: StoreUuidSchema,
        hostId: StoreUuidSchema,
        attemptId: StoreUuidSchema,
        dispatchClaimed: z.boolean(),
      })
      .strict()
      .optional(),
  })
  .strict();

export const SoftwareFactoryDraftCreateResponseSchema = z.object({
  workstream: SoftwareFactoryWorkstreamSchema,
  context: SoftwareFactoryDraftContextSchema,
});
export const SoftwareFactoryDraftContextResponseSchema = z.object({
  context: SoftwareFactoryDraftContextSchema.nullable(),
});

export const SoftwareFactoryDraftDriPatchSchema = z
  .object({
    driUserId: WorkstreamPrincipalIdSchema.nullable(),
    expectedRevision: z.number().int().nonnegative(),
  })
  .strict();
export const SoftwareFactoryDraftStartRequestSchema = z.union([
  z.object({ message: z.string().trim().min(1).max(100_000) }).strict(),
  z.object({ resume: z.literal(true) }).strict(),
]);
export const SoftwareFactoryDraftStartResponseSchema = z.object({
  context: SoftwareFactoryDraftContextSchema,
  message: z.string().min(1).max(100_000),
});

/**
 * `data` for `create` operations. `id` is optional so clients can pre-generate
 * ids and reference new rows from later operations in the same atomic batch.
 */
export const SoftwareFactoryWorkstreamCreateSchema = z
  .object({
    id: StoreUuidSchema.optional(),
    slug: WorkstreamSlugSchema,
    title: z.string().trim().min(1).max(500),
    // Creates are always Draft. A modal-created draft has no goal until chat.
    goal: z.string().trim().max(5000),
    icon: z.string().trim().min(1).max(64).optional(),
    userId: z.string().trim().min(1).max(128).optional(),
    /**
     * Team to attribute the workstream to. The backend validates that the team
     * exists in the same organization before issuing the owner grant.
     * It is a label, not a visibility control.
     */
    owningTeamId: z.string().trim().min(1).max(128).optional(),
    /** Orchestrator session id of the mission the workstream is created for. */
    missionId: z.string().trim().min(1).max(128).optional(),
    /**
     * Accepted and ignored: workstreams are org-visible, so the backend always
     * stores a null access mode. Retained so a create from an older daemon
     * still validates rather than failing on an unknown field.
     */
    accessMode: SoftwareFactoryWorkstreamAccessModeSchema.optional(),
    /**
     * Human operator behind an act-as creation, asserted by the daemon that
     * verified the delegation grant. The store route accepts it only from a
     * service principal the backend has granted that operator act-as for (a
     * human caller may name only themself), and the Global Inbox routes a
     * service-account-owned workstream's reviews to this human. It records
     * who started the workstream and is never read as an authorization
     * input, so a compromised service-account credential cannot grant itself
     * access through it.
     */
    createdByOperatorUserId: z.string().trim().min(1).max(128).optional(),
    creationSessionId: z.string().trim().min(1).max(128).optional(),
    machineId: z.string().trim().min(1).max(128).optional(),
    executionTemplateId: z.string().trim().min(1).max(128).optional(),
    environmentId: z.string().trim().min(1).max(128).optional(),
    connectors: z.array(z.unknown()).max(100).optional(),
    repos: z.array(z.string().trim().min(1).max(300)).max(100).optional(),
    workerConcurrency: z.number().int().min(1).max(32).optional(),
    stewardConcurrency: z.number().int().min(0).max(32).optional(),
    taskLimit: WorkstreamOpenWorkLimitSchema.optional(),
    specLimit: WorkstreamOpenWorkLimitSchema.optional(),
    prLimit: WorkstreamOpenWorkLimitSchema.optional(),
    requireChangeApproval: z.boolean().optional(),
    requireApproval: z.boolean().optional(),
    autoMerge: z.boolean().optional(),
    reviewers: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    /**
     * Creation-template version the generating session authored the skills
     * from. Stamped by the creation session once generation succeeds, so an
     * abandoned creation does not claim to be current.
     */
    skillsTemplateVersion: z.number().int().min(0).max(100_000).optional(),
  })
  .strip()
  .transform(({ executionTemplateId, ...request }, context) => {
    const aliases = SandboxEnvironmentSelectorAliasConstraintSchema.safeParse({
      canonical: request.environmentId,
      legacy: executionTemplateId,
    });
    if (!aliases.success)
      for (const issue of aliases.error.issues) context.addIssue(issue);
    const environmentId =
      request.environmentId !== undefined
        ? request.environmentId
        : executionTemplateId;
    return {
      ...request,
      ...(environmentId !== undefined ? { environmentId } : {}),
    };
  });

/**
 * `data` for `update` operations; nullable fields clear the column.
 * `userId` is deliberately absent: ownership is stamped at creation and
 * immutable afterwards, because the worker pool dispatches workstream
 * workers on the owning user's machines (AUT-1301).
 */
export const SoftwareFactoryWorkstreamPatchSchema = z
  .object({
    title: z.string().trim().min(1).max(500).optional(),
    /** Team attribution only; `null` removes it without changing the run-as user. */
    owningTeamId: z.string().trim().min(1).max(128).nullable().optional(),
    /** Mission (orchestrator session) link; `null` detaches the workstream. */
    missionId: z.string().trim().min(1).max(128).nullable().optional(),
    /**
     * The slug is the workstream's on-disk directory name and route segment, so
     * the store client only lets a `draft` row change it — before generation
     * creates the directory.
     */
    slug: WorkstreamSlugSchema.optional(),
    goal: z.string().trim().min(1).max(5000).optional(),
    /** Core-ui icon registry name; `null` clears the icon. */
    icon: z.string().trim().min(1).max(64).nullable().optional(),
    state: SoftwareFactoryWorkstreamStateSchema.optional(),
    creationSessionId: z.string().trim().min(1).max(128).nullable().optional(),
    machineId: z.string().trim().min(1).max(128).nullable().optional(),
    connectors: z.array(z.unknown()).max(100).optional(),
    repos: z.array(z.string().trim().min(1).max(300)).max(100).optional(),
    workerConcurrency: z.number().int().min(1).max(32).optional(),
    stewardConcurrency: z.number().int().min(0).max(32).optional(),
    dashboardPort: z.number().int().min(0).max(65535).nullable().optional(),
    /** Open-work caps; `null` removes the cap. */
    taskLimit: WorkstreamOpenWorkLimitSchema.nullable().optional(),
    specLimit: WorkstreamOpenWorkLimitSchema.nullable().optional(),
    prLimit: WorkstreamOpenWorkLimitSchema.nullable().optional(),
    dashboardUrl: z.string().trim().url().max(2048).nullable().optional(),
    /**
     * Self-contained dashboard HTML, used only when no published URL exists.
     * Not trimmed: leading whitespace is part of the document.
     */
    dashboardHtml: z.string().max(1_000_000).nullable().optional(),
    requireChangeApproval: z.boolean().optional(),
    requireApproval: z.boolean().optional(),
    autoMerge: z.boolean().optional(),
    reviewers: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
    /**
     * Stamped by a regeneration session after its read-back checks pass. A
     * failed regeneration must leave this at the old version so the pool
     * retries rather than recording a degraded skill set as current.
     */
    skillsTemplateVersion: z.number().int().min(0).max(100_000).optional(),
    skillsRegenerationPinned: z.boolean().optional(),
  })
  .strict()
  .refine(nonEmptyUpdate, UPDATE_REFINE);

export const SoftwareFactoryWorkstreamContentFileSchema = z
  .object({
    path: z.string().min(1).max(512),
    content: z.string().max(700_000),
    encoding: z.enum(['utf8', 'base64']),
    executable: z.boolean(),
    sizeBytes: z
      .number()
      .int()
      .nonnegative()
      .max(SOFTWARE_FACTORY_PORTABLE_MAX_FILE_BYTES),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();

const SoftwareFactoryWorkstreamContentFileListSchema = z
  .array(SoftwareFactoryWorkstreamContentFileSchema)
  .max(SOFTWARE_FACTORY_PORTABLE_MAX_FILE_COUNT)
  .superRefine((files, context) => {
    if (
      files.reduce((total, file) => total + file.sizeBytes, 0) >
      SOFTWARE_FACTORY_PORTABLE_MAX_TOTAL_BYTES
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Portable workstream state exceeds 2 MiB',
      });
    }
    if (
      new TextEncoder().encode(JSON.stringify(files)).byteLength >
      SOFTWARE_FACTORY_PORTABLE_MAX_SERIALIZED_SNAPSHOT_BYTES
    ) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Serialized portable workstream state exceeds 2 MiB',
      });
    }
    if (new Set(files.map((file) => file.path)).size !== files.length) {
      context.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'Portable workstream file paths must be unique',
      });
    }
  });

export const SoftwareFactoryWorkstreamContentPublishSchema = z
  .object({
    expectedGeneration: z.number().int().nonnegative(),
    computerId: z.string().min(1),
    files: SoftwareFactoryWorkstreamContentFileListSchema,
    baseFiles: SoftwareFactoryWorkstreamContentFileListSchema.optional(),
    baseSnapshotToken: z.string().uuid().optional(),
    /**
     * Declares this publication the output of a creation-template
     * regeneration. It grants authority over the template-authored
     * directories, so divergence there resolves to the published files
     * instead of failing the publish, and in exchange the changed skills must
     * satisfy the template's contract markers.
     */
    templateRegeneration: z.boolean().optional(),
  })
  .strict();

/**
 * The structured `data` of a content publish refused because the portable
 * state is over a size limit: `metadata.paths` names the largest files,
 * largest first, at most `SOFTWARE_FACTORY_PORTABLE_STATE_TOO_LARGE_MAX_PATHS`
 * of them. Not strict, like the error bodies it travels beside.
 */
export const SoftwareFactoryPortableStateTooLargeResponseSchema = z.object({
  code: z.literal(SOFTWARE_FACTORY_PORTABLE_STATE_TOO_LARGE_CODE),
  metadata: z.object({ paths: z.array(z.string().min(1)) }),
});

export const SoftwareFactoryWorkstreamContentSchema = z
  .object({
    generation: z.number().int().nonnegative(),
    files: SoftwareFactoryWorkstreamContentFileListSchema,
  })
  .strict();

export const SoftwareFactoryWorkstreamContentPublishResponseSchema = z
  .object({
    generation: z.number().int().positive(),
    fileCount: z.number().int().nonnegative(),
    totalBytes: z.number().int().nonnegative(),
  })
  .strict();

export const SoftwareFactoryWorkstreamSessionResponseSchema = z
  .object({
    sessionId: z.string().min(1),
    computerId: z.string().min(1).optional(),
    resumed: z.boolean(),
  })
  .strict();

export const SoftwareFactoryActivityCoordinatorResponseSchema = z
  .object({
    started: z.boolean(),
  })
  .strict();

export const SoftwareFactorySignalSchema = z.object({
  id: z.string(),
  displayNumber: z.number().int().positive().optional(),
  workstreamId: z.string(),
  source: z.string(),
  externalId: z.string().optional(),
  fingerprint: z.string(),
  title: z.string(),
  summary: z.string(),
  payload: z.unknown().optional(),
  status: SoftwareFactorySignalStatusSchema,
  changeId: z.string().optional(),
  evidenceKind:
    SoftwareFactorySignalEvidenceKindSchema.optional().catch(undefined),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const SoftwareFactorySignalCreateSchema = z
  .object({
    id: StoreUuidSchema.optional(),
    workstreamId: StoreUuidSchema,
    source: z.string().trim().min(1).max(200),
    externalId: z.string().trim().min(1).max(500).optional(),
    fingerprint: z.string().trim().min(1).max(500),
    title: z.string().trim().min(1).max(500),
    summary: z.string().max(50000),
    payload: z.unknown().optional(),
  })
  .strict();

export const SoftwareFactorySignalPatchSchema = z
  .object({
    status: SoftwareFactorySignalStatusSchema.optional(),
    changeId: StoreUuidSchema.nullable().optional(),
    evidenceKind: SoftwareFactorySignalEvidenceKindSchema.nullable().optional(),
  })
  .refine(nonEmptyUpdate, UPDATE_REFINE);

const SignalAttachmentFileNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .refine(
    (value) =>
      !value.includes('/') &&
      !value.includes('\\') &&
      [...value].every((character) => {
        const codePoint = character.codePointAt(0);
        return codePoint !== undefined && codePoint > 31 && codePoint !== 127;
      }),
    {
      message:
        'Filename must not contain path separators or control characters',
    }
  );

const SignalAttachmentContentTypeSchema = z
  .string()
  .trim()
  .min(1)
  .max(255)
  .regex(
    /^[A-Za-z0-9!#$&^_.+-]+\/[A-Za-z0-9!#$&^_.+-]+$/,
    'Content type must be a media type'
  );

const SignalAttachmentContentBase64Schema = z
  .string()
  .max(SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BASE64_BYTES)
  .regex(
    /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/,
    'Content must be canonical base64'
  );

export const SoftwareFactorySignalAttachmentSchema = z
  .object({
    id: StoreUuidSchema,
    signalId: StoreUuidSchema,
    fileName: SignalAttachmentFileNameSchema,
    contentType: SignalAttachmentContentTypeSchema,
    sizeBytes: z
      .number()
      .int()
      .nonnegative()
      .max(SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_BYTES),
    createdAt: StoreIsoTimestampSchema,
  })
  .strict();

export const SoftwareFactorySignalAttachmentCreateSchema = z
  .object({
    fileName: SignalAttachmentFileNameSchema,
    contentType: SignalAttachmentContentTypeSchema,
    contentBase64: SignalAttachmentContentBase64Schema,
  })
  .strict();

export const SoftwareFactorySignalAttachmentSignalParamsSchema = z
  .object({
    signalId: StoreUuidSchema,
  })
  .strict();

export const SoftwareFactorySignalAttachmentParamsSchema = z
  .object({
    attachmentId: StoreUuidSchema,
  })
  .strict();

export const SoftwareFactorySignalAttachmentCreateResponseSchema = z
  .object({
    attachment: SoftwareFactorySignalAttachmentSchema,
  })
  .strict();

export const SoftwareFactorySignalAttachmentListResponseSchema = z
  .object({
    attachments: z
      .array(SoftwareFactorySignalAttachmentSchema)
      .max(SOFTWARE_FACTORY_SIGNAL_ATTACHMENT_MAX_COUNT),
  })
  .strict();

export const SoftwareFactorySignalAttachmentDeleteResponseSchema = z
  .object({
    attachment: SoftwareFactorySignalAttachmentSchema,
  })
  .strict();

export const SoftwareFactoryChangeSchema = z.object({
  id: z.string(),
  displayNumber: z.number().int().positive().optional(),
  workstreamId: z.string(),
  title: z.string(),
  description: z.string(),
  status: SoftwareFactoryChangeStatusSchema,
  // Optimistic-lock token, bumped by every write to the row. Optional because
  // a backend predating the column omits it; a compare-and-set caller falls
  // back to the status guard alone in that case.
  version: z.number().int().optional(),
  result: z.string().optional(),
  error: z.string().optional(),
  sessionId: z.string().optional(),
  workerId: z.string().optional(),
  retryCount: z.number().int(),
  closeReason: SoftwareFactoryChangeCloseReasonSchema.optional(),
  // User id of whoever closed the change; absent when automation closed it.
  closedBy: z.string().optional(),
  claimedAt: z.string().optional(),
  completedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

export const SoftwareFactoryChangeCreateSchema = z
  .object({
    id: StoreUuidSchema.optional(),
    workstreamId: StoreUuidSchema,
    title: z.string().trim().min(1).max(500),
    description: z.string().max(50000),
    sessionId: z.string().trim().min(1).max(128).optional(),
    // Initial proposals may wait for review, but cannot start past that gate.
    status: z.literal(SoftwareFactoryChangeStatus.InReview).optional(),
  })
  .strict();

export const SoftwareFactoryChangePatchSchema = z
  .object({
    status: SoftwareFactoryChangeStatusSchema.optional(),
    // A change's text is mutable: a review session revises the proposal in
    // place, and triage revises a specification when new evidence contradicts
    // it. Bounds match `SoftwareFactoryChangeCreateSchema` so a change cannot
    // be patched into a shape intake would have rejected.
    title: z.string().trim().min(1).max(500).optional(),
    description: z.string().max(50000).optional(),
    result: z.string().max(100000).nullable().optional(),
    error: z.string().max(100000).nullable().optional(),
    sessionId: z.string().trim().min(1).max(128).nullable().optional(),
    workerId: z.string().trim().min(1).max(200).nullable().optional(),
    retryCount: z.number().int().min(0).optional(),
    closeReason: SoftwareFactoryChangeCloseReasonSchema.nullable().optional(),
    closedBy: z.string().trim().min(1).max(128).nullable().optional(),
    claimedAt: StoreIsoTimestampSchema.nullable().optional(),
    completedAt: StoreIsoTimestampSchema.nullable().optional(),
  })
  .strict();
// Unlike the other patch schemas, an empty change patch is allowed: it is the
// store's compare-and-set primitive. `attachSignalsToChange` sends `data: {}`
// under a `status` filter with `require` to lock the row and re-assert the
// change is still open without rewriting any field it did not read fresh; the
// executor still stamps `updatedAt` (`buildUpdateDefaults`), so the SQL stays
// a real write.

export const SoftwareFactoryActivitySchema = z.object({
  id: z.string(),
  changeId: z.string(),
  workstreamId: z.string(),
  kind: SoftwareFactoryActivityKindSchema,
  status: SoftwareFactoryActivityStatusSchema,
  reviewStatus: SoftwareFactoryReviewStatusSchema.optional(),
  reviewComment: z.string().optional(),
  reviewedAt: z.string().optional(),
  reviewerId: z.string().optional(),
  result: z.string().optional(),
  error: z.string().optional(),
  sessionId: z.string().optional(),
  workerId: z.string().optional(),
  retryCount: z.number().int(),
  parentActivityId: z.string().optional(),
  fingerprint: z.string().optional(),
  outcome: SoftwareFactoryStewardOutcomeSchema.optional(),
  intent: SoftwareFactoryStewardIntentSchema.optional(),
  claimedAt: z.string().optional(),
  completedAt: z.string().optional(),
  createdAt: z.string(),
  updatedAt: z.string(),
});

/** Read-only snapshots displayed with a creation confirmation checkpoint. */
export const SoftwareFactoryCreationReviewSchema = z.object({
  progress: SoftwareFactoryCreationProgressSchema,
  artifacts: z
    .array(
      z.discriminatedUnion('kind', [
        z.object({
          kind: z.literal('signal'),
          item: SoftwareFactorySignalSchema.extend({
            displayNumber: z.number().int().positive(),
          }),
        }),
        z.object({
          kind: z.literal('change'),
          item: SoftwareFactoryChangeSchema.extend({
            displayNumber: z.number().int().positive(),
          }),
        }),
        z.object({
          kind: z.literal('activity'),
          item: SoftwareFactoryActivitySchema,
        }),
      ])
    )
    .max(SOFTWARE_FACTORY_CREATION_REVIEW_MAX_ARTIFACTS),
});

const SoftwareFactoryActivityCreateBaseSchema = z
  .object({
    id: StoreUuidSchema.optional(),
    changeId: StoreUuidSchema,
    workstreamId: StoreUuidSchema,
    kind: SoftwareFactoryActivityKindSchema,
    parentActivityId: StoreUuidSchema.optional(),
    fingerprint: z
      .string()
      .trim()
      .min(1)
      .max(SOFTWARE_FACTORY_ACTIVITY_FINGERPRINT_MAX_CHARS)
      .optional(),
    intent: SoftwareFactoryStewardIntentSchema.optional(),
  })
  .strict();

/** Creates queued work or an already-prepared proposal awaiting human review. */
export const SoftwareFactoryActivityCreateSchema = z.union([
  SoftwareFactoryActivityCreateBaseSchema,
  SoftwareFactoryActivityCreateBaseSchema.extend({
    kind: z.literal(SoftwareFactoryActivityKind.ChangeReview),
    status: z.literal(SoftwareFactoryActivityStatus.Completed),
    reviewStatus: z.literal(SoftwareFactoryReviewStatus.Awaiting),
    result: z.string().max(SOFTWARE_FACTORY_ACTIVITY_RESULT_MAX_CHARS),
    completedAt: StoreIsoTimestampSchema,
  }),
]);

export const SoftwareFactoryActivityPatchSchema = z
  .object({
    status: SoftwareFactoryActivityStatusSchema.optional(),
    reviewStatus: SoftwareFactoryReviewStatusSchema.nullable().optional(),
    reviewComment: z.string().max(50000).nullable().optional(),
    reviewedAt: StoreIsoTimestampSchema.nullable().optional(),
    reviewerId: z.string().trim().min(1).max(128).nullable().optional(),
    result: z
      .string()
      .max(SOFTWARE_FACTORY_ACTIVITY_RESULT_MAX_CHARS)
      .nullable()
      .optional(),
    error: z.string().max(100000).nullable().optional(),
    sessionId: z.string().trim().min(1).max(128).nullable().optional(),
    workerId: z.string().trim().min(1).max(200).nullable().optional(),
    retryCount: z.number().int().min(0).optional(),
    outcome: SoftwareFactoryStewardOutcomeSchema.nullable().optional(),
    claimedAt: StoreIsoTimestampSchema.nullable().optional(),
    completedAt: StoreIsoTimestampSchema.nullable().optional(),
  })
  .strict()
  .refine(nonEmptyUpdate, UPDATE_REFINE);

export const SoftwareFactoryEventSchema = z.object({
  id: z.string(),
  workstreamId: z.string(),
  /**
   * Set when the event describes something that happened to one change, which
   * is what makes a change's history readable back. Absent on workstream-wide
   * events and on every event recorded before the column existed, so a reader
   * must treat absence as "not attributed" rather than "not about a change".
   */
  changeId: z.string().optional(),
  severity: SoftwareFactoryEventSeveritySchema,
  stage: SoftwareFactoryWorkstreamStageSchema,
  title: z.string(),
  detail: z.string().optional(),
  read: z.boolean(),
  /**
   * Reports folded into this unread row: the server folds a repeated
   * unattributed warning or error with the same stage, severity, and title.
   * Absent means it was reported once.
   */
  occurrenceCount: z.number().int().optional(),
  /** When the first folded report arrived; absent until the first repeat. */
  firstSeenAt: z.string().optional(),
  /** When the event was reported; on a folded event, the latest report. */
  createdAt: z.string(),
});

export const SoftwareFactoryEventCreateSchema = z
  .object({
    id: StoreUuidSchema.optional(),
    workstreamId: StoreUuidSchema,
    changeId: StoreUuidSchema.optional(),
    severity: SoftwareFactoryEventSeveritySchema,
    stage: SoftwareFactoryWorkstreamStageSchema,
    title: z.string().trim().min(1).max(500),
    detail: z.string().max(50000).optional(),
  })
  .strict();

export const SoftwareFactoryEventPatchSchema = z
  .object({
    read: z.boolean(),
  })
  .strict();

const SoftwareFactoryMemoryReadKindSchema = z.nativeEnum(
  SoftwareFactoryMemoryReadKind
);

/**
 * One note's reads of one kind in one stage; a repeat folds into `count`.
 * `stage` and `kind` are open strings because a reader only lists them, and
 * must keep listing rows a newer server writes with values it does not know.
 */
export const SoftwareFactoryMemoryReadSchema = wireRole(
  z.object({
    id: z.string(),
    workstreamId: z.string(),
    stage: z.string(),
    noteId: z.string(),
    kind: z.string(),
    count: z.number().int(),
    /** The first read; a fold leaves it alone. */
    createdAt: z.string(),
  }),
  'read'
);

export const SoftwareFactoryMemoryReadCreateSchema = wireRole(
  z.object({
    workstreamId: StoreUuidSchema,
    stage: SoftwareFactoryMemoryStageSchema,
    noteId: z.string().trim().min(1).max(200),
    kind: SoftwareFactoryMemoryReadKindSchema,
  }),
  'write'
);

// ── Prototype org-chart entities (goals) ──────────────────────────────────
//
// Teams, team membership, and team ↔ service-account links are an org-wide
// model that lives in `@factory/common/api/organization-teams` (Firestore-
// backed), no longer part of the Software Factory API.

const SoftwareFactoryGoalStatusSchema = z.nativeEnum(SoftwareFactoryGoalStatus);

const SoftwareFactoryScopeLevelSchema = z.nativeEnum(SoftwareFactoryScopeLevel);

export const SoftwareFactoryGoalSchema = z.object({
  id: z.string(),
  name: z.string(),
  description: z.string().nullable(),
  status: SoftwareFactoryGoalStatusSchema,
  customHtml: z.string().nullable(),
  scopeLevel: SoftwareFactoryScopeLevelSchema,
  scopeId: z.string(),
  createdAt: z.number(),
  updatedAt: z.number(),
});

export const SoftwareFactoryGoalCreateSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    scopeLevel: SoftwareFactoryScopeLevelSchema,
    scopeId: z.string().trim().min(1).max(128),
    description: z.string().max(5000).optional(),
    status: SoftwareFactoryGoalStatusSchema.optional(),
    customHtml: z.string().max(100000).optional(),
  })
  .strict();

export const SoftwareFactoryGoalUpdateSchema = z
  .object({
    name: z.string().trim().min(1).max(200).optional(),
    scopeLevel: SoftwareFactoryScopeLevelSchema.optional(),
    scopeId: z.string().trim().min(1).max(128).optional(),
    description: z.string().max(5000).nullable().optional(),
    status: SoftwareFactoryGoalStatusSchema.optional(),
    customHtml: z.string().max(100000).nullable().optional(),
  })
  .strict()
  .refine(nonEmptyUpdate, UPDATE_REFINE);

// ── Store batch operations ─────────────────────────────────────────────────

export const SoftwareFactoryStoreEntitySchema = z.enum([
  'workstreams',
  'signals',
  'changes',
  'activities',
  'events',
  'memory_reads',
  'goals',
]);

const StoreScalarSchema = z.union([
  z.string().max(1000),
  z.number(),
  z.boolean(),
  z.null(),
]);

export const SoftwareFactoryStoreWhereValueSchema = z.union([
  StoreScalarSchema,
  z
    .object({
      in: z
        .array(StoreScalarSchema)
        .min(1)
        .max(SOFTWARE_FACTORY_STORE_MAX_ITEMS),
    })
    .strict(),
  z
    .object({
      notIn: z
        .array(StoreScalarSchema)
        .min(1)
        .max(SOFTWARE_FACTORY_STORE_MAX_ITEMS),
    })
    .strict(),
]);

/**
 * Equality filters on registry-whitelisted columns, ANDed together. The
 * backend additionally scopes every operation by `org_id` and excludes
 * soft-deleted rows.
 */
export const SoftwareFactoryStoreWhereSchema = z.record(
  z.string().max(64),
  SoftwareFactoryStoreWhereValueSchema
);

export const SoftwareFactoryStoreOrderBySchema = z
  .object({
    column: z.string().max(64),
    direction: z.enum(['asc', 'desc']),
  })
  .strict();

const StoreEntityField = { entity: SoftwareFactoryStoreEntitySchema };

/**
 * One store operation. `data` payloads are validated per entity against the
 * `*CreateSchema` / `*PatchSchema` shapes above by the backend registry.
 *
 * - `update` with `require: true` aborts the whole batch when no row matched,
 *   which is how clients express compare-and-set and existence guards.
 * - `update` with `first` claims at most one row FIFO (`FOR UPDATE SKIP
 *   LOCKED`), which is how workers claim pending changes/activities.
 * - `create` with `onConflict: 'skip'` drops rows hitting the entity's
 *   unique constraint (idempotent signal intake).
 */
export const SoftwareFactoryStoreOperationSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('list'),
    ...StoreEntityField,
    where: SoftwareFactoryStoreWhereSchema.optional(),
    orderBy: SoftwareFactoryStoreOrderBySchema.optional(),
    limit: z
      .number()
      .int()
      .min(1)
      .max(SOFTWARE_FACTORY_STORE_MAX_ITEMS)
      .optional(),
    offset: z.number().int().min(0).optional(),
    /**
     * A previous page's `nextCursor`: returns the rows after it. Requires
     * `orderBy` on `createdAt` and excludes `offset`.
     */
    cursor: z.string().min(1).max(512).optional(),
    /**
     * Also return soft-deleted rows. Lets host daemons distinguish "row
     * was deleted" (clean up local artifacts) from "row never existed
     * here" (leave local files alone).
     */
    includeDeleted: z.boolean().optional(),
  }),
  z
    .object({
      op: z.literal('get'),
      ...StoreEntityField,
      where: SoftwareFactoryStoreWhereSchema,
    })
    .strict(),
  z
    .object({
      op: z.literal('create'),
      ...StoreEntityField,
      data: z
        .array(z.record(z.unknown()))
        .min(1)
        .max(SOFTWARE_FACTORY_STORE_MAX_ITEMS),
      onConflict: z.enum(['error', 'skip']).optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('update'),
      ...StoreEntityField,
      where: SoftwareFactoryStoreWhereSchema,
      data: z.record(z.unknown()),
      require: z.boolean().optional(),
      first: SoftwareFactoryStoreOrderBySchema.optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('delete'),
      ...StoreEntityField,
      where: SoftwareFactoryStoreWhereSchema,
      require: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      op: z.literal('count'),
      ...StoreEntityField,
      where: SoftwareFactoryStoreWhereSchema.optional(),
      groupBy: z.string().max(64).optional(),
      max: z.string().max(64).optional(),
    })
    .strict(),
]);

/** Operations execute in order inside a single transaction (all-or-nothing). */
export const SoftwareFactoryStoreRequestSchema = z
  .object({
    operations: z
      .array(SoftwareFactoryStoreOperationSchema)
      .min(1)
      .max(SOFTWARE_FACTORY_STORE_MAX_ITEMS),
    /** Optional enrichment from session storage, not a Software Factory entity. */
    sessionIds: z.array(z.string().min(1).max(200)).max(50).optional(),
  })
  .strict();

const StoreRowSchema = z.record(z.unknown());

export const SoftwareFactoryStoreCountGroupSchema = z.object({
  /** `groupBy` column value, or null for the ungrouped total. */
  key: z.string().nullable(),
  count: z.number().int(),
  /** MAX of the `max` column within the group, when requested. */
  max: z.string().nullable(),
});

export const SoftwareFactoryStoreResultSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('list'),
    rows: z.array(StoreRowSchema),
    /**
     * Keyset position after the last row of a full page ordered by
     * `createdAt`; send it back as `cursor` for the next page. Absent on a
     * page shorter than its limit, and from servers that predate cursors.
     */
    nextCursor: z.string().optional(),
  }),
  z.object({ op: z.literal('get'), row: StoreRowSchema.nullable() }),
  z.object({ op: z.literal('create'), rows: z.array(StoreRowSchema) }),
  z.object({
    op: z.literal('update'),
    rows: z.array(StoreRowSchema),
    count: z.number().int(),
  }),
  z.object({ op: z.literal('delete'), count: z.number().int() }),
  z.object({
    op: z.literal('count'),
    groups: z.array(SoftwareFactoryStoreCountGroupSchema),
  }),
]);

export const SoftwareFactoryStoreResponseSchema = z.object({
  results: z.array(SoftwareFactoryStoreResultSchema),
  sessionUsage: z
    .array(
      z.object({
        sessionId: z.string(),
        messagesCount: z.number().int().nonnegative().optional(),
        factoryCredits: z.number().nonnegative().optional(),
      })
    )
    .optional(),
});

export const SoftwareFactoryDbHealthResponseSchema = z.object({
  ok: z.boolean(),
  latencyMs: z.number(),
});

export const SoftwareFactoryMetricPointSchema = z.object({
  date: z.string(),
  label: z.string(),
  value: z.number(),
});

export const SoftwareFactoryMetricSchema = z.object({
  value: z.number(),
  previousValue: z.number(),
  changePercentage: z.number().nullable(),
  data: z.array(SoftwareFactoryMetricPointSchema),
});

export const SoftwareFactoryStageMetricStatusSchema = z.object({
  label: z.string(),
  kind: z.enum(['healthy', 'partial', 'unhealthy']),
  healthy: z.number(),
  total: z.number(),
});

export const SoftwareFactoryStageMetricSchema = z.object({
  key: z.string(),
  label: z.string(),
  valueLabel: z.string(),
  tooltip: z.string().optional(),
  tone: z.enum(['default', 'orange']).optional(),
  data: SoftwareFactoryMetricSchema,
  status: SoftwareFactoryStageMetricStatusSchema.optional(),
});

export const SoftwareFactoryStageMetricsDataSchema = z.object({
  stage: z.enum(['triage', 'codegen', 'validate', 'docs', 'monitor']),
  metrics: z.array(SoftwareFactoryStageMetricSchema),
});

export const SoftwareFactoryWorkflowRunsRepositorySchema = z.object({
  fullName: z.string(),
  configured: z.boolean(),
  value: z.number(),
  lastRunAt: z.string().nullable(),
});

export const SoftwareFactoryWorkflowRunsRepositorySeriesSchema = z.record(
  SoftwareFactoryMetricSchema
);

export const SoftwareFactoryPrsValidatedBreakdownSchema = z.object({
  qa: z.number(),
  codeReview: z.number(),
});

export const SoftwareFactoryPrsValidatedRepositorySchema = z.object({
  fullName: z.string(),
  qaConfigured: z.boolean(),
  codeReviewConfigured: z.boolean(),
  qa: z.number(),
  codeReview: z.number(),
  value: z.number(),
  qaLastRunAt: z.string().nullable(),
  codeReviewLastRunAt: z.string().nullable(),
  lastRunAt: z.string().nullable(),
});

export const SoftwareFactoryPrsValidatedSeriesSchema = z.object({
  qa: SoftwareFactoryMetricSchema,
  codeReview: SoftwareFactoryMetricSchema,
});

export const SoftwareFactoryPrsValidatedRepositorySeriesSchema = z.record(
  SoftwareFactoryPrsValidatedSeriesSchema
);

export const SoftwareFactoryMetricMetaSchema = z.object({
  org_id: z.string(),
  range: SoftwareFactoryRangeSchema,
  start_date: z.string(),
  end_date: z.string(),
  previous_start_date: z.string(),
  previous_end_date: z.string(),
  refreshed_at: z.number(),
  cache_ttl_ms: z.number(),
});

export const SoftwareFactoryMetricResponseSchema = z.object({
  data: SoftwareFactoryMetricSchema,
  meta: SoftwareFactoryMetricMetaSchema,
});

export const SoftwareFactoryStageMetricsResponseSchema = z.object({
  data: SoftwareFactoryStageMetricsDataSchema,
  meta: SoftwareFactoryMetricMetaSchema,
});

export const SoftwareFactoryWorkflowRunsResponseSchema = z.object({
  data: SoftwareFactoryMetricSchema,
  repositories: z.array(SoftwareFactoryWorkflowRunsRepositorySchema).optional(),
  repositorySeries:
    SoftwareFactoryWorkflowRunsRepositorySeriesSchema.optional(),
  meta: SoftwareFactoryMetricMetaSchema,
});

export const SoftwareFactoryPrsValidatedResponseSchema = z.object({
  data: SoftwareFactoryMetricSchema,
  breakdown: SoftwareFactoryPrsValidatedBreakdownSchema,
  repositories: z.array(SoftwareFactoryPrsValidatedRepositorySchema).optional(),
  series: SoftwareFactoryPrsValidatedSeriesSchema.optional(),
  repositorySeries:
    SoftwareFactoryPrsValidatedRepositorySeriesSchema.optional(),
  meta: SoftwareFactoryMetricMetaSchema,
});
