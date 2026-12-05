import { z } from 'zod';

import {
  AutomationMemoryEditOutcomeSchema,
  AutomationMemoryFileReadSchema,
  AutomationMemoryFileSchema,
  AutomationModelFallbackSchema,
  AutomationRunOutcomeOverrideSummarySchema,
  automationFileOperationSchema,
  automationMemoryEditSchema,
  DaemonAutomationFileOperationKnownOutcomeSchema,
  DaemonAutomationFileReadSchema,
  DaemonAutomationSkillFileSchema,
  DaemonAutomationSkillSchema,
} from '@factory/droid-sdk-core/protocol/daemon';
import { AutomationRunOutcomeStatusSchema } from '@factory/droid-sdk-core/protocol/droid';
import { HostIdSchema } from '@factory/droid-sdk-core/protocol/host';
import { ReasoningEffort } from '@factory/droid-sdk-core/protocol/llm';
import {
  AutonomyLevel,
  filterInvalidArrayEntries,
  tolerantPinnedOptional,
  UnknownKindVariantSchema,
  unknownKindVariant,
  wireRole,
  withUnknownVariant,
} from '@factory/droid-sdk-core/protocol/shared';

import {
  AUTOMATION_RUN_EXECUTION_LOCATIONS,
  AUTOMATION_RUN_FAILURE_REASONS,
  AUTOMATION_RUN_TRIGGER_SOURCES,
  AUTOMATION_SKILLS_DIR,
  AUTOMATION_WEBHOOK_DEFAULT_MAX_RUNS_PER_HOUR,
  AUTOMATION_WEBHOOK_MAX_RUNS_PER_HOUR_CEILING,
  MAX_AUTOMATION_SKILL_PATH_LENGTH,
  MAX_SYNCED_FILE_BYTES,
} from '../../../automations/constants';
import {
  AutomationCreationSource,
  AutomationPrivacyLevel,
  AutomationRunType,
  AutomationTemplateId,
} from '../../../automations/enums';
import {
  AutomationCreatedBySchema,
  WebhookMaxRunsPerHourInputSchema,
} from '../../../automations/schema';
import {
  SLACK_CHANNEL_PATTERN_MAX_COUNT,
  SLACK_CHANNEL_PATTERN_MAX_LENGTH,
  SLACK_CHANNEL_PATTERN_MIN_LITERAL_LENGTH,
  SlackMessageSource,
  SlackTriggerEvent,
} from '../../../integrations';
import { DroidExecutionStatus } from '../../../session/enums';
import { GithubNumericIdSchema } from '../../backend/schemas';
import { AgentProfileMachineType } from '../../organization/agent-profiles/enums';
import { SandboxEnvironmentSelectorAliasConstraintSchema } from '../environments/schemas';
import {
  PaginationMetaSchema,
  PaginationQuerySchema,
} from '../pagination/schemas';
import {
  AUTOMATION_DESCRIPTION_MAX_LENGTH,
  AUTOMATION_EVENT_REASONS,
  AUTOMATION_MEMORY_PATH_MAX_LENGTH,
  AUTOMATION_NAME_MAX_LENGTH,
  AUTOMATION_PROMPT_MAX_BYTES,
  AUTOMATION_HEALTH_MAX_BATCH,
  AUTOMATION_RUN_STATS_DEFAULT_WINDOW_DAYS,
  AUTOMATION_RUN_STATS_MAX_WINDOW_DAYS,
  AUTOMATION_RUN_STATS_MAX_RUNS,
  AUTOMATION_MISSED_RUN_CLOSED_REASONS,
  AUTOMATION_MISSED_RUN_DETECTORS,
  AUTOMATION_RUN_ALERT_EVENT_TYPES,
  CI_EDIT_ACTIONS,
  CI_EDIT_STATUSES,
  GITHUB_TRIGGER_MAX_REPOS,
} from './constants';
import {
  AutomationEventType,
  AutomationPausedReason,
  AutomationRunConfig,
  AutomationRunStatus,
  AutomationSetupState,
  AutomationStatus,
  AutomationSlackDeliveryStatus,
  AutomationTriggerType,
  AutomationWebhookDeliveryStatus,
  CIRepositoryOwnerPlan,
  CIQaFailureLearning,
  CIReviewDepth,
  CISetupStatus,
  CIWorkflowModeId,
  GithubTriggerEventId,
  ReviewGuidelinesCadence,
  SlackAutomationSessionPrivacy,
} from './enums';
import {
  isValidAutomationScheduleInput,
  normalizeAutomationScheduleInput,
} from './schedule';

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

/**
 * A GitHub automation's code review settings, named after the droid-action
 * inputs they are passed as (`automaticReview` is `automatic_review`).
 */
const GithubReviewSettingsSchema = z.object({
  automaticReview: z.boolean().optional(),
  automaticSecurityReview: z.boolean().optional(),
  reviewDepth: tolerantPinnedOptional(
    z.nativeEnum(CIReviewDepth).optional()
  ).describe(
    'More values may be added; treat a value you do not know as unknown.'
  ),
  securityModel: z.string().optional(),
  allowedBots: z.string().optional(),
});

/**
 * A GitHub automation's trigger as stored: the events on the repositories
 * that start a run, what the run does, and its settings. Read as tolerantly
 * as the rest of the trigger config; `GithubTriggerConfigInputSchema`
 * validates writes.
 */
const GithubTriggerConfigSchema = z.object({
  modeId: tolerantPinnedOptional(
    z.nativeEnum(CIWorkflowModeId).optional()
  ).describe(
    'More values may be added; treat a value you do not know as unknown.'
  ),
  // GitHub ids as decimal strings, as on the organization's installations.
  repos: z.array(
    z.object({
      installationId: z.string(),
      repoId: z.string(),
      fullName: z.string(),
    })
  ),
  events: filterInvalidArrayEntries(z.nativeEnum(GithubTriggerEventId)),
  filters: z
    .object({
      branches: z.array(z.string()).optional(),
    })
    .optional(),
  review: GithubReviewSettingsSchema.optional(),
});

const GithubTriggerConfigInputSchema = z.object({
  // Optional in type only: a client saves a trigger config it read back
  // whole, and a mode this build does not know reads as absent there. The
  // refinement still requires it, so such a save fails rather than changing
  // the mode.
  modeId: z
    .nativeEnum(CIWorkflowModeId)
    .optional()
    // Not a type guard, which would narrow the parsed type back.
    .refine((modeId): boolean => modeId === CIWorkflowModeId.CodeReview, {
      message: 'modeId must be code-review.',
    })
    .describe(
      'Required. The automation each run performs; only `code-review` for now.'
    ),
  repos: z
    .array(
      z.object({
        installationId: GithubNumericIdSchema.describe(
          "ID of one of the organization's GitHub App installations, the one this repository's events arrive through, as a decimal string."
        ),
        repoId: GithubNumericIdSchema.describe(
          "GitHub's ID for the repository, as a decimal string. Events match on it, so they keep matching after the repository is renamed. It is not checked against the installation: a repository the installation cannot reach is saved but never starts a run."
        ),
        fullName: z
          .string()
          .regex(/^[^/\s]+\/[^/\s]+$/, 'fullName must be owner/name.')
          .describe(
            'The repository as `owner/name`, shown in place of its ID. It is not updated when the repository is renamed.'
          ),
      })
    )
    .min(1)
    .max(GITHUB_TRIGGER_MAX_REPOS)
    .describe(
      `Repositories whose events start runs, from 1 to ${GITHUB_TRIGGER_MAX_REPOS}.`
    ),
  events: z
    .array(z.nativeEnum(GithubTriggerEventId))
    .min(1)
    .describe(
      "GitHub events that start runs. As in a CI workflow's `on:` list, any event is accepted for any mode, and the run decides what to do with each one, as droid-action does in CI."
    ),
  filters: z
    .object({
      branches: z
        .array(z.string().min(1))
        .optional()
        .describe(
          'Base branches a pull request must target to start a run. Omitted means every branch.'
        ),
    })
    .optional()
    .describe('Conditions an event must also meet to start a run.'),
  review: GithubReviewSettingsSchema.extend({
    reviewDepth: z.nativeEnum(CIReviewDepth).optional(),
  })
    .optional()
    .describe(
      "Code review settings, named after the droid-action inputs they are passed as: `automaticReview` is `automatic_review`, `automaticSecurityReview` is `automatic_security_review`, `reviewDepth` is `review_depth`, `securityModel` is `security_model`, and `allowedBots` is `allowed_bots`. `automaticReview` left out means on, as in Factory's CI code review workflows, and `false` is passed as false. Any other setting left out is not passed, so the repository's `.factory/review.yaml` at the pull request's base commit, then droid-action's default, decides it. The review model and reasoning effort are the automation's `model` and `reasoningEffort`; an empty `model` uses the review depth's preset."
    ),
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
    // Written by the backend as the messages-only summary of `triggerOn`
    // (absent when no message event is on), for readers that predate
    // `triggerOn`; a config saved before `triggerOn` existed is read by it.
    messageSource: z.nativeEnum(SlackMessageSource).optional(),
    // Which Slack events start a run (`resolveSlackTriggerEvents`). An
    // `emoji_reactions` entry starts a run on the message a listed emoji is
    // added to. Readers drop events a newer server added, so one unknown
    // event does not fail a whole automation list; the create/update
    // schemas below stay strict, and the handlers enforce non-emptiness and
    // the emoji list.
    triggerOn: filterInvalidArrayEntries(
      z.nativeEnum(SlackTriggerEvent)
    ).optional(),
    // Emoji names, without colons, an `emoji_reactions` trigger matches.
    reactionEmojis: z.array(z.string()).optional(),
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
    // GitHub trigger: what starts a `github` automation's runs and how they
    // run. Writes are validated in full by the create and update requests.
    github: GithubTriggerConfigSchema.optional(),
  })
  .optional();

const STORED_TRIGGER_FIELDS = AutomationTriggerConfigSchema.unwrap().shape;

const SlackTriggerOnInputSchema = z.array(z.nativeEnum(SlackTriggerEvent));

const CHANNEL_PATTERNS_DESCRIPTION = `Wildcard channel-name rules, such as \`incident-*\`. At most ${SLACK_CHANNEL_PATTERN_MAX_COUNT} rules; each must contain \`*\`, be at most ${SLACK_CHANNEL_PATTERN_MAX_LENGTH} characters, and contain at least ${SLACK_CHANNEL_PATTERN_MIN_LITERAL_LENGTH} characters other than \`*\`.`;

/**
 * Trigger config a create accepts. The webhook credential pointer is
 * server-owned (the create mints it), so it is not part of the request and a
 * client-sent value is stripped.
 */
const CreateAutomationTriggerConfigSchema =
  AutomationTriggerConfigSchema.unwrap()
    .omit({ webhookId: true })
    .extend({
      repo: STORED_TRIGGER_FIELDS.repo.describe(
        'Repository a `ci` automation runs in. Required for `ci` automations.'
      ),
      channels: STORED_TRIGGER_FIELDS.channels.describe(
        'Slack channels whose messages start runs. A `slack` automation needs at least one channel here or one rule in channelPatterns.'
      ),
      payloadRegex: STORED_TRIGGER_FIELDS.payloadRegex.describe(
        "JavaScript regular expression tested against each webhook delivery's raw body; a delivery it does not match starts no run. A chained (`automation`) automation cannot have one."
      ),
      channelPatterns: z
        .array(z.string())
        .optional()
        .describe(CHANNEL_PATTERNS_DESCRIPTION),
      triggerOn: SlackTriggerOnInputSchema.optional().describe(
        'Slack events that start a run: `user_messages`, `bot_messages`, `emoji_reactions`; at least one. Omitted, it is derived from `messageSource` (default `anyone`). The server stores `messageSource` as the summary of the message events here.'
      ),
      reactionEmojis: STORED_TRIGGER_FIELDS.reactionEmojis.describe(
        'Emoji names, such as `ticket`, whose reaction on a message starts a run on that message. Colons and skin tones are ignored. Required, with at least one name, when triggerOn includes `emoji_reactions`.'
      ),
      maxRunsPerHour: WebhookMaxRunsPerHourInputSchema.optional().describe(
        `Webhook runs allowed per hour, from 1 to ${AUTOMATION_WEBHOOK_MAX_RUNS_PER_HOUR_CEILING}. Defaults to ${AUTOMATION_WEBHOOK_DEFAULT_MAX_RUNS_PER_HOUR}. Only webhook automations accept it.`
      ),
      serviceAccountId: z
        .string()
        .optional()
        .describe(
          "The service account the runs execute as; the caller stays the owner. Only a human caller may name one (a service principal gets 403). An account the organization's plan does not include answers 402; one that does not exist, is not active, or has an agent profile whose access rules exclude the caller answers 404. The automation must target a computer this service account owns (named by computerId or by a computer target session) or an environment it may launch: with neither, or with a computer it does not own, the create answers 400. For a `ci` trigger, this value is stored but is not used as the run identity, and the run-as checks above do not apply."
        ),
      github: GithubTriggerConfigInputSchema.optional().describe(
        'What starts a `github` automation and how its runs work. Required for `github` automations, and only they accept it.'
      ),
    })
    .optional();

/**
 * Trigger config an update accepts. Besides the webhook pointer, the run-as
 * stamp is server-owned after create: create validates it against the
 * service account and its target, runs execute under it, and it decides
 * shared write access. Accepting it here would let a PATCH pick an arbitrary
 * run-as identity, so an update keeps the stored value and strips a
 * client-sent one.
 */
const UpdateAutomationTriggerConfigSchema =
  AutomationTriggerConfigSchema.unwrap()
    .omit({ webhookId: true, serviceAccountId: true })
    .extend({
      triggerOn: SlackTriggerOnInputSchema.optional().describe(
        'Slack events that start a run: `user_messages`, `bot_messages`, `emoji_reactions`; at least one. Omit to keep the current events (with their reactionEmojis); a `messageSource` other than the stored one then replaces the message events. The server stores `messageSource` as the summary of the message events here.'
      ),
      channelPatterns: z
        .array(z.string())
        .optional()
        .describe(
          `${CHANNEL_PATTERNS_DESCRIPTION} Omit to keep the current rules; send [] to clear them.`
        ),
      // A stored limit is not re-validated, so a client can round-trip it after
      // the ceiling drops; the handler checks only a changed value.
      maxRunsPerHour: z
        .number()
        .optional()
        .describe(
          `Webhook runs allowed per hour: a whole number from 1 to ${AUTOMATION_WEBHOOK_MAX_RUNS_PER_HOUR_CEILING} when it changes. Omit it to keep the current limit. Only webhook automations accept it.`
        ),
      github: GithubTriggerConfigInputSchema.optional().describe(
        "A `github` automation's trigger, replaced as a whole. Required whenever a `github` automation's triggerConfig is sent, and only `github` automations accept it."
      ),
    })
    .optional()
    .describe(
      'Replaces the stored trigger configuration as a whole: a field left out is cleared. The server always keeps the webhook pointer and the run-as service account, and keeps the current maxRunsPerHour of a webhook automation, the current channelPatterns rules, and the current Slack triggerOn and reactionEmojis when those keys are omitted. To change one field, read the automation, edit its triggerConfig, and send the whole object back.'
    );

export const AutomationIdSchema = z
  .object({
    automationId: z.string().describe('Automation ID'),
  })
  .strict();

/**
 * Path params of `/api/v0/automations/{automationId}/runs/{runId}`. Stripping
 * rather than the `.strict()` it would inherit from `AutomationIdSchema`:
 * a parameter reader tolerates keys it does not know (docs/api-compatibility.md).
 */
export const AutomationRunIdParamsSchema = AutomationIdSchema.extend({
  runId: z.string().describe('Run ID (the session ID of a session-backed run)'),
}).strip();

// Accepts null and reads it as undefined. Legacy Firestore docs synced before
// the FieldValue.delete() fix can store `null` for fields the daemon used to
// write as `value ?? null` (description, model, forkedFrom). Accepting null
// keeps the daemon's AutomationSchema.parse() from rejecting those docs while
// leaving the inferred consumer type as `string | undefined`. The v0 read
// routes return the stored doc unparsed, so the null reaches the wire; the
// spec generator documents this transform by its input, as nullable.
const NullableOptionalString = z
  .string()
  .nullish()
  .transform((val) => val ?? undefined);

// Trigger-agnostic template the automation was created from. Coerces null to
// undefined (legacy docs) and drops unknown values so a future/renamed
// template id can never make an otherwise-valid automation doc unparseable.
const NullableOptionalTemplateId = z.preprocess(
  (val) =>
    typeof val === 'string' &&
    Object.values<string>(AutomationTemplateId).includes(val)
      ? val
      : undefined,
  z
    .nativeEnum(AutomationTemplateId)
    .optional()
    .describe(
      'More values may be added; treat a value you do not know as unknown.'
    )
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
  status: z
    .nativeEnum(AutomationStatus)
    .describe(
      'More values may be added; treat a value you do not know as unknown.'
    ),
  /**
   * Set when the platform auto-paused the automation (target computer
   * deleted, repeated failures). Absent for user-initiated pauses. Dropped
   * rather than rejected when unknown so a future reason code cannot make an
   * otherwise-valid automation doc unparseable for older daemons.
   */
  pausedReason: z
    .preprocess(
      (val) =>
        typeof val === 'string' &&
        Object.values<string>(AutomationPausedReason).includes(val)
          ? val
          : undefined,
      z.nativeEnum(AutomationPausedReason).optional()
    )
    .describe(
      'More values may be added; treat a value you do not know as unknown.'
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
  createdAt: z
    .number()
    .describe(
      'Unix timestamp, in milliseconds, when the automation was created.'
    ),
  updatedAt: z
    .number()
    .describe(
      'Unix timestamp, in milliseconds, when the automation last changed.'
    ),
  privacyLevel: z.nativeEnum(AutomationPrivacyLevel).optional(),
  createdBy: AutomationCreatedBySchema.optional(),
  /**
   * Surface the automation was created from. Absent on docs created before
   * the field shipped. Dropped rather than rejected when unknown so a future
   * surface cannot make an otherwise-valid automation doc unparseable for
   * older readers.
   */
  creationSource: z
    .nativeEnum(AutomationCreationSource)
    .optional()
    .describe(
      'More values may be added; treat a value you do not know as unknown.'
    )
    .catch(undefined),
  /**
   * Whether the requesting caller may mutate this automation (edit,
   * pause/resume, delete, run, change privacy). Resolved server-side per
   * caller: the owner always can; on an automation that runs under a service
   * account, the creators and editors of the workstream that created it can,
   * and when it is organization-shared so can every other human org member
   * except that workstream's viewers. Absent from
   * responses of a backend that predates the field, in which case clients
   * should fall back to ownership.
   */
  canWrite: z
    .boolean()
    .optional()
    .describe(
      "Whether the caller may edit, pause or resume, delete, or run the automation: always for its owner; when it runs as a service account, for the creators and editors of the workstream that created it, and, when it is shared with the organization, for every other human member except that workstream's viewers."
    ),
  forkedFrom: NullableOptionalString,
  /**
   * Software Factory workstream id this automation was created for. Stamped at
   * create time (never inferred from the working directory) and round-tripped
   * through HEARTBEAT.md frontmatter for local/BYOM automations so the daemon
   * sync forwards it. Absent for automations not created by a workstream.
   */
  workstreamId: NullableOptionalString,
  /**
   * Session whose agent created this automation, when it was created from one
   * the owner owns. Stamped once at creation, never updated.
   */
  creationSessionId: z.string().optional(),
  /**
   * Workstream (a Missions 2.0 mission, named by its orchestrator's session
   * id) the creating session belonged to. Derived server-side from the stored
   * session record at creation, never accepted from a client, and never
   * updated. Unrelated to the Software Factory `workstreamId`.
   */
  creationWorkstreamId: z.string().optional(),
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
   * `hostId` of the machine that owns this pure-local automation (machineId
   * LOCAL_MACHINE_ID) and is the only one to run it: the first machine whose
   * daemon synced its on-disk files, or for one that delivers into a local
   * session, that session's machine. Lets clients tell whether the current
   * machine owns the files even when they are no longer present (orphaned
   * docs). Absent for docs whose files never synced after this field
   * shipped.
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
  )
  .describe(
    `Instructions every run follows: at most ${AUTOMATION_PROMPT_MAX_BYTES} bytes of UTF-8.`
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
    id: z
      .string()
      .uuid()
      .optional()
      .describe(
        'Client-chosen automation id. Creating again with an id you already own returns that automation unchanged: this body is not applied and a webhook secret is not revealed again. An id you own whose automation was deleted creates it anew, and an id another owner holds is replaced by a fresh one, so always use the id in the response.'
      ),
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
    schedule: AutomationScheduleInputSchema.optional()
      .default('')
      .describe(
        'When runs start: a natural-language schedule or a five-part cron expression. Required when triggerType is `schedule`, the default; a chained (`automation`) automation cannot have one.'
      ),
    triggerConfig: CreateAutomationTriggerConfigSchema,
    model: z.string(),
    reasoningEffort: z.string().optional(),
    workingDirectory: z.string().optional(),
    templateId: z.nativeEnum(AutomationTemplateId).optional(),
    privacyLevel: z.nativeEnum(AutomationPrivacyLevel).optional(),
    tags: z.array(z.string()).optional().default([]),
    computerId: z
      .string()
      .optional()
      .describe(
        'Computer the runs execute on. A `slack` automation needs a computer or an environment unless runConfig is `org_default`; `webhook` and chained (`automation`) automations need a computer, an environment, or a target session.'
      ),
    executionTemplateId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Legacy name for environmentId; when both are sent they must match.'
      ),
    environmentId: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        'Factory Environment the runs provision a computer from. Exclusive with computerId, and `ci` automations cannot use one.'
      ),
    // Clients send it only after the org-default-target endpoint reports it
    // available; the rollout, plan, and config checks are the handler's.
    runConfig: z
      .nativeEnum(AutomationRunConfig)
      .optional()
      .describe(
        "`org_default` runs the automation on the organization's default agent profile instead of a target of its own. Only `slack` automations accept it, and it cannot be combined with computerId, environmentId, targetSessionId, or triggerConfig.serviceAccountId."
      ),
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
     * Session whose agent is creating the automation. The server keeps it only
     * when the caller owns that session, and derives `creationWorkstreamId`
     * from it; that field is not accepted here.
     */
    creationSessionId: z.string().trim().min(1).max(128).optional(),
    /**
     * The backend writes the reverse edge onto each source's
     * `nextAutomationIds`. Existence, ownership, source kind, capacity, cycle,
     * and run-target rules are enforced by the handler, which can read the
     * owner's other automations and classify the target computer; only shape
     * and the CI exclusion live here.
     */
    triggeredByAutomationIds:
      TriggeredByAutomationIdsInputSchema.optional().describe(
        'Automations whose runs start this one, each listed once. A `ci` automation cannot be chained, so it cannot send this field, even as an empty list.'
      ),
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
            'Webhook automations must target a computer, an environment, or a target session.',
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
            'Chained automations must target a computer, an environment, or a target session.',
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
    if (data.triggerType === AutomationTriggerType.Github) {
      if (!data.triggerConfig?.github) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'GitHub automations require triggerConfig.github.',
          path: ['triggerConfig', 'github'],
        });
      }
      // Factory assigns a GitHub automation's run computer and identity, so a
      // create cannot choose either.
      for (const field of [
        'computerId',
        'environmentId',
        'targetSessionId',
        'machineId',
      ] as const) {
        if (data[field] !== undefined) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `GitHub automations cannot set ${field}.`,
            path: [field],
          });
        }
      }
      if (data.triggerConfig?.serviceAccountId !== undefined) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'GitHub automations cannot set triggerConfig.serviceAccountId.',
          path: ['triggerConfig', 'serviceAccountId'],
        });
      }
      if (data.schedule) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message:
            'GitHub automations run on GitHub events and cannot have a schedule.',
          path: ['schedule'],
        });
      }
    } else if (data.triggerConfig?.github !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          'triggerConfig.github is only supported on GitHub automations.',
        path: ['triggerConfig', 'github'],
      });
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
  triggerConfig: UpdateAutomationTriggerConfigSchema,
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
  targetSessionId: z
    .string()
    .uuid()
    .nullable()
    .optional()
    .describe(
      'Moves shared-session delivery to another session of the same location class. Only valid on automations created with a targetSessionId; null is rejected with 400 because the field cannot be cleared.'
    ),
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
    includeGithubTriggers: z
      .enum(['true', 'false'])
      .optional()
      .describe(
        'Set to "true" to include GitHub-triggered automations in the response.'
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
    includeGithubTriggers: z
      .enum(['true', 'false'])
      .optional()
      .describe(
        'Set to "true" to allow a GitHub-triggered automation in the response.'
      ),
  })
  .strict();

const AUTOMATION_RUN_DELIVERY_STATUSES = [
  'pending',
  'delivered',
  'failed',
] as const;

/**
 * `PATCH /api/v0/automations/{automationId}/runs/{runId}` body: a user's
 * correction of a finished run's outcome, or `null` to restore the recorded
 * one. The stored record keeps the recorded outcome; see
 * `AutomationRunSchema.outcome`.
 */
export const UpdateAutomationRunOutcomeRequestSchema = z.object({
  outcomeOverride: z
    .object({
      status: AutomationRunOutcomeStatusSchema,
      note: z.string().trim().min(1).max(2000).optional(),
    })
    .nullable(),
});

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
   *
   * When a user changed the run's outcome (`outcomeOverride` is set), this
   * is the changed outcome, and `failureReason` / `errorMessage` are the
   * recorded failure's, present only when the record and the change are both
   * failures; an explicit `success` then marks the change. Only this API
   * applies the change: alerts, the consecutive-failure pause, and
   * reliability metrics read the stored record.
   */
  outcome: AutomationRunOutcomeStatusSchema.optional(),
  /** Machine-readable failure classification (AutomationRunFailureReason). */
  failureReason: z.string().optional(),
  /** Human-readable failure detail, e.g. the final agent error message. */
  errorMessage: z.string().optional(),
  /**
   * Present when a user changed the run's outcome: the outcome the run was
   * recorded with (`success` or `failure`, the vocabulary of `outcome`) and
   * who changed it, for the "edited" indicator next to the outcome. An
   * override this build cannot read drops the indicator rather than failing
   * the row.
   */
  outcomeOverride:
    AutomationRunOutcomeOverrideSummarySchema.optional().catch(undefined),
  /**
   * Bumped by every change or clearing of the run's outcome. A client that
   * keeps its own copy of the run record applies a change under this
   * number and skips one older than the copy it holds, so two changes that
   * cross in flight settle everywhere on the later one. Absent until the
   * first change.
   */
  outcomeOverrideRevision: z.number().int().positive().optional(),
  /**
   * Present when the automation's configured model could not be resolved on
   * the machine that ran it, so the run used that machine's default model.
   * Independent of `outcome`: the run still executes normally.
   */
  // The daemon protocol schema itself, so the network boundary and the wire
  // format cannot drift apart.
  modelFallback: AutomationModelFallbackSchema.optional(),
  startedAt: z
    .number()
    .describe('Unix timestamp, in milliseconds, when the run started.'),
  completedAt: z
    .number()
    .optional()
    .describe('Unix timestamp, in milliseconds, when the run finished.'),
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

/**
 * `PATCH /api/v0/automations/{automationId}/runs/{runId}` response: the run
 * as changed. `fileUpdated` says whether the change also reached the
 * automation's own `memory/runs.json`: on the computer that hosts it, or in
 * the cloud copy of an execution-template automation. False when that file
 * has no record of the run (one that predates run records, for instance);
 * absent when the automation keeps no such file the backend can reach.
 * Joined to `AutomationRunSchema` rather than extended from it, so the run's
 * fields keep the one reader the run row has instead of a second copy.
 */
export const UpdateAutomationRunOutcomeResponseSchema = AutomationRunSchema.and(
  z.object({
    fileUpdated: z.boolean().optional(),
  })
);

/**
 * Query of `GET /api/v0/automations/{automationId}/runs`. Stripping rather
 * than the `.strict()` it would inherit from `PaginationQuerySchema`: the
 * route validates its whole query string, and a parameter reader tolerates
 * keys it does not know (docs/api-compatibility.md).
 */
export const AutomationRunListQuerySchema = PaginationQuerySchema.extend({
  includeFactoryStandardCredits: z
    .enum(['true', 'false'])
    .optional()
    .describe(
      'Whether to include Factory Standard Credits. Defaults to true when omitted.'
    ),
}).strip();

export const AutomationRunListResponseSchema = z.object({
  factoryStandardCreditsVisibility: z
    .enum(['visible', 'hidden', 'unavailable'])
    .optional(),
  runs: z.array(AutomationRunSchema),
  pagination: PaginationMetaSchema,
});

// -----------------------------------------------------------------------------
// Automation memory (`/api/v0/automations/{automationId}/memory`)
//
// The cloud copy of an automation's `memory/` files, read and edited with
// the same rules the daemon applies on disk (`applyAutomationMemoryEdit`
// in @factory/utils/automations). The response shapes are read by clients
// on any version, so they carry no limits and tolerate values they do not
// know; the request shapes are server policy.
// -----------------------------------------------------------------------------

/**
 * A text an edit carries. A NUL character is refused at the boundary: the
 * engine refuses it too (`binary_file`), and a Postgres `text` column cannot
 * hold one, so a store must never be asked to.
 */
const AutomationMemoryEditTextSchema = z
  .string()
  .max(MAX_SYNCED_FILE_BYTES)
  .refine((text) => !text.includes('\u0000'), {
    message: 'Memory edit text cannot contain a NUL character',
  });

/**
 * One edit of a memory file: the operations the daemon protocol defines
 * (`automationMemoryEditSchema` in @factory/droid-sdk-core), with every text
 * bounded as this API's policy. The engine's `AutomationMemoryEdit`
 * (@factory/utils/automations) is this schema's type, so the four kinds and
 * their fields are defined once. A `write` or a `delete` names the sha256
 * of the text it was composed from (`baseSha256`) and lands only while the
 * file still has that sha256; a `write` without one is accepted only for a
 * file that does not exist yet. A `write` onto a file larger than one view
 * (`AUTOMATION_MEMORY_FILE_VIEW_BYTES`) is refused unless it passes
 * `rewriteLargeFile`, since a rewrite composed from one page would drop the
 * rest.
 */
export const AutomationMemoryEditSchema = automationMemoryEditSchema(
  AutomationMemoryEditTextSchema
);

/**
 * One operation on a path under `memory/` or `skills/`
 * (`automationFileOperationSchema` in @factory/droid-sdk-core): the four
 * file edits above plus `create` and `move` for a skill directory, with
 * every text and path bounded as this API's policy. The engine's
 * `AutomationFileOperation` (@factory/utils/automations) is this schema's
 * type, so the six kinds and their fields are defined once. A write schema
 * by role: it validates what a writer submits, as the body of the skills
 * edit route and of the daemon's skills RPC.
 */
export const AutomationFileOperationSchema = wireRole(
  automationFileOperationSchema(
    AutomationMemoryEditTextSchema,
    z.string().min(1).max(AUTOMATION_MEMORY_PATH_MAX_LENGTH)
  ),
  'write'
);

/** `POST .../memory/edit` body. */
export const AutomationMemoryEditRequestSchema = z.object({
  /** Path under `memory/` (`notes.md`, `sub/dir/file.md`; `memory/notes.md` is accepted too). */
  path: z.string().min(1).max(AUTOMATION_MEMORY_PATH_MAX_LENGTH),
  edit: AutomationMemoryEditSchema,
});

/** One file of the cloud copy: a listed file (`AutomationMemoryFileSchema`) plus what only a mirror knows. */
export const AutomationMemoryFileSummarySchema =
  AutomationMemoryFileSchema.extend({
    /** ISO timestamp of the last change the cloud copy knows of. */
    modifiedAt: z.string().optional(),
    /** False for a file the mirror holds by name and size only (too large to inline); it cannot be read or edited here. */
    contentSynced: z.boolean(),
  });

/** `GET .../memory` response. */
export const AutomationMemoryListResponseSchema = z.object({
  files: z.array(AutomationMemoryFileSummarySchema),
  /** One plain sentence per sync limit the memory is over. */
  warnings: z.array(z.string()),
});

/** `GET .../memory/file?path=` response. */
export const AutomationMemoryFileQuerySchema = z.object({
  path: z
    .string()
    .min(1)
    .max(AUTOMATION_MEMORY_PATH_MAX_LENGTH)
    .describe('Path of the file under memory/ (for example notes.md)'),
});

/** `GET .../memory/file` response: the file as its host serves it, whole. */
export const AutomationMemoryFileResponseSchema =
  AutomationMemoryFileReadSchema.describe(
    'One memory file with its text; sha256 is the base a later whole-file write names.'
  );

/**
 * `POST .../memory/edit` response as a client reads it: what the store did
 * (`AutomationMemoryEditOutcomeSchema`; a `conflict` is HTTP 200), or
 * `unknown` for an answer this client cannot interpret (a kind a newer
 * server added, or a known kind in a shape it does not read), which parses
 * rather than failing the read (`docs/api-compatibility.md`); the client
 * reports it as an outcome it cannot interpret and tells the caller to read
 * the file back, since the edit may have landed.
 */
export const AutomationMemoryEditResponseSchema = withUnknownVariant(
  AutomationMemoryEditOutcomeSchema,
  UnknownKindVariantSchema,
  unknownKindVariant
);

// -----------------------------------------------------------------------------
// Automation skills (`/api/v0/automations/{automationId}/skills`)
//
// The `skills/` section of an automation, read and edited from wherever its
// files live, with the rules the daemon applies on disk: the one operation
// union every store takes (`AutomationFileOperationSchema`) on an
// automation-relative path, answered in the shape the daemon's file store
// answers, so a client formats a cloud outcome and a local one the same
// way. As for memory, the response shapes are the daemon protocol's
// (`@factory/droid-sdk-core/protocol/daemon`), extended where the HTTP
// shape differs, so the two cannot drift apart; they tolerate values they
// do not know, as the memory ones do. The request shapes are server policy.
// -----------------------------------------------------------------------------

/**
 * An automation-relative path under `skills/` as a caller gives it
 * (`skills/triage`, `skills/triage/SKILL.md`, `skills/triage/scripts/run.sh`):
 * any spelling within the field's bound, so the server can refuse one that
 * is not a skill path with the reason. The bound leaves room for the
 * section, a skill name of any addressable spelling, and a skill-relative
 * path of `MAX_AUTOMATION_SKILL_PATH_LENGTH`.
 */
const SKILL_NAME_FIELD_MAX_LENGTH = 256;
const AutomationSkillPathSchema = z
  .string()
  .min(1)
  .max(
    AUTOMATION_SKILLS_DIR.length +
      1 +
      SKILL_NAME_FIELD_MAX_LENGTH +
      1 +
      MAX_AUTOMATION_SKILL_PATH_LENGTH
  );

/**
 * `POST .../skills/edit` body: one operation on one path under `skills/`,
 * the operation the file tools take. A `replace`, `write`, `append`, or
 * `delete` addresses a file of an existing skill; a `create`, a `move`, or
 * a `delete` addresses the skill directory (`skills/<name>`). A `write`,
 * `delete`, or `move` names the sha256 the caller read (`baseSha256`: the
 * file's, or the directory's for a directory operation) and lands only
 * while the files still produce it.
 */
export const AutomationSkillEditRequestSchema = z.object({
  path: AutomationSkillPathSchema,
  operation: AutomationFileOperationSchema,
});

/**
 * One file of a skill as a host lists it (`DaemonAutomationSkillFileSchema`:
 * its skill-relative path, size, change time, and the digest of its text),
 * plus what only the cloud copy knows: a file the mirror holds by name and
 * size only, and a change time it may not have.
 */
const AutomationSkillFileSummarySchema = DaemonAutomationSkillFileSchema.extend(
  {
    /** ISO timestamp of the last change the host knows of. */
    modifiedAt: z.string().optional(),
    /** False for a file a mirror holds by name and size only; it cannot be read or edited here. Absent when the host holds every file whole. */
    contentSynced: z.boolean().optional(),
  }
);

/** One skill directory as the host lists it (`DaemonAutomationSkillSchema`), its files in the cloud copy's shape. */
export const AutomationSkillSummarySchema = DaemonAutomationSkillSchema.extend({
  files: z.array(AutomationSkillFileSummarySchema),
});

/** `GET .../skills` response. */
export const AutomationSkillListResponseSchema = z.object({
  skills: z.array(AutomationSkillSummarySchema),
  /** One plain sentence per sync limit the skills are over. */
  warnings: z.array(z.string()),
});

/** `GET .../skills/file?path=` query: the automation-relative path of the file to read. */
export const AutomationSkillFileQuerySchema = z.object({
  path: AutomationSkillPathSchema.describe(
    'Automation-relative path of the file under skills/ (for example skills/triage/SKILL.md)'
  ),
});

/**
 * `GET .../skills/file?path=` response: the file as its host reads it by
 * automation-relative path (`DaemonAutomationFileReadSchema`), whole,
 * without the access mark only a memory file carries, and with the digest
 * of the skill directory it sits in, which every skill file has, beside its
 * own.
 */
export const AutomationSkillFileResponseSchema =
  DaemonAutomationFileReadSchema.omit({ access: true }).extend({
    /** The skill directory's digest as its files stand, the `baseSha256` a move or delete of the skill names. */
    directorySha256: z.string(),
  });

/**
 * `POST .../skills/edit` response as a client reads it: what the store did,
 * about the automation-relative `path` it names, in the daemon file store's
 * shape (`DaemonAutomationFileOperationKnownOutcomeSchema`; a `conflict` is
 * an answer, not an error, HTTP 200, and carries what is needed to redo the
 * operation), or `unknown` for an answer this client cannot interpret (a
 * kind a newer server added, or a known kind in a shape it does not read),
 * which parses rather than failing the read, as the memory response's does;
 * the client reports it as an outcome it cannot interpret and tells the
 * caller to list the skill and read its files back, since the operation may
 * have landed.
 */
export const AutomationSkillEditResponseSchema = withUnknownVariant(
  DaemonAutomationFileOperationKnownOutcomeSchema,
  UnknownKindVariantSchema,
  unknownKindVariant
);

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
  failureReason: z
    .preprocess(
      (val) =>
        AUTOMATION_RUN_FAILURE_REASONS.some((reason) => reason === val)
          ? val
          : undefined,
      z.enum(AUTOMATION_RUN_FAILURE_REASONS).optional()
    )
    .describe(
      'Machine-readable failure classification. More values may be added; treat a value you do not know as unknown.'
    ),
  /**
   * Human-readable failure detail, e.g. the final agent error message. This
   * is user-generated content: forward it to the client but never log it.
   */
  errorMessage: z.string().optional(),
  startedAt: z
    .number()
    .describe('Unix timestamp, in milliseconds, when the failed run started.'),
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
  occurredAt: z
    .number()
    .describe('Unix timestamp, in milliseconds, when the transition happened.'),
  /**
   * Event-type-specific reason code (`AutomationPausedReason` for
   * `auto_paused`, `AutomationDegradedReason` for `degraded`,
   * `AutomationSkippedReason` for `skipped`). Optional so an older doc
   * written without one still renders. The event request checks the code
   * grammar; the response publishes none, so a new code never breaks a reader.
   */
  reason: z.string().optional(),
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
  /** The event doc id (`missedRunsOutageEventId` in `@factory/server/prem`). */
  eventId: z.string(),
  firstMissedSlot: z
    .number()
    .describe(
      'Unix timestamp, in milliseconds, of the earliest scheduled slot that never ran.'
    ),
  /** Schedule snapshot taken when the outage was detected. */
  schedule: z.string(),
  missedSlotCount: z.number().optional(),
  recoveredAt: z
    .number()
    .optional()
    .describe(
      'Unix timestamp, in milliseconds, when the outage closed; absent while it is still open.'
    ),
  closedReason: z.enum(AUTOMATION_MISSED_RUN_CLOSED_REASONS).optional(),
  detectedBy: z.enum(AUTOMATION_MISSED_RUN_DETECTORS).optional(),
  executionLocation: z.enum(AUTOMATION_RUN_EXECUTION_LOCATIONS).optional(),
});

/**
 * Query of `GET /api/v0/automations/{automationId}/run-alerts`, stripping
 * unknown keys for the same reason as {@link AutomationRunListQuerySchema}.
 */
export const AutomationRunAlertListQuerySchema = PaginationQuerySchema.strip();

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
  health: z
    .record(z.string(), AutomationHealthSummarySchema)
    .describe(
      'Health keyed by automation id. A requested id has no entry when it is unknown, deleted, not visible to the caller, CI-triggered, or its health could not be read, so a missing entry is not evidence of health.'
    ),
});

export const AutomationRunStatsBucketSchema = z.object({
  date: z.string(),
  total: z.number(),
  completed: z.number(),
});

/**
 * Query of `GET /api/v0/automations/run-stats`. The route's query schema must
 * output strings, so the run-stats handler reads the window itself.
 */
export const AutomationRunStatsQuerySchema = z.object({
  windowDays: z
    .string()
    .optional()
    .describe(
      `Days of history to aggregate, ending today (1-${AUTOMATION_RUN_STATS_MAX_WINDOW_DAYS}, default ${AUTOMATION_RUN_STATS_DEFAULT_WINDOW_DAYS}). Larger values are clamped to ${AUTOMATION_RUN_STATS_MAX_WINDOW_DAYS}, fractions are rounded down, and a value that is not a positive number uses ${AUTOMATION_RUN_STATS_DEFAULT_WINDOW_DAYS}.`
    ),
});

export const AutomationRunStatsResponseSchema = z.object({
  windowDays: z.number(),
  totalRuns: z
    .number()
    .describe(
      `Runs started in the window, counting at most ${AUTOMATION_RUN_STATS_MAX_RUNS.toLocaleString('en-US')} run records.`
    ),
  completedRuns: z
    .number()
    .describe(
      'Runs in totalRuns that reached a terminal status, failed runs included.'
    ),
  daily: z
    .array(AutomationRunStatsBucketSchema)
    .describe('One bucket per UTC calendar day of the window, oldest first.'),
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
  /**
   * The receipt a backend that predates concurrent runs handed the daemon
   * with a chain-started run (`DISPATCH_AUTOMATION_RUN`), for its
   * reservation of this automation. That backend releases the reservation
   * with it; this one takes no reservation and ignores the field. Opaque
   * and taken as given; an empty one never costs the report.
   */
  reservationId: z.string().optional(),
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
  /** The dispatcher's reservation receipt, as on the verdict report. */
  reservationId: z.string().optional(),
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
    /**
     * Sent with `reason: 'target_session_unavailable'` when the target
     * session is gone for this daemon: it cannot find the session (no
     * transcript, archived, or not visible to it), or the backend's
     * target-session verdict ruled it unavailable. A report without it may
     * come from a daemon that also reported a session that merely failed to
     * load as unavailable, so it keeps the consecutive-failure streak rather
     * than pausing the automation.
     */
    targetSessionGone: z.literal(true).optional(),
    /**
     * Stable `hostId` of the machine whose daemon ran the run. Only the
     * machine that owns the automation reports its runs, so a report that
     * names another machine is refused. Absent from daemons that predate
     * the field.
     */
    hostId: z.string().min(1).max(128).optional(),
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

/**
 * Response of `POST /api/v0/automations/{automationId}/run`: the session the
 * run started while the request waited, or null when no session was seen in
 * that wait. Null says nothing of the run's outcome: it may start its session
 * later or never start one, and a run that never starts a session need not
 * appear in run history.
 */
export const RunAutomationQueuedResponseSchema = z.object({
  message: z.string(),
  sessionId: z.string().nullable(),
});

/** Org-wide scope marker on a CI workflow record / config. */
export const CIOrgScopeSchema = z.object({
  org: z.string().describe('Org login the rule applies to.'),
  rulesetId: z
    .number()
    .optional()
    .describe('GitHub ruleset id that enforces the workflow on the org.'),
});

/**
 * Status of the user's GitHub Personal integration, returned by the CI routes
 * so the UI can render a "connect GitHub" state instead of an empty page.
 */
export const CIScanIntegrationStatusSchema = z.object({
  connected: z
    .boolean()
    .describe('True if the user has a working GitHub Personal token.'),
  reason: z
    .enum(['not_connected', 'expired', 'disabled_by_org'])
    .optional()
    .catch(undefined)
    .describe(
      'Set when `connected` is false: `not_connected` means GitHub Personal was never linked, `expired` means the token is invalid and needs reconnecting, `disabled_by_org` means an admin switched the integration off for the organization.'
    ),
});

const CIRepositoryPermissionSchema = z
  .enum(['admin', 'write', 'read'])
  .describe(
    "The user's permission on the repository, derived from their GitHub Personal token. `admin`/`write` allow edit/create/delete; `read` is view-only."
  );

/** droid-action workflow configuration parsed from a GitHub Actions YAML file. */
export const CIWorkflowConfigSchema = z.object({
  repoFullName: z.string().describe('Repository full name (owner/repo).'),
  filePath: z
    .string()
    .describe('Workflow file path relative to the repository root.'),
  workflowName: z
    .string()
    .describe(
      'Display name of the workflow (Factory record name, else YAML `name:`).'
    ),
  triggerEvents: z
    .array(z.string())
    .describe("GitHub trigger events, e.g. ['pull_request', 'issue_comment']."),
  scheduleCron: z
    .string()
    .optional()
    .describe(
      "Cron expression from the workflow's `on.schedule[].cron` trigger."
    ),
  droidActionInputs: z
    .object({
      automaticReview: z.boolean().optional(),
      automaticSecurityReview: z.boolean().optional(),
      securityModel: z.string().optional(),
      allowedBots: z.string().optional(),
      model: z
        .string()
        .optional()
        .describe(
          "Model override: droid-action's `review_model` input, or the `-m` of a code walkthrough's Droid step."
        ),
      reasoning: z
        .string()
        .optional()
        .describe('Free-text reasoning level accepted by droid-action.'),
      depth: z
        .string()
        .optional()
        .describe('Review depth, e.g. `deep` or `shallow`.'),
      actionRef: z
        .string()
        .optional()
        .describe("The droid-action ref, e.g. 'main' or 'dev'."),
    })
    .describe('droid-action inputs read from the workflow.'),
  reviewGuidelines: z
    .object({
      enabled: z.boolean(),
      cadence: z.nativeEnum(ReviewGuidelinesCadence),
      includeBotComments: z.boolean(),
    })
    .optional()
    .describe(
      'Settings of the job that learns review guidelines; absent when the workflow has no such job.'
    ),
  githubUrl: z.string().describe('URL to view the workflow file on GitHub.'),
  fileSha: z
    .string()
    .optional()
    .describe(
      'SHA of the workflow file, needed for updates via the GitHub API.'
    ),
  factoryAutomationId: z
    .string()
    .optional()
    .describe(
      'Factory automation id when the workflow was created by Factory.'
    ),
  customPrompt: z
    .string()
    .optional()
    .describe(
      'Prompt a Custom automation runs through `droid exec`; absent for built-in droid-action modes.'
    ),
  templateId: z
    .nativeEnum(AutomationTemplateId)
    .optional()
    .catch(undefined)
    .describe(
      'Template this workflow was created from; absent for custom workflows.'
    ),
  userPermission: CIRepositoryPermissionSchema.optional().catch(undefined),
  orgScope: CIOrgScopeSchema.optional().describe(
    'Set when the workflow is enforced org-wide via a GitHub Required Workflow rule; `repoFullName`/`filePath` then point at the host repository.'
  ),
  authoredBy: z
    .object({
      login: z.string().optional().describe('GitHub login of the author.'),
      name: z.string().optional().describe('Author name from the commit.'),
      email: z.string().optional().describe('Author email from the commit.'),
      avatarUrl: z
        .string()
        .optional()
        .describe('GitHub avatar URL of the author.'),
    })
    .optional()
    .describe("Git author of the workflow file's first commit."),
  createdBy: AutomationCreatedBySchema.optional().describe(
    'Resolved owner for display: the Factory creator when known, else the Factory user matched from `authoredBy`, else the raw git author.'
  ),
});

/** A single GitHub Actions run of a CI automation workflow. */
export const CIWorkflowRunSchema = z.object({
  runId: z.string().describe('GitHub Actions run id, stringified.'),
  repoFullName: z
    .string()
    .describe('Repository full name (owner/repo) the run belongs to.'),
  filePath: z
    .string()
    .describe('Workflow file path the run was resolved from.'),
  status: z
    .nativeEnum(AutomationRunStatus)
    .describe('Run status mapped from GitHub `status` + `conclusion`.'),
  startedAt: z.number().describe('Unix ms timestamp of when the run started.'),
  completedAt: z
    .number()
    .optional()
    .describe(
      'Unix ms timestamp of when the run completed; unset while in progress.'
    ),
  htmlUrl: z.string().describe('GitHub Actions run page URL.'),
  event: z
    .string()
    .optional()
    .describe(
      'Event that triggered the run, e.g. `pull_request` or `schedule`.'
    ),
});

/** Response from GET /api/v0/automations/ci/runs */
export const CIWorkflowRunsResponseSchema = z.object({
  runs: filterInvalidArrayEntries(CIWorkflowRunSchema).describe(
    'Runs across the requested workflows, most recent first.'
  ),
  integration: CIScanIntegrationStatusSchema,
});

/** Response from GET /api/v0/automations/ci/scan */
export const CIScanResponseSchema = z.object({
  workflows: filterInvalidArrayEntries(CIWorkflowConfigSchema).describe(
    'CI workflows found in the repositories the user can access.'
  ),
  scannedAt: z
    .number()
    .optional()
    .describe(
      'Unix ms timestamp of when this scan was performed (server time).'
    ),
  cacheTtlMs: z
    .number()
    .optional()
    .describe(
      'How long the client may reuse this scan before requesting a new one, in ms.'
    ),
  integration: CIScanIntegrationStatusSchema,
});

export const CIRepositoryOptionSchema = z.object({
  fullName: z.string().describe('Repository full name (owner/repo).'),
  url: z.string().describe('Repository URL on GitHub.'),
  isPrivate: z.boolean().optional(),
  defaultBranch: z.string().optional(),
  userPermission: CIRepositoryPermissionSchema.optional().catch(undefined),
  factoryAppWritable: z
    .boolean()
    .optional()
    .describe(
      'Whether the Factory Droid GitHub App can write contents and workflows on this repository. `false` means CI PR creation will fail; absent means unknown.'
    ),
});

export const CIRepositoryOwnerOptionSchema = z.object({
  login: z.string().describe('GitHub login of the user or organization.'),
  type: z.enum(['user', 'organization']),
  avatarUrl: z.string().optional(),
  plan: z
    .nativeEnum(CIRepositoryOwnerPlan)
    .optional()
    .catch(CIRepositoryOwnerPlan.Unknown)
    .describe('GitHub plan tier of the organization, when known.'),
  canManageRulesets: z
    .boolean()
    .optional()
    .describe(
      'Never sent. Factory cannot determine an organization admin role with its GitHub App token.'
    ),
});

/** Response from GET /api/v0/automations/ci/repository-owners */
export const CIRepositoryOwnersResponseSchema = z.object({
  owners: filterInvalidArrayEntries(CIRepositoryOwnerOptionSchema).describe(
    'The user first, then other owners sorted by login.'
  ),
  integration: CIScanIntegrationStatusSchema,
});

/** Response from GET /api/v0/automations/ci/repositories */
export const CIRepositoriesResponseSchema = z.object({
  repositories: z
    .array(CIRepositoryOptionSchema)
    .describe('Repositories sorted by full name.'),
  integration: CIScanIntegrationStatusSchema,
  factoryAppInstallUrl: z
    .string()
    .optional()
    .describe('URL to install or reconfigure the Factory Droid GitHub App.'),
});

const CIModeModelSchema = z
  .string()
  .optional()
  .describe('Model id spliced as `-m <model>` into the `droid exec` step.');
const CIModeReasoningEffortSchema = z
  .string()
  .optional()
  .describe(
    'Reasoning effort spliced as `-r <effort>` into the `droid exec` step.'
  );
const CIModeScheduleSchema = z
  .string()
  .optional()
  .describe("Cron expression applied to the workflow's `on.schedule` trigger.");

/**
 * Scheduled job in the Code Review workflow that learns the repository's
 * review guidelines from past review comments authors acted on, and opens a
 * PR with the result.
 */
export const ReviewGuidelinesSettingsSchema = z.object({
  enabled: z.boolean(),
  cadence: z
    .nativeEnum(ReviewGuidelinesCadence)
    .optional()
    .describe('Defaults to weekly.'),
  includeBotComments: z
    .boolean()
    .optional()
    .describe("Also learn from bot reviewers' comments. Defaults to true."),
});

const CodeReviewChangesSchema = z.object({
  modeId: z.literal(CIWorkflowModeId.CodeReview),
  enabled: z.boolean().optional(),
  securityReview: z.boolean().optional(),
  model: z.string().optional(),
  reasoning: z.string().optional(),
  depth: z.nativeEnum(CIReviewDepth).optional(),
  allowedBots: z.string().optional(),
  securityModel: z.string().optional(),
  reviewGuidelines: ReviewGuidelinesSettingsSchema.optional().describe(
    'Omitted leaves the guidelines job untouched.'
  ),
});

const WikiChangesSchema = z.object({
  modeId: z.literal(CIWorkflowModeId.Wiki),
  enabled: z.boolean().optional(),
  branches: z
    .string()
    .optional()
    .describe('Comma-separated branch names to refresh the wiki for.'),
  autonomy: z.nativeEnum(AutonomyLevel).optional(),
  wikiCommandExtras: z
    .string()
    .optional()
    .describe(
      'Free text appended to the `/wiki` invocation, e.g. `--include packages/**`.'
    ),
  schedule: CIModeScheduleSchema,
  model: CIModeModelSchema,
  reasoningEffort: CIModeReasoningEffortSchema,
});

const QaChangesSchema = z.object({
  modeId: z.literal(CIWorkflowModeId.Qa),
  enabled: z.boolean().optional(),
  autonomy: z.nativeEnum(AutonomyLevel).optional(),
  failureLearning: z.nativeEnum(CIQaFailureLearning).optional(),
  timeoutMinutes: z
    .number()
    .optional()
    .describe('Workflow job timeout in minutes (sets `timeout-minutes:`).'),
  imagemagick: z.boolean().optional(),
  schedule: CIModeScheduleSchema,
  model: z
    .string()
    .optional()
    .describe('Model id passed as `-m <model>` on every `droid exec` step.'),
  reasoningEffort: z
    .string()
    .optional()
    .describe(
      'Reasoning effort passed as `-r <effort>` on every `droid exec` step.'
    ),
});

const SecurityAuditChangesSchema = z.object({
  modeId: z.literal(CIWorkflowModeId.SecurityAudit),
  enabled: z.boolean().optional(),
  schedule: CIModeScheduleSchema,
  autonomy: z.nativeEnum(AutonomyLevel).optional(),
  securityCommandExtras: z
    .string()
    .optional()
    .describe('Free text appended to the `/security-review` invocation.'),
  model: CIModeModelSchema,
  reasoningEffort: CIModeReasoningEffortSchema,
});

// The walkthrough run always uses high autonomy: it must fetch revisions and
// call the Factory API from Execute, which lower levels would block.
const CodeWalkthroughChangesSchema = z.object({
  modeId: z.literal(CIWorkflowModeId.CodeWalkthrough),
  enabled: z.boolean().optional(),
  includeDrafts: z
    .boolean()
    .optional()
    .describe(
      "Also run on draft pull requests. When false, drafts wait for `ready_for_review`. Omitted, an edit leaves the job's guard as it is."
    ),
  updateOnNewCommits: z
    .boolean()
    .optional()
    .describe(
      'Also run when new commits are pushed (`synchronize`). Opening a pull request always runs the workflow. Omitted on create, the workflow updates on new commits; omitted on edit, the trigger is left as it is.'
    ),
  model: z
    .string()
    .optional()
    .describe(
      "Model id or alias spliced as `-m <model>` into the walkthrough step. Omitted on create, the step uses the `code-walkthrough` alias; `code-walkthrough-cheap` picks cheaper models that sometimes miss details. Omitted on edit, the step keeps its current model. An edit to either alias without a `reasoningEffort` also removes the step's `-r`."
    ),
  reasoningEffort: CIModeReasoningEffortSchema,
});

/** One payload per mode in `CI_WORKFLOW_MODES`; register a new mode here. */
export const CIModeChangesSchema = z.discriminatedUnion('modeId', [
  CodeReviewChangesSchema,
  WikiChangesSchema,
  QaChangesSchema,
  SecurityAuditChangesSchema,
  CodeWalkthroughChangesSchema,
]);

/**
 * Either structured, with `mode` carrying a payload from `CI_WORKFLOW_MODES`,
 * or generic, with `yamlParams`/`customPrompt`/`schedule`/`advancedOptions`
 * used directly when no mode matched the workflow filename. Both may set
 * `name`.
 */
export const CIEditChangesSchema = z.object({
  name: z
    .string()
    .optional()
    .describe('Display name of the automation and the workflow `name:` field.'),
  mode: CIModeChangesSchema.optional().describe(
    'Structured payload for a known workflow mode. Omitted for a generic edit.'
  ),
  yamlParams: z.string().optional(),
  customPrompt: z.string().optional(),
  schedule: z
    .string()
    .optional()
    .describe("Cron schedule for the workflow's `on.schedule` trigger."),
  removeSchedule: z
    .boolean()
    .optional()
    .describe(
      "Removes the workflow's `on.schedule` trigger. Omitting `schedule` alone leaves the trigger untouched."
    ),
  advancedOptions: z.string().optional(),
  customCIModel: z
    .string()
    .optional()
    .describe(
      "Model id for the generic workflow, merged into the step's `droid_args` as `-m <model>`."
    ),
  customCIReasoningEffort: z
    .string()
    .optional()
    .describe(
      "Reasoning effort for the generic workflow, merged into the step's `droid_args` as `-r <effort>`."
    ),
  githubEvents: z
    .array(z.nativeEnum(GithubTriggerEventId))
    .optional()
    .describe(
      "GitHub trigger event families. On create they build the workflow's `on:` block; on edit they replace the family-controlled `on:` keys (`pull_request`, `issue_comment`, `push`, `check_run`), keeping `workflow_dispatch`, `schedule`, and other keys. An empty array removes every family-controlled trigger; omitted leaves them untouched."
    ),
});

/** Per-repo target for a CI edit/delete request */
export const CIEditRepoTargetSchema = z.object({
  repoFullName: z.string().describe('Repository full name (owner/repo).'),
  filePath: z.string().describe('Workflow file path.'),
  fileSha: z
    .string()
    .optional()
    .describe('Existing file SHA, for safe in-place edits.'),
  factorySessionUrl: z
    .string()
    .optional()
    .describe(
      'Factory session URL linked from the PR body. Ignored unless it is an http(s) URL on the Factory app origin.'
    ),
  factoryAutomationUrl: z
    .string()
    .optional()
    .describe(
      'Factory automation page URL linked from the PR body. Ignored unless it is an http(s) URL on the Factory app origin.'
    ),
});

/** Body for POST /api/v0/automations/ci/edit */
export const CIEditRequestSchema = z.object({
  action: z.enum(CI_EDIT_ACTIONS),
  repos: z.array(CIEditRepoTargetSchema).min(1),
  changes: CIEditChangesSchema.optional(),
  automationName: z
    .string()
    .optional()
    .describe('Automation display name, given to the agent as context.'),
  factoryAutomationId: z
    .string()
    .optional()
    .describe(
      'Factory automation id. On `create`, embedded as `# factory-automation: <id>` at the top of the workflow so scans group repositories by automation.'
    ),
  registerOnly: z
    .boolean()
    .optional()
    .describe(
      'Records the automation and job for a workflow PR the caller already opened, without touching GitHub.'
    ),
  registerPrUrl: z
    .string()
    .optional()
    .describe(
      'Required when `registerOnly` is true: the PR the caller opened.'
    ),
  orgScope: CIOrgScopeSchema.optional().describe(
    'Marks the registered record as an org-wide install through a GitHub Required Workflow rule on `orgScope.org`.'
  ),
  modeId: z
    .string()
    .optional()
    .describe(
      'Workflow mode id to record when the workflow filename matches no known mode, such as `code-review`.'
    ),
});
/** Per-repository outcome of POST /api/v0/automations/ci/edit */
export const CIEditSessionSchema = z.object({
  repoFullName: z.string().describe('Repository full name (owner/repo).'),
  sessionId: z
    .string()
    .describe(
      'Synthetic job id for this repository, kept for polling compatibility.'
    ),
  prUrl: z
    .string()
    .optional()
    .describe('URL of the opened or reused pull request.'),
  error: z
    .string()
    .optional()
    .describe('Set when the operation failed for this repository.'),
  message: z
    .string()
    .optional()
    .describe('Human-readable status message for the caller to display.'),
});

/** Response from POST /api/v0/automations/ci/edit */
export const CIEditResponseSchema = z.object({
  sessions: z
    .array(CIEditSessionSchema)
    .describe(
      'One entry per requested repository; invalid targets come first.'
    ),
});

/** Persistent record describing a CI edit job for a repo (Firestore-backed). */
export const CIAutomationJobSchema = z.object({
  id: z.string(),
  repoFullName: z.string().describe('Repository full name (owner/repo).'),
  filePath: z.string().describe('Workflow file path.'),
  factoryAutomationId: z
    .string()
    .optional()
    .describe('Factory automation id tag, when the workflow has one.'),
  signature: z
    .string()
    .optional()
    .describe('Signature used to group tagless workflows.'),
  action: z.enum(CI_EDIT_ACTIONS),
  sessionId: z.string().describe('Latest synthetic job id for this workflow.'),
  status: z
    .enum(CI_EDIT_STATUSES)
    .describe(
      '`pending` while in progress, `ready` once a PR is open, `failed`, or `closed`.'
    ),
  prUrl: z.string().optional().describe("Set when status is 'ready'."),
  error: z.string().optional().describe("Set when status is 'failed'."),
  createdAt: z.number().describe('Unix ms.'),
  updatedAt: z.number().describe('Unix ms.'),
  initiatedByUserId: z
    .string()
    .describe('Factory user id who initiated the job.'),
});

/** Response from GET /api/v0/automations/ci/jobs */
export const CIAutomationJobsResponseSchema = z.object({
  jobs: filterInvalidArrayEntries(CIAutomationJobSchema),
});
