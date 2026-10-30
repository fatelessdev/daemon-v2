import { z } from 'zod';

import { AutomationModelFallbackSchema } from '@factory/droid-sdk-core/protocol/daemon';
import { HostIdSchema } from '@factory/droid-sdk-core/protocol/host';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';

import {
  AUTOMATION_DESCRIPTION_MAX_LENGTH,
  AUTOMATION_EVENT_REASONS,
  AUTOMATION_NAME_MAX_LENGTH,
  AUTOMATION_PROMPT_MAX_BYTES,
  AUTOMATION_HEALTH_MAX_BATCH,
  AUTOMATION_MISSED_RUN_CLOSED_REASONS,
  AUTOMATION_MISSED_RUN_DETECTORS,
  AUTOMATION_RUN_ALERT_EVENT_TYPES,
} from './constants';
import {
  AutomationEventType,
  AutomationPausedReason,
  AutomationRunConfig,
  AutomationSetupState,
  AutomationStatus,
  AutomationSlackDeliveryStatus,
  AutomationTriggerType,
  AutomationWebhookDeliveryStatus,
  CISetupStatus,
  SlackAutomationSessionPrivacy,
} from './enums';
import {
  isValidAutomationScheduleInput,
  normalizeAutomationScheduleInput,
} from './schedule';
import {
  AUTOMATION_RUN_EXECUTION_LOCATIONS,
  AUTOMATION_RUN_FAILURE_REASONS,
  AUTOMATION_RUN_TRIGGER_SOURCES,
} from '../../../automations/constants';
import {
  AutomationCreationSource,
  AutomationPrivacyLevel,
  AutomationRunType,
  AutomationTemplateId,
} from '../../../automations/enums';
import { AutomationCreatedBySchema } from '../../../automations/schema';
import { SlackMessageSource } from '../../../integrations';
import { DroidExecutionStatus } from '../../../session/enums';
import { AgentProfileMachineType } from '../../organization/agent-profiles/enums';
import { SandboxEnvironmentSelectorAliasConstraintSchema } from '../environments/schemas';
import {
  PaginationMetaSchema,
  PaginationQuerySchema,
} from '../pagination/schemas';

const INVALID_SCHEDULE_ERROR =
  'Schedule must be a valid natural-language schedule or 5-part cron expression.';

export const CIAutomationRecordSchema = z
  .object({
    id: z.string(),
    repoFullName: z.string(),
    filePath: z.string(),
    workflowName: z.string(),
    modeId: z.string().optional(),
    // Dropped when unknown so a record written by a newer backend, which may
    // know more templates, never makes this repository's records unreadable.
    templateId: z.nativeEnum(AutomationTemplateId).optional().catch(undefined),
    createPrUrl: z.string().optional(),
    createdByUserId: z.string(),
    createdAt: z.number(),
    updatedAt: z.number(),
    lastSeenAt: z.number().optional(),
    factoryAutomationId: z.string().optional(),
    orgScope: z
      .object({
        org: z.string(),
        rulesetId: z.number().optional(),
      })
      .optional(),
  })
  .strict();

const AutomationScheduleInputSchema = z.preprocess((value) => {
  if (typeof value !== 'string') {
    return value;
  }
  return normalizeAutomationScheduleInput(value) ?? value.trim();
}, z.string());

export const SlackChannelConfigSchema = z.object({
  channelId: z.string(),
  channelName: z.string(),
  isPrivate: z.boolean().optional(),
});

export const AutomationTriggerConfigSchema = z
  .object({
    // CI fields
    repo: z.string().optional(),
    events: z.array(z.string()).optional(),
    workflowParams: z.string().optional(),
    workflowFilePath: z.string().optional(),
    workflowFileSha: z.string().optional(),
    automaticReview: z.boolean().optional(),
    automaticSecurityReview: z.boolean().optional(),
    securityModel: z.string().optional(),
    // Slack fields
    channels: z.array(SlackChannelConfigSchema).optional(),
    // Wildcard channel-name rules (e.g. `incident-*`) this automation adopts
    // channels by, alongside the explicitly chosen ids in `channels`. A match
    // is resolved to a real channel by the `channel_created` webhook, which
    // joins it and appends its id to the denormalized `triggerChannelIds`
    // routing index -- message routing never evaluates a pattern. Channels
    // that already existed when the rule was saved are not swept up; the
    // editor reports how many match so they can be added deliberately.
    // Shape is validated in the create/update handlers rather than here,
    // because this schema also parses stored docs and must not start
    // rejecting rows written by an older client.
    channelPatterns: z.array(z.string()).optional(),
    autoRun: z.boolean().optional(),
    customPrompt: z.string().optional(),
    // Shared by Slack and Scheduled triggers: privacy of the sessions this
    // automation's runs spawn (Team maps to org-visible run sessions).
    sessionPrivacy: z.nativeEnum(SlackAutomationSessionPrivacy).optional(),
    model: z.string().optional(),
    keywords: z.array(z.string()).optional(),
    messageSource: z.nativeEnum(SlackMessageSource).optional(),
    // Exclusions beat the include filters above: a message from a listed
    // author, or containing a listed keyword, never triggers a run. Empty or
    // absent means no exclusion, so existing automations are unaffected.
    excludedAuthors: z.array(z.string()).optional(),
    excludedKeywords: z.array(z.string()).optional(),
    serviceAccountId: z.string().optional(),
    // Webhook field: JS RegExp source tested against the raw delivery body.
    // No match means the delivery is recorded as filtered and never runs.
    // Compilability is enforced by the create/update handlers (this schema
    // also parses stored docs, which must never start throwing), and the
    // dispatch path fails a delivery visibly if a bad pattern slips through.
    payloadRegex: z.string().optional(),
    // Webhook field: hourly dispatch budget; absent means
    // AUTOMATION_WEBHOOK_DEFAULT_MAX_RUNS_PER_HOUR. The range is enforced by the
    // create/update handlers, not here, for the same stored-doc reason as
    // `payloadRegex`.
    maxRunsPerHour: z.number().optional(),
    // Server-owned pointer to the automationWebhooks credential doc; ignored
    // on client writes (the backend re-stamps it) and present on reads so
    // clients can render the receiver URL.
    webhookId: z.string().optional(),
  })
  .optional();

export const AutomationIdSchema = z
  .object({
    automationId: z.string().describe('Automation ID'),
  })
  .strict();

// Coerces null to undefined before validating as an optional string. Legacy
// Firestore docs synced before the FieldValue.delete() fix can store `null`
// for fields the daemon used to write as `value ?? null` (description, model,
// forkedFrom). Accepting null on input keeps /api/v0/automations/[id] and the
// daemon's AutomationSchema.parse() from rejecting those docs, while leaving
// the inferred consumer type as `string | undefined`.
const NullableOptionalString = z.preprocess(
  (val) => (val === null ? undefined : val),
  z.string().optional()
);

// Trigger-agnostic template the automation was created from. Coerces null to
// undefined (legacy docs) and drops unknown values so a future/renamed
// template id can never make an otherwise-valid automation doc unparseable.
const NullableOptionalTemplateId = z.preprocess(
  (val) =>
    typeof val === 'string' &&
    Object.values<string>(AutomationTemplateId).includes(val)
      ? val
      : undefined,
  z.nativeEnum(AutomationTemplateId).optional()
);

export const AutomationSchema = z.object({
  id: z.string(),
  ownerId: z.string(),
  name: z.string(),
  description: NullableOptionalString,
  prompt: z.string(),
  triggerType: z
    .nativeEnum(AutomationTriggerType)
    .default(AutomationTriggerType.Schedule),
  schedule: z.string(),
  triggerConfig: AutomationTriggerConfigSchema,
  /** Denormalized channel IDs from `triggerConfig.channels[]` plus any channel a `triggerConfig.channelPatterns[]` rule has matched, indexed so the Slack router resolves channel -> automations via `array-contains`. */
  triggerChannelIds: z.array(z.string()).optional(),
  /** Denormalized wildcard rules from `triggerConfig.channelPatterns[]`, read by the `channel_created` webhook to decide whether a new channel should be joined. */
  triggerChannelPatterns: z.array(z.string()).optional(),
  model: NullableOptionalString,
  /**
   * Optional reasoning effort for run sessions. Loose string; unsupported
   * values are clamped to the model's default effort at run time.
   */
  reasoningEffort: NullableOptionalString,
  /** Optional project directory the automation runs from. */
  workingDirectory: NullableOptionalString,
  templateId: NullableOptionalTemplateId,
  tags: z.array(z.string()),
  status: z.nativeEnum(AutomationStatus),
  /**
   * Set when the platform auto-paused the automation (target computer
   * deleted, repeated failures). Absent for user-initiated pauses. Dropped
   * rather than rejected when unknown so a future reason code cannot make an
   * otherwise-valid automation doc unparseable for older daemons.
   */
  pausedReason: z.preprocess(
    (val) =>
      typeof val === 'string' &&
      Object.values<string>(AutomationPausedReason).includes(val)
        ? val
        : undefined,
    z.nativeEnum(AutomationPausedReason).optional()
  ),
  /**
   * Persistent setup lifecycle for deferScaffold creates (see
   * `AutomationSetupState`). Absent on docs created before this field
   * shipped and on creates whose scaffold the backend pushed itself.
   * Dropped rather than rejected when unknown so a future state cannot make
   * an otherwise-valid automation doc unparseable for older daemons.
   */
  setupState: z.preprocess(
    (val) =>
      typeof val === 'string' &&
      Object.values<string>(AutomationSetupState).includes(val)
        ? val
        : undefined,
    z.nativeEnum(AutomationSetupState).optional()
  ),
  /**
   * Droid session performing the deferScaffold setup, mirrored from the
   * owning daemon's pending-setup report so clients without a local creation
   * placeholder (web, another device) can still link to the setup session.
   * Absent until the daemon's first pending-setup sync lands; kept after
   * completion as provenance.
   */
  setupSessionId: z.string().optional(),
  computerId: z.string().optional(),
  /**
   * Execution template used to provision a fresh unlisted Computer for each
   * setup/run. Distinct from `templateId`, which records automation-gallery
   * provenance rather than an execution target.
   */
  executionTemplateId: NullableOptionalString,
  /** Display name derived from the execution-template record at read time. */
  executionTemplateName: z.string().optional(),
  /**
   * Display name of the computer this automation runs on, denormalized at
   * read time from the computer doc. Resolved server-side (incl. org-mates'
   * computers) so shared automations can show a name the viewer cannot look
   * up via their own computers list. Absent when the computer is unknown.
   */
  computerName: z.string().optional(),
  /**
   * Set when the automation follows the organization's default delegation
   * config instead of a target of its own (see `AutomationRunConfig`); it
   * then has no `computerId`, `executionTemplateId`, or run-as stamp.
   * Dropped rather than rejected when unknown so a future value cannot make
   * an otherwise-valid automation doc unparseable for older readers.
   */
  runConfig: z.nativeEnum(AutomationRunConfig).optional().catch(undefined),
  createdAt: z.number(),
  updatedAt: z.number(),
  privacyLevel: z.nativeEnum(AutomationPrivacyLevel).optional(),
  createdBy: AutomationCreatedBySchema.optional(),
  /**
   * Whether the requesting caller may mutate this automation (edit,
   * pause/resume, delete, run, change privacy). Resolved server-side per
   * caller: the owner always can; on an organization-shared automation that
   * runs under a service account, every human org member can. Absent from
   * responses of a backend that predates the field, in which case clients
   * should fall back to ownership.
   */
  canWrite: z.boolean().optional(),
  forkedFrom: NullableOptionalString,
  /**
   * Software Factory workstream id this automation was created for. Stamped at
   * create time (never inferred from the working directory) and round-tripped
   * through HEARTBEAT.md frontmatter for local/BYOM automations so the daemon
   * sync forwards it. Absent for automations not created by a workstream.
   */
  workstreamId: NullableOptionalString,
  /**
   * Chained automations this one starts when any of its session-backed runs
   * reaches a terminal state (completed or failed). Read-only: the edge is
   * authored on the chained automation (`triggeredByAutomationIds` on its
   * create/update) and the backend maintains this reverse index so the
   * dispatcher reads one field on the source. Ids only; what a started run
   * learns about this run is its outcome and final message, and only when
   * the started run's automation takes them (`passUpstreamContext`).
   * Absence means "no edges", so a response from a backend that predates
   * the field parses to an empty list.
   */
  nextAutomationIds: z.array(z.string()).default([]),
  /**
   * Whether a run of this automation that another automation's run started
   * receives that run's outcome and output (its final assistant message) in
   * its prompt. Absent means on: the switch only ever stores an opt-out.
   * Only read for chained targets; meaningless on an automation nothing
   * starts.
   */
  passUpstreamContext: z.boolean().optional(),
  machineId: z.string().optional(),
  /**
   * `hostId` of the machine whose daemon last synced this automation's
   * on-disk files. Stamped by /api/automations/sync for pure-local
   * automations (machineId LOCAL_MACHINE_ID, no computerId) so clients can
   * tell whether the current machine owns the files even when they are no
   * longer present (orphaned docs). Best-effort identity: absent for docs
   * whose files never synced after this field shipped.
   */
  hostId: z.string().optional(),
  /**
   * Existing session every run is delivered into, instead of a new session
   * per run. Set at create time and never cleared; an edit may only move it
   * to another session of the same location class (computer or local host).
   */
  targetSessionId: z.string().optional(),
  lastRunAt: z.string().optional(),
  lastRunSessionId: z.string().optional(),
  lastRunStatus: z.string().optional(),
  runCount: z.number().optional(),
  ciSetupStatus: z.nativeEnum(CISetupStatus).optional(),
  ciPrUrl: z.string().optional(),
  ciPrNumber: z.number().optional(),
  ciWorkflowFilePath: z.string().optional(),
});

export const AutomationListResponseSchema = z.object({
  automations: z.array(AutomationSchema),
});

/**
 * Webhook credentials surfaced to the automation owner. `secret` is present
 * only in the response that minted or rotated it and is never recoverable
 * afterwards; `url` and `fingerprint` are safe to re-display.
 */
export const AutomationWebhookCredentialsSchema = z.object({
  url: z.string(),
  secret: z.string().optional(),
  fingerprint: z.string(),
});

/**
 * Create response: the automation, plus one-time webhook credentials when the
 * create minted them (webhook-triggered automations only).
 */
export const CreateAutomationResponseSchema = AutomationSchema.extend({
  webhook: AutomationWebhookCredentialsSchema.optional(),
});

export const RotateAutomationWebhookResponseSchema = z.object({
  webhook: AutomationWebhookCredentialsSchema,
});

/** One delivery-outcome row; statuses documented on the enum. */
export const AutomationWebhookDeliverySchema = z.object({
  status: z.nativeEnum(AutomationWebhookDeliveryStatus),
  at: z.number(),
  bodySizeBytes: z.number(),
  /** Hex sha256 of the raw body: lets a sender confirm exact receipt. */
  bodySha256: z.string(),
  failureReason: z.string().optional(),
});

export const AutomationWebhookDeliveriesResponseSchema = z.object({
  deliveries: z.array(AutomationWebhookDeliverySchema),
});

/**
 * One Slack delivery-outcome row: an inbound top-level message this
 * automation evaluated. Statuses documented on the enum. Carries no message
 * content, only where it arrived.
 */
export const AutomationSlackDeliverySchema = z.object({
  status: z.nativeEnum(AutomationSlackDeliveryStatus),
  at: z.number(),
  channelId: z.string(),
  /** Channel name captured from the automation's config when it evaluated. */
  channelName: z.string().optional(),
  failureReason: z.string().optional(),
});

export const AutomationSlackDeliveriesResponseSchema = z.object({
  deliveries: z.array(AutomationSlackDeliverySchema),
});

/**
 * Prompt body accepted by create/update. Bounded in bytes rather than
 * characters because the limit it protects (the Firestore document size) is a
 * byte limit; see AUTOMATION_PROMPT_MAX_BYTES.
 */
const AutomationPromptInputSchema = z
  .string()
  .min(1)
  .refine(
    // TextEncoder rather than Buffer: this schema also runs in the browser.
    (prompt) =>
      new TextEncoder().encode(prompt).length <= AUTOMATION_PROMPT_MAX_BYTES,
    {
      message: `prompt must be at most ${AUTOMATION_PROMPT_MAX_BYTES} bytes`,
    }
  );

/**
 * `triggeredByAutomationIds` as accepted on create/update: distinct non-empty
 * ids. An empty array is a valid "chained after nothing yet" and is how an
 * update clears the edges. The `MAX_NEXT_AUTOMATION_IDS` cap is a handler
 * rejection, not a schema one, so its error can name the automation at it.
 */
const TriggeredByAutomationIdsInputSchema = z
  .array(z.string().trim().min(1).max(128))
  .refine((ids) => new Set(ids).size === ids.length, {
    message: 'triggeredByAutomationIds must not contain duplicates.',
  });

export const CreateAutomationRequestSchema = z
  .object({
    id: z.string().uuid().optional(),
    name: z.string().min(1).max(AUTOMATION_NAME_MAX_LENGTH),
    description: z
      .string()
      .max(AUTOMATION_DESCRIPTION_MAX_LENGTH)
      .optional()
      .default(''),
    prompt: AutomationPromptInputSchema,
    triggerType: z
      .nativeEnum(AutomationTriggerType)
      .default(AutomationTriggerType.Schedule),
    schedule: AutomationScheduleInputSchema.optional().default(''),
    triggerConfig: AutomationTriggerConfigSchema,
    model: z.string(),
    reasoningEffort: z.string().optional(),
    workingDirectory: z.string().optional(),
    templateId: z.nativeEnum(AutomationTemplateId).optional(),
    privacyLevel: z.nativeEnum(AutomationPrivacyLevel).optional(),
    tags: z.array(z.string()).optional().default([]),
    computerId: z.string().optional(),
    executionTemplateId: z.string().trim().min(1).optional(),
    environmentId: z.string().trim().min(1).optional(),
    /**
     * Run on the organization's default delegation config instead of a
     * target of the automation's own (Slack automations only). Mutually
     * exclusive with `computerId`, `environmentId`, `targetSessionId`, and
     * `triggerConfig.serviceAccountId`. Clients send it only after the
     * org-default-target endpoint reports it available; the rollout, plan,
     * and config checks are the handler's.
     */
    runConfig: z.nativeEnum(AutomationRunConfig).optional(),
    /**
     * Owning machine of the automation when the client knows locality at
     * create time: `LOCAL_MACHINE_ID` when the create targets the caller's own
     * local daemon. Required for local creates on a BYOM-registered machine,
     * which also send that machine's `computerId` -- `computerId` presence
     * alone cannot signal locality. Omitted for computer-targeted creates; the
     * backend then derives locality from the target computer (BYOM computers
     * are user machines whose own daemon owns scheduling, so they classify as
     * local) and falls back to stamping `machineId` from `computerId`.
     */
    machineId: z.string().min(1).optional(),
    // When a UI setup session will scaffold the automation files itself (the
    // create flow's interactive agent), the backend must NOT also push a
    // create-time scaffold to the computer. Pre-scaffolding makes the files
    // appear on disk immediately, which the web client reads as "setup
    // complete" and dismisses the creation screen before the session has had a
    // chance to run or block on input. Defaults to false for API/CLI creates,
    // which have no setup session and rely on the backend scaffold.
    deferScaffold: z.boolean().optional(),
    /**
     * Software Factory workstream id, set when a workstream creates the
     * automation. Persisted on the Firestore doc and written into the scaffold's
     * HEARTBEAT.md frontmatter so local/BYOM/remote automations stay linked to
     * their workstream. Never inferred server-side.
     */
    workstreamId: z.string().trim().min(1).max(128).optional(),
    /**
     * Initial lifecycle state. Workstream creation uses `paused` so a draft
     * cannot begin running its scheduled automations before activation.
     */
    status: z
      .union([
        z.literal(AutomationStatus.Active),
        z.literal(AutomationStatus.Paused),
      ])
      .optional(),
    /**
     * Surface this create originated from (web/desktop/cli). Persisted to the
     * Firestore doc only; absent for direct API callers, which the backend
     * stamps as `api`.
     */
    creationSource: z.nativeEnum(AutomationCreationSource).optional(),
    /**
     * Automations whose runs start this one (any trigger type but CI). The
     * backend writes the reverse edge onto each source's `nextAutomationIds`.
     * Existence, ownership, source kind, capacity, cycle, and run-target
     * rules are enforced by the handler, which can read the owner's other
     * automations and classify the target computer; only shape, the cap, and
     * the CI exclusion live here.
     */
    triggeredByAutomationIds: TriggeredByAutomationIdsInputSchema.optional(),
    /**
     * Whether runs this automation's sources start receive the source run's
     * outcome and output. Omitted means on; clients send `false` to opt the
     * automation out (see `AutomationSchema.passUpstreamContext`).
     */
    passUpstreamContext: z.boolean().optional(),
    /**
     * Deliver every run into this existing session instead of a new one. The
     * run target is derived from the session: a computer session supplies the
     * `computerId`, a local session pins the automation to the session's
     * host. Mutually exclusive with `computerId`, `executionTemplateId`,
     * and Slack triggers; those rules and session ownership are enforced by
     * the handler.
     */
    targetSessionId: z.string().uuid().optional(),
    /**
     * `hostId` of the caller's machine. Required with a local
     * `targetSessionId`, which must live on this same host.
     */
    hostId: HostIdSchema.optional(),
  })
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
  })
  .superRefine((data, ctx) => {
    const followsOrgDefault = data.runConfig === AutomationRunConfig.OrgDefault;
    if (followsOrgDefault) {
      if (data.triggerType !== AutomationTriggerType.Slack) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Only Slack automations can run on the organization default.',
          path: ['runConfig'],
        });
      }
      if (
        data.computerId ||
        data.environmentId ||
        data.targetSessionId ||
        data.triggerConfig?.serviceAccountId
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'An automation on the organization default cannot also choose a computer, environment, target session, or service account.',
          path: ['runConfig'],
        });
      }
    }
    if (
      data.triggeredByAutomationIds !== undefined &&
      data.triggerType === AutomationTriggerType.CI
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'CI automations cannot be chained after other automations.',
        path: ['triggeredByAutomationIds'],
      });
    }
    if (data.computerId && data.environmentId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'An automation can target either a computer or an environment, not both.',
        path: ['environmentId'],
      });
    }
    if (data.triggerType === AutomationTriggerType.CI && data.environmentId) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'CI automations cannot target environments.',
        path: ['environmentId'],
      });
    }
    if (data.triggerType === AutomationTriggerType.Schedule) {
      if (!data.schedule || !isValidAutomationScheduleInput(data.schedule)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: INVALID_SCHEDULE_ERROR,
          path: ['schedule'],
        });
      }
    }
    if (data.triggerType === AutomationTriggerType.CI) {
      if (!data.triggerConfig?.repo) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'Repository is required for CI automations.',
          path: ['triggerConfig', 'repo'],
        });
      }
    }
    if (data.triggerType === AutomationTriggerType.Slack) {
      // A wildcard rule is a valid target on its own: it may match no channel
      // today and still adopt every `incident-*` channel created later.
      if (
        !data.triggerConfig?.channels?.length &&
        !data.triggerConfig?.channelPatterns?.length
      ) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'At least one channel or channel pattern is required for Slack automations.',
          path: ['triggerConfig', 'channels'],
        });
      }
      // Slack runs are dispatched by the backend to the target computer, and
      // a user-owned Slack automation has no fallback target: one created
      // targetless never runs, so every matching message records a failed
      // delivery instead. Reject at create so the failure is impossible
      // instead of merely visible. The organization default is a target too:
      // the run resolves the delegation config's machine at dispatch time.
      if (!data.computerId && !data.environmentId && !followsOrgDefault) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Slack automations must target a computer or an environment.',
          path: ['computerId'],
        });
      }
    }
    if (data.triggerType === AutomationTriggerType.Webhook) {
      // Webhook runs are dispatched by the backend, which has no fallback
      // target resolution: an automation without a target never runs. Reject
      // at create so the failure is impossible instead of merely visible.
      if (!data.computerId && !data.environmentId && !data.targetSessionId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Webhook automations must target a computer or an environment.',
          path: ['computerId'],
        });
      }
    }
    if (data.triggerType === AutomationTriggerType.Automation) {
      // Chained targets are dispatched by the backend when a source run
      // ends, so like webhook automations they need a backend-resolvable
      // target and never a cron of their own.
      if (!data.computerId && !data.environmentId && !data.targetSessionId) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Chained automations must target a computer or an environment.',
          path: ['computerId'],
        });
      }
      if (data.schedule) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Chained automations run only when started by another automation and cannot have a schedule.',
          path: ['schedule'],
        });
      }
      if (data.triggerConfig?.payloadRegex) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'Chained automations receive no payload and cannot have a payload filter.',
          path: ['triggerConfig', 'payloadRegex'],
        });
      }
    }
    // Only the webhook dispatcher reads the limit; anywhere else it would be
    // stored and silently ignored.
    if (
      data.triggerType !== AutomationTriggerType.Webhook &&
      data.triggerConfig?.maxRunsPerHour !== undefined
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'maxRunsPerHour is only supported on webhook automations.',
        path: ['triggerConfig', 'maxRunsPerHour'],
      });
    }
  });

export const UpdateAutomationRequestSchema = z.object({
  name: z.string().min(1).max(AUTOMATION_NAME_MAX_LENGTH).optional(),
  description: z.string().max(AUTOMATION_DESCRIPTION_MAX_LENGTH).optional(),
  prompt: AutomationPromptInputSchema.optional(),
  triggerType: z.nativeEnum(AutomationTriggerType).optional(),
  // An empty string is the persisted "no cron" value for every non-Schedule
  // trigger -- create stores it through `.default('')` -- so rejecting it here
  // made a plain round-trip PATCH of a webhook/Slack/CI automation impossible:
  // the client sends back the schedule it was given and gets a 400. Cron
  // validity for Schedule automations is enforced in `updateAutomationHandler`
  // instead, which can read the persisted trigger type this schema cannot see
  // when the patch omits `triggerType`.
  schedule: AutomationScheduleInputSchema.refine(
    (value) => value === '' || isValidAutomationScheduleInput(value),
    INVALID_SCHEDULE_ERROR
  ).optional(),
  triggerConfig: AutomationTriggerConfigSchema,
  model: z.string().optional(),
  reasoningEffort: z.string().optional(),
  workingDirectory: z.string().optional(),
  templateId: z.nativeEnum(AutomationTemplateId).optional(),
  tags: z.array(z.string()).optional(),
  status: z.nativeEnum(AutomationStatus).optional(),
  privacyLevel: z.nativeEnum(AutomationPrivacyLevel).optional(),
  // Normalize `''` away so absent and empty mean the same thing: leave the run
  // target alone. The handler's authorization guard is `if (computerId)`, so an
  // empty string skipped the caller-scoped computer check yet still landed in
  // the persisted update -- silently clearing an authorized target. The target
  // rule itself (a webhook automation must keep one) is enforced in
  // `updateAutomationHandler`, which can see the persisted trigger type this
  // schema cannot when the patch omits `triggerType`.
  computerId: z
    .string()
    .optional()
    .transform((value) => value || undefined),
  workstreamId: z.string().trim().max(128).optional(),
  /**
   * Replaces the full set of automations this one is chained after; `[]`
   * clears it. Omitted leaves it alone. Rejected by the handler for a CI
   * automation, which this schema cannot see when the patch omits
   * `triggerType`.
   */
  triggeredByAutomationIds: TriggeredByAutomationIdsInputSchema.optional(),
  /** Flips the upstream-context switch; omitted leaves it alone. */
  passUpstreamContext: z.boolean().optional(),
  /**
   * Moves shared-session delivery to another session of the same location
   * class. `null` is accepted only so the handler can reject a clear with a
   * specific message: the field cannot be removed or added after create.
   */
  targetSessionId: z.string().uuid().nullable().optional(),
});

export const ListAutomationsQuerySchema = z
  .object({
    workstreamId: z
      .string()
      .trim()
      .min(1)
      .max(128)
      .optional()
      .describe('Filter automations by Software Factory workstream id.'),
    // Compat opt-in: clients that predate the webhook trigger type zod-parse
    // the list response with a strict trigger-type enum, so webhook
    // automations are excluded unless the caller declares it can parse them.
    includeWebhookTriggers: z
      .enum(['true', 'false'])
      .optional()
      .describe(
        'Set to "true" to include webhook-triggered automations in the response.'
      ),
    // Same shape of opt-in for the chained `automation` trigger type, which
    // the same strict parsers would otherwise choke on.
    includeAutomationTriggers: z
      .enum(['true', 'false'])
      .optional()
      .describe(
        'Set to "true" to include chained (automation-triggered) automations in the response.'
      ),
  })
  .strict();

export const GetAutomationQuerySchema = z
  .object({
    // Same compat opt-in as the list endpoint: the single-automation response
    // is `AutomationSchema`-shaped with the same strict trigger-type enum, so
    // a pre-webhook client reaching a webhook automation by id would fail its
    // parse. Without the opt-in the automation reads as not found.
    includeWebhookTriggers: z
      .enum(['true', 'false'])
      .optional()
      .describe(
        'Set to "true" to allow a webhook-triggered automation in the response.'
      ),
    includeAutomationTriggers: z
      .enum(['true', 'false'])
      .optional()
      .describe(
        'Set to "true" to allow a chained (automation-triggered) automation in the response.'
      ),
  })
  .strict();

const AUTOMATION_RUN_DELIVERY_STATUSES = [
  'pending',
  'delivered',
  'failed',
] as const;

export const AutomationRunSchema = z.object({
  /**
   * For a shared-session run (an automation with `targetSessionId`), the
   * target session the run was delivered into; several rows share it. For
   * every other run, the run's own session.
   */
  sessionId: z.string(),
  /**
   * The run record's id. Set on shared-session rows, where `sessionId` does
   * not identify the run; absent on session-backed rows, whose run id is the
   * `sessionId`.
   */
  runId: z.string().optional(),
  /**
   * Delivery state of a shared-session run into its target session. Absent
   * on session-backed runs. `reason` is the failure reason
   * (AutomationRunFailureReason) when `status` is `failed`. A `status` this
   * client does not know is dropped rather than rejected, so a newer backend
   * cannot make the whole run history unparseable.
   */
  delivery: z
    .object({
      status: z.preprocess(
        (val) =>
          AUTOMATION_RUN_DELIVERY_STATUSES.some((status) => status === val)
            ? val
            : undefined,
        z.enum(AUTOMATION_RUN_DELIVERY_STATUSES).optional()
      ),
      reason: z.string().optional(),
    })
    .optional(),
  hostId: HostIdSchema.optional(),
  type: z.nativeEnum(AutomationRunType).optional(),
  status: z.nativeEnum(DroidExecutionStatus),
  /**
   * Terminal run outcome from the org's automation-run records, when one
   * exists for this session. `status` only reflects the session's live
   * droidStatus (a settled session says nothing about whether the run
   * succeeded); a `failure` outcome marks a run the daemon reported as failed
   * (agent error, closed before completion). Absent when no outcome record
   * exists, so consumers fall back to the legacy settled-implies-success
   * display.
   */
  outcome: z.enum(['success', 'failure']).optional(),
  /** Machine-readable failure classification (AutomationRunFailureReason). */
  failureReason: z.string().optional(),
  /** Human-readable failure detail, e.g. the final agent error message. */
  errorMessage: z.string().optional(),
  /**
   * Present when the automation's configured model could not be resolved on
   * the machine that ran it, so the run used that machine's default model.
   * Independent of `outcome`: the run still executes normally.
   */
  // The daemon protocol schema itself, so the network boundary and the wire
  // format cannot drift apart.
  modelFallback: AutomationModelFallbackSchema.optional(),
  startedAt: z.number(),
  completedAt: z.number().optional(),
  title: z.string().optional(),
  factoryStandardCredits: z.number().nonnegative().optional(),
  /** Trigger origin, when the run record carries one. */
  triggerSource: z.enum(AUTOMATION_RUN_TRIGGER_SOURCES).optional(),
  /**
   * Chain lineage: the automation whose run ending started this one, and that
   * run's id. Present only for `triggerSource: 'automation'` runs. Always the
   * immediate parent (one hop), not the chain's first ancestor; follow
   * `sourceRunId` to walk further back.
   */
  sourceAutomationId: z.string().optional(),
  sourceRunId: z.string().optional(),
});

export const AutomationRunListQuerySchema = PaginationQuerySchema.extend({
  includeFactoryStandardCredits: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      'Whether to include Factory Standard Credits. Defaults to true when omitted.'
    ),
}).strict();

export const AutomationRunListResponseSchema = z.object({
  factoryStandardCreditsVisibility: z
    .enum(['visible', 'hidden', 'unavailable'])
    .optional(),
  runs: z.array(AutomationRunSchema),
  pagination: PaginationMetaSchema,
});

/**
 * A pre-session (session-less) automation failure — a run that failed before
 * a chat session ever existed, so it can never appear in Run History (which
 * lists sessions). These are the "Run Alerts" surfaced under Run History.
 */
export const AutomationRunAlertSchema = z.object({
  /** The run record's doc id (a generated UUID for pre-session failures). */
  runId: z.string(),
  /**
   * Machine-readable failure classification. Dropped rather than rejected
   * when unknown so a reason added by a newer backend cannot make the whole
   * alert list unparseable for older clients.
   */
  failureReason: z.preprocess(
    (val) =>
      AUTOMATION_RUN_FAILURE_REASONS.some((reason) => reason === val)
        ? val
        : undefined,
    z.enum(AUTOMATION_RUN_FAILURE_REASONS).optional()
  ),
  /**
   * Human-readable failure detail, e.g. the final agent error message. This
   * is user-generated content: forward it to the client but never log it.
   */
  errorMessage: z.string().optional(),
  startedAt: z.number(),
  executionLocation: z.enum(AUTOMATION_RUN_EXECUTION_LOCATIONS),
  /** Trigger origin, when recorded. */
  triggerSource: z.enum(AUTOMATION_RUN_TRIGGER_SOURCES).optional(),
  /** Chain lineage for `triggerSource: 'automation'` alerts (ids only). */
  sourceAutomationId: z.string().optional(),
  sourceRunId: z.string().optional(),
});

/**
 * `reason` / `triggerSource` are stored plaintext and exported to BigQuery, so
 * they must stay enum-like codes (never free text / PII) to honor the CMEK-safe
 * contract. Validated as a lowercase code pattern rather than a fixed enum so
 * new codes stay forward-compatible without a schema bump.
 */
const AutomationEventCodeSchema = z
  .string()
  .max(64)
  .regex(/^[a-z0-9_]+$/);

/**
 * A platform-initiated automation state transition shown beside Run Alerts:
 * an auto-pause, an Active -> Degraded flip, or a chain dispatch the platform
 * chose not to start (`skipped` with a chain reason). These produce no run
 * record, so without this the owner sees the automation change state (or not
 * run) with no in-app explanation. Every field is a reason code, an id, or a
 * number, never user content.
 */
export const AutomationLifecycleEventSchema = z.object({
  /** The event doc id. */
  eventId: z.string(),
  eventType: z.enum(AUTOMATION_RUN_ALERT_EVENT_TYPES),
  /** Epoch ms the transition happened. */
  occurredAt: z.number(),
  /**
   * Event-type-specific reason code (`AutomationPausedReason` for
   * `auto_paused`, `AutomationDegradedReason` for `degraded`,
   * `AutomationSkippedReason` for `skipped`). Optional so an older doc
   * written without one still renders.
   */
  reason: AutomationEventCodeSchema.optional(),
  executionLocation: z.enum(AUTOMATION_RUN_EXECUTION_LOCATIONS).optional(),
  /** The streak that tripped the pause; only set for consecutive-failure pauses. */
  consecutiveFailureCount: z.number().optional(),
  /** Chain lineage; set on `skipped` events written by the chain dispatcher. */
  sourceAutomationId: z.string().optional(),
  sourceRunId: z.string().optional(),
});

/**
 * A missed-run outage surfaced in the automation's Run Alerts section: the
 * projection of a `missed_runs` automation event (see
 * {@link AutomationEventSchema}) that the run-alerts endpoint returns
 * alongside pre-session failure alerts. Open outages (no `recoveredAt`) are
 * ongoing and rendered pinned above closed ones.
 */
export const AutomationMissedRunsOutageSchema = z.object({
  /** The event doc id (`${automationId}_${firstMissedSlot}`). */
  eventId: z.string(),
  /** Epoch ms of the earliest scheduled slot that never ran. */
  firstMissedSlot: z.number(),
  /** Schedule snapshot taken when the outage was detected. */
  schedule: z.string(),
  missedSlotCount: z.number().optional(),
  /** Epoch ms the outage closed; absent while it is still open. */
  recoveredAt: z.number().optional(),
  closedReason: z.enum(AUTOMATION_MISSED_RUN_CLOSED_REASONS).optional(),
  detectedBy: z.enum(AUTOMATION_MISSED_RUN_DETECTORS).optional(),
  executionLocation: z.enum(AUTOMATION_RUN_EXECUTION_LOCATIONS).optional(),
});

/**
 * Response of `GET /automations/{automationId}/run-alerts`: a page of
 * pre-session failure alerts (not run history — see
 * {@link AutomationRunListResponseSchema} for session-backed runs) plus
 * cursor pagination metadata.
 */
export const AutomationRunAlertListResponseSchema = z.object({
  alerts: z.array(AutomationRunAlertSchema),
  /**
   * Lifecycle events ride the first page only (no cursor) so pagination stays
   * a single stream over the pre-session alerts. Absent for older backends.
   */
  events: z.array(AutomationLifecycleEventSchema).optional(),
  /**
   * Missed-run outages (open + closed), returned only on the first page (no
   * cursor) as a pinned block so pagination stays a single cursor over the
   * pre-session alerts. Absent for older backends.
   */
  outages: z.array(AutomationMissedRunsOutageSchema).optional(),
  pagination: PaginationMetaSchema,
});

export const AutomationHealthRequestSchema = z
  .object({
    automationIds: z
      .array(z.string().min(1))
      .min(1)
      .max(AUTOMATION_HEALTH_MAX_BATCH)
      .describe(
        'Automation ids to summarize health for. Capped so one request cannot fan out into an unbounded number of Firestore aggregations.'
      ),
  })
  .strict();

export const AutomationHealthSummarySchema = z.object({
  /** Whether the automation is flagged as unhealthy per the failure heuristic. */
  flagged: z.boolean(),
  /** Failed terminal runs observed in the evaluation window. */
  failedCount: z.number(),
  /**
   * Terminal runs observed in the evaluation window (failed + completed). The
   * denominator for the failure rate; excludes still-running runs.
   */
  totalCount: z.number(),
  /** Which window the summary was computed over (drives the tooltip label). */
  window: z.enum(['day', 'week', 'last10']),
});

export const AutomationHealthResponseSchema = z.object({
  /** Health summary keyed by automation id (one entry per requested, resolvable id). */
  health: z.record(z.string(), AutomationHealthSummarySchema),
});

export const AutomationRunStatsBucketSchema = z.object({
  date: z.string(),
  total: z.number(),
  completed: z.number(),
});

export const AutomationRunStatsResponseSchema = z.object({
  windowDays: z.number(),
  totalRuns: z.number(),
  completedRuns: z.number(),
  daily: z.array(AutomationRunStatsBucketSchema),
});

/**
 * Response for `GET /api/v0/automations/org-default-target`: whether a new
 * Slack automation can follow the organization's default delegation config
 * (`AutomationRunConfig.OrgDefault`), and what that config resolves to now.
 * Readable by every member, since any member can create such an automation.
 * Unknown machine types parse as absent, so a newer backend cannot break an
 * older client's create form.
 */
export const AutomationOrgDefaultTargetSchema = z.object({
  /**
   * Whether the create flow offers the organization default. False when the
   * rollout gate is off, the plan does not include delegations, or the
   * config cannot run (its service account or environment is gone).
   */
  available: z.boolean(),
  /**
   * No delegation config exists yet. Still `available`: creating an
   * org-default automation sets the config up first.
   */
  needsSetup: z.boolean(),
  /** Name of the service account the config runs as, when it exists. */
  serviceAccountName: z.string().optional(),
  /** How the config provisions machines, when it exists. */
  machineType: z
    .nativeEnum(AgentProfileMachineType)
    .optional()
    .catch(undefined),
  /** Name of the config's environment (Dynamic configs), when it resolves. */
  environmentName: z.string().optional(),
  /**
   * Slack automations must run as a service account here: on the
   * organization default, or as one the creator picks, never as the creator.
   * Set whenever the rollout gate is on, even when the default itself is not
   * `available`; absent reads as false.
   */
  serviceAccountRequired: z.boolean().optional(),
});

/**
 * A non-run automation lifecycle event (AUT-1537), stored at
 * `organizations/{orgId}/automationEvents/{eventId}` and exported to BigQuery
 * through the same Firestore extension as `automationRuns`. Every field is
 * plaintext reason-code / numeric metadata (no user content) so exported data
 * stays opaque for CMEK orgs. `reason` is validated against the flat reason
 * list rather than the enum for the event type, and an unknown code is dropped
 * (not rejected) so a future reason cannot make a doc unparseable.
 */
export const AutomationEventSchema = z.object({
  /** Stable dedupe key; a re-emitted event reuses the same id. */
  eventId: z.string(),
  orgId: z.string(),
  automationId: z.string(),
  eventType: z.nativeEnum(AutomationEventType),
  reason: z.preprocess(
    (val) =>
      typeof val === 'string' && AUTOMATION_EVENT_REASONS.includes(val)
        ? val
        : undefined,
    z.string().optional()
  ),
  executionLocation: z.enum(AUTOMATION_RUN_EXECUTION_LOCATIONS).optional(),
  triggerSource: z.string().optional(),
  occurredAt: z.number(),
  /** Present for auto_paused/consecutive_failures. */
  consecutiveFailureCount: z.number().optional(),

  // `missed_runs` outage fields (all plaintext codes/numbers, never user
  // content). An outage is the interval `[firstMissedSlot, close)`; the doc is
  // written open (no `recoveredAt`) and overwritten in place at close.
  /** Epoch ms of the earliest scheduled slot that never ran. */
  firstMissedSlot: z.number().optional(),
  /**
   * Schedule snapshot at detection time, so warehouse slot expansion stays
   * correct after later schedule edits.
   */
  schedule: z.string().optional(),
  /** Epoch ms the outage closed; absent while the outage is still open. */
  recoveredAt: z.number().optional(),
  /**
   * Cron occurrences in `[firstMissedSlot, close | now)`. Refreshed on each
   * watchdog sweep while open; final at close. Capped, so large values are a
   * floor rather than an exact count.
   */
  missedSlotCount: z.number().optional(),
  /** Which detector observed the outage first. */
  detectedBy: z.enum(AUTOMATION_MISSED_RUN_DETECTORS).optional(),
  /** Why the outage closed; absent while open. */
  closedReason: z.enum(AUTOMATION_MISSED_RUN_CLOSED_REASONS).optional(),

  // Chain lineage (ids only). Set on `skipped` events with a chain reason.
  sourceAutomationId: z.string().optional(),
  sourceRunId: z.string().optional(),
});

/**
 * `eventId` becomes the Firestore doc id, so it must be a safe id: no `/` (which
 * would write into a nested subcollection), no `.`/`..`, and bounded length.
 */
const AutomationEventIdSchema = z
  .string()
  .max(128)
  .regex(/^[A-Za-z0-9_-]+$/);

/**
 * Body of `POST /api/automations/[automationId]/events`, the daemon->backend
 * channel for events the daemon observes (skips, degradation). `orgId` and the
 * doc's `automationId` come from the authenticated request, not the body.
 */
export const RecordAutomationEventRequestSchema = z
  .object({
    eventType: z.nativeEnum(AutomationEventType),
    reason: AutomationEventCodeSchema.optional(),
    executionLocation: z.enum(AUTOMATION_RUN_EXECUTION_LOCATIONS).optional(),
    triggerSource: AutomationEventCodeSchema.optional(),
    consecutiveFailureCount: z.number().int().nonnegative().optional(),
    occurredAt: z.number().optional(),
    eventId: AutomationEventIdSchema.optional(),
  })
  .strict();

/**
 * Body of `POST /api/automations/[automationId]/runs/catchup`: the poller
 * reports the schedule-vs-dispatch timing for a dispatched run so it merges
 * onto that run's `automationRuns` doc (keyed by `sessionId`) and rides the
 * existing export to BigQuery. See `AUT-1537` catch-up fields.
 */
export const RecordRunCatchUpRequestSchema = z
  .object({
    sessionId: z.string().trim().min(1),
    // Bounds matter since AUT-2228: these two derive the run record's
    // startedAt, so a malformed post must not fabricate an arbitrarily old
    // start the hung-run watchdog would permanently convict. Every existing
    // emitter already satisfies them (the poller clamps lag to >= 0).
    /** Intended scheduled slot, epoch ms. */
    scheduledFor: z.number().finite().nonnegative(),
    /** now - scheduledFor, ms; clamped to >= 0 by the emitter. */
    dispatchLagMs: z.number().finite().nonnegative(),
    /** True when the run fired after being overdue by more than one interval. */
    catchUp: z.boolean(),
    /** Full intervals skipped since lastRunAt; absent when not computable. */
    missedSlots: z.number().int().nonnegative().optional(),
  })
  .strict();

/**
 * Body of `POST /api/automations/[automationId]/runs/verdict`: the daemon's
 * live assistant-response verdict for a run, merged onto that run's
 * `automationRuns` doc (keyed by `sessionId`). Posted for successful runs —
 * failed runs carry the verdict on the runs/failure report — so the
 * warehouse can trust `hadAssistantResponse` on completed records instead of
 * re-deriving it from persisted chat messages (AUT-2072).
 *
 * Not strict: a newer daemon may add fields, and an older backend rejecting
 * the whole report would lose a prem-routed org's only success-side terminal
 * signal for the run (see docs/api-compatibility.md).
 */
export const RecordRunVerdictRequestSchema = z.object({
  sessionId: z.string().trim().min(1),
  /** Whether the session produced at least one live assistant message. */
  hadAssistantResponse: z.boolean(),
  /**
   * Chain lineage for a run another automation's run started (the
   * immediate parent run, see `AutomationChainSource`), sent only by
   * daemons that were handed such a run (and so only to backends that
   * dispatch them). For an org whose session data routes to prem this
   * verdict is the write that creates the hosted run record, so without
   * these the record could never be attributed to its chain. The backend
   * validates the pair before storing it.
   */
  sourceAutomationId: z.string().trim().min(1).optional(),
  sourceRunId: z.string().trim().min(1).optional(),
  /**
   * The run's final assistant message, sent only for automations the sync
   * response named as chain sources (`AutomationSyncResponse.chainSources`):
   * the backend hands it to the runs this one starts, which it cannot read
   * off a machine it has no path to. Empty when the run ended without one.
   * The backend cuts it at the trigger-context cap (32,000 characters).
   * Customer content: never logged, never written to the run record.
   */
  finalOutput: z.string().optional(),
  /**
   * Sent in place of `finalOutput` when the run's machine keeps its session
   * content (cloud session sync off, or a session the sync excludes): the
   * backend must not read the output anywhere else either, so the runs
   * chained after this one read "output not available".
   */
  finalOutputWithheld: z.boolean().optional(),
});

/**
 * Body of `POST /api/automations/[automationId]/runs/failure`: the daemon's
 * report that a run failed. With `sessionId` the failure lands on that
 * session's run record (in-session failures); without it the backend mints a
 * standalone pre-session record. The route validates each field itself and
 * tolerates legacy daemons that omit or misspell optional ones, so this
 * schema is the shared shape of the wire contract rather than the route's
 * parser; both sides type against it so a rename cannot drift.
 */
export const RecordRunFailureRequestSchema = z.object({
  failureReason: z.enum(AUTOMATION_RUN_FAILURE_REASONS),
  triggerSource: z.enum(AUTOMATION_RUN_TRIGGER_SOURCES).optional(),
  sessionId: z.string().trim().min(1).optional(),
  /** Free-text detail; the backend caps it at 500 characters. */
  errorMessage: z.string().optional(),
  executionLocation: z.enum(AUTOMATION_RUN_EXECUTION_LOCATIONS).optional(),
  /** The daemon's live verdict; only meaningful with `sessionId`. */
  hadAssistantResponse: z.boolean().optional(),
  /**
   * Set by the daemon's restart sweep: the run was found ended by a daemon
   * that did not watch it end, with the verdict read off its transcript.
   * A `daemon_restarted` report without it was observed live by a daemon
   * shutting down. Only meaningful with `sessionId`.
   */
  recovered: z.boolean().optional(),
  /**
   * Chain lineage, as on the verdict report: only meaningful with
   * `sessionId`, since a pre-session failure never started a run.
   */
  sourceAutomationId: z.string().trim().min(1).optional(),
  sourceRunId: z.string().trim().min(1).optional(),
  /** The run's final assistant message, as on the verdict report (cut at 32,000 characters). */
  finalOutput: z.string().optional(),
  /** The output stays on the run's machine, as on the verdict report. */
  finalOutputWithheld: z.boolean().optional(),
});

/**
 * Body of `POST /api/automations/[automationId]/runs/delivery`: the daemon's
 * report of one local shared-session run, delivered into (or refused by) the
 * automation's target session. Keyed by `runId`, so a retried report settles
 * the same record.
 */
export const RecordRunDeliveryRequestSchema = z
  .object({
    runId: z.string().uuid(),
    sessionId: z.string().trim().min(1),
    status: z.enum(['delivered', 'failed']),
    /** Required when `status` is `failed`. */
    reason: z.enum(AUTOMATION_RUN_FAILURE_REASONS).optional(),
    triggerSource: z.enum(AUTOMATION_RUN_TRIGGER_SOURCES),
    /** Epoch milliseconds. */
    startedAt: z.number().int().nonnegative(),
    completedAt: z.number().int().nonnegative(),
    scheduledFor: z.number().int().nonnegative().optional(),
  })
  // Not strict: a newer daemon may add fields, and an older backend
  // rejecting the whole report would lose the run from history.
  .refine((body) => body.status === 'delivered' || body.reason, {
    message: 'A failed delivery needs a reason.',
    path: ['reason'],
  });

/** Response of the daemon's report routes (`events` and `runs/*`). */
export const RecordAutomationReportResponseSchema = z.object({
  success: z.literal(true),
});

/**
 * Body of the template-session endpoints,
 * `POST /api/v0/automations/{automationId}/setup-session` (the one-off setup
 * turn of a template-backed create) and
 * `POST /api/v0/automations/{automationId}/edit-session` (its "Edit with
 * session" review): a turn run on a Computer provisioned from the
 * automation's execution template, under the automation's run identity. Who
 * the session runs as is read from the automation record, never from the
 * request.
 */
export const StartAutomationTemplateSessionRequestSchema = z.object({
  prompt: z.string().trim().min(1),
  model: z.string().min(1).optional(),
  reasoningEffort: z.nativeEnum(ReasoningEffort).optional(),
});

export const StartAutomationTemplateSessionResponseSchema = z.object({
  sessionId: z.string(),
  computerId: z.string(),
  messageId: z.string(),
});
